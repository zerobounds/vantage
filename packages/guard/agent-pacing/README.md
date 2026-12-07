---
description: "Pacing guards for long agent runs — interim-synthesis checkpoints, a read budget, reader steering, one owner per delegated area, and sub-agent finding relay — for users and maintainers choosing, configuring, or debugging the plugin."
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-pacing

English | [中文](README.zh.md)

## Summary

This package makes a long agent run stop and account for itself, and keeps a fleet's findings from being dropped. Eight guards act at counted boundaries rather than through standing instructions: an interim-synthesis note every 15 tool calls, a read budget that asks for a synthesis and then refuses further reading, a refusal of bash commands that only read one file, an ownership table giving each delegated area one sub-agent, a check that a lead's answer carries what its sub-agents reported, a requirement that a file opened as a candidate be read in full before the agent concludes, a requirement that an area be searched before a second file in it is opened, and a coverage statement asked for when a run concludes with most of its reading allowance untouched. Counts are per agent and cleared by a new user message. **The `dsh` base bundle depends on this package but does not enable it** — no bundle carries an `agent-pacing` row, so every guard here is inert until one is added. See below for the row.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin when agents work unattended for hundreds of tool calls, alone or in fleets. There is nothing to wire: the `dsh` base bundle already runs it, and the defaults suit a long audit or review session. Tune the counts below when a deployment wants the checkpoint sooner, a tighter read budget, or advisory rather than refusing guards.

### When to choose it

Choose it when a run's failure mode is reading without concluding, or a fleet's failure mode is overlapping scopes and a lead that does not synthesise. Avoid it when turns are short and interactive — the checkpoint never fires below its count, but the read-budget refusal and the bash refusal can surprise a user driving the agent call by call — and when the deployment needs every tool call to succeed unconditionally, because three of the five guards deny by default.

### Setting the counts and firmness

Add this row to a bundle's `cordis.patch.yml` to turn the guards on; without it the package ships, installs and never loads:

```yaml
- name: '@deepseek-ai/dsh-agent-pacing'
  config:
    checkpointEveryCalls: 15      # 0 turns the checkpoint off
    readBudgetTokens: 120000      # 0 turns the intake axis off
    contextFractionBudget: 0.7    # 0 turns the context-window axis off
    bashFileReads: deny           # deny | warn | off
    duplicateScopes: deny         # deny | warn | off
    relayFindings: true
    churnRouting: true
    wholeFileBeforeConcluding: true
    unguidedReadsPerArea: 1       # 0 turns the area guard off
    areaSweeps: deny              # deny | warn | off
    earlyStopFraction: 0.33       # 0 turns the coverage ask off
    earlyStopMinFiles: 1
```

Every count of 0 turns its guard off, and `deny`/`warn`/`off` sets how firmly the two refusing guards act. `readTools`, `bashTools` and `subagentTools` are `*`-wildcard patterns over tool names at call time, so a pattern matching no registered tool stays legal. Misconfiguration fails at plugin load rather than falling back silently.

### Routing a fleet by recent churn

At a lead's first delegation the guard offers the recipe below, which is the lightest way to point a fleet at code that actually changed:

```sh
git log --since=1.month --name-only --pretty=format: | sort -u
```

Add `-- <path>` to scope it or `--since=2.weeks` to narrow it. Set `churnRouting: false` to stop offering it.

<a id="understand-the-implementation"></a>
## Understand the implementation

One Cordis plugin, no service and no `ctx` key. It observes and decides at five existing seams:

| Seam | Guard |
|---|---|
| `tools/post-execute` | counts model-direct calls and output bytes; attaches the checkpoint, read-budget, churn and ownership notes as `additionalContexts` |
| `tools/pre-execute` | refuses a bash file read, a duplicate delegated area, and a read past the budget |
| `session/event` (`assistant/message`, `turn/start`) | reads the billed prompt size from the logged `usage`, and accepts a written synthesis |
| `subagent/end` | builds a trackable report from a child's closing message |
| `agent/turn-stopping` | steers a lead that is ending a turn having dropped a report |

