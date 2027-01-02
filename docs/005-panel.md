# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, **Conversations**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Conversations | Ordinary, Orchestrator and Worker sessions across workspaces, filtered by Needs your action, Running or Unread results |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

**Conversations** gives priority to unanswered questions and Workers that need a person, then shows running sessions and unread results. Opening a result from the panel marks that result read, not any later result. Read state survives refreshes and restarts. Turns completed before tracking started are not marked unread.

### Progress, efficiency and continuation

**Conversations** shows each session's latest observed turn. Open the progress line for step count, model phase, tool and waiting time, reported tokens and the last eight tool receipts. Concurrent waits count once. Three identical consecutive lookups or a model/tool phase longer than three minutes are diagnostic hints, not proof of a hang. The native conversation also shows current progress, queued messages and active background jobs. No model is called to refresh these views.

Sort by latest turn duration, token use or repeated lookups. **Model efficiency** shows the last seven days of advisor coverage. Missing usage and unknown check results are not zero-cost calls or successful tests. **Find past fixes** searches up to 200 recent resolved ZenTao repairs in the active repository. Up to three matching verified repairs also accompany new Worker assignments, even without Hindsight. Follow the original ticket to check its reproduction, tests and deployed revision. Historical evidence is not current state or permission.

For an interrupted or failed ordinary conversation, **Check and continue** checks the journal, idle state, pending input and background jobs before resuming in place. The continuation cannot execute shell commands, deploy or submit remote changes. After an observed or uncertain write it is read-only; otherwise it can continue already authorized edits after rereading the target. **Dismiss checkpoint** removes the offer, not the session or unread result. Use the existing ticket controls for Workers.

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

### Delivery evidence

Each Ticket has a **Delivery evidence / 交付验收** card with its scope, latest conclusion and outstanding human action. ZenTao cards also show recorded root cause/change scope, before/after verification, tested HEAD, MR, develop/test commits, test-worktree checks, publication, confirmed Jenkins build links/SHAs and post-deployment verification. `published` means pushed to test, not deployed. Missing or older checkpoint fields read **No evidence recorded**, never inferred success. Deployment/live evidence is kept even when writing the final ZenTao resolution fails; it remains historical evidence, not proof of the environment's current version.

Supplementary topic Inputs waiting behind a hold are marked **Context saved; awaiting explicit resume**, not delivered. Retry releases these Inputs without creating a new Ticket.

An Executor conversation for a Feishu-originated Ticket shows the original request, latest recorded report and any pending question above its composer. This applies to existing Tickets without rerunning them. Select a completed turn's duration row to see its original work steps.


## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **ZenTao policy:** select its tab under **On each Source** and set its execution mode independently; **Automatic** does not enable automatic acceptance for other Sources. The mode selector sizes to its labels and wraps them on narrow panels. Global Off still suppresses inferred work.
- **Execution:** worker model, GitLab auto-review model, context compaction model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by `#12` (Issue), `!12` (GitLab MR), a bare number (both GitLab namespaces) or the selected host's URL, and Tickets by title or a matching Thread. Execution settings select GitHub or GitLab; this is separate from each Source's intake switch. GitLab is initially off.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
