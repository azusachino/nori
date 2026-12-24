import { eq } from 'drizzle-orm'
import type { BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import { readJsonResult } from './input'
import { practiceAttempts, sidecarSchema } from './schema'
import {
  FEEDBACK_SOURCE_RE,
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

type AttemptRow = typeof practiceAttempts.$inferSelect

export type ImportResult = {
  inserted: number
  updated: number
  unchanged: number
  /** Ids whose text here differs from the incoming text, and was kept. */
  kept: string[]
  /** Ids already used here for a different exercise or answer; left alone. */
  conflicts: string[]
  /** Attempts that could not be read; the others are still imported. */
  rejected: { id: string; error: string }[]
}

class DryRunRollback extends Error {}

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** Validates one exported attempt. The grade is kept as recorded, so the review schedule does not move. */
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
  if (typeof a.answer !== 'string' || !a.answer || a.answer.length > 20000) {
    return 'answer must be a non-empty string up to 20,000 characters.'
  }
  const deterministic = isDeterministicExerciseType(snapshot.type)
  if (deterministic ? a.correct !== 0 && a.correct !== 1 : a.correct !== null) {
    return 'correct must be 0 or 1 for a graded exercise, and null for an open one.'
  }
  const { feedback = '', feedbackSource = '', ownerNote = '', version = 0 } = a
  if (typeof feedback !== 'string' || feedback.length > 100_000) return 'feedback must be a string up to 100,000 characters.'
  if (typeof feedbackSource !== 'string' || (feedbackSource !== '' && !FEEDBACK_SOURCE_RE.test(feedbackSource))) {
    return 'feedbackSource is not valid.'
  }
  if (typeof ownerNote !== 'string' || ownerNote.length > 10000) return 'ownerNote must be a string up to 10,000 characters.'
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return 'version must be a non-negative integer.'
  if (!isTime(a.createdAt) || !isTime(a.updatedAt)) return 'createdAt and updatedAt must be times in milliseconds.'
  // A machine whose clock was wrong must not block the copy: bring its times into range instead.
  const createdAt = Math.min(a.createdAt, now)
  return {
    id: a.id.toLowerCase(),
    courseKey,
    lessonKey,
    exerciseKey,
    contentHash: hashExerciseSnapshot(snapshot),
    exerciseSnapshot: JSON.stringify(snapshot),
    answer: a.answer,
    correct: a.correct as number | null,
    grading: deterministic ? 'deterministic' : 'unscored',
    feedback,
    advisory: feedback ? 1 : 0,
    feedbackSource,
    ownerNote,
    version,
    importedVersion: version,
    createdAt,
    updatedAt: Math.min(Math.max(a.updatedAt, createdAt), now),
  }
}

/**
 * The columns to write to an attempt already stored here, and whether local
 * text was kept over a different incoming one. Versions decide, not clocks.
 */
function merge(stored: AttemptRow, row: AttemptRow): { set: Partial<AttemptRow> | null; kept: boolean } {
  if (stored.version === stored.importedVersion) {
    // Not edited here since the last import: the incoming copy replaces it, cleared text included.
    if (row.version <= stored.version) {
      // Nothing newer. Text that still differs means the sender went back to an older copy: say so.
      return { set: null, kept: row.feedback !== stored.feedback || row.ownerNote !== stored.ownerNote }
    }
    const { feedback, advisory, feedbackSource, ownerNote, version, importedVersion, updatedAt } = row
    return { set: { feedback, advisory, feedbackSource, ownerNote, version, importedVersion, updatedAt }, kept: false }
  }
  // Edited here: never replace text.
  const differs = (mine: string, theirs: string) => mine !== '' && theirs !== '' && mine !== theirs
  const kept = differs(stored.feedback, row.feedback) || differs(stored.ownerNote, row.ownerNote)
  // Empty fields are filled only by an edit made since the last import, so text cleared here stays cleared.
  if (stored.importedVersion !== null && row.version <= stored.importedVersion) return { set: null, kept }
  const set: Partial<AttemptRow> = {}
  if (!stored.feedback && row.feedback) {
    Object.assign(set, { feedback: row.feedback, advisory: 1, feedbackSource: row.feedbackSource })
  }
  if (!stored.ownerNote && row.ownerNote) set.ownerNote = row.ownerNote
  if (!Object.keys(set).length) return { set: null, kept }
  return {
    set: {
      ...set,
      // Strictly above importedVersion, so the row still counts as edited here.
      version: Math.max(stored.version, row.version) + 1,
      importedVersion: row.version,
      updatedAt: Math.max(stored.updatedAt, row.updatedAt),
    },
    kept,
  }
}

/**
 * `POST /v1/practice/import`: copies attempts recorded on another sidecar, with
 * their original times. Repeating a call changes nothing. With `dryRun` it
 * returns the same counts and writes nothing.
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
  const { attempts, dryRun = false } = (body.ok && body.data ? body.data : {}) as { attempts?: unknown; dryRun?: unknown }
  if (!Array.isArray(attempts) || attempts.length < 1 || attempts.length > IMPORT_MAX_ATTEMPTS) {
    return Response.json({ error: `Provide 1 to ${IMPORT_MAX_ATTEMPTS} attempts.` }, { status: 400 })
  }
  if (typeof dryRun !== 'boolean') return Response.json({ error: 'dryRun must be true or false.' }, { status: 400 })

  const result: ImportResult = { inserted: 0, updated: 0, unchanged: 0, kept: [], conflicts: [], rejected: [] }
  try {
    orm.transaction((tx) => {
      for (const [index, raw] of attempts.entries()) {
        const row = parseAttempt(raw, now)
        if (typeof row === 'string') {
          const id = (raw as { id?: unknown } | null)?.id
          result.rejected.push({ id: typeof id === 'string' ? id : `attempts[${index}]`, error: row })
          continue
        }
        const stored = tx.select().from(practiceAttempts).where(eq(practiceAttempts.id, row.id)).get()
        if (!stored) {
          tx.insert(practiceAttempts).values(row).run()
          result.inserted++
        } else if (
          stored.courseKey !== row.courseKey ||
          stored.lessonKey !== row.lessonKey ||
          stored.exerciseKey !== row.exerciseKey ||
          stored.contentHash !== row.contentHash ||
          stored.answer !== row.answer
        ) {
          result.conflicts.push(row.id)
        } else {
          const { set, kept } = merge(stored, row)
          if (set) tx.update(practiceAttempts).set(set).where(eq(practiceAttempts.id, row.id)).run()
          if (set) result.updated++
          else result.unchanged++
          if (kept) result.kept.push(row.id)
        }
      }
      if (dryRun) throw new DryRunRollback()
    })
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error
  }
  return Response.json(result)
}
