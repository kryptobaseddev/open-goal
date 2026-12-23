// T307: runs @cleocode/goal/tick (dist/tick.js) in-process on plain Node, as
// CLEO's dispatcher does, with every process-wide effect stubbed and recorded.
// argv[2]: a JSON file {stdin, projectRoot, env}. Prints one JSON line:
// {stdout, log, calls, cwd, env} where calls lists every exit, stream write,
// warning, console call, chdir and stdin read the export made.
import { readFileSync, writeSync } from "node:fs"
import { join } from "node:path"

const { stdin, projectRoot, env } = JSON.parse(readFileSync(process.argv[2], "utf8"))
const { tick } = await import(join(import.meta.dirname, "..", "..", "dist", "tick.js"))
// Node builds the ESM facade of node:process once per process, the first time any
// module imports it, by reading every property of process, stdin's getter
// included (no byte is read). A host like CLEO has done that long before a tick;
// do it here before the stubs, so the getter stub below sees only the export's
// own reads (@cleocode/core, which a lock re-check imports, imports node:process).
await import("node:process")
const cwd = process.cwd()
const before = JSON.stringify(process.env)
const calls = []
const saved = { exit: process.exit, out: process.stdout.write, err: process.stderr.write, warn: process.emitWarning, chdir: process.chdir, console: { ...console } }
const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin")
process.exit = (code) => {
  calls.push(`exit ${code}`)
  throw new Error("process.exit called")
}
process.stdout.write = (chunk) => calls.push(`stdout ${String(chunk)}`) > 0
process.stderr.write = (chunk) => calls.push(`stderr ${String(chunk)}`) > 0
process.emitWarning = (warning) => void calls.push(`emitWarning ${String(warning)}`)
process.chdir = (dir) => void calls.push(`chdir ${dir}`)
for (const level of ["log", "info", "warn", "error", "debug", "dir", "trace"]) console[level] = (...args) => void calls.push(`console.${level} ${args.map(String).join(" ")}`)
Object.defineProperty(process, "stdin", { configurable: true, get: () => (calls.push("stdin"), stdinDescriptor.get ? stdinDescriptor.get.call(process) : stdinDescriptor.value) })
const log = []
let stdout
try {
  stdout = await tick(stdin, { projectRoot, env, log: (line) => log.push(line) })
} finally {
  Object.defineProperty(process, "stdin", stdinDescriptor)
  Object.assign(console, saved.console)
  Object.assign(process, { exit: saved.exit, emitWarning: saved.warn, chdir: saved.chdir })
  process.stdout.write = saved.out
  process.stderr.write = saved.err
}
// A warning emitted through the event loop would print after this; give it the chance.
await new Promise((resolve) => setTimeout(resolve, 20))
writeSync(1, `${JSON.stringify({ stdout, log, calls, cwd: process.cwd() === cwd, env: JSON.stringify(process.env) === before })}\n`)
