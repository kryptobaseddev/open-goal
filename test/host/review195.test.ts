import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { goalHost, ledger, newSession, run, script, waitStatus, commandNotice } from "./goal.helpers"
import { until } from "./harness"
import { initialRun, setStatus } from "../../src/engine/state"
import { parseContract } from "../../src/contract/parse"
const SLUG = "held-budget"
const goal = (budget: string, title = "held budget") => `schema: goal/v1
id: ${SLUG}
title: ${title}
intent: {verbatim: prove the marker}
outcome: marker.txt exists
non_goals: [other files]
criteria:
  - id: C1
    statement: marker.txt SHALL exist
    check: {kind: file, path: marker.txt}
plan:
  - {id: S1, title: write marker.txt, proves: [C1]}
${budget ? "budget: " + budget : ""}
`
const BIN = join(import.meta.dir, "../../dist/cli.js")
const envFor = () => { const e: any = { ...process.env, CLEO_HOOK_PROVIDER: "claude-code" }; for (const k of ["CLAUDE_CODE_SESSION_ID","CLAUDE_SESSION_ID","CODEX_THREAD_ID","CLEO_SESSION_ID","CLEO_AGENT_ID"]) delete e[k]; return e }
const cli = (cwd: string, args: string[], input = "") => { const r = spawnSync("node", [BIN, ...args], { cwd, input, env: envFor(), encoding: "utf8" }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() } }
const say = (...a: unknown[]) => console.log("R195", ...a.map((x) => typeof x === "string" ? x : JSON.stringify(x)))
const brief = (s: any) => ({ status: s.status, turn: s.turn, rev: s.revision, reason: s.reason, bound: s.bound?.sessionID })
const parkOrThink = script((_r, turn) => turn.trigger.includes("SLOW") ? { text: "slow owner turn", delayMs: 8000 } : { text: "thinking" })
const thinkSlow = script((_r, turn) => ({ text: "thinking", delayMs: 3000 }))

test("H1 ocg resume on a paused OpenCode-driven run", async () => {
  const host = await goalHost(thinkSlow, { [`.opencode/goals/${SLUG}/goal.yaml`]: goal("{turns: 50}") })
  try {
    const s = await newSession(host)
    await host.client.session.command({ sessionID: s, name: "goal", text: "start " + SLUG } as any)
    await until(async () => (await run(host, SLUG))?.turn >= 1 ? true : undefined, 30000)
    await commandNotice(host, s, "pause " + SLUG, /paused/i, 30000).catch((e) => say("pause notice", String(e).slice(0, 200)))
    await Bun.sleep(5000)
    const p = await run(host, SLUG); say("H1 paused", brief(p))
    say("H1 ocg resume", cli(host.project, ["resume", SLUG]))
    await Bun.sleep(12000)
    const after = await run(host, SLUG); say("H1 12s later", brief(after))
    const ev = await ledger(host, SLUG); say("H1 tail", ev.slice(-6).map((e: any) => [e.type, e.kind, e.by, e.source, e.turn]))
    const n = await commandNotice(host, s, "resume " + SLUG, /resum|running/i, 20000).catch((e) => String(e).slice(0, 400)); say("H1 /goal resume says", n)
    await Bun.sleep(9000)
    say("H1 after /goal resume", brief(await run(host, SLUG)), (await ledger(host, SLUG)).slice(-6).map((e: any) => [e.type, e.kind, e.by, e.source, e.turn]))
  } finally { await host.stop() }
}, 180000)

