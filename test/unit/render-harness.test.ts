import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseContract } from "../../src/contract/parse"
import { renderSystemBlock, renderTailNote, type TailKind } from "../../src/contract/render"
import { renderSystemBlock as providerRenderSystemBlock } from "../../src/contract/provider"
import { adapterFor } from "../../src/engine/harness"
import { initialRun } from "../../src/engine/state"
import { Store } from "../../src/engine/store"

// T356: every prompt/continuation a Stop-tick harness receives names only actions that harness can take
// (`ocg status --json --summary`, `ocg claim ...`, or what the tick counts as progress), never OpenCode's goal_* tools;
// OpenCode text stays byte-identical. Every command the tick-harness render names is executed against the built bin.

const valid = readFileSync(join(import.meta.dir, "..", "fixtures", "valid.goal.yaml"), "utf8")
const text = `${valid}\nautonomy: {delegate: [bless], decide: [flag], questions: defer}\n`
const parsed = parseContract(text)
const contract = parsed.contract!
const lock = parsed.lock
const state = { ...initialRun(contract, { sessionID: "ses_x", runId: "run_1", lock, now: 1_000 }), turn: 3 }
// A near-budget state so the rendered budget warning (and the command it names) is part of what gets checked.
const near = { ...state, turn: 34, activeSince: null, activeMs: 0 }
const KINDS: TailKind[] = ["kickoff", "continue", "verdict", "recovery", "wrapup", "resume", "unblock"]
// `<goal_status>` is the tail note's XML tag, not a tool instruction; the OpenCode worker tool names are forbidden.
const FORBIDDEN = /\bgoal_(?:progress|claim|block|unblock|flag|wait|manage|validate|verdict)\b/
const OGC_STATUS_COMMAND = "ocg status --json --summary"
const OGC_PROGRESS_COMMAND = 'ocg progress --summary "<changes>" --next "<step>"'
const OGC_CLAIM_COMMAND = 'ocg claim --summary "<what changed>" --evidence C1="<note>"'

const capsOf = (harness: string) => adapterFor(harness as Parameters<typeof adapterFor>[0]).capabilities

