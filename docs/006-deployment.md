# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent account on the selected code host:** GitHub (`gh`) or self-managed GitLab (`glab`). It comments, pushes branches and opens PRs/MRs through its own CLI credentials; the Superagent source-code fork is not the business repository.
- **Optional:** a Feishu bot for chat requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48+ for GitHub, or native GitLab CLI (`glab`, tested with 1.82.0) for GitLab. Source CLI fields point to isolated wrappers with their native subcommands/output.
- One repository on github.com or an HTTP(S) self-managed GitLab origin. GitHub Enterprise Server and GitLab relative-URL installations are not supported. GitLab supports nested namespaces and custom ports, with an optional trusted CA file for HTTPS. Keep a local clone for per-Ticket worktrees; install `git-lfs` if needed.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Self-managed GitLab

GitLab uses native REST v4, Git HTTP(S) and `glab`, not GitHub emulation. No GitHub business repository, mirror, public webhook or inbound connection to the intranet is required. The machine running DSH must reach the GitLab host (including through the corporate VPN when needed).

Use a dedicated bot/service account with Developer or higher project access and a token scoped for the required API and repository writes (`api`, `write_repository`). Setup reads the account and project metadata, rejects archived/read-only projects and mismatched clone origins, and does not prove push/token write capability by modifying the repository.

Create an isolated CLI wrapper; do not copy your personal desktop credentials into it:

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/glab-agent <<'EOF'
#!/bin/sh
export GLAB_CONFIG_DIR="$HOME/.config/glab-superagent"
export GLAB_SEND_TELEMETRY=false
export GLAB_CHECK_UPDATE=false
exec "$HOME/.local/bin/glab" "$@"
EOF
chmod +x ~/.local/bin/glab-agent
glab-agent config set telemetry false --global
glab-agent config set check_update false --global
read -r -s -p 'GitLab token: ' glab_token
printf '\n'
printf '%s\n' "$glab_token" | glab-agent auth login --hostname gitlab.internal:8080 --api-protocol http --git-protocol http --stdin
unset glab_token
glab-agent api user --repo http://gitlab.internal:8080/group/subgroup/project
glab-agent api 'projects/group%2Fsubgroup%2Fproject' --repo http://gitlab.internal:8080/group/subgroup/project
```

Protocol flags require non-interactive login: use `--stdin` as above, not an interactive command with only `--hostname`. Keep the token out of argv and shell history. These settings are isolated by the wrapper; they do not change your other CLI accounts.

The login hostname has no scheme; API calls use the full project URL because `glab 1.82 api --hostname` rejects custom ports. Enter the token privately, not in chat, command arguments or Source fields. HTTP sends credentials without encryption: use it only on a trusted intranet; prefer HTTPS with the organization's CA. For HTTPS use `https` for both protocols and set a readable absolute CA PEM path; never use insecure TLS flags.

In **Settings → Sources → GitLab**, configure:

```json
{
  "enabled": false,
  "config": {
    "host": "http://gitlab.internal:8080",
    "repository": "group/subgroup/project",
    "cli": "/home/me/.local/bin/glab-agent",
    "caFile": "",
    "pollSeconds": 60,
    "observeIssues": false,
    "observeMergeRequests": false,
    "autoReviewAssigned": false,
    "observeComments": false,
    "observeCi": false
  }
}
```

Leave **Execution → Repository hosting** on **Automatic** (`executor.repositoryProvider: "auto"`) when GitLab is the only configured code host, or explicitly choose GitLab. Configure `policy.sources.gitlab.allowed`, use the generic checkout command below, and keep processing paused until activation is authorized. The GitLab Source starts off; enabling it separately may cause eligible requests to create comments, pushes and MRs.
Finish or stop existing Tickets before changing the business host/project; use a fresh state directory for another deployment. A platform switch does not migrate old worktrees or reinterpret old requests.

With the Source on, new Issue/MR mentions, project note events and subscribed discussions are polled. Receive-all switches independently add unaddressed Issues, MRs, notes and default-branch CI to the admission rules; GitLab Policy rows are `issues`, `mergeRequests`, `comments`, `ci`. Initial CI is a baseline, later failures/recoveries are events; a pending pipeline is not a recovery. Deleted/unreadable note events are skipped, not treated as authority. Internal notes retain their internal reply audience, including when the original note later disappears; an unknown audience refuses delivery. Keep private source text out of MR descriptions and other broader audiences.

**Automatically review MRs assigned to me as Reviewer** is off by default. Enable it in the GitLab Source card only if the model selected under **Execution → GitLab auto-review model** (or its fallback) may receive the project's diffs and the displayed GitLab account may publish comments. It checks all open MRs in that project, including existing MRs, drafts and later reviewer assignments. Only the actual Reviewer list counts, not an assignee, mention or review request in a comment.

Each new head SHA receives one review note per MR and account, even when no defects are found. The review reads text diffs without running tests, changing code, approving or merging. It does not create a Ticket or grant the author permission to request other work. It runs independently of **Receive new merge requests**, allowed lists and Eval mode, but respects the GitLab Source switch and processing pause. Check `gitlab-review` in Source status for failures; the next poll retries still-assigned heads.

Issue `#7` and MR `!7` are different Threads. GitLab keys include a hash of provider, origin and configured project path, preventing collisions across hosts/projects. Rename/retarget a project deliberately; it receives a new namespace. Native Git credentials are selected only for the configured origin; SSH fallback is disabled for GitLab. Only that intranet host is added to `NO_PROXY`; external model proxies remain configured.

