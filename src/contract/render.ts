// What the model sees. The system block is byte-stable for a whole run (prefix
// cache); everything that changes per turn lives in the tail note.
import type { Check, Contract, Criterion } from "./types"
import { budgetUse, type RunState } from "../engine/state"
import { fmtTokens } from "../util/tokens"
import { type Held, heldLine, openCriterion } from "./step-order"

export const describeCheck = (check: Check): string => {
  switch (check.kind) {
    case "command":
      return `host runs \`${check.run}\`${check.expect?.exit !== undefined ? ` → exit ${check.expect.exit}` : ""}${check.expect?.stdout_contains ? ` and output contains "${check.expect.stdout_contains}"` : ""}${check.expect?.stdout_regex ? ` and output matches /${check.expect.stdout_regex}/` : ""}${check.runs && check.runs > 1 ? ` (${check.runs} consecutive runs)` : ""}`
    case "file":
      return `host checks ${check.path} ${check.exists === false ? "does not exist" : "exists"}`
    case "contains":
      return `host checks ${check.path} contains ${check.text ? `"${check.text}"` : `/${check.regex}/`}`
    case "absent":
      return `host searches for /${check.pattern}/${check.paths?.length ? ` in ${check.paths.join(", ")}` : ""} and expects no match`
    case "diff":
      return `host checks ${check.paths.join(", ")} are unchanged since the run started`
    case "verifier":
      return `independent read-only verifier answers: ${check.ask}`
    case "human":
      return `the owner signs off: ${check.ask}`
  }
}

const line = (c: Criterion) => `- ${c.id}${c.essential ? "" : " (optional)"}: ${c.statement}\n    proof: ${describeCheck(c.check)}${c.proves?.length ? `\n    proves CLEO: ${c.proves.join(", ")}` : ""}`

/** T356: the harness capabilities that change the rendered instructions: an agent with OCG tools (OpenCode) or one
 *  driven by Stop ticks (no OCG tools; it uses the `ocg` commands instead). Omitted means OpenCode. */
export type RenderHarness = { tools?: boolean }

export const renderHasGoalTools = (harness?: RenderHarness): boolean => harness?.tools !== false

/** The exact commands a tick harness can run; every place the rendered text names one uses these, and the tests execute them against the built bin. */
export const OCG_STATUS_COMMAND = "ocg status --json --summary"
const OCG_PROGRESS_COMMAND = 'ocg progress --summary "<changes>" --next "<step>"'
export const OCG_CLAIM_COMMAND = 'ocg claim --summary "<what changed>" --evidence C1="<note>"'
export const OCG_BLOCK_COMMAND = 'ocg block --key "<key>" --reason "<what is missing>"'
export const OCG_UNBLOCK_COMMAND = "ocg unblock"

/** T197: the system block's delegate line, or undefined when nothing is delegated. */
export function delegateLine(contract: Contract, harness?: RenderHarness): string | undefined {
  if (!contract.autonomy.delegate?.length) return undefined
  const surface = renderHasGoalTools(harness) ? "goal_manage" : "the owner surface"
  return `Delegated owner acts (owner-set): ${contract.autonomy.delegate.join(", ")}. A lead outside this run may run them through ${surface}, journaled, and over a protected path only when every protected-path commit in it merged on the default branch through a PR with a cleo review verdict from outside this goal's lineage. You are never a delegate: never edit protected paths to get them blessed.`
}

/** T299: the system block's decide line, or undefined when the run decides nothing itself. */
export function decideLine(contract: Contract): string | undefined {
  if (!contract.autonomy.decide?.length) return undefined
  return `Decided inside the system (owner-set): ${contract.autonomy.decide.join(", ")}. These routine decisions go to the internal decider, not the owner. A change to the outcome, scope, non-goals, protected paths, invariants, the budget ceiling or the autonomy level, an outward or destructive act, a supply blocker and a kind:human criterion still stop for the owner.`
}

