import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../../src/engine/store"

// T266 — `cleo goal start` (cleocode T15448) shells out to the published bin
// and never parses prose: `node dist/cli.js start --json` prints exactly one
// JSON object on stdout, warnings go to stderr, and `status --json <slug>`
// answers in open-goal.status/v1 before and after.

const DIST = join(import.meta.dir, "..", "..", "dist", "cli.js")
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const GOAL = (slug: string, check = "check: {kind: file, path: proof.txt}") => `schema: goal/v1
id: ${slug}
title: a goal CLEO starts
intent:
  verbatim: "make proof.txt exist"
outcome: proof.txt exists
non_goals: [Touching anything else]
criteria:
  - id: C1
    statement: proof.txt SHALL exist
    ${check}
verification: {mode: host}
`

function project(slug: string, goal: string) {
  const root = mkdtempSync(join(tmpdir(), "ocg-start-json-"))
  dirs.push(root)
  const goalDir = join(root, ".opencode", "goals", slug)
  mkdirSync(goalDir, { recursive: true })
  writeFileSync(join(goalDir, "goal.yaml"), goal)
  const env = { ...(process.env as Record<string, string>), GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@test.invalid", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@test.invalid" }
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "seed"]]) Bun.spawnSync(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
  return { root, runFile: join(goalDir, "run.json") }
}

async function bin(root: string, args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const base = { ...(process.env as Record<string, string>) }
  delete base.CLEO_HOOK_PROVIDER
  // T281/T263: the start falls back to these for provenance and the launching lead, so a test sets them itself.
  delete base.CLEO_SESSION_ID
  delete base.CLEO_AGENT_ID
  delete base.OPENCODE_SESSION_ID
  delete base.CLAUDE_CODE_SESSION_ID
  delete base.CLAUDE_SESSION_ID
  delete base.CODEX_THREAD_ID
  const env = Object.fromEntries(Object.entries({ ...base, ...extraEnv }).filter(([, v]) => v !== undefined)) as Record<string, string>
  const proc = Bun.spawn(["node", DIST, ...args], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code: Number(code) }
}

/** stdout is exactly one JSON object and a newline: nothing else, never prose. */
const one = (stdout: string) => {
  expect(stdout.endsWith("\n")).toBe(true)
  expect(stdout.trimEnd().split("\n")).toHaveLength(1)
  return JSON.parse(stdout)
}

