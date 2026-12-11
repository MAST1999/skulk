import type { RunResult } from "./condition.ts"
import type { HostCheck, MrForge, MrNote, MrRef, MrSnapshot, PipelineStatus, Probe } from "./forge.ts"
import { MrError } from "./mr-error.ts"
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

/** Per `glab api` call; a hung connection fails that MR's check instead of holding up the others. */
export const callTimeoutMs = 20_000

/**
 * Classifies a failed call by facts skulk reads itself (exit status, timeout, the HTTP status digits),
 * never by echoing the output: that text comes from the server. The raw line stays in the message.
 */
export function classify(label: string, result: RunResult): MrError | undefined {
  if (result.error !== undefined) return new MrError(result.error === "aborted" ? "aborted" : "could not run glab", `${label}: ${result.error}`)
  if (result.timedOut) return new MrError("timed out", `${label} timed out`)
  if (result.truncated) return new MrError("response too large", `${label}: output too large`)
  if (result.exitCode === 0) return undefined
  const output = `${result.stdout}\n${result.stderr}`
  const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").at(-1) ?? ""
  const status = /\(HTTP (\d{3})\)|\bHTTP (\d{3})\b/.exec(output)
  const code = status ? Number(status[1] ?? status[2]) : undefined
  const reason =
    code === 401 || code === 403
      ? `HTTP ${code} (authentication)`
      : code !== undefined
        ? `HTTP ${code}`
        : /not authenticated|has not been authenticated|no token/i.test(output)
          ? "not logged in to glab"
          : result.exitCode === null
            ? "killed"
            : `exit ${result.exitCode}`
  return new MrError(reason, `${label} exit ${result.exitCode}${detail ? `: ${detail.slice(0, 200)}` : ""}`)
}

const malformed = (label: string, why: string) => new MrError("malformed response", `${label}: ${why}`)

/** Parses JSON that must be an object (or, with `array`, an array); anything else is a malformed response. */
function parseJson<T>(label: string, text: string, shape: "object" | "array" = "object"): T | MrError {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return malformed(label, "not JSON")
  }
  if (shape === "array" ? !Array.isArray(value) : value === null || typeof value !== "object" || Array.isArray(value))
    return malformed(label, `expected a JSON ${shape}`)
  return value as T
}

/** `--output ndjson` prints one array element per line, across all pages; every line must be an object. */
function parseLines<T>(label: string, text: string): T[] | MrError {
  const items: T[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const item = parseJson<T>(label, line)
    if (item instanceof MrError) return item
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
    const notes = (Array.isArray(discussion.notes) ? discussion.notes : []).filter((note) => note !== null && typeof note === "object")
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
  const call = { maxOutputBytes, timeoutMs: callTimeoutMs }
  const base = (ref: MrRef) => `projects/${encodeURIComponent(ref.project)}/merge_requests/${ref.iid}`
  return {
    async snapshot(ref, probe, previous) {
      const mrResult = await probe(api(ref.host, base(ref)), call)
      const mrError = classify("glab api merge request", mrResult)
      if (mrError) return mrError
      const mr = parseJson<GlMr>("merge request", mrResult.stdout)
      if (mr instanceof MrError) return mr
      const state = mrState(mr.state)
      if (!state || typeof mr.sha !== "string") return malformed("merge request", "no state or sha")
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

      const approvalsResult = await probe(api(ref.host, `${base(ref)}/approvals`), call)
      const approvalsError = classify("glab api approvals", approvalsResult)
      if (approvalsError) return approvalsError
      const approvals = parseJson<{ approved_by?: { user?: { username?: string } }[] }>("approvals", approvalsResult.stdout)
      if (approvals instanceof MrError) return approvals
      if (!Array.isArray(approvals.approved_by)) return malformed("approvals", "no approved_by list")

      const discussionsResult = await probe(api(ref.host, `${base(ref)}/discussions?per_page=100`, ["--paginate", "--output", "ndjson"]), call)
      const discussionsError = classify("glab api discussions", discussionsResult)
      if (discussionsError) return discussionsError
      const discussions = parseLines<GlDiscussion>("discussions", discussionsResult.stdout)
      if (discussions instanceof MrError) return discussions

      // Reviewer states (who requested changes) are newer than some self-managed GitLabs: a 404 means
      // "not available", anything else fails the snapshot like any other sub-request.
      const reviewersResult = await probe(api(ref.host, `${base(ref)}/reviewers`), call)
      let changesRequestedBy: string[] = []
      const unavailable = reviewersResult.exitCode !== 0 && /\b404\b/.test(`${reviewersResult.stdout} ${reviewersResult.stderr}`)
      if (!unavailable) {
        const reviewersError = classify("glab api reviewers", reviewersResult)
        if (reviewersError) return reviewersError
        const reviewers = parseJson<{ user?: { username?: string }; state?: string }[]>("reviewers", reviewersResult.stdout, "array")
        if (reviewers instanceof MrError) return reviewers
        changesRequestedBy = reviewers.filter((reviewer) => reviewer?.state === "requested_changes").filter((reviewer) => reviewer.state === "requested_changes").map((reviewer) => safeName(reviewer.user?.username)).sort()
      }

      const threads = readDiscussions(discussions, previous?.lastNoteId)
      return {
        ...head,
        approvers: approvals.approved_by.map((approval) => safeName(approval?.user?.username)).sort(),
        unresolvedThreads: threads.unresolvedThreads,
        lastNoteId: threads.lastNoteId,
        newNotes: threads.newNotes,
        changesRequested: mergeStatus === "requested_changes" || changesRequestedBy.length > 0,
        changesRequestedBy,
        sinceFull: 0,
      }
    },
    async whoami(host, probe) {
      const result = await probe(api(host, "user"), { timeoutMs: callTimeoutMs })
      const error = classify("glab api user", result)
      if (error) return error
      const user = parseJson<{ username?: string }>("user", result.stdout)
      if (user instanceof MrError) return user
      return typeof user.username === "string" && user.username ? safeName(user.username) : malformed("user", "no username")
    },
    // `glab auth status --hostname H` answers "has not been authenticated" from local config for a host
    // glab does not know, without contacting it.
    async hostKnown(host, probe): Promise<HostCheck> {
      const result = await probe([glab, "auth", "status", "--hostname", host], { timeoutMs: callTimeoutMs })
      if (result.exitCode === 0 && !result.timedOut && result.error === undefined) return "known"
      if (/has not been authenticated|not authenticated|no token|not logged in/i.test(`${result.stdout}\n${result.stderr}`)) return "unknown"
      return classify("glab auth status", result) ?? new MrError("could not check host")
    },
  }
}