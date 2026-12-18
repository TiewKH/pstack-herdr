# Herdr execution mapping

When `HERDR_ENV=1` or `HC_TERMINAL_ID` is set, pstack delegation uses the executable `scripts/herdr/dispatch.ts`. Do not use Claude Code `Agent`/`Task` or Codex `spawn_agent` for a delegation that this dispatcher can represent.

This is a structural runtime rule, not a session-start hint. Skills and playbooks keep their native spawn language. This file is the translation, the same way `codex-tools.md` is the Codex translation.

The dispatcher talks to Herdr itself and owns pane creation, profile environment, agent startup, prompt delivery, lifecycle waiting, output reads, and delegation depth.

## Runtimes

Herdr comes in two forms, and the dispatcher picks one from the environment. The commands, flags, roles, and JSON below are the same in both.

| Runtime | Detected by | Workers run as |
|---------|-------------|----------------|
| Herdr TUI (`herdr`) | `HERDR_ENV=1` | Herdr panes, driven through the `herdr` binary |
| Herdr app (`herdr-app` over `herdr-core`) | `HC_TERMINAL_ID` (with `HC_TERMINAL_SOCKET`) | `herdr-core` terminals, driven over the socket in `HC_TERMINAL_SOCKET` and shown as tabs in the app |

A TUI pane opened inside an app terminal carries both variables; the TUI wins there because it is the inner runtime.

The dispatcher is for Claude Code and Codex coordinators. A Pi coordinator whose sheet has a `pi agent host: hc` line keeps its own `agent` tool in the Herdr app: the Pi extension already runs each child as an `hc` terminal, as [`pi-tools.md`](pi-tools.md) describes, so this mapping does not apply to it.

In the Herdr app:

- A worker is an `hc` terminal named `--name`, started with its brief as the CLI's launch prompt, so there is no readiness race and no retyping. Codex workers start with `--no-daemon`, as herdr-core requires.
- `--placement tab` (the default) opens the worker as a background tab in the caller's space; `--placement split` puts it in the caller's tab. `--direction` is ignored; the app lays out splits. A caller with no space (an `hc` terminal outside the app) starts hidden workers; `hc attach <name>` shows one.
- herdr-core starts programs with its own login environment, so the dispatcher passes the caller's `PATH` (and `PSTACK_HERDR_ROUTES`) with the profile's `env`. A profile's default config home is dropped when herdr-core's environment leaves that variable unset, and passed when it names another account.
- Completion is the CLI's own status report: a worker is settled once its first turn ends (`done` or `idle` with a turn count above zero), `blocked`, `error`, or `exited` when its program ended or was lost. A Codex composer that reports `idle` while booting is not settled. Results carry `terminal` (the `hc` address) where the TUI carries `pane`; `paneClosed` means the worker's terminal was ended and removed.
- `unknown` means the budget ended before the worker started its task, for example when a dialog waits before its first turn. Open its tab, answer it, and `--collect` the worker.
- To end an app worker by hand, run `hc kill <name>` and then `hc rm <name>`.

## The Agent gate

A `PreToolUse` hook on `Agent` (`herdr-agent-gate.sh` under the plugin hooks directory) enforces this mapping on Claude Code. With `HERDR_ENV=1`, and `herdr` and `bun` both found (`bun` on PATH or at `~/.bun/bin/bun`), it denies the call and returns the dispatcher command when the call belongs to a pstack workflow in this turn: a pstack skill was loaded since the user's last prompt, by a `Skill` call or a `/pstack:` command, or the call names a `pstack:` subagent type. Other `Agent` calls stay native. A pstack workflow that carries on into a later turn without loading a skill again still follows this mapping; the gate just stops enforcing it there. In a Herdr app terminal (`HC_TERMINAL_ID`) it needs `bun` and `HC_TERMINAL_SOCKET` instead of `herdr`. If one is missing it allows the call and says which. Outside Herdr it is silent. `PSTACK_HERDR_ALLOW_NATIVE_AGENT=1` bypasses it for a delegation the dispatcher cannot represent.

## Tool actions

