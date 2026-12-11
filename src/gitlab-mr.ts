import type { RunResult } from "./condition.ts"
import type { MrForge, MrNote, MrRef, MrSnapshot, PipelineStatus, Probe } from "./forge.ts"
import { glabBinary } from "./system.ts"

export const gitlabDefaultHost = "gitlab.com"

/**
 * Approvals, discussions and reviewers are re-read only when the MR object says something moved
 * (updated_at, user note count, head SHA or merge status), and in full every `fullEvery` checks as a
 * safety net for changes that do not touch those fields. That keeps a quiet MR at one GET per check.
 */
export const fullEvery = 6

/** Discussion lists carry note bodies; `glab api` here has no --jq, so allow far more than the 64KB default. */
export const maxOutputBytes = 8 * 1024 * 1024

interface GlMr {
  readonly state?: string
  readonly sha?: string
  readonly title?: string
  readonly web_url?: string
  readonly detailed_merge_status?: string
  readonly merge_status?: string
  readonly has_conflicts?: boolean
  readonly head_pipeline?: { readonly id?: number; readonly status?: string } | null
  readonly user_notes_count?: number
  readonly updated_at?: string
}

interface GlDiscussion {
  readonly id?: string
  readonly individual_note?: boolean
  readonly notes?: readonly {
    readonly id?: number
    readonly author?: { readonly username?: string }
    readonly system?: boolean
    readonly resolvable?: boolean
    readonly resolved?: boolean
  }[]
}

/** Usernames come from the forge: keep only characters a username can have, so they read as data. */
export const safeName = (name: unknown) => String(name ?? "").replace(/[^\w.-]/g, "").slice(0, 64) || "?"

function failure(label: string, result: RunResult) {
  if (result.error !== undefined) return new Error(`${label}: ${result.error}`)
  if (result.timedOut) return new Error(`${label} timed out`)
  if (result.truncated) return new Error(`${label}: output too large`)
  if (result.exitCode !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").at(-1) ?? ""
    return new Error(`${label} exit ${result.exitCode}${detail ? `: ${detail.slice(0, 200)}` : ""}`)
  }
  return undefined
}

function parseJson<T>(label: string, text: string): T | Error {
  try {
    return JSON.parse(text) as T
  } catch {
    return new Error(`could not parse ${label} JSON`)
  }
}

/** `--output ndjson` prints one array element per line, across all pages. */
function parseLines<T>(label: string, text: string): T[] | Error {
  const items: T[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const item = parseJson<T>(label, line)
    if (item instanceof Error) return item
    items.push(item)
  }
  return items
}

export function pipelineStatus(status: string | undefined): PipelineStatus {
  if (status === undefined) return "none"
  if (status === "success" || status === "failed" || status === "canceled" || status === "running") return status
  if (["created", "pending", "preparing", "waiting_for_resource", "scheduled", "canceling", "waiting_for_callback"].includes(status)) return "pending"
  return "other"
}

export function mrState(state: string | undefined): MrSnapshot["state"] | undefined {
  if (state === "opened" || state === "locked") return "open"
  if (state === "merged" || state === "closed") return state
  return undefined
}

/** The thread-level view of discussions: unresolved count, highest note ID, and notes newer than `after`. */
export function readDiscussions(discussions: readonly GlDiscussion[], after: number | undefined) {
  let lastNoteId = after ?? 0
  let unresolvedThreads = 0
  const newNotes: MrNote[] = []
  for (const discussion of discussions) {
    const notes = discussion.notes ?? []
    const unresolved = notes.some((note) => note.resolvable && !note.resolved)
    if (unresolved) unresolvedThreads++
    notes.forEach((note, index) => {
      const id = note.id ?? 0
      lastNoteId = Math.max(lastNoteId, id)
      if (note.system || after === undefined || id <= after) return
      newNotes.push({ id, author: safeName(note.author?.username), opensUnresolvedThread: index === 0 && unresolved && !discussion.individual_note })
    })
  }
  return { lastNoteId, unresolvedThreads, newNotes: newNotes.sort((a, b) => a.id - b.id) }
}

