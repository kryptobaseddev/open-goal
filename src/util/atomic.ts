import { randomUUID } from "node:crypto"
import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs"

/** Write `text` over `path` atomically: a new temporary file beside it, fsynced, then renamed over it. Plain node:fs, so the CLI bundle can use it. */
export function writeAtomic(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(tmp, "wx", mode)
  try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
}
