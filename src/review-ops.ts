import { reviewCondition, reviewWatch, type ReviewOptions } from "./create.ts"
import { maxRefs, type MrRef } from "./forge.ts"
import { reviewName } from "./review.ts"
import type { Store } from "./store.ts"
import { isReview, Limits, type ReviewCondition, type Watch } from "./watch.ts"

/** The session's review watch: the open one, else the newest ended one (its events stay readable). */
export function findReview(store: Store, sessionID: string): Watch | undefined {
  const watch = store.find(reviewName(sessionID))
  return watch && isReview(watch) ? watch : undefined
}

export interface WatchResult {
  readonly watch: Watch
  readonly created: boolean
  readonly added: readonly string[]
}

/**
 * Creates the session's review watch or amends its open one, in one transaction: two concurrent calls
 * cannot create two watches (the open-name check runs under the write lock), and an amendment writes
 * only the config keys (`Store.patch`), never the daemon's wake bookkeeping in the same row.
 */
export function watchReview(
  store: Store,
  input: { readonly id: string; readonly sessionID: string; readonly refs: readonly MrRef[]; readonly instruction?: string; readonly options: ReviewOptions; readonly now: number; readonly createdBy?: string },
): WatchResult {
  return store.atomically(() => {
    const name = reviewName(input.sessionID)
    const open = store.open()
    const existing = open.find((watch) => watch.name === name)
    if (existing) {
      if (!isReview(existing)) throw new Error(`an open watch is already named ${name}; cancel it first`)
      if (existing.status !== "active") throw new Error(`${name} is delivering its final wake; start a new watch once it has ended`)
      const condition = reviewCondition(input.options, existing.condition)
      const deadlineAt = existing.createdAt + condition.maxAgeMs
      if (deadlineAt <= input.now) throw new Error(`--max-age is already past for ${name} (started ${Math.round((input.now - existing.createdAt) / 3600_000)}h ago)`)
      const registered = new Set(store.reviewMrs(existing.id).map((mr) => mr.ref))
      if (registered.size + input.refs.filter((ref) => !registered.has(ref.ref)).length > maxRefs) throw new Error(`at most ${maxRefs} merge requests per review watch`)
      const instruction = input.instruction?.trim()
      store.patch(existing.id, "active", { condition, deadlineAt, ...(instruction ? { instruction } : {}) })
      const added = store.addReviewRefs(existing.id, input.refs, input.now)
      // Read new MRs promptly; if a check is in flight, the daemon also re-checks unread MRs after it.
      if (added.length > 0) store.patch(existing.id, "active", { nextCheckAt: input.now, dueAt: input.now })
      return { watch: store.get(existing.id)!, created: false, added }
    }
    const watch = reviewWatch({ id: input.id, sessionID: input.sessionID, instruction: input.instruction ?? "", now: input.now, createdBy: input.createdBy, options: input.options })
    if (open.length >= Limits.maxActive) throw new Error(`too many open watches (${open.length}/${Limits.maxActive}); cancel some with \`skulk cancel\``)
    store.insert(watch)
    const added = store.addReviewRefs(watch.id, input.refs, input.now)
    return { watch, created: true, added }
  })
}

function openReview(store: Store, sessionID: string) {
  const watch = findReview(store, sessionID)
  if (!watch) throw new Error(`no review watch for ${sessionID}; start one with \`skulk mr watch <ref>... --do …\``)
  if (watch.status !== "active")
    throw new Error(`the review watch ${watch.name} has ${watch.status === "firing" ? "finished and is delivering its final wake" : `ended (${watch.status})`}; start a new one with \`skulk mr watch <ref>... --do …\``)
  return watch as Watch & { condition: ReviewCondition }
}

/** Registers more MRs on the open watch; refuses an ended one rather than inserting silently. */
export function addReview(store: Store, sessionID: string, refs: readonly MrRef[], now: number) {
  return store.atomically(() => {
    const watch = openReview(store, sessionID)
    const registered = new Set(store.reviewMrs(watch.id).map((mr) => mr.ref))
    if (registered.size + refs.filter((ref) => !registered.has(ref.ref)).length > maxRefs) throw new Error(`at most ${maxRefs} merge requests per review watch`)
    const added = store.addReviewRefs(watch.id, refs, now)
    if (added.length > 0) store.patch(watch.id, "active", { nextCheckAt: now, dueAt: now })
    return { watch, added }
  })
}

/** Drops MRs and their pending events (one transaction per call, see Store.removeReviewRefs). */
export function removeReview(store: Store, sessionID: string, refs: readonly string[]) {
  const watch = findReview(store, sessionID)
  if (!watch) throw new Error(`no review watch for ${sessionID}`)
  const removed = store.removeReviewRefs(watch.id, refs)
  return { watch, removed, left: store.reviewMrs(watch.id).length }
}
