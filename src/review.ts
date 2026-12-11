import { displayRef, type MrRecord, type MrSnapshot } from "./forge.ts"
import type { NewReviewEvent, ReviewEvent, ReviewEventKind, ReviewMr } from "./store.ts"
import { clip, formatDuration, formatTime, relative } from "./text.ts"
import { reviewKinds, type ReviewCondition, type ReviewKind, type Watch } from "./watch.ts"

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

export const Review = {
  /** Fixed: review state changes on a human timescale, and every check costs API calls. */
  intervalMs: 5 * minute,
  defaultMaxAgeMs: 7 * day,
  maxAgeMs: 30 * day,
  minRemindMs: 30 * minute,
  /** Consecutive failed checks of one MR (an hour at the fixed interval) before a degraded event. */
  degradedAfter: 12,
  /** Re-wakes per unacknowledged batch, after the first wake. */
  maxRewakes: 8,
  sessionCheckMs: hour,
  /** Time one check may spend reading MRs before deferring the rest to the next check. */
  checkBudgetMs: 2 * minute,
  /** Spread of catch-up checks after downtime, so every review watch does not hit the API at once. */
  maxJitterMs: 20_000,
} as const

export const defaultKinds: readonly ReviewKind[] = ["approval", "comment", "changes-requested", "pipeline", "conflict", "merged"]

export const reviewName = (sessionID: string) => `mr:${sessionID}`

/** Parses `--on approval,comment,…`. `reminder` needs `--remind-after` (checked by the caller). */
export function parseKinds(text: string): ReviewKind[] {
  const kinds = text.split(",").map((kind) => kind.trim()).filter(Boolean)
  if (kinds.length === 0) throw new Error(`--on needs at least one of ${reviewKinds.join(", ")}`)
  for (const kind of kinds) if (!(reviewKinds as readonly string[]).includes(kind)) throw new Error(`unknown --on kind ${kind} (use ${reviewKinds.join(", ")})`)
  return [...new Set(kinds)] as ReviewKind[]
}

/** Delay before re-wake number `n` (1-based) of the same unacknowledged batch: 30m, 1h, 2h, then 8h. */
export function rewakeDelay(n: number) {
  return [30 * minute, hour, 2 * hour][n - 1] ?? 8 * hour
}

/** A stable 0–20s offset per watch. */
export function jitterMs(id: string) {
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % (Review.maxJitterMs + 1)
}

const names = (list: readonly string[]) => [...new Set(list)].join(", ")
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

export interface DiffOptions {
  readonly kinds: readonly ReviewKind[]
  /** The account's own username, whose notes are skipped; undefined reports every author. */
  readonly self?: string
}

/**
 * Events between two whole snapshots of one MR. Head-SHA changes are not events; an approval reset is
 * reported as one (and says it followed a push when the SHA moved). Only terminal pipeline states count.
 */
