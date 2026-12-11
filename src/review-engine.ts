import type { BuiltinDeps } from "./builtin.ts"
import type { Delivery, DeliveryResult } from "./engine.ts"
import { defaultHost, forgeFor, parseRef, type MrRef, type Probe } from "./forge.ts"
import { gitlabForge } from "./gitlab-mr.ts"
import { diffSnapshots, jitterMs, Review, reviewWakeText, rewakeDelay, type ReviewWakeKind } from "./review.ts"
import type { NewReviewEvent, ReviewMr, ReviewMrState, Store } from "./store.ts"
import { clip } from "./text.ts"
import type { ReviewCondition, Watch } from "./watch.ts"

export interface ReviewDeps {
  readonly store: Store
  readonly now: () => number
  readonly deliver: (delivery: Delivery) => Promise<DeliveryResult>
  readonly newMessageID: (now: number) => string
  readonly log: (watchID: string, line: string) => void
  readonly builtin: BuiltinDeps
  /** Posts a final wake already stored as \`firing\`, ending the watch once delivered (the engine's generic path). */
  readonly deliverFinal: (watch: Watch) => Promise<void>
  readonly deliveryBackoff: (attempt: number) => number
  /** Engine start time: a watch due before it was overdue while the daemon was down. */
  readonly bootAt: number
}

type ReviewWatch = Watch & { condition: ReviewCondition }

/**
 * The review-watch path: poll every registered MR, append events, deliver coalesced wakes with retry
 * and re-wakes, and end the watch. It never goes through the engine's generic \`fire()\` (which ends a
 * watch on its first wake) or its consecutive-failure limit: API errors only mark MRs as erroring.
 * Daemon-owned watch keys are written with \`Store.patch\`, so CLI amendments of the config in the same
 * row are never lost; MR state and events are written per MR in their own transactions.
 */
export class ReviewRunner {
  /** The GitLab account per host, learned once; a failed lookup is retried on the next check. */
  private readonly accounts = new Map<string, string>()
  private readonly caughtUp = new Set<string>()

  constructor(private readonly deps: ReviewDeps) {}

  async process(watch: ReviewWatch) {
    const { store } = this.deps
    let now = this.deps.now()
    // After downtime every review watch is overdue at once; spread their first checks over a few seconds.
    if (watch.dueAt < this.deps.bootAt && !this.caughtUp.has(watch.id) && now < watch.deadlineAt) {
      this.caughtUp.add(watch.id)
      const dueAt = now + jitterMs(watch.id)
      if (dueAt > now) {
        store.patch(watch.id, "active", { dueAt })
        return this.deps.log(watch.id, `catching up after downtime in ${Math.round((dueAt - now) / 1000)}s`)
      }
    }
    if (now >= watch.deadlineAt) return this.finish(watch, "expired")

    if (now - (watch.lastSessionCheckAt ?? watch.createdAt) >= Review.sessionCheckMs) {
      if (!store.patch(watch.id, "active", { lastSessionCheckAt: now })) return
      // Only a definite "missing" ends the watch; an error reaching OpenCode never does.
      const state = await this.deps.builtin.sessionState(watch.sessionID).catch(() => undefined)
      if (state === "missing") return this.sessionGone(watch, "session not found (hourly check)")
    }

    let nextCheckAt = watch.nextCheckAt ?? watch.createdAt
    if (now >= nextCheckAt) {
      await this.check(watch, now)
      now = this.deps.now()
      nextCheckAt = now + Review.intervalMs
      if (!store.patch(watch.id, "active", { checks: watch.checks + 1, lastCheckAt: now, nextCheckAt }))
        return this.deps.log(watch.id, "watch changed during check (stopped?); result kept, no wake")
    }

    const mrs = store.reviewMrs(watch.id)
    if (mrs.length > 0 && mrs.every((mr) => mr.endedState)) return this.finish(watch, "met")
    // An MR added while the check ran has not been read yet: take its baseline right away.
    if (mrs.some((mr) => !mr.endedState && mr.checkedAt === undefined)) nextCheckAt = Math.min(nextCheckAt, now)

    const current = store.get(watch.id)
    if (!current || current.status !== "active") return
    const nextWakeAt = await this.wake({ ...current, condition: current.condition as ReviewCondition }, now)
    if (nextWakeAt === "ended") return
    const dueAt = Math.max(Math.min(nextCheckAt, nextWakeAt ?? Number.POSITIVE_INFINITY), this.deps.now() + 1)
    store.patch(watch.id, "active", { nextCheckAt, dueAt })
  }