An MR created by the agent from `agent/$DSH_SUPERAGENT_NAME`, or the originating MR, can bind through `orchestrator_report` using the existing `pr_number` field for its project-local IID. Merge/closure ends ordinary tickets and notifies their source conversations. People merge GitLab MRs except for explicitly enabled ZenTao bug workflows below; GitHub auto-merge/reviewer-credit rewriting does not apply.

### ZenTao assigned bugs (optional)

Enable **Settings → Sources → 禅道 / ZenTao** only after authorizing the complete workflow. It polls every 60 seconds, including existing assigned active bugs on first enablement. It uses native OpenAPI token reads and session-authenticated `action-comment-bug-<id>.json` writes; no public webhook or browser process is needed.

Create a local JSON credentials file, readable by the service account, containing `{"account":"<login>","password":"<password>"}`. Keep it outside this repository and use mode `0600`. The Source stores its path, not the password; neither tokens nor passwords enter tickets or model environment variables.

```json
{
  "enabled": true,
  "config": {
    "baseUrl": "http://zentao.internal:8080/zentao",
    "product": 4,
    "account": "<login>",
    "credentialsFile": "/home/me/.dsh/state/superagent/zentao-credentials.json",
    "repository": "http://gitlab.internal/group/project",
    "testApi": "https://test.example.com/api",
    "pollSeconds": 60
  }
}
```

`repository` must equal the selected Executor's repository web URL. Each Source covers one product/account/repository mapping. The poller reads **unclosed**, then filters exact product, assignee, `active`, and not-deleted; some ZenTao installations treat `status=active` as an unsupported browse mode and return an empty list. Event IDs include installation/product/account/repository, bug ID and activation count, not edit timestamps. Own comments, repeated polls and restarts do not create another ticket.

ZenTao may return `assignedTo: null` for an unassigned bug, including resolved bugs in the unclosed list. It is normalized to an empty assignee so it cannot block pagination or match the configured account. Assignee checks still reject reading, commenting on, or resolving such a bug through ticket-scoped operations.

Add a Policy rule authorizing diagnosis and repair of this Source's assigned bugs, set **Policy → ZenTao execution mode** (`policy.sources.zentao.mode`) to `auto`, and set `policy.sources.zentao.admission.bugs.unlistedUnaddressed` to `inferred`. Keep the global `eval.mode` and unrelated rules unchanged: other Sources continue inheriting their existing mode. Source mode `inherit` restores the global default; global `off` still disables all inferred work, including ZenTao. Assignment events are system events, never forged human requests. The team's Delivery requirements must include the scoped ZenTao exception in the bundled defaults; older customized delivery text needs that exception added explicitly.

The worker uses `orchestrator_zentao`: read the bug/images, reproduce against the configured test environment, record a clean tested HEAD, merge its own pinned MR to **develop**, cherry-pick only that MR change into a separate test worktree, test it there, then publish **test** with a normal fast-forward push. A persisted Git checkpoint rejects amended or unrelated test worktrees. Changed-service coverage and shared-runtime changes are checked before publishing.

The bundled `release.py` uses the business repository's `scripts/jenkins_build.py` and local `~/.claude/jenkins-config.json`, only for `web-community-backend-pipeline`, branch `test`, `DEPLOY=true`. Service names come from that script's allowlist. Builds/queue IDs are checkpointed; an interrupted request with an unknown outcome is not automatically triggered again.

**Branch-based deployment limitation:** the existing Jenkins job checks out the latest `test`, not an immutable SHA. Another writer can advance it while a build is queued. This integration does not modify that shared pipeline. It checks the branch before triggering and compares Jenkins's actual checkout SHA afterward; a mismatch pauses the bug, but cannot undo an already-performed deployment. The bug is marked `fixed` only after matching successful builds and a fresh test-environment verification. The ZenTao resolved-build value must be a numeric ZenTao build ID, not a Jenkins build number.

MR merge does not finish this workflow. A nonexistent, unreproducible or unsolvable bug, failed test, conflict, missing permission or deployment failure must report **blocked**, which queues an evidence notification and pauses that ticket. With Feishu enabled and `sources.feishu.config.notificationOpenId` set, all queued ZenTao notices and questions go privately to that fixed recipient instead of adding bug comments. Otherwise the original comment delivery remains. The recipient is independent of the allowed-user list. Delivery uses the settings at send time, including for already-pending notes; previously sent notes are not replayed. Feishu failures remain pending for retry, without an automatic comment fallback. `zentao_notification_status=sent` confirms delivery; pending does not. Incoming comments/CI and service restarts cannot resume code work. Use the panel's **Retry** only after addressing the blocker; inspect persisted checkpoints first, and never repeat a successful merge/push/build. Successful `fixed` resolution still records its verification evidence in ZenTao; the workflow does not close bugs, reassign them, or mark them postponed just to notify someone.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

