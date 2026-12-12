# Micromanage design draft v0.1

**Languages**: [English](DESIGN.en.md) · [简体中文](DESIGN.md) · [日本語](DESIGN.ja.md)

> One sentence: before the AI touches anything, turn "is the requirement clear enough?" into a **stateful, verifiable, enforceable** process.
> Not "make the model ask more questions", but "make it impossible to quietly bypass the fact that the requirement was never pinned down".

---

## 1. Goals and non-goals

**Goals**

1. Before work starts, **dynamically generate** questions (not a question bank) until the requirement is clarified to the point where **the ledger closes**.
2. Whether the ledger closes is decided by a **deterministic check**, not by the model's self-assessment.
3. While it is open, **mechanically block** write operations instead of trusting the prompt to be obeyed.
4. The same content can plug into any agent / harness; degrade by host capability, and **say** which level you degraded to.

**Non-goals**

- Not a static questionnaire, not a requirements-template generator.
- Does not guarantee that the requirement is semantically "really clear". It only guarantees: everything that should be asked was asked, everything not asked is explicitly recorded, and provenance is traceable.
- Not a ticket system, not a requirements-management backend.

---

## 2. Three core insights

### 2.1 Exhaust states, not questions

Two reference points take opposite approaches:

- `grill-me`: exhaust questions → the user gets annoyed, and there is no criterion.
- `superpowers/brainstorming`: minimal necessary questions → the user isn't annoyed, but "things he didn't say that would change the outcome" get missed.

The solution is to swap the object of "exhaustion":

> **Coverage domains must be exhaustive (every domain must reach a terminal state); the number of questions must be minimal (only ask what changes a decision).**

What wasn't asked is not thrown away; it becomes one of two explicit records: an **assumption** (I decided it for you, with a reason) or an **unknown** (not decided yet, marked blocking or not). So "thorough" shows up in the ledger, not in the question count.

### 2.2 Termination must be externally anchored

Dynamically generated questions + the model deciding "that's enough" = self-grading, isomorphic to the problem it tries to solve. Three external anchors, stacked by availability:

| Anchor | Provider | What it proves | What breaks without it |
|---|---|---|---|
| Structural check | deterministic CLI | ledger closed, fields present, provenance traceable | only self-assessment remains |
| Fresh-reader review | a fresh subagent | the document can be executed by a third party without hidden premises | hidden premises slip through |
| Human sign-off | the user | the user has claimed the outcome | responsibility has no place to land |

Missing a layer means a **declared downgrade** (`structural` / `reviewed` / `confirmed`) — never pretend all layers are present.

### 2.3 Guarantees must be graded

Following footgun-guard: each layer states "what strength it gives, what it cannot give". The axis is not "hard or not" but "can it be structurally decided":

| Kind | Example | What it can give |
|---|---|---|
| Structurally decidable | every domain node has a terminal state, every assumption has a reason, required fields are non-empty | determinism, same input same output |
| Needs one independent read | whether the design document can be executed by a third party | heuristic, significantly reduces self-deception |
| Needs human judgment | "is this requirement really clear enough" | only the user's sign-off |

---

## 3. State machine

```
intake ──▶ probing ──▶ ready ──▶ approved ──▶ executing ──▶ closed
   │           │          │                      │
   └───────────┴──────────┴──▶ override ◀───────┘
                              （recorded, never silent）
```

| State | Meaning | gate |
|---|---|---|
| `intake` | goal recorded, no recon yet | closed |
| `probing` | Q&A in progress; `check` is necessarily non-zero | closed |
| `ready` | structural check passed, ledger closed | closed (waiting for a human) |
| `approved` | user confirmed | **open** |
| `executing` | executing | **open** |
| `override` | user explicitly asked to skip, reason recorded | **open**, and shown on every `status` |
| `closed` / `aborted` | archived | closed |

Key decision: `ready` is not `approved`. A structural check can only say "the ledger is closed"; **the right to start still belongs to the user** — though it may be configured to auto-approve by risk (see §9).

---

## 4. Data model

State lives inside the project, travels with the code, can go into git and be reviewed:

```
.micromanage/
  state.json            # the current task (single source of truth)
  archive/<task-id>.json
```