  private probe(watch: Watch): Probe {
    const exec = this.deps.builtin.exec
    if (!exec) throw new Error("review watches need an exec probe")
    return (argv, options) => exec(argv, watch, options)
  }

  /** `failed` holds hosts whose lookup already failed this check, so it is retried once per check, not per MR. */
  private async account(watch: Watch, host: string | undefined, failed: Set<string>) {
    const key = host ?? defaultHost
    const known = this.accounts.get(key)
    if (known || failed.has(key)) return known
    const name = await gitlabForge().whoami(host, this.probe(watch))
    if (name instanceof Error) {
      failed.add(key)
      this.deps.log(watch.id, `could not tell which account glab uses on ${key} (${clip(name.message, 200)}); not ignoring any comments this check`)
      return undefined
    }
    this.accounts.set(key, name)
    return name
  }

  /** The accounts whose comments are ignored, for the wake text. */
  accountsFor(mrs: readonly ReviewMr[]) {
    return [...new Set(mrs.map((mr) => this.accounts.get(mr.host ?? defaultHost)).filter((name): name is string => name !== undefined))]
  }

  private async check(watch: ReviewWatch, now: number) {
    const condition = watch.condition
    const failedAccounts = new Set<string>()
    for (const mr of this.deps.store.reviewMrs(watch.id)) {
      if (mr.endedState) continue
      const { state, events } = await this.checkOne(watch, condition, mr, now, failedAccounts)
      const saved = this.deps.store.saveReviewCheck(watch.id, mr.ref, state, events, this.deps.now())
      if (saved === undefined) this.deps.log(watch.id, `${mr.ref}: removed (or watch ended) during the check; result discarded`)
      else if (saved.length > 0) this.deps.log(watch.id, `${mr.ref}: events ${saved.map((seq, index) => `#${seq} ${events[index]!.kind}`).join(", ")}`)
    }
  }

  private async checkOne(
    watch: ReviewWatch,
    condition: ReviewCondition,
    mr: ReviewMr,
    now: number,
    failedAccounts: Set<string>,
  ): Promise<{ state: ReviewMrState; events: NewReviewEvent[] }> {
    let ref: MrRef | Error
    try {
      const parsed = parseRef(mr.ref)
      ref = parsed.forge === "gitlab" ? { ...parsed, ...(mr.host ? { host: mr.host } : {}) } : new Error(`${mr.ref} is not a GitLab merge request`)
    } catch (error) {
      ref = error as Error
    }
    const forge = ref instanceof Error ? ref : forgeFor(ref)
    const self = !(ref instanceof Error) && mr.record && condition.ignoreSelf ? await this.account(watch, ref.host, failedAccounts) : undefined
    const snapshot = ref instanceof Error ? ref : forge instanceof Error ? forge : await forge.snapshot(ref, this.probe(watch), mr.record)
    if (snapshot instanceof Error) {
      // A failed (or partial) snapshot keeps the previous record: no event can come from missing data.
      const errors = mr.consecutiveErrors + 1
      const events: NewReviewEvent[] = []
      const degraded = errors >= Review.degradedAfter && mr.degradedAt === undefined
      if (degraded) events.push({ kind: "degraded", text: `cannot read this MR (${errors} failed checks): \`${clip(snapshot.message, 200).replace(/`/g, "'")}\`` })
      this.deps.log(watch.id, `${mr.ref}: check failed (${errors} in a row): ${clip(snapshot.message)}`)
      return {
        state: { ...mr, consecutiveErrors: errors, lastError: snapshot.message.slice(0, 500), lastErrorAt: mr.consecutiveErrors === 0 ? now : mr.lastErrorAt, degradedAt: degraded ? now : mr.degradedAt },
        events,
      }
    }
    const { newNotes: _notes, ...record } = snapshot
    // The first snapshot is a silent baseline: nothing before registration is news.
    const events = mr.record ? diffSnapshots(mr.record, snapshot, { kinds: condition.kinds, self }) : []
    let remindAt = mr.remindAt
    if (condition.remindAfterMs !== undefined && condition.kinds.includes("reminder") && snapshot.state === "open") {
      remindAt ??= mr.addedAt + condition.remindAfterMs
      if (now >= remindAt) {
        if (snapshot.approvers.length === 0) events.push({ kind: "reminder", text: `still no approval, ${Math.round((now - mr.addedAt) / 3600_000 * 10) / 10}h after registration` })
        remindAt = now + condition.remindAfterMs
      }
    }
    if (!mr.record) this.deps.log(watch.id, `${mr.ref}: baseline taken (${snapshot.state}, sha ${snapshot.sha.slice(0, 8)})`)
    if (mr.consecutiveErrors > 0) this.deps.log(watch.id, `${mr.ref}: readable again after ${mr.consecutiveErrors} failed checks`)
    return {
      state: { record, endedState: snapshot.state === "open" ? undefined : snapshot.state, consecutiveErrors: 0, remindAt },
      events,
    }
  }

  /**
   * Delivers a coalesced wake for unacknowledged events. New events always get a new wake at once; a
   * delivered but unacknowledged batch is repeated only when the session has gone idle since the last
   * wake (30m, 1h, 2h, then 8h apart, at most 8 times). Returns the next time a wake needs attention.
   */
  private async wake(watch: ReviewWatch, now: number): Promise<number | undefined | "ended"> {
    const { store } = this.deps
    const unacked = store.reviewEvents(watch.id, { unacked: true })
    if (unacked.length === 0) {
      // Everything acknowledged: nothing to repeat, and an undelivered wake has nothing left to say.
      if (watch.nextWakeAt !== undefined || watch.wakeCount) store.patch(watch.id, "active", { nextWakeAt: undefined, wakeCount: 0 })
      return undefined
    }
    let current = watch
    const latest = unacked.at(-1)!.seq
    const oldest = unacked[0]!.seq
    // A partial ack (the agent acked some of a delivered batch) restarts the re-wake backoff.
    if (latest <= (watch.wakeSeq ?? 0) && watch.wakeDeliveredAt !== undefined && oldest > (watch.wakeFloor ?? 0)) {
      current = { ...current, wakeFloor: oldest, wakeCount: 1, nextWakeAt: now + rewakeDelay(1) }
      if (!store.patch(watch.id, "active", { wakeFloor: oldest, wakeCount: 1, nextWakeAt: current.nextWakeAt })) return "ended"
    }
    if (latest > (watch.wakeSeq ?? 0)) {
      const backingOff = watch.wakeMessageID !== undefined && watch.wakeDeliveredAt === undefined && (watch.nextWakeAt ?? 0) > now
      current = this.generation(current, unacked, "events", now, {
        wakeSeq: latest,
        wakeFloor: oldest,
        wakeCount: 0,
        wakeAttempts: backingOff ? watch.wakeAttempts : 0,
        nextWakeAt: backingOff ? watch.nextWakeAt : now,
      })
      if (!store.patch(watch.id, "active", pickWake(current))) return "ended"
      this.deps.log(watch.id, `wake for events through #${latest} queued as ${current.wakeMessageID}`)
    } else if (current.wakeDeliveredAt !== undefined) {
      if (current.nextWakeAt === undefined || current.nextWakeAt > now) return current.nextWakeAt
      const info = await this.session(watch.sessionID)
      if (info?.state === "missing") return this.sessionGone(watch, "session not found").then(() => "ended" as const)
      const actedOn = info?.state === "idle" && (info.idleAt === undefined || info.idleAt >= (current.lastWakeAt ?? 0))
      if (!actedOn) {
        const later = now + Review.intervalMs
        store.patch(watch.id, "active", { nextWakeAt: later })
        this.deps.log(watch.id, `events still unacknowledged; session ${info?.state ?? "unknown"}, not re-waking yet`)
        return later
      }
      const rewake = current.wakeCount ?? 1
      current = this.generation(current, unacked, "rewake", now, { nextWakeAt: now, wakeAttempts: 0 }, rewake)
      if (!store.patch(watch.id, "active", pickWake(current))) return "ended"
      this.deps.log(watch.id, `re-wake ${rewake} queued as ${current.wakeMessageID}`)
    }
    if ((current.nextWakeAt ?? 0) > now) return current.nextWakeAt
    return this.post(current)
  }

  private generation(watch: ReviewWatch, unacked: Parameters<typeof reviewWakeText>[2], kind: ReviewWakeKind, now: number, fields: Partial<Omit<Watch, "condition">>, rewake?: number): ReviewWatch {
    const self = this.accountsFor(this.deps.store.reviewMrs(watch.id))
    return {
      ...watch,
      ...fields,
      condition: watch.condition,
      // Chosen once and stored before posting: a crash between posting and recording re-posts the same ID.
      wakeMessageID: this.deps.newMessageID(now),
      wakeText: reviewWakeText(watch, watch.condition, unacked, kind, { now, self, rewake, seenThrough: watch.wakeSeq }),
      wakeDeliveredAt: undefined,
      lastWakeError: watch.lastWakeError,
    }
  }

  private async session(sessionID: string) {
    const { sessionInfo, sessionState } = this.deps.builtin
    try {
      return sessionInfo ? await sessionInfo(sessionID) : { state: await sessionState(sessionID) }
    } catch {
      // Unknown is treated as busy: never "gone", and never a reason to pile on another wake.
      return undefined
    }
  }

  private async post(watch: ReviewWatch): Promise<number | undefined | "ended"> {
    const result = await this.deps.deliver({
      sessionID: watch.sessionID,
      messageID: watch.wakeMessageID!,
      text: watch.wakeText!,
      metadata: { source: "skulk", watchID: watch.id, outcome: "review" },
    })
    const now = this.deps.now()
    const attempts = (watch.wakeAttempts ?? 0) + 1
    if (result.ok) {
      const count = (watch.wakeCount ?? 0) + 1
      const nextWakeAt = count - 1 >= Review.maxRewakes ? undefined : now + rewakeDelay(count)
      this.deps.store.patch(watch.id, "active", { wakeDeliveredAt: now, lastWakeAt: now, wakeCount: count, wakeAttempts: attempts, lastWakeError: undefined, nextWakeAt })
      this.deps.log(watch.id, `wake delivered to ${watch.sessionID} (attempt ${attempts})${nextWakeAt === undefined ? "; no more re-wakes for this batch" : ""}`)
      return nextWakeAt
    }
    // SessionNotFound is OpenCode saying the session is gone. Other "permanent" answers (HTTP 400) end the
    // watch only once a session lookup confirms it; an unreachable OpenCode is never "gone".
    const gone = /SessionNotFound/.test(result.error) || (result.permanent && (await this.deps.builtin.sessionState(watch.sessionID).catch(() => undefined)) === "missing")
    if (gone) return this.sessionGone(watch, `could not deliver: ${clip(result.error, 200)}`).then(() => "ended" as const)
    const nextWakeAt = now + this.deps.deliveryBackoff(attempts)
    this.deps.store.patch(watch.id, "active", { wakeAttempts: attempts, lastWakeError: result.error.slice(0, 500), nextWakeAt })
    this.deps.log(watch.id, `wake delivery attempt ${attempts} failed, retrying in ${Math.round((nextWakeAt - now) / 1000)}s: ${clip(result.error)}`)
    return nextWakeAt
  }

  private async sessionGone(watch: Watch, reason: string) {
    const now = this.deps.now()
    if (this.deps.store.patch(watch.id, ["active", "firing"], { status: "undeliverable", endedAt: now, lastWakeError: reason, lastDeliveryError: reason, nextWakeAt: undefined }))
      this.deps.log(watch.id, `ended: ${reason}`)
  }

  /** The one final wake (all merged/closed, or max age); the watch ends once it is delivered. */
  private async finish(watch: ReviewWatch, outcome: "met" | "expired") {
    const { store } = this.deps
    const now = this.deps.now()
    const firing = store.atomically(() => {
      const fresh = store.get(watch.id)
      if (!fresh || fresh.status !== "active") return undefined
      const mrs = store.reviewMrs(watch.id)
      // Re-checked inside the transaction: an MR added meanwhile keeps the watch going.
      if (outcome === "met" && !(mrs.length > 0 && mrs.every((mr) => mr.endedState))) return undefined
      const events = store.reviewEvents(watch.id, { unacked: true })
      const next: Watch = {
        ...fresh,
        status: "firing",
        outcome,
        firedAt: now,
        wakeMessageID: this.deps.newMessageID(now),
        wakeText: reviewWakeText(fresh, fresh.condition as ReviewCondition, events, outcome, { now, self: this.accountsFor(mrs) }),
        deliveryAttempts: 0,
        nextDeliveryAt: now,
        nextWakeAt: undefined,
      }
      return store.update(next, "active") ? next : undefined
    })
    if (!firing) return this.deps.log(watch.id, "watch changed before its final wake; skipped")
    this.deps.log(watch.id, `${outcome === "met" ? "every MR merged or closed" : "max age reached"}: queueing final wake as ${firing.wakeMessageID}`)
    await this.deps.deliverFinal(firing)
  }
}

const pickWake = (watch: Watch) => ({
  wakeSeq: watch.wakeSeq,
  wakeFloor: watch.wakeFloor,
  wakeMessageID: watch.wakeMessageID,
  wakeText: watch.wakeText,
  wakeDeliveredAt: watch.wakeDeliveredAt,
  wakeCount: watch.wakeCount,
  wakeAttempts: watch.wakeAttempts,
  nextWakeAt: watch.nextWakeAt,
})