For private ZenTao alerts, set **Settings → Sources → Feishu → ZenTao notification recipient open_id** (`notificationOpenId`) to one person's `ou_…` ID and enable Feishu. Leaving it empty or disabling Feishu keeps ZenTao comments. The bot sends the Bug number/link, blocker evidence and manual-retry instructions; it does not broadcast to authorized users or configured chats. This does not grant the recipient authority to start work.

Missing bot credentials keep these notifications pending until the Feishu application is available again; they never switch back to ZenTao comments while notifications remain enabled.

Each Bug's first notification is the root message; subsequent notifications reply inside its Feishu topic instead of adding separate messages to the chat. The root is stored durably and reused across service restarts and manual retries, independently of the Superagent ticket ID. Different ZenTao scopes, Bugs, bot applications or recipients use separate roots. This starts with the next notification after upgrading; older standalone messages are not moved or replayed. A failed topic reply stays pending for retry rather than silently sending another standalone message.

To act on a notification, also enable **Receive direct messages** and add the fixed recipient to **Eval → On each Source → Feishu → allowed users**. In the original topic, ordinary replies add context without resuming a paused task. Send `继续` alone to request a retry of the uniquely matched live task; the host rechecks sender, bot/recipient scope and the task's current authorization. A global pause must first be lifted in the panel. Old commands from before the latest pause are refused. The reply confirms whether context was saved or a retry was accepted; duplicate events do not repeat the operation, including after restart. Panel Retry remains available and also releases saved context. Unrelated Feishu topics retain their ordinary routing.

The Feishu recovery loop also discovers persisted notification roots for live ZenTao tickets, registers their private chat and context-only topic subscription, and starts history at the root message's timestamp. No prior inbound event is required: a first reply sent while the live stream was disconnected can be recovered after restart, including when the root initially had no topic replies. Discovery failures remain visible and retry on later rounds.

Before sending the root, Outbox persists that creation request's ID and text. If its response is lost, later notifications first reconcile the same request rather than electing another root, even after the normal queue failure threshold or withdrawal of the original receipt. Feishu deduplicates an ID for one hour; retries beyond that remote window cannot guarantee exactly-once delivery.

### Personal Feishu observation (optional)

The personal observer is separate from the Feishu bot and the work Engine. It reads new text messages in explicitly selected internal groups or human DMs. A group must still be on the user's joined-group list and marked internal. Only messages individually mentioning or naming the user in a group reach the configured Eval model, in a one-shot request without tools. The chat timeline does not expand separate thread replies or fetch attachments.

If a configured conversation cannot be verified, the observer does not read that round or advance its cursor. It retries from the same point when the list recovers. Remove unavailable conversations from the allowlist to resume if they are no longer accessible.

1. Use a dedicated `LARKSUITE_CLI_CONFIG_DIR` for the personal `lark-cli` login; do not change the bot wrapper. For groups, grant only `im:chat:read im:message:readonly im:message.group_msg:get_as_user`. Add `im:message.p2p_msg:get_as_user` only when enabling DMs. The separate profile prevents identity mix-ups, not access by other processes running as the same OS user.
2. Create a private mode-`0600` `<stateDir>/feishu-personal.json`. Pin the app-specific user `open_id` and display name. Empty `groups` or `directs` means that conversation type is not queried.

   ```json
   {"cli":"/absolute/path/to/lark-cli","configDir":"/absolute/path/to/personal-cli","self":"ou_example","name":"Your Name","groups":["oc_workchat"],"directs":[]}
   ```

3. Open **Eval → Personal Feishu follow-ups**. The observer starts at the current time on first use and keeps at most 100 summaries in local SQLite, not the original message body. It never creates a Trigger or Ticket, executes a task, or replies. Global pause pauses observation. Remove the file to disable observation; sign out from the personal CLI profile to clear its login.

`status` reports a distinct `feishu-personal` component; it does not conflate personal observation with the Feishu bot. The panel shows a localized failure category and, in Eval, when the last successful scan was committed. That timestamp does not indicate whether the history cursor has caught up. Reauthorize only the dedicated personal profile if it requires sign-in. A failed scan does not advance its cursor.

### Hindsight memory (optional)

Create `<stateDir>/hindsight.json` with mode `0600`, outside the repository, then restart the DSH profile:

```json
{
  "apiUrl": "https://memory.example.com",
  "apiToken": "<private-token>",
  "bankId": "omp",
  "projectTag": "project:example-project",
  "repository": "https://git.example.com/team/example-project"
}
```

