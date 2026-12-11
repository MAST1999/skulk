import type { BuiltinDeps } from "./builtin.ts"
import type { Delivery, DeliveryResult } from "./engine.ts"
import { configuredHosts, defaultHost, forgeFor, MrError, parseRef, reasonOf, type MrRef, type Probe } from "./forge.ts"
import { gitlabForge } from "./gitlab-mr.ts"
import { diffSnapshots, jitterMs, Review, reviewWakeText, rewakeDelay, type ReviewWakeKind } from "./review.ts"
import type { NewReviewEvent, ReviewMr, ReviewMrState, Store } from "./store.ts"
import { clip, formatDuration } from "./text.ts"
import { isReview, type ReviewCondition, type Watch } from "./watch.ts"

/** Lookups shared by the MRs of one check, so a failing host or account is asked once per check, not per MR. */
interface CheckRound {
  readonly accounts: Map<string, string | MrError>
  readonly hosts: Map<string, MrError | null>
}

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
  /** Non-default hosts glab confirmed it is logged in to. */
  private readonly knownHosts = new Set<string>()

  constructor(private readonly deps: ReviewDeps) {}

  async process(initial: ReviewWatch, signal?: AbortSignal) {
    const { store } = this.deps
    let watch = initial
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
    if (now >= watch.deadlineAt) {
      if ((await this.finish(watch, "expired")) !== "extended") return
      // `skulk mr watch --max-age` extended the watch after this tick read it: carry on with the new deadline.
      const fresh = store.get(watch.id)
      if (!fresh || fresh.status !== "active" || !isReview(fresh)) return
      watch = fresh
    }

    if (now - (watch.lastSessionCheckAt ?? watch.createdAt) >= Review.sessionCheckMs) {
      if (!store.patch(watch.id, "active", { lastSessionCheckAt: now })) return
      // Only a definite "missing" ends the watch; an error reaching OpenCode never does.
      const state = await this.deps.builtin.sessionState(watch.sessionID).catch(() => undefined)
      if (state === "missing") return this.sessionGone(watch, "session not found (hourly check)")
    }

    let nextCheckAt = watch.nextCheckAt ?? watch.createdAt
    let listed: ReadonlySet<string> | undefined
    if (now >= nextCheckAt) {
      const result = await this.check(watch, now, signal)
      if (result === "aborted") return this.deps.log(watch.id, "check stopped (daemon stopping or watch ended); unchecked MRs are read next time")
      listed = result
      now = this.deps.now()
      nextCheckAt = now + Review.intervalMs
      if (!store.patch(watch.id, "active", { checks: watch.checks + 1, lastCheckAt: now, nextCheckAt }))
        return this.deps.log(watch.id, "watch changed during check (stopped?); result kept, no wake")
    }

    const mrs = store.reviewMrs(watch.id)
    if (mrs.length > 0 && mrs.every((mr) => mr.endedState)) {
      await this.finish(watch, "met")
      return
    }
    // An MR added (by `skulk mr add`) since this check listed the MRs has not been read: take its baseline
    // right away. MRs deferred by the check's time budget wait for the next check.
    if (mrs.some((mr) => !mr.endedState && mr.checkedAt === undefined && !listed?.has(mr.ref))) nextCheckAt = Math.min(nextCheckAt, now)

    const current = store.get(watch.id)
    if (!current || current.status !== "active") return
    const nextWakeAt = await this.wake({ ...current, condition: current.condition as ReviewCondition }, now)
    if (nextWakeAt === "ended") return
    const dueAt = Math.max(Math.min(nextCheckAt, nextWakeAt ?? Number.POSITIVE_INFINITY), this.deps.now() + 1)
    store.patch(watch.id, "active", { nextCheckAt, dueAt })
  }

  private probe(watch: Watch, signal?: AbortSignal): Probe {
    const exec = this.deps.builtin.exec
    if (!exec) throw new Error("review watches need an exec probe")
    return (argv, options) => exec(argv, watch, { ...options, signal })
  }

  private accountKey = (host: string) => `glab-user:${host}`

  /**
   * The account glab uses on `host`, whose comments are ignored. Asked once per daemon run; the answer is
   * also kept in `meta`, so a failed lookup after a restart falls back to the last known account. With no
   * answer at all the snapshot fails (and is retried), rather than reporting the agent's own comments.
   */
  private async account(watch: Watch, host: string | undefined, probe: Probe, round: CheckRound): Promise<string | MrError> {
    const key = host ?? defaultHost
    const known = this.accounts.get(key) ?? round.accounts.get(key)
    if (known !== undefined) return known
    const name = await gitlabForge().whoami(host, probe)
    let result: string | MrError
    if (!(name instanceof MrError)) {
      this.accounts.set(key, name)
      this.deps.store.setMeta(this.accountKey(key), name)
      result = name
    } else {
      const cached = this.deps.store.getMeta(this.accountKey(key))
      this.deps.log(
        watch.id,
        cached
          ? `could not ask glab which account it uses on ${key} (${name.reason}); using the last known account ${cached}`
          : `could not tell which account glab uses on ${key} (${name.reason}): ${clip(name.message, 200)}`,
      )
      result = cached ?? new MrError(`cannot tell which account glab uses (${name.reason})`, name.message)
    }
    round.accounts.set(key, result)
    return result
  }

  /** The accounts whose comments are ignored, for the wake text. */
  accountsFor(mrs: readonly ReviewMr[]) {
    const names = mrs.map((mr) => {
      const key = mr.host ?? defaultHost
      return this.accounts.get(key) ?? this.deps.store.getMeta(this.accountKey(key))
    })
    return [...new Set(names.filter((name): name is string => name !== undefined))]
  }

  /** Hosts other than gitlab.com are read only when $SKULK_GITLAB_HOSTS lists them or glab is logged in to them. */
  private async hostAllowed(host: string, probe: Probe, round: CheckRound): Promise<MrError | undefined> {
    if (configuredHosts().has(host) || this.knownHosts.has(host)) return undefined
    const earlier = round.hosts.get(host)
    if (earlier !== undefined) return earlier ?? undefined
    const known = await gitlabForge().hostKnown(host, probe)
    const result = known === "known" ? undefined : known === "unknown" ? new MrError("host not known to glab", `${host} is not a host glab is logged in to`) : known
    if (known === "known") this.knownHosts.add(host)
    round.hosts.set(host, result ?? null)
    return result
  }

  /**
   * Reads every open MR, least recently checked first, within a time budget: MRs left over when it runs
   * out are read first at the next check, so a slow host delays others by one check at most, never
   * indefinitely. Returns the MRs it considered, or "aborted" when the engine's signal stopped it.
   */
  private async check(watch: ReviewWatch, now: number, signal?: AbortSignal): Promise<ReadonlySet<string> | "aborted"> {
    const condition = watch.condition
    const started = this.deps.now()
    const round: CheckRound = { accounts: new Map(), hosts: new Map() }
    const mrs = this.deps.store
      .reviewMrs(watch.id)
      .filter((mr) => !mr.endedState)
      .sort((a, b) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0) || a.addedAt - b.addedAt)
    for (const [index, mr] of mrs.entries()) {
      if (signal?.aborted) return "aborted"
      if (index > 0 && this.deps.now() - started >= Review.checkBudgetMs) {
        this.deps.log(watch.id, `check took over ${formatDuration(Review.checkBudgetMs)}; ${mrs.slice(index).map((other) => other.ref).join(", ")} deferred to the next check`)
        break
      }
      let result: { state: ReviewMrState; events: NewReviewEvent[] }
      try {
        result = await this.checkOne(watch, condition, mr, now, round, signal)
      } catch (error) {
        // Anything unexpected (malformed data a parser let through) fails this MR's check like an API error.
        result = this.failed(watch, mr, error, now)
      }
      if (signal?.aborted) return "aborted"
      const { state, events } = result
      const saved = this.deps.store.saveReviewCheck(watch.id, mr.ref, state, events, this.deps.now())
      if (saved === undefined) this.deps.log(watch.id, `${mr.ref}: removed (or watch ended) during the check; result discarded`)
      else if (saved.length > 0) this.deps.log(watch.id, `${mr.ref}: events ${saved.map((seq, index) => `#${seq} ${events[index]!.kind}`).join(", ")}`)
    }
    return new Set(mrs.map((mr) => mr.ref))
  }

  /** A failed (or partial) snapshot keeps the previous record: no event can come from missing data. */
  private failed(watch: Watch, mr: ReviewMr, error: unknown, now: number): { state: ReviewMrState; events: NewReviewEvent[] } {
    const reason = reasonOf(error)
    const message = error instanceof Error ? error.message : String(error)
    const errors = mr.consecutiveErrors + 1
    const events: NewReviewEvent[] = []
    const degraded = errors >= Review.degradedAfter && mr.degradedAt === undefined
    // The event says only skulk's classification; the raw line (server-controlled) stays in last_error.
    if (degraded) events.push({ kind: "degraded", text: `cannot read this MR (${errors} failed checks): ${reason}` })
    this.deps.log(watch.id, `${mr.ref}: check failed (${errors} in a row): ${reason}: ${clip(message)}`)
    return {
      state: {
        ...mr,
        consecutiveErrors: errors,
        lastError: message.slice(0, 500),
        lastErrorReason: reason,
        lastErrorAt: mr.consecutiveErrors === 0 ? now : mr.lastErrorAt,
        degradedAt: degraded ? now : mr.degradedAt,
      },
      events,
    }
  }

  private async checkOne(
    watch: ReviewWatch,
    condition: ReviewCondition,
    mr: ReviewMr,
    now: number,
    round: CheckRound,
    signal?: AbortSignal,
  ): Promise<{ state: ReviewMrState; events: NewReviewEvent[] }> {
    const parsed = parseRef(mr.ref)
    if (parsed.forge !== "gitlab") return this.failed(watch, mr, new MrError("not a GitLab merge request"), now)
    const ref: MrRef = { ...parsed, ...(mr.host ? { host: mr.host } : {}) }
    const forge = forgeFor(ref)
    if (forge instanceof Error) return this.failed(watch, mr, new MrError("forge not supported", forge.message), now)
    const probe = this.probe(watch, signal)
    if (ref.host !== undefined) {
      const refused = await this.hostAllowed(ref.host, probe, round)
      if (refused) return this.failed(watch, mr, refused, now)
    }
    let self: string | undefined
    if (mr.record && condition.ignoreSelf) {
      const account = await this.account(watch, ref.host, probe, round)
      if (account instanceof MrError) return this.failed(watch, mr, account, now)
      self = account
    }
    const snapshot = await forge.snapshot(ref, probe, mr.record)
    if (snapshot instanceof Error) return this.failed(watch, mr, snapshot, now)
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
   * delivered but unacknowledged batch is repeated (30m, 1h, 2h, then 8h apart, at most 8 times) only
   * while the session is idle: it either ran the wake and stopped without acking, or never ran it (a
   * lost wake). Returns the next time a wake needs attention.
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
      // A busy (or unreachable) session is still working: never pile on.
      if (info?.state !== "idle") {
        const later = now + Review.intervalMs
        store.patch(watch.id, "active", { nextWakeAt: later })
        this.deps.log(watch.id, `events still unacknowledged; session ${info?.state ?? "unknown"}, not re-waking yet`)
        return later
      }
      // Idle since before the wake, a whole re-wake delay after it was delivered: the session never ran it
      // (the wake was lost or dropped), so post it again under a new ID rather than wait forever.
      const lost = info.idleAt !== undefined && info.idleAt < (current.lastWakeAt ?? 0)
      const rewake = current.wakeCount ?? 1
      current = this.generation(current, unacked, "rewake", now, { nextWakeAt: now, wakeAttempts: 0 }, rewake)
      if (!store.patch(watch.id, "active", pickWake(current))) return "ended"
      this.deps.log(watch.id, `${lost ? "session has been idle since before the last wake, which looks lost; " : ""}re-wake ${rewake} queued as ${current.wakeMessageID}`)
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
  private async finish(watch: ReviewWatch, outcome: "met" | "expired"): Promise<"extended" | void> {
    const { store } = this.deps
    const now = this.deps.now()
    let extended = false
    const firing = store.atomically(() => {
      const fresh = store.get(watch.id)
      if (!fresh || fresh.status !== "active") return undefined
      // A concurrent `--max-age` amendment wins over the deadline this tick read.
      if (outcome === "expired" && fresh.deadlineAt > now) {
        extended = true
        return undefined
      }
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
    if (extended) {
      this.deps.log(watch.id, "max age was extended meanwhile; not ending")
      return "extended"
    }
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