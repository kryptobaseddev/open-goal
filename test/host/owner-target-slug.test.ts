import { describe, expect, test } from "bun:test"
import { parseContract } from "../../src/contract/parse"
import { initialRun, setStatus } from "../../src/engine/state"
import { Store } from "../../src/engine/store"
import { DEMO_GOAL, commandNotice, distinctDemoGoal, goalHost, newSession, run, script } from "./goal.helpers"
import { until } from "./harness"

// T249 review: an owner command that names a slug acts on that named goal even when the typing session has its own
// live goal. `/goal resume demo` from a session that owns `other` must resume `demo`, not touch `other`.

const noop = script(() => ({ text: "Nothing to do." }))

describe("owner commands name their goal first (T249 review)", () => {
  test("a typed /goal resume <slug> in a session that owns another live goal resumes the named goal", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const host = await goalHost(noop, { ".opencode/goals/other/goal.yaml": distinctDemoGoal("other", "Other goal") })
    try {
      const owner = await newSession(host)
      const demoSession = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "start other" } as any)
      await until(async () => {
        try {
          return (await run(host, "other")).slug === "other" ? true : undefined
        } catch {
          return undefined
        }
      }, 15000)
      const store = new Store(host.project)
      const paused = initialRun(parsed.contract!, { sessionID: demoSession, runId: "run_demo", lock: parsed.lock, now: Date.now() })
      setStatus(paused, "paused", "paused by owner", Date.now())
      expect(store.writeRun(paused).written).toBe(true)
      store.ledger("demo", { type: "start", runId: "run_demo", sessionID: demoSession })
      const otherBefore = (await run(host, "other")) as { status?: string; runId?: string }
      expect(otherBefore.status).toBe("running")
      await host.client.session.command({ sessionID: owner, name: "goal", text: "resume demo" } as any)
      const resumed = await until(async () => {
        const r = (await run(host, "demo")) as { status?: string }
        return r.status === "running" ? r : undefined
      }, 15000)
      expect(resumed.status).toBe("running")
      const otherAfter = (await run(host, "other")) as { status?: string; runId?: string }
      expect(otherAfter.runId).toBe(otherBefore.runId)
      expect(otherAfter.status).toBe("running")
    } finally {
      await host.stop()
    }
  }, 60000)

  test("reject C1 <word that is a goal name> stays on the session's own live goal with the word in the reason; from a session with no live goal it names that goal and is not in the reason (T249 round 4)", async () => {
    const host = await goalHost(noop, { ".opencode/goals/other/goal.yaml": distinctDemoGoal("other", "Other goal") })
    try {
      const a = await newSession(host)
      const b = await newSession(host)
      const c = await newSession(host)
      await host.client.session.command({ sessionID: a, name: "goal", text: "start demo" } as any)
      await until(async () => {
        try {
          return (await run(host, "demo")).slug === "demo" ? true : undefined
        } catch {
          return undefined
        }
      }, 15000)
      await host.client.session.command({ sessionID: b, name: "goal", text: "start other" } as any)
      await until(async () => {
        try {
          return (await run(host, "other")).slug === "other" ? true : undefined
        } catch {
          return undefined
        }
      }, 15000)
      // a owns a live goal: "other" after the criterion is part of the reason, not a target slug
      const saidOwn = await commandNotice(host, a, "reject C1 other needs work", /rejected/i, 25000)
      expect(saidOwn).toContain("demo")
      expect((await run(host, "demo")).criteria.C1).toMatchObject({ status: "fail", by: "human", detail: "rejected by the owner: other needs work" })
      expect((await run(host, "other")).criteria.C1?.by).not.toBe("human")
      // c owns no goal: the token after the criterion names other, and is not part of the reason
      const saidNamed = await commandNotice(host, c, "reject C1 other needs work", /rejected/i, 25000)
      expect(saidNamed).toContain("other")
      expect((await run(host, "other")).criteria.C1).toMatchObject({ status: "fail", by: "human", detail: "rejected by the owner: needs work" })
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a typed /goal archive <slug> archives a finished named goal even when this session owns another live goal (T249 round 3)", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const host = await goalHost(noop, { ".opencode/goals/other/goal.yaml": distinctDemoGoal("other", "Other goal") })
    try {
      const owner = await newSession(host)
      const finished = await newSession(host)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "start other" } as any)
      await until(async () => {
        try {
          return (await run(host, "other")).slug === "other" ? true : undefined
        } catch {
          return undefined
        }
      }, 15000)
      const store = new Store(host.project)
      const done = initialRun(parsed.contract!, { sessionID: finished, runId: "run_demo", lock: parsed.lock, now: Date.now() })
      setStatus(done, "complete", "done", Date.now())
      expect(store.writeRun(done).written).toBe(true)
      store.ledger("demo", { type: "start", runId: "run_demo", sessionID: finished })
      await host.client.session.command({ sessionID: owner, name: "goal", text: "archive demo" } as any)
      await until(async () => {
        try {
          await host.readProject(".opencode/goals-archive/demo/goal.yaml")
          return true
        } catch {
          return undefined
        }
      }, 25000)
      expect(await host.readProject(".opencode/goals-archive/demo/ledger.jsonl")).toContain('"type":"archived"')
      expect(((await run(host, "other")) as { status?: string }).status).toBe("running")
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a typed /goal archive <slug> follows a newer disk generation that finished the run after the server mirrored it running (T249 round 4)", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const host = await goalHost(noop, {})
    try {
      const owner = await newSession(host)
      const store = new Store(host.project)
      const running = initialRun(parsed.contract!, { sessionID: owner, runId: "run_demo", lock: parsed.lock, now: 1000 })
      expect(store.writeRun(running).written).toBe(true)
      store.ledger("demo", { type: "start", runId: "run_demo", sessionID: owner })
      // the server mirrors this running copy into memory
      await host.client.session.command({ sessionID: owner, name: "goal", text: "reload" } as any)
      // the run finishes on disk after the mirror
      const disk = store.readRun("demo")!
      setStatus(disk, "complete", "done", Date.now() + 5000)
      expect(store.writeRun(disk).written).toBe(true)
      await host.client.session.command({ sessionID: owner, name: "goal", text: "archive demo" } as any)
      await until(async () => {
        try {
          await host.readProject(".opencode/goals-archive/demo/goal.yaml")
          return true
        } catch {
          return undefined
        }
      }, 25000)
      expect(await host.readProject(".opencode/goals-archive/demo/ledger.jsonl")).toContain('"type":"archived"')
    } finally {
      await host.stop()
    }
  }, 60000)

  test("a typed /goal resume <slug> sees a newer disk generation over the server's stale mirrored copy (T249 round 3)", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const host = await goalHost(noop, {})
    try {
      const owner = await newSession(host)
      const demoSession = await newSession(host)
      const store = new Store(host.project)
      const running = initialRun(parsed.contract!, { sessionID: demoSession, runId: "run_demo", lock: parsed.lock, now: 1000 })
      expect(store.writeRun(running).written).toBe(true)
      store.ledger("demo", { type: "start", runId: "run_demo", sessionID: demoSession })
      // the server mirrors this running copy into memory
      await host.client.session.command({ sessionID: owner, name: "goal", text: "reload" } as any)
      // a harness moves the same generation on disk to verifying, stranded with a legacy tick line
      const disk = store.readRun("demo")!
      setStatus(disk, "verifying", "tick verification", Date.now() + 5000)
      expect(store.writeRun(disk).written).toBe(true)
      store.ledger("demo", { type: "verify-start", source: "claim", turn: 1, by: "tick" })
      await host.client.session.command({ sessionID: owner, name: "goal", text: "resume demo" } as any)
      const resumed = await until(async () => {
        const r = (await run(host, "demo")) as { status?: string }
        return r.status === "running" ? r : undefined
      }, 15000)
      expect(resumed.status).toBe("running")
    } finally {
      await host.stop()
    }
  }, 60000)

  test("after a refused bare /goal resume the reply suggests /goal resume <slug>, and a repeat bare resume reads the disk copy (T357)", async () => {
    const parsed = parseContract(DEMO_GOAL, { slug: "demo" })
    const host = await goalHost(noop, {})
    try {
      const owner = await newSession(host)
      const store = new Store(host.project)
      const paused = initialRun(parsed.contract!, { sessionID: owner, runId: "run_demo", lock: parsed.lock, now: 1000 })
      setStatus(paused, "paused", "paused by you", 1500)
      expect(store.writeRun(paused).written).toBe(true)
      store.ledger("demo", { type: "start", runId: "run_demo", sessionID: owner })
      // the server mirrors the paused copy into memory
      await commandNotice(host, owner, "reload", /re-announced/, 15000)
      // another writer advances the same generation on disk within the same recency; memory is now stale
      const disk = store.readRun("demo")!
      const recency = disk.updatedAt
      const revision = disk.revision ?? 0
      expect(store.writeRun({ ...disk }).written).toBe(true)
      expect(store.readRun("demo")!.updatedAt).toBe(recency)
      expect(store.readRun("demo")!.revision).toBeGreaterThan(revision)
      // bare /goal resume acts on the stale memory copy and is refused; the reply names the named resume
      const refused = await commandNotice(host, owner, "resume", /Could not resume/, 15000)
      expect(refused).toContain("/goal resume demo")
      expect((await run(host, "demo")).status).toBe("paused")
      // a repeat bare resume reads the disk copy (not the stale memory copy) and resumes the goal
      await host.client.session.command({ sessionID: owner, name: "goal", text: "resume" } as any)
      const resumed = await until(async () => {
        const r = (await run(host, "demo")) as { status?: string }
        return r.status === "running" ? r : undefined
      }, 15000)
      expect(resumed.status).toBe("running")
    } finally {
      await host.stop()
    }
  }, 60000)
})
