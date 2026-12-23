// Every PR a release's CHANGELOG section cites must be in the release. A section
// can cite a PR whose merge commit is not an ancestor of the tag (a fix written up
// before it merged, or merged after the tag was cut), and the published package
// then claims a change it does not carry. Nothing else in the release pipeline
// compares the two.
//
// Used by .github/workflows/release.yml before npm publish:
//   bun scripts/check-changelog-ancestry.ts <version> [--ref <ref>] [--changelog <path>]
// The PR to merge-commit resolver (gh) and git are injectable so tests never
// call the network.
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

export type Run = (args: string[]) => { status: number | null; stdout: string; stderr: string }

const spawn =
  (cmd: string, cwd?: string): Run =>
  (args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", cwd })
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
  }

/** The body of the "## <version>" section (a leading "v" is ignored), or undefined. */
export function changelogSection(changelog: string, version: string): string | undefined {
  const v = version.replace(/^v/, "")
  const lines = changelog.split("\n")
  const start = lines.findIndex((l) => /^## /.test(l) && l.slice(3).replace(/^v/, "").split(/\s/)[0] === v)
  if (start < 0) return undefined
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l))
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n")
}

/** Every PR number the section cites as #NNN, in order, once: in parentheses such as (#112) or
 *  (T284, #104; T286, #110), nested ones, and bare ones. A # inside a word (x#3) or an HTML entity is not. */
export function citedPRs(section: string): number[] {
  const prs = new Set<number>()
  for (const m of section.matchAll(/(?<![\w&#])#(\d+)\b/g)) prs.add(Number(m[1]))
  return [...prs]
}

/** The merge commit of a PR through gh (GH_REPO or the checkout's remote names the repository), or undefined when it has none. */
export const ghMergeCommit = (run: Run = spawn("gh")) => (pr: number): string | undefined => {
  const r = run(["pr", "view", String(pr), "--json", "mergeCommit", "--jq", ".mergeCommit.oid // empty"])
  if (r.status !== 0) throw new Error(`gh pr view ${pr} failed: ${(r.stderr || r.stdout).trim()}`)
  return r.stdout.trim() || undefined
}

export type ChangelogAncestry = { version: string; ref: string; refCommit: string; prs: number[]; errors: string[] }

export function checkChangelogAncestry(options: {
  version: string
  changelog: string
  ref?: string
  mergeCommitOf?: (pr: number) => string | undefined
  git?: Run
}): ChangelogAncestry {
  const { version, changelog } = options
  const ref = options.ref ?? "HEAD"
  const git = options.git ?? spawn("git")
  const mergeCommitOf = options.mergeCommitOf ?? ghMergeCommit()
  const refCommit = git(["rev-parse", "--verify", `${ref}^{commit}`]).stdout.trim()
  const section = changelogSection(changelog, version)
  if (section === undefined) return { version, ref, refCommit, prs: [], errors: [`CHANGELOG has no "## ${version}" section`] }
  const prs = citedPRs(section)
  // A section that cites nothing would pass vacuously.
  if (prs.length === 0)
    return { version, ref, refCommit, prs, errors: ["section cites no PRs; cite each change's PR as (T###, #NNN)"] }
  if (!/^[a-f0-9]{40}$/.test(refCommit)) return { version, ref, refCommit, prs, errors: [`${ref} does not resolve to a commit`] }
  const errors: string[] = []
  for (const pr of prs) {
    const commit = mergeCommitOf(pr)
    if (!commit) errors.push(`#${pr} has no merge commit (not merged)`)
    else if (git(["merge-base", "--is-ancestor", commit, refCommit]).status !== 0)
      errors.push(`#${pr} merge commit ${commit} is not an ancestor of ${ref} (${refCommit.slice(0, 7)})`)
  }
  return { version, ref, refCommit, prs, errors }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const option = (name: string) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  const version = args[0] && !args[0].startsWith("--") ? args[0] : undefined
  if (!version) {
    console.error("usage: bun scripts/check-changelog-ancestry.ts <version> [--ref <ref>] [--changelog <path>]")
    process.exit(1)
  }
  let result: ChangelogAncestry
  try {
    result = checkChangelogAncestry({ version, ref: option("--ref"), changelog: readFileSync(option("--changelog") ?? "CHANGELOG.md", "utf8") })
  } catch (error) {
    console.error(`RELEASE REFUSED: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  if (result.errors.length) {
    for (const e of result.errors) console.error(`RELEASE REFUSED: ${e}`)
    process.exit(1)
  }
  console.log(JSON.stringify({ ok: true, version, ref: result.ref, refCommit: result.refCommit, prs: result.prs }))
}
