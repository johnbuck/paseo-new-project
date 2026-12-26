# paseo-new-project

Provisions a new project in one action: it creates the project folder under a
configured root, initialises git, installs BMAD unattended, registers the
directory as a Paseo project, creates a workspace titled
`<name> Orchestrator` (for example `my-app Orchestrator`), and starts an
orchestrator agent from a configured Paseo agent profile with a standard
delegation prompt plus your goal. When a git host is configured, it also points
the repository's `origin` remote at that host; it never commits or pushes.

## How it works

Provisioning runs as a background job on the daemon. Progress is recorded in a
marker inside the project's `.git` directory, so re-running the same name
resumes from the first incomplete step instead of duplicating work. With a git
host set, a `remote` step runs right after the resume marker and before the
BMAD install: on Gitea one prompt-free `git ls-remote` checks the name and
`git remote add` sets `origin` (the first push creates the repository); on
GitHub `gh` creates a private, empty repository named after the project's slug
and `origin` points at it. A name already taken on the host stops provisioning;
the plugin never adopts an existing repository and never changes a remote it
did not add. Projects provisioned before the step existed never gain a remote.
The BMAD install is pinned to a fixed package version (`bmad-method@6.12.4`),
never whatever is latest on npm; the version lives in one constant,
`BMAD_VERSION` in `server/provisioner.ts`. The plugin never answers permission
requests itself: Paseo already delivers a sub-agent's
pending request to its parent agent, and the plugin only adds an optional
delayed reminder to the orchestrator if a request is still pending.

`/restart-orchestrator [goal]` starts a replacement orchestrator for the project
behind the workspace it runs in, with the standard prompt rendered for a restart.
It provisions nothing and never touches an existing agent.

## Setup

Requires Paseo 0.15.0 or newer. `git` and `npx` must be on the daemon's PATH;
with the git host set to GitHub, `gh` must be too, logged in. The
default project root is `~/Projects` (change it in settings). The
orchestrator and builder agents come from your Paseo agent profiles; the
defaults are `BMAD Orchestrator` and `BMAD Build`.

## Capabilities and settings

- Project root: where new project directories are created.
- Orchestrator profile: the agent profile used to start the orchestrator.
- Builder profile: the profile the orchestrator is told to use for workers.
- BMAD tools: the tools list passed to the unattended BMAD install.
- Git host (default None): where a new project's `origin` remote points. None
  leaves the repository local only. Gitea sets `origin` on the configured
  instance, where the first push creates the repository (the instance must have
  push-to-create enabled, and new repositories take the visibility the
  instance gives push-created ones). GitHub creates a private, empty repository
  through `gh`, which must be installed and logged in on the daemon. The
  repository takes the project's directory slug, so "Demo Web App" gives
  `demo-web-app`. A name already taken on the host stops provisioning at the
  remote step; the plugin never adopts an existing repository, never changes a
  remote it did not add, and never commits or pushes.
- Gitea base address (default empty): the instance's http(s) base address
  including the owner or organisation, such as `https://git.example.com/team`.
  It carries no user information, query or hash; no token belongs in the
  settings.
- Leak guard (default off): arms Unjangled Leakguard's commit and push hooks
  in each new repository right after `git init`, from a configurable binary
  path, and adds leak guard rules to the orchestrator prompt. Provisioning
  stops at preflight if the binary is missing while this is on.
- Orchestrator prompt: the full prompt and its leak guard section are
  editable in settings, with placeholders for the builder profile, the leak
  guard section, the remote section, provenance and the fenced goal, a live
  preview, and a reset to the built-in default.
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
stores secrets. It commits and pushes nothing: a remote's first commit and
push are left to a session where the leak guard's hooks run normally, and the
plugin never classes a remote, edits the guard's store or approves its policy.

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
than those four are untested. With a git host set, an unreachable Gitea instance
reads as a free name, so `origin` is set to an address nothing verified. A taken
name, a missing `gh` or a malformed base address stops every new project at the
remote step until it is fixed or the host is set back to none; a run that fails
there leaves its directory, and a GitHub repository an earlier step of the run
created stays on GitHub for the re-run to use, since the plugin removes nothing.
On Gitea the taken-name check needs the daemon's git to read the namespace, and an
empty repository of that name would be filled by the first push if the check could
not see it. Until a project's first push, Paseo's own background fetch on its
workspace fails and retries with backoff (seen on Paseo 0.22.3).

## Development

```bash
npm install
npm test
npm run typecheck
```

Unit tests cover the server, shared and client logic, written for the Node test runner
(`node --test`, Node 26 native TypeScript). Run `npm test` and
`npm run typecheck` before installing (`paseo plugin install /path/to/this/checkout`).
The BMAD installer version is pinned
via `BMAD_VERSION` in `server/provisioner.ts`; bump that one line (and the
exact-argv test) to upgrade.
