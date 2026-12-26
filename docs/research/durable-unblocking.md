# Durable unblocking (T407)

Status: **implemented on `task/T407`** (owner directive 2026-12-26: a goal must not stop because an agent is blocked).

## The rule

A goal is never stopped for the owner because an agent reported a blocker. The agent keeps the goal alive and works
around the blockage: it tries a workaround, keeps independent work moving, asks the lead or another agent for help
(AgentMBX, a worker/subagent, a CLEO task, Orca), and records the exact owner-only need with `goal_block` only when it
truly needs someone else. The host keeps scheduling turns, asks the lead/peer agents for help, and lets the agent clear
the blocker with `goal_unblock` (OpenCode) or `ocg unblock` (tick harnesses).

## Mechanics

- `goal_block` (`src/engine/worker-tools.ts` `reportBlocker`) records `{key, count, reason, needs, lastTurn}` plus
  `unblocks` (the number of unblock turns already scheduled) and returns "the goal stays live" once the repeat threshold
  is crossed. It never sets `needs_review` or `blocked`.
- `decide` (`src/engine/loop.ts`) evaluates, in order: claim → kickoff → wrap-up done → budget/backstop → `goal_wait`
  deadline → **repeated blocker** → stall → ordinary continuation. A repeated blocker (`count >= blockerRepeats`)
  returns `{kind: "schedule", tail: "unblock", delayMs}` where `delayMs = min(cooldownMs × 2^unblocks, 1 h)`
  (`src/engine/unblock.ts`). It comes before the stall stop, so a blocked run is never paused as stalled.
- `onTurnEnd` (`src/engine/turn-application.ts`) on `tail === "unblock"` increments `blocker.unblocks`, writes the
  `unblock` ledger line (`{type, turn, key, count, attempt, delayMs}`), and on the first attempt calls
  `requestUnblock`. It does not write a `blocked` status, decision or owner form. A `goal_wait` that is still in the
  future schedules at its deadline instead (the unblock turns resume after it).
- `WorkstreamsFlow.requestUnblock` (`src/engine/workstreams-flow.ts`) uses the existing opt-in AgentMBX peer channel
  (`OCGOAL_PEER_IDENTITY`, `OCGOAL_PEER_BIN`): one bounded `request` to `lead` (or `OCGOAL_UNBLOCK_TO`) with the goal,
  outcome, blocker key/reason/need, run and turn and a concrete ask; journaled `unblock-peer-requested`,
  `unblock-peer-failed`, or `unblock-peer-skipped` when no identity is configured. The goal never stops on a transport
  failure. No broadcast and no secret is sent.
- The continuation is a new `TailKind` `unblock` (`src/contract/render.ts`). Its prompt tells both tool and tick agents
  to name what would remove the block, try workarounds, keep independent work moving, ask the lead/other agents, and
  call `goal_unblock`/`ocg unblock` when resolved. The system block for OpenCode names `goal_block`/`goal_unblock`; the
  tick block names `ocg block`/`ocg unblock` only, and the built-bin test executes those commands.
- `goal_unblock` (`clearBlocker`) clears the blocker and journals `{type: "unblocked", key, turn}`. `ocg block` and
  `ocg unblock` are the same surface for Stop-tick harnesses, resolved through the same session binding as
  `ocg progress`/`ocg claim` and refused during verification.
- The Stop tick (`src/engine/tick.ts`) handles the same `unblock` tail: it increments `blocker.unblocks`, writes the
  `unblock` ledger line and returns the unblock continuation to the harness. The tick never stops a run because of its
  blocker.

## What still stops

A human criterion, an exhausted owner-set budget or backstop, an outward/destructive act, a protected-oracle change and
a stall with no blocker and no on-stall continuation policy are unchanged safety stops. A `blocked` status can still
exist on runs written by older versions, and its decision dialogs stay readable.

## Residual risk: owner identity-forward aliases (T414)

`unblockPeerTarget` refuses `owner`, `owner@…`, `role:owner`, `role:*` and broadcasts (`*`, `all`) in every
comma/whitespace-separated token, so the unblock path never addresses the owner by name. An owner-signed
identity-forward alias in AgentMBX could still route a peer or lead name to the owner's mailbox; only the owner can
create such an alias, so this is accepted, and the token guard cannot detect it. Owner verbs stay on the owner surfaces
regardless.

## Deferred: owner-only waiting state (T408)

An owner-only blocker currently stays live by scheduling `unblock` turns with hourly backoff until the agent resolves
it or the 200-turn backstop stops the run. A dedicated waiting state that persists without hourly model turns, driven by
CLEO's typed wait descriptor, is **T408** (CLEO T15869); #224 uses `Refs` for T407 AC2 until then. The `unblocks`
counter and backoff therefore persist across repeated `goal_block` calls and non-consecutive reports (same blocker key)
so a later T408 wait can resume the same attempt without a second peer ask.

## Tests

- `test/unit/loop-decision.test.ts`: repeated blocker → `unblock` with doubling backoff, cap, wait precedence, budget.
- `test/unit/worker-tools.test.ts`: `reportBlocker` keeps the goal live; `clearBlocker` clears and journals.
- `test/unit/turn-application.test.ts`: `onTurnEnd` stays running, schedules unblock, asks peers once.
- `test/unit/render-harness.test.ts`: both harness renderings; tick output has no `goal_*` names; every named `ocg`
  command runs against the built bin.
- `test/host/unblock.test.ts`: real host + fake `agentmbx`: stays `running`, `unblock` ledger line, one
  `unblock-peer-requested` to `lead`, agent gets the unblock prompt, `goal_unblock` clears it, no `blocked` event.
- `test/host/goal.test.ts`, `test/host/autonomy-level.test.ts`, `test/host/decision-dialogs.test.ts`,
  `test/host/kickoff-triage.test.ts`: updated for the new behaviour (legacy blocked run fixture kept for triage).