`src/meter.ts` holds the per-agent counts. Its allowance design is taken from the per-chat spend meter in `@deepseek-ai/dsh-zerobounds` (`src/budget.ts`): one allowance per subject, `over()` as the only predicate, and a `continue` that grows the allowance by exactly one configured block. That meter counts billed tokens per top-level session and asks the person at its limit, so it cannot answer "has THIS agent read enough" — it has no per-agent or per-tool-output axis, and a sub-agent shares its parent's row. This meter adds that axis and asks the model instead. No second token counter is introduced: the context-window axis reads the `usage` the agent loop already logs on each assistant message, which is the same input the spend meter consumes.

`src/bash-reads.ts` recognises a command whose whole pipeline is a plain reader over exactly one file. `src/scopes.ts` compares delegated areas by significant words rather than by string, because a lead writes "netdev subsystem" and "audit netdev drivers" for one area. `src/findings.ts` extracts the paths, symbols and constants a report names, and treats a report as carried when the lead's answer names one of them; a child that names nothing yields no report, so a negative result never forces a lead to keep working.

Every refusal states its way out, and the read-budget refusal gives way after `maxConsecutiveDenials`. An uncapped forced continuation is a deadlock rather than a guard — the same hazard the `TODO(stop-loop-guard)` in `packages/experimental/hooks-claude-code/src/index.ts` records for blocking Stop hooks.

<a id="further-exploration"></a>
## Further Exploration

- [`packages/guard/repeat-tool-reminder`](../repeat-tool-reminder/README.md) — the sibling advisory guard this package's shape follows.
- [`packages/core/tools`](../../core/tools/README.md) — the `tools/pre-execute` and `tools/post-execute` waterfalls and the `PreToolDecision`/`PostToolDecision` unions.
- [`packages/core/agent-loop`](../../core/agent-loop/README.md) — the turn and step boundaries, `agent/turn-stopping`, and how `additionalContexts` reach the next request.
- [`packages/subagent/subagent`](../../subagent/subagent/README.md) — the `subagent/end` lifecycle edge and how a child's closing message reaches its parent.

<a id="model-experience"></a>
## Model Experience

### Interim-synthesis context message

#### What the model sees

After every `checkpointEveryCalls` model-direct tool calls, a `notice`-form context arrives with that call's result, naming the running count. Nothing is added to any tool schema and no system-prompt section is registered.

##### Checkpoint note

```markdown
<count> tool calls so far. Before the next one, write a short interim note covering:
- what you have established
- what is still open
- whether the lead you are on is still worth following, or you should switch or stop
A few lines is enough. Then carry on.
```

#### Token effect

Zero tokens below the count. Each note is retained history for that agent, and repeats at every multiple.

#### KV Cache effect

Append-only; the note follows the reusable request prefix and does not invalidate existing entries.

### Read-budget context message and refusal

#### What the model sees

On the call that crosses either budget axis, a `notice` context asks for a synthesis. A subsequent call to a `readTools` tool is refused with the text below, up to `maxConsecutiveDenials` times, after which reads proceed with no further note. Token figures are rounded to `k`/`M`.

##### Read-budget note

```markdown
You have taken in about <tokens> tokens of tool output, past the <budget> read budget. Write down what you have established from it before reading more, so the conclusion survives when this output falls out of context.
```

##### Read-budget refusal

```markdown
Read budget reached: about <tokens> tokens of tool output. Reply with what you have established so far — findings, not a list of files you opened — and the budget extends by another block for the step after that.
```

#### Token effect

Zero below the budget. One note per crossing plus one refusal result per denied call, all retained history. A denied call returns the refusal instead of its output, so a crossing reduces retained tokens relative to allowing the read.

#### KV Cache effect

Append-only; both forms follow the reusable request prefix.

### Bash file-read refusal

#### What the model sees

A `bashTools` call whose whole command is a plain reader over one file is refused before dispatch, naming the replacement call. A command that filters, aggregates, redirects, chains, substitutes or globs is never refused. With `bashFileReads: warn` the call runs and a `notice` context follows it instead.

##### Bash file-read refusal

