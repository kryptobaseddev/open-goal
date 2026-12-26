import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { HOME_PLACEHOLDER, ORCA_PROFILE_PLACEHOLDER, TMPDIR_PLACEHOLDER, privacyLeaks, sanitizeText } from "../../scripts/proof-privacy"

const PROFILE_UUID = "11111111-2222-3333-4444-555555555555"

describe("T397 proof privacy (slash, dash-encoded, Orca profile and env key names)", () => {
  test("sanitizeText rewrites slash and dash-encoded home, temp and Orca claude-profile paths", () => {
    const home = "/Users/example"
    const realTmp = realpathSync(tmpdir())
    const rawTmp = tmpdir()
    const dashTmp = realTmp.replace(/[^A-Za-z0-9-]/g, "-")
    const cases: Array<[string, string]> = [
      [`${home}/Worktrees/repo`, "~/Worktrees/repo"],
      [`-Users-example-Worktrees-repo`, `${HOME_PLACEHOLDER}-Worktrees-repo`],
      [`${realTmp}/ocg-prove-claude-abc/project`, `${TMPDIR_PLACEHOLDER}/ocg-prove-claude-abc/project`],
      [`${rawTmp}/ocg-prove-claude-abc/project`, `${TMPDIR_PLACEHOLDER}/ocg-prove-claude-abc/project`],
      [`${dashTmp}-ocg-prove-claude-abc-project`, `${TMPDIR_PLACEHOLDER}-ocg-prove-claude-abc-project`],
      [`~/Library/Application Support/orca/claude-profiles/${PROFILE_UUID}/home/projects/x.jsonl`, `${ORCA_PROFILE_PLACEHOLDER}/home/projects/x.jsonl`],
      [`-Users-example-Library-Application-Support-orca-claude-profiles-${PROFILE_UUID}/home/projects/x`, `${HOME_PLACEHOLDER}${ORCA_PROFILE_PLACEHOLDER}/home/projects/x`],
    ]
    for (const [input, expected] of cases) expect(sanitizeText(input, home), input).toBe(expected)
    for (const [input] of cases) expect(privacyLeaks(sanitizeText(input, home), home), input).toEqual([])
  })

  test("privacyLeaks catches slash and dash-encoded paths, Orca profile UUIDs and general sensitive env names", () => {
    const leaks = [
      "/Users/example/work",
      "-Users-example-Worktrees-repo",
      "/private/var/folders/9f/abc/T/file",
      "/var/folders/9f/abc/T/file",
      "-private-var-folders-9f-abc-T-ocg-prove-claude-project",
      `~/Library/Application Support/orca/claude-profiles/${PROFILE_UUID}/home`,
      `-Users-example-Library-Application-Support-orca-claude-profiles-${PROFILE_UUID}/home`,
      "FOO_API_KEY",
      "BAR_TOKEN",
      "BAZ_SECRET",
      "QUX_MCP_KEY",
    ]
    for (const text of leaks) expect(privacyLeaks(text, "/Users/example").length, text).toBeGreaterThan(0)
  })

  test("placeholders and allow-listed marker env names are clean", () => {
    const clean = [
      "~/.config/git/config",
      `${TMPDIR_PLACEHOLDER}/ocg-prove-claude-abc/project`,
      `${ORCA_PROFILE_PLACEHOLDER}/home/projects/x.jsonl`,
      "ANTIGRAVITY_CONVERSATION_ID",
      "CLEO_HEAVY_COMMAND_HOOK",
      "CLAUDE_CODE_SESSION_ID",
    ]
    for (const text of clean) expect(privacyLeaks(text, "/Users/example"), text).toEqual([])
  })
})
