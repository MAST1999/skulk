import { Database } from "bun:sqlite"
import { chmodSync, closeSync, existsSync, openSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { env } from "./env.ts"
import { daemonPID } from "./pid.ts"
import type { MrRecord } from "./forge.ts"
import { defaultSlotSize, Limits, type Status, type Watch } from "./watch.ts"

export interface Hold {
  readonly watchID: string
  readonly slot: string
  readonly sessionID: string
  readonly acquiredAt: number
  readonly expiresAt: number
}

export type Grant =
  | { readonly ok: true; readonly held: number; readonly size: number }
  | { readonly ok: false; readonly reason: string }

/** Pre-rename names: state lived in ~/.local/state/wake/wake.db until the CLI became skulk. */
export const databaseFile = "skulk.db"
export const legacyDatabaseFile = "wake.db"

/** Explicit $SKULK_HOME (or the pre-rename $WAKE_HOME) wins; otherwise ~/.local/state/skulk. */
export function stateDirectory() {
  return env("HOME") ?? join(process.env.HOME ?? "", ".local/state/skulk")
}

/** The pre-rename default directory, migrated automatically when no state directory is set explicitly. */
export function legacyStateDirectory() {
  return env("HOME") === undefined ? join(process.env.HOME ?? "", ".local/state/wake") : undefined
}

export function logDirectory(root = stateDirectory()) {
  return join(root, "logs")
}

/** Creates the private state directory. Everything under it is owner-only. */
export function ensureStateDirectory(root = stateDirectory()) {
  process.umask(0o077)
  mkdirSync(logDirectory(root), { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  return root
}

/** Folds the WAL into the main file, so the database is one file that can be renamed safely. False if busy. */
function checkpoint(path: string) {
  const db = new Database(path)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    const [busy] = db.query("PRAGMA wal_checkpoint(TRUNCATE)").values()[0] ?? []
    if (busy) return false
  } finally {
    db.close()
  }
  if (!existsSync(path + "-wal") || statSync(path + "-wal").size === 0)
    for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true })
  return true
}

const moved = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"

/** Moves `from`'s entries into `to` without overwriting anything already there. */
function mergeDirectory(from: string, to: string) {
  mkdirSync(to, { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(from)) {
    const source = join(from, entry)
    const target = join(to, entry)
    if (entry === "daemon.pid") rmSync(source, { force: true })
    else if (statSync(source).isDirectory() && existsSync(target)) mergeDirectory(source, target)
    else if (!existsSync(target)) renameSync(source, target)
    else if (entry === "daemon.log") renameSync(source, join(to, "daemon.wake.log"))
  }
  try {
    rmdirSync(from)
  } catch {}
}

/**
 * Migrates pre-rename state: ~/.local/state/wake moves to ~/.local/state/skulk, and wake.db becomes
 * skulk.db. Watches, IDs, slots and logs are kept as they are. Idempotent, and safe to call from every
 * process: while a pre-rename daemon is still running it changes nothing and returns the old location.
 */
export function migrateState(root: string, legacyRoot: string | undefined): { root: string; database: string } {
  const database = join(root, databaseFile)
  const pending = () =>
    !existsSync(database) &&
    ((legacyRoot !== undefined && legacyRoot !== root && existsSync(join(legacyRoot, legacyDatabaseFile))) || existsSync(join(root, legacyDatabaseFile)))
  if (!pending() && !(legacyRoot && legacyRoot !== root && existsSync(legacyRoot))) return { root, database }
  return withMigrationLock(root, () => migrateUnlocked(root, legacyRoot))
}

/** Serializes migrations across processes, so no process writes the old database while another moves it. */
function withMigrationLock<T>(root: string, run: () => T): T {
  const lock = `${root}.migrating`
  mkdirSync(dirname(root), { recursive: true })
  const deadline = Date.now() + 15_000
  while (true) {
    try {
      closeSync(openSync(lock, "wx", 0o600))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true })
      } catch {}
      if (Date.now() > deadline) throw new Error(`state migration is locked by ${lock}; remove it if no skulk process is running`)
      Bun.sleepSync(25)
    }
  }
  try {
    return run()
  } finally {
    rmSync(lock, { force: true })
  }
}

