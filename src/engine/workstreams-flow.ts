// Workstreams, peer polling, continue-work and the launch handoff as one class (members call each other both ways:
// continueWork → announceAvailability → schedulePeerPoll → consumeWorkstreamReplies). The host port's timer map is the
// SAME object the loop and stop() clear; the Bun process spawns stay in src/server/; process.env is read at call time.
// No Bun, no OpenCode.
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { parseContract } from "../contract/provider"
import type { Contract } from "../contract/types"
import type { GoalSummary } from "../rpc"
import { M, type EngineMessage } from "../server/messages"
import { cleoFacts, type Runner } from "./cleo-link"
import { continuationContractYaml, continuationSlug, readyCleoTask } from "./continue-work"
import { buildHandoff } from "./handoff"
import { nextWork, type WorkCandidate } from "./next-work"
import { announcementText, candidateFromReply, type PeerChannel, type PeerReply } from "./peer-announce"
import { createPeerChannel, type PeerSpawn } from "./peer-transport"
import { unblockPeerTarget, unblockRequestText } from "./unblock"
import { budgetUse, isTerminal, type Handoff, type RunState } from "./state"
import type { LedgerInput, Store } from "./store"
import { dispatchBrief, planWorkstreams, validateReturn, type WorkstreamState } from "./workstreams"

export type WorkstreamHost = {
  root: string
  store: Store
  /** The engine's one mutation queue. */
  serial(fn: () => Promise<void>): Promise<void>
  persist(state: RunState, options?: { announce?: LedgerInput[] }): void
  notice(sessionID: string | undefined, message: EngineMessage): void
  transcript(sessionID: string, text: string): Promise<void>
  contractOf(state: RunState): Contract | undefined
  /** The engine's timer map — the same object, never a copy. Poll keys are
   *  `workstreams:<session>` and `peer:<session>`; stop() clears them all. */
  timers: Map<string, ReturnType<typeof setTimeout>>
  disposed(): boolean
  startClean(fromSessionID: string, slug: string, options: Record<string, never>): Promise<string>
  /** T214: record what the engine just observed of a run's lineage: who it was handed to. */
  witnessLineage?(state: RunState): void
  /** The project inventory — called each time it is read, never cached. */
  list(): GoalSummary[]
  /** The cleo runner (src/server/cleo-host.ts `defaultRunner`). */
  run: Runner
  /** The AgentMBX transport's process spawn (Bun-only; the server provides it). */
  spawnPeer: PeerSpawn
  /** A synchronous git probe in `cwd`, stdout piped and stderr ignored (Bun-only). */
  spawnSync(argv: string[], cwd: string): { exitCode: number | null; stdout: { toString(): string } }
}

export class WorkstreamsFlow {
  /** v0.8.0: lazily created AgentMBX transport (only with an identity). */
  private peerChannelInstance?: PeerChannel
  /** T169: workstream ids whose dispatch is in flight, so concurrent admits send once. */
  private dispatchingWorkstreams = new Set<string>()
  /** T169: bounded poll count per session, so watching never spins forever. */
  private workstreamPolls = new Map<string, number>()

  constructor(private readonly host: WorkstreamHost) {}

  private peerChannel(): PeerChannel | undefined {
    const identity = process.env.OCGOAL_PEER_IDENTITY
    if (!identity) return undefined
    this.peerChannelInstance ??= createPeerChannel({
      bin: process.env.OCGOAL_PEER_BIN ?? "agentmbx",
      spawn: (argv) => this.host.spawnPeer(argv),
      identity,
      cli: "opencode",
      ...(Number(process.env.OCGOAL_PEER_TIMEOUT_MS) > 0 ? { timeoutMs: Number(process.env.OCGOAL_PEER_TIMEOUT_MS) } : {}),
    })
    return this.peerChannelInstance
  }

  private peerCooldownMs(): number {
    const value = Number(process.env.OCGOAL_PEER_COOLDOWN_MS)
    return Number.isFinite(value) && value >= 0 ? value : 15 * 60_000
  }

