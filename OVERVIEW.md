# paseo-new-project

Provisions a new project in one action: it creates the project folder under a
configured root, initialises git, installs BMAD unattended, registers the
directory as a Paseo project, creates a workspace titled
`<name> Orchestrator` (for example `my-app Orchestrator`), and starts an
orchestrator agent from a configured Paseo agent profile with a standard
delegation prompt plus your goal.

## How it works

Provisioning runs as a background job on the daemon. Progress is recorded in a
marker inside the project's `.git` directory, so re-running the same name
resumes from the first incomplete step instead of duplicating work. The BMAD
install is pinned to a fixed package version (`bmad-method@6.12.4`), never
whatever is latest on npm; the version lives in one constant, `BMAD_VERSION`
in `server/provisioner.ts`. The plugin
never answers permission requests itself: Paseo already delivers a sub-agent's
pending request to its parent agent, and the plugin only adds an optional
delayed reminder to the orchestrator if a request is still pending.

`/restart-orchestrator [goal]` starts a replacement orchestrator for the project
behind the workspace it runs in, with the standard prompt rendered for a restart.
It provisions nothing and never touches an existing agent.

## Setup

Requires Paseo 0.15.0 or newer. `git` and `npx` must be on the daemon's PATH.
The default project root is `~/Projects` (change it in settings). The
orchestrator and builder agents come from your Paseo agent profiles; the
defaults are `BMAD Orchestrator` and `BMAD Build`.

## Capabilities and settings

- Project root: where new project directories are created.
- Orchestrator profile: the agent profile used to start the orchestrator.
- Builder profile: the profile the orchestrator is told to use for workers.
- BMAD tools: the tools list passed to the unattended BMAD install.
- Leak guard (default off): arms Unjangled Leakguard's commit and push hooks
  in each new repository right after `git init`, from a configurable binary
  path, and adds leak guard rules to the orchestrator prompt. Provisioning
  stops at preflight if the binary is missing while this is on.
- Orchestrator prompt: the full prompt and its leak guard section are
  editable in settings, with placeholders for the builder profile, the leak
  guard section, provenance and the fenced goal, a live preview, and a reset
  to the built-in default.
- Escalation delay: seconds a permission request stays unanswered before the
  plugin reminds the orchestrator once.
- Agent tools (default off): offers `new_project` and the read-only
  `orchestrator_prompt` to every top-level agent (any agent with no parent);
  sub-agents get neither. `orchestrator_prompt` returns the exact prompt a
  new orchestrator would receive, without creating anything. While the
  toggle is on, every plugin start, stop, or reload reopens open agent
  sessions once, before their next idle prompt; switching the toggle does
  the same.
- Agent tool daily cap (default 3): the most projects per day agents may
  create through `new_project`, counted from the resume markers under the
  root so reloads and restarts reset nothing. 0 turns agent-created projects
  off; the slash command and Command Center form are never capped.
- Restart orchestrator: `/restart-orchestrator [goal]` in any workspace's
  composer starts a fresh orchestrator agent for that project from the
  configured profile. Without a goal the orchestrator is told to derive the
  goal from the project's existing BMAD documentation. The agent goes to the
  project's Orchestrator workspace, or one is created on the project root. It
  creates nothing else and never inspects, archives, messages or reconfigures
  an existing agent; each run adds one orchestrator. Its leak guard section
  follows the repository's own hooks, not the leak guard setting.

The plugin never allows or denies permission requests and never prints or
stores secrets.

## Known limits

Permission surfacing depends on the worker harness and, for OpenCode, on the
user's OpenCode permission config: actions the config allows surface nothing,
ask-rule matches pend in Paseo, and hard denials are resolved inside OpenCode
(`auto_accept` is observed `false` for MCP-created workers; the adapter's
on-default applies only to daemon-internal unattended creates such as schedule
runs). Pi and Hermes auto-allowed the few plain bash writes observed; neither
config was audited, and Pi failed as an orchestrator in the runs tried, so it
is not recommended for that role. Guardrails or harness
refusals can happen before Paseo sees anything, so workers must report
refusals themselves. While the agent-tools toggle is on, every plugin start,
stop, or reload reopens open agent sessions once, and OpenCode agents do not
receive plugin session tools at all; agent-created projects cost tokens and
disk, bounded by the daily cap (which also bounds the chain of projects the
plugin's own orchestrators could create, since they are top-level too).
Command Center
items need an open workspace, and at phone widths the
sidebar can cover a form opened from the Command Center until it is closed.
Only Claude Code, OpenCode, Pi and Hermes have been exercised; providers other
than those four are untested.

## Development

```bash
npm install
npm test
npm run typecheck
```

Tests are unit tests for the server modules, written for the Node test runner
(`node --test`, Node 26 native TypeScript). Run `npm test` and
`npm run typecheck` before installing (`paseo plugin install /path/to/this/checkout`).
The BMAD installer version is pinned
via `BMAD_VERSION` in `server/provisioner.ts`; bump that one line (and the
exact-argv test) to upgrade.
