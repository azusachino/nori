#!/usr/bin/env bun
import { asc, count, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { parseArgs } from 'node:util'
import { existsSync } from 'node:fs'
import { IMPORT_MAX_ATTEMPTS, type ImportResult } from '../lib/server/attempt-import'
import { databasePath } from '../lib/server/config'
import { openDatabase } from '../lib/server/database'
import { practiceAttempts, sidecarAssessments, sidecarSchema, sidecarTutorTurns } from '../lib/server/schema'
import { toPracticeAttempt, type PracticeAttempt } from '../lib/server/sidecar'

const USAGE = 'Usage: bun run sync --to <sidecar URL ending in /api/nori/v1> [--course <track>/<course>] [--db <path>] [--apply]'
/** Under the server's 1 MB limit, with room for the JSON envelope. */
const BATCH_BYTES = 900_000
const TIMEOUT_MS = 30_000

export type SyncReport = ImportResult & { attempts: number; assessmentsNotSynced: number; tutorTurnsNotSynced: number; applied: boolean }

/** Splits attempts by count and encoded size, keeping their order. */
export function batchAttempts(attempts: PracticeAttempt[], maxBytes = BATCH_BYTES): PracticeAttempt[][] {
  const batches: PracticeAttempt[][] = []
  let bytes = 0
  for (const attempt of attempts) {
    const size = Buffer.byteLength(JSON.stringify(attempt)) + 1
    const current = batches.at(-1)
    if (!current || current.length >= IMPORT_MAX_ATTEMPTS || bytes + size > maxBytes) {
      batches.push([attempt])
      bytes = size
    } else {
      current.push(attempt)
      bytes += size
    }
  }
  return batches
}

/** Copies local practice attempts to another sidecar, one way. Without --apply the target reports what would change. */
export async function runSyncCli(argv = process.argv.slice(2), fetchFn: typeof fetch = fetch): Promise<SyncReport> {
  const { values } = parseArgs({
    args: argv,
    options: {
      to: { type: 'string' },
      course: { type: 'string', short: 'c' },
      db: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
  })
  if (!values.to) throw new Error(USAGE)
  const base = values.to.replace(/\/+$/, '')
  const path = values.db ?? databasePath()
  if (!existsSync(path)) throw new Error(`No Nori database at ${path}.`)

  const health = await fetchFn(`${base}/health`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!health.ok) throw new Error(`The target sidecar answered ${health.status} to a health check. Check the URL.`)
  const { features } = (await health.json()) as { features?: string[] }
  if (!features?.includes('practice-import')) {
    throw new Error('The target sidecar cannot import attempts yet. Upgrade it first; nothing was sent.')
  }

  const db = openDatabase(path)
  let attempts: PracticeAttempt[]
  let assessmentsNotSynced: number
  let tutorTurnsNotSynced: number
  try {
    const orm = drizzle(db, { schema: sidecarSchema })
    attempts = orm
      .select()
      .from(practiceAttempts)
      .where(values.course ? eq(practiceAttempts.courseKey, values.course) : undefined)
      .orderBy(asc(practiceAttempts.createdAt))
      .all()
      .map(toPracticeAttempt)
    assessmentsNotSynced = orm
      .select({ n: count() })
      .from(sidecarAssessments)
      .where(values.course ? eq(sidecarAssessments.courseKey, values.course) : undefined)
      .get()!.n
    tutorTurnsNotSynced = orm
      .select({ n: count() })
      .from(sidecarTutorTurns)
      .where(values.course ? eq(sidecarTutorTurns.courseKey, values.course) : undefined)
      .get()!.n
  } finally {
    db.close()
  }

  const report: SyncReport = {
    attempts: attempts.length,
    assessmentsNotSynced,
    tutorTurnsNotSynced,
    applied: values.apply,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    kept: [],
    conflicts: [],
    rejected: [],
  }
  let done = 0
  for (const batch of batchAttempts(attempts)) {
    const res = await fetchFn(`${base}/practice/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attempts: batch, dryRun: !values.apply }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const data = (await res.json().catch(() => ({}))) as Partial<ImportResult> & { error?: string }
    if (!res.ok) {
      throw new Error(
        `Sync stopped after ${done} of ${attempts.length} attempts: ${data.error ?? `status ${res.status}`} It is safe to run again.`,
      )
    }
    done += batch.length
    report.inserted += data.inserted ?? 0
    report.updated += data.updated ?? 0
    report.unchanged += data.unchanged ?? 0
    report.kept.push(...(data.kept ?? []))
    report.conflicts.push(...(data.conflicts ?? []))
    report.rejected.push(...(data.rejected ?? []))
  }
  return report
}

export function formatSyncReport(r: SyncReport): string {
  const counts = `${r.inserted} new, ${r.updated} updated, ${r.unchanged} unchanged`
  const lines = [
    r.applied ? `Synced ${r.attempts} attempt(s): ${counts}.` : `Dry run, nothing written. ${r.attempts} attempt(s): ${counts}. Add --apply to send them.`,
  ]
  if (r.kept.length) lines.push(`Feedback or note differs from the target, so the target's text was kept: ${r.kept.join(', ')}`)
  if (r.conflicts.length) lines.push(`Not synced, the target has a different answer under the same id: ${r.conflicts.join(', ')}`)
  for (const { id, error } of r.rejected) lines.push(`Not synced, ${id}: ${error}`)
  if (r.assessmentsNotSynced || r.tutorTurnsNotSynced) {
    lines.push(`Staying on this machine: ${r.assessmentsNotSynced} assessment(s) and ${r.tutorTurnsNotSynced} tutor message(s). Sync covers practice attempts only.`)
  }
  return lines.join('\n')
}

if (import.meta.main) {
  try {
    const report = await runSyncCli()
    console.log(formatSyncReport(report))
    if (report.conflicts.length || report.rejected.length) process.exit(1)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