| pstack / Claude action | Herdr equivalent |
|------------------------|------------------|
| Dispatch a subagent (`Agent` / `Task`) | `herdr/dispatch.ts` |
| Dispatch N parallel subagents in one turn | N dispatcher processes launched concurrently without `--wait`, then `--next` |
| `subagent_type` | not passed; pass the semantic pstack `--role`, and carry a typed agent's contract in the brief |
| `subagent_type: "pstack:poteto-agent"` | after the `worker.md` line, the brief states the agent's contract: the worker is a delegate of a poteto-mode run, the coordinator owns the playbook and the todolist, and before any work it reads `SKILL.md` in the coordinator's `poteto-mode` folder in full, given by absolute path, including the Principles index |
| `model` | omit unless overriding; `--role` selects a profile from `~/.config/pstack-herdr/routes.yaml` |
| `effort` (a role's `@level`) | omit unless overriding with `--effort <level>`; a routed profile's `effort` becomes `--effort <level>` for Claude workers or `-c model_reasoning_effort="<level>"` for Codex workers |
| `readonly: true` | `--readonly` |
| `isolation: "worktree"` / exclusive branch | caller creates the worktree or branch, then passes it as `--cwd` |
| `run_in_background: true` | omit `--wait`; collect with `--next` |
| Wait for a subagent result | `--wait` for one worker; `--next` for the first of several |
| The `Agent` tool rejects a model | a dispatch that errors on its model, or a worker whose output says its model is unknown or unavailable, counts as the rejection; apply the calling skill's fallback, such as replacing or dropping an arena seat, instead of ending the run. Without `--model` the model came from `routes.yaml`, so also tell the user which profile failed and to fix it with `/setup-pstack` |
| First kickoff line, `Read <path>/worker.md before anything else.` | first line of the `--prompt-file` brief, with the absolute path of the coordinator's `poteto-mode` folder; `--readonly` adds its no-write constraint above that line and does not replace it. A worker that starts its own agent follows the same rule through the dispatcher |
| A second opinion or reviewer on a model from another family | `--kind` naming the other CLI than the first worker's `kind` in its dispatch result (`claude` or `codex`), or `--profile` naming a profile of another family; when the role's pool has none, say the opinion ran on the same family |
| Steer or resume a running agent (`SendMessage`) | no dispatcher equivalent; answer a `blocked` worker in its Herdr pane, or collect the worker and dispatch a follow-up whose brief carries the earlier output |

Write substantial worker prompts to a temporary file, then invoke:

```bash
bun <poteto-mode>/scripts/herdr/dispatch.ts \
  --role <role> \
  --name <unique-agent-name> \
  --prompt-file <brief.md> \
  --cwd <checkout-or-worktree> \
  --wait
```

`--readonly` prepends a no-write constraint to the prompt and passes Claude `--disallowedTools Write,Edit` or Codex `--sandbox read-only`. The brief must still prohibit writes.

Use `--profile`, `--kind`, `--model`, or `--effort` only to override routing deliberately. `--kind` narrows the role's pool to profiles of that CLI and fails when the pool has none. A `--model` that belongs to the other CLI (`gpt-*` on Claude, `claude-*` or a Claude family name on Codex) fails before a pane opens.

When you do pass `--model`, pass the model name only. Strip an `@<level>` suffix and pass the level as `--effort`. Never pass `auto` or `inherit-parent`; omit `--model` for them. Also pass `--kind` for the model's CLI, because a role's pool can mix both: `claude` for `claude-*` IDs and the Claude family names, `codex` for `gpt-*`, `codex-*`, and `o<digit>` IDs.

### Model panels

Herdr delegation does not read `pstack-models.md`, so panel lines such as `arena runners`, `interrogate reviewers`, and `arena cross-judge pool` do not pick Herdr models, and neither do single-role lines such as `thermos reviewers` and `no-comments reviewer`. Dispatch one worker per seat the skill asks for, each with a distinct `--name` and no `--model`. The role's profile pool supplies the panel's models, and a `spread` pool spreads the seats across them. Read each worker's `profile` from its dispatch result, and say in the verdict when several seats ran on the same profile, because the panel was less diverse than the skill intends.

An `orca seats:` line in a Claude Code sheet adds Orca workers to arena's Phase B only in an Orca terminal, and a Herdr pane is not one, so [orca-seats.md](orca-seats.md) does not apply here. To put Codex on an arena or interrogate panel inside Herdr, give the `arena-candidate` or `reviewer` role a Codex profile in `routes.yaml`.

For parallel fan-out, launch dispatcher processes concurrently rather than dispatching one and waiting before starting the next. Each dispatcher creates its own Herdr pane and agent. Without `--wait`, a dispatcher returns as soon as its prompt lands.

## Collecting background workers

Never sleep and re-check a worker. Block on `--next` instead:

```bash
bun <poteto-mode>/scripts/herdr/dispatch.ts --next <name> [<name> ...] --timeout <ms>
```

It returns as soon as any named worker settles. Herdr pushes each worker's status changes to it, and it reads a Codex worker's rollout every second. It reads and closes every worker that has settled, then prints `{"settled": [...], "pending": [...]}`. Each `settled` entry has the same fields as a `--collect` result, or `agent` and `error` when that worker could not be read. Act on each settled entry, then call `--next` again with the `pending` names until none are left. A budget that ends with nothing settled returns an empty `settled` and every name in `pending`. `--next` only watches. A stopped `--next` or one whose budget ends leaves every worker open, so a shell tool's own timeout loses no work. Pass each name to one `--next` at a time.

On Claude Code, `--next` can run as a background Bash command. Its exit wakes you, as a background `Agent` completion would. On Codex, run it in the foreground. If the shell tool returns while `--next` is still running, keep reading that same process rather than starting a second one.

## Roles

Use these role names consistently:

- `explorer`
- `implementation`
- `difficult-implementation`
- `judgment`
- `reviewer`
- `arena-candidate`
- `arena-judge`
- `verifier`
- `subcoordinator`

## Isolation

The caller chooses `--cwd`. Read-only workers may share the current checkout. Concurrent writers must receive separate worktrees or otherwise isolated writable paths before dispatch. Arena candidates are always isolated.

## Worker environment

A profile's `env` reaches the worker pane as `--env` flags, except a config home equal to the CLI's default (`CLAUDE_CONFIG_DIR=~/.claude`, `CODEX_HOME=~/.codex`), which the dispatcher drops unless the shell that started Herdr exports a different home for that variable. Claude Code keeps its onboarding state in `$CLAUDE_CONFIG_DIR/.claude.json` once the variable is set, so a worker given the default home boots into first-run onboarding and the prompt lands on a menu. A separately authenticated home such as `~/.claude-a` still passes through; complete its onboarding once by hand.

## Codex workers that delegate

A worker that delegates reaches Herdr over a local socket, and Codex's `workspace-write` sandbox blocks that socket while its network is off. A Codex profile routed to `subcoordinator` therefore needs `network_access = true` under `[sandbox_workspace_write]` in that profile's `$CODEX_HOME/config.toml`. Without it, the nested dispatch fails with `Operation not permitted` (Herdr TUI) or `ECONNREFUSED` (Herdr app), and the dispatcher appends this fix to the error when Codex reports its sandbox network as disabled. Route the role to a Claude profile instead when the setting is not wanted.

## Result handling

The prompt-delivery, transcript, and rollout checks below are how the TUI runtime proves a turn ran. The Herdr app runtime reads the CLI's own status and turn count instead, as **Runtimes** describes; its statuses, `--keep-pane`, `--collect`, and signal handling otherwise match.

When the prompt is not accepted or not delivered, the dispatcher reads the worker's visible screen, closes the pane, and puts that screen in the error, so a stuck onboarding menu or trust prompt is visible from the caller.

With `--wait`, the dispatcher returns JSON containing the Herdr agent name, pane, selected profile, kind, nesting depth, lifecycle status, blocked flag, `paneClosed`, and recent agent output. A verified `done` or `idle` worker closes after the dispatcher reads its output. A Codex worker counts as `done` only when its rollout records `task_complete` after the marker line the dispatcher appends to its prompt, and its output is that turn's final message. Pass `--keep-pane` to retain one for inspection. A cleanup failure makes the dispatch fail instead of reporting a result with a leaked pane.

`blocked: true` is not completion. Inspect the worker in Herdr and resolve the approval or question. `unknown` is not proof of completion; it is the status Herdr reported. `working` means the wait budget ran out with the worker still running. The dispatcher leaves `working`, `blocked`, and `unknown` panes open. Finish a `working` worker through the dispatcher, not raw `herdr` commands, so its pane closes when it is done:

```bash
bun <poteto-mode>/scripts/herdr/dispatch.ts --collect --name <agent-name> --timeout <ms>
```

It returns the same settled JSON without `profile` and `depth`, and leaves the pane open again if the worker is still running when the budget ends. Close a pane with `herdr pane close <pane>` (in the app, `hc kill <name>` then `hc rm <name>`) only when the work is no longer wanted. A dispatcher stopped by SIGTERM, SIGINT, or SIGHUP while it waits on a worker, in a dispatch or a `--collect`, closes that worker's pane before it exits; SIGKILL cannot be caught and still leaks the pane.

`--timeout` and `orchestration.default_timeout_ms` are one budget applied to `agent start` readiness (at most the 300000 ms Herdr accepts) and to the `agent wait` that follows a prompt. Before typing, the dispatcher waits for the worker to report idle (or `unknown` or `done` for Codex: Herdr 0.9.2+ never reports a ready Codex composer as idle, and 0.9.3 reads a fresh one as `done`), then counts the prompt delivered once the agent leaves idle (`working`, `blocked`, or, for Claude, `done`) within `PSTACK_HERDR_DELIVERY_WINDOW_MS` (default 8000), retrying the prompt once. A prompt that never lands is an error that carries the screen, never a `done` over an empty composer.

The dispatcher refuses to run outside Herdr (neither `HERDR_ENV=1` nor `HC_TERMINAL_ID`) and refuses recursive delegation at the configured depth limit. It owns the pane through prompt acceptance; a start or prompt failure closes that pane.

## Per-skill notes

Most skills need only the table above. These need one more mapping:

| Skill | On Herdr |
|-------|----------|
| `how` | The one explainer uses `--role explorer --readonly --wait`. |
| `interrogate` | Adversaries run arena's Phase A and B steps but use `--role reviewer`, not `arena-candidate`, with no `--model` (see Model panels). They run without `--readonly`, each with its own worktree as `--cwd`, because they write repros there. |
| `arena` | Candidates use `--role arena-candidate` with an isolated `--cwd`. The judge uses `--role arena-judge --readonly`. Routing does not check the judge's family, so name the judge's profile and model, from the dispatch result, in the synthesis note, and say when it shares the coordinator's family. |
| `swarm` | Writers use `--role implementation`. Read-only workers use `--role explorer --readonly` or `--role verifier --readonly`. |
| `automate-me` | Transcript-mining workers use `--role explorer --readonly`; launch slices concurrently and collect only their structured findings. |
| `maintain-verification-skill` | Source-wave workers use `--role explorer --readonly`, one per feature, launched concurrently. The coordinator still owns all live app driving. |
| `show-me-your-work` | The cross-model audit uses `--role reviewer --readonly`, on another family as the Tool actions table describes, not by relying on `spread`. |
| `recall` | Transcript-slice workers use `--role explorer --readonly`, launched concurrently. Keep raw transcript reads inside the workers and return only the requested summaries. |
| `no-prose` | The blinded ablation follows the Eval row: each replicate of Conditions A, B, and C is a `--role arena-candidate` dispatch with its own clean-commit `--cwd`, launched concurrently and collected with `--next`, and the judge is a `--role arena-judge --readonly` dispatch. Read the judge's profile and model from the dispatch result and say in the scorecard when it shares the candidates' vendor. |
| `no-comments` | Use `--role reviewer --readonly`. Build the worker brief from `poteto-mode/references/agents/comment-sicko.md` plus the requested scope; Herdr has no Claude `subagent_type`, so do not silently drop that reviewer contract. |
| `thermos` | Both reviewers use `--role reviewer --readonly`, launched concurrently without `--wait` and collected with `--next`. Build each brief from `poteto-mode/references/agents/thermo-nuclear-review-subagent.md` or `poteto-mode/references/agents/thermo-nuclear-code-quality-review-subagent.md` plus the same scoped diff and file contents; Herdr has no Claude `subagent_type`, so do not silently drop either reviewer contract. A read-only worker cannot write the code-quality report files, so tell that reviewer to return the summary and each detail report in its output, then write them to `/tmp/<project>-thermo/` yourself. |
| Feature / bug-fix / refactoring / perf-issue / hillclimb | Implementation delegates use `--role implementation`, or `difficult-implementation` for concurrency, algorithms, or cross-cutting work, with an exclusive writer `--cwd`. |
| A second opinion, a `judgment and prose` step, or the `strongest judgment` exception | `--role judgment`, with `--readonly` when the worker writes nothing. Route the role to the strongest profile; poteto-mode's rule on when `strongest judgment` may run still applies. |
| Eval | Candidates use `--role arena-candidate` in sanitized directories, one dispatch per trial of each `(task, model)` cell, launched concurrently and collected with `--next`. The judge uses `--role arena-judge --readonly`. The playbook wants a judge from a vendor other than yours, and routing does not check that, so read the judge's profile and model from the dispatch result, name them in the reply, and say when the judge shares the coordinator's family. |
| Autopilot / a `figure-it-out` program | Owners that must themselves delegate use `--role subcoordinator`. Direct writers use `--role implementation`. Verifiers use `--role verifier --readonly`. |
| Autonomous run | The watcher uses `--role explorer` without `--wait`, collected with `--next`. |

## Native fallback

When `HERDR_ENV` is not `1` and `HC_TERMINAL_ID` is unset, follow the normal Claude Code behavior or the Codex mapping in `codex-tools.md`. Herdr is not contacted from outside a Herdr-managed pane or terminal.