function migrateUnlocked(root: string, legacyRoot: string | undefined): { root: string; database: string } {
  const database = join(root, databaseFile)
  if (legacyRoot && legacyRoot !== root && existsSync(legacyRoot)) {
    const legacyDatabase = join(legacyRoot, legacyDatabaseFile)
    if (existsSync(legacyDatabase) && !existsSync(database)) {
      if (daemonPID(legacyRoot) !== undefined) return { root: legacyRoot, database: legacyDatabase }
      if (!checkpoint(legacyDatabase)) return { root: legacyRoot, database: legacyDatabase }
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 })
        renameSync(legacyDatabase, database)
      } catch (error) {
        if (!moved(error) || !existsSync(database)) throw error
      }
    }
    if (!existsSync(legacyDatabase)) {
      try {
        mergeDirectory(legacyRoot, root)
      } catch (error) {
        if (!moved(error)) throw error
      }
    }
  }
  const legacyDatabase = join(root, legacyDatabaseFile)
  if (!existsSync(database) && existsSync(legacyDatabase)) {
    if (daemonPID(root) !== undefined) return { root, database: legacyDatabase }
    if (!checkpoint(legacyDatabase)) return { root, database: legacyDatabase }
    try {
      renameSync(legacyDatabase, database)
    } catch (error) {
      if (!moved(error) || !existsSync(database)) throw error
    }
  }
  return { root, database }
}

export class Store {
  readonly db: Database
  readonly root: string

  constructor(root?: string) {
    const state = migrateState(root ?? stateDirectory(), root === undefined ? legacyStateDirectory() : undefined)
    this.root = ensureStateDirectory(state.root)
    this.db = new Database(state.database, { create: true })
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec("PRAGMA busy_timeout = 5000")
    this.db.exec(`CREATE TABLE IF NOT EXISTS watches (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL
    )`)
    this.db.exec("CREATE INDEX IF NOT EXISTS watches_status ON watches(status)")
    this.db.exec("CREATE TABLE IF NOT EXISTS slots (name TEXT PRIMARY KEY, size INTEGER, last_grant_at INTEGER)")
    this.db.exec(`CREATE TABLE IF NOT EXISTS holds (
      watch_id TEXT PRIMARY KEY,
      slot TEXT NOT NULL,
      session_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`)
    // Version 1 is the schema above; bump it with a migration when the schema changes.
    if (this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version === 0) this.db.exec("PRAGMA user_version = 1")
    this.migrate()
    chmodSync(state.database, 0o600)
  }