describe("rendered prompts are harness-aware (T356)", () => {
  test("OpenCode output is byte-identical to the unqualified rendering and still names the goal_* tools", () => {
    const opencode = capsOf("opencode")
    expect(renderSystemBlock(contract, lock, ".opencode/goals", opencode)).toBe(renderSystemBlock(contract, lock, ".opencode/goals"))
    expect(providerRenderSystemBlock(contract, lock, ".opencode/goals", opencode)).toBe(renderSystemBlock(contract, lock, ".opencode/goals"))
    const system = renderSystemBlock(contract, lock, ".opencode/goals", opencode)
    for (const tool of ["goal_progress", "goal_claim", "goal_flag", "goal_block", "goal_wait", "goal_manage"]) expect(system).toContain(tool)
    for (const kind of KINDS) {
      expect(renderTailNote(state, contract, kind, 2_000, ".opencode/goals", opencode)).toBe(renderTailNote(state, contract, kind, 2_000, ".opencode/goals"))
    }
    expect(renderTailNote(state, contract, "wrapup", 2_000, ".opencode/goals", opencode)).toContain("goal_progress")
    expect(renderTailNote(state, contract, "recovery", 2_000, ".opencode/goals", opencode)).toContain("goal_block")
  })

  test("claude, codex and kimi receive only actions they can take; none of the goal_* tool names appear in any message", () => {
    const tickTexts = ["claude", "codex", "kimi"].map((name) => {
      const caps = capsOf(name)
      expect(caps.tools).toBe(false)
      const system = renderSystemBlock(contract, lock, ".opencode/goals", caps)
      expect(system).not.toMatch(FORBIDDEN)
      expect(system).toContain(OGC_STATUS_COMMAND)
      expect(system).toContain(OGC_PROGRESS_COMMAND)
      expect(system).toContain(OGC_CLAIM_COMMAND)
      expect(system).toContain("tick counts commits and file edits as progress")
      expect(providerRenderSystemBlock(contract, lock, ".opencode/goals", caps)).not.toMatch(FORBIDDEN)
      const notes = Object.fromEntries(KINDS.map((kind) => [kind, renderTailNote(state, contract, kind, 2_000, ".opencode/goals", caps)]))
      for (const kind of KINDS) expect(notes[kind], `${name} ${kind}`).not.toMatch(FORBIDDEN)
      // T442: whoever reads only this message knows the goal, what is open and how to read the rest
      for (const kind of KINDS) {
        expect(notes[kind], `${name} ${kind}`).toContain(`Goal "${contract.title}" (${contract.id}), done when: `)
        expect(notes[kind], `${name} ${kind}`).toContain(`first open criterion C1: ${contract.criteria[0]!.statement.slice(0, 40)}`)
        expect(notes[kind], `${name} ${kind}`).toContain(`\`ocg status --json --full ${contract.id}\``)
      }
      expect(notes.verdict).toContain(OGC_CLAIM_COMMAND)
      expect(notes.continue).toContain(OGC_PROGRESS_COMMAND)
      expect(notes.wrapup).toContain(OGC_PROGRESS_COMMAND)
      expect(notes.recovery).toContain("ocg block")
      expect(notes.recovery).toContain("the goal stays live")
      expect(notes.unblock).toContain("The goal is NOT stopped")
      expect(notes.unblock).toContain("ocg unblock")
      expect(notes.wrapup).toContain("automatically saves a checkpoint")
      expect(notes.wrapup).toContain("No commit or file edit is required")
      expect(notes.wrapup).toContain("the tick counts commits and edits as progress")
      // the budget warning also names a command that runs, not a bare subcommand that prints usage
      const warning = renderTailNote(near, contract, "continue", 2_000, ".opencode/goals", caps)
      expect(warning).toContain("Budget warning:")
      expect(warning).toContain(OGC_CLAIM_COMMAND)
      return { system, notes, warning }
    })
    // all tick harnesses get the same text (they share the same capabilities)
    expect(tickTexts[1]).toEqual(tickTexts[0])
    expect(tickTexts[2]).toEqual(tickTexts[0])
    // a tick harness's system block is not OpenCode's
    expect(tickTexts[0]!.system).not.toBe(renderSystemBlock(contract, lock, ".opencode/goals"))
  })

  test("the Kimi prompt's commands run under CLEO_HOOK_PROVIDER=kimi with KIMI_CODE_SESSION_ID; without it the progress command refuses naming --session (T372 AC2)", () => {
    const caps = capsOf("kimi")
    const rendered = [renderSystemBlock(contract, lock, ".opencode/goals", caps), renderTailNote(state, contract, "continue", 2_000, ".opencode/goals", caps)].join("\n")
    const commands = [...new Set([...rendered.matchAll(/`(ocg [^`]+)`/g)].map((m) => m[1]!))]
    expect(commands).toContain(OGC_PROGRESS_COMMAND)
    expect(commands).toContain(OGC_CLAIM_COMMAND)

    const root = mkdtempSync(join(tmpdir(), "ocg-t372-kimi-"))
    try {
      const store = new Store(root)
      mkdirSync(store.dir(contract.id), { recursive: true })
      writeFileSync(store.contractPath(contract.id), text)
      const live = initialRun(contract, { sessionID: "ses_kimi", runId: "run_1", lock, now: 1_000, harness: { name: "kimi", version: null, capabilities: ["transcript"] } })
      live.turn = 1
      expect(store.writeRun(live).written).toBe(true)
      store.ledger(contract.id, { type: "start", runId: "run_1", sessionID: "ses_kimi", lock })
      const bin = join(import.meta.dir, "..", "..", "dist", "cli.js")
      const node = Bun.which("node") ?? process.execPath
      const env = { ...process.env, CLEO_HOOK_PROVIDER: "kimi", KIMI_CODE_SESSION_ID: "ses_kimi" } as Record<string, string>
      delete env.CLAUDE_CODE_SESSION_ID
      delete env.CLAUDE_SESSION_ID
      delete env.CODEX_THREAD_ID
      for (const command of commands) {
        expect(command.startsWith("ocg "), command).toBe(true)
        const run = spawnSync("/bin/sh", ["-c", `"${node}" "${bin}" ${command.slice(4)}`], { cwd: root, env, encoding: "utf8", timeout: 30_000 })
        expect(run.stderr, command).not.toContain("usage:")
        expect(run.status, `${command}\n${run.stderr}`).toBe(0)
      }
      expect(store.readRun(contract.id)?.progress).toMatchObject({ note: "<changes>", next: "<step>", turn: 1 })
      expect(store.readRun(contract.id)?.claim?.summary).toBe("<what changed>")
      // Without Kimi's session env the bare progress command refuses a bound run and names --session.
      const noEnv = { ...env } as Record<string, string>
      delete noEnv.KIMI_CODE_SESSION_ID
      const refused = spawnSync("/bin/sh", ["-c", `"${node}" "${bin}" ${OGC_PROGRESS_COMMAND.slice(4)}`], { cwd: root, env: noEnv, encoding: "utf8", timeout: 30_000 })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain("--session <harness session id>")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("every command the tick-harness render names runs against the built bin, not just a substring check (T356 round 2)", () => {
    const caps = capsOf("claude")
    const rendered = [
      renderSystemBlock(contract, lock, ".opencode/goals", caps),
      ...KINDS.map((kind) => renderTailNote(state, contract, kind, 2_000, ".opencode/goals", caps)),
      renderTailNote(near, contract, "continue", 2_000, ".opencode/goals", caps),
    ].join("\n")
    const commands = [...new Set([...rendered.matchAll(/`(ocg [^`]+)`/g)].map((m) => m[1]!))]
    expect(commands.length).toBeGreaterThanOrEqual(3)

    const root = mkdtempSync(join(tmpdir(), "ocg-t356-bin-"))
    try {
      const store = new Store(root)
      mkdirSync(store.dir(contract.id), { recursive: true })
      writeFileSync(store.contractPath(contract.id), text)
      const live = initialRun(contract, { sessionID: "ses_claude", runId: "run_1", lock, now: 1_000, harness: { name: "claude", version: null, capabilities: null } })
      live.turn = 1
      expect(store.writeRun(live).written).toBe(true)
      store.ledger(contract.id, { type: "start", runId: "run_1", sessionID: "ses_claude", lock })
      const bin = join(import.meta.dir, "..", "..", "dist", "cli.js")
      const node = Bun.which("node") ?? process.execPath
      const env = { ...process.env, CLEO_HOOK_PROVIDER: "claude-code", CLAUDE_CODE_SESSION_ID: "ses_claude" } as Record<string, string>
      delete env.CLAUDE_SESSION_ID
      delete env.CODEX_THREAD_ID
      for (const command of commands) {
        expect(command.startsWith("ocg "), command).toBe(true)
        const run = spawnSync("/bin/sh", ["-c", `"${node}" "${bin}" ${command.slice(4)}`], { cwd: root, env, encoding: "utf8", timeout: 30_000 })
        expect(run.stderr, command).not.toContain("usage:")
        expect(run.status, `${command}\n${run.stderr}`).toBe(0)
      }
      expect(commands).toContain(OGC_STATUS_COMMAND)
      expect(commands).toContain(OGC_PROGRESS_COMMAND)
      expect(store.readRun(contract.id)?.progress).toMatchObject({ note: "<changes>", next: "<step>", turn: 1 })
      expect(commands).toContain(OGC_CLAIM_COMMAND)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
