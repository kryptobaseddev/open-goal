// T460: how a command ends. process.exit() joins Node's worker threads while the main thread no longer serves them; when one of them
// just waits for a garbage collection, neither side goes on and the process hangs for ever, its answer already written
// (nodejs/node#64274). From Node 24 on a process that runs out of work waits for no such thread before its exit, so a command sets its
// exit code and unwinds. Node 22 waits for all of them there too (NodePlatform::DrainTasks, read from a stack): less often, but it can hang.

class Ended extends Error {}
let ended: Ended | undefined

/** What still holds the process open this long after its command ended holds it for nothing. The process.exit() then can still hang, as above, when a thread waits just then. */
const LINGER_MS = 2_000

/** End the command with this exit code; the first one stands. Nothing after it runs: it throws, and every `catch` around it calls {@link passEnd} first. */
export function end(code: number): never {
  if (!ended) {
    ended = new Ended("the command has ended")
    process.exitCode = code
    setTimeout(() => process.exit(), LINGER_MS).unref()
  }
  throw ended
}

/** Let the end of the command through a `catch` that is for errors. */
export function passEnd(error: unknown): void {
  if (error instanceof Ended) throw error
}

export const hasEnded = (): boolean => ended !== undefined

/** Run a command to its {@link end}; an error goes on as before. */
export const run = (command: () => Promise<void>): Promise<void> => command().catch((error: unknown) => {
  if (!(error instanceof Ended)) throw error
})
