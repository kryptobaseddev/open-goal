// T429: after a goal changed, tell CLEO to store its copy (`cleo goal store`). Only a hint: CLEO reads the state itself through
// `cleo-goal export`, so a lost or doubled call does no harm, and nothing here may delay or fail the command that wrote.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { spawnOcg } from "../engine/drive"
import { processAlive } from "../engine/owner-reviews"
import type { Store } from "../engine/store"
import { cleoRunner } from "./cleo-runner"

type Env = Record<string, string | undefined>

/** The bin's subcommand that makes the calls for one goal, one after the other. */
export const STORE_HINT_COMMAND = "store-hint"
/** A long-lived process collects its changes this long; a short one hints when it exits. */
const COLLECT_MS = 1_000
const CALL_TIMEOUT_MS = 120_000

const cleoBin = (env: Env) => env.OCGOAL_CLEO_BIN?.trim() || "cleo"
const isCleoProject = (root: string) => ["project-id", "project-info.json"].some((name) => existsSync(join(root, ".cleo", name)))

function stateDir(): string {
  const dir = join(tmpdir(), `cleo-goal-hints-${userInfo().uid}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** The installed cleo, as something that changes when another version is installed. */
function cleoVersionKey(env: Env): string | undefined {
  const bin = cleoBin(env)
  const candidates = isAbsolute(bin) || bin.includes("/") ? [resolve(bin)] : (env.PATH ?? "").split(delimiter).map((dir) => join(dir, bin))
  const found = candidates.find((path) => existsSync(path))
  if (!found) return undefined
  const real = realpathSync(found)
  return `${real} ${statSync(real).mtimeMs}`
}

const refusedPath = () => join(stateDir(), "no-verb")
/** True when there is no cleo here, or this version already said that it has no `goal store`. */
function cannotStore(env: Env): boolean {
  const key = cleoVersionKey(env)
  if (!key) return true
  try {
    return readFileSync(refusedPath(), "utf8") === key
  } catch {
    return false
  }
}

const changed = new Map<string, { root: string; slug: string; env: Env }>()
let timer: ReturnType<typeof setTimeout> | undefined
let atExit = false

function flush(): void {
  clearTimeout(timer)
  timer = undefined
  const goals = [...changed.values()]
  changed.clear()
  for (const { root, slug, env } of goals)
    try {
      if (cannotStore(env)) continue
      // A call that runs now makes one more when it is done, so no process is needed for this change.
      if (runningHint(root, slug)) writeFileSync(paths(root, slug).again, "")
      // It may have ended in between without seeing the note.
      if (!runningHint(root, slug)) spawnOcg([STORE_HINT_COMMAND, slug], root, env)
    } catch {
      // a hint that cannot be given is no error
    }
}

/** Hint after every change `store` writes, in a project CLEO knows. */
export function hintOnChange(store: Store, env: Env): void {
  const root = store.root
  if (!isCleoProject(root)) return
  store.onChange = (slug) => {
    changed.set(`${root}\0${slug}`, { root, slug, env })
    if (!atExit) {
      atExit = true
      process.on("exit", flush)
    }
    if (timer) return
    timer = setTimeout(flush, COLLECT_MS)
    timer.unref?.()
  }
}

function paths(root: string, slug: string) {
  const base = join(stateDir(), createHash("sha256").update(`${resolve(root)}\0${slug}`).digest("hex").slice(0, 32))
  return { lock: `${base}.lock`, again: `${base}.again` }
}

function runningHint(root: string, slug: string): boolean {
  try {
    return processAlive(Number(readFileSync(paths(root, slug).lock, "utf8")) || -1)
  } catch {
    return false
  }
}

/** Take the goal's one place, also from a process that died in it. */
function acquire(lock: string, root: string, slug: string): boolean {
  for (let i = 0; i < 2; i++)
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 })
      return true
    } catch {
      if (runningHint(root, slug)) return false
      rmSync(lock, { force: true })
    }
  return false
}

/** The background command: call CLEO for the goal's newest state, and once more when it changed meanwhile. */
export async function runStoreHint(store: Store, slug: string, env: Env): Promise<void> {
  const { lock, again } = paths(store.root, slug)
  const run = cleoRunner(cleoBin(env), CALL_TIMEOUT_MS, store.root)
  do {
    if (!acquire(lock, store.root, slug)) return writeFileSync(again, "")
    try {
      do {
        rmSync(again, { force: true })
        const state = store.readRun(slug) ?? store.readRun(slug, { archived: true })
        if (!state || cannotStore(env)) return
        const answer = await run(["goal", "store", slug, "--run", state.runId, "--revision", String(state.revision ?? 0), "--quiet"])
        if (answer.stdout.includes("E_UNKNOWN_COMMAND")) return writeFileSync(refusedPath(), cleoVersionKey(env) ?? "")
      } while (existsSync(again))
    } finally {
      rmSync(lock, { force: true })
    }
    // A change noted between the last look and the release still counts.
  } while (existsSync(again))
}
