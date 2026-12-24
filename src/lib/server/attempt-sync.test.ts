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

  test('never erases a note written on the server', async () => {
    const local = sidecar(DAY)
    const server = sidecar(2 * DAY)
    const { id } = await answer(local, 'q-2', written, 'x')
    await sync(local, server, '--apply')
    await server.call(`/practice/attempts/${id}/correct`, { ownerNote: 'Written on the phone.' })
    // Server copy newer than the local one: left alone.
    expect(await sync(local, server, '--apply')).toMatchObject({ unchanged: 1 })
    // Local copy newer, but with no note: the feedback arrives and the server's note stays.
    local.state.clock = 3 * DAY
    server.state.clock = 3 * DAY
    await local.call(`/practice/attempts/${id}/feedback`, { feedback: 'Good.', source: 'claude' })
    expect(await sync(local, server, '--apply')).toMatchObject({ updated: 1 })
    expect(await get(server, id)).toMatchObject({ feedback: 'Good.', ownerNote: 'Written on the phone.' })
  })

  test('is a dry run without --apply, filters by course, and reports assessments left behind', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const { id } = await answer(local, 'q-1', mcq, 'RAG')
    await local.call('/assessments', { courseKey: COURSE, title: 't', mode: 'untimed', items: [{ exerciseKey: 'q-1', exerciseSnapshot: mcq }] })
    const report = await sync(local, server)
    expect(report).toMatchObject({ applied: false, attempts: 1, assessmentsNotSynced: 1 })
    expect(formatSyncReport(report)).toContain('Dry run')
    expect(formatSyncReport(report)).toContain('1 assessment(s) stay on this machine')
    expect((await server.call(`/practice/attempts/${id}`)).status).toBe(404)
    expect(await sync(local, server, '--course', 'other/course', '--apply')).toMatchObject({ attempts: 0, inserted: 0 })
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
  test('rejects the whole call when one attempt is invalid', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const good = await answer(local, 'q-1', mcq, 'RAG')
    for (const bad of [{ createdAt: 9 * DAY, updatedAt: 9 * DAY }, { updatedAt: 1 }, { answer: 'Neither' }, { id: 'x' }, { feedbackSource: 'Not Valid' }]) {
      const res = await server.call('/practice/import', { attempts: [good, { ...good, id: crypto.randomUUID(), ...bad }] })
      expect(res.status).toBe(400)
      expect(res.data.error).toStartWith('attempts[1]')
    }
    expect((await server.call(`/practice/attempts/${good.id}`)).status).toBe(404)
  })

  test('recomputes the grade and hash, and reports a reused id as a conflict', async () => {
    const local = sidecar(DAY)
    const server = sidecar(DAY)
    const wrong = await answer(local, 'q-1', mcq, 'Guardrails')
    await server.call('/practice/import', { attempts: [{ ...wrong, correct: 1, contentHash: 'forged' }] })
    expect(await get(server, wrong.id)).toMatchObject({ correct: 0, contentHash: wrong.contentHash })
    const res = await server.call('/practice/import', { attempts: [{ ...wrong, answer: 'RAG' }] })
    expect(res.data).toEqual({ inserted: 0, updated: 0, unchanged: 0, conflicts: [wrong.id] })
    expect((await get(server, wrong.id)).answer).toBe('Guardrails')
  })
})