describe.skipIf(!Bun.which("node"))("node dist/cli.js start --json (T266)", () => {
  test("starts: one object {ok, runId, slug, harness, lock}; the warning and the started line on stderr; status reads it live", async () => {
    const p = project("driven", GOAL("driven"))
    expect(one((await bin(p.root, ["status", "--json", "driven"])).stdout)).toMatchObject({ schema: "open-goal.status/v1", state: "missing", status: "draft" })
    // no CLEO_HOOK_PROVIDER: the harness warning must stay off stdout
    const started = await bin(p.root, ["start", "driven", "--session", "ses_worker", "--json"])
    expect(started.code).toBe(0)
    const body = one(started.stdout)
    expect(Object.keys(body)).toEqual(["ok", "runId", "slug", "harness", "lock"])
    expect(body).toMatchObject({ ok: true, slug: "driven", harness: "unknown" })
    expect(started.stderr).toContain("warning: CLEO_HOOK_PROVIDER is not set")
    expect(started.stderr).toContain("ocg start: started driven")
    const status = await bin(p.root, ["status", "--json", "driven"])
    expect(status.code).toBe(0)
    expect(one(status.stdout)).toEqual({
      schema: "open-goal.status/v1",
      slug: "driven",
      state: "live",
      status: "running",
      runId: body.runId,
      lock: body.lock,
      harness: "unknown",
      turn: 0,
      lastTick: null,
      holds: [],
      steps: [],
      progress: null,
      title: expect.any(String),
      proven: 0,
      total: 1,
      updatedAt: expect.any(Number),
      // T345: a run started for a session is sealed to it; status names the bound session and that no Stop arrived yet.
      bound: { harness: "unknown", sessionID: "ses_worker", at: expect.any(Number), stops: 0, seen: false, note: "bound to harness session ses_worker; no Stop from it has arrived" },
      // T456: whose goal it is, and the way on from another session.
      session: { sessionID: "ses_worker", note: expect.stringContaining("cleo-goal takeover driven") },
      // T421: no provider was named, so no config can be read for it.
      stopHook: { state: "unknown", file: null, note: expect.stringContaining("no Stop hook config is known") },
    })
    // a second start is refused with its code, a non-zero exit, and no prose on stdout
    const again = await bin(p.root, ["start", "driven", "--session", "ses_other", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(again.code).toBe(1)
    expect(one(again.stdout)).toEqual({ ok: false, code: "E_GOAL_LIVE", reason: 'Refused: goal "driven" is already running in another session (ses_worker).' })
  }, 30000)

  test("refuses by code: a harness that cannot run the goal, a missing goal, and a usage error", async () => {
    const p = project("human", GOAL("human", 'check: {kind: human, ask: "Did the owner review it?"}'))
    const refused = await bin(p.root, ["start", "human", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(refused.code).toBe(1)
    expect(one(refused.stdout)).toMatchObject({ ok: false, code: "E_CAPABILITY" })
    expect(existsSync(p.runFile)).toBe(false)
    const missing = await bin(p.root, ["start", "nowhere", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(missing.code).toBe(1)
    expect(one(missing.stdout)).toMatchObject({ ok: false, code: "E_CONTRACT" })
    const usage = await bin(p.root, ["start", "human", "--json"])
    expect(usage.code).toBe(2)
    expect(one(usage.stdout)).toMatchObject({ ok: false, code: "E_USAGE" })
    expect(one((await bin(p.root, ["status", "--json", "nowhere"])).stdout)).toMatchObject({ state: "missing", status: null })
  }, 30000)

  test("T277: provenance flags in any order are recorded and echoed; a bad one is E_USAGE and starts nothing", async () => {
    const p = project("prov", GOAL("prov"))
    const prov = { actor: "open-goal-lead", onBehalfOf: "owner", delegation: "D001", source: "cleo goal start" }
    const bad = await bin(p.root, ["start", "prov", "--session", "ses_worker", "--json", "--actor", "a\nb"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(bad.code).toBe(2)
    expect(one(bad.stdout)).toMatchObject({ ok: false, code: "E_USAGE", reason: expect.stringContaining("--actor must be a single line") })
    expect(existsSync(p.runFile)).toBe(false)
    const started = await bin(p.root, ["start", "--source", prov.source, "--json", "--delegation", prov.delegation, "prov", "--on-behalf-of", prov.onBehalfOf, "--session", "ses_worker", "--actor", prov.actor], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(started.code).toBe(0)
    const body = one(started.stdout)
    expect(Object.keys(body)).toEqual(["ok", "runId", "slug", "harness", "lock", "provenance"])
    expect(body.provenance).toEqual(prov)
    expect(JSON.parse(readFileSync(p.runFile, "utf8")).provenance).toEqual(prov)
    const start = readFileSync(join(p.root, ".opencode", "goals", "prov", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(start).toMatchObject({ runId: body.runId, provenance: prov, actorSessionID: prov.actor })
    expect(one((await bin(p.root, ["status", "--json", "prov"])).stdout)).toMatchObject({ state: "live", runId: body.runId, provenance: prov })
  }, 30000)

  test("T281: --flag=value forms parse; an empty --actor falls back to CLEO_SESSION_ID; the agent is recorded and shown", async () => {
    const p = project("eqform", GOAL("eqform"))
    const empty = await bin(p.root, ["start", "eqform", "--session=", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(empty.code).toBe(2)
    expect(one(empty.stdout)).toMatchObject({ ok: false, code: "E_USAGE" })
    const started = await bin(p.root, ["start", "eqform", "--session=ses_worker", "--actor", "", "--agent=lead-agent", "--source=cleo goal start", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_env", CLEO_AGENT_ID: "env-agent" })
    expect(started.code).toBe(0)
    const prov = { actor: "ses_env", agent: "lead-agent", source: "cleo goal start" }
    expect(one(started.stdout).provenance).toEqual(prov)
    const start = readFileSync(join(p.root, ".opencode", "goals", "eqform", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(start).toMatchObject({ sessionID: "ses_worker", provenance: prov, actorSessionID: "ses_env", agent: "lead-agent" })
    expect(one((await bin(p.root, ["status", "--json", "eqform"])).stdout)).toMatchObject({ state: "live", provenance: prov })
  }, 30000)

  test("T263: ocg start records the launching lead as parentSessionID from --parent or CLEO_SESSION_ID, in run.json, the start line and the lineage store", async () => {
    const p = project("parented", GOAL("parented"))
    const lineageFile = join(p.root, "lineage.json")
    const started = await bin(p.root, ["start", "parented", "--session", "ses_worker", "--parent", "ses_lead", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_LINEAGE: lineageFile })
    expect(started.code).toBe(0)
    const body = one(started.stdout)
    expect(JSON.parse(readFileSync(p.runFile, "utf8")).parentSessionID).toBe("ses_lead")
    const start = readFileSync(join(p.root, ".opencode", "goals", "parented", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(start).toMatchObject({ runId: body.runId, sessionID: "ses_worker", parentSessionID: "ses_lead" })
    const lineage = JSON.parse(readFileSync(lineageFile, "utf8"))
    const lineageProject = Object.values(lineage.projects)[0] as { runs: Record<string, Record<string, { parentSessionID?: string; sessionID?: string }>> }
    expect(lineageProject.runs.parented[body.runId]).toMatchObject({ parentSessionID: "ses_lead", sessionID: "ses_worker" })

    const q = project("parentenv", GOAL("parentenv"))
    const fromEnv = await bin(q.root, ["start", "parentenv", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_lead_env", OCGOAL_LINEAGE: join(q.root, "lineage.json") })
    expect(fromEnv.code).toBe(0)
    expect(JSON.parse(readFileSync(q.runFile, "utf8")).parentSessionID).toBe("ses_lead_env")
    const envStart = readFileSync(join(q.root, ".opencode", "goals", "parentenv", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(envStart.parentSessionID).toBe("ses_lead_env")

    const bad = await bin(p.root, ["start", "parented", "--session", "ses_other", "--parent", "a\nb", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(bad.code).toBe(2)
    expect(one(bad.stdout)).toMatchObject({ ok: false, code: "E_USAGE", reason: expect.stringContaining("--parent must be a single line") })
  }, 30000)

  test("T263 round 2: a session is never its own parent, and a lead's CLEO session id resolves to its host session id in the lineage store", async () => {
    // --parent equal to --session: nothing recorded as parent
    const p = project("selfparent", GOAL("selfparent"))
    const self = await bin(p.root, ["start", "selfparent", "--session", "ses_same", "--parent", "ses_same", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", OCGOAL_LINEAGE: join(p.root, "lineage.json") })
    expect(self.code).toBe(0)
    expect(JSON.parse(readFileSync(p.runFile, "utf8")).parentSessionID).toBeUndefined()
    const selfStart = readFileSync(join(p.root, ".opencode", "goals", "selfparent", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(selfStart.parentSessionID).toBeUndefined()

    // CLEO_SESSION_ID equal to --session: the fallback is ignored
    const q = project("selfenv", GOAL("selfenv"))
    const envSelf = await bin(q.root, ["start", "selfenv", "--session", "ses_same", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_same", OCGOAL_LINEAGE: join(q.root, "lineage.json") })
    expect(envSelf.code).toBe(0)
    expect(JSON.parse(readFileSync(q.runFile, "utf8")).parentSessionID).toBeUndefined()

    // a lead named only by its CLEO session id resolves to its host session id (the session the engine matches for standing)
    const r = project("resolved", GOAL("resolved"))
    const lineageFile = join(r.root, "lineage.json")
    const resolved = await bin(r.root, ["start", "resolved", "--session", "ses_worker", "--parent", "ses_cleo_lead", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_cleo_lead", OPENCODE_SESSION_ID: "ses_host_lead", OCGOAL_LINEAGE: lineageFile })
    expect(resolved.code).toBe(0)
    const body = one(resolved.stdout)
    expect(JSON.parse(readFileSync(r.runFile, "utf8")).parentSessionID).toBe("ses_host_lead")
    const startLine = readFileSync(join(r.root, ".opencode", "goals", "resolved", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(startLine).toMatchObject({ runId: body.runId, sessionID: "ses_worker", parentSessionID: "ses_host_lead" })
    const lineageProject = Object.values(JSON.parse(readFileSync(lineageFile, "utf8")).projects)[0] as { runs: Record<string, Record<string, { parentSessionID?: string }>> }
    expect(lineageProject.runs.resolved[body.runId]).toMatchObject({ parentSessionID: "ses_host_lead", sessionID: "ses_worker" })
    expect(startLine.actorSessionID).toBe("ses_cleo_lead")

    // the CLEO_SESSION_ID fallback alone resolves the same way
    const s = project("envresolved", GOAL("envresolved"))
    const envResolved = await bin(s.root, ["start", "envresolved", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_cleo_lead", OPENCODE_SESSION_ID: "ses_host_lead", OCGOAL_LINEAGE: join(s.root, "lineage.json") })
    expect(envResolved.code).toBe(0)
    expect(JSON.parse(readFileSync(s.runFile, "utf8")).parentSessionID).toBe("ses_host_lead")
  }, 30000)

  test("T263 round 3: nested Codex-from-Claude and inherited OpenCode host vars never pick the wrong parent; a host var naming the started session drops it; unambiguous host resolves", async () => {
    // Codex launched from a Claude shell, as lead: two distinct host ids -> keep CLEO id
    const lead = project("nestedlead", GOAL("nestedlead"))
    const nestedLeadEnv = { CLEO_HOOK_PROVIDER: "codex", CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_ancestor", CODEX_THREAD_ID: "ses_codex_lead", OCGOAL_LINEAGE: join(lead.root, "lineage.json") }
    const nestedLead = await bin(lead.root, ["start", "nestedlead", "--session", "ses_worker", "--parent", "ses_cleo_lead", "--json"], nestedLeadEnv)
    expect(nestedLead.code).toBe(0)
    expect(JSON.parse(readFileSync(lead.runFile, "utf8")).parentSessionID).toBe("ses_cleo_lead")
    const nestedLine = readFileSync(join(lead.root, ".opencode", "goals", "nestedlead", "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "start")
    expect(nestedLine.parentSessionID).toBe("ses_cleo_lead")

    // Codex from a Claude shell as a self-start: CODEX_THREAD_ID names the started session -> no parent at all
    const self = project("nestedself", GOAL("nestedself"))
    const nestedSelf = await bin(self.root, ["start", "nestedself", "--session", "ses_codex_lead", "--json"], { ...nestedLeadEnv, CLEO_SESSION_ID: "ses_cleo_self", OCGOAL_LINEAGE: join(self.root, "lineage.json") })
    expect(nestedSelf.code).toBe(0)
    expect(JSON.parse(readFileSync(self.runFile, "utf8")).parentSessionID).toBeUndefined()
    // ...even with an explicit --parent
    const selfExplicit = project("nestedself2", GOAL("nestedself2"))
    const nestedSelfExplicit = await bin(selfExplicit.root, ["start", "nestedself2", "--session", "ses_codex_lead", "--parent", "ses_claude_ancestor", "--json"], { ...nestedLeadEnv, OCGOAL_LINEAGE: join(selfExplicit.root, "lineage.json") })
    expect(nestedSelfExplicit.code).toBe(0)
    expect(JSON.parse(readFileSync(selfExplicit.runFile, "utf8")).parentSessionID).toBeUndefined()

    // Claude lead with an inherited OPENCODE_SESSION_ID: two distinct host ids -> keep CLEO id, not the OpenCode session
    const inherited = project("inherited", GOAL("inherited"))
    const inheritedStart = await bin(inherited.root, ["start", "inherited", "--session", "ses_worker", "--parent", "ses_cleo_lead", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_lead", OPENCODE_SESSION_ID: "ses_opencode_inherited", OCGOAL_LINEAGE: join(inherited.root, "lineage.json") })
    expect(inheritedStart.code).toBe(0)
    expect(JSON.parse(readFileSync(inherited.runFile, "utf8")).parentSessionID).toBe("ses_cleo_lead")

    // unambiguous: one host session variable translates the CLEO id
    const one = project("onehost", GOAL("onehost"))
    const oneStart = await bin(one.root, ["start", "onehost", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code", CLEO_SESSION_ID: "ses_cleo_lead", CLAUDE_CODE_SESSION_ID: "ses_claude_lead", OCGOAL_LINEAGE: join(one.root, "lineage.json") })
    expect(oneStart.code).toBe(0)
    expect(JSON.parse(readFileSync(one.runFile, "utf8")).parentSessionID).toBe("ses_claude_lead")
  }, 30000)

  test("without --json the start answers as it always did", async () => {
    const p = project("plain", GOAL("plain"))
    const started = await bin(p.root, ["start", "plain", "--session", "ses_worker"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(started.code).toBe(0)
    expect(one(started.stdout)).toMatchObject({ ok: true, slug: "plain", sessionID: "ses_worker", harness: "claude" })
    const again = await bin(p.root, ["start", "plain", "--session", "ses_other"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(again.code).toBe(1)
    expect(Object.keys(one(again.stdout))).toEqual(["ok", "slug", "reason"])
  }, 30000)

  test("any flag order; a status slug that is a flag is E_STATUS; finished and archived goals read through the bin", async () => {
    const p = project("ordered", GOAL("ordered"))
    const started = await bin(p.root, ["start", "--json", "--session", "ses_worker", "ordered"], { CLEO_HOOK_PROVIDER: "claude-code" })
    expect(started.code).toBe(0)
    const body = one(started.stdout)
    expect(body).toMatchObject({ ok: true, slug: "ordered", harness: "claude" })
    const bad = await bin(p.root, ["status", "--json", "-bad"])
    expect(bad.code).toBe(1)
    expect(one(bad.stdout)).toMatchObject({ ok: false, code: "E_STATUS" })
    // T289: start's value flags are not status flags; each is a bad slug, never the legacy live-goal answer.
    for (const args of [["status", "--json", "--session"], ["status", "--json", "--session", "ordered"], ["status", "--json", "--actor=x"], ["status", "--json", "ordered", "--session", "x"], ["status", "ordered", "--json", "--actor=x"], ["status", "--json", "ordered", "extra"]]) {
      const flagged = await bin(p.root, args)
      expect(flagged.code).toBe(1)
      expect(one(flagged.stdout)).toMatchObject({ ok: false, code: "E_STATUS" })
    }
    const store = new Store(p.root)
    const run = store.readRun("ordered")!
    expect(store.writeRun({ ...run, status: "complete" }).written).toBe(true)
    const finished = one((await bin(p.root, ["status", "ordered", "--json"])).stdout)
    expect(finished).toMatchObject({ schema: "open-goal.status/v1", state: "finished", status: "complete", runId: body.runId, holds: [] })
    store.archive("ordered")
    expect(one((await bin(p.root, ["status", "--json", "ordered"])).stdout)).toEqual(finished)
  }, 30000)

  test("E_INTERNAL: a goal-store config that cannot be resolved still answers one JSON line", async () => {
    const p = project("cfg", GOAL("cfg"))
    mkdirSync(join(p.root, ".cleo"), { recursive: true })
    writeFileSync(join(p.root, ".cleo", "goal-store.json"), "{ not json")
    for (const args of [["start", "cfg", "--session", "ses_worker", "--json"], ["status", "--json", "cfg"]]) {
      const out = await bin(p.root, args, { CLEO_HOOK_PROVIDER: "claude-code" })
      expect(out.code).toBe(1)
      expect(one(out.stdout)).toMatchObject({ ok: false, code: "E_INTERNAL", reason: expect.stringContaining("goal-store.json") })
    }
    // T289: the live-goal status answers its own one-line error shape too.
    const live = await bin(p.root, ["status", "--json"])
    expect(live.code).toBe(1)
    expect(one(live.stdout)).toEqual({ schemaVersion: 1, error: expect.stringContaining("goal-store.json") })
  }, 30000)

  test("T289: a working directory removed before invocation answers one JSON line (E_WORKSPACE for start and status <slug>)", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ocg-gone-"))
    dirs.push(parent)
    const gone = async (args: string[]) => {
      const dir = join(parent, `cwd-${Math.random().toString(36).slice(2)}`)
      mkdirSync(dir)
      // the shell enters the directory, removes it, then becomes node there
      const proc = Bun.spawn(["sh", "-c", 'cd "$0" && rmdir "$0" && exec node "$@"', dir, DIST, ...args], { cwd: parent, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      return { stdout, code: Number(code) }
    }
    for (const args of [["start", "gone", "--session", "ses_worker", "--json"], ["status", "--json", "gone"]]) {
      const out = await gone(args)
      expect(out.code).toBe(1)
      expect(one(out.stdout)).toMatchObject({ ok: false, code: "E_WORKSPACE", reason: expect.stringContaining("working directory") })
    }
    const live = await gone(["status", "--json"])
    expect(live.code).toBe(1)
    expect(one(live.stdout)).toEqual({ schemaVersion: 1, error: expect.stringContaining("working directory") })
  }, 30000)

  test("E_INTERRUPTED: SIGINT during a slow rehearsal answers one JSON line and starts nothing", async () => {
    const p = project("slow", GOAL("slow", 'check: {kind: command, run: "sleep 6"}'))
    const proc = Bun.spawn(["node", DIST, "start", "slow", "--session", "ses_worker", "--json"], { cwd: p.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), CLEO_HOOK_PROVIDER: "claude-code" } })
    const ledger = join(p.root, ".opencode", "goals", "slow", "ledger.jsonl")
    // the triage line is journaled just before the rehearsal starts
    for (let i = 0; i < 100 && !(existsSync(ledger) && readFileSync(ledger, "utf8").includes("kickoff-triage")); i++) await Bun.sleep(50)
    await Bun.sleep(300)
    proc.kill("SIGINT")
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    expect(code).not.toBe(0)
    expect(one(stdout)).toMatchObject({ ok: false, code: "E_INTERRUPTED" })
    expect(existsSync(p.runFile)).toBe(false)
  }, 30000)

  test("T289: SIGTERM during the rehearsal ends the rehearsal command before the bin exits; nothing is written after the answer", async () => {
    const p = project("late", GOAL("late", 'check: {kind: command, run: "sleep 2; echo late > marker.txt"}'))
    const proc = Bun.spawn(["node", DIST, "start", "late", "--session", "ses_worker", "--json"], { cwd: p.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...(process.env as Record<string, string>), CLEO_HOOK_PROVIDER: "claude-code" } })
    const ledger = join(p.root, ".opencode", "goals", "late", "ledger.jsonl")
    for (let i = 0; i < 100 && !(existsSync(ledger) && readFileSync(ledger, "utf8").includes("kickoff-triage")); i++) await Bun.sleep(50)
    await Bun.sleep(300)
    proc.kill("SIGTERM") // the bin's pid only, not its group: the rehearsal shell is not signalled by this
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    expect(code).not.toBe(0)
    expect(one(stdout)).toMatchObject({ ok: false, code: "E_INTERRUPTED" })
    await Bun.sleep(3000) // past when the rehearsal would have written its marker
    expect(existsSync(join(p.root, "marker.txt"))).toBe(false)
    expect(existsSync(p.runFile)).toBe(false)
  }, 30000)

  test("status: a corrupt run.json is E_STATE_CORRUPT, an unreadable ledger is E_INTERNAL, each exit 1", async () => {
    const p = project("broken", GOAL("broken"))
    expect((await bin(p.root, ["start", "broken", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })).code).toBe(0)
    const ledger = join(p.root, ".opencode", "goals", "broken", "ledger.jsonl")
    rmSync(ledger)
    mkdirSync(ledger) // reading it fails with EISDIR: an I/O failure, not a bad slug
    const io = await bin(p.root, ["status", "--json", "broken"])
    expect(io.code).toBe(1)
    expect(one(io.stdout)).toMatchObject({ ok: false, code: "E_INTERNAL" })
    writeFileSync(p.runFile, "{ torn")
    const corrupt = await bin(p.root, ["status", "--json", "broken"])
    expect(corrupt.code).toBe(1)
    expect(one(corrupt.stdout)).toMatchObject({ ok: false, code: "E_STATE_CORRUPT", reason: expect.stringContaining("run.json") })
  }, 30000)

  test("T275: start over a corrupt run.json refuses with E_STATE_CORRUPT and leaves its bytes as they were", async () => {
    const p = project("rotten", GOAL("rotten"))
    for (const bytes of ["{ torn", '{"version":1}']) {
      writeFileSync(p.runFile, bytes)
      const r = await bin(p.root, ["start", "rotten", "--session", "ses_worker", "--json"], { CLEO_HOOK_PROVIDER: "claude-code" })
      expect(r.code).toBe(1)
      expect(one(r.stdout)).toMatchObject({ ok: false, code: "E_STATE_CORRUPT", reason: expect.stringContaining("nothing was started") })
      expect(one(r.stdout).reason).toContain("The engine may repair run.json on its next load; moving the file aside prevents that.")
      expect(readFileSync(p.runFile, "utf8")).toBe(bytes)
    }
  }, 30000)
})