/** GitLab merge requests through `glab api`. Every call is a plain GET: no method, field or body flags. */
export function gitlabForge(glab = glabBinary()): MrForge {
  const api = (host: string | undefined, path: string, extra: readonly string[] = []) => [glab, "api", "--hostname", host ?? gitlabDefaultHost, ...extra, path]
  const base = (ref: MrRef) => `projects/${encodeURIComponent(ref.project)}/merge_requests/${ref.iid}`
  return {
    async snapshot(ref, probe, previous) {
      const mrResult = await probe(api(ref.host, base(ref)), { maxOutputBytes })
      const mrError = failure("glab api merge request", mrResult)
      if (mrError) return mrError
      const mr = parseJson<GlMr>("merge request", mrResult.stdout)
      if (mr instanceof Error) return mr
      const state = mrState(mr.state)
      if (!state || typeof mr.sha !== "string") return new Error(`unexpected merge request JSON (state ${String(mr.state)})`)
      const mergeStatus = mr.detailed_merge_status ?? mr.merge_status ?? "unknown"
      const head = {
        state,
        sha: mr.sha,
        title: String(mr.title ?? ""),
        webUrl: mr.web_url,
        pipeline: pipelineStatus(mr.head_pipeline?.status),
        pipelineId: mr.head_pipeline?.id,
        hasConflicts: mr.has_conflicts === true || mergeStatus === "conflict",
        mergeStatus,
        updatedAt: String(mr.updated_at ?? ""),
        notesCount: mr.user_notes_count ?? 0,
      }
      const quiet =
        previous !== undefined &&
        previous.updatedAt === head.updatedAt &&
        previous.notesCount === head.notesCount &&
        previous.sha === head.sha &&
        previous.mergeStatus === head.mergeStatus &&
        previous.sinceFull + 1 < fullEvery
      if (quiet) return { ...previous, ...head, newNotes: [], sinceFull: previous.sinceFull + 1 }

      const approvalsResult = await probe(api(ref.host, `${base(ref)}/approvals`), { maxOutputBytes })
      const approvalsError = failure("glab api approvals", approvalsResult)
      if (approvalsError) return approvalsError
      const approvals = parseJson<{ approved_by?: { user?: { username?: string } }[] }>("approvals", approvalsResult.stdout)
      if (approvals instanceof Error) return approvals
      if (!Array.isArray(approvals.approved_by)) return new Error("unexpected approvals JSON")

      const discussionsResult = await probe(api(ref.host, `${base(ref)}/discussions?per_page=100`, ["--paginate", "--output", "ndjson"]), { maxOutputBytes })
      const discussionsError = failure("glab api discussions", discussionsResult)
      if (discussionsError) return discussionsError
      const discussions = parseLines<GlDiscussion>("discussions", discussionsResult.stdout)
      if (discussions instanceof Error) return discussions

      // Reviewer states (who requested changes) are newer than some self-managed GitLabs: a 404 means
      // "not available", anything else fails the snapshot like any other sub-request.
      const reviewersResult = await probe(api(ref.host, `${base(ref)}/reviewers`), { maxOutputBytes })
      let changesRequestedBy: string[] = []
      const unavailable = reviewersResult.exitCode !== 0 && /\b404\b/.test(`${reviewersResult.stdout} ${reviewersResult.stderr}`)
      if (!unavailable) {
        const reviewersError = failure("glab api reviewers", reviewersResult)
        if (reviewersError) return reviewersError
        const reviewers = parseJson<{ user?: { username?: string }; state?: string }[]>("reviewers", reviewersResult.stdout)
        if (reviewers instanceof Error) return reviewers
        if (!Array.isArray(reviewers)) return new Error("unexpected reviewers JSON")
        changesRequestedBy = reviewers.filter((reviewer) => reviewer.state === "requested_changes").map((reviewer) => safeName(reviewer.user?.username)).sort()
      }

      const threads = readDiscussions(discussions, previous?.lastNoteId)
      return {
        ...head,
        approvers: approvals.approved_by.map((approval) => safeName(approval.user?.username)).sort(),
        unresolvedThreads: threads.unresolvedThreads,
        lastNoteId: threads.lastNoteId,
        newNotes: threads.newNotes,
        changesRequested: mergeStatus === "requested_changes" || changesRequestedBy.length > 0,
        changesRequestedBy,
        sinceFull: 0,
      }
    },
    async whoami(host, probe) {
      const result = await probe(api(host, "user"))
      const error = failure("glab api user", result)
      if (error) return error
      const user = parseJson<{ username?: string }>("user", result.stdout)
      if (user instanceof Error) return user
      return typeof user.username === "string" && user.username ? safeName(user.username) : new Error("glab api user returned no username")
    },
  }
}