  private peerPollMs(): number {
    const value = Number(process.env.OCGOAL_PEER_POLL_MS)
    return Number.isFinite(value) && value > 0 ? value : 30_000
  }

  /** Is another goal live in this project (goal_inventory's view, so another session's successor counts)? Completion never offers to start it. */
  liveSuccessor(state: RunState): GoalSummary | undefined {
    const active = new Set(["running", "waiting", "verifying"])
    return this.host.list()
      .filter((goal) => goal.slug !== state.slug && active.has(goal.status))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
  }

  /**
   * T407: when a blocker crosses its repeat threshold, ask the project lead (or the address in OCGOAL_UNBLOCK_TO) for
   * help once, through the same opt-in AgentMBX channel the peer announcements use. Without an identity or a send
   * failure the ledger records why; the goal keeps running either way.
   */
  async requestUnblock(state: RunState, contract: Contract): Promise<void> {
    const blocker = state.blocker
    if (!blocker) return
    const channel = this.peerChannel()
    if (!channel) {
      this.host.store.ledger(state.slug, { type: "unblock-peer-skipped", key: blocker.key, reason: "no peer identity configured (set OCGOAL_PEER_IDENTITY)" })
      return
    }
    const target = unblockPeerTarget(process.env.OCGOAL_UNBLOCK_TO)
    if (!target.ok) {
      this.host.store.ledger(state.slug, { type: "unblock-peer-skipped", key: blocker.key, reason: target.reason })
      return
    }
    const sent = await channel
      .send({
        to: target.to,
        subject: `unblock ${state.slug}: ${blocker.key}`.slice(0, 200),
        text: unblockRequestText({ state, contract, blocker }),
        sessionID: state.sessionID,
        kind: "request",
      })
      .catch(() => undefined)
    this.host.store.ledger(state.slug, sent
      ? { type: "unblock-peer-requested", key: blocker.key, to: target.to, messageId: sent.id }
      : { type: "unblock-peer-failed", key: blocker.key, to: target.to })
  }

  // ───────────────────────────── declared workstreams (T169)

  /**
   * Send each PENDING workstream's brief once, to the worker the contract names.
   * The address is explicit in the contract (the parser refuses wildcards), so
   * the owner's consent to send outward is written down rather than inferred.
   * A dispatch is journalled with its message id; a failure leaves the
   * workstream pending with the reason and is never retried behind the owner's
   * back in the same tick.
   */
  async dispatchWorkstreams(state: RunState, contract: Contract) {
    const planned = planWorkstreams(contract)
    if (!planned.length) return
    const channel = this.peerChannel()
    if (!channel) {
      this.host.store.ledger(state.slug, { type: "workstream-dispatch-skipped", reason: "no peer identity configured (set OCGOAL_PEER_IDENTITY)" })
      return
    }
    for (const workstream of planned) {
      const current = state.workstreams?.[workstream.id]
      if (!current || current.status !== "pending" || this.dispatchingWorkstreams.has(workstream.id)) continue
      this.dispatchingWorkstreams.add(workstream.id)
      try {
        const sent = await channel
          .send({
            to: workstream.worker,
            subject: `workstream ${workstream.id} · ${workstream.task}`,
            text: dispatchBrief({ contract, workstream }),
            sessionID: state.sessionID,
            kind: "request",
          })
          .catch(() => undefined)
        const next: WorkstreamState = sent
          ? { ...current, status: "dispatched", messageId: sent.id, at: Date.now() }
          : { ...current, status: "pending", at: Date.now(), reason: "dispatch could not be sent" }
        state.workstreams = { ...(state.workstreams ?? {}), [workstream.id]: next }
        this.host.persist(state, { announce: [sent
          ? { type: "workstream-dispatch", id: workstream.id, task: workstream.task, worker: workstream.worker, messageId: sent.id }
          : { type: "workstream-dispatch-failed", id: workstream.id, task: workstream.task, worker: workstream.worker }] })
        if (sent) this.host.notice(state.sessionID, M.workstreamDispatched(workstream.id, workstream.worker, workstream.task))
      } finally {
        this.dispatchingWorkstreams.delete(workstream.id)
      }
    }
    if (Object.values(state.workstreams ?? {}).some((workstream) => workstream.status === "dispatched")) this.scheduleWorkstreamPoll(state)
  }