```markdown
Use the `read` tool for file contents: read({ file_path: "<path>" }).
It paginates, and it tells you the file's total length and the offset to continue from. By contrast, bash output is truncated to its last 64 KB without reporting how much was dropped, so a long `cat`/`head`/`sed -n` silently returns the end of what you asked for.
Keep bash for commands whose output is not a file.
```

#### Token effect

Zero for every command outside the detected shape. A refused call returns this text in place of the command's output.

#### KV Cache effect

Append-only; a pre-dispatch refusal adds a tool result and changes no earlier request tokens.

### Delegation context messages and refusal

#### What the model sees

At a lead's first delegation, the churn recipe. At later delegations, the ownership table listing each claimed area and its sub-agent. A delegation whose `description` overlaps a claimed area by at least `scopeOverlap` of the smaller label's significant words is refused with the table, or — under `duplicateScopes: warn` — allowed with an overlap notice.

##### Duplicate-area refusal

```markdown
"<scope>" is already owned by <agent>. Two sub-agents on one area re-cover the same ground.
Areas already claimed:
- <scope> — <agent>
Give this one an area nobody holds, or wait for <agent> and read its report.
```

#### Token effect

Zero for a turn that delegates nothing. One recipe per lead per turn, one table per later delegation, both retained history and both bounded by the number of areas claimed.

#### KV Cache effect

Append-only; the table is re-rendered per delegation rather than replacing an earlier copy.

### Dropped-finding steer

#### What the model sees

When a lead would end a turn with an answer that names nothing a reporting sub-agent named, the turn continues for one more step and the lead receives one of the two texts below. It fires at most `maxForcedContinuations` times per turn, and never for a child whose closing message named no path, symbol or constant.

##### Unreported-findings note

```markdown
Your answer did not carry <n> sub-agent reports it should have. Unmentioned:
- <area>: <opening of that report>
Fold what they found into your answer, or say explicitly why it does not belong there.
```

##### Empty-answer note

```markdown
You ended the turn without an answer, after <n> sub-agents reported to you. Write the verdict: what was found, where, and what it means.
```

#### Token effect

Zero unless a sub-agent reported a finding and the lead's answer omitted it. One note plus one extra model call per forced continuation; the quoted openings are bounded at 160 characters each.

#### KV Cache effect

Append-only; the steered input follows the reusable request prefix, and the extra step reuses it.

### Sampled-file steer

A file is *sampled* when the agent searched it or read a bounded range of it, and *read* when it took the whole file. On turn-stopping, an agent still holding sampled files is steered once, naming them, bounded by `maxForcedContinuations`. A file read whole is never re-listed, in either order: having seen the file, a later grep of it does not un-see it.

The guard exists because of a measurement on one model over 13 real-scale audit sessions: of 341 file-touching commands, exactly one was a whole-file read. It chose the right file — a structural probe opened 13 of 13 sessions, and the defective file ranked 3rd to 5th of 8 — then grepped it, sampled three or four narrow windows covering 2-23% of the area, and moved on. Handed the same file whole, it produced a verified defect in 3 of 3 hand-adjudicated cases. A behaviour occurring once in 341 commands leaves nothing for training to reinforce, so this is a policy rather than a tendency.

### Area-sweep refusal

The first file opened in a directory is free: one read is how an agent learns what an area is. Opening a second file in the same directory is refused unless a search has happened since, and a search anywhere clears every area, because a tree-wide grep informs the whole sweep.

It refuses after the read budget, since a blown budget is not answered by searching either, and it stands down when the budget has just given way — blocking a call another guard deliberately let through would hold the agent at the same point by a second hand. It has its own give-way at `maxConsecutiveDenials`, reset by an actual search.

The measurement behind it, from the same model hunting blind in unfamiliar trees:

```
hw/i2c    (11k lines)   48 turns   47 reads    1 grep   0 findings
hw/scsi   (200 cap)    200 turns  199 reads    1 grep   0 findings, no verdict
whole tree (300 cap)   300 turns  271 reads   47 greps  0 findings
```

A model that does find defects blind inverts that ratio — 91 searches to 30 reads, and a verified live bug. The difference is order, not stamina: reading before searching means never forming the hypothesis that says what to look for, so each file is opened on its name alone and nothing read changes what is opened next. A lead never forms and never dies.