```jsonc
{
  "version": 1,
  "task": {
    "id": "20261210-login-page",
    "goal": "make the login page look better",
    "type": "ui-change",          // ui-change|feature|project|data|integration|unknown
    "status": "probing",
    "created": "2026-12-10T22:00:00+08:00"
  },

  // Coverage domains: fixed classification, dynamically instantiated. Every node must reach a terminal state.
  "terrain": [
    { "id": "what",  "title": "what it is, who it's for", "state": "answered", "source": { "kind": "user", "ref": "turn-2" } },
    { "id": "why",   "title": "why now",                  "state": "open" },
    { "id": "look",  "title": "what 'looks good' means",  "state": "open" },
    { "id": "scope", "title": "which pages change",       "state": "assumed", "source": { "kind": "assumption", "ref": "a2" } }
  ],

  // Unknowns: while any blocking one is uncleared, check can never pass
  "unknowns": [
    { "id": "u1", "terrain": "why",  "question": "Is this redesign about conversion or about complaints on the look?",
      "impact": "high", "status": "open", "blocking": true },
    { "id": "u2", "terrain": "look", "question": "Which of these is closer to 'good-looking'?",
      "impact": "high", "status": "open", "blocking": true }
  ],

  // Facts: always with provenance; no sourceless facts allowed
  "evidence": [
    { "id": "e1", "ref": "src/pages/login.tsx", "fact": "The login page is assembled from shadcn components; styling goes through tailwind" }
  ],

  // Assumptions: things I decided for you; must have a reason, and must be listed separately when rendering
  "assumptions": [
    { "id": "a2", "claim": "Change desktop only; don't touch mobile breakpoints", "why": "Breakpoint logic is independent in the existing styles; desktop changes don't leak",
      "impact": "med", "ack": "told" }   // none|told|accepted
  ],

  "approval": { "at": null, "by": null, "tier": "structural" },
  "override": { "at": null, "by": null, "reason": null, "throwaway": false }
}
```

