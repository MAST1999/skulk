import type { RunResult } from "./condition.ts"
import { env } from "./env.ts"
import { gitlabDefaultHost, gitlabForge } from "./gitlab-mr.ts"
import { MrError } from "./mr-error.ts"

export { MrError, reasonOf } from "./mr-error.ts"

/** A registered merge request. `ref` is the canonical `group/project!42`; `host` is set only when not gitlab.com. */
export interface MrRef {
  readonly forge: "gitlab"
  readonly ref: string
  readonly project: string
  readonly iid: number
  readonly host?: string
}

/** A GitHub pull request; parsed so the CLI can say it is unsupported instead of "bad ref". */
export interface PrRef {
  readonly forge: "github"
  readonly ref: string
}

export type ParsedRef = MrRef | PrRef

export type PipelineStatus = "success" | "failed" | "canceled" | "running" | "pending" | "other" | "none"

/** One note in a discussion, without its body: bodies are never read into skulk's state or wakes. */
export interface MrNote {
  readonly id: number
  readonly author: string
  /** The note opens a thread that is resolvable and still unresolved. */
  readonly opensUnresolvedThread: boolean
}

/**
 * A whole snapshot of one merge request. A forge produces it as a unit: a snapshot either has every part
 * or is an error, so a failed sub-request can never read as "approvals reset" or "threads resolved".
 */
export interface MrSnapshot {
  readonly state: "open" | "merged" | "closed"
  readonly sha: string
  readonly title: string
  readonly webUrl?: string
  readonly approvers: readonly string[]
  readonly unresolvedThreads: number
  /** Highest note ID seen, system notes included; later notes are new. */
  readonly lastNoteId: number
  /** Non-system notes newer than the previous snapshot's lastNoteId; never persisted. */
  readonly newNotes: readonly MrNote[]
  readonly pipeline: PipelineStatus
  readonly pipelineId?: number
  readonly hasConflicts: boolean
  readonly mergeStatus: string
  readonly changesRequested: boolean
  readonly changesRequestedBy: readonly string[]
  readonly updatedAt: string
  readonly notesCount: number
  /** Checks since approvals and discussions were last read in full. */
  readonly sinceFull: number
}

/** What is persisted per MR: the snapshot without the transient new-notes list. */
export type MrRecord = Omit<MrSnapshot, "newNotes">

export interface ProbeOptions {
  readonly maxOutputBytes?: number
  readonly timeoutMs?: number
  /** Aborting kills the CLI (daemon stopping, or the watch ended). */
  readonly signal?: AbortSignal
}

/** Runs a read-only CLI call (the engine's exec probe). */
export type Probe = (argv: readonly string[], options?: ProbeOptions) => Promise<RunResult>

export type HostCheck = "known" | "unknown" | MrError

export interface MrForge {
  /**
   * Reads one merge request. `previous` lets a forge skip sub-resources that cannot have changed (the
   * result then carries them over); with no previous snapshot everything is read.
   */
  snapshot(ref: MrRef, probe: Probe, previous: MrRecord | undefined): Promise<MrSnapshot | MrError>
  /** The username the forge CLI is logged in as on `host`, or an error. */
  whoami(host: string | undefined, probe: Probe): Promise<string | MrError>
  /** Whether the forge CLI is configured for `host` (so a token is only ever sent where the user logged in). */
  hostKnown(host: string, probe: Probe): Promise<HostCheck>
}

export const githubUnsupported = "GitHub PRs are not supported yet; skulk mr watches GitLab merge requests"

export const maxRefs = 25
export const defaultHost = gitlabDefaultHost

const projectPattern = /^[\w.-]+(?:\/[\w.-]+)+$/
const hostPattern = /^[A-Za-z0-9.-]+(?::\d+)?$/

/**
 * Parses `group/sub/project!42` and `https://host/group/project/-/merge_requests/42`, and recognizes the
 * GitHub shapes `owner/repo#12` and `https://github.com/owner/repo/pull/12` so they can be refused clearly.
 */