  /**
   * Version 2 adds review-watch tables (and `meta`). Additive and idempotent: an older daemon opening a
   * v2 database only creates its v1 tables if missing and never reads these, so its watches keep working.
   */
  private migrate() {
    this.db.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS review_mrs (
        watch_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        host TEXT,
        record TEXT,
        added_at INTEGER NOT NULL,
        remind_at INTEGER,
        ended_state TEXT,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_error_at INTEGER,
        last_error_reason TEXT,
        degraded_at INTEGER,
        checked_at INTEGER,
        PRIMARY KEY (watch_id, ref)
      )`)
      this.db.exec(`CREATE TABLE IF NOT EXISTS review_events (
        watch_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at INTEGER NOT NULL,
        ref TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        detail TEXT,
        acked_at INTEGER,
        PRIMARY KEY (watch_id, seq)
      )`)
      // Sequence numbers never go back, even after `skulk mr remove` deletes the newest events, so an
      // `ack --through N` can never cover an event created later under a reused number.
      this.db.exec("CREATE TABLE IF NOT EXISTS review_seqs (watch_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)")
      this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      // Added after the first v2 tables; an earlier v2 database gets the column here.
      const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(review_mrs)").all().map((column) => column.name)
      if (!columns.includes("last_error_reason")) this.db.exec("ALTER TABLE review_mrs ADD COLUMN last_error_reason TEXT")
      if (this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version < 2) this.db.exec("PRAGMA user_version = 2")
    }).immediate()
  }

  /** Runs `run` in one IMMEDIATE transaction (a write lock up front, so read-then-write cannot race). */
  atomically<T>(run: () => T): T {
    return this.db.transaction(run).immediate()
  }

  /** Deletes ended watches (and returns their IDs) that ended before `before`. */
  prune(before: number) {
    return this.db.transaction(() => {
      const ended = this.list(["done", "expired", "failed", "cancelled", "undeliverable"]).filter((watch) => (watch.endedAt ?? watch.firedAt ?? watch.createdAt) < before)
      const remove = this.db.query("DELETE FROM watches WHERE id = ?")
      for (const watch of ended) remove.run(watch.id)
      // Foreign keys are off, so review rows go explicitly; this also sweeps rows a pre-v2 daemon orphaned.
      for (const table of ["review_mrs", "review_events", "review_seqs"])
        this.db.exec(`DELETE FROM ${table} WHERE watch_id NOT IN (SELECT id FROM watches)`)
      return ended.map((watch) => watch.id)
    }).immediate()
  }

  insert(watch: Watch) {
    this.db
      .query("INSERT INTO watches (id, name, status, created_at, data) VALUES (?, ?, ?, ?, ?)")
      .run(watch.id, watch.name, watch.status, watch.createdAt, JSON.stringify(watch))
  }

  /** Insert unless the open-watch cap or a name clash would be exceeded; checked atomically. */
  insertChecked(watch: Watch, maxOpen: number) {
    return this.db.transaction(() => {
      const open = this.open()
      if (open.length >= maxOpen)
        throw new Error(`too many open watches (${open.length}/${maxOpen}); cancel some with \`skulk cancel\``)
      if (open.some((other) => other.name === watch.name))
        throw new Error(`an open watch is already named ${watch.name}; pick another --name`)
      this.insert(watch)
    }).immediate()
  }

  /**
   * Compare-and-set on status, so a watch cancelled while its check was running is never overwritten
   * by the daemon's stale copy.
   */
  update(watch: Watch, expected: Status) {
    const result = this.db
      .query("UPDATE watches SET name = ?, status = ?, data = ? WHERE id = ? AND status = ?")
      .run(watch.name, watch.status, JSON.stringify(watch), watch.id, expected)
    return result.changes === 1
  }

  /**
   * Merges `patch` into the stored watch (JSON merge patch: `undefined` deletes a key) if its status is
   * one of `expected`. Unlike `update`, it writes only the keys given, so writers that own disjoint keys
   * (the daemon's wake bookkeeping, the CLI's review config) never overwrite each other's changes.
   */
  patch(id: string, expected: Status | readonly Status[], patch: Partial<Record<keyof Watch, unknown>>) {
    const statuses = typeof expected === "string" ? [expected] : expected
    const json = JSON.stringify(patch, (_key, value) => (value === undefined ? null : value))
    const result = this.db
      .query(
        `UPDATE watches SET data = json_patch(data, ?1), status = json_extract(json_patch(data, ?1), '$.status')
         WHERE id = ?2 AND status IN (${statuses.map(() => "?").join(", ")})`,
      )
      .run(json, id, ...statuses)
    return result.changes === 1
  }

  getMeta(key: string) {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value
  }

  setMeta(key: string, value: string) {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
  }

  reviewMrs(watchID: string): ReviewMr[] {
    return this.db
      .query<ReviewMrRow, [string]>("SELECT * FROM review_mrs WHERE watch_id = ? ORDER BY added_at, ref")
      .all(watchID)
      .map(fromReviewRow)
  }

  /** Registers refs (a new MR has no record: the daemon takes its first snapshot silently). Returns the refs that were new. */
  addReviewRefs(watchID: string, refs: readonly { readonly ref: string; readonly host?: string }[], now: number) {
    const insert = this.db.query("INSERT INTO review_mrs (watch_id, ref, host, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    return refs.filter((ref) => insert.run(watchID, ref.ref, ref.host ?? null, now).changes === 1).map((ref) => ref.ref)
  }

  /** Drops MRs and their events together, so a check in flight cannot bring either back. */
  removeReviewRefs(watchID: string, refs: readonly string[]) {
    return this.atomically(() =>
      refs.filter((ref) => {
        const removed = this.db.query("DELETE FROM review_mrs WHERE watch_id = ? AND ref = ?").run(watchID, ref).changes === 1
        this.db.query("DELETE FROM review_events WHERE watch_id = ? AND ref = ?").run(watchID, ref)
        return removed
      }),
    )
  }

  reviewEvents(watchID: string, options: { readonly unacked?: boolean } = {}): ReviewEvent[] {
    return this.db
      .query<ReviewEventRow, [string]>(`SELECT * FROM review_events WHERE watch_id = ?${options.unacked ? " AND acked_at IS NULL" : ""} ORDER BY seq`)
      .all(watchID)
      .map((row) => ({
        watchID: row.watch_id,
        seq: row.seq,
        at: row.at,
        ref: row.ref,
        kind: row.kind as ReviewEventKind,
        text: row.text,
        detail: row.detail ? (JSON.parse(row.detail) as ReviewEventDetail) : undefined,
        ackedAt: row.acked_at ?? undefined,
      }))
  }

  lastReviewSeq(watchID: string) {
    return this.db.query<{ last_seq: number }, [string]>("SELECT last_seq FROM review_seqs WHERE watch_id = ?").get(watchID)?.last_seq ?? 0
  }

  /** Acknowledges events up to and including `through`; refuses a number no event has had yet. */
  ackReview(watchID: string, through: number, now: number) {
    return this.atomically(() => {
      const last = this.lastReviewSeq(watchID)
      if (through > last) throw new Error(`there is no event #${through} yet (the latest is #${last}); ack only what \`skulk mr pending\` showed`)
      return this.db.query("UPDATE review_events SET acked_at = ? WHERE watch_id = ? AND seq <= ? AND acked_at IS NULL").run(now, watchID, through).changes
    })
  }

  /**
   * Writes one MR's check result and appends its events in one transaction. Does nothing (and returns
   * undefined) when the MR was removed or the watch ended while the check ran, so neither comes back.
   */
  saveReviewCheck(watchID: string, ref: string, state: ReviewMrState, events: readonly NewReviewEvent[], now: number): number[] | undefined {
    return this.atomically(() => {
      const open = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM watches WHERE id = ? AND status IN ('active', 'firing')").get(watchID)!.n
      if (open === 0) return undefined
      const changed = this.db
        .query(
          `UPDATE review_mrs SET record = ?, ended_state = ?, consecutive_errors = ?, last_error = ?, last_error_reason = ?, last_error_at = ?, degraded_at = ?, remind_at = ?, checked_at = ?
           WHERE watch_id = ? AND ref = ?`,
        )
        .run(
          state.record ? JSON.stringify(state.record) : null,
          state.endedState ?? null,
          state.consecutiveErrors,
          state.lastError ?? null,
          state.lastErrorReason ?? null,
          state.lastErrorAt ?? null,
          state.degradedAt ?? null,
          state.remindAt ?? null,
          now,
          watchID,
          ref,
        ).changes
      if (changed === 0) return undefined
      let seq = this.lastReviewSeq(watchID)
      const insert = this.db.query("INSERT INTO review_events (watch_id, seq, at, ref, kind, text, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
      const seqs = events.map((event) => {
        insert.run(watchID, ++seq, now, ref, event.kind, event.text, event.detail ? JSON.stringify(event.detail) : null)
        return seq
      })
      if (seqs.length > 0)
        this.db.query("INSERT INTO review_seqs (watch_id, last_seq) VALUES (?, ?) ON CONFLICT(watch_id) DO UPDATE SET last_seq = excluded.last_seq").run(watchID, seq)
      return seqs
    })
  }

  get(id: string) {
    const row = this.db.query<{ data: string }, [string]>("SELECT data FROM watches WHERE id = ?").get(id)
    return row ? (JSON.parse(row.data) as Watch) : undefined
  }

  /** Resolve an ID, or a name (preferring the newest open watch with that name). */
  find(ref: string) {
    const byID = this.get(ref)
    if (byID) return byID
    const row = this.db
      .query<{ data: string }, [string]>(
        "SELECT data FROM watches WHERE name = ? ORDER BY status IN ('active', 'firing') DESC, created_at DESC LIMIT 1",
      )
      .get(ref)
    return row ? (JSON.parse(row.data) as Watch) : undefined
  }

  list(statuses?: readonly Status[], limit = 200) {
    const rows = statuses
      ? this.db
          .query<{ data: string }, string[]>(
            `SELECT data FROM watches WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at DESC`,
          )
          .all(...statuses)
      : this.db.query<{ data: string }, [number]>("SELECT data FROM watches ORDER BY created_at DESC LIMIT ?").all(limit)
    return rows.map((row) => JSON.parse(row.data) as Watch)
  }

  open() {
    return this.list(["active", "firing"])
  }

  slotSize(slot: string) {
    const row = this.db.query<{ size: number | null }, [string]>("SELECT size FROM slots WHERE name = ?").get(slot)
    return row?.size ?? defaultSlotSize(slot)
  }

  setSlotSize(slot: string, size: number) {
    this.db
      .query("INSERT INTO slots (name, size) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET size = excluded.size")
      .run(slot, size)
  }

  lastGrantAt(slot: string) {
    return this.db.query<{ last_grant_at: number | null }, [string]>("SELECT last_grant_at FROM slots WHERE name = ?").get(slot)?.last_grant_at ?? undefined
  }

  /**
   * Grant `watch` a place in its slot, atomically. Waiters are served first come, first served: only the
   * oldest active waiter for the slot can be granted, and only while the slot has room.
   */
  acquire(watch: Watch, now: number): Grant {
    const slot = watch.slot!
    return this.db.transaction((): Grant => {
      this.db.query("DELETE FROM holds WHERE expires_at <= ?").run(now)
      const size = this.slotSize(slot)
      const held = this.db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM holds WHERE slot = ?").get(slot)!.count
      if (held >= size) return { ok: false, reason: `slot ${slot} full (${held}/${size})` }
      const first = this.open()
        .filter((other) => other.status === "active" && other.slot === slot)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0]
      if (first && first.id !== watch.id) return { ok: false, reason: `queued behind ${first.name}` }
      this.db
        .query("INSERT OR REPLACE INTO holds (watch_id, slot, session_id, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)")
        .run(watch.id, slot, watch.sessionID, now, now + (watch.holdMs ?? Limits.defaultHoldMs))
      this.db
        .query("INSERT INTO slots (name, last_grant_at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET last_grant_at = excluded.last_grant_at")
        .run(slot, now)
      return { ok: true, held: held + 1, size }
    }).immediate()
  }

  holds(slot?: string): Hold[] {
    const rows = slot
      ? this.db.query<HoldRow, [string]>("SELECT * FROM holds WHERE slot = ? ORDER BY acquired_at").all(slot)
      : this.db.query<HoldRow, []>("SELECT * FROM holds ORDER BY slot, acquired_at").all()
    return rows.map((row) => ({ watchID: row.watch_id, slot: row.slot, sessionID: row.session_id, acquiredAt: row.acquired_at, expiresAt: row.expires_at }))
  }

  release(watchID: string) {
    return this.db.query("DELETE FROM holds WHERE watch_id = ?").run(watchID).changes === 1
  }

  close() {
    this.db.close()
  }
}