export function diffSnapshots(old: MrRecord, next: MrSnapshot, options: DiffOptions): NewReviewEvent[] {
  const on = (kind: ReviewKind) => options.kinds.includes(kind)
  const events: NewReviewEvent[] = []
  if (on("merged") && old.state === "open" && next.state !== "open")
    events.push({ kind: next.state === "merged" ? "merged" : "closed", text: next.state === "merged" ? "merged" : "closed without merging" })
  if (on("approval")) {
    const added = next.approvers.filter((name) => !old.approvers.includes(name))
    const removed = old.approvers.filter((name) => !next.approvers.includes(name))
    if (removed.length > 0 && next.approvers.length === 0)
      events.push({
        kind: "approval-reset",
        text: `approvals reset${old.sha !== next.sha ? " after a push" : ""} (had: ${names(removed)})`,
        detail: { authors: removed },
      })
    else if (removed.length > 0)
      events.push({
        kind: "approval-changed",
        text: `approval withdrawn by ${names(removed)}${added.length ? `; approved by ${names(added)}` : ""}`,
        detail: { authors: [...removed, ...added] },
      })
    else if (added.length > 0) events.push({ kind: "approval-added", text: `approval added by ${names(added)}`, detail: { authors: added } })
  }
  if (on("comment")) {
    const notes = next.newNotes.filter((note) => note.author !== options.self)
    if (notes.length > 0) {
      const authors = [...new Set(notes.map((note) => note.author))]
      const threads = notes.filter((note) => note.opensUnresolvedThread).length
      events.push({
        kind: "comment",
        text: `${plural(notes.length, "new comment")} (${authors.join(", ")})${threads ? `, ${plural(threads, "new unresolved thread")}` : ""}`,
        detail: { authors, count: notes.length, threads },
      })
    }
  }
  if (on("changes-requested")) {
    const newRequesters = next.changesRequestedBy.filter((name) => !old.changesRequestedBy.includes(name))
    if (next.changesRequested && (!old.changesRequested || newRequesters.length > 0))
      events.push({
        kind: "changes-requested",
        text: `changes requested${newRequesters.length ? ` by ${names(newRequesters)}` : ""}`,
        detail: newRequesters.length ? { authors: newRequesters } : undefined,
      })
  }
  if (on("pipeline")) {
    const terminal = { success: "pipeline-passed", failed: "pipeline-failed", canceled: "pipeline-canceled" } as const
    const kind = terminal[next.pipeline as keyof typeof terminal]
    const changed = next.pipeline !== old.pipeline || (next.pipelineId !== undefined && next.pipelineId !== old.pipelineId)
    if (kind && changed) events.push({ kind, text: `pipeline ${next.pipeline === "success" ? "passed" : next.pipeline}` })
  }
  if (on("conflict") && next.hasConflicts && !old.hasConflicts) events.push({ kind: "conflict", text: "has merge conflicts" })
  return events
}

/** What the MR is waiting on, for `skulk mr status`. */
export function waitingOn(mr: ReviewMr) {
  if (mr.endedState) return mr.endedState
  if (mr.consecutiveErrors > 0) return `error: ${mr.lastErrorReason ?? "check failed"} since ${formatTime(mr.lastErrorAt ?? mr.checkedAt ?? 0)}`
  const record = mr.record
  if (!record) return "first check"
  if (record.hasConflicts) return "conflict"
  if (record.changesRequested) return "changes requested"
  if (record.pipeline === "failed" || record.pipeline === "canceled" || record.pipeline === "running" || record.pipeline === "pending") return "pipeline"
  if (record.mergeStatus === "draft_status") return "draft"
  if (record.approvers.length === 0 || record.mergeStatus === "not_approved") return "approval"
  if (record.unresolvedThreads > 0 || record.mergeStatus === "discussions_not_resolved") return "review"
  if (record.mergeStatus === "mergeable" || record.mergeStatus === "can_be_merged") return "ready to merge"
  return record.mergeStatus
}

/** Text a remote server controls (titles, error lines): one clipped line in backticks, so it reads as data. */
export const quoteRemote = (text: string, max = 80) => `\`${clip(text, max).replace(/`/g, "'")}\``

/** The per-MR facts `status` and `pending` print. Titles and error lines are other people's text: clipped and quoted. */
export function describeMr(mr: ReviewMr) {
  const record = mr.record
  const parts = [displayRef(mr.ref) + (mr.host ? ` @${mr.host}` : "")]
  if (record) {
    parts.push(
      quoteRemote(record.title, 60),
      record.state,
      `sha ${record.sha.slice(0, 8)}`,
      `approved by ${record.approvers.length ? record.approvers.join(", ") : "nobody"}`,
      plural(record.unresolvedThreads, "unresolved thread"),
      `pipeline ${record.pipeline}`,
      `merge status ${record.mergeStatus}`,
    )
  }
  parts.push(`waiting on: ${waitingOn(mr)}`)
  if (mr.consecutiveErrors > 0 && mr.lastError) parts.push(`last error ${quoteRemote(mr.lastError, 160)}`)
  return parts.join(" · ")
}