export function parseRef(input: string): ParsedRef {
  const text = input.trim()
  const short = /^([\w.-]+(?:\/[\w.-]+)+)!(\d+)$/.exec(text)
  if (short) return gitlab(short[1]!, short[2]!, undefined, text)
  if (/^[\w.-]+\/[\w.-]+#\d+$/.test(text) || /^https?:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(text))
    return { forge: "github", ref: text }
  let url: URL | undefined
  try {
    url = /^https?:\/\//.test(text) ? new URL(text) : undefined
  } catch {}
  const path = url && /^\/(.+?)\/-\/merge_requests\/(\d+)\/?$/.exec(url.pathname)
  if (url && path) {
    if (url.username || url.password) throw new Error(`refusing a merge request URL with credentials in it`)
    // glab always talks HTTPS; an http:// URL is a typo or a downgrade, never something to follow.
    if (url.protocol !== "https:") throw new Error(`refusing ${url.protocol}// merge request URL ${text}: use https://`)
    return gitlab(decodeURIComponent(path[1]!), path[2]!, url.host.toLowerCase(), text)
  }
  throw new Error(`not a merge request: ${text} (use group/project!42 or https://host/group/project/-/merge_requests/42)`)
}

function gitlab(project: string, iid: string, host: string | undefined, input: string): MrRef {
  if (!projectPattern.test(project)) throw new Error(`not a GitLab project path in ${input}`)
  if (host !== undefined && !hostPattern.test(host)) throw new Error(`not a GitLab host in ${input}`)
  const number = Number(iid)
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`not a merge request number in ${input}`)
  // gitlab.com is the default host, so a URL naming it is the same MR as the short form.
  const explicit = host === defaultHost ? undefined : host
  return { forge: "gitlab", ref: `${project}!${number}`, project, iid: number, ...(explicit ? { host: explicit } : {}) }
}

/** Parses a whole ref list: rejects GitHub refs, duplicates, an empty list and more than `max`. */
export function parseRefs(inputs: readonly string[], max = maxRefs): MrRef[] {
  if (inputs.length === 0) throw new Error("name at least one merge request: group/project!42")
  const refs = inputs.map(parseRef)
  if (refs.some((ref) => ref.forge === "github")) throw new Error(githubUnsupported)
  const gitlabRefs = refs as MrRef[]
  const seen = new Set<string>()
  for (const ref of gitlabRefs) {
    if (seen.has(ref.ref)) throw new Error(`${ref.ref} is listed twice`)
    seen.add(ref.ref)
  }
  if (gitlabRefs.length > max) throw new Error(`at most ${max} merge requests per review watch`)
  return gitlabRefs
}

/** `group/project!42` → `!42 group/project`, the way wakes and status name an MR. */
export const displayRef = (ref: string) => {
  const match = /^(.+)!(\d+)$/.exec(ref)
  return match ? `!${match[2]} ${match[1]}` : ref
}
/** The forge that reads `ref`, or why there is none. Only GitLab is implemented; GitHub is a seam. */
export function forgeFor(ref: ParsedRef, glab?: string): MrForge | Error {
  return ref.forge === "gitlab" ? gitlabForge(glab) : new Error(githubUnsupported)
}

/** Extra GitLab hosts allowed without asking glab, from $SKULK_GITLAB_HOSTS (comma or space separated). */
export function configuredHosts(value = env("GITLAB_HOSTS")) {
  return new Set((value ?? "").split(/[\s,]+/).map((host) => host.trim().toLowerCase()).filter(Boolean))
}

/**
 * Hosts other than gitlab.com are read only if listed in $SKULK_GITLAB_HOSTS or glab is logged in to
 * them: a ref is user input, and glab would otherwise send whatever token it has (e.g. $GITLAB_TOKEN) to
 * an arbitrary host. Returns the hosts refused and why.
 */
export async function checkHosts(refs: readonly MrRef[], probe: Probe, forge: MrForge = gitlabForge()) {
  const allowed = configuredHosts()
  const hosts = [...new Set(refs.map((ref) => ref.host).filter((host): host is string => host !== undefined && !allowed.has(host)))]
  const refused: string[] = []
  for (const host of hosts) {
    const known = await forge.hostKnown(host, probe)
    if (known === "unknown") refused.push(`${host} is not a GitLab host glab is logged in to (run \`glab auth login --hostname ${host}\`, or add it to $SKULK_GITLAB_HOSTS)`)
    else if (known instanceof MrError) refused.push(`could not check ${host} with glab (${known.reason})`)
  }
  return refused
}
