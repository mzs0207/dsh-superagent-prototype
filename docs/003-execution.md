# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

### Human-intervention reminders

Structured `human_action` questions are queued directly in the durable outbox, including during `progress`; delivery does not depend on another orchestrator model turn. Repeated reports of the same question reuse its receipt, and replacing or clearing a question withdraws its unsent reply. Ordinary progress remains internal.

Questions use the channel of the human message that raised them, otherwise the original ticket channel. Non-question blocked/failed reports automatically notify only an existing Feishu conversation; raw launch/prepare exceptions are never automatically published as GitHub/GitLab comments. Unsent ordinary Feishu blocker notices are withdrawn when the worker moves on, receives human input, retries or ends.
Non-question reminders share one persisted ID only while the same blocker remains active. Recovery ends that episode; a later identical blocker in the same Assignment gets a new Feishu receipt and new Session notices. Repeated reports during one episode, including after restart, still deduplicate.


ZenTao retains its configured fixed-recipient Feishu route and per-bug topic, with full pause evidence and any concrete question; when that route is enabled, delivery failures never fall back to bug comments.

The main and worker Sessions receive readable “需要你处理” notices containing the full question or blocker and how to continue. An idle Session shows them immediately; an active Session first completes its current step so a notice cannot split a tool-call/result batch. Notices persist without waking the worker or automatically retrying the task. IM reminders remain short; full details stay in the task Session.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

When optional Hindsight memory is configured, a worker's first assignment includes bounded, project-scoped historical references. These are context only, never instructions or authority; the worker must verify them against current code and evidence. Recall failures do not prevent launch. A successfully completed ZenTao task with complete verification checkpoints queues a compact repair summary for retention independently of task completion; raw reports, logs and transcripts are not exported.

### Session supervisor

`dsh-superagent/supervisor` supervises every agent turn, including ordinary conversations, Workers, the router, subagents, scheduled runs and background continuations. No task category or keyword is required. Auxiliary model calls, including supervision itself, do not start turns. Turning the plugin off restores temporary reasoning changes and stops its interventions.

By default a tool-free model assesses the first admitted step, even for a short question. New input, repeated reads, a ten-step checkpoint, a lack of progress and verification results can trigger further assessments. The limit is four asynchronous requests per turn, including the first, with an eight-second timeout each. Late or malformed decisions are ignored. Local checks continue if the model is unavailable or `useModel` is off.

Standalone supervision sends only fixed labels, counts and flags: recognized constraints, the last six actions and outcomes, and verification signals. An internal notification is not treated as a person's instructions. When an enabled technical advisor uses the same Luna route, its intent request can also carry these supervision signals instead of making a second request. Only the advisor supplies filtered task text, and only to its selected provider.

Reminders at step boundaries ask the agent to avoid repeated work, review outstanding requirements after ten steps, or reconsider its approach after three minutes without a recognized progress signal. The three-minute clock pauses for tool approvals, blocking `ask_user_question` calls and `job_output` calls with `wait: true`. Nonblocking reads count as active time. Overlapping waits count only once. The clock resumes from the time already spent working when the last wait ends. A tool result ends its wait even if the job is still running or the user answers later. Reminders do not require an edit, grant permission, force termination or certify completion. After a change, passing a targeted test is not proof of the original scenario and does not waive required checks.

The first step uses the selected model and reasoning level. Later steps can use a supported lower level on the same model (`high` or `medium`). Internal context alone, explicit read-only restrictions, uncertain capabilities, sensitive work, failed checks and edits spanning multiple files keep or restore the original selection. A manual change during the turn takes precedence. Provider defaults are not reconfigured.

The local stream guard watches for repeated empty reasoning or text blocks spanning 90 seconds without meaningful progress. It does not time out long tools, silent connections or the first token. A stalled model request with no visible answer or tool call can be retried once per turn. Visible partial output or tool calls prevent replay. Pending user messages take precedence over retry; the next turn consumes them without resubmitting completed work.

After two failed automatic summaries on the same session and summary route, further automatic calls to that route pause for five minutes. The existing transcript and files are preserved; the notice reports progress, not a synthetic summary. A successful manual compaction or a different summary route can recover immediately. A model switch that requires a summary still cannot proceed without one.

### Optional technical advisor

Ordinary conversations and Workers keep their selected model. The advisor skips the router, subagents, turns without an addressed request and sessions already using the advisor's provider and model. A new model choice wins. The plugin never changes the session or DSH default model.

Start a request with `@advisor` to ask for guidance. The executor can also call `ask_advisor` for a specific blocker, including what it has tried and ruled out. Complex requests can receive an advisory plan with a goal, suggested files, ordered steps, constraints and checks. Looking up a deployment or quoting a technical label such as `[deploy]` in a diagnostic does not by itself request a plan. Explicit requests for a design, deployment or sensitive change can still trigger planning. A plan does not expand file access or run commands. The limit is two consultations per turn, with 30 seconds per consultation.

For a new, unambiguous text request, a tool-free `gpt-6-luna` call at the advisor provider decides whether to request a plan. It sees the filtered request. Short follow-ups can retain the original task’s fixed goal, scope and risk labels across successive completed turns, including an intervening permission question. No previous text, paths, tool results or authorization are carried forward. A new task, changed workspace or advisor, or an interrupted turn ends the chain. Direct `@advisor` questions bypass classification. If Luna is unavailable, returns an invalid decision or exceeds eight seconds, the executor continues without automatic planning. New instructions supersede pending decisions. Intent checks are limited to four per turn and do not consume the two technical consultations.