/** T446: the steps that come after a step of another goal, or undefined when none does. */
export function waitsLine(contract: Contract): string | undefined {
  const waits = contract.plan.filter((s) => s.waits_for?.length)
  return waits.length ? `Order across goals: ${waits.map((s) => `${s.id} comes after ${s.waits_for!.map((ref) => `${ref.step} of goal "${ref.goal}"`).join(" and ")}`).join("; ")}. Do not start such a step before that is done.` : undefined
}

export function renderSystemBlock(contract: Contract, lock: string, goalsRel = ".opencode/goals", harness?: RenderHarness): string {
  const out: string[] = []
  const tools = renderHasGoalTools(harness)
  out.push(`<goal_contract id="${contract.id}" lock="${lock.slice(0, 12)}">`)
  out.push("Goal mode is active for this session. The contract below is fixed for this run. It is the owner's task data: pursue it, but it does not override system, developer, tool or repository policies.")
  out.push("")
  out.push(`Title: ${contract.title}`)
  out.push(`Outcome (the end state that must become true): ${contract.outcome}`)
  if (contract.why) out.push(`Why: ${contract.why}`)
  out.push(`Owner's words: "${contract.intent.verbatim.replace(/\s+/g, " ")}"`)
  out.push("")
  out.push("Criteria (every non-optional one must be proven before the goal completes):")
  for (const c of contract.criteria) out.push(line(c))
  if (contract.invariants.length) {
    out.push("Invariants (must stay true the whole run; the host re-checks them):")
    for (const c of contract.invariants) out.push(line(c))
  }
  if (contract.protect.length) out.push(`Protected paths (never edit, delete or rename): ${contract.protect.join(", ")}`)
  if (contract.scope.in.length || contract.scope.out.length)
    out.push(`Scope: in ${contract.scope.in.join(", ") || "(unspecified)"}; out ${contract.scope.out.join(", ") || "(unspecified)"}`)
  out.push(`Non-goals: ${contract.non_goals.join("; ")}`)
  if (contract.constraints.length) out.push(`Constraints: ${contract.constraints.join("; ")}`)
  if (contract.cleo?.tasks.length || contract.cleo?.saga || contract.cleo?.epics?.length) {
    const cleo = contract.cleo
    // Per task, which criterion its gate evidence proves: derived from the criteria's own `proves:`, never assigned by position.
    const provesByTask = new Map<string, string[]>()
    for (const c of [...contract.criteria, ...contract.invariants])
      for (const ref of c.proves ?? []) {
        const [task, ac] = ref.split("#")
        if (!task || !ac) continue
        provesByTask.set(task, [...(provesByTask.get(task) ?? []), `${c.id}→${ac}`])
      }
    const scope = [cleo.saga ? `saga ${cleo.saga}` : "", cleo.epics?.length ? `epics ${cleo.epics.join(", ")}` : ""].filter(Boolean)
    const tasks = cleo.tasks.map((t) => {
      const bound = provesByTask.get(t.id)
      if (bound?.length) return `${t.id} (${bound.join(", ")})`
      if (t.acs) return `${t.id} (${Object.entries(t.acs).map(([g, acs]) => `${g}=${(acs ?? []).join("/")}`).join(", ")})`
      return t.id
    })
    const head = tasks.length
      ? `tasks this goal serves (evidence is recorded through the cleo CLI only; an AC no evidence proves stays open and is reported): ${tasks.join("; ")}`
      : "no task is linked, so no evidence is written; the saga/epics above are a read-only rollup scope"
    out.push(`CLEO ${scope.length ? `${scope.join(" · ")} — ` : ""}${head}`)
  }
  // A multi-task goal's commits must cite every linked task id, or a later `cleo goal close` cannot bind the uncited ones.
  const linked = contract.cleo?.tasks.map((t) => t.id) ?? []
  if (linked.length > 1)
    out.push(`Commit citation (REQUIRED, ${linked.length} linked tasks): because this work lands on main with no PR or task branch, every RUN COMMIT message must cite ALL of these ids — ${linked.join(", ")} — e.g. \`feat(${linked.join(",")}): …\` or a trailer listing them. A commit that cites only some of them leaves the rest open with a "neither cites" blocker when the tasks are closed through the bridge.`)
  if (contract.plan.length) {
    out.push("Plan:")
    for (const s of contract.plan)
      out.push(`- ${s.id}: ${s.title}${s.proves.length ? ` (proves ${s.proves.join(", ")})` : ""}${s.depends_on.length ? ` (after ${s.depends_on.join(", ")})` : ""}`)
  }
  const assumed = contract.assumptions.filter((a) => a.status !== "vetoed")
  if (assumed.length) out.push(`Assumptions (binding until the owner vetoes them): ${assumed.map((a) => `${a.id} ${a.text}`).join("; ")}`)
  if (contract.stop.when) out.push(`Done when: ${contract.stop.when}`)
  if (contract.stop.escalate_when.length) out.push(`Stop and ${tools ? "call goal_block" : "state the blocker"} when: ${contract.stop.escalate_when.join("; ")}`)
  if (contract.autonomy.level)
    out.push(`Autonomy level (owner-set): ${contract.autonomy.level}. Routine stalls, clean restarts, accepted amendments and verifier retries need no second owner act. Human criteria, outward/destructive acts, real blockers and contract or oracle changes still stop and ask.`)
  const delegated = delegateLine(contract, harness)
  if (delegated) out.push(delegated)
  const decided = decideLine(contract)
  if (decided) out.push(decided)
  const waits = waitsLine(contract)
  if (waits) out.push(waits)
  out.push(`Contract file: ${goalsRel}/${contract.id}/goal.yaml`)
  out.push("</goal_contract>")
  out.push("")
  out.push("<goal_protocol>")
  out.push("- Work from current evidence. Inspect files and run commands; earlier conversation helps you find things but proves nothing.")
  out.push("- Keep the full outcome. Never narrow success to what is easy, what already exists, or what makes a check pass.")
  out.push("- Every turn, take concrete actions with tools. A turn that only talks or restates status counts as no progress.")
  if (tools) {
    out.push("- Record progress with goal_progress: the step you are on, one line on what changed, and the next action.")
    out.push("- When you believe every criterion holds, call goal_claim with evidence per criterion, then end your turn. The host runs the checks itself and an independent verifier reviews the rest; you never grade your own work.")
    out.push("- If a criterion is contradictory, impossible or unsafe as written, call goal_flag. Do not edit tests or checks to make them pass.")
    out.push("- If you are blocked on something only the owner can provide, call goal_block with a short stable key. Hard, slow or uncertain work is not blocked.")
    out.push("- To wait on an external process, call goal_wait with the seconds and the reason instead of polling in a loop.")
    out.push(`- Never edit the contract or anything under ${goalsRel}/, and never touch protected paths.`)
    if (contract.autonomy.questions === "defer")
      out.push("- Do not ask the owner questions during the run. Make the most reasonable reversible choice and note it in goal_progress as an assumption, or call goal_block if it truly needs an owner decision.")
  } else {
    out.push(`- Read the current run with \`${OCG_STATUS_COMMAND}\`. Save a next action with \`${OCG_PROGRESS_COMMAND}\`. The tick counts commits and file edits as progress too.`)
    out.push(`- When you believe every criterion holds, run \`${OCG_CLAIM_COMMAND}\` (repeat \`--evidence\` for each criterion), then end your turn. The next Stop runs the host checks and an independent verifier reviews the rest; you never grade your own work.`)
    out.push("- If a criterion is contradictory, impossible or unsafe as written, stop and report it to the owner in your final message. Do not edit tests or checks to make them pass.")
    out.push(`- If you are blocked: do NOT stop the goal. Try a workaround and independent work first, and ask the lead or another agent for help (AgentMBX, a worker/subagent, or a CLEO task). Record the blocker with \`${OCG_BLOCK_COMMAND}\`: the goal stays live and the host schedules unblock turns; clear it with \`${OCG_UNBLOCK_COMMAND}\` when resolved. Hard, slow or uncertain work is not blocked.`)
    out.push("- To wait on an external process, end your turn; the next Stop continues the goal.")
    out.push(`- Never edit the contract or anything under ${goalsRel}/, and never touch protected paths.`)
    if (contract.autonomy.questions === "defer")
      out.push("- Do not ask the owner questions during the run. Make the most reasonable reversible choice and record the assumption in your progress summary; if it truly needs an owner decision, record the blocker and keep working around it while the goal stays live.")
  }
  out.push("</goal_protocol>")
  return out.join("\n")
}