  /**
   * Watch for workstream returns while any brief is outstanding. The poll stops
   * by itself once every dispatched workstream has a verdict; a re-read of the
   * same message cannot flip a decided workstream again.
   */
  private scheduleWorkstreamPoll(state: RunState) {
    const channel = this.peerChannel()
    if (!channel) return
    const key = `workstreams:${state.sessionID}`
    clearTimeout(this.host.timers.get(key))
    const polls = (this.workstreamPolls.get(key) ?? 0) + 1
    this.workstreamPolls.set(key, polls)
    if (polls > 120) return
    const timer = setTimeout(() => {
      void this.host.serial(async () => {
        const contract = this.host.contractOf(state)
        if (!contract) return
        const watching = () => Object.values(state.workstreams ?? {}).some((workstream) => workstream.status === "dispatched" || workstream.status === "rejected")
        if (!watching()) return
        const replies = await channel.replies({ since: 0, sessionID: state.sessionID }).catch(() => [])
        this.consumeWorkstreamReplies(state, contract, replies)
        if (watching()) this.scheduleWorkstreamPoll(state)
      })
    }, this.peerPollMs())
    timer.unref?.()
    this.host.timers.set(key, timer)
  }

  /**
   * Judge a peer reply against the workstream it answers. A return is accepted
   * only with the atoms the task declared; prose-only is rejected BY NAME and
   * recorded, never quietly treated as progress. A workstream never creates a
   * goal — it updates this run's state and nothing else.
   */
  private consumeWorkstreamReplies(state: RunState, contract: Contract, replies: PeerReply[]): Set<string> {
    const planned = planWorkstreams(contract)
    const consumed = new Set<string>()
    if (!planned.length || !replies.length) return consumed
    let touched = false
    const returned: LedgerInput[] = []
    for (const reply of replies) {
      const workstream = planned.find((candidate) => {
        const current = state.workstreams?.[candidate.id]
        if (!current || (current.status !== "dispatched" && current.status !== "rejected")) return false
        // A corrected return may arrive after a rejection, but never an older
        // message than the verdict it would replace.
        if (current.at !== undefined && reply.at <= current.at) return false
        const fromWorker = current.worker === reply.from
        const byMessage = current.messageId !== undefined && current.messageId === reply.id
        if (!fromWorker && !byMessage) return false
        return byMessage || reply.text.includes(candidate.task)
      })
      if (!workstream) continue
      consumed.add(reply.id)
      const verdict = validateReturn(workstream, reply.text)
      const current = state.workstreams![workstream.id]!
      state.workstreams = {
        ...state.workstreams,
        [workstream.id]: { ...current, status: verdict.ok ? "accepted" : "rejected", at: reply.at, ...(verdict.reason ? { reason: verdict.reason } : { reason: undefined }), ...(verdict.ok ? { atoms: verdict.atoms } : {}) },
      }
      touched = true
      returned.push({
        type: "workstream-return",
        id: workstream.id,
        task: workstream.task,
        worker: reply.from,
        ok: verdict.ok,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        atoms: verdict.atoms.slice(0, 8),
      })
      this.host.notice(
        state.sessionID,
        M.workstreamReturned(workstream.id, workstream.task, reply.from, verdict.ok, verdict.reason),
      )
    }
    if (touched) this.host.persist(state, { announce: returned })
    return consumed
  }