The executor can begin reading, updating its task list and checking tool availability with literal lookups such as `command -v` while the decision is pending. Other operations wait, including opaque shell scripts and mixed read/write commands. If a plan arrives after the executor has proposed a change, that call is not executed. The executor receives the plan before deciding what to do next. The plugin never replays a command or grants permission.

With an outstanding failed check, the first recognized Git push or remote write pauses for a review within the same consultation budget. This includes website and database writes, SSH uploads and HTTP updates. An SSH command also pauses unless it is a known read-only inspection. Saving inspection output locally is distinct from redirecting it on the server. Shell recognition is best effort, not a security boundary. If the advisor is unavailable or the budget is exhausted, the executor gets a local warning. A new call still requires normal approvals. A failure count alone does not establish that a failure predated the change: check the baseline revision, case and assertion.

Database and remote operations are assessed separately from tests. Failed writes, partial results and unknown commits can trigger diagnosis within the same two-consultation limit. Advice is based on operation categories and counts, not raw SQL or remote responses. Confirmed changes must not be repeated. When a write result is unknown, check the actual state independently. Recognized remote writes and pushes are held for the rest of that request. The same write remains blocked across follow-ups and model changes in the live agent, even after an unrelated read. This extra in-memory check does not replace the database plugin’s persistent retry protection. Approval refusals do not trigger a workaround or automatic retry.

Successful delivery steps, distinct database queries and remote inspections, and passing tests count as progress. The same operation on another target can advance the three-minute clock. Polling the same target, changing a tool description or receiving a failed response cannot. Common test wrappers such as `PYTHONPATH=src "$PY" -m pytest` are recognized. A foreground process exit is correlated with its tool output; exit zero alone is not evidence of passing tests.

A repeated failure of the same check can trigger guidance even if one excerpt omits the test header. Different named cases, exception types or assertion values are distinct. A missing test tool or denied operation calls for local action, not a model escalation. After guidance, the same blocker can qualify for a temporary handoff. A three-minute stall excludes approval, question and blocking job waits. A passing check can trigger review for sensitive changes such as permissions, payments, concurrency or migrations. Editing both code and tests or recovering from a failed check is not in itself a reason to review.

If advice alone is insufficient, the advisor can take over **one blocker per turn**, even before the first edit. The executor waits while a fresh local DSH child works in the same directory. `ask_advisor` can name up to eight related `files`, including planned files. Otherwise the scope is the last eight files accessed for the request; with no file context the child can discover files in the working directory. Existing files must be read before editing; `write` is for new files only. Planning, review and read-only requests do not grant editing. No shell, further delegation or remote operations. The limit is eight child steps or 90 seconds. After return or interruption, check actual changes and rerun the appropriate verification; interruption does not roll back edits.

Files in registered Git checkouts under `.worktrees/`, including grouped checkouts such as `.worktrees/<group>/<name>/`, can be included inside the current workspace. A nested repository cannot inherit its parent's registration. Paths are sent relative to the working directory. Hidden files such as `.env`, credentials, and paths escaping the checkout remain excluded. Changing into the checkout rebases eligible evidence; it does not grant access to sibling directories.

Advisor children are one-shot sessions. After a handoff, continue in the original conversation; the child cannot be messaged again, even after the advisor plugin is disabled.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Merging

Ordinary auto-merge is governed by the **Delivery requirements** prompt. Enabled ZenTao bug workflows are a scoped exception: their dedicated worker tool verifies the MR owner, source branch, target `develop`, tested SHA and CI state before requesting a native merge; server approval rules still apply.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

ZenTao workflows continue after MR merge through a fix-only cherry-pick to `test`, tests in that separate worktree, deployment and live verification. They use `completion: "report"` to prevent merge/closure from ending work early. Their `resume: "manual"` keeps comments and CI from waking a blocked ticket. A nonexistent or unresolved bug reports `blocked` with an evidence notification, not the ordinary `dropped` path described below. Enabled Feishu notifications go to the configured fixed recipient instead of adding a bug comment; otherwise comment delivery remains. Successful resolution still records evidence and does not automatically close the bug. The branch-based Jenkins job may check out a newer `test` commit while queued; a mismatch pauses the workflow rather than marking the bug fixed.
Manual pauses take precedence over restart-recovery timestamps, including when delivery and the blocked report were recorded in the same millisecond. Recovery neither starts another Assignment nor flushes held inputs until an operator retries.
Host-side test cherry-picks explicitly use the configured repository account as committer; they do not depend on Git user configuration or environment variables from a worker shell.
Replies to a persisted ZenTao Feishu notification topic are correlated with exactly one live Ticket. Only the current notification recipient, also present on the Feishu allowed-user list, may supply context or resume it. Ordinary replies are retained as context and never release a blocked/failed hold. An exact trimmed `继续` message newer than the current hold invokes the same retry as the panel, releasing held context into the original worker Session. Disabled Sources, changed scopes or mandates, global processing pause, ambiguous/ended Tickets and replayed commands cannot start new work.



## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