`repository` must exactly equal the active repository web URL. `projectTag` explicitly selects the existing OMP project's tag; it is not derived from changing worker directories. Recall uses a nonempty tag with `all_strict`, excludes untagged/other-project results again locally, and never treats memory as authorization. Tags provide logical retrieval isolation, not separate tenant access control. Use HTTPS except for a loopback server.

The host uses this private file rather than depending on OMP's configuration loader. It does not expose the token through settings APIs, prompts or worker environment variables. Copy the connection details deliberately; changes to OMP settings do not silently change DSH. Removing the file and restarting disables reads/writes while preserving pending exports.

Workers receive bounded history before their first assignment. Recall has a 10-second deadline; failure is shown under `memory` health and work continues without memory. Existing sessions keep their already-delivered context.

Only future successful completions with a complete ZenTao verification chain are automatically retained: short root cause/change summaries, revision/build identifiers and confirmation facts. Original Bug bodies, transcripts and raw reproduction/test/live logs are excluded. Common credential-like text is rejected; authors must still keep secrets and personal data out of cause/change summaries. Ordinary `ready` reports, publication without deployment proof, and older checkpoints lacking these fields do not qualify. Other task types can recall without automatically exporting unproven conclusions.

Exports use the existing durable effect queue and a stable document ID, with successful content fingerprints retained locally. Backend failures retry after 10 seconds with backoff up to five minutes; each synchronous retain attempt has a 60-second deadline and cannot reopen or fail the completed task. Pending exports never switch banks, repositories or tags when configuration changes. No existing task history is bulk-uploaded.

When switching projects, wait for idle workers and update the hosting Source, the prepare command's repository/cache/base branch, and this private file's `repository`/`projectTag` together. Saving a Source does not rewrite custom shell commands or private memory configuration. Keep repository checks enabled, verify a disposable checkout, then restart the profile to load the memory binding. Existing Ticket workspaces and Session context are not migrated; do not retry an old-project task against the new deployment.

Project-switch saves now run a preflight before persisting or restarting. An unchanged nonempty `executor.prepare` is refused: while processing is paused, clear it, switch the hosting Source or provider, then restore a reviewed command for the new project before resuming. The preflight does not execute or parse arbitrary shell commands, so a disposable checkout remains necessary. If `hindsight.json` exists, its format, private permissions and repository binding are re-read against the target's resolved web URL; invalid configuration blocks the save. Review `projectTag` explicitly too; it cannot be inferred from a repository URL. Concurrent account/prepare edits require reloading before saving. Failed checks leave settings, Tickets and pending exports unchanged.

The same preflight applies when selecting a provider after Automatic could not choose one, including when both hosting Sources are configured.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

Use the pinned CLI version above; it matches this bundle’s tested Harness SDK. Do not mix independently upgraded `@deepseek-ai/dsh-*` packages or install the CLI by dist-tag.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

### Session supervision

