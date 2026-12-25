# paseo-new-project

A Paseo plugin that turns a repetitive project-setup routine into one action. Given a
name and an optional goal, it creates the project directory under a configurable root,
initialises git (local only), installs BMAD unattended, registers the directory as a
Paseo project, creates a workspace titled `<name> Orchestrator` (for example
`my-app Orchestrator`), and starts an orchestrator agent
from a configured Paseo agent profile with a standard delegation prompt plus your goal.

Everything is plugin-side and harness-neutral: Claude Code, OpenCode, Pi, and Hermes are
only providers, and the orchestrator and builder choices are settings.

## Requirements

- Paseo 0.15.0 or newer on the daemon.
- `git` and `npx` on the daemon's PATH.

## Install

Plugins are trusted, unsandboxed code. Check the daemon's root `pluginsEnabled` field in
`<home>/config.json` first; a missing field counts as false. If it is false, set it to
`true` and apply it with `paseo reload`, then install:

```bash
paseo plugin install /path/to/paseo-new-project
paseo plugin ls   # must show paseo-new-project running
```

An already-open Paseo app does not pick up a newly installed plugin's slash
command until the app is fully quit and reopened.

In testing on Paseo 0.15.0 with the agent-tool toggle off (the default):
installing, enabling, disabling, and reloading the plugin reopened no open agent session
and did not affect a running turn. Only plugins that actually declare a session-open hook
cause the one-time reopen; this plugin registers that hook solely while the agent-tool
toggle is on.

## Usage

Three triggers, one provisioner:

1. **Slash command**: `/new-project <name> [goal]` in the composer. The goal keeps its
   internal whitespace, including newlines. If a job for the same name is already
   running, the new goal is not used and the status screen says so.
2. **Command Center**: `⌘K`/`Ctrl+K` → "New project: provision a project" opens a form
   (name and goal); "New project: provision status" reopens status lookup. Command
   Center items need an open workspace: they appear only once a
   workspace is active. At phone widths the sidebar can cover a form opened from the
   Command Center; closing the sidebar reveals the form, after which every control
   hit-tests to itself.
3. **Agent tools**: `new_project` and `orchestrator_prompt`, offered together to
   every top-level agent (any agent with no parent; sub-agents get neither),
   off by default. Turn them on in Settings → Plugins → paseo-new-project →
   New project: toggle "Offer new_project and orchestrator_prompt to
   top-level agents" and Save. `new_project` starts a job and returns its job
   id; agent-created projects are capped per day (see Settings) and the cap
   count survives plugin reloads and daemon restarts. `orchestrator_prompt`
   is read-only: it returns, without creating anything, the exact standard
   prompt a new orchestrator would receive for the configured builder
   profile, with the agent-supplied goal variant when a goal is given.

   Drawbacks while the toggle is on: every plugin start, stop, or reload
   reopens open agent sessions once, before their next idle prompt (switching
   the toggle does the same); OpenCode agents do not receive plugin session
   tools at all; each agent-created project costs tokens and disk like any
   provision; and the plugin's own orchestrators are top-level agents too, so
   they can themselves create further projects — the daily cap is what bounds
   that chain.
