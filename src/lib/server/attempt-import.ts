import { eq } from 'drizzle-orm'
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import { readJsonResult } from './input'
import { practiceAttempts, sidecarSchema } from './schema'
import {
  FEEDBACK_SOURCE_RE,
  gradeDeterministicExercise,
  hashExerciseSnapshot,
  isDeterministicExerciseType,
  parseExerciseSnapshot,
  UUID_RE,
  validateCourseKey,
  validateExerciseKey,
  validateLessonKey,
} from './sidecar'

export const IMPORT_MAX_ATTEMPTS = 100
export const IMPORT_BODY_LIMIT = 1_048_576
/** Clock difference allowed between the two machines. */
const CLOCK_SKEW_MS = 5 * 60_000

type AttemptInsert = typeof practiceAttempts.$inferInsert
type AttemptRow = Required<AttemptInsert> & { correct: number | null }

export type ImportResult = {
  inserted: number
  updated: number
  unchanged: number
  /** Ids already used here for a different exercise or answer; left alone. */
  conflicts: string[]
}

function isTime(value: unknown, latest: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= latest
}

/** Validates one exported attempt. The hash and the grade are computed here, never taken from the client. */
function parseAttempt(raw: unknown, now: number): AttemptRow | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'must be an object.'
  const a = raw as Record<string, unknown>
  if (typeof a.id !== 'string' || !UUID_RE.test(a.id)) return 'id must be a UUID.'
  const courseKey = validateCourseKey(a.courseKey)
  const lessonKey = validateLessonKey(a.lessonKey)
  const exerciseKey = validateExerciseKey(a.exerciseKey)
  if (!courseKey || lessonKey === null || !exerciseKey) return 'needs a valid courseKey, lessonKey and exerciseKey.'
  const snapshot = parseExerciseSnapshot(a.exerciseSnapshot)
  if ('error' in snapshot) return snapshot.error
  if (typeof a.answer !== 'string' || !a.answer.trim() || a.answer.length > 20000) {
    return 'answer must be a non-empty string up to 20,000 characters.'
  }
  const { feedback = '', feedbackSource = '', ownerNote = '', version = 0 } = a
  if (typeof feedback !== 'string' || feedback.length > 100_000) return 'feedback must be a string up to 100,000 characters.'
  if (typeof feedbackSource !== 'string' || (feedbackSource !== '' && !FEEDBACK_SOURCE_RE.test(feedbackSource))) {
    return 'feedbackSource is not valid.'
  }
  if (typeof ownerNote !== 'string' || ownerNote.length > 10000) return 'ownerNote must be a string up to 10,000 characters.'
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return 'version must be a non-negative integer.'
  const latest = now + CLOCK_SKEW_MS
  if (!isTime(a.createdAt, latest) || !isTime(a.updatedAt, latest) || a.updatedAt < a.createdAt) {
    return 'createdAt and updatedAt must be past times in milliseconds, in order.'
  }
  let answer = a.answer
  let correct: number | null = null
  const deterministic = isDeterministicExerciseType(snapshot.type)
  if (deterministic) {
    const graded = gradeDeterministicExercise(snapshot, answer)
    if (!graded.valid) return graded.error ?? 'answer is not valid.'
    answer = graded.storedAnswer
    correct = graded.correct
  }
  return {
    id: a.id.toLowerCase(),
    courseKey,
    lessonKey,
    exerciseKey,
    contentHash: hashExerciseSnapshot(snapshot),
    exerciseSnapshot: JSON.stringify(snapshot),
    answer,
    correct,
    grading: deterministic ? 'deterministic' : 'unscored',
    feedback,
    advisory: feedback ? 1 : 0,
    feedbackSource,
    ownerNote,
    version,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  }
}

/**
 * `POST /v1/practice/import`: copies attempts recorded on another sidecar, with
 * their original times. All or nothing on invalid input. Repeating a call
 * changes nothing. An attempt already here takes the incoming feedback and note
 * only when the incoming copy is newer, and an empty incoming value never
 * erases text already stored here.
 */
export async function handleAttemptImport(
  orm: BunSQLiteDatabase<typeof sidecarSchema>,
  request: Request,
  now: number,
): Promise<Response> {
  const body = await readJsonResult(request, IMPORT_BODY_LIMIT)
  if (!body.ok && body.reason === 'too-large') {
    return Response.json({ error: 'The import is over 1 MB. Send fewer attempts at a time.' }, { status: 413 })
  }
  const attempts = body.ok ? (body.data as { attempts?: unknown } | null)?.attempts : undefined
  if (!Array.isArray(attempts) || attempts.length < 1 || attempts.length > IMPORT_MAX_ATTEMPTS) {
    return Response.json({ error: `Provide 1 to ${IMPORT_MAX_ATTEMPTS} attempts.` }, { status: 400 })
  }
  const rows: AttemptRow[] = []
  for (const [index, raw] of attempts.entries()) {
    const row = parseAttempt(raw, now)
    if (typeof row === 'string') return Response.json({ error: `attempts[${index}]: ${row}` }, { status: 400 })
    rows.push(row)
  }

  const result = orm.transaction((tx): ImportResult => {
    const counts: ImportResult = { inserted: 0, updated: 0, unchanged: 0, conflicts: [] }
    for (const row of rows) {
      const stored = tx.select().from(practiceAttempts).where(eq(practiceAttempts.id, row.id)).get()
      if (!stored) {
        tx.insert(practiceAttempts).values(row).run()
        counts.inserted++
      } else if (
        stored.courseKey !== row.courseKey ||
        stored.lessonKey !== row.lessonKey ||
        stored.exerciseKey !== row.exerciseKey ||
        stored.contentHash !== row.contentHash ||
        stored.answer !== row.answer
      ) {
        counts.conflicts.push(row.id)
      } else if (row.updatedAt <= stored.updatedAt) {
        counts.unchanged++
      } else {
        const feedback = row.feedback
          ? { feedback: row.feedback, advisory: 1, feedbackSource: row.feedbackSource }
          : {}
        tx.update(practiceAttempts)
          .set({
            ...feedback,
            ownerNote: row.ownerNote || stored.ownerNote,
            version: Math.max(stored.version + 1, row.version),
            updatedAt: row.updatedAt,
          })
          .where(eq(practiceAttempts.id, row.id))
          .run()
        counts.updated++
      }
    }
    return counts
  })
  return Response.json(result)
}
