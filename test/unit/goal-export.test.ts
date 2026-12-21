import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { join } from "node:path"
import { assertOutsideStores, canonicalJson, ExportError, exportGoals, type NonRegularEntry, NonRegularEntryError, nonRegularKind, PRIMARY_FILES, verifyBundle } from "../../src/cli/export"

// T208: `ocg export --json` is the oracle CLEO's `cleo goal import` is checked
// against. The fixture corpus and this repo's own .opencode/goals-archive must
// re-export byte-identically, and --verify must catch any drift.

const REPO = join(import.meta.dir, "../..")
const FIXTURE = join(import.meta.dir, "../fixtures/goal-export")
const CORPUS = join(FIXTURE, "project")
const GOLDEN = readFileSync(join(FIXTURE, "bundle.golden.json"), "utf8")
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

const scratch = mkdtempSync(join(tmpdir(), "ocgoal-export-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const copyCorpus = (name: string) => {
  const dir = join(scratch, name)
  cpSync(CORPUS, dir, { recursive: true, verbatimSymlinks: true })
  return dir
}

/** Digest of every file under dir (path, size, mtime, bytes): proof of read-only. */
const snapshot = (dir: string): string => {
  const walk = (d: string, prefix: string): string[] =>
    readdirSync(d)
      .sort()
      .flatMap((name) => {
        const abs = join(d, name)
        const st = statSync(abs)
        return st.isDirectory() ? walk(abs, `${prefix}${name}/`) : [`${prefix}${name} ${st.size} ${st.mtimeMs} ${sha(readFileSync(abs))}`]
      })
  return sha(walk(dir, "").join("\n"))
}

describe("ocg export: the fixture corpus", () => {
  test("re-exports byte-identically to the committed golden, run after run", () => {
    expect(canonicalJson(exportGoals(CORPUS))).toBe(GOLDEN)
    expect(canonicalJson(exportGoals(CORPUS))).toBe(GOLDEN)
  })

  test("covers all four root kinds, absent primaries, nested files and store-level strays", () => {
    const bundle = exportGoals(CORPUS)
    expect(bundle.goals.map((g) => `${g.rootKind}/${g.slug}`)).toEqual(["canonical/alpha", "canonical-archive/beta", "legacy/alpha", "legacy/delta", "legacy-archive/gamma"])
    expect(bundle.roots.map((r) => [r.kind, r.dir, r.exists])).toEqual([
      ["canonical", ".cleo/goals", true],
      ["canonical-archive", ".cleo/goals-archive", true],
      ["legacy", ".opencode/goals", true],
      ["legacy-archive", ".opencode/goals-archive", true],
    ])
    expect(bundle.roots[0].strays?.map((f) => f.path)).toEqual([".owner-alpha.json", "not-a-goal/notes.txt"])
    const delta = bundle.goals.find((g) => g.slug === "delta")!
    expect(delta.primary["run.json"]).toBeNull()
    expect(delta.primary["goal.yaml"]).not.toBeNull()
    expect(bundle.goals[0].files.map((f) => f.path)).toEqual(["context.md", "evidence/r1/verify-turn-1.json"])
  })

  test("embedded bytes are the raw disk bytes: CRLF, no final newline, empty and non-UTF-8 files", () => {
    for (const goal of exportGoals(CORPUS).goals)
      for (const file of PRIMARY_FILES) {
        const raw = goal.primary[file]
        if (!raw) continue
        const disk = readFileSync(join(CORPUS, goal.dir, file))
        expect(Buffer.from(raw.base64, "base64").equals(disk)).toBe(true)
        expect(raw.sha256).toBe(sha(disk))
        expect(raw.bytes).toBe(disk.length)
      }
    const gamma = readFileSync(join(CORPUS, ".opencode/goals-archive/gamma/ledger.jsonl"))
    expect(gamma.includes(0xff)).toBe(true)
  })

  test("lossless: every other file and every store stray embeds its raw bytes; a symlink keeps its target", () => {
    const bundle = exportGoals(CORPUS)
    const embedded = [
      ...bundle.goals.flatMap((g) => g.files.map((f) => ({ abs: join(CORPUS, g.dir, f.path), f }))),
      ...bundle.roots.flatMap((r) => (r.strays ?? []).map((f) => ({ abs: join(CORPUS, r.dir, f.path), f }))),
    ]
    expect(embedded.map((e) => e.f.path)).toEqual(
      expect.arrayContaining(["context.md", "evidence/r1/verify-turn-1.json", ".owner-alpha.json", "not-a-goal/notes.txt", ".launch-approvals.json", "handoff.md", "latest-handoff"]),
    )
    for (const { abs, f } of embedded) {
      if ("symlink" in f) {
        expect(f).toEqual({ path: "latest-handoff", symlink: "handoff.md" })
        continue
      }
      const disk = readFileSync(abs)
      expect(Buffer.from(f.base64, "base64").equals(disk)).toBe(true)
      expect([f.sha256, f.bytes]).toEqual([sha(disk), disk.length])
    }
  })

  test("--slug keeps every root's copy of that slug and drops the strays", () => {
    const bundle = exportGoals(CORPUS, { slug: "alpha" })
    expect(bundle.scope).toEqual({ slug: "alpha" })
    expect(bundle.goals.map((g) => g.rootKind)).toEqual(["canonical", "legacy"])
    expect(bundle.roots.every((r) => r.strays === undefined)).toBe(true)
    expect(exportGoals(CORPUS, { slug: "nope" }).goals).toEqual([])
    expect(() => exportGoals(CORPUS, { slug: "../x" })).toThrow(ExportError)
  })

  test("an active store pinned to the legacy path is exported once, as legacy", () => {
    const root = copyCorpus("pinned")
    mkdirSync(join(root, ".cleo"), { recursive: true })
    writeFileSync(join(root, ".cleo/goal-store.json"), JSON.stringify({ goalsDir: ".opencode/goals", archiveDir: ".opencode/goals-archive" }))
    const bundle = exportGoals(root)
    expect(bundle.roots.map((r) => r.kind)).toEqual(["legacy", "legacy-archive"])
    expect(bundle.goals.map((g) => `${g.rootKind}/${g.slug}`)).toEqual(["legacy/alpha", "legacy/delta", "legacy-archive/gamma"])
  })

  test("exporting never writes into a goal store", () => {
    const before = snapshot(CORPUS)
    exportGoals(CORPUS)
    verifyBundle(CORPUS, GOLDEN)
    expect(snapshot(CORPUS)).toBe(before)
  })
})

describe("ocg export: this repo's .opencode/goals-archive (read-only)", () => {
  const archive = join(REPO, ".opencode/goals-archive")
  const pins = JSON.parse(readFileSync(join(FIXTURE, "repo-archive.sha256.json"), "utf8")) as Record<string, string>

  test("each pinned archived goal re-exports to the same bytes, and matches the disk", () => {
    const before = snapshot(archive)
    const goals = exportGoals(REPO).goals.filter((g) => g.rootKind === "legacy-archive")
    for (const [slug, digest] of Object.entries(pins)) {
      const goal = goals.find((g) => g.slug === slug)
      expect(goal).toBeDefined()
      expect(sha(canonicalJson(goal))).toBe(digest)
      for (const file of PRIMARY_FILES) {
        const raw = goal!.primary[file]
        if (raw) expect(Buffer.from(raw.base64, "base64").equals(readFileSync(join(archive, slug, file)))).toBe(true)
      }
    }
    const bundle = canonicalJson(exportGoals(REPO, { slug: "cleo-t001" }))
    expect(verifyBundle(REPO, bundle)).toMatchObject({ ok: true, mismatches: [] })
    expect(snapshot(archive)).toBe(before)
  })
})

describe("ocg export --verify", () => {
  test("the golden verifies against the corpus", () => {
    expect(verifyBundle(CORPUS, GOLDEN)).toEqual({ ok: true, goals: 5, mismatches: [] })
  })

  test("names every drift: changed bytes, new and missing files, missing and extra goals", () => {
    const root = copyCorpus("drift")
    writeFileSync(join(root, ".cleo/goals/alpha/ledger.jsonl"), "{}\n")
    writeFileSync(join(root, ".cleo/goals/alpha/extra.txt"), "x")
    rmSync(join(root, ".cleo/goals/alpha/context.md"))
    rmSync(join(root, ".opencode/goals/delta"), { recursive: true })
    mkdirSync(join(root, ".opencode/goals/epsilon"))
    writeFileSync(join(root, ".opencode/goals/epsilon/goal.yaml"), "id: epsilon\n")
    const result = verifyBundle(root, GOLDEN)
    expect(result.ok).toBe(false)
    expect(result.mismatches).toEqual(
      expect.arrayContaining([
        { where: "canonical/alpha/ledger.jsonl", reason: "bytes differ" },
        { where: "canonical/alpha/context.md", reason: "file is missing on disk" },
        { where: "canonical/alpha/extra.txt", reason: "file on disk is not in the bundle" },
        { where: "legacy/delta", reason: "goal folder is missing on disk" },
        { where: "legacy/epsilon", reason: "goal folder on disk is not in the bundle" },
      ]),
    )
  })

  test("compares bytes, not only digests: a same-size edit to evidence and a tampered files[] payload both fail", () => {
    const root = copyCorpus("evidence")
    writeFileSync(join(root, ".cleo/goals/alpha/evidence/r1/verify-turn-1.json"), '{"ok":nope}\n'.slice(0, 12))
    expect(verifyBundle(root, GOLDEN).mismatches).toContainEqual({ where: "canonical/alpha/evidence/r1/verify-turn-1.json", reason: "bytes differ" })
    const bundle = JSON.parse(GOLDEN)
    const file = bundle.goals[0].files[0]
    file.base64 = Buffer.from("X".repeat(file.bytes)).toString("base64")
    const tampered = verifyBundle(CORPUS, JSON.stringify(bundle))
    expect(tampered.mismatches).toContainEqual({ where: "canonical/alpha/context.md", reason: "embedded bytes do not match their sha256 or size" })
    expect(tampered.mismatches).toContainEqual({ where: "canonical/alpha/context.md", reason: "bytes differ" })
    const stray = JSON.parse(GOLDEN)
    delete stray.roots[0].strays[0].base64
    expect(verifyBundle(CORPUS, JSON.stringify(stray)).mismatches).toContainEqual({ where: "canonical:.owner-alpha.json", reason: "embedded bytes are missing" })
  })

  test("a stray store file added beside the goals is a mismatch", () => {
    const root = copyCorpus("stray")
    writeFileSync(join(root, ".cleo/goals/.launch-approvals.json"), "{}")
    expect(verifyBundle(root, GOLDEN).mismatches).toEqual([{ where: "roots", reason: "store roots or their non-goal entries differ" }])
  })

  test("a tampered embedded payload, an unknown format and bad JSON all fail", () => {
    const bundle = JSON.parse(GOLDEN)
    bundle.goals[0].primary["goal.yaml"].base64 = Buffer.from("tampered").toString("base64")
    const tampered = verifyBundle(CORPUS, JSON.stringify(bundle))
    expect(tampered.ok).toBe(false)
    expect(tampered.mismatches).toContainEqual({ where: "canonical/alpha/goal.yaml", reason: "embedded bytes do not match their sha256 or size" })
    expect(verifyBundle(CORPUS, JSON.stringify({ format: "other" })).ok).toBe(false)
    expect(verifyBundle(CORPUS, "{").mismatches).toEqual([{ where: "bundle", reason: "not valid JSON" }])
  })
})

describe("ocg export: a FIFO, socket or device fails closed (T227)", () => {
  // readFileSync on a FIFO with no writer blocks forever; the export must only
  // lstat it. The CLI run goes first, under a spawn timeout, so a regression
  // fails the test instead of hanging the in-process asserts after it.
  test.skipIf(process.platform === "win32")("names each FIFO, never opens it, exits 1, and --verify reports it", () => {
    const root = copyCorpus("fifo")
    const fifos = [".cleo/goals/alpha/evidence/pipe", ".cleo/goals/.stray-pipe", ".opencode/goals/delta/run.json"]
    for (const rel of fifos) expect(spawnSync("mkfifo", [join(root, rel)]).status).toBe(0)
    const expected: NonRegularEntry[] = [
      { path: ".cleo/goals/.stray-pipe", kind: "fifo" },
      { path: ".cleo/goals/alpha/evidence/pipe", kind: "fifo" },
      { path: ".opencode/goals/delta/run.json", kind: "fifo" },
    ]

    const cli = spawnSync(process.execPath, [join(REPO, "cli/ocg.ts"), "export", "--json"], { cwd: root, encoding: "utf8", timeout: 30_000 })
    expect(cli.signal).toBeNull()
    expect(cli.status).toBe(1)
    expect(cli.stdout).toBe("")
    for (const { path } of expected) expect(cli.stderr).toContain(`${path} (fifo)`)

    let error: unknown
    try {
      exportGoals(root)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(NonRegularEntryError)
    expect(error).toBeInstanceOf(ExportError)
    expect((error as NonRegularEntryError).entries).toEqual(expected)
    expect(() => exportGoals(root, { slug: "alpha" })).toThrow(NonRegularEntryError)
    // A --slug export never looks at another slug or at the strays.
    expect(exportGoals(root, { slug: "beta" }).goals.map((g) => g.slug)).toEqual(["beta"])

    const verified = verifyBundle(root, GOLDEN)
    expect(verified.ok).toBe(false)
    expect(verified.mismatches).toEqual(expected.map(({ path }) => ({ where: path, reason: "fifo on disk is not a regular file; the export refuses it" })))
  })

  test("the classifier checks each kind explicitly; an unknown kind is \"unknown\"", () => {
    const stub = (kind: string) => ({
      isFIFO: () => kind === "fifo",
      isSocket: () => kind === "socket",
      isCharacterDevice: () => kind === "char-device",
      isBlockDevice: () => kind === "block-device",
    })
    for (const kind of ["fifo", "socket", "char-device", "block-device"] as const) expect(nonRegularKind(stub(kind))).toBe(kind)
    expect(nonRegularKind(stub("none"))).toBe("unknown")
  })

  // A Unix socket path is capped near 104 bytes on macOS, so this root lives
  // under /tmp, not the long per-user tmpdir; the test skips if it is still too long.
  const sockRoot = process.platform === "win32" ? "" : mkdtempSync("/tmp/ocg-sock-")
  const sock = sockRoot && join(sockRoot, ".cleo/goals/alpha/s")
  afterAll(() => sockRoot && rmSync(sockRoot, { recursive: true, force: true }))
  test.skipIf(!sock || sock.length > 100)("names a real socket in a goal folder, never opening it", async () => {
    cpSync(CORPUS, sockRoot, { recursive: true, verbatimSymlinks: true })
    const server = createServer()
    await new Promise<void>((done) => server.listen(sock, done))
    try {
      expect(existsSync(sock)).toBe(true)
      let error: unknown
      try {
        exportGoals(sockRoot, { slug: "alpha" })
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(NonRegularEntryError)
      expect((error as NonRegularEntryError).entries).toEqual([{ path: ".cleo/goals/alpha/s", kind: "socket" }])
    } finally {
      await new Promise<void>((done) => server.close(() => done()))
    }
  })
})

describe("ocg export --out", () => {
  test("refuses a path inside any goal store, allows one outside", () => {
    expect(() => assertOutsideStores(CORPUS, ".cleo/goals/alpha/bundle.json")).toThrow(ExportError)
    expect(() => assertOutsideStores(CORPUS, ".opencode/goals-archive/new/bundle.json")).toThrow(ExportError)
    expect(assertOutsideStores(CORPUS, join(scratch, "bundle.json"))).toBe(join(scratch, "bundle.json"))
  })
})