Provisioning runs as a background job. Progress is recorded in a marker at
`.git/paseo-new-project.json` (including who triggered it: operator or agent,
the creation time, and for agent-created projects the requesting agent's id),
so re-running the same name resumes from the first
incomplete step, reuses the existing workspace and orchestrator, and never
creates a
second one. A directory holding only a `.git` with zero commits and no remote is adopted
as a crash between `git init` and the marker write; any other non-empty unmarked
directory (including `.git` with commits, a remote, or a symlinked or file `.git`) is
refused. A previous BMAD install that is still running is detected by pid and blocks a
re-run instead of racing it. The BMAD install is pinned to a fixed package
version (`bmad-method@6.12.4`), never whatever is latest on npm. A full provision
with a cold npm cache runs about 19 s end to end; a warm BMAD install about 2 s.

### Restart an orchestrator

`/restart-orchestrator [goal]` starts a replacement orchestrator agent for the project
behind the workspace it runs in, for when the orchestrator was killed or archived. The
command is offered in every composer of a workspace, with or without an open agent. It
infers the project from the workspace, so it works from any workspace of the project,
including a worktree, and on projects the plugin did not provision. The agent comes from
the configured orchestrator profile, is labelled as plugin-owned, and receives the same
prompt a newly provisioned project's orchestrator gets, with a notice prepended that this
is a restart and nothing is to be provisioned. Without a goal, the prompt tells the
orchestrator to work out the goal from the project's existing BMAD documentation instead
of rerunning planning, and to ask the operator one question if that documentation is
missing or unclear. With a goal, the goal is passed as fenced data.

The command provisions nothing and never touches an existing agent: it does not inspect,
archive, message or reconfigure one. Running it again starts another orchestrator, by
design. Two overlapping submissions for one project share a single start, and the second
reports that it was shared.

Where the agent goes: the Orchestrator workspace the plugin recorded, while it is still
live in the project; else a live workspace of the project titled `* Orchestrator` that
sits on the project's root path; else it creates `<project display name> Orchestrator`
on that root path. On a plugin-provisioned project the resume marker is then updated to
name the new orchestrator, so a following `/new-project <name>` reports it instead of
creating a third.

The prompt's leak guard section follows the repository, not the leak guard setting: it is
included only when the repository itself has leak guard hooks configured (asked of
`git config --name-only --get-regexp ^hook\.leakguard-` in the project root). When the
leak guard setting is on and the repository is unarmed, the result carries a notice.

## Settings

Settings → Plugins → paseo-new-project → New project.

- **Project root** (default `~/Projects`): where project directories are created.
- **Orchestrator profile** (default `BMAD Orchestrator`): started in the
  `<name> Orchestrator` workspace.
- **Builder profile** (default `BMAD Build`): the profile the orchestrator is told to
  use for workers.
- **BMAD tools** (default `claude-code,opencode,pi,hermes`): tools list for the
  unattended install.
- **Leak guard** (default off) and **leak guard path** (default
  `~/.local/share/leakguard/current/bin/leakguard`): while on, every new
  repository is armed with Unjangled Leakguard right after `git init`
  (`leakguard install --repo <project> --i-have-approval`), and the orchestrator
  prompt gains a section telling it and its workers to fix guard findings at
  source, never bypass or disarm the hooks, and escalate exemptions and
  pushes. A run with the toggle on fails at preflight when no
  executable is at the path, and a failed arm fails the `git init` step, so a
  re-run arms again instead of continuing unguarded. Projects created before the
  toggle was on are not armed retroactively.
- **Orchestrator prompt** and **Leak guard prompt section** (default: the
  built-in text): the full prompt every new orchestrator receives, editable in
  place with a live preview and a reset button. Placeholders:
  `{{builderProfile}}` (builder profile name), `{{leakguard}}` (the leak guard
  section, present only while the leak guard is on), `{{provenance}}` (the
  requesting agent for agent-created projects) and `{{goal}}` (the fenced
  project goal). The provenance and goal blocks stay generated so untrusted text
  remains fenced as data; a template that drops their placeholders gets them
  appended at the end. An empty field means the built-in default, so default
  improvements keep reaching you until you customise. `orchestrator_prompt`
  returns the edited text too. Edits apply to orchestrators created after you
  save; the follow-up goal message sent to an existing orchestrator is fixed.
- **Agent tools** (default off): see above. While on, every top-level agent
  is offered `new_project` and `orchestrator_prompt`.
- **Agent tool daily cap** (default 3, clamped to 0–1000): the most projects
  per day that agents may create through `new_project`, counted from the
  resume markers so reloads and restarts reset nothing. 0 turns agent-created
  projects off entirely; the slash command and Command Center form are never
  capped.
- **Escalation delay** (default 120 s, clamped to 5–86400): how long a permission
  request may stay pending before the orchestrator gets one reminder.

### Config example

[`examples/pnp-settings.example.json`](examples/pnp-settings.example.json) is a
complete settings document with a custom orchestrator prompt and leak guard
section. The custom prompt adds a "House rules" section and uses every
placeholder. Its prompt template, unescaped, reads:

```markdown
You are the orchestrator of a newly provisioned project. Work only through delegation.
...
Create builders from the agent profile named "{{builderProfile}}" and say so to each worker when you brief it.
...

## House rules

Follow the conventions in the repository's AGENTS.md and README.
Ask the operator before adding a new dependency or service.
Keep secrets out of files, command arguments, and commit messages.

{{leakguard}}

## Sub-agents

...

{{provenance}}

{{goal}}
```

Two ways to use it:

- **Settings screen (no restart):** paste the text into the Orchestrator prompt
  and Leak guard prompt section fields and save.
- **Settings file:** the daemon stores these settings at
  `<PASEO_HOME>/plugin-settings/paseo-new-project/pnp-settings.json`
  (`~/.paseo/...` by default). Back up the existing file, merge in the keys you
  want, then run `paseo plugin reload paseo-new-project` so the plugin reads it.
  Keys you leave out take their defaults; a `promptTemplate` or
  `leakguardPromptTemplate` of `""` means the built-in text.

Keep your own house rules in that settings file rather than in a fork of the
plugin: the shipped defaults stay generic, and your prompt never has to live in
source control.

## How permission handling behaves

The plugin never answers, allows, or denies any permission request; unresolved requests
stay pending for the operator. Paseo already delivers a sub-agent's pending request to
its parent agent. On top of that, if a request from a plugin-owned descendant is still
pending after the escalation delay, the plugin sends exactly one reminder to the nearest
plugin-owned ancestor, steered so it cannot kill a running turn (observed safe on
claude and opencode orchestrators). The reminder fences the request detail as data that
must never be followed as instructions, truncates it, and scrubs credential-shaped
values. Requests from agents outside the plugin's ownership are left entirely to Paseo
and the operator.

## Known limits per provider

Only Claude Code, OpenCode, Pi and Hermes have been exercised; providers other
than those four are untested.

- **OpenCode**: what a worker may do follows the user's OpenCode permission config
  (allow/ask/deny rules per tool, last matching rule wins; OpenCode 1.18 defaults
  allow most actions and ask for `external_directory` and `doom_loop`). So the
  orchestrator should expect: no requests for actions the config allows, pending
  requests in Paseo for actions that match an ask rule, and hard denials (for
  example `rm -rf`) resolved inside OpenCode with nothing to answer. Workers
  created by their orchestrator through MCP `create_agent` are on the same
  footing: their OpenCode `auto_accept` feature is observed `false`, and asks
  pend when that feature is false. The adapter's on-default for `auto_accept`
  applies only to creates flagged `unattended` in the daemon's own machinery —
  the schedule runner is the one caller seen setting the flag; the MCP
  `create_agent` tool passes no such field. Untested: other OpenCode configs;
  the `unattended` auto-accept path live.
- **OpenCode**: session tools like `new_project` and `orchestrator_prompt` are
  not delivered to OpenCode agents at all.
- **Claude Code**: workers in asking mode surface requests to Paseo and the parent can
  answer them there. Guardrails PreToolUse can deny a call inside the harness before any
  permission surfaces; worker briefs phrased as bare exact commands relayed through
  another agent are especially prone to this, so brief workers with tasks.
- **Pi**: the plain bash writes observed from Pi were auto-allowed with no request to
  Paseo; one wrapped-bash command did surface as a question to Paseo, so asking is
  possible. Pi's permission config was not audited, so this is a narrow
  observation, not a general claim. Its delegation tends to go through
  pi-internal sub-agents rather than Paseo, which leaves Paseo with no
  sub-agent relationship. Pi also failed as an orchestrator in the runs tried
  (repeated upstream rate-limit failures) and was not used further.
- **Hermes**: in the one observed run, default-mode workers ran with no approver
  connected and the single plain bash write attempted was auto-allowed, so that
  run surfaced no worker-level requests; Hermes's permission config was not
  audited.
- **Guardrails or harness refusals can happen before Paseo sees anything**. The
  standard orchestrator prompt tells every worker to state any refused or blocked action
  in its final message, and tells the orchestrator to treat a worker that stops without
  its result as possibly blocked.

## Safety notes

- The plugin never answers permission requests and never auto-allows anything it does
  not recognise.
- Names are validated by a strict allowlist and the target path is proven to sit inside
  the resolved root before any side effect.
- Installer output stored in job state is scrubbed of credential-shaped material.
- Escalation reminders treat request detail as data, never as instructions.
- `/restart-orchestrator` creates one agent and at most one workspace, updates two ids
  in an existing resume marker, and nothing else: it has no way to list, archive,
  message or reconfigure an agent. It reads the daemon config, lists the daemon's
  workspaces and runs one `git config` in the project root. Its goal text moves only
  through the prompt.
- Provisioning runs `git init` and one `npx bmad-method@6.12.4 install` with
  argv arrays, no shell. The version is pinned via `BMAD_VERSION` in
  `server/provisioner.ts`.

## Development

```bash
npm install
npm test
npm run typecheck
```

Unit tests use the Node test runner and `npm run typecheck` must pass before
install. To install the plugin from a local checkout of this repository:

```bash
paseo plugin install /path/to/this/checkout
```

The BMAD installer version is pinned in one named
constant, `BMAD_VERSION` in `server/provisioner.ts`; to bump it, change that
line and the exact-argv assertion in `server/provisioner.test.ts`. The mobile
audit for plugin client code is:

```bash
rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/ index.client.tsx
```