The bundle loads `dsh-superagent-supervisor` alongside the host. Its own plugin settings select `provider`, `model` and `reasoningEffort` (defaults: `openai-codex`, `gpt-6-luna`, `low`). By default every executing turn, including router and subagent turns, starts a separate, potentially billable assessment of [bounded task signals](003-execution.md#session-supervisor). Each turn can make up to four assessment calls in total. Set `useModel: false` to keep local checks without sending any supervision requests. Disable the entry to remove supervision altogether. See the [profile example](../examples/profile.cordis.patch.yml); do not replace an existing profile on upgrade. Deploy the new bundle entry and backend files together.

### Technical advisor (optional)

In **Plugins → dsh-superagent**, enable `dsh-superagent/advisor` (off by default). On that row's configuration page select the provider and advisor from the DSH catalog and save. The setting applies to new turns; clear the provider to pause it. The executor follows each conversation's or Worker's own selection. There is no second executor setting. The advisor is independent of the [session supervisor](003-execution.md#session-supervisor).

Enable only for a trusted provider. Even routine requests can send filtered task text to `gpt-6-luna` at this provider for intent classification, which may be billed. Short follow-ups can include fixed labels for the original goal, scope and risks across multiple turns. No previous transcript is sent. When supervision also uses this provider, model and `low` effort, the same call can perform the initial assessment. Otherwise the two functions run independently. Unavailable Luna does not change the provider or select another model. [Technical advice](003-execution.md#optional-technical-advisor) can additionally send task and question text, bounded excerpts of code and failed checks, file paths and progress signals. A delivery review identifies the proposed operation as a push or remote write, not by its arguments. A temporary child can read task files in the current working directory. Filtering cannot guarantee the absence of sensitive content.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start`, `restart` and `recover` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

### Windows-hosted WSL recovery

An in-WSL schedule cannot recover a stopped WSL instance. To set up main-service recovery, create a Windows Task Scheduler task under the Windows user who owns the distribution. Choose **Run only when user is logged on**, add an **At log on** trigger and a time trigger repeated every five minutes, and select **Do not start a new instance** if the task is already running.

Set the action to `wsl.exe`, with arguments like these. Replace the distribution, checkout and executable paths for your installation, and preserve any environment required by the existing service:

```text
-d Ubuntu --cd /home/example/dsh-superagent --exec /usr/bin/env PATH=/home/example/.local/bin:/usr/local/bin:/usr/bin:/bin ./scripts/dsh-superagent recover --profile superagent --stop-timeout 90
```

Run the task once while the service is healthy; confirm it leaves the PID unchanged and inspect the task's **Last Run Result**. Only the main-service recovery command is shipped in this repository.

`recover` starts a missing main service, or gracefully restarts a single unchanged DSH process after two failed runtime checks. An unavailable management endpoint is not treated as a restart signal during the process's first `--timeout` seconds (60 by default) or if its age cannot be verified. Recovery leaves healthy, still-starting, setup-blocked and source-error processes alone, refuses duplicates, and never force-kills.
If the runtime still reports `starting` after `--timeout`, `recover` reports the stalled startup on standard error and leaves the process intact. Task Scheduler's **Last Run Result** is still the general exit code `1`; a hidden task does not retain the diagnostic text. Run the same action in a visible terminal to see it. For a read-only check before attempting recovery, use `scripts/dsh-superagent status --profile superagent`.

Disable your scheduled task to stop periodic checks, or use `scripts/dsh-superagent stop` to keep the profile intentionally stopped until the next explicit start.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

Hosting selection has three values: `auto` (the default), `github`, and `gitlab`. Automatic requires exactly one complete configuration: GitHub needs `repository` and `cli`; GitLab needs `host`, `repository`, and `cli`. Source intake may remain off while its account is configured. If neither is complete, Overview asks for either platform; if both are complete, it asks for an explicit choice under Execution. There is no authentication-error fallback to a different host/project. Existing saved explicit selections remain explicit until changed; Automatic can be saved before either account is configured.

1. **Sources.** Configure the chosen GitHub or GitLab repository and isolated agent CLI. GitHub notifications receive new mentions (not Issue-body mention edits); GitLab uses project polling as above. Configure optional Feishu bot CLI, chats and direct-message scope independently.
2. **Policy.** Edit the example rules and add allowed users for the selected hosting Source and Feishu. Until an allowed list has someone, no request can become a Ticket. Feishu may sync its list from a chosen chat.
3. **Execution.** Select `repositoryProvider`, the directory root and a prepare command. With a local clone of the selected business repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "$DSH_SUPERAGENT_REPOSITORY_CLONE_URL" "$DSH_SUPERAGENT_HEAD_REF:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands.
   Common variables remain available with hosting intake off: `DSH_SUPERAGENT_REPOSITORY_PROVIDER`, `DSH_SUPERAGENT_REPOSITORY_HOST`, `DSH_SUPERAGENT_REPOSITORY`, `DSH_SUPERAGENT_REPOSITORY_URL`, `DSH_SUPERAGENT_REPOSITORY_CLONE_URL`, `DSH_SUPERAGENT_ACCOUNT`, `DSH_SUPERAGENT_COMMIT_EMAIL`. `DSH_SUPERAGENT_HEAD_REF` is the originating PR/MR head reference, otherwise `HEAD`.

   **GitLab auto-review model** (`executor.reviewModel`) sets the provider, model and optional reasoning effort for assigned reviews only. Save to apply from the next review without restarting or changing any Session. Clear all three fields to use the Executor model, or the main Session's current selection if the Executor model is unset. This setting does not turn on automated comments.

   **Context compaction model** selects the provider and model for Executor summaries, independently of the Executor model that does the work. It applies when an existing or new Executor Session next compacts, including before a model switch. Leave both fields blank to keep DSH's compaction settings. Choose a long-context model on a separate quota pool if compaction needs to keep working when the task provider is rate-limited. The selected provider receives the history and tool results being summarized.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change the context compaction model, execution environment, and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `memory` | Private memory configuration and bounded Hindsight recall; failures do not block tasks |
| `memory-retain` | Durable verified-summary exports and their retry state |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `gitlab`, `zentao`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |
| `optimization` | Local structured evidence recording; recorder failure does not fail or resume tasks |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `source:gitlab`: the GitLab object above; `enabled` defaults to false. It supports `observeMergeRequests`, not GitHub's `observePulls`. Add its allowed users/bots/admission rules under `policy.sources.gitlab`.
- `source:zentao`: the ZenTao object above, off by default. `policy.sources.zentao.mode` enables only its automatic workflow without changing other Sources' global observation mode.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `repositoryProvider` (`auto` by default, or explicit `github`/`gitlab`), `model`, `reviewModel` (`null` or an object with `provider`, `model` and optional `reasoningEffort`), `compactionModel`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. Processing pause is separate (`POST executor/pause`).

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Project optimization records

Rebuild and restart DSH to activate automatic recording. The ledger uses the existing private `<stateDir>/orchestrator.sqlite`. Runtime evidence is kept for 90 days, pruned at startup/on writes at most hourly, and excluded from queries once expired. Authored lessons remain independently of that retention. There is no historical backfill; recorder-error intervals have incomplete evidence.
If recorder initialization fails, its health remains `error`; later events cannot mark an uninitialized recorder ready. Fix the storage problem and restart DSH to initialize recording again. Task execution is not blocked.

Recorded facts: task/assignment lifecycle, worker report states, explicit retries, human input/resumption, scheduled worker retries, actual effect success/failure, and prepare/launch/execution/background/cleanup failure boundaries. Failed observations include up to eight allowlisted diagnostics from nested `cause` / `AggregateError.errors`: error type, recognized OS/application code and HTTP status. Reasons include `timeout`, `network`, `rate-limited`, `http-5xx`, `type-error`, `prepare-failed` and `catalog-unavailable`; unrecognized facts remain `unknown`. Cycles and oversized chains are bounded. Worker health shows the same safe internal diagnostic chain; historical records are not backfilled. `Later` holds (pause, worker slots, earlier messages) are not failures. No raw task titles, chats/reports, tool output, error messages/stacks, accounts, recipients or credentials are copied.
Traversal also stops after examining 64 entries, including repeated or invalid entries, even if fewer than eight diagnostics were retained.
Outbound CLI failures retain an explicitly reported HTTP status or an allowlisted application code, such as Feishu throttling (`99991400`). Application codes are not reinterpreted as HTTP statuses, and diagnostics do not change the reply retry policy.

The recognized Codex login-renewal error is `auth-required`; generic HTTP 401 or structured `AUTH` errors are `authentication-failed`. Only the former prompts sign-in again. Generic authentication failures prompt a check of startup credentials or model provider credentials, depending on where they occurred. Neither schedules a Worker retry or changes models. The ledger never stores error messages. A write failure takes precedence over other writes in the same commit; only a new record committed in a later transaction without errors clears recorder health `error`.

If an `openai-codex` model request needs a fresh sign-in, the affected conversation (including scheduled and Worker sessions) displays a notice and the overview shows the number waiting. Sign in again through Codex Subscription within two minutes. A saved grant change permits one retry of the unfinished model request, not a replay of earlier tools or a restart of the task. Account edits and background refreshes can also trigger this check. If the same request still needs sign-in, it waits for a new change within the original two minutes, with at most four retries in total. A new instruction, cancellation or shutdown supersedes the wait. If the wait expires or authentication still fails, check the account and continue manually. Verify any uncertain write before resuming.

With the [Codex subscription 3.4.0 source patch](../patches/dsh-codex-subscription-ip-denial-3.4.0.patch), an explicit IP-denied HTTP 401 before the model SSE stream starts waits 15 seconds and sends the same buffered request once on the same route. Cancelling the turn cancels the retry. A repeated denial is recorded as `codex-ip-denied`, not login expiry. The Worker and its tools are not restarted. Other authentication failures keep their existing handling.

Apply the patch with `patch -p1` in the companion plugin's `v3.4.0` source. Run `pnpm install --frozen-lockfile`, `node --test tests/codex-ip-denial.test.mjs` and `pnpm build` there. Verify the new backend before replacing the profile's `node_modules/dsh-codex-subscription/lib/index.js`. Record the verified build's SHA-256 (hex only) in the profile's `state/codex-subscription/ip-denial.sha256`, outside `node_modules`. Without this receipt the check is off. `scripts/dsh-superagent status`, startup and `recover` report `codexIpPatch` as a component error (exit 2 on an otherwise healthy service) if an upgrade replaces or removes that backend. Revalidate the patch against the new version before updating the receipt; restarting or rebuilding Superagent alone cannot restore the patch.

Automatic Worker startup and execution failure reports contain a classification and an operator action, not raw exception text. This also keeps host error messages out of automatic Feishu and ZenTao notices.

When a workspace prepare command fails before a Worker Session exists, inspect `<stateDir>/prepare-failure.json` on the host. This owner-only (`0600`) file holds the ticket ID, timestamp and up to 16,384 code units of the most recently saved diagnostic. It is overwritten by the next prepare failure and is not exposed through management, notices or the optimization ledger. Its text may contain credentials or local paths; do not share it unredacted.
At startup, Superagent acquires the state-directory lock before removing abandoned temporary files from this writer; the last complete diagnostic remains available.

Records include hashed correlation keys, timestamps, duration, application version/build timestamp, settings/prompt revisions, model-configuration fingerprints and checkpoint-presence flags. Hashes are pseudonyms, not guaranteed anonymization. Checkpoint flags mean evidence was recorded, not that arbitrary text proves success. Task-end durations include waiting since creation; assignment-start durations measure launch wait; effect durations cover one attempt. These overlap: do not sum them or call them model time/token cost. `explicit-retry` can originate in the panel, an authorized follow-up or the main agent; human inputs/resumptions are separate observations, not distinct people.

`blocker-wait` records link a `started` row and a closing row through a hashed `episode` scoped to an assignment. Repeating the same intervention does not reset its start, even if a follow-up caused the notice to be reissued. Closure is `cleared` when a report clears the wait, `replaced` when a different intervention supersedes it, or `ended` when the assignment or ticket ends. Closing rows include elapsed wall time, not necessarily time the worker was idle. The ledger stores only the reason category (`approval`, `missing-input`, `external`, `auth-required`, `authentication-failed`, `unknown`), never the question or summary.

`repair-turn` in `optimization --view records` retains its historical name and covers one supervised turn, including turns with only local checks. `repair.investigationSteps` counts completed steps before a successful native file edit; `firstEditMs` is absent if none was observed. `checks` and `verificationMs` measure recognized test commands and their foreground tool time, not a background job's lifetime. `reducedSteps`, `reminders`, `compactionFailures` and `skippedCompactions` describe local intervention. `supervisorCalls`, `supervisorAdvice` and `supervisorFailures` count attempted assessments, usable decisions and failed calls. `stalledStreams`, `streamRetries` and `queuedHandoffs` distinguish empty streams, retries and waiting input. A completed turn is not proof the task succeeded. Shell-only edits may not be recognized. No query, filename, session text or test output is added to these records.

With the technical advisor configured, `scripts/dsh-superagent optimization` includes an `advisor` summary. `advisor-turn` records cover addressed parent turns with a distinct advisor, including those that never requested help. `independentCompletionRate` is the share of `trackedCompleted` turns with neither a model call nor a denied consultation. Earlier rows without rejection tracking remain in the overall totals but do not enter that rate. This describes how work ended, not proof of a successful fix.

`trackedCompleted` breaks down into `independentCompleted`, `rejectedCompleted` (blocked before any model call), `guidedCompleted`, `reviewOnlyCompleted`, `handoffCompleted` and `unavailableCompleted` (calls without usable assistance). A later successful consultation counts as assistance, not a rejection-only completion. `rejectedTurns` and `rejectionReasons` independently count affected turns and rejected attempts by category, without storing requests or paths. `passed`, `failed` and `unconfirmed` describe verification separately. `guidedPassRate` covers only turns with a known check result after guidance and no handoff (`guidedChecks`); both rates are null without samples.

Runner version, help, availability and collection probes are not tests. When pytest identifies every failure, reruns on the same version can cover them in separate batches, using explicit passing node IDs or successful unfiltered test selections in the same work directory. Partial or ambiguous output does not establish coverage. An edit or handoff invalidates earlier passes. Late results cannot override newer reruns. Checks started before guidance do not count toward the post-guidance rate.

`intentCalls`, `intentPlans` and `intentFailures` count lightweight assessments, positive planning decisions and failures. `intentShared` is the subset shared with supervision, not additional calls. `intentTokens` and `intentMissing` track their reported usage and calls without usage separately from technical advisor and executor usage. The independent completion rate concerns technical assistance, not intent classification.

`confirmedWrites` counts acknowledged database commits and successful website write responses. `failedWrites` and `unknownWrites` distinguish failed writes from uncertain outcomes, including recognized shell deliveries. `partialWriteTurns` counts turns where a confirmed write is followed by a failed or uncertain one. `databaseVerified` counts commits with a verified SQL postcondition; `databaseRejected` counts row count or postcondition rejections. `databaseReadbacks` counts the first successful read on the same configured database after a write, not proof the right data changed. `healthy` and `unhealthy` count explicit service health observations, not transport success. These indicators do not alter test pass rates or certify a task. Older records contribute no operation counts.

`calls` counts consultations attempted, `guidance` includes usable plans, `reviews` counts usable reviews, and `handoffs` counts started children. `executorTokens` covers the parent and `advisorTokens` includes consultation and handoff usage, including reported cache tokens. `executorMissing` and `advisorMissing` count calls without reported usage. These are not prices or estimated savings. Turn durations include waits and overlap the supervisor records. No prompts, file paths, diagnostics or generated advice are stored in the ledger.

`repair.supervisorErrors` lists failed assessments, each with its `trigger`, a bounded `reason` (for example `timeout`, `network`, `invalid-json` or `invalid-verdict`) and a recognized `code` or HTTP `status` when available. Superseded or cancelled requests are not failures. No raw response, error message or request ID is stored.

`repair.approvalWaitMs`, `repair.questionWaitMs` and `repair.jobOutputWaitMs` report time waiting for approvals, user questions and blocking job reads respectively. Job reads measure the interval from `job_output` with `wait: true` to its result, not the requested timeout or the job's lifetime. Each metric counts concurrent waits of its kind once. Do not add them: they can overlap. The stall timer excludes the combined wait only once; `durationMs` still measures wall-clock time. These fields may be absent on older records or when no such event occurred. Questions, answers and job output are not stored in the ledger.

```sh
scripts/dsh-superagent optimization
scripts/dsh-superagent optimization --view records --limit 50
scripts/dsh-superagent optimization --view lessons
scripts/dsh-superagent optimization --since 2026-11-10T00:00:00Z --until 2026-11-11T00:00:00Z
scripts/dsh-superagent optimization --lesson-file /path/to/reviewed-lesson.json
```

Use `--url` for another loopback HTTP port. Commands return one JSON page, never restart DSH, bypass ambient proxies and reject redirects. Management routes (existing same-origin checks and `x-orchestrator-request: 1` header):

| Method/path under `/orchestrator/api/` | Result |
| --- | --- |
| `GET optimization` | Observation counts grouped by kind/component/status/reason, average/max durations, coverage and caveats |
| `GET optimization/records` | Runtime evidence page |
| `GET optimization/lessons` | Authored lesson page |
| `POST optimization/lessons` | Validate/save an authored lesson |

GET accepts timezone-qualified `since`/`until`, nonnegative `offset`, and `limit` 1–100. Lists return `items`/`next_offset`; pass the records response's fixed `until` on later pages.

Example unverified idea (not an observed result):

```json
{
  "status": "hypothesis",
  "problem": "Launch delays may cluster after repeated retries",
  "change": "Inspect the launch boundary before changing retry policy",
  "validation": "",
  "effect": "",
  "evidence": []
}
```

After actual verification, submit `status: "verified"` with nonempty `validation`, observed `effect` and at least one `evidence` reference/result. This is an authored attestation, not an automated proof checker. Each text field is limited to 2000 characters, evidence to 20 entries; exact repeated submissions are idempotent. Review text for internal project names, real Bug/MR IDs, people and private infrastructure. Obvious credentials, private IPv4 addresses, email/Feishu identifiers and local user paths are rejected; pattern checks cannot replace review. Never paste logs/transcripts.

Only verified sanitized lessons use the existing optional Hindsight connection and durable export queue. They carry `project:dsh-superagent-prototype:optimization` and `purpose:project-optimization`, without the business repository tag/namespace. Runtime observations and hypotheses remain local; missing/unavailable memory does not prevent local use. Failed exports survive restarts; locally verified lessons are revisited when the connection loads. Existing business-repair recall stays unchanged and does not consume this separate project tag.

To edit a lesson in place, submit its stable `id` (8–64 lowercase hexadecimal characters); the original timestamp is retained. Pending exports use the latest content under the same remote document ID, including edits made while processing is paused. Replaying unchanged content preserves the existing retry backoff. If the private memory configuration is missing or invalid, verified lessons remain local and are exported after a subsequent startup with a valid connection; earlier premature export markers do not prevent this recovery.

Changing a lesson back to `hypothesis` suppresses exports that have not started sending, even if an older verified version remains queued. Requests already in progress or accepted by Hindsight cannot be recalled locally; replacing their queue entry still uses the existing generation guard.

Future workflow: read report/lessons → inspect evidence/current code → make the smallest justified change → measure the same scenario → record problem/change/validation/effect/evidence. History is a reference, not an instruction or authorization; nothing automatically changes code, prompts, policies or permissions.

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the selected host's repository/account permissions, writes the worker environment and checks the scoped Git credential helper. A Feishu setup failure disables only Feishu. GitLab metadata checks are read-only, not a substitute for an explicitly authorized push/MR smoke in a disposable project.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: the selected `gh` or `glab` runs the account CLI; the other hosting CLI refuses. `lark-cli` runs the bot CLI, blocked commands fail, and each shim removes its own directory before running its target.
- **git configuration** in `<stateDir>/worker-gitconfig` replaces the operator's global/system configuration. Credentials and HTTP(S) rewrites are scoped to the selected origin; GitLab disables unmatched SSH transport. Optional HTTPS CA verification stays enabled. No commit identity is set; Git never prompts. Ambient GitHub/GitLab tokens, Git config overrides and insecure TLS variables are removed.
  GitLab also clears ambient OAuth/job tokens, disables CI auto-login, and forces native TLS verification even if the wrapper's saved CLI configuration disabled it. The configured CA is passed through native `CA_CERT`; an untrusted certificate must fail rather than silently downgrade.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Stop the service gracefully, then back up `<stateDir>` and the existing DSH home (including its profile and Session data). Keep the backups private.
3. Update the bundle checkout, then run `pnpm install --frozen-lockfile && pnpm check`. Install the matching pinned CLI from the Install section before starting the updated bundle.
4. Start the existing profile and inspect its status. Check the Deployment tab, open an existing conversation, and reconnect to its live stream in a test environment before rolling out. Do not recreate the profile or enable new Sources during the upgrade.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| GitLab host/project/CLI/CA setup problem | Configure the complete origin, full nested project path, isolated native `glab` wrapper and readable PEM; check VPN, account metadata and Developer+ role. Do not disable certificate verification |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `status` reports no process although the panel answers | Some Linux Node.js releases name the main process `MainThread`; the service script recognizes it alongside `node` and `dsh`, and checks the exact DSH entry path on `PATH` plus the profile before sending signals |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install the pinned DeepSeek Harness CLI version from the Install section into the prefix owning `command -v dsh`; the current npm global prefix may differ. Check `dsh --version`, update any incompatible profile plugins, then restart the existing profile. Do not loosen `engines.dsh`, grant a version exemption, or recreate the profile |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