interface HoldRow {
  watch_id: string
  slot: string
  session_id: string
  acquired_at: number
  expires_at: number
}

export type ReviewEventKind =
  | "approval-added"
  | "approval-changed"
  | "approval-reset"
  | "comment"
  | "changes-requested"
  | "pipeline-failed"
  | "pipeline-passed"
  | "pipeline-canceled"
  | "conflict"
  | "merged"
  | "closed"
  | "reminder"
  | "degraded"

/** Structured facts behind an event's text (usernames and counts only, never note bodies). */
export interface ReviewEventDetail {
  readonly authors?: readonly string[]
  readonly count?: number
  readonly threads?: number
}

export interface NewReviewEvent {
  readonly kind: ReviewEventKind
  readonly text: string
  readonly detail?: ReviewEventDetail
}

export interface ReviewEvent extends NewReviewEvent {
  readonly watchID: string
  readonly seq: number
  readonly at: number
  readonly ref: string
  readonly ackedAt?: number
}

/** The daemon-owned state of one registered MR. */
export interface ReviewMrState {
  /** Undefined until the first (silent, baseline) snapshot. */
  readonly record?: MrRecord
  readonly endedState?: "merged" | "closed"
  readonly consecutiveErrors: number
  /** The raw error line; it can quote server output, so it is shown only clipped and quoted. */
  readonly lastError?: string
  /** skulk's classification of the failure (HTTP status, timeout, …), safe to show as is. */
  readonly lastErrorReason?: string
  /** When the current run of failed checks started. */
  readonly lastErrorAt?: number
  /** Set once a degraded event was emitted for the current outage; cleared on recovery. */
  readonly degradedAt?: number
  readonly remindAt?: number
}

