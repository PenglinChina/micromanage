# micromanage · requirement gate

**Languages**: [English](README.en.md) · [简体中文](README.md) · [日本語](README.ja.md)

> Before the AI touches anything, turn "is the requirement clear enough?" into a **stateful, verifiable, enforceable** process.
> It governs the AI, not you.

```bash
mm init "make the login page look better" --type ui-change
# ... recon, questions, ledger entries ...
mm check     # 0 = ledger closed, 2 = blockers remain
mm confirm   # prints the three options (does not sign)
mm confirm --choose 1   # after the user chooses: sign, and the gate opens (records "user" in a real TTY)
```

> The CLI's own output (deny text, confirm prompts) is currently in Chinese; output samples below are translated for readability.

> **Current status**: the DSH (DeepSeek Harness) plugin has been verified on a live install (plugin installed and enabled, gate denials / releases / post-execute notices / skill injection all exercised in real sessions; 74/74 tests pass). The Claude Code adapter is covered only by script-level contract tests and **has not been run in a real Claude Code session**. See [Portability](#portability).

## What it solves

Models fill in blanks when information is missing — and they fill them convincingly. You usually can't see the decision they made for you until the code is already written.

This tool turns "the requirement is not clear enough" from a feeling into a state that can be checked in seconds: every undecided point must land in the ledger (answered / assumed / not applicable), and while the ledger is open, write operations are denied.

## What it is not

- **Not a questionnaire.** The coverage domains are fixed (the few things every task must answer), but the questions are generated dynamically.
- **Not a requirements-template generator.** It doesn't produce a "standard document"; it produces a ledger where you can see **who said what**.
- **It does not guarantee the requirement is semantically clear.** It guarantees the ledger closes, provenance is traceable, and decisions are visible. The rest is up to a fresh reader's review and your sign-off.

## Three core judgments

**1. Exhaust states, not questions.**
Every coverage domain must reach a terminal state, but only questions whose answer would change what gets built are worth asking. What wasn't asked is not lost: it becomes either a **reasoned assumption** or an **unknown with an impact label**. So "thorough" lives in the ledger, not in conversation length.

**2. Termination must be externally anchored.**
A model deciding "that's enough" is self-grading. Three anchors: a deterministic structural check (`mm check`), a rendered document (three-part, readable by a third party), and human sign-off. Remove any layer and the guarantee weakens.

**3. Guarantees must be graded.**
What is mechanically checkable is "is the ledger closed", not "is the requirement good". The tool says this everywhere.

## Workflow

```
mm init           open a task; seed coverage domains by task type
   ↓
recon (read code/files)   mm evidence add   — never ask what you can answer yourself
   ↓
close coverage domains    mm terrain set / na
   ↓
question loop             mm ask → ask one → mm answer → may open a new unknown
   ↓
mm check          0 before you continue
   ↓
mm render          three-part design doc (what you want / what I saw / what I decided)
   ↓
mm confirm         print the three options (does not sign)
mm confirm --choose 1|2|3 [--attest agent]   sign: user in a TTY, agent when attested
   ↓
start work        only now are writes allowed
```

**Information-complete tasks** ("make the icon cornflower blue") need zero questions: recon, mark irrelevant domains `na` in one batch, `check` passes (as long as "things I decided for you" stays at 1 — with zero user answers R6 grants exactly one; a second one means you must go ask a question). But under `strict` policy you **still sign once** — policy governs "someone approves every start", not "every task gets interrogated". Being able to say "no questions needed" is also a capability; otherwise the tool is a nagger.

## Policy ladder

By default **every task is signed off**. At sign-off time the user also hands over "do we keep doing this" — and the CLI **forces** the choice rather than merely documenting it:

```bash
$ mm confirm
Ledger closed: 5/5 domains · 0 open unknowns · 0 things I decided for you.

Before signing, let the user choose — do not choose for them:
  1. Start                         —— keep asking for confirmation every time (default)
  2. Start, and auto-approve by risk from now on —— from the next task: only high-risk decisions are brought to the user
  3. Start, fully automatic from now on —— from the next task: no more signing, only the ledger
```

Bare `mm confirm` **exits 2 and does not sign**; only `--choose 1|2|3` completes it. The gate's deny text carries the same three options, so a model that never read the protocol still can't avoid "let the user choose".

**When auto-approving, `na` critical domains are surfaced once**: `auto` (or `graded` with no high-risk items) has no sign-off step, so the plugin pushes a notice into context after the first write, asking the model to tell you about it — otherwise "a critical domain was declared not applicable" would never be seen.

**Who signed is recorded**: running in a real TTY records `by: user`; an agent's shell is not a TTY, so `--choose` is rejected and the agent must explicitly pass `--attest agent`, recording `by: agent`. This is not a security boundary (a PTY can be faked); its purpose is to **downgrade "forged user signature" to "explicit proxy signing"** — it may fool the gate, but not the ledger.

| Action | Takes effect | Afterwards |
|---|---|---|
| Start | immediately | keep the current policy (default `strict`) |
| Start, auto-approve by risk | **from the next task** | `graded`: only high-risk decisions require sign-off |
| Start, fully automatic | **from the next task** | `auto`: no sign-off, only the ledger |

Three deliberate design decisions:

1. **"From now on" = from the next task.** It does not retroactively change the current task.
2. **Policy changes are never silent**: every downgrade goes into `policy_history` and is shown by `mm status` and at the top of the rendered document.
3. **Reversible**: `mm policy --set strict` takes effect immediately.

## Four layers and guarantee boundaries

| Layer | Implementation | Guarantees | Does not guarantee |
|---|---|---|---|
| ① Instruction | [`skills/micromanage/SKILL.md`](skills/micromanage/SKILL.md) | the model knows how to ask | that it will obey |
| ② Measurement | [`src/readiness.js`](src/readiness.js) + `mm check` | same input, same output; offline; zero dependencies | semantic correctness |
| ③ Feedback | adapter post-execute | bypassed writes are called out | that the model will fix them |
| ④ Gate | DSH `tools/pre-execute` / CC `PreToolUse` | it really blocks | writes that bypass the tool (e.g. scripts writing files) |

**Criteria** (all mechanically checkable):

| Rule | Content |
|---|---|
| R1 | Every coverage domain reaches a terminal state; `na` requires a reason |
| R2 | No blocking unknown remains open |
| R3 | Assumptions must have reasons; `high` impact triggers sign-off. Note: R3 is design-first; the code does not yet enforce it as a blocking rule |
| R4 | Non-empty goal, and at least one recon record (or an explicit "why no recon") |
| R5 | Every evidence path actually exists |
| R6 | "Things I decided for you" cannot greatly outnumber "things you answered": assumptions ≤ `max(1, 2 × domains answered by the user)` |
| R7 | Once an assumption exists, critical domains (default `what` + `scope`) must come from user answers; `na` ones are skipped but named at sign-off |

Sign-off is **not** part of the criteria — `check` only answers "is the ledger closed"; whether to sign is the gate's job per policy. Mixing them would turn "ledger not closed" and "you didn't nod" into the same error message, and the user wouldn't know what to fix.

R7 probes "critical domains were never asked", complementing R6: R6 counts ratios (easy to game by merging entries), R7 only looks at whether those few listed domains were actually answered by the user. The list lives in `config.required_user_domains`; set it to `[]` to disable.

Two exceptions worth knowing:

- **`na` is not impersonation**: when a critical domain is declared not applicable (with a mandatory reason), R7 lets it pass, but `mm confirm` and the rendered document name them explicitly — forced visibility instead of disappearance.
- **`--via paraphrase` does not satisfy R7**: that's the model paraphrasing the user's words, not an answer. To pass you must use `mm ask` + `mm answer`, leaving a "question → answer" pair in the ledger.

R6 probes "asked too little": it doesn't count questions (padding questions could fool a counter), only the **ratio of human voice to assumptions**. Both limits live in `.micromanage/config.json` under `budget`: `max_assumptions_per_answer` (default 2) and `max_assumptions_when_no_answer` (default 1, preserving the fast path for information-complete small tasks).

## Portability

Host capabilities differ, so we grade them and **state the downgrade**:

| Level | Host capability | Provides |
|---|---|---|
| L0 | conversation only | protocol text only |
| L1 | file read/write + shell | CLI + persistent ledger (gate by self-discipline) |
| L2 | skill discovery/loading | protocol loaded on demand |
| L3 | pre-tool hook | mechanism-level gate |
| L4 | session-start injection | protocol always present |

**Current verification status** (as of 2026-12-12, honest version):

| Host | Shape | Status |
|---|---|---|
| DSH (DeepSeek Harness) | in-process plugin (`index.js` + `cordis.patch.yml`) | **verified on a live install**: installed and enabled in a real profile; gate denials / releases after the ledger closed / post-execute notices / skill injection exercised in real sessions; real projects have run tasks (archived) |
| Claude Code | shell hooks (`.claude-plugin/` + `hooks/`) | **not run in a real session**: hook scripts were spawned directly by tests (SessionStart injection, PreToolUse deny/allow); no transcript from a real Claude Code session |
| Other | — | CLI only, L1/L2 |

**DSH live-test record (2026-12)**:

- Plugin installed and enabled in a real profile; `SKILL.md` appears in the skill catalog and loads on demand
- With the ledger open, writes are denied by pre-execute; deny text is single-sourced with the CLI (`readiness.denyReason`)
- After the ledger closes, writes pass; `na` / auto-approve notices are pushed once per task, de-duplicated
- A real workspace ran 7 tasks (all archived); `mm stats` has data
- `node tests/run.mjs`: **74/74 pass**

**Not done**: Claude Code has only script-level contract tests and has never run in a real Claude Code session. Until it's verified live, do not treat "supports Claude Code" as a conclusion.

When porting to a new host there is exactly one acceptance criterion: **in a new session, send a vague task and a question must appear before the first write**. A host without a transcript does not count as supported.

## One project, one ledger

`mm` walks up from the current directory looking for `.micromanage/` and attaches to that project — **it does not create a second ledger in a subdirectory**. So if your tool repo lives inside a workspace that already has a ledger (e.g. `F:/MyProject`), running `mm init` in a subdirectory records into the parent ledger, not a new one. That is a direct consequence of "a project is the directory where its `.micromanage` lives".

**Concurrency**: every write command takes a short lock first (stored in the system temp directory, not in the repo). When two commands collide, the later one refuses:

```
Another process is writing this ledger (pid 1234, …).
If it has really stopped, take over with --break-lock; otherwise wait — concurrent writes would overwrite the ledger.
```

**What it is and isn't**: this is **command-level mutual exclusion** — it prevents two commands from interleaving writes to the same `state.json`, and prevents a stuck process from leaving the ledger half-written. **It is not a session lock**: the lock is released when the command ends, so "two sessions taking turns running commands" is not prevented. Real multi-session protection would need a reliable session identity, which we don't have.

Taking over the lock uses `--break-lock`; `--force` means "overwrite the active task". The two are deliberately separate.

## Statistics

```bash
mm stats          # human-readable
mm stats --json   # machine-readable
```

Aggregates all archived tasks + the current one: average questions, average assumptions, override rate, sign-off channel (user / agent proxy / unsigned), policy distribution, and per-task duration. **This is the only evidence we can produce for "does it actually help"** — without it, every claim about productivity is inference.

## Honest boundaries

- **It cannot prove the requirement is semantically "clear".** A ledger can be filled in without being understood — R5 makes evidence point at real files, and a fresh reader's review plus sign-off are the backstop.
- **It cannot stop writes that bypass the tool.** Claude Code only intercepts `Write|Edit|MultiEdit|NotebookEdit`; writing files via bash slips through. On the DSH side there is a post-execute notice, but it is only a notice.
- **Coverage classifications may be incomplete.** New domains will be missed; `terrain add` can patch them, and review is the backstop.
- **No active task means no block.** Otherwise changing one line would require opening a task, and the tool would get uninstalled. The protocol is responsible for running `mm init` first on real tasks.
- **On engine failure: fail-open + loud**, never fail-closed — a gate must not lock the user out because of its own bug.

## Install

**CLI (any environment)**

```bash
cd micromanage
npm link          # afterwards `mm` is available
# or: node src/cli.js ...
```

**DSH**

Plugins page → Add plugin → select this directory; or `plugin_manager`'s `install_bundle` (target = absolute path of this directory).
Configuration in [`cordis.patch.yml`](cordis.patch.yml); `gate: true` is the default.

**Claude Code**

```bash
claude --plugin-dir /path/to/micromanage
```

`skills/` is discovered automatically; `hooks/hooks.json` declares SessionStart injection and PreToolUse interception.

## Command reference

```
mm init "<goal>" [--type ...] [--private]   open a task and seed coverage domains
mm status [--json]                          show the ledger and the next step
mm next [--json]                            what to do next (incl. fixes for R4–R7 blockers)

mm evidence add <path> "<fact>"             record recon findings
mm evidence none --reason "<why>"           explain why recon isn't possible
mm terrain list | add | set | na            maintain coverage domains

mm ask <domain> "<question>" --impact high  register an unknown (then ask one at a time)
mm answer <uid> "<answer>"                  record the user's answer
mm assume "<content>" --why "<reason>" [--resolve u1]
mm drop <uid> --reason "<why>"              give up asking (reason recorded)

mm check [--json|--gate]                    0 = may start / 2 = blocked / 1 = error
mm render [--out file]                      three-part design document
mm confirm                                  list the three options (no signing, exit 2)
mm confirm --choose 1|2|3                   sign and start (1 keep / 2 graded / 3 auto)
mm policy [--set strict|graded|auto]        show/change policy
mm override --reason "<why>" [--attest agent] [--throwaway]
                                            skip the gate (also needs a TTY or proxy signing)
mm close [--abort]                          archive
mm reopen <seq|id> [--force]                bring an archived task back to active
mm stats [--json]                           ledger statistics (questions/assumptions/override/sign-off)
mm doctor                                   self-check
```

The ledger lives in `.micromanage/` and **goes into git with the code by default**: when the requirement changes, the ledger changes with it — reviewable and traceable.
With `--private`, the ledger is written into `.git/info/exclude` (still inside the project).

## Development

```bash
npm test     # 74 tests: criteria, state machine, CLI, DSH adapter contract, Claude Code hook contract
```

- [DESIGN.en.md](DESIGN.en.md): design and trade-offs
- [src/readiness.js](src/readiness.js): the criteria (the single source of judgment)
- [skills/micromanage/SKILL.md](skills/micromanage/SKILL.md): the questioning protocol (currently Chinese)

## License

MIT
