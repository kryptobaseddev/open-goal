// T212: a parent that runs one check command and waits for it, as a tick or the
// server does. The test spawns it detached, so it leads its own process group,
// and kills that group the way the dispatcher kills a tick's.
import { runShell } from "../../src/util/shell"

const result = await runShell(process.argv.slice(2).join(" "), process.cwd(), 300)
process.stdout.write(JSON.stringify(result))