export interface ReviewMr extends ReviewMrState {
  readonly watchID: string
  readonly ref: string
  readonly host?: string
  readonly addedAt: number
  readonly checkedAt?: number
}

interface ReviewMrRow {
  watch_id: string
  ref: string
  host: string | null
  record: string | null
  added_at: number
  remind_at: number | null
  ended_state: string | null
  consecutive_errors: number
  last_error: string | null
  last_error_at: number | null
  last_error_reason: string | null
  degraded_at: number | null
  checked_at: number | null
}

interface ReviewEventRow {
  watch_id: string
  seq: number
  at: number
  ref: string
  kind: string
  text: string
  detail: string | null
  acked_at: number | null
}

const fromReviewRow = (row: ReviewMrRow): ReviewMr => ({
  watchID: row.watch_id,
  ref: row.ref,
  host: row.host ?? undefined,
  record: row.record ? (JSON.parse(row.record) as MrRecord) : undefined,
  addedAt: row.added_at,
  remindAt: row.remind_at ?? undefined,
  endedState: (row.ended_state as "merged" | "closed" | null) ?? undefined,
  consecutiveErrors: row.consecutive_errors,
  lastError: row.last_error ?? undefined,
  lastErrorReason: row.last_error_reason ?? undefined,
  lastErrorAt: row.last_error_at ?? undefined,
  degradedAt: row.degraded_at ?? undefined,
  checkedAt: row.checked_at ?? undefined,
})