  /** After completion, look for next work (a ready CLEO item, then peer replies) via the pure `nextWork`; true only when a NEW goal started, so no owner question. */
  async continueWork(state: RunState, contract: Contract): Promise<boolean> {
    const candidates: WorkCandidate[] = []

    // 1. A ready CLEO item. Only probe when this project is CLEO-linked; an
    //    unlinked project spawns nothing and keeps today's behaviour.
    try {
      if (await cleoFacts(this.host.root, this.host.run)) {
        const ready = await readyCleoTask((command, args, timeoutMs) => this.host.run(process.env.OCGOAL_CLEO_BIN ?? command, args, timeoutMs))
        if (ready.skipped.length) this.host.store.ledger(state.slug, { type: "continue-parent-skipped", tasks: ready.skipped, reason: "a parent's acceptance is a rollup, not work; leaves are preferred" })
        if (ready.task) candidates.push({ source: "cleo", project: this.host.root, taskId: ready.task.id, title: ready.task.title, acceptance: ready.task.acceptance })
      }
    } catch (error) {
      this.host.store.ledger(state.slug, { type: "continue-cleo-error", error: String(error).slice(0, 300) })
    }

    // 2. Peer replies since the last poll. A reply is candidate work, never consent.
    const channel = this.peerChannel()
    if (channel) {
      const replies = await channel.replies({ since: state.peer?.lastReplyAt ?? 0, sessionID: state.sessionID }).catch(() => [])
      if (replies.length) {
        const consumed = this.consumeWorkstreamReplies(state, contract, replies)
        const asNextWork = consumed.size ? replies.filter((reply) => !consumed.has(reply.id)) : replies
        const now = Date.now()
        state.peer = { ...(state.peer ?? {}), outstanding: undefined, lastReplyAt: now,
          candidates: [...(state.peer?.candidates ?? []), ...asNextWork.map((r) => candidateFromReply(r, this.host.root))] }
        this.host.persist(state, { announce: [{ type: "peer-reply", count: replies.length, from: replies.map((r) => r.from), candidates: replies.map((r) => r.text.slice(0, 200)) }] })
        for (const reply of replies) {
          for (const candidate of [candidateFromReply(reply, this.host.root)])
            this.host.notice(state.sessionID, M.peerReplied(candidate.from ?? reply.from, candidate.taskId))
        }
      }
      for (const candidate of state.peer?.candidates ?? [])
        if (!candidates.some((c) => c.messageId === candidate.messageId)) candidates.push(candidate as WorkCandidate)
    }

    const decision = nextWork({
      candidates,
      currentProject: this.host.root,
      visitedProjects: [this.host.root],
      budgetExhausted: budgetUse(state, contract).ratio >= 1,
      allowBudgetExhaustion: contract.autonomy.continue_past_budget === true,
      allowNewProjects: contract.autonomy.visit_new_projects === true,
      ...(state.peer ? { announce: { ...(state.peer.lastAt !== undefined ? { lastAt: state.peer.lastAt } : {}), ...(state.peer.outstanding ? { outstanding: state.peer.outstanding } : {}) } } : { announce: {} }),
      now: Date.now(),
      cooldownMs: this.peerCooldownMs(),
    })

    switch (decision.kind) {
      case "start":
        return this.startContinuation(state, contract, decision.candidate)
      case "announce":
        await this.announceAvailability(state, contract, channel)
        return false
      case "stop":
        this.host.store.ledger(state.slug, { type: "continue-stopped", code: decision.code, reason: decision.reason })
        this.host.notice(state.sessionID, M.continueStopped(decision.reason))
        return false
      default:
        return false
    }
  }