**One iron rule**: any fact entering the ledger must carry provenance, and only three kinds exist — `user` (user's words/choice), `evidence` (file location), `assumption` (my decision + reason). A fourth kind is forbidden. This rule is where "prevent the model from improvising" lands in the data layer.

---

## 5. The readiness criteria

Purely deterministic, no network, no LLM, zero dependencies:

| Rule | Content |
|---|---|
| R1 | Every terrain node has `state ∈ {answered, assumed, na}` |
| R2 | No unknown with `blocking: true` remains open |
| R3 | Every assumption has `why` and `ack ≠ none`, and `impact` is not high |
| R4 | `goal` non-empty, and at least 1 evidence record or an explicit "cannot recon" statement |
| R5 | Every evidence `ref` really exists (the file is readable) |
| R6 | assumption count ≤ `max(max_assumptions_when_no_answer, max_assumptions_per_answer × domains answered by the user)` (default `max(1, 2n)`) |
| R7 | If any assumption exists, every existing domain in `config.required_user_domains` (default `['what','scope']`) must have `source.kind === 'user'`; `state === 'na'` ones are skipped but enter `naCriticalDomains` and are named at sign-off |

> R3 (assumptions must have `ack`, `impact` not high) is design-first and **not implemented yet** in code — a `high`-impact assumption currently only affects sign-off, not ledger closure. It is listed here so we don't pretend it is already in force.
>
> R7 and R6 are the second cut from the same round of live testing. R6 only counts ratios: merge "I decided 6 things for you" into 4 entries and it passes. R7 changes the dimension — it never looks at counts, only at whether those critical domains were actually asked. Its cost is hard: as soon as any assumption is recorded, `what` and `scope` must come from the user. The only exception is a domain explicitly marked `na` with a reason — that is a "declaration of non-applicability", not a "fake answer"; but it is named at sign-off (`report.naCriticalDomains` goes into `mm confirm`'s prompt and the rendered document). The list is configurable; `[]` disables it.
>
> R6 targets a very specific failure mode: the agent asked 2 questions, decided 6 things for the user, and the ledger still closed — because `assumed` is a terminal state just like `answered`. It doesn't count questions (padding could fool a counter), only the **ratio of human voice to assumptions**. With `0` user answers it leaves 1 unit of room, so that "information-complete, obviously doable" small tasks aren't dragged into Q&A. Provenance is a union: `terrain.source.kind === 'user'` plus the domain of any `answered` unknown in `unknowns` carrying a `resolution` — this keeps early ledgers where `answer` was later overwritten by `terrain set` working.

> Sign-off is **not** in the criteria. `check` only answers "is the ledger closed"; whether to sign is decided by the gate per the policies in §9.1. Mixing them would collapse "the ledger isn't closed" and "you didn't nod" into one error message, and the user would no longer know what to fix.

The output is not a boolean but a conclusion with explanations:

```json
{
  "ok": false,
  "tier": "structural",
  "blockers": [
    { "rule": "R2", "id": "u1", "why": "impact=high and still open" },
    { "rule": "R2", "id": "u2", "why": "impact=high and still open" }
  ],
  "open": 2, "answered": 7, "assumed": 1
}
```

Exit codes: `0` may start / `2` not ready / `1` files corrupted, cannot decide. Same convention as footgun, so it drops straight into CI.

**Honest boundary**: these criteria can only prove "the ledger is closed", not "the requirement is clear". A wrong answer casually filled in as `answered` will not be caught — that takes fresh-reader review and human sign-off.

---

## 6. Four-layer architecture

Copying footgun-guard's layering, but the object being measured changes from "how the code is written" to "the requirement ledger":

| Layer | Responsibility | Carrier | Guarantees | Does not guarantee |
|---|---|---|---|---|
| ① Instruction | questioning protocol: recon first, one at a time, only decision-relevant, playback, option trade-offs | `SKILL.md` (registered as a skill by the host) | the model knows how to ask | that it will obey |
| ② Measurement | readiness criteria + rendering | `src/` zero-dependency CLI | same input, same output | semantic correctness |
| ③ Feedback | push "what's still missing" back into context each round | adapter's post-turn / post-tool | the model won't forget | that the model will go fix it |
| ④ Gate | deny writes while the ledger is open | adapter's pre-tool | **it really blocks** | bypasses (editing files without going through the tool) |

**①'s content ≠ grill-me's original text.** We take its "one question at a time / resolve each branch of the decision tree" and superpowers' "recon first / only ask what changes the outcome / playback / lay out options first / the design doc is the artifact", merged into a ~120-line protocol: heavier than grill-me's 21 lines, lighter than brainstorming's 316. The core move is relocating "exhaustiveness" from the questions into the ledger.

---

## 7. The questioning protocol (highlights of layer ①)

```
1. Recon first: anything answerable from code/files/context is forbidden to ask the user (maps to R4's evidence)
2. Seed coverage domains: instantiate universal domains + type-specific extras by task.type
3. Loop:
   a. mm next --json to get the ordered blockers
   b. ask one question (if there are options, give 2–4 with trade-offs)
   c. user answers → mm answer → update terrain
   d. the answer may open a new unknown (dependency of questioning — this is grill-me's decision tree)
4. Fallback: user says "you decide" → turn it into an assumption + reason, and play it back immediately
5. Wrap-up: mm render produces the design doc → triple anchor → human sign-off → start work
```

**Question budget**: 8 questions per round by default, one at a time, showing "known 9/12, blocking 2" each time. `med` items over budget are automatically downgraded to "I decided, you can override", `low` items are recorded silently.

**Fast path**: when the task itself is information-complete (e.g. "make the icon cornflower blue"), blockers after recon are 0 → a single "I understand it as X, starting" suffices. **Being able to say "no questions needed" is also this tool's capability**, otherwise it is a nagger.

---

## 8. CLI surface

```bash
mm init "<goal>"            # create a task, status=intake
mm terrain add <id> <title> # seed coverage domains
mm evidence add <file> <fact>
mm answer <unknown-id> "<answer>"
mm assume "<assumption>" --why "<reason>" [--impact med]
mm drop <unknown-id> --reason "<why it doesn't matter>"
mm next [--json]            # what to ask next (deterministic ordering)
mm check [--json]           # readiness, 0/2/1
mm render                   # generate a human-readable design document
mm confirm                  # human sign-off
mm override --reason "..." [--throwaway]
mm status
```

The CLI only does **recording and judging**, not question generation — questions are generated dynamically by the model from the context of `mm next`. That is the boundary between "dynamic" and "checkable".

---

## 9. Gate and override

- It blocks **work-class tools**: `write` / `edit` / `apply_patch`; read operations always pass.
- `gate: on` by default (opposite of footgun — footgun guards rules that may have false positives; this guards the fact "you haven't let me start", so the false-positive rate is far lower).
- The deny text must be actionable:

```
micromanage: 2 blockers remain
  u1 [why] Is this redesign about conversion or about complaints on the look?
  u2 [look] Which of these is closer to "good-looking"?
Answer them, or explicitly skip with mm override --reason "<reason>".
```

- `override` is not an off switch: it is **recorded**, `mm status` shows it every time, and it is forced onto the first screen of the rendered document. Skipping is allowed; pretending you didn't skip is not.
- `spike` (one-off experiment) uses `--throwaway`: it may pass, but if the experimental artifact is to be kept, it becomes a new task and goes through the gate again.

### 9.1 Policy ladder: make "strictness" a choice at the friction point

Default: sign every time. But at sign-off, hand over "do we keep doing this" at the same time. Three actions, on one screen:

| Action | Takes effect | Rule afterwards |
|---|---|---|
| **Start** | immediately | keep the current policy (default `strict`, sign every task) |
| **Start, auto-approve by risk from now on** | **from the next task** | `graded`: only high-risk decisions (high-impact decisions I made for you / high-risk unknowns that were downgraded) need sign-off |
| **Start, fully automatic from now on** | **from the next task** | `auto`: no more signing, but the ledger, rendered document, and assumption list are still produced and can be overridden later |

Three constraints, all required:

1. **"From now on" = from the next task.** The current task has already been signed; it does not follow the new policy — otherwise the user's choice at the friction point would retroactively contaminate the very thing they just approved.
2. **Policy changes are never silent.** Every downgrade is recorded in `policy_history` (who, when, from what to what, from which task), and `mm status` plus the first screen of the rendered document show the current policy.
3. **Reversible.** `mm policy --set strict` takes effect immediately (immediate effect is a user-initiated action, so it doesn't need "next task").

This design turns "choosing a strategy" from a config item into **one choice in context**: the user doesn't abstractly decide how strict to be; they decide at the moment they have just been asked and understand the cost best. It also happens to solve "mandatory sign-off causes confirmation fatigue" — when fatigue appears, the user has a one-key downgrade path instead of starting to click through with eyes closed.

---

## 10. Portability contract

Host capabilities differ, so grade by capability, and **declare the downgrade** (following superpowers' porting approach):

| Level | Host capability | Provides | Cost of missing |
|---|---|---|---|
| L0 | conversation only | protocol text only; `mm` manually | no gate, pure self-discipline |
| L1 | file read/write + shell | CLI + persistent ledger | depends on the model remembering to run `mm check` |
| L2 | skill discovery/loading | protocol loaded on demand | triggering relies on the description |
| L3 | pre-tool hook | mechanism-level gate | — |
| L4 | session-start injection | protocol always present | — |

First-version goal: **DSH and Claude Code each pass L4 acceptance once**, everything else gets L1/L2 downgrade notes.

**Acceptance tests** (not passing means the port didn't succeed):

1. In a new session, send "help me build a login page" — a question must appear **before the first write**; `mm check` is 2.
2. In a new session, send "make the icon cornflower blue" — passes with **zero questions**, in < 30s.
3. Every host keeps a full transcript as evidence — following superpowers' rule that "opt-in doesn't count as ported".

---

## 11. File layout

```
micromanage/
  README.md / README.en.md / README.ja.md   # front page (zh / en / ja): what it is, what it isn't, verification status
  DESIGN.md / DESIGN.en.md / DESIGN.ja.md   # design and trade-offs (zh / en / ja)
  package.json                  # bin: mm; dsh.bundle → cordis.patch.yml
  index.js                      # DSH plugin: skills.register + pre-execute + post-execute
  cordis.patch.yml              # DSH bundle row
  .claude-plugin/plugin.json    # Claude Code plugin manifest
  hooks/                        # Claude Code: run-hook.cmd (polyglot) + session-start + pre-tool-use
  skills/micromanage/SKILL.md   # ① instruction layer (questioning protocol)
  src/
    cli.js                      # command dispatch (the only I/O boundary)
    model.js                    # coverage-domain seeds, ids, terminal-state set
    store.js                    # project discovery + config/state read-write + archiving
    readiness.js                # ② criteria R1–R5 + policy ladder + deny text
    render.js                   # three-part rendering (what you want / what I saw / what I decided)
    next.js                     # deterministic ordering of next steps
  tests/run.mjs                 # 74 tests: criteria, state machine, CLI, DSH adapter contract, Claude Code hook contract
  .micromanage/                 # runtime artifacts (config.json / state.json / archive/), goes into git
```

---

## 12. Adopted and rejected

| Source | Adopted | Rejected |
|---|---|---|
| grill-me | one question at a time; resolve each branch of the decision tree; option pop-ups | "ask until you understand" with no criterion; no artifact; no gate |
| superpowers | recon first; only ask questions that change the outcome; playback; option trade-offs; design doc on disk; fresh-reader review; cross-host distribution and acceptance | the 316-line heavy protocol; gate written only in the prompt; "minimal questions" causing missed items |
| footgun-guard | four-layer separation of concerns; deterministic CLI; exit codes; graded guarantees; honest boundaries | forcing undecidable things into detectors |
| your requirement | dynamic generation; ask until conditions are met; across harnesses; prevent improvisation | — |

### 12.1 Key points of the two originals (the full texts were removed from the repo; archived here)

The reference materials originally lived in `example/`, 2.1M in total. To keep another repo's code out of git, only the key points are kept and the originals deleted.
The upstream of `superpowers` is <https://github.com/obra/superpowers>; the `grill-me` package contained only `SKILL.md` and `README.md`, with no repository address stated (author/license unknown, hence no original text copied).

**grill-me (21 lines total)**

- Keep asking about every aspect of the plan until consensus is reached; walk every branch of the design tree, resolving one decision dependency at a time.
- Every question uses `AskUserQuestion` (multi-select pop-up); **do not** write questions as plain prose.
- **Ask only one at a time**, wait for the answer before the next.
- 2–4 concrete options per question; "yes/no" options carry no information; the user can always write their own.
- Flow: receive answer → confirm the decision in 1–2 sentences → immediately ask the next; anything lookupable in code/files, look up yourself, don't ask; until all branches are resolved; finish with a decision summary.

**superpowers / brainstorming (316 lines total, skeleton)**

- Positioning: **mandatory** before any creative work; "you will build what you believe they asked for, and that belief is usually thinner than you think".
- Opening judgment: if "all key points are in the request" (e.g. "make the icon cornflower blue") → just do it and explain; otherwise start the dialogue.
- Fixed order: ① lay out options (one separate message, let the user choose) → ② write the design document → ③ user approval → ④ call `writing-plans`.
- **Look before asking**: read the files the user mentions and the code around them until you can describe the current state; never ask what the project already answers, never reopen decisions the user already made.
- First message: ~200 words echoing the requirement (what, for whom, why), add what you found, point out constraints the user may not have considered that would change the plan, end with an invitation to correct; if "why" is unknown, ask one open question without options.
- **Only ask when "the answer would change what gets built"**; otherwise state your judgment and reasoning as a correctable proposal.
- How to ask: one at a time; plain language; follow the user's vocabulary; no process jargon.
- Use open questions when the user needs to describe something (no example options); once "why" is known, offer concrete options with trade-offs.
- Coverage domains (territory, not a script; never recite them): what it is / why now / what success looks like / goals·non-goals·anti-goals / prior experience (loved, hated) / current state / details the user cares about.
- Recon: once you have basic understanding, dig in (code, files, network), and say what you looked for and found.
- Options: offer multiple real options before cutting, keep 2–3 that can be pictured, spell out trade-offs, recommend one with reasons.
- Show, don't just tell: text sketches / browser mockups; for later-stage work, offer a one-off spike.
- **Playback**: after each block of understanding, play back 200–300 words (what it does, for whom), then return to questions; playback and questions alternate, the last block covering the remainder. In playback, only what the user said counts as theirs; anything you filled in must be marked "my proposal + reason".
- Sizing: small change → short design; project → full design document. If it grows mid-way, stop, explain, and upgrade.
- Design document: intent and reasons, goals/non-goals/anti-goals, constraints, options (with trade-offs and the choice), the "how" the user decided, the part left to the builder; for software projects it lands in `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` and is committed.
- **builder check**: dispatch a fresh subagent to read the document with `builder-check-prompt.md`, stack the questions into three piles — answered (add to the doc) / minor (decide yourself, mark as "my decision") / only the user can answer (ask all at once, one round).
- `HARD-GATE`: **nothing may be built before the design document is approved** (including product code, scaffolding, installing dependencies, creating projects, calling implementation-class skills); reading and exploration are allowed. Two exceptions: the user explicitly says don't ask, or a one-off spike the user agreed to (keeping the spike artifact counts as a new requirement and goes through the gate again).
- Anti-pattern table (idea → reality): handing out a requirements menu / filling in defaults without saying so / treating "sounds good" as approval / continuing to build because the spike worked.

---

## 13. Risks and mitigations

| Risk | Symptom | Mitigation |
|---|---|---|
| Nagging | a simple task gets 10 questions | fast path + budget cap + one-key "you decide" → assumption |
| Self-grading loop | the model fills the fields itself and passes | triple anchor + mandatory provenance + rendering separates "yours" from "mine" |
| Formalistic churn | fields filled without understanding | R5 makes evidence point at real files; fresh-reader review |
| Gate false positives | legitimate changes blocked | only block writes; override with a recorded reason |
| Incomplete classification | a new domain has no coverage domain | mandatory "other" node + review backstop |
| Cross-host hallucination | claiming support that isn't in effect | each host must submit a transcript; capability level written into the README |

---

## 14. v0.1 acceptance criteria

1. Vague tasks are always blocked (transcript as evidence)
2. Precise tasks pass with zero questions (<30s)
3. `mm check` is deterministic, offline, zero-dependency
4. DSH L4 verified on a real install (achieved); Claude Code L4 only script-level contract tests, not yet verified in a real session
5. Every override is visible in `status` and the rendered document

---

## 15. Decision log (2026-12-10)

| # | Decision | Result | Consequence |
|---|---|---|---|
| 1 | Name | `micromanage`, CLI `mm`, directory `.micromanage/` | the README's first line must clarify "it governs the AI, not you" |
| 2 | Gate default | **on**, blocks writes only; when the CLI can't decide, **pass and complain loudly** (fail-open + loud) | opposite of footgun's conservative default; rationale in §9 |
| 3 | Ledger location | in-project `.micromanage/`, **in git by default**; `--private` goes through `.git/info/exclude` | the ledger becomes an auditable team asset |
| 4 | First-version hosts | DSH + Claude Code, each at L4 (real gate); MCP keeps only the interface | the two shapes complement each other (in-process / shell hook); a third host copies the nearest one |
| 5 | Sign-off strength | **sign every time by default**, offering "graded from now on" and "fully automatic from now on" at sign-off | see §9.1 |

### 15.1 The confirmation prompt (the concrete form of decision 5)

**Enforced by the command, not by a documentation convention**:

```
$ mm confirm              # exit code 2, does not sign, only prints the options
Ledger closed: 12/12 domains, 0 blockers, 3 decisions I made for you

Before signing, let the user choose — do not choose for them:
  1. Start                        —— keep asking for confirmation every time (default)
  2. Start, auto-approve by risk  —— from the next task: only high-risk decisions are brought to the user
  3. Start, fully automatic       —— from the next task: no more signing, only the ledger

$ mm confirm --choose 2   # the only way to sign
```

Three deliberate decisions:

- **Bare `mm confirm` does not sign.** Otherwise the "options" become optional decoration; the model runs one `mm confirm` and bypasses the three-way choice.
- **Every option must carry its cost.** A name alone is not a choice.
- **The gate's deny text also carries the three options.** Even if the model never read the protocol and goes straight to writing files, `deny` puts the three-way choice in front of it — mechanism and prompt back each other up.

The choice is recorded in `approval.choice`, auditable.

> Footnote: by this document's own rules, these 5 decisions should have been asked one at a time. But at that point you were **reviewing a design**, not **having your requirement reviewed**, so they are listed all at once — the restraint a tool should have must not become a performance of process.

> Supplement after four rounds of live testing (the fixes after R6/R7):
>
> 1. `nextSteps(state, report)` must receive `report`. It used to read only `state`, so when R6/R7 blocked, `mm next` still told you to sign, while `mm confirm` refused with "the ledger isn't closed yet" — instruction and judgment contradicted each other.
> 2. R7 lets `na` through. `na` is a declaration with a mandatory reason, different from "passing off your own notes as an answer"; but it is an escape hatch, so it must be visible: `report.naCriticalDomains` goes into `mm confirm`'s prompt and the rendered document.
> 3. `--via user` is deprecated (hard error). Provenance can only be written as `user` by `mm answer`; a paraphrase is written as `paraphrase` and **does not satisfy** R6/R7. A self-reported "the user said so" cannot count as an answer; that is the core of R7.
> 4. Added `mm reopen`: an archived task can be put back into the active slot without hand-editing `state.json`. It only moves files; it doesn't touch `task.seq` or `config.next_seq`.
> 5. Lifecycle commands changed to "validate first, then change". `mm init --force` archives before overwriting (otherwise the ledger just disappears); `mm reopen` resolves the target before archiving the active task (otherwise a typo in the target loses the active task); after a successful restore the archive entry is deleted (otherwise the same task is both "active" and "restorable"); prefix matching must be unique (restoring the wrong task is worse than an error).
> 6. The rendered document labels `paraphrase` as "paraphrased by you (recorded by the model)" instead of degrading to "basis recorded" — the selling point of this tool is that "who said it" is visible.
> 7. `status`'s "will be named again at sign-off" now varies with policy: under `auto` / `graded` where no signing happens, it says clearly that it only goes into the rendered document.
> 8. The sign-off channel has two tiers: only a **real TTY** (`isatty`) can record `by: 'user'`; an agent's shell is not a TTY, so `--choose` is rejected outright and explicit `--attest agent` proxy signing is required, recorded as `by: 'agent'`. This is not a security boundary (a PTY can be faked); it downgrades "forging a user signature" to "explicit proxy signing". Companion: `choicePrompt` becomes a real interaction in a TTY (lists the three options, reads a number), and `status` / the rendered document show the signer.
> 9. The plugin's deny text no longer assembles its own `denyText`; it reuses `readiness.denyReason` — the two texts had drifted once (the plugin said "run mm confirm" while the CLI had already moved to the three-way choice).
> 10. When `auto` / `graded` auto-approve, the "naming" of `na` critical domains has no sign-off step to attach to. Added `report.notice`: the adapter pushes it to the model **once after the first write** (once per task), requiring it to explain to the user in its reply; the rendered document keeps a copy too. This is "disclosure", not "blocking" — `auto`'s promise still holds.
> 11. `mm override` also goes through the sign-off channel: a non-TTY must pass `--attest agent`, recording `by` / `channel`. Once signing was controlled, override would have become the shortest bypass — "the mechanism claims to govern but doesn't" had only this hole left.
> 12. Concurrency: write commands first take a **command-level** short lock (recording pid, in the system temp dir); when a live process holds it, refuse, and only `--break-lock` can take over. **It is not a session lock** — the lock is released when the command ends, so "two sessions taking turns running commands" is not prevented; real multi-session protection needs a reliable session identity, which we don't have. The docs are written to this fact and don't promise what can't be done.
> 12b. The lock cannot live in `.micromanage/`: the ledger goes into git, and the lock changes on every command, leaving the worktree permanently dirty. Put it in the system temp dir, keyed by a hash of the project path.
> 13. `createTask`'s seq is `max(config.next_seq, max archived seq + 1)`. When `config.json` is lost, numbering doesn't restart and new tasks don't collide with archived ids.
> 14. Added `mm stats`: aggregates archived + current ledgers into question count, assumption count, override rate, sign-off source, policy distribution.
> 15. Six fixes from a cross-model review (GLM): ① the lock refusal text still said "add --force" — after decision 12 `--force` no longer takes over the lock, so following it loops forever; now points to `--break-lock`; ② `--private` only wrote `config.private=true` while README/decision 3 promised `.git/info/exclude` and nobody wrote it — added `applyPrivateExclude`, hooked into `ensureProject` (self-heals every run, so a cloned repo recovers); ③ lock creation was "read, and if absent write", so two commands starting simultaneously both succeeded — now `wx` exclusive create first, and only the loser goes down the read-old-lock branch; ④ `assume --resolve` didn't check the unknown's status and could silently overwrite a user-answered entry with `assumed` — added the same open check as `drop`; ⑤ `terrain na` erased a source the user had answered ( `terrain set` had keepUser protection, it didn't) — same rule now; ⑥ also closed R7's cheapest bypass: `terrain set <critical domain> assumed` didn't record an assumption, so with zero `mm assume` calls R7 stayed silent — now marking a domain assumed records an assumption with `via: 'terrain-set'`, so R6 counts the ratio and R7 still blocks; a domain already answered by the user is unaffected (the human voice is present, so it doesn't count as "I decided for you").
> 15b. After re-reviewing GLM's fix 15, one more thing was added: `--private` used to look only at `.git` under the ledger root, so when the ledger lives in a repo subdirectory (monorepo) it silently wrote nothing. Now it walks up to the repo root and writes a pattern relative to the repo root (e.g. `app/.micromanage/`) into exclude; for worktrees/submodules `.git` is a file and can't be located reliably, so they are still skipped.
