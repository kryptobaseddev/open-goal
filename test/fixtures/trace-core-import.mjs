// T272: a Node --import preload that says on stderr each time @cleocode/core is resolved.
import { register } from "node:module"

const hook = `import { writeSync } from "node:fs"
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@cleocode/core")) writeSync(2, "[trace] resolve " + specifier + "\\n")
  return next(specifier, context)
}`
register(`data:text/javascript,${encodeURIComponent(hook)}`)
