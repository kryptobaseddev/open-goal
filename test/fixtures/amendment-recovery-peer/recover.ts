import { join } from "node:path"
import { AmendmentFlow, type AmendmentHost } from "../../../src/engine/amendment-flow"
import { AmendmentStore } from "../../../src/engine/amendments"
import { DecisionStore } from "../../../src/engine/decisions"
import { LaunchStore } from "../../../src/engine/launches"
import { announceAfterWrite, Store } from "../../../src/engine/store"
import type { SessionFacts } from "../../../src/engine/turn-application"

// TEST ONLY (T309): a second, live process that runs startup amendment
// recovery against the same fixture root as test/unit/amendment-flow.test.ts.
const root = process.argv[2]!
const store = new Store(root, undefined, { log: () => {} })
const reviews = new AmendmentStore(join(root, ".owner-amendments.json"))
const facts = new Map<string, SessionFacts>()
const host: AmendmentHost = {
  serial: async (fn) => fn(),
  runs: new Map(), loaded: new Map(), timers: new Map(), store,
  amendmentReviews: reviews,
  launches: new LaunchStore(join(root, ".owner-launches.json")),
  decisions: new DecisionStore(join(root, ".owner-decisions.json")),
  pendingDecisions: new Map(), pendingFormDecisions: new Map(), recoveredAmendmentRuns: new Set(),
  rpc: () => undefined,
  factsOf: (sessionID) => {
    const f = facts.get(sessionID) ?? { busy: false, forms: new Set<string>(), deferred: [] }
    facts.set(sessionID, f)
    return f
  },
  persist: (state) => store.writeRun(state),
  journal: (slug, outcome, events = []) => announceAfterWrite((event) => store.ledger(slug, event), outcome.written, events),
  emitUpdate: () => {}, notice: () => {}, transcript: async () => {}, resumeAccepted: async () => undefined, lookAgain: () => {},
  presentAmendment: async () => {}, actorIsLive: async () => false, ownerMessages: async () => [],
  sendRevisionPrompt: async () => {}, cancelForm: async () => {}, interruptSession: async () => undefined, formState: async () => undefined,
  heldDecision: () => undefined,
}
let error: string | undefined
try { new AmendmentFlow(host).recoverAmendmentCommits() } catch (e) { error = String(e) }
console.log(JSON.stringify({ pid: process.pid, error, reviews: reviews.all().map((p) => ({ id: p.id, status: p.status, issuerPID: p.issuerPID })), lock: store.readRun("demo")?.lock }))
