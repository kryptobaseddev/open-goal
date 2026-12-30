# goal/v1 field reference

The plugin's parser (`src/contract/parse.ts` in opencode-goal) is the source of truth; this mirrors it.

## Top level

| Field | Required | Notes |
|---|---|---|
| `schema` | yes | exactly `goal/v1` |
| `id` | yes | kebab-case slug, ≤64 chars, equals the directory name |
| `title` | yes | ≤80 chars recommended (sidebar) |
| `intent.verbatim` | yes | the owner's words, never rewritten |
| `outcome` | yes | one end state; warned if it reads as an activity or uses vague words without a number |
| `why` | no | |
| `scope.in` / `scope.out` | no | globs or plain descriptions |
| `non_goals` | yes (≥1) | |
| `constraints` | no | |
| `criteria` | yes (≥1 essential) | ids `C1…` |
| `cleo` | no | `tasks: [{id, acs?}]` — the CLEO tasks this goal serves; `acs` is legacy (declare `proves: ["T123#AC2"]` on a criterion instead) |
| `workstreams` | no | `{id, title, task, worker, done_when, gates?}` — see [Workstreams](#workstreams-t169); `task` must also be in `cleo.tasks`, `worker` is an explicit `agent@host` (wildcards are rejected) |
| `invariants` | no | ids `I1…`, host-checkable kinds only, always essential |
| `protect` | no | globs the worker may not edit; enforced before edits and re-checked at verification |
| `assumptions` | no | ids `A1…`; `status` assumed (default) / confirmed / vetoed |
| `plan` | no | ids `S1…`; `proves` must reference criteria; `depends_on` must reference steps; no cycles; `waits_for: [{goal, step, run?}]` names steps of other goals that come first (a split writes it) |
| `budget` | no | `turns` (int), `wall` ("90m", "3h", "1h30m"), `tokens` (400k, "3M"; spend across the run), `cost_usd`. Exactly these keys: any other key is an error, never a silent drop. With no `turns`, the run is capped by a 200-turn backstop that reports `backstop_limited`. |
| `stop.when`, `stop.escalate_when` | no | shown to the worker; escalation means `goal_block` |
| `autonomy` | no | `questions` defer (default) / allow · `on_user_message` steer (default) / pause · `on_interrupt` pause (default) / resume-on-message · `amend`: owner-set policy, a list of change classes the agent may apply to its own contract without asking — `timeout` (a check's timeout only), `budget`, `plan` (plan steps and assumptions), `recover` (adopt an in-policy out-of-band disk edit). Default `[]` = owner reviews every change. Criteria statements/checks, protect, scope, verification, stop rules and the policy itself are never agent-applicable. · `decide`: routine decision classes the run decides itself instead of stopping for the owner — `flag`, `block`, `dispute`, `stuck`, `amend`, `supersede`, `resume`, `complete`, `retire` (the ceiling; absent = none, today's behaviour). The skill writes every routine class by default. A core-direction class (`outcome`, `scope`, `non-goals`, `protect`, `invariants`, `budget-ceiling`, `autonomy-level`, `outward`, `supply-block`, `human-criterion`) is a validation error. · `decide_threshold`: the least confidence an internal decision needs to be honoured, a number from `0.5` (inclusive) to below `1`; default `0.75`. Below it the run falls back to the owner. · `launch`: the owner's standing launch directive, `{decision, question, option?}` — an answer the owner already gave, cited verbatim; the engine re-proves it at every launch. See [Standing launch directive](#standing-launch-directive-t297-ac6). Write it only when the owner has answered that question. |
| `verification` | no | `mode` host / host+verifier (default) / strict · `max_rejections` 1-10 (default 3) · `read`: extra folders or files outside the project the verifier may READ (plain paths, relative to the project root; never writable; everything else outside the project stays denied) |
| `execution.agent` | no | informational in v0.1 |
| `meta` | no | free-form |

## Criterion

```yaml
- id: C1
  statement: WHEN … THE … SHALL …        # binary, specific
  essential: true                         # default true; optional criteria never block completion
  check: { kind: …, … }
- id: C3
  statement: the owner personally accepted the release
  essential: true
  check: { kind: human, ask: "Do you, the owner, accept the release?", owner: true }   # owner-named: only when the owner asks for a personal sign-off
```

A `kind: human` criterion is routine unless it carries `owner: true`: the owner may still answer it, and so may a decider CLEO accepted from outside the goal's lineage (a lead, System One or a non-author council panel), through a decision recorded for exactly that criterion of that run (`ocg pending --json` lists the question; `ocg approve|reject` settles it). `owner: true` makes the criterion the owner's alone: only the owner's own answer counts. Write it only when the owner asks for a personal sign-off. A human check without the field draws a warning from `goal_validate` (never an error), so the choice is seen at review.

| `check.kind` | Fields | Passes when |
|---|---|---|
| `command` | `run` (required), `expect.exit` (default 0), `expect.stdout_contains`, `expect.stdout_regex`, `timeout` seconds (default 300), `runs` (1-10, all must pass), `live` (re-run by the host after turns that changed files) | every run meets every expectation; runs in the owner's login shell at the project root |
| `file` | `path`, `exists` (default true) | the path exists (or not) |
| `contains` | `path`, `text` or `regex` | the file contains it |
| `absent` | `pattern` (extended regex), `paths` | `git grep` finds no match (goal state excluded) |
| `diff` | `paths` (globs) | none changed since the run started |
| `verifier` | `ask` | the read-only verifier answers proven with quotes the host finds verbatim in the files |
| `human` | `ask`, `owner` (optional) | the owner approves it (`/goal approve C3`), or — unless `owner: true` — a decider CLEO accepted from outside the goal's lineage settles it through a recorded decision (`ocg approve`) |

## Workstreams (T169)

A goal can split its work across named workers. Each workstream maps to one CLEO
task under the goal's saga; the host sends a bounded brief over AgentMBX and
believes a return only when it carries the evidence atoms the task declared.

```yaml
cleo:
  tasks:
    - id: T169
      acs: {implemented: [AC1], testsPassed: [AC2]}
workstreams:
  - id: engine
    title: the engine work
    task: T169
    worker: builder@macbook
    done_when: T169 evidence is returned with atoms
    gates: [implemented, testsPassed]   # optional; defaults to the task link's gates
```

Rules: `id` is unique kebab-case; `task` is already declared in `cleo.tasks`;
`worker` is an explicit `agent@host` (a wildcard is rejected, because the named
address is the owner's consent to send outward); `done_when` says what the
worker must return. A return is accepted only with the atoms its gates need
(`commit:` + `files:` for `implemented`, `test-run:` for `testsPassed`, `tool:`
for `qaPassed`) and `satisfies:<task>#<ac>` for every AC the task declares;
prose-only is rejected by name and recorded. One `goal_status` shows each
workstream and the aggregate, and a workstream never creates a second goal.

## Standing launch directive (T297 AC6)

`autonomy.launch` lets this contract launch with no launch card, by citing an answer the **owner already gave**:

```yaml
autonomy:
  launch:
    decision: "D0123"                                                                      # the CLEO decision that holds the owner's answer
    question: "May the builder launch a goal that proves each published release without a launch card?"  # the exact question the owner answered
    option: "Yes"                                                                          # optional: the exact option the owner chose (default "Yes")
```

The directive is not a permission the author grants; it is an owner answer the author cites verbatim, and the engine re-proves it at every launch. `cleo ask show <decision>` must show that the owner answered exactly that `question` with exactly that `option`. The engine then asks its internal decider one question: does this contract continue the owner's directive without adding scope the owner did not ask for? That decider is held to at least the engine default threshold (0.75): a lower `decide_threshold` in a contract that carries `launch` is raised to the default for this check, with a `launch-threshold-clamped` line in the ledger. Only when both hold do `goal_prepare_launch` and `goal_start` start the run on the recommended option, with no launch card; the ledger records `launch-standing-directive`. Anything else is the ordinary launch review for the owner, with the reason in the ledger (`launch-directive-unproven`): an answer that is not proven, a decider that answers no or cannot decide, or a host session list the engine could not read whole.

Write this block only when the owner has actually answered that question, for work of this kind. Never paraphrase the question, never infer a decision id, and do not widen the contract beyond what the owner's answer covers: the decider judges the contract's title, outcome, scope, non-goals, criteria and invariants against the cited question. `decision` and `question` are required non-empty strings and `option`, when present, a non-empty string; any other key under `launch` is a validation error.

## Validator messages

Errors: wrong schema · bad or mismatched id · missing title / intent.verbatim / outcome · no non-goals · no criteria · no essential criterion · criterion id not `C<n>` · missing statement · missing or unknown check kind · missing kind fields (run, path, pattern, paths, ask, text|regex) · `owner` on a check that is not `kind: human`, or with a value other than the literal `true` · invalid regex · non-positive timeout · invariant with a non-host kind · duplicate ids · plan id not `S<n>` · unknown `proves`/`depends_on` · dependency cycle · bad budget values or unknown budget keys · bad autonomy / verification values · `decide_threshold` outside 0.5 (inclusive) to below 1 · `autonomy.launch` that is not a mapping, lacks `decision` or `question`, holds an empty or non-string `decision`, `question` or `option`, or carries another key (`autonomy.launch.<key>`) · invalid YAML (with a hint for unquoted `: `).

Warnings: title over 80 chars · outcome reads as an activity · vague words without a number (outcome and statements) · no host-checkable essential criterion · a `kind: human` check without `owner` (`criteria[N].check.owner`: the criterion is routine; `goal_validate` shows it, the contract still parses and its lock is unchanged).