### Early-stop coverage ask

A run that opens files and then concludes with less than `earlyStopFraction` of its read budget spent is asked once — bounded by `maxForcedContinuations`, and sharing that allowance with the steers above — to say what it covered and what it did not. It needs `readBudgetTokens` set, since it measures against it.

It asks for scope rather than forbidding a negative verdict. "There is nothing in the part I looked at" is a fair answer; "there is nothing here" over 83 unopened files is a different claim, and the difference is invisible in an answer that states neither.

The measurement: given 100 real files at real paths, one real defect, and a 200-turn budget, one model reported no defect in 15 of 15 sessions, opening 0 to 17 of the 100 files and stopping having used 3%, 5%, 8%, 9.5%, 9.5%, 10%, 10.5%, 11.5%, 12.5%, 14%, 14.5%, 19%, 20.5%, 22% and 26.5% of its budget. It is not weak at ranking — the one session that opened the target reached it at rank 3 of 100, against a chance rank of 50 — and it searches the tree rather than guessing from filenames. It stops first, and the verdict never says so.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when the guards are a poor fit. They are current package constraints, not a task backlog.

- **A carried finding is detected by token overlap, not by comprehension** — a lead that names the right file while drawing the wrong conclusion passes the check. The guard can tell that a finding was stated and then never referred to again; it cannot judge the quality of a synthesis.
- **A written synthesis is accepted on length, not on content** — any assistant text of at least `synthesisMinChars` that calls no reader clears a read block, so a long preamble can buy another block.
- **Area labels are bound to children in spawn order** — `subagent/end` carries no child name, so a batch of concurrent delegations may attach the wrong area label to a report. Only the label in the note is affected, never whether a finding is tracked.
- **The ownership table is process-local and per turn** — it is not persisted, so a resumed session re-earns its claims, and a deliberate second pass over one area after the first finishes is still refused until the next user message.
- **Bare SCREAMING_CASE is not evidence** — the constant pattern requires an underscore or a digit, so a report naming only `ENOMEM` yields no trackable finding. Without that requirement the pattern matched shouted English and treated "NOTHING FOUND" as a finding.
- **A single-file read with a `$` in the command is left to bash** — `$` disqualifies a command outright so `cat $HOME/x` is never read as a literal path, which also loses `sed -n '40,$p'`.
- **The intake estimate is bytes divided by `bytesPerToken`**, not a tokenizer; the context-window axis carries the authoritative figure, and only when the provider reports `usage` and a context window.
- **Compaction does not reset the meters** — a run that compacts keeps its call count and intake, so a compacted agent may be asked to summarise work no longer in its context.
- **No per-tree aggregate** — counts are per agent, so ten sub-agents each below their read budget can still exhaust a shared context window; the per-chat spend meter in `@deepseek-ai/dsh-zerobounds` remains the only tree-wide limit.
- **`simpleCommands` in `packages/experimental/forge-session` overlaps `src/bash-reads.ts`** — it already parses shell commands and knows `head`/`tail`/`cat` as filters. Lifting it into a non-experimental package and sharing it is deferred: this guard additionally needs `sed` range recognition, and a `guard/*` package should not depend on `experimental/*`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above and in the package code.

Why these guards act at counted boundaries instead of adding instructions: the prose route has been measured twice and moved nothing. The `read`-not-`cat` system-prompt sentence has shipped since the [read-guidance note](../../../.agents/notes/implemented/bug-fix/2026-10-26-read-guidance-line-ranges.md), which records a measured Pass@1 of −0.03pp for it, and a separate training round tried exploration rules twice for no change. What did move the numbers in that round was a note injected at 15 tool calls, which is the design the checkpoint guard rebuilds here.

Open questions: whether `duplicateScopes` should default to `warn` rather than `deny` once there is field evidence on how often the word-overlap test misfires; whether the read-budget refusal should ever escalate to concluding the turn rather than giving way; and whether the dropped-finding check belongs per turn or per top-level session, since a lead that defers a finding to a later turn currently passes.

</details>
