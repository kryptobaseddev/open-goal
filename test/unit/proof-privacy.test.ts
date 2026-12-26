import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { HOME_PLACEHOLDER, ORCA_PROFILE_PLACEHOLDER, TMPDIR_PLACEHOLDER, privacyLeaks, sanitizeText } from "../../scripts/proof-privacy"

const PROFILE_UUID = "11111111-2222-3333-4444-555555555555"

describe("T397 proof privacy (slash, dash-encoded, Linux home, Orca profile and env key names)", () => {
  test("sanitizeText rewrites slash and dash-encoded home, temp, Linux home and Orca claude-profile paths and bare profile UUIDs", () => {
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
      ["/home/alice/work", "~/work"],
      ["-home-alice-work", HOME_PLACEHOLDER],
      [`~/Library/Application Support/orca/claude-profiles/${PROFILE_UUID}/home/projects/x.jsonl`, `${ORCA_PROFILE_PLACEHOLDER}/x.jsonl`],
      [`-Users-example-Library-Application-Support-orca-claude-profiles-${PROFILE_UUID}/home/projects/x`, `${HOME_PLACEHOLDER}${ORCA_PROFILE_PLACEHOLDER}/x`],
      [`-Users-example-Library-Application-Support-orca-claude-profiles-${PROFILE_UUID}-home-projects-x`, `${HOME_PLACEHOLDER}${ORCA_PROFILE_PLACEHOLDER}-x`],
      [`bare ${PROFILE_UUID} value`, `bare ${ORCA_PROFILE_PLACEHOLDER} value`],
    ]
    for (const [input, expected] of cases) expect(sanitizeText(input, home, [PROFILE_UUID]), input).toBe(expected)
    for (const [input] of cases) expect(privacyLeaks(sanitizeText(input, home, [PROFILE_UUID]), home, [PROFILE_UUID]), input).toEqual([])
  })

  test("privacyLeaks catches slash and dash-encoded paths, Linux homes, Orca profile UUIDs (including bare) and general sensitive env names", () => {
    const leaks = [
      "/Users/example/work",
      "-Users-example-Worktrees-repo",
      "/private/var/folders/9f/abc/T/file",
      "/var/folders/9f/abc/T/file",
      "-private-var-folders-9f-abc-T-ocg-prove-claude-project",
      "/home/alice/work",
      "-home-alice-work",
      `~/Library/Application Support/orca/claude-profiles/${PROFILE_UUID}/home`,
      `-Users-example-Library-Application-Support-orca-claude-profiles-${PROFILE_UUID}/home`,
      PROFILE_UUID,
      "FOO_API_KEY",
      "BAR_TOKEN",
      "BAZ_SECRET",
      "QUX_MCP_KEY",
    ]
    for (const text of leaks) expect(privacyLeaks(text, "/Users/example", [PROFILE_UUID]).length, text).toBeGreaterThan(0)
  })

  test("placeholders and allow-listed marker env names are clean", () => {
    const clean = [
      "~/.config/git/config",
      `${TMPDIR_PLACEHOLDER}/ocg-prove-claude-abc/project`,
      `${ORCA_PROFILE_PLACEHOLDER}/home/projects/x.jsonl`,
      `${ORCA_PROFILE_PLACEHOLDER}/x.jsonl`,
      "ANTIGRAVITY_CONVERSATION_ID",
      "CLEO_HEAVY_COMMAND_HOOK",
      "CLAUDE_CODE_SESSION_ID",
    ]
    for (const text of clean) expect(privacyLeaks(text, "/Users/example", [PROFILE_UUID]), text).toEqual([])
  })
})
