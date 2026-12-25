#!/usr/bin/env node
// T385: the published bin (dist/cli.js). It enables the per-user V8 compile cache, then loads the CLI (cli/ocg.ts, bundled
// as dist/cli-main.js). The cache can only cover modules compiled after it is on, so the CLI is a second file, loaded here.
import { enableBinCompileCache } from "../src/cli/compile-cache"

enableBinCompileCache()
await import(new URL("./cli-main.js", import.meta.url).href)
