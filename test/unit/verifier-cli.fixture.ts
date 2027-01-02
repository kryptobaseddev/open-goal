// Stub harness CLIs for the verifier tests (T210). The runners (src/verify/runner.ts) spawn `claude` and `codex` by bare
// name, as the real tick does, so a test puts a stub of each in a temp directory that is the WHOLE of the PATH the stub is
// spawned with: nothing real is reachable from it. Two guards make that a fact rather than a habit, because a stub that was
// skipped would launch a real CLI with a prompt, and that spends the owner's model credits:
//   1. LOOKS_UP_ON_THE_CHILDS_PATH is measured when this module loads, with a decoy name that exists on no real PATH: it
//      proves that this runtime looks a bare command up on the PATH the child is given. When it is false, no stub named like
//      a real CLI is spawned at all: the tests that would skip, and one goes red to say why.
//   2. The stub scripts call their tools by absolute path, so a PATH holding only themselves is enough.
// A stub records its argv, its stdin, its pid, its watchdog's pid and the marker variable, then answers as the documentation
// says the real CLI does. No live round is ever part of a test: these speak each tool's documented stream shape.
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Measured once, before anything else here is used: does a bare command resolve on the PATH the child is given? */
export const LOOKS_UP_ON_THE_CHILDS_PATH: boolean = await new Promise<boolean>((resolve) => {
  const dir = mkdtempSync(join(tmpdir(), "ocgoal-path-probe-"))
  const decoy = "ocgoal-a-name-no-real-path-has"
  writeFileSync(join(dir, decoy), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  chmodSync(join(dir, decoy), 0o755)
  const child = spawn(decoy, [], { env: { PATH: dir }, stdio: "ignore" })
  child.once("error", () => {
    rmSync(dir, { recursive: true, force: true })
    resolve(false)
  })
  child.once("spawn", () =>
    child.once("close", () => {
      rmSync(dir, { recursive: true, force: true })
      resolve(true)
    }),
  )
})

/** One stub for both names: what it does depends on the STUB_ variables it is given. */
const STUB = `#!/bin/sh
# A stub of a harness CLI for open-goal's tests (T210): records what it was given, then answers as the documentation says the
# real one does. Its tools are absolute, because the PATH it is given holds only its own directory.
record="$STUB_RECORD_DIR"
# Codex is asked first which MCP servers it has configured. That call is not the round, so it is answered and not recorded:
# as STUB_MCP_LIST says, or it fails (STUB_MCP_LIST_MODE=fail), or it is slow to answer (slow).
case "$1 $2" in
  "mcp list")
    /usr/bin/printf '%s\\n' "$@" > "$record/list-argv"
    case "$STUB_MCP_LIST_MODE" in
      fail) exit 3 ;;
      slow) /bin/sleep 0.3 ;;
      plugin)
        # codex 0.179.0 lists plugin-bundled servers too unless apps and plugins are disabled in the listing call.
        case " $* " in
          *" --disable apps --disable plugins "*) /usr/bin/printf '%s\\n' "$STUB_MCP_LIST" ;;
          *) /usr/bin/printf '%s\\n' "\${STUB_MCP_LIST_WITH_PLUGIN:-$STUB_MCP_LIST}" ;;
        esac
        exit 0
        ;;
    esac
    /usr/bin/printf '%s\\n' "$STUB_MCP_LIST"
    exit 0
    ;;
esac
/bin/cat > "$record/stdin"
/usr/bin/printf '%s\\n' "$@" > "$record/argv"
/usr/bin/printf '%s\\n' "$$" > "$record/pid"
# The stub's parent is the watchdog the runner started it under.
/usr/bin/printf '%s\\n' "$PPID" > "$record/watchdog"
/usr/bin/printf '%s\\n' "$OCGOAL_VERIFIER_CHILD" > "$record/child-env"
# codex 0.179.0 rejects its config ("invalid transport") when a plugin-bundled server is disabled by name: the stub does the same.
case " $* " in
  *" mcp_servers.stub_plugin.enabled=false "*)
    echo "Error: invalid transport for MCP server stub_plugin" >&2
    exit 1
    ;;
esac
case "$STUB_MODE" in
  hang)
    trap '' TERM
    /bin/sleep 60 &
    /usr/bin/printf '%s\\n' "$!" > "$record/sleep-pid"
    wait
    ;;
  wait)
    while [ ! -e "$record/go" ]; do /bin/sleep 0.05; done
    /usr/bin/printf '%s\\n' "$STUB_STDOUT"
    ;;
  quiet-fail)
    /usr/bin/printf '%s\\n' "$STUB_STDOUT"
    exit 1
    ;;
  fail)
    echo "the stub refuses, as it was asked to" >&2
    exit 3
    ;;
  *)
    /usr/bin/printf '%s\\n' "$STUB_STDOUT"
    ;;
esac
`

/** How a stub answers: `answer` prints STUB_STDOUT, `fail` exits 3, `quiet-fail` prints STUB_STDOUT and exits 1, `hang` ignores TERM and waits on a child of its own, `wait` answers once a file `go` stands among its records. */
export type StubMode = "answer" | "fail" | "quiet-fail" | "hang" | "wait"

export type StubClis = {
  /** The directory holding `claude` and `codex`; the whole PATH a stub is spawned with. */
  dir: string
  /** What the last stub recorded: argv one per line, stdin whole, its pid, its watchdog's pid, the marker variable, and the argv of the last `codex mcp list` call. */
  recorded: () => { argv: string[]; stdin: string; pid: number; watchdog: number; childEnv: string; sleepPid?: number; listArgv: string[] }
}

/** A temp directory holding a stub `claude` and `codex`; `keep` is given it to remove when the test ends. */
export function stubClis(keep: (dir: string) => void): StubClis {
  const dir = mkdtempSync(join(tmpdir(), "ocgoal-stub-clis-"))
  keep(dir)
  mkdirSync(join(dir, "recorded"))
  for (const name of ["claude", "codex"]) {
    writeFileSync(join(dir, name), STUB, { mode: 0o755 })
    chmodSync(join(dir, name), 0o755)
  }
  const text = (file: string) => readFileSync(join(dir, "recorded", file), "utf8")
  return {
    dir,
    recorded: () => ({
      argv: text("argv").split("\n").slice(0, -1),
      stdin: text("stdin"),
      pid: Number(text("pid")),
      watchdog: Number(text("watchdog")),
      childEnv: text("child-env").trimEnd(),
      listArgv: existsSync(join(dir, "recorded", "list-argv")) ? text("list-argv").split("\n").slice(0, -1) : [],
      ...(existsSync(join(dir, "recorded", "sleep-pid")) ? { sleepPid: Number(text("sleep-pid")) } : {}),
    }),
  }
}

/**
 * The environment a stub is spawned with: its own directory is the whole PATH, and the STUB_ variables tell it how to
 * answer. Anything else in `answer` rides along as the tick's environment (CLEO_HOOK_PROVIDER, for one).
 */
export function stubEnv(dir: string, answer: { stdout?: string; mode?: StubMode } & Record<string, string> = {}): Record<string, string> {
  return {
    ...answer,
    PATH: dir,
    STUB_RECORD_DIR: join(dir, "recorded"),
    STUB_MODE: answer.mode ?? "answer",
    STUB_STDOUT: answer.stdout ?? "",
    STUB_MCP_LIST: answer.STUB_MCP_LIST ?? "[]",
    STUB_MCP_LIST_MODE: answer.STUB_MCP_LIST_MODE ?? "answer",
  }
}

/** The final assistant text a verifier gives on the Stop tick: there the fenced JSON block is the only answer shape. */
export function fencedVerdict(verdicts: unknown[]): string {
  return `\`\`\`json\n${JSON.stringify({ verdicts })}\n\`\`\`\n`
}

/** The one result object `claude -p --output-format json` prints (the documentation's shape). */
export function claudeJsonResult(result: string, error = false): string {
  return `${JSON.stringify({ type: "result", subtype: "success", is_error: error, result, session_id: "ses_stub", duration_ms: 12, usage: {} })}\n`
}

/** The JSONL events `codex exec --json` prints for one answer (the documentation's shapes): the answer is the last agent_message. */
export function codexJsonl(answer: string): string {
  return [
    JSON.stringify({ type: "thread.started", thread_id: "th_stub" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "looking" } }),
    JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Let me read the file." } }),
    JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: answer, phase: "final_answer" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
    "",
  ].join("\n")
}