  /** Write the continuation contract and open it in a fresh session. */
  private startContinuation(state: RunState, contract: Contract, candidate: WorkCandidate): boolean {
    if (candidate.source !== "cleo" || !candidate.taskId) {
      this.host.store.ledger(state.slug, { type: "continue-candidate", source: candidate.source, title: candidate.title, from: candidate.from ?? null, taskId: candidate.taskId ?? null })
      return false
    }
    const taken = new Set([...this.host.store.slugs(), ...this.host.store.archivedSlugs()])
    const slug = continuationSlug(candidate.taskId, taken)
    const text = continuationContractYaml({
      slug,
      task: { id: candidate.taskId, title: candidate.title, description: "", acceptance: candidate.acceptance ?? [] },
      sourceSlug: state.slug,
      autonomy: contract.autonomy,
    })
    const parsed = parseContract(text, { slug })
    if (!parsed.contract) {
      this.host.store.ledger(state.slug, { type: "continue-refused", taskId: candidate.taskId, slug, issues: parsed.issues })
      this.host.notice(state.sessionID, M.continueStopped(`the contract generated from ${candidate.taskId} did not validate`))
      return false
    }
    // The successor lives in the same store as the run it continues, so a legacy run never mints a canonical folder behind the owner's back.
    const dir = join(dirname(this.host.store.locate(state.slug)), slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "goal.yaml"), text)
    this.host.store.ledger(state.slug, { type: "continue-work", taskId: candidate.taskId, slug, title: candidate.title, lock: parsed.lock })
    this.host.notice(state.sessionID, M.continueWork(state.title, slug, candidate.taskId))
    const written = relative(this.host.root, join(dir, "goal.yaml")).split("\\").join("/")
    void this.host.transcript(state.sessionID, `◎ Goal complete — "${state.title}". Started the next ready CLEO item ${candidate.taskId} as "${slug}" in a new session; no owner decision was created. The new contract is ${written}.`)
    // startClean creates the session outside the serial queue and queues the
    // start behind this completion turn; called synchronously it would re-enter
    // the queue and deadlock.
    setTimeout(() => {
      if (this.host.disposed()) return
      void this.host.startClean(state.sessionID, slug, {}).catch((error) =>
        this.host.store.ledger(state.slug, { type: "continue-start-failed", taskId: candidate.taskId, slug, error: String(error).slice(0, 300) }))
    }, 0)
    return true
  }

  /** One availability announcement, rate-limited by the pure policy. */
  private async announceAvailability(state: RunState, contract: Contract, channel: PeerChannel | undefined) {
    if (!channel) {
      this.host.store.ledger(state.slug, { type: "peer-announce-skipped", reason: "no peer identity configured (set OCGOAL_PEER_IDENTITY)" })
      return
    }
    const now = Date.now()
    const taskId = contract.cleo?.tasks[0]?.id
    const sent = await channel.announce({
      text: announcementText({ project: this.host.root, ...(taskId ? { taskId } : {}), slug: state.slug }),
      sessionID: state.sessionID,
    }).catch(() => undefined)
    if (!sent) {
      this.host.store.ledger(state.slug, { type: "peer-announce-failed" })
      return
    }
    state.peer = { ...(state.peer ?? {}), lastAt: now, outstanding: { id: sent.id, at: now }, polls: 0 }
    this.host.persist(state, { announce: [{ type: "peer-announce", id: sent.id, taskId: taskId ?? null }] })
    this.host.notice(state.sessionID, M.peerAnnounced(taskId))
    this.schedulePeerPoll(state)
  }

  /** Best-effort: turn replies to the outstanding announcement into candidates. */
  private schedulePeerPoll(state: RunState) {
    const channel = this.peerChannel()
    if (!channel) return
    const key = `peer:${state.sessionID}`
    clearTimeout(this.host.timers.get(key))
    const timer = setTimeout(() => {
      void this.host.serial(async () => {
        const replies = await channel.replies({ since: state.peer?.lastReplyAt ?? 0, sessionID: state.sessionID }).catch(() => [])
        if (!replies.length) {
          // Keep watching while the announcement is outstanding, but never
          // forever: 40 polls at the configured interval is a bounded wait.
          const polls = (state.peer?.polls ?? 0) + 1
          state.peer = { ...(state.peer ?? {}), polls }
          if (state.peer.outstanding && polls < 40) this.schedulePeerPoll(state)
          else if (state.peer.outstanding) this.host.store.ledger(state.slug, { type: "peer-poll-expired", id: state.peer.outstanding.id, polls })
          return
        }
        const now = Date.now()
        const wsContract = this.host.contractOf(state)
        const consumed = wsContract ? this.consumeWorkstreamReplies(state, wsContract, replies) : new Set<string>()
        const asNextWork = consumed.size ? replies.filter((reply) => !consumed.has(reply.id)) : replies
        const candidates = asNextWork.map((r) => candidateFromReply(r, this.host.root))
        state.peer = { ...(state.peer ?? {}), outstanding: undefined, lastReplyAt: now, candidates: [...(state.peer?.candidates ?? []), ...candidates] }
        this.host.persist(state, { announce: [{ type: "peer-reply", count: replies.length, candidates: candidates.map((c) => ({ from: c.from, taskId: c.taskId ?? null, title: c.title })) }] })
        for (const candidate of candidates) this.host.notice(state.sessionID, M.peerReplied(candidate.from ?? "a peer", candidate.taskId))
      })
    }, this.peerPollMs())
    timer.unref?.()
    this.host.timers.set(key, timer)
  }

  /** Write the launch handoff beside the contract: facts with their sources only; a failed probe is omitted, never invented. */
  writeHandoff(state: RunState, contract: Contract, handoff: Handoff, exec: string, rehearsal: Array<{ id: string; pass: boolean }>) {
    try {
      const prior = this.host.store.slugs()
        .filter((s) => s !== state.slug)
        .map((s) => ({ slug: s, run: this.host.store.readRun(s) }))
        .filter((x): x is { slug: string; run: RunState } => !!x.run && isTerminal(x.run.status) && x.run.sessionID === handoff.fromSessionID)
        .sort((a, b) => (b.run.updatedAt ?? 0) - (a.run.updatedAt ?? 0))[0]
      const branch = this.host.spawnSync(["git", "branch", "--show-current"], exec)
      const status = this.host.spawnSync(["git", "-c", "core.quotePath=false", "status", "--porcelain"], exec)
      // The store may be `.cleo/goals` or a pinned root, and a legacy run is not dirty state, so filter every store the guard owns.
      const storeDirs = [this.host.store.roots.goalsRel, this.host.store.roots.archiveRel, this.host.store.roots.legacy.goalsRel, this.host.store.roots.legacy.archiveRel]
      const posix = (path: string) => path.split(sep).join("/")
      const evidenceDir = (slug: string, runId: string) => `${posix(relative(this.host.root, this.host.store.locate(slug)))}/evidence/${runId}/`
      const dirty = status.exitCode === 0
        ? status.stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean).filter((l) => !storeDirs.some((dir) => l.includes(dir)))
        : []
      const doc = buildHandoff({
        slug: state.slug,
        title: contract.title,
        store: { goalsRel: this.host.store.roots.goalsRel },
        fromSessionID: handoff.fromSessionID,
        toSessionID: handoff.toSessionID,
        ...(prior ? { prior: {
          slug: prior.slug, runId: prior.run.runId, lock: prior.run.lock, status: prior.run.status, turn: prior.run.turn,
          evidence: evidenceDir(prior.slug, prior.run.runId),
        } } : {}),
        repo: { ...(state.base.commit ? { head: state.base.commit } : {}), ...(branch.exitCode === 0 && branch.stdout.toString().trim() ? { branch: branch.stdout.toString().trim() } : {}), dirty },
        baseline: rehearsal.map((r) => ({ id: r.id, pass: r.pass })),
        ...(contract.plan[0] ? { nextAction: { step: contract.plan[0].id, title: contract.plan[0].title } } : {}),
        authority: {
          trust: ["goal.yaml (the locked contract)", ...(existsSync(join(this.host.root, "docs", "HANDOFF-v0.8.0.md")) ? ["docs/HANDOFF-v0.8.0.md"] : [])],
          stale: ["docs/HANDOFF.md (its historical body; read the current-state banner before trusting it)"],
        },
        evidence: [evidenceDir(state.slug, state.runId)],
      })
      writeFileSync(join(this.host.store.locate(state.slug), "handoff.md"), `${doc.markdown}\n`)
      writeFileSync(join(this.host.store.locate(state.slug), "handoff.json"), `${JSON.stringify({ schema: doc.schema, generatedAt: doc.generatedAt, ...doc.data }, null, 2)}\n`)
      state.handoff = { ...handoff, file: "handoff.md" }
      this.host.witnessLineage?.(state)
      this.host.store.ledger(state.slug, { type: "handoff-written", file: "handoff.md", prior: prior?.slug ?? null })
    } catch (error) {
      this.host.store.ledger(state.slug, { type: "handoff-failed", error: String(error).slice(0, 300) })
    }
  }
}
