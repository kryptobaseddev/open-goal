import { pbkdf2, pbkdf2Sync } from "node:crypto"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
const keep = []
for (let i = 0; i < 1e5; i++) keep.push({ i })
const start = performance.now()
pbkdf2Sync("p", "s", 1e5, 64, "sha512")
const rounds = Math.ceil((500 / (performance.now() - start)) * 1e5)
const real = fs.writeSync
fs.writeSync = (fd, ...rest) => {
  const wrote = real(fd, ...rest)
  if (fd === 1) {
    pbkdf2("p", "s", rounds, 64, "sha512", () => {})
    for (let i = 0; i < 200; i++) new Array(1e5).fill(i)
    globalThis.keep = keep
  }
  return wrote
}
syncBuiltinESMExports()
await new Promise((resolve) => setTimeout(resolve, 300))