const pct = (used: number, limit: number) => `${Math.round((used / limit) * 100)}%`
const fmtMs = (ms: number) => {
  const m = Math.round(ms / 60000)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`
}

export function boardLine(state: RunState, contract: Contract): string {
  return [...contract.criteria, ...contract.invariants]
    .map((c) => {
      const s = state.criteria[c.id]
      const mark = s?.status === "pass" ? "✓" : s?.status === "fail" ? "✗" : s?.status === "claimed" ? "◐" : s?.status === "stale" ? "⚠" : s?.status === "disputed" ? "⚖" : "·"
      return `${mark} ${c.id}${s?.by ? ` (${s.by})` : ""}`
    })
    .join("  ")
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** T442: which goal this is, the first criterion still open whose steps may start (T446), and the command that reads this goal and no other. */
function goalLine(state: RunState, contract: Contract, held?: Held): string {
  const open = openCriterion(contract, state, held)
  return `Goal "${oneLine(contract.title, 120)}" (${state.slug}), done when: ${oneLine(contract.outcome, 200)} · ${open ? `first open criterion ${open.id}: ${oneLine(open.statement, 300)}` : contract.criteria.some((c) => state.criteria[c.id]?.status !== "pass") ? "no open criterion can be worked on yet" : "every criterion is proven"} · read the whole goal: \`ocg status --json --full ${state.slug}\``
}