/** One line per MR: counts by kind, usernames and refs only, never note bodies or titles. */
export function summarizeEvents(events: readonly ReviewEvent[]) {
  const byRef = new Map<string, ReviewEvent[]>()
  for (const event of events) byRef.set(event.ref, [...(byRef.get(event.ref) ?? []), event])
  return [...byRef].map(([ref, list]) => {
    const parts: string[] = []
    const comments = list.filter((event) => event.kind === "comment")
    const order: ReviewEventKind[] = ["merged", "closed", "approval-added", "approval-changed", "approval-reset", "changes-requested", "comment", "pipeline-failed", "pipeline-passed", "pipeline-canceled", "conflict", "reminder", "degraded"]
    for (const kind of order) {
      if (kind === "comment") {
        if (comments.length === 0) continue
        const count = comments.reduce((sum, event) => sum + (event.detail?.count ?? 1), 0)
        const threads = comments.reduce((sum, event) => sum + (event.detail?.threads ?? 0), 0)
        const authors = names(comments.flatMap((event) => event.detail?.authors ?? []))
        parts.push(`${plural(count, "new comment")}${authors ? ` (${authors})` : ""}${threads ? `, ${plural(threads, "new unresolved thread")}` : ""}`)
        continue
      }
      // Pipelines report only the latest outcome; other kinds keep each distinct line.
      const matching = kind.startsWith("pipeline-") ? list.filter((event) => event.kind.startsWith("pipeline-")).slice(-1).filter((event) => event.kind === kind) : list.filter((event) => event.kind === kind)
      for (const text of new Set(matching.map((event) => event.text))) parts.push(text)
    }
    return `${displayRef(ref)}: ${parts.join("; ")}`
  })
}

export type ReviewWakeKind = "events" | "rewake" | "met" | "expired"

/** The prompt queued into the owning session. Event lines are built from usernames and refs only. */
export function reviewWakeText(
  watch: Watch,
  condition: ReviewCondition,
  events: readonly ReviewEvent[],
  kind: ReviewWakeKind,
  options: {
    readonly now: number
    readonly self?: readonly string[]
    readonly rewake?: number
    /** Events up to this number were in an earlier wake. */
    readonly seenThrough?: number
  },
) {
  const lines: string[] = []
  const through = events.at(-1)?.seq
  if (kind === "met") lines.push(`✅ Skulk review: every merge request in ${watch.name} is merged or closed; the watch has ended.`)
  else if (kind === "expired")
    lines.push(`⌛ Skulk review: ${watch.name} reached its max age (${formatDuration(condition.maxAgeMs)}) and has ended.`)
  else if (kind === "rewake")
    lines.push(`🔁 Skulk review: ${plural(events.length, "event")} in ${watch.name} still unacknowledged (reminder ${options.rewake ?? 1}).`)
  else {
    const fresh = events.filter((event) => event.seq > (options.seenThrough ?? 0)).length
    const older = events.length - fresh
    lines.push(`👀 Skulk review: ${plural(fresh, "new event")} on your merge requests (${watch.name})${older ? `, plus ${older} from an earlier wake still unacknowledged` : ""}.`)
  }
  for (const line of summarizeEvents(events)) lines.push(`- ${clip(line, 400)}`)
  if (events.length === 0 && kind !== "events") lines.push("No unacknowledged events.")
  if (condition.ignoreSelf)
    lines.push(
      options.self && options.self.length > 0
        ? `Comments by the account itself (${options.self.map((name) => `@${name}`).join(", ")}) are ignored.`
        : "Comments by the account glab is logged in as are ignored.",
    )
  lines.push(`${kind === "met" || kind === "expired" ? "Originally asked" : "Next"}: ${clip(watch.instruction, 1500)}`)
  if (through !== undefined) lines.push(`Run: \`skulk mr pending\` for details, then \`skulk mr ack --through ${through}\`.`)
  if (kind === "events" || kind === "rewake") lines.push(`Stop watching: \`skulk mr stop\`. Started ${relative(watch.createdAt, options.now)}.`)
  return lines.join("\n")
}