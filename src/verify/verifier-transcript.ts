// Verifier-child transcript readers: pure functions over the child session's messages.
import { relative } from "node:path"
import type { VerifierVerdict } from "./pipeline"

/** T107: parse the contract's verifier model/effort. Never throws — an unusable
 * value returns a `reason` so the caller falls back to the resolved default and
 * journals why. `#variant` on the model wins over a separate `effort`. */
export function contractVerifierModel(v: { model?: string; effort?: string }): { ref?: { providerID: string; id: string; variant?: string }; label?: string; requested?: string; reason?: string } {
  const raw = (v.model ?? "").trim()
  const effort = (v.effort ?? "").trim()
  if (!raw) return effort ? { reason: `verification.effort "${effort}" was given without verification.model` } : {}
  const m = /^([\w][\w.-]*)\/([^#/\s]+)(?:#(\S+))?$/.exec(raw)
  if (!m) return { requested: raw, reason: `verification.model "${raw}" is not "providerID/modelID[#variant]"` }
  const variant = m[3] ?? (effort || undefined)
  return { ref: { providerID: m[1]!, id: m[2]!, ...(variant ? { variant } : {}) }, label: `${m[1]}/${m[2]}${variant ? `#${variant}` : ""}` }
}

/** The parts of a context message. OpenCode carries them under `parts` in some
 * versions and under `content` (an array) in others; both readers here and the
 * transcript builder must see the same parts, or a denial or a late verdict is
 * silently missed. */
export function messageParts(message: unknown): any[] {
  const m = message as { parts?: any[]; content?: any } | undefined
  return m?.parts ?? (Array.isArray(m?.content) ? m.content : [])
}

/** A goal_verdict call captured in the transcript but recorded too late. */
export function verdictsFromTranscript(messages: unknown[], ids: Set<string>): VerifierVerdict[] {
  for (const message of messages ?? []) {
    for (const part of messageParts(message)) {
      if (part?.type !== "tool" || String(part?.tool ?? part?.name ?? "") !== "goal_verdict") continue
      const raw = part.state?.input
      try {
        const input = typeof raw === "string" ? JSON.parse(raw) : raw
        const verdicts = Array.isArray(input?.verdicts) ? input.verdicts : []
        const usable = verdicts.filter((v: any) => v && ids.has(String(v.id)) && ["proven", "not_proven", "contradicted"].includes(String(v.verdict)))
        if (usable.length) return usable as VerifierVerdict[]
      } catch { /* an unparseable call is not a verdict */ }
    }
  }
  return []
}

/** Name why a verifier round stalled: Core reports "Permission denied:
 * external_directory" without the path, so pair it with the absolute paths
 * the child asked for outside the project and its granted read roots. */
export function verifierCause(messages: unknown[], allowedRoots: readonly string[]): string | undefined {
  const canon = (p: string) => p.replace(/^\/private(?=\/(?:var|tmp)\/)/, "")
  const inside = (p: string) => allowedRoots.some((root) => { const rel = relative(canon(root), canon(p)); return rel === "" || !rel.startsWith("..") && !rel.startsWith("/") })
  const paths: string[] = []
  for (const message of messages ?? []) {
    for (const part of messageParts(message)) {
      if (part?.type !== "tool") continue
      // Only a tool RESULT that says the permission was rejected is a denial.
      // Reading a file whose text mentions external_directory is not. Read the
      // same fields the transcript builder stores (content/error/output) and
      // serialise them the same way — on newer OpenCode the denial is an object
      // in state.error, so String() gave "[object Object]" and the cause was
      // reported as unknown.
      const output = JSON.stringify(part.state?.content ?? part.state?.error ?? part.state?.output ?? "")
      if (!/permission\.rejected|Permission denied/i.test(output) || !/external_directory/i.test(output)) continue
      const raw = part.state?.input
      const asked = /"(?:path|filePath|directory|pattern)"\s*:\s*"([^"]+)"/.exec(typeof raw === "string" ? raw : JSON.stringify(raw ?? {}))?.[1]
      if (asked && !inside(asked) && !paths.includes(asked)) paths.push(asked)
    }
  }
  if (!paths.length) return undefined
  return `denied external_directory access to ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` (+${paths.length - 5} more)` : ""}; add the folder to verification.read in the contract or cite evidence inside the project`
}

/** Reduce a child session's messages to a storable, human-readable transcript. */
export function compactTranscript(messages: unknown[]): unknown[] {
  return messages.map((m) => {
    const message = m as { type?: string; role?: string; parts?: any[]; content?: any }
    const parts = messageParts(message)
    return {
      type: message.type,
      role: message.role,
      parts: parts.map((p) => ({
        type: p?.type,
        ...(p?.text !== undefined ? { text: String(p.text).slice(0, 4000) } : {}),
        ...(p?.tool !== undefined ? { tool: String(p.tool) } : p?.type === "tool" && p?.name !== undefined ? { tool: String(p.name) } : {}),
        ...(p?.state !== undefined ? typeof p.state === "object" && p.state
          // Keep what a reader needs to see why a round stalled: the call,
          // its status and a bounded slice of its output or error.
          ? { state: String(p.state.status ?? "unknown"), input: JSON.stringify(p.state.input ?? null).slice(0, 2000), output: JSON.stringify(p.state.content ?? p.state.error ?? p.state.output ?? null).slice(0, 2000) }
          : { state: String(p.state) } : {}),
      })),
    }
  })
}

/**
 * T044: an exchange is empty when the child's turn ended without any
 * assistant text or tool call after the last user message — the silent
 * GLM/zai failure mode observed on the main host (four rounds, no parts,
 * no tools, no text). Empty exchanges are retried once and always recorded.
 */
export function exchangeEmpty(messages: unknown[]): boolean {
  let lastUser = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; type?: string }
    if (m?.role === "user" || m?.type === "user") {
      lastUser = i
      break
    }
  }
  return !messages.slice(lastUser + 1).some((raw) => {
    const m = raw as { role?: string; type?: string; parts?: any[]; content?: any }
    if (m?.role !== "assistant" && m?.type !== "assistant") return false
    const parts = m.parts ?? (Array.isArray(m.content) ? m.content : [])
    return parts.some((p) => {
      const text = typeof p?.text === "string" ? p.text.trim() : ""
      const toolish = p?.tool !== undefined || p?.call !== undefined || p?.toolCallId !== undefined
      return Boolean(text) || toolish
    })
  })
}