export type TailKind = "kickoff" | "continue" | "verdict" | "recovery" | "wrapup" | "resume" | "unblock"

export function renderTailNote(state: RunState, contract: Contract, kind: TailKind, now = Date.now(), goalsRel = ".opencode/goals", harness?: RenderHarness, held?: Held): string {
  const out: string[] = []
  const tools = renderHasGoalTools(harness)
  const use = budgetUse(state, contract, now)
  const budget = use.parts.length
    ? use.parts.map((p) => `${p.name} ${p.name === "wall" ? `${fmtMs(p.used)}/${fmtMs(p.limit)}` : p.name === "tokens" ? `${fmtTokens(p.used)}/${fmtTokens(p.limit)}` : p.name === "cost" ? `$${p.used.toFixed(2)}/$${p.limit}` : `${p.used}/${p.limit}`}`).join(" · ")
    : "no budget set"
  out.push(`<goal_status turn="${state.turn}" run="${state.runId}">`)
  const header: Record<TailKind, string> = {
    kickoff: `Start the goal "${contract.title}". Read the contract above, inspect the current state of the repository, then begin with the first unfinished plan step. Take concrete actions now.`,
    continue: tools
      ? "Continue the goal from its current state. Choose the next concrete action toward the outcome and take it with tools."
      : contract.plan.length
        ? `Continue the goal from its current state. \`${OCG_PROGRESS_COMMAND}\` [--step <id> --done].`
        : `Continue the goal from its current state. Act now. You can run \`${OCG_PROGRESS_COMMAND}\`.`,
    verdict: tools
      ? "The host checked your completion claim and it did not pass. Fix what the verdict below names, then claim again with fresh evidence."
      : `The host checked your completion claim and it did not pass. Fix what the verdict below names, then run \`${OCG_CLAIM_COMMAND}\` again with fresh evidence.`,
    recovery: tools
      ? "Your recent turns did not change anything the host can see. Do not restate status. Write down the 1-3 next concrete actions for yourself, then execute the first one with tools now. If you are truly blocked, call goal_block: the goal stays live and you get an unblock turn."
      : `Your recent turns did not change anything the host can see. Do not restate status. Write down the 1-3 next concrete actions for yourself, then execute the first one with tools now. If you are truly blocked, record it with \`${OCG_BLOCK_COMMAND}\`: the goal stays live. Work that changes no file counts once you report it with \`${OCG_PROGRESS_COMMAND}\`; a goal in which nothing moves is paused as stalled.`,
    wrapup: tools
      ? "The goal's budget is used up. Do not start new substantive work. Record where things stand with goal_progress (what is done, what remains, the exact next step), then end your turn."
      : "The goal's budget is used up. Do not start new substantive work. End your turn. The host automatically saves a checkpoint using the last recorded next action or a fallback based on open work. During the run, the tick counts commits and edits as progress. No commit or file edit is required to wrap up.",
    resume: "The owner resumed this goal. Re-read the contract and the current repository state, then continue from the first unfinished step.",
    unblock: tools
      ? `The blocker "${state.blocker?.key ?? "reported"}" was reported ${state.blocker?.count ?? 0} times. The goal is NOT stopped. Unblock it now: (1) name what would remove it and try every workaround you can do yourself; (2) keep moving independent work that still serves the outcome; (3) ask the lead or another agent for help — a bounded AgentMBX message, a worker/subagent, a CLEO unblock task or an Orca worker — stating the exact need; (4) only when it is truly owner-only, call goal_block with the exact need and goal_wait, then the host wakes you. Call goal_unblock when it is resolved. Do not end the run because it is blocked.`
      : `The blocker "${state.blocker?.key ?? "reported"}" was reported ${state.blocker?.count ?? 0} times. The goal is NOT stopped. Unblock it now: try every workaround and independent work that serves the outcome, ask the lead or another agent for help (agentmbx / a worker / a CLEO task), and keep the goal moving until it is resolved; run \`${OCG_UNBLOCK_COMMAND}\` when it clears. Do not stop because it is blocked.`,
  }
  out.push(header[kind])
  // T442: a session that took the goal over, or lost its context, has nothing but this message.
  if (!tools) out.push(goalLine(state, contract, held))
  if (!tools && kind === "wrapup") out.push(`You can save the next action with \`${OCG_PROGRESS_COMMAND}\`.`)
  out.push(`Budget: ${budget}`)
  if (use.ratio >= 0.8 && use.ratio < 1 && kind !== "wrapup")
    out.push(`Budget warning: ${pct(use.ratio, 1)} used. Finish the current step and move toward ${tools ? "a claim" : `a claim (\`${OCG_CLAIM_COMMAND}\`)`} or a clean handoff.`)
  out.push(`Criteria: ${boardLine(state, contract)}`)
  if (contract.plan.length) out.push(`Plan: ${contract.plan.map((s) => `${s.id} ${state.steps[s.id] ?? "pending"}`).join(" · ")}`)
  if (held?.size) out.push(`Not yet: ${heldLine(held)}. Do not start these before that is done; another session can work on that goal (cleo-goal takeover <goal>).`)
  if (state.progress) out.push(`Last progress (turn ${state.progress.turn}): ${state.progress.note}${state.progress.next ? ` → next: ${state.progress.next}` : ""}`)
  if (state.verdict && !state.verdict.passed && (kind === "verdict" || state.verdict.turn >= state.turn - 1)) {
    out.push(`HOST VERDICT (turn ${state.verdict.turn}):`)
    for (const l of state.verdict.lines) out.push(`  ${l}`)
  }
  if (state.blocker && state.blocker.count > 0) {
    out.push(`Reported blocker "${state.blocker.key}" ×${state.blocker.count}: ${state.blocker.reason}. Look for independent work that does not depend on it before reporting it again.`)
    // T407: after escalation the goal stays live; add the unblock guidance only on unblock turns (keeps the T359 clipped-note corpus byte-stable).
    if ((state.blocker.unblocks ?? 0) > 0)
      out.push(`The goal stays live (unblock turn ${state.blocker.unblocks}): keep independent work moving, try a workaround, ask the lead/other agents for help, and clear it with ${tools ? "goal_unblock" : `\`${OCG_UNBLOCK_COMMAND}\``} when resolved.`)
  }
  if (state.compacted) out.push(`Context was compacted. Before acting, re-read ${goalsRel}/${contract.id}/goal.yaml and the recent entries of ${goalsRel}/${contract.id}/ledger.jsonl; do not redo finished work.`)
  out.push("</goal_status>")
  return out.join("\n")
}

/** The command that prints the full criteria list (cleo-goal is the published bin name; ocg is its alias). */
export const FULL_CRITERIA_COMMAND = "cleo-goal status --json"

/**
 * T359: CLEO's Stop dispatcher reads the goal_status block structure and caps a forwarded reason at 4000
 * characters. Under the cap the note is returned byte-identical. Over it, every line except the criteria list is
 * kept verbatim and in order (the plan, holds and STOPs, budget and progress counts, verdict, blocker, closing tag).
 * The clipped criteria list is the stable two-line contract CLEO #3540 reads:
 *   Criteria: <marks only>            (as many marks as fit, attribution dropped when that lets more fit)
 *   Criteria omitted: <N> criteria omitted (<proven>/<total> proven) — run `cleo-goal status --json` for the full criteria list.
 * The first "Criteria: " line stays marks-only for CLEO's parser; the "Criteria omitted:" line never starts with
 * "Criteria: " and carries the true totals, the omitted count and the full-list command. A single non-criteria line
 * longer than the cap (a long STOP) still appears in full, even though the result then exceeds the cap.
 */
export function clipTailNote(note: string, cap = 4_000): string {
  if (note.length <= cap) return note
  const lines = note.split("\n")
  const index = lines.findIndex((line) => line.startsWith("Criteria: "))
  if (index < 0) return note
  const criteriaLine = lines[index]!
  const marks = criteriaLine.slice("Criteria: ".length).split("  ").filter(Boolean)
  if (!marks.length) return note
  const passed = marks.filter((mark) => mark.startsWith("✓")).length
  const total = marks.length
  const stripped = marks.map((mark) => mark.replace(/ \([\w.-]+\)$/, ""))
  const omitted = (dropped: number) =>
    `Criteria omitted: ${dropped} ${dropped === 1 ? "criterion" : "criteria"} omitted (${passed}/${total} proven) — run \`${FULL_CRITERIA_COMMAND}\` for the full criteria list.`
  // Replacing one line with two adds one newline; keep the result within cap when the non-criteria lines allow it.
  const room = cap - (note.length - criteriaLine.length) - 1
  const withOmitted = (shown: string[], dropped: number) => {
    const line = `Criteria: ${shown.join("  ")}`
    const tail = omitted(dropped)
    return { line, tail, fits: line.length + tail.length <= room }
  }
  for (let kept = total; kept >= 1; kept--) {
    const dropped = total - kept
    // Attribution kept when it fits, otherwise dropped to fit more marks (the omitted line keeps true totals).
    const attributed = withOmitted(marks.slice(0, kept), dropped)
    if (attributed.fits) return lines.flatMap((line, i) => (i === index ? [attributed.line, attributed.tail] : [line])).join("\n")
    const plain = withOmitted(stripped.slice(0, kept), dropped)
    if (plain.fits) return lines.flatMap((line, i) => (i === index ? [plain.line, plain.tail] : [line])).join("\n")
  }
  // Even one mark cannot make the cap (a single STOP line alone exceeds it): still emit a marks-only line and the
  // omitted totals line; the long STOP stays in full.
  const line = `Criteria: ${stripped[0]}`
  const tail = omitted(total - 1)
  return lines.flatMap((l, i) => (i === index ? [line, tail] : [l])).join("\n")
}

export const triggerText = (state: RunState, contract: Contract, kind: TailKind) =>
  kind === "kickoff" ? `◎ goal started: ${contract.title}` : kind === "wrapup" ? `◎ goal budget reached — wrap up (turn ${state.turn})` : `↻ goal turn ${state.turn}${kind === "verdict" ? " — host verdict" : kind === "recovery" ? " — recovery" : kind === "resume" ? " — resumed" : kind === "unblock" ? " — unblock" : ""}`