test("H2 busy session amend confirm: how many admissions", async () => {
  const host = await goalHost(parkOrThink, { [`.opencode/goals/${SLUG}/goal.yaml`]: goal("{turns: 2}") })
  try {
    const s = await newSession(host)
    await host.client.session.command({ sessionID: s, name: "goal", text: "start " + SLUG } as any)
    const stopped = await waitStatus(host, ["budget_limited"], 90000, SLUG); say("H2 stopped", brief(stopped))
    await Bun.write(join(host.project, `.opencode/goals/${SLUG}/goal.yaml`), goal("{turns: 6}", "raised"))
    // unconfirmed edit refuses on both surfaces
    say("H2 unconfirmed /goal resume", await commandNotice(host, s, "resume " + SLUG, /budget|resum/i, 20000).catch((e) => String(e).slice(0, 300)))
    say("H2 unconfirmed ocg resume", cli(host.project, ["resume", SLUG]), brief(await run(host, SLUG)))
    const before = (await ledger(host, SLUG)).length
    void host.client.session.prompt({ sessionID: s, text: "SLOW question from the owner" } as any).catch((e: any) => say("prompt err", String(e)))
    await Bun.sleep(2500)
    await host.client.session.command({ sessionID: s, name: "goal", text: "amend confirm" } as any)
    await Bun.sleep(25000)
    const ev = (await ledger(host, SLUG)).slice(before)
    say("H2 events", ev.map((e: any) => [e.type, e.kind, e.by, e.turn, e.at ?? e.ts]))
    say("H2 final", brief(await run(host, SLUG)))
  } finally { await host.stop() }
}, 200000)

for (const variant of ["amend", "ocg"] as const) test("H3 tick-harness run on a real host + real bin: " + variant, async () => {
  const old = goal("{turns: 5}"), parsed = parseContract(old, { slug: SLUG })
  const st = initialRun(parsed.contract!, { sessionID: "ses_A", runId: "run1", lock: parsed.lock, harness: { name: "claude", version: null, capabilities: null } as any })
  st.turn = 5; st.wrapup = true; setStatus(st, "budget_limited", "budget used")
  const dir = `.opencode/goals/${SLUG}`
  const host = await goalHost(parkOrThink, { [dir + "/goal.yaml"]: old, [dir + "/run.json"]: JSON.stringify(st), [dir + "/evidence/run1/contract.yaml"]: old, [dir + "/ledger.jsonl"]: JSON.stringify({ at: Date.now(), type: "start", runId: "run1", lock: parsed.lock, sessionID: "ses_A" }) + "\n" })
  try {
    const s = await newSession(host)
    const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "ses_A" })
    say(variant, "H3 held tick", cli(host.project, ["tick"], stop).out, brief(await run(host, SLUG)))
    await Bun.write(join(host.project, dir, "goal.yaml"), goal("{turns: 20}", "raised"))
    say(variant, "H3 unconfirmed ocg resume", cli(host.project, ["resume", SLUG]))
    say(variant, "H3 unconfirmed /goal resume", await commandNotice(host, s, "resume " + SLUG, /budget|resum/i, 20000).catch((e) => String(e).slice(0, 300)), brief(await run(host, SLUG)))
    if (variant === "amend") {
      say("H3 amend notice", await commandNotice(host, s, "amend confirm", /amend/i, 20000).catch((e) => String(e).slice(0, 400)))
    } else {
      // the pre-#195 state: the amendment is confirmed and locked, the run left held
      const np = parseContract(goal("{turns: 20}", "raised"), { slug: SLUG }); const cur: any = await run(host, SLUG); cur.lock = np.lock; cur.revision = (cur.revision ?? 0) + 1; cur.updatedAt = Date.now()
      await Bun.write(join(host.project, dir, "run.json"), JSON.stringify(cur)); await Bun.write(join(host.project, dir, "evidence/run1/contract-" + np.lock + ".yaml"), goal("{turns: 20}", "raised"))
      say("H3 ocg resume", cli(host.project, ["resume", SLUG]))
    }
    say(variant, "H3 after", brief(await run(host, SLUG)))
    const t = cli(host.project, ["tick"], stop); say(variant, "H3 next Stop", t.out.slice(0, 160), brief(await run(host, SLUG)))
    say(variant, "H3 ledger", (await ledger(host, SLUG)).map((e: any) => [e.type, e.kind, e.by, e.source, e.turn]))
  } finally { await host.stop() }
}, 120000)
