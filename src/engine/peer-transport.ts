// The AgentMBX transport: every failure is "no id"/"no replies", never invented; built only when an identity is configured, so no unasked side effects.

import type { PeerChannel, PeerReply } from "./peer-announce"

/** The host's process spawn (rule 11: engine code holds no runtime global). It
 *  runs argv with stdout piped and stderr ignored; the server provides it. */
export type PeerSpawn = (argv: string[]) => {
  stdout: ReadableStream<Uint8Array>
  exited: Promise<number>
  kill(): void
}

export type PeerTransportOptions = {
  bin: string
  spawn: PeerSpawn
  identity: string
  cli: string
  timeoutMs?: number
}

const asText = (v: unknown) => (typeof v === "string" ? v : "")

/** The id from `{"id": "..."}`, a plain id line, or `id: ...`; undefined if absent. */
export function parseMessageId(stdout: string): string | undefined {
  const text = stdout.trim()
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text)
    const id = asText(parsed?.id ?? parsed?.data?.id)
    if (id) return id
  } catch { /* not JSON */ }
  return /(?:^|\s)(?:id|messageId)[:=]\s*"?([A-Za-z0-9_-]{6,})"?/i.exec(text)?.[1]
    ?? /^([A-Za-z0-9_-]{20,})$/.exec(text)?.[1]
}

export function createPeerChannel(options: PeerTransportOptions): PeerChannel {
  const timeoutMs = options.timeoutMs ?? 10_000
  const run = async (args: string[]): Promise<{ stdout: string; exit: number }> =>
    new Promise((resolve) => {
      // A spawn that throws (e.g. ENOENT) is the same failure as a non-zero exit.
      let child: ReturnType<PeerSpawn>
      try { child = options.spawn([options.bin, ...args]) } catch {
        resolve({ stdout: "", exit: 1 })
        return
      }
      const timer = setTimeout(() => child.kill(), timeoutMs)
      Promise.all([new Response(child.stdout).text(), child.exited])
        .then(([stdout, exit]) => resolve({ stdout, exit: Number(exit) }))
        .catch(() => resolve({ stdout: "", exit: 1 }))
        .finally(() => clearTimeout(timer))
    })

  const sessionArgs = (sessionID?: string) =>
    sessionID ? ["--cli", options.cli, "--session", sessionID] : []

  return {
    async announce(input) {
      const result = await run([
        "send", "--as", options.identity, "--to", "*",
        "--subject", "Available for work", "--kind", "message",
        "-m", input.text, ...sessionArgs(input.sessionID),
      ])
      if (result.exit !== 0) return undefined
      const id = parseMessageId(result.stdout)
      return id ? { id } : undefined
    },
    async send(input) {
      // One bounded brief to the worker the contract names; the subject is capped like every outbound line.
      const result = await run([
        "send", "--as", options.identity, "--to", input.to,
        "--subject", input.subject.slice(0, 200), "--kind", input.kind ?? "request",
        "-m", input.text, ...sessionArgs(input.sessionID),
      ])
      if (result.exit !== 0) return undefined
      const id = parseMessageId(result.stdout)
      return id ? { id } : undefined
    },
    async replies(input) {
      const result = await run([
        "inbox", "--as", options.identity, "--all", "--json",
        ...sessionArgs(input.sessionID),
      ])
      if (result.exit !== 0) return []
      let parsed: unknown
      try { parsed = JSON.parse(result.stdout) } catch { return [] }
      const rows = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.messages) ? (parsed as any).messages : []
      return rows.flatMap((m: any): PeerReply[] => {
        const id = asText(m?.id)
        const from = asText(m?.from)
        const at = Date.parse(asText(m?.ts))
        if (!id || !from || from === options.identity || Number.isNaN(at) || at <= input.since) return []
        // The list endpoint usually carries no body; when it does (or a preview
        // does), use it — a workstream return needs its evidence atoms, not just
        // the first line of a subject.
        return [{ id, from, at, text: asText(m?.body) || asText(m?.text) || asText(m?.subject) || "(no subject)" }]
      })
    },
  }
}