/**
 * T016 fallback: when the verifier child ends without calling goal_verdict,
 * accept a fenced ```json block from its final assistant message as the
 * verdict. Same shape and normalization as the tool handler; recorded
 * distinctly as by:"verifier-fallback" so the audit trail never lies about
 * how the verdict arrived. Guards: only assistant messages (the prompt itself
 * demonstrates a fenced example), and at least one verdict id must belong to
 * the criteria this round asked about.
 */
export function parseFallbackVerdicts(messages: unknown[], ids: Set<string>): VerifierVerdict[] {
  const valid = new Set(["proven", "not_proven", "contradicted"])
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { type?: string; role?: string; parts?: any[]; content?: any }
    if (message?.type !== "assistant" && message?.role !== "assistant") continue
    const parts = message.parts ?? (Array.isArray(message.content) ? message.content : [])
    const body = parts.map((p) => String(p?.text ?? "")).join("\n")
    if (body.includes("independent completion verifier")) continue // our own prompt's example fence
    const fence = [...body.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]!)
    for (const block of fence.reverse()) {
      try {
        const parsed = JSON.parse(block)
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.verdicts) ? parsed.verdicts : []
        const verdicts = list
          .filter((v: any) => v && typeof v.id === "string" && valid.has(v.verdict) && ids.has(String(v.id).toUpperCase()))
          .map((v: any) => ({
            id: String(v.id).toUpperCase(),
            verdict: v.verdict as VerifierVerdict["verdict"],
            ...(v.reason ? { reason: String(v.reason) } : {}),
            evidence: Array.isArray(v.evidence) ? v.evidence.filter((e: any) => e?.path && e?.quote).map((e: any) => ({ path: String(e.path), quote: String(e.quote) })) : [],
          }))
        if (verdicts.length) return verdicts
      } catch {
        // not json; try the next fence
      }
    }
  }
  return []
}
