import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { batchAttempts, formatSyncReport, runSyncCli } from '../../cli/sync'
import { openDatabase } from './database'
import { createSidecarApi, type ExerciseSnapshot, type PracticeAttempt } from './sidecar'

const DAY = 86_400_000
const BASE = 'http://target.test/api/nori/v1'
const COURSE = 'computer-science/aws-sap'
const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

/** One sidecar on its own database, with a settable clock and no model. */
function sidecar(startClock: number) {
  const dir = mkdtempSync(join(tmpdir(), 'nori-sync-'))
  const path = join(dir, 'nori.sqlite')
  const db = openDatabase(path)
  cleanups.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const state = { clock: startClock, modelCalls: 0 }
  const handle = createSidecarApi(db, {
    now: () => state.clock,
    completeFn: async () => {
      state.modelCalls++
      return 'from the model'
    },
  })
  const call = async (route: string, body?: unknown) => {
    const res = await handle(
      new Request(`${BASE}${route}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    )
    return { status: res.status, data: await res.json() }
  }
  const fetchFn = ((input: string, init?: RequestInit) => handle(new Request(input, init))) as unknown as typeof fetch
  return { path, state, call, fetchFn }
}

const mcq: ExerciseSnapshot = { type: 'multiple_choice', prompt: 'Which one?', options: ['RAG', 'Guardrails'], answer: 'RAG', explanation: '' }
const written: ExerciseSnapshot = { type: 'written', prompt: 'Why RAG?', options: [], answer: 'Fresh, cited data.', explanation: '' }

type Sidecar = ReturnType<typeof sidecar>
async function answer(s: Sidecar, exerciseKey: string, snapshot: ExerciseSnapshot, text: string): Promise<PracticeAttempt> {
  const res = await s.call('/practice/attempts', { courseKey: COURSE, lessonKey: '09-ai', exerciseKey, exerciseSnapshot: snapshot, answer: text })
  expect(res.status).toBe(201)
  return res.data.attempt
}
const get = async (s: Sidecar, id: string): Promise<PracticeAttempt> => (await s.call(`/practice/attempts/${id}`)).data.attempt
const sync = (from: Sidecar, to: Sidecar, ...extra: string[]) => runSyncCli(['--to', BASE, '--db', from.path, ...extra], to.fetchFn)

describe('supplied feedback', () => {
  test('is stored with its source and without a model call, for graded and open answers', async () => {
    const s = sidecar(1000)
    for (const attempt of [await answer(s, 'q-1', mcq, 'RAG'), await answer(s, 'q-2', written, 'It cites sources.')]) {
      const res = await s.call(`/practice/attempts/${attempt.id}/feedback`, { feedback: ' Good. ', source: 'claude', expectedVersion: 0 })
      expect(res.status).toBe(200)
      expect(res.data.attempt).toMatchObject({ feedback: 'Good.', feedbackSource: 'claude', advisory: true, version: 1, correct: attempt.correct })
    }
    expect(s.state.modelCalls).toBe(0)
  })

  test('needs a source and text, and respects the version', async () => {
    const s = sidecar(1000)
    const { id } = await answer(s, 'q-2', written, 'x')
    const route = `/practice/attempts/${id}/feedback`
    expect((await s.call(route, { feedback: 'Good.' })).status).toBe(400)
    expect((await s.call(route, { feedback: '  ', source: 'claude' })).status).toBe(400)
    expect((await s.call(route, { feedback: 'Good.', source: 'claude', expectedVersion: 3 })).status).toBe(409)
    expect((await get(s, id)).feedback).toBe('')
  })

  test('model feedback clears an earlier source', async () => {
    const s = sidecar(1000)
    const { id } = await answer(s, 'q-2', written, 'x')
    await s.call(`/practice/attempts/${id}/feedback`, { feedback: 'Good.', source: 'claude' })
    await s.call(`/practice/attempts/${id}/feedback`, {})
    expect(await get(s, id)).toMatchObject({ feedback: 'from the model', feedbackSource: '' })
  })
})

describe('one-way sync', () => {
  test('keeps dates, grades, feedback and notes, and leaves the review schedule the same', async () => {
    const local = sidecar(10 * DAY)
    const first = await answer(local, 'q-1', mcq, 'RAG')
    local.state.clock = 12 * DAY
    const second = await answer(local, 'q-2', written, 'It cites sources.')
    await local.call(`/practice/attempts/${second.id}/feedback`, { feedback: 'Add freshness.', source: 'claude' })
    await local.call(`/practice/attempts/${second.id}/correct`, { ownerNote: 'Remember the sync.' })

    const server = sidecar(30 * DAY)
    local.state.clock = 30 * DAY
    expect(await sync(local, server, '--apply')).toMatchObject({ attempts: 2, inserted: 2, updated: 0, conflicts: [] })
    for (const id of [first.id, second.id]) expect(await get(server, id)).toEqual(await get(local, id))
    expect((await server.call(`/review?courseKey=${COURSE}`)).data).toEqual((await local.call(`/review?courseKey=${COURSE}`)).data)
  })

  test('running twice changes nothing; later feedback is carried over', async () => {
    const local = sidecar(DAY)
    const server = sidecar(5 * DAY)
    const { id } = await answer(local, 'q-2', written, 'x')
    await sync(local, server, '--apply')
    expect(await sync(local, server, '--apply')).toMatchObject({ inserted: 0, updated: 0, unchanged: 1 })
    local.state.clock = 2 * DAY
    await local.call(`/practice/attempts/${id}/feedback`, { feedback: 'Good.', source: 'claude' })
    expect(await sync(local, server, '--apply')).toMatchObject({ updated: 1 })
    expect(await get(server, id)).toMatchObject({ feedback: 'Good.', feedbackSource: 'claude', createdAt: DAY })
  })

  /** One synced attempt, then a note written on the server. */
  async function editedOnServer(localNote: string) {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const { id } = await answer(local, 'q-2', written, 'x')
    if (localNote) await local.call(`/practice/attempts/${id}/correct`, { ownerNote: localNote })
    await sync(local, server, '--apply')
    server.state.clock = 2 * DAY
    await server.call(`/practice/attempts/${id}/correct`, { ownerNote: 'From the phone.' })
    return { local, server, id }
  }
  const addFeedback = (s: Sidecar, id: string, feedback = 'Good.') =>
    s.call(`/practice/attempts/${id}/feedback`, { feedback, source: 'claude' })

  // The local edit falls before or after the server's: clocks must not decide.
  for (const clock of [1.5 * DAY, 3 * DAY]) {
    test(`a stale local note never replaces a server note, and new feedback still arrives (clock ${clock / DAY})`, async () => {
      const { local, server, id } = await editedOnServer('Old note.')
      local.state.clock = clock
      await addFeedback(local, id)
      const report = await sync(local, server, '--apply')
      expect(report).toMatchObject({ updated: 1, kept: [id] })
      expect(formatSyncReport(report)).toContain(id)
      expect(await get(server, id)).toMatchObject({ feedback: 'Good.', feedbackSource: 'claude', ownerNote: 'From the phone.' })
      expect(await sync(local, server, '--apply')).toMatchObject({ updated: 0, unchanged: 1 })
    })
  }

  test('feedback written on the server is kept over different local feedback', async () => {
    const { local, server, id } = await editedOnServer('')
    await addFeedback(server, id, 'Server feedback.')
    await addFeedback(local, id, 'Local feedback.')
    expect(await sync(local, server, '--apply')).toMatchObject({ updated: 0, kept: [id] })
    expect(await get(server, id)).toMatchObject({ feedback: 'Server feedback.', ownerNote: 'From the phone.' })
  })

  test('text cleared on the server stays cleared until there is a new local edit', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const { id } = await answer(local, 'q-2', written, 'x')
    await local.call(`/practice/attempts/${id}/correct`, { ownerNote: 'Typo.' })
    const older = await get(local, id)
    await sync(local, server, '--apply')
    const clear = () => server.call(`/practice/attempts/${id}/correct`, { ownerNote: '' })
    await clear()
    expect(await sync(local, server, '--apply')).toMatchObject({ updated: 0, unchanged: 1, kept: [] })
    expect((await get(server, id)).ownerNote).toBe('')
    // A new local edit is sent once; clearing it again sticks too, and so does a replay of the older copy.
    await local.call(`/practice/attempts/${id}/correct`, { ownerNote: 'Fixed.' })
    expect(await sync(local, server, '--apply')).toMatchObject({ updated: 1 })
    expect((await get(server, id)).ownerNote).toBe('Fixed.')
    await clear()
    await sync(local, server, '--apply')
    await server.call('/practice/import', { attempts: [older] })
    expect((await get(server, id)).ownerNote).toBe('')
  })

  test('reports text left behind when the local copy went back to an older version', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const { id } = await answer(local, 'q-2', written, 'x')
    const backup = await get(local, id)
    await local.call(`/practice/attempts/${id}/correct`, { ownerNote: 'One.' })
    await sync(local, server, '--apply')
    const res = await server.call('/practice/import', { attempts: [{ ...backup, ownerNote: 'After restore.', version: 1 }] })
    expect(res.data).toMatchObject({ unchanged: 1, kept: [id] })
    expect((await get(server, id)).ownerNote).toBe('One.')
  })

  test('replaces and clears text that was not edited on the server', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const { id } = await answer(local, 'q-2', written, 'x')
    for (const ownerNote of ['One.', 'Two.', '']) {
      await local.call(`/practice/attempts/${id}/correct`, { ownerNote })
      await sync(local, server, '--apply')
      expect((await get(server, id)).ownerNote).toBe(ownerNote)
    }
  })

  test('the dry run counts what would change and writes nothing; other data left behind is reported', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const { id } = await answer(local, 'q-1', mcq, 'RAG')
    await local.call('/assessments', { courseKey: COURSE, title: 't', mode: 'untimed', items: [{ exerciseKey: 'q-1', exerciseSnapshot: mcq }] })
    const tutor = await local.call('/tutor', { courseKey: COURSE, lessonKey: '09-ai', lessonTitle: 't', lessonText: 'text', message: 'Why?' })
    expect(tutor.status).toBe(200)
    const report = await sync(local, server)
    expect(report).toMatchObject({ applied: false, attempts: 1, inserted: 1, assessmentsNotSynced: 1, tutorTurnsNotSynced: 2 })
    expect(formatSyncReport(report)).toContain('Dry run, nothing written')
    expect(formatSyncReport(report)).toContain('1 assessment(s) and 2 tutor message(s)')
    expect((await server.call(`/practice/attempts/${id}`)).status).toBe(404)
    expect(await sync(local, server, '--course', 'other/course', '--apply')).toMatchObject({ attempts: 0, inserted: 0 })
  })

  test('a wrong clock on either side does not block the sync', async () => {
    const local = sidecar(9 * DAY)
    const server = sidecar(5 * DAY)
    const ahead = await answer(local, 'q-1', mcq, 'RAG')
    local.state.clock = 4 * DAY
    const back = await answer(local, 'q-2', written, 'x')
    local.state.clock = 3 * DAY
    await addFeedback(local, back.id)
    expect(await sync(local, server, '--apply')).toMatchObject({ inserted: 2, rejected: [] })
    expect((await get(server, ahead.id)).createdAt).toBe(5 * DAY)
    expect(await get(server, back.id)).toMatchObject({ createdAt: 4 * DAY, updatedAt: 4 * DAY, feedback: 'Good.' })
  })

  test('refuses an older sidecar before sending anything', async () => {
    const local = sidecar(DAY)
    await answer(local, 'q-1', mcq, 'RAG')
    const calls: string[] = []
    const old = (async (input: string) => {
      calls.push(input)
      return Response.json({ ok: true, apiVersion: 1 })
    }) as unknown as typeof fetch
    await expect(runSyncCli(['--to', BASE, '--db', local.path, '--apply'], old)).rejects.toThrow('Upgrade it first')
    expect(calls).toEqual([`${BASE}/health`])
  })

  test('sends more than one batch', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    for (let i = 0; i < 101; i++) await answer(local, `q-${i}`, mcq, 'RAG')
    expect(await sync(local, server, '--apply')).toMatchObject({ attempts: 101, inserted: 101 })
    const some = (await local.call(`/practice?courseKey=${COURSE}`)).data.attempts.slice(0, 3)
    expect(batchAttempts(some, 1).map((b) => b.length)).toEqual([1, 1, 1])
  })
})

describe('import validation', () => {
  test('rejects an unreadable attempt by id and still imports the others', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const good = await answer(local, 'q-1', mcq, 'RAG')
    const bad = [{ createdAt: 0 }, { answer: '' }, { correct: null }, { feedbackSource: 'Not Valid' }].map((change) => ({
      ...good,
      id: crypto.randomUUID(),
      ...change,
    }))
    const res = await server.call('/practice/import', { attempts: [...bad, { ...good, id: 'x' }, good] })
    expect(res.data).toMatchObject({ inserted: 1 })
    expect(res.data.rejected.map((r: { id: string }) => r.id)).toEqual([...bad.map((b) => b.id), 'x'])
    expect((await server.call(`/practice?courseKey=${COURSE}`)).data.attempts).toHaveLength(1)
    expect((await server.call('/practice/import', { attempts: [] })).status).toBe(400)
  })

  test('keeps the recorded grade, and reports a reused id as a conflict', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const wrong = await answer(local, 'q-1', mcq, 'Guardrails')
    // As if an older grader had accepted it: the copy keeps the grade the schedule was built on.
    await server.call('/practice/import', { attempts: [{ ...wrong, correct: 1 }] })
    expect((await get(server, wrong.id)).correct).toBe(1)
    const res = await server.call('/practice/import', { attempts: [{ ...wrong, answer: 'RAG' }] })
    expect(res.data).toMatchObject({ inserted: 0, updated: 0, unchanged: 0, conflicts: [wrong.id] })
    expect((await get(server, wrong.id)).answer).toBe('Guardrails')
  })
})
