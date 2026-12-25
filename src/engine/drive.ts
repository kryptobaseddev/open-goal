// T401: the external continuation driver. A harness whose Stop hook cannot keep its agent working (Kimi re-triggers once,
// Antigravity's hook cannot speak a block) still runs a goal when its launcher declares a driver: the tick hands the next
// prompt to the driver and lets the harness's own Stop end. Orca queues the prompt into the worker's terminal and delivers
// it once the agent is idle, so the next turn starts exactly as an owner's message would.
import { spawn } from "node:child_process"
import type { ContinuationDriver } from "./harness"

/** What the tick hands a driver: the run, the turn and the continuation text the agent reads next. */
export type DriveRequest = { slug: string; runId: string; turn: number; tail: string; prompt: string }

/** Hand the prompt to the driver without waiting for it: the Stop dispatcher's deadline must not wait on delivery. */
export type Drive = (driver: ContinuationDriver, request: DriveRequest) => { command: string[] }

/** The orca CLI the session runs under (Orca exports ORCA_CLI_COMMAND in the sessions it starts), else `orca` on PATH. */
export const orcaCommand = (env: Record<string, string | undefined>): string => env.ORCA_CLI_COMMAND?.trim() || "orca"

/** The argv that queues `request` into the driver's terminal. */
export function orcaSendArgs(driver: ContinuationDriver, request: DriveRequest): string[] {
  return [
    "orchestration",
    "send",
    "--to",
    driver.terminal,
    "--subject",
    `goal ${request.slug} turn ${request.turn + 1}: ${request.tail}`,
    "--body",
    request.prompt,
    "--delivery",
    "queue",
    "--type",
    "status",
  ]
}

/** The real driver: a detached orca process the tick never waits on; its output goes nowhere. */
export function spawnDrive(env: Record<string, string | undefined>): Drive {
  return (driver, request) => {
    const command = [orcaCommand(env), ...orcaSendArgs(driver, request)]
    const child = spawn(command[0]!, command.slice(1), { detached: true, stdio: "ignore", env: { ...process.env, ...env } as NodeJS.ProcessEnv })
    child.on("error", () => {})
    child.unref()
    return { command }
  }
}
