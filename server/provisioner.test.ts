import assert from "assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SettingsValues } from "../shared/settings.ts";
import { runProvision, toolOnPath, type ProvisionerSdk } from "./provisioner.ts";
import { argMatch, RecordingExec, type ExecCall } from "./test-helpers.ts";
import { MARKER_PATH } from "./validate.ts";

interface WorkspaceAgentCreateInput {
  config: Record<string, unknown>;
  title?: string;
  labels?: Record<string, string>;
  prompt?: string;
}

export class FakeSdk {
  agentProfiles: unknown[] = [
    { name: "BMAD Orchestrator", provider: "claude", model: "opus" },
    { name: "BMAD Build", provider: "opencode", model: "glm" },
  ];
  workspacesCreated: { title: string; source: { kind: string; path: string } }[] = [];
  agentsCreated: (WorkspaceAgentCreateInput & { workspaceId: string; cwd?: string })[] = [];
  agentSends: { agentId: string; text: string }[] = [];
  /** Listing stores: what a `workspaces.list` / owned `agents.list` would return. */
  workspaceStore: { id: string; directory: string; archivingAt: string | null }[] = [];
  agentStore: { id: string; cwd: string; archivedAt: string | null }[] = [];
  private statuses = new Map<string, string>();
  private archived = new Set<string>();

  setAgentStatus(id: string, status: string) {
    this.statuses.set(id, status);
  }

  dropAgent(id: string) {
    this.archived.add(id);
  }

  private workspaceDirectory(id: string): string | null {
    const index = Number(id.replace(/^ws-/, "")) - 1;
    return this.workspacesCreated[index]?.source.path ?? null;
  }

  sdk: ProvisionerSdk = {
    config: {
      get: async () => ({ agentProfiles: this.agentProfiles }),
    },
    workspaces: {
      create: async (input: { title: string; source: { kind: "directory"; path: string } }) => {
        const id = `ws-${this.workspacesCreated.length + 1}`;
        this.workspacesCreated.push(input);
        this.workspaceStore.push({ id, directory: input.source.path, archivingAt: null });
        return { id, agents: { create: async (opts: WorkspaceAgentCreateInput) => {
          const agentId = `agent-${this.agentsCreated.length + 1}`;
          this.agentsCreated.push({ ...opts, workspaceId: id });
          this.agentStore.push({ id: agentId, cwd: input.source.path, archivedAt: null });
          return { id: agentId };
        } } };
      },
      ref: (id: string) => ({
        agents: {
          create: async (opts: WorkspaceAgentCreateInput) => {
            const agentId = `agent-${this.agentsCreated.length + 1}`;
          this.agentsCreated.push({ ...opts, workspaceId: id });
          this.agentStore.push({ id: agentId, cwd: this.workspaceDirectory(id) ?? "", archivedAt: null });
            return { id: agentId };
          },
        },
      }),
      list: async () => ({
        entries: this.workspaceStore.map((entry) => ({
          id: entry.id,
          workspaceDirectory: entry.directory,
          archivingAt: entry.archivingAt,
        })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent: {
            status: this.statuses.get(id) ?? "idle",
            archivedAt: this.archived.has(id) ? "2026-01-01T00:00:00Z" : null,
            labels: { "pnp/owned": "true" },
          },
        }),
        send: async (text: string) => {
          this.agentSends.push({ agentId: id, text });
        },
      }),
      list: async (input?: { filter?: { labels?: Record<string, string>; includeArchived?: boolean } }) => {
        const includeArchived = input?.filter?.includeArchived === true;
        return {
          entries: this.agentStore
            .filter((entry) => includeArchived || entry.archivedAt === null)
            .map((entry) => ({ id: entry.id, cwd: entry.cwd, archivedAt: entry.archivedAt })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
  };
}

const SETTINGS: SettingsValues = {
  root: "",
  orchestratorProfile: "BMAD Orchestrator",
  builderProfile: "BMAD Build",
  bmadTools: "claude-code,opencode,pi,hermes",
  agentToolEnabled: false,
  escalationDelaySeconds: 120,
  agentDailyCap: 3,
  leakguardEnabled: false,
  leakguardPath: "/nonexistent/leakguard",
  promptTemplate: "",
  leakguardPromptTemplate: "",
  gitHost: "none",
  giteaBase: "",
};

interface Harness {
  root: string;
  exec: RecordingExec;
  sdk: FakeSdk;
  cleanup: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pnp-prov-"));
  const exec = new RecordingExec();
  const sdk = new FakeSdk();
  return {
    root,
    exec,
    sdk,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function input(h: Harness, overrides: Record<string, unknown> = {}) {
  return {
    name: "demo",
    goal: "build a demo",
    settings: { ...SETTINGS, root: h.root },
    exec: h.exec.exec,
    sdk: h.sdk.sdk,
    pathEnv: "/usr/local/bin:/usr/bin:/bin",
    buildPrompt: ({ goal }: { goal?: string }) => `PROMPT<<${goal ?? "no-goal"}>>`,
    ...overrides,
  };
}

test("toolOnPath finds executables on the injected PATH", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pnp-path-"));
  try {
    await writeFile(join(dir, "fakegit"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(await toolOnPath("fakegit", dir), true);
    assert.equal(await toolOnPath("missing-tool", dir), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("preflight failure for a missing profile creates no directory and runs no commands", async () => {
  const h = await harness();
  try {
    h.sdk.agentProfiles = ["BMAD Orchestrator"];
    const result = await runProvision(input(h));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /builder profile/);
    assert.equal(h.exec.calls.length, 0);
    assert.equal(h.sdk.workspacesCreated.length, 0);
    await assert.rejects(() => readFile(join(h.root, "demo")));
  } finally {
    await h.cleanup();
  }
});

test("preflight failure for missing git on PATH creates no directory", async () => {
  const h = await harness();
  try {
    const result = await runProvision(input(h, { pathEnv: "/nonexistent" }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /git/);
    assert.equal(h.exec.calls.length, 0);
    await assert.rejects(() => readFile(join(h.root, "demo")));
  } finally {
    await h.cleanup();
  }
});

test("happy path runs steps in order with argv arrays and completes the marker", async () => {
  const h = await harness();
  try {
    const steps: string[] = [];
    const result = await runProvision(input(h, { onStep: (step: string) => steps.push(step) }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.deepEqual(steps, ["mkdir", "git-init", "marker", "remote", "bmad-install", "workspace", "orchestrator"]);

    const commands = h.exec.calls.map((call: ExecCall) => [call.file, ...call.args]);
    assert.deepEqual(commands[0], ["git", "init"]);
    assert.deepEqual(commands[1], [
      "npx",
      "--yes",
      "bmad-method@6.12.4",
      "install",
      "--directory",
      join(h.root, "demo"),
      "--modules",
      "bmm",
      "--tools",
      "claude-code,opencode,pi,hermes",
      "--no-shims",
      "--yes",
    ]);
    assert.equal(commands.length, 2);
    for (const call of h.exec.calls) {
      assert.equal(typeof call.file, "string");
      assert.ok(Array.isArray(call.args));
      assert.equal(call.shell, undefined);
    }

    assert.equal(h.sdk.workspacesCreated.length, 1);
    assert.deepEqual(h.sdk.workspacesCreated[0].title, "demo Orchestrator");
    assert.equal(h.sdk.workspacesCreated[0].source.path, join(h.root, "demo"));

    assert.equal(h.sdk.agentsCreated.length, 1);
    const created = h.sdk.agentsCreated[0]!;
    assert.equal(created.workspaceId, "ws-1");
    assert.deepEqual(created.labels, { "pnp/owned": "true" });
    assert.equal(created.cwd, undefined);
    assert.match(created.prompt ?? "", /PROMPT<<build a demo>>/);
    assert.equal(created.config.provider, "claude/opus");

    const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
    assert.deepEqual(marker.steps, {
      mkdir: true,
      "git-init": true,
      marker: true,
      remote: true,
      "bmad-install": true,
      workspace: true,
      orchestrator: true,
    });
    assert.deepEqual(marker.remote, { host: "none" });
    assert.equal(marker.workspaceId, "ws-1");
    assert.equal(marker.orchestratorAgentId, "agent-1");
  } finally {
    await h.cleanup();
  }
});

test("host none runs no remote command and the prompt hears no remote", async () => {
  const h = await harness();
  try {
    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${join(h.root, "demo")}`);
    assert.deepEqual(
      h.exec.calls.map((call: ExecCall) => [call.file, ...call.args.slice(0, 1)]),
      [["git", "init"], ["npx", "--yes"]],
    );
    assert.deepEqual(prompts.map((p) => p.remote), [undefined]);
  } finally {
    await h.cleanup();
  }
});

const GITEA_BASE = "https://git.example.com/team";
const GITEA_ADDRESS = `${GITEA_BASE}/demo.git`;
const GITHUB_ADDRESS = "https://github.com/stub-owner/demo.git";
const NO_ORIGIN = new Error("error: No such remote 'origin'");
const NOT_FOUND = new Error("fatal: repository not found");
const NO_SUCH_REPO = Object.assign(new Error("Command failed: gh api"), { code: 1, stderr: "gh: Not Found (HTTP 404)\n" });

function freeName(exec: RecordingExec): void {
  exec.answer(argMatch("git", "remote", "get-url"), NO_ORIGIN);
  exec.answer(argMatch("git", "ls-remote"), NOT_FOUND);
}

function freeGithubName(exec: RecordingExec): void {
  exec.answer(argMatch("gh", "api", "user"), { stdout: "stub-owner\n", stderr: "" });
  exec.answer((file, args) => file === "gh" && args[1]?.startsWith("repos/"), NO_SUCH_REPO);
  freeName(exec);
}

const BMAD_INSTALL = (target: string) => [
  "npx",
  "--yes",
  "bmad-method@6.12.4",
  "install",
  "--directory",
  target,
  "--modules",
  "bmm",
  "--tools",
  "claude-code,opencode,pi,hermes",
  "--no-shims",
  "--yes",
];

const ALL_STEPS = ["mkdir", "git-init", "marker", "remote", "bmad-install", "workspace", "orchestrator"];

test("gitea with a free name sets origin at <giteaBase>/<slug>.git between the marker and the BMAD install", async () => {
  const h = await harness();
  try {
    freeName(h.exec);
    const steps: string[] = [];
    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        settings: { ...SETTINGS, root: h.root, gitHost: "gitea", giteaBase: `${GITEA_BASE}/` },
        onStep: (step: string) => steps.push(step),
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    const target = join(h.root, "demo");
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${target}; remote origin -> ${GITEA_ADDRESS}`);
    assert.deepEqual(steps, ALL_STEPS);
    assert.deepEqual(h.exec.calls.map((call: ExecCall) => [call.file, ...call.args]), [
      ["git", "init"],
      ["git", "remote", "get-url", "origin"],
      ["git", "ls-remote", GITEA_ADDRESS],
      ["git", "remote", "add", "origin", GITEA_ADDRESS],
      BMAD_INSTALL(target),
    ]);
    assert.ok(h.exec.calls.every((call: ExecCall) => call.cwd === target && call.shell === undefined));
    assert.deepEqual(prompts.map((p) => p.remote), ["gitea"]);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.deepEqual(marker.steps, {
      mkdir: true,
      "git-init": true,
      marker: true,
      remote: true,
      "bmad-install": true,
      workspace: true,
      orchestrator: true,
    });
    assert.deepEqual(marker.remote, { host: "gitea", url: GITEA_ADDRESS });
    assert.equal(h.sdk.workspacesCreated[0]?.title, "demo Orchestrator");
  } finally {
    await h.cleanup();
  }
});

test("github with a free name creates a private repository through gh, sets origin and tells the prompt", async () => {
  const h = await harness();
  try {
    freeGithubName(h.exec);
    const steps: string[] = [];
    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        settings: { ...SETTINGS, root: h.root, gitHost: "github" },
        onStep: (step: string) => steps.push(step),
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    const target = join(h.root, "demo");
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${target}; remote origin -> ${GITHUB_ADDRESS}`);
    assert.deepEqual(steps, ALL_STEPS);
    assert.deepEqual(h.exec.calls.map((call: ExecCall) => [call.file, ...call.args]), [
      ["git", "init"],
      ["gh", "api", "user", "--jq", ".login"],
      ["git", "remote", "get-url", "origin"],
      ["gh", "api", "repos/stub-owner/demo", "--silent"],
      ["gh", "repo", "create", "stub-owner/demo", "--private"],
      ["git", "remote", "add", "origin", GITHUB_ADDRESS],
      BMAD_INSTALL(target),
    ]);
    assert.deepEqual(prompts.map((p) => p.remote), ["github"]);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.deepEqual(marker.remote, { host: "github", url: GITHUB_ADDRESS, created: true });
    assert.equal(marker.steps.remote, true);
  } finally {
    await h.cleanup();
  }
});

test("gitea with a taken name fails at remote, installs nothing, refuses again on a re-run, and installs BMAD once the name is free", async () => {
  const h = await harness();
  try {
    const settings = { ...SETTINGS, root: h.root, gitHost: "gitea" as const, giteaBase: GITEA_BASE };
    h.exec.answer(argMatch("git", "remote", "get-url"), NO_ORIGIN);
    h.exec.answer(argMatch("git", "ls-remote"), { stdout: "", stderr: "" });
    const steps: string[] = [];
    const failed = await runProvision(input(h, { settings, onStep: (step: string) => steps.push(step) }));
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.step, "remote");
      assert.match(failed.error, /^a repository already exists at https:\/\/git\.example\.com\/team\/demo\.git; the plugin never adopts an existing repository/);
    }
    assert.deepEqual(steps, ["mkdir", "git-init", "marker", "remote"]);
    assert.equal(h.exec.calls.some((call: ExecCall) => call.file === "npx" || call.args[1] === "add"), false);
    assert.equal(h.sdk.workspacesCreated.length, 0);
    const target = join(h.root, "demo");
    const after = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.deepEqual(after.steps, { mkdir: true, "git-init": true, marker: true });
    assert.deepEqual(after.remote, { host: "gitea" });
    assert.equal(after.source, "operator");

    // The name is still taken: the re-run refuses again and changes nothing.
    const refusal = failed.ok ? "" : failed.error;
    h.exec.calls.length = 0;
    h.exec.answers = [];
    h.exec.answer(argMatch("git", "remote", "get-url"), NO_ORIGIN);
    h.exec.answer(argMatch("git", "ls-remote"), { stdout: "", stderr: "" });
    const refusedSteps: string[] = [];
    const refusedAgain = await runProvision(input(h, { settings, onStep: (step: string) => refusedSteps.push(step) }));
    assert.equal(refusedAgain.ok, false);
    if (!refusedAgain.ok) {
      assert.equal(refusedAgain.step, "remote");
      assert.equal(refusedAgain.error, refusal);
    }
    assert.deepEqual(refusedSteps, ["remote"]);
    assert.equal(h.exec.calls.some((call: ExecCall) => call.file === "npx" || call.args[1] === "add"), false);
    assert.deepEqual(JSON.parse(await readFile(join(target, MARKER_PATH), "utf8")), after);

    h.exec.calls.length = 0;
    h.exec.answers = [];
    freeName(h.exec);
    const resumed: string[] = [];
    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        settings,
        onStep: (step: string) => resumed.push(step),
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${target}; remote origin -> ${GITEA_ADDRESS}`);
    assert.deepEqual(resumed, ["remote", "bmad-install", "workspace", "orchestrator"]);
    assert.equal(h.exec.calls.filter((call: ExecCall) => call.file === "npx").length, 1);
    assert.deepEqual(prompts.map((p) => p.remote), ["gitea"]);
  } finally {
    await h.cleanup();
  }
});

test("a crash right after the mkdir step still runs the remote step on a later re-run", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(join(target, MARKER_PATH), JSON.stringify({ version: 1, steps: { mkdir: true }, remote: { host: "gitea" } }));
    const settings = { ...SETTINGS, root: h.root, gitHost: "gitea" as const, giteaBase: GITEA_BASE };
    h.exec.answer(argMatch("git", "remote", "get-url"), NO_ORIGIN);
    h.exec.answer(argMatch("git", "ls-remote"), { stdout: "", stderr: "" });

    const refused = await runProvision(input(h, { settings }));
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.step, "remote");
    const after = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.deepEqual(after.steps, { mkdir: true, "git-init": true, marker: true });
    assert.deepEqual(after.remote, { host: "gitea" });

    h.exec.answers = [];
    freeName(h.exec);
    const resumed: string[] = [];
    const result = await runProvision(input(h, { settings, onStep: (step: string) => resumed.push(step) }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.deepEqual(resumed, ["remote", "bmad-install", "workspace", "orchestrator"]);
    assert.ok(h.exec.calls.some((call: ExecCall) => call.args[1] === "add" && call.args[2] === "origin"));
  } finally {
    await h.cleanup();
  }
});

test("the remote stamp is written at the marker's first write on a fresh run and on an adopted crash gap", async () => {
  for (const adoptable of [false, true]) {
    const h = await harness();
    const lg = await fakeLeakguard();
    try {
      const target = join(h.root, "demo");
      if (adoptable) await mkdir(join(target, ".git"), { recursive: true });
      h.exec.failOn = lg.path;
      h.exec.failWith = new Error("exit 2");
      const result = await runProvision(
        input(h, { settings: { ...SETTINGS, root: h.root, gitHost: "github", leakguardEnabled: true, leakguardPath: lg.path } }),
      );
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.step, "git-init");
      const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
      assert.deepEqual(marker.steps, { mkdir: true });
      assert.deepEqual(marker.remote, { host: "github" });
    } finally {
      await lg.cleanup();
      await h.cleanup();
    }
  }
});

test("a run resumed after the remote step takes the host and the address from the marker, not the setting", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({
        version: 1,
        steps: { mkdir: true, "git-init": true, marker: true, remote: true, "bmad-install": true },
        remote: { host: "github", url: GITHUB_ADDRESS, created: true },
      }),
    );
    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${target}; remote origin -> ${GITHUB_ADDRESS}`);
    assert.equal(h.exec.calls.length, 0);
    assert.deepEqual(prompts.map((p) => p.remote), ["github"]);
  } finally {
    await h.cleanup();
  }
});

test("an existing project provisioned before the remote step never gains a remote, whatever the setting says", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    const legacySteps = { mkdir: true, "git-init": true, marker: true, "bmad-install": true, workspace: true, orchestrator: true };
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: legacySteps, workspaceId: "ws-1", orchestratorAgentId: "agent-1", source: "operator", createdAt: "2026-11-01T09:00:00.000Z" }),
    );
    h.sdk.agentStore.push({ id: "agent-1", cwd: target, archivedAt: null });
    h.sdk.workspaceStore.push({ id: "ws-1", directory: target, archivingAt: null });
    const settings = { ...SETTINGS, root: h.root, gitHost: "github" as const };
    const prompts: { remote?: string }[] = [];
    const buildPrompt = (arg: { remote?: string }) => {
      prompts.push(arg);
      return "PROMPT";
    };

    const reported = await runProvision(input(h, { settings, goal: undefined, buildPrompt }));
    assert.equal(reported.ok, true, reported.ok ? "" : reported.error);
    if (reported.ok) {
      assert.equal(reported.kind, "existing");
      assert.equal(reported.report, "orchestrator exists and no goal was supplied");
    }
    assert.equal(h.exec.calls.length, 0);

    h.sdk.dropAgent("agent-1");
    const recreated = await runProvision(input(h, { settings, goal: undefined, buildPrompt }));
    assert.equal(recreated.ok, true, recreated.ok ? "" : recreated.error);
    assert.equal(h.exec.calls.length, 0);
    assert.deepEqual(prompts.map((p) => p.remote), [undefined]);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.remote, undefined);
    assert.deepEqual(marker.steps, legacySteps);
  } finally {
    await h.cleanup();
  }
});

test("a project half-provisioned before the remote step resumes past it and stays local only", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: { mkdir: true, "git-init": true, marker: true, "bmad-install": true } }),
    );
    const result = await runProvision(
      input(h, { settings: { ...SETTINGS, root: h.root, gitHost: "gitea", giteaBase: GITEA_BASE } }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${target}`);
    assert.equal(h.exec.calls.length, 0);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.remote, undefined);
    assert.equal(marker.steps.remote, undefined);
    assert.equal(marker.steps.workspace, true);
  } finally {
    await h.cleanup();
  }
});

test("a project half-provisioned before the remote step, stopped before the marker step, never gains a remote either", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: { mkdir: true }, source: "operator", createdAt: "2026-11-01T09:00:00.000Z" }),
    );
    // The step would find the name free and add origin, were it to run.
    freeName(h.exec);
    const steps: string[] = [];
    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        settings: { ...SETTINGS, root: h.root, gitHost: "gitea", giteaBase: GITEA_BASE },
        onStep: (step: string) => steps.push(step),
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.report, `provisioned ${target}`);
    assert.deepEqual(steps, ["git-init", "marker", "bmad-install", "workspace", "orchestrator"]);
    assert.equal(h.exec.calls.some((call: ExecCall) => call.args[0] === "ls-remote" || call.args[1] === "add"), false);
    assert.deepEqual(prompts.map((p) => p.remote), [undefined]);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.remote, undefined);
    assert.equal(marker.steps.remote, undefined);
    assert.equal(marker.steps.workspace, true);
  } finally {
    await h.cleanup();
  }
});

test("github without gh on PATH fails at remote naming the cure, installs nothing, and the re-run completes once the host is none", async () => {
  const h = await harness();
  try {
    h.exec.failOn = "gh";
    h.exec.failWith = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    const result = await runProvision(input(h, { settings: { ...SETTINGS, root: h.root, gitHost: "github" } }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "remote");
      assert.match(result.error, /^GitHub CLI \(gh\) was not found on the daemon's PATH\. Install it there and run gh auth login, or set the git host setting to none$/);
    }
    assert.equal(h.exec.calls.some((call: ExecCall) => call.file === "npx"), false);
    assert.equal(h.sdk.workspacesCreated.length, 0);
    const target = join(h.root, "demo");
    assert.deepEqual(JSON.parse(await readFile(join(target, MARKER_PATH), "utf8")).remote, { host: "github" });

    // The cure the message names: with the host set to none, the re-run
    // resumes at remote, runs no remote command and finishes.
    h.exec.calls.length = 0;
    h.exec.failOn = null;
    h.exec.failWith = null;
    const prompts: { remote?: string }[] = [];
    const cured = await runProvision(
      input(h, {
        settings: { ...SETTINGS, root: h.root, gitHost: "none" },
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(cured.ok, true, cured.ok ? "" : cured.error);
    if (cured.ok) assert.equal(cured.report, `provisioned ${target}`);
    assert.equal(h.exec.calls.some((call: ExecCall) => call.file === "gh" || call.args[0] === "remote"), false);
    assert.equal(h.exec.calls.filter((call: ExecCall) => call.file === "npx").length, 1);
    assert.deepEqual(prompts.map((p) => p.remote), [undefined]);
    const curedMarker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.deepEqual(curedMarker.remote, { host: "none" });
    assert.equal(curedMarker.steps.remote, true);
  } finally {
    await h.cleanup();
  }
});

test("an empty gitea base fails at remote with the fixed message before any remote command", async () => {
  const h = await harness();
  try {
    const result = await runProvision(input(h, { settings: { ...SETTINGS, root: h.root, gitHost: "gitea", giteaBase: "  " } }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "remote");
      assert.equal(
        result.error,
        "the Gitea base address setting is empty or malformed: give an http or https address with a path and nothing else, such as https://git.example.com/team",
      );
    }
    assert.deepEqual(
      h.exec.calls.map((call: ExecCall) => [call.file, ...call.args.slice(0, 1)]),
      [["git", "init"]],
    );
  } finally {
    await h.cleanup();
  }
});

async function fakeLeakguard(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "pnp-lg-"));
  const path = join(dir, "leakguard");
  await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("leak guard on: arms the new repository right after git init and tells the prompt", async () => {
  const h = await harness();
  const lg = await fakeLeakguard();
  try {
    const prompts: { leakguard?: boolean }[] = [];
    const result = await runProvision(
      input(h, {
        settings: { ...SETTINGS, root: h.root, leakguardEnabled: true, leakguardPath: lg.path },
        buildPrompt: (arg: { leakguard?: boolean }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    const target = join(h.root, "demo");
    const commands = h.exec.calls.map((call: ExecCall) => [call.file, ...call.args]);
    assert.deepEqual(commands[0], ["git", "init"]);
    assert.deepEqual(commands[1], [lg.path, "install", "--repo", target, "--i-have-approval"]);
    assert.equal(h.exec.calls[1]!.cwd, target);
    assert.equal(commands[2]![0], "npx");
    assert.equal(commands.length, 3);
    assert.deepEqual(prompts.map((p) => p.leakguard), [true]);
  } finally {
    await lg.cleanup();
    await h.cleanup();
  }
});

test("leak guard off: the prompt is told the repository is not armed", async () => {
  const h = await harness();
  try {
    const prompts: { leakguard?: boolean }[] = [];
    const result = await runProvision(
      input(h, {
        buildPrompt: (arg: { leakguard?: boolean }) => {
          prompts.push(arg);
          return "PROMPT";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.deepEqual(prompts.map((p) => p.leakguard), [false]);
    assert.ok(h.exec.calls.every((call: ExecCall) => call.file !== SETTINGS.leakguardPath));
  } finally {
    await h.cleanup();
  }
});

test("leak guard on with no binary at the configured path fails preflight and creates nothing", async () => {
  const h = await harness();
  try {
    const result = await runProvision(
      input(h, { settings: { ...SETTINGS, root: h.root, leakguardEnabled: true, leakguardPath: join(h.root, "missing") } }),
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "preflight");
      assert.match(result.error, /leak guard is on/);
    }
    assert.equal(h.exec.calls.length, 0);
    await assert.rejects(() => readFile(join(h.root, "demo")));
  } finally {
    await h.cleanup();
  }
});

test("a failed leak guard arm fails git-init, leaves it unmarked, and installs nothing", async () => {
  const h = await harness();
  const lg = await fakeLeakguard();
  try {
    h.exec.failOn = lg.path;
    h.exec.failWith = new Error("exit 2");
    const result = await runProvision(
      input(h, { settings: { ...SETTINGS, root: h.root, leakguardEnabled: true, leakguardPath: lg.path } }),
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "git-init");
      assert.match(result.error, /leak guard arming failed/);
    }
    assert.ok(!h.exec.calls.some((call: ExecCall) => call.file === "npx"));
    assert.equal(h.sdk.workspacesCreated.length, 0);
    const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
    assert.equal(marker.steps["git-init"], undefined);
  } finally {
    await lg.cleanup();
    await h.cleanup();
  }
});

test("an agent-source run records source, requester, and creation time in the marker", async () => {
  const h = await harness();
  try {
    const before = Date.now();
    const result = await runProvision(input(h, { source: "agent", requestedByAgentId: "agent-77" }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
    assert.equal(marker.source, "agent");
    assert.equal(marker.requestedByAgentId, "agent-77");
    const created = Date.parse(marker.createdAt);
    assert.ok(Number.isFinite(created), "createdAt must be an ISO timestamp");
    assert.ok(created >= before - 1, "createdAt must be the marker write time");
  } finally {
    await h.cleanup();
  }
});

test("an operator run records source operator with no requester", async () => {
  const h = await harness();
  try {
    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
    assert.equal(marker.source, "operator");
    assert.equal(marker.requestedByAgentId, undefined);
  } finally {
    await h.cleanup();
  }
});

test("re-running an agent-created project keeps the original provenance", async () => {
  const h = await harness();
  try {
    await runProvision(input(h, { source: "agent", requestedByAgentId: "agent-77" }));
    const result = await runProvision(input(h, { goal: undefined }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
    assert.equal(marker.source, "agent");
    assert.equal(marker.requestedByAgentId, "agent-77");
  } finally {
    await h.cleanup();
  }
});

test("an agent-source run passes the requesting agent id into the orchestrator prompt", async () => {
  const h = await harness();
  try {
    const prompts: { builderProfile?: string; goal?: string; requestedByAgentId?: string }[] = [];
    const result = await runProvision(
      input(h, {
        source: "agent",
        requestedByAgentId: "agent-77",
        buildPrompt: (arg: { builderProfile?: string; goal?: string; requestedByAgentId?: string }) => {
          prompts.push(arg);
          return `PROMPT<<${arg.goal ?? "no-goal"}>>`;
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].builderProfile, "BMAD Build");
    assert.equal(prompts[0].requestedByAgentId, "agent-77");
  } finally {
    await h.cleanup();
  }
});

test("the recreate path passes the requesting agent id into the prompt too", async () => {
  const h = await harness();
  try {
    await runProvision(input(h, { source: "agent", requestedByAgentId: "agent-77" }));
    h.sdk.dropAgent("agent-1");

    const prompts: { requestedByAgentId?: string }[] = [];
    const result = await runProvision(
      input(h, {
        source: "agent",
        requestedByAgentId: "agent-77",
        buildPrompt: (arg: { requestedByAgentId?: string }) => {
          prompts.push(arg);
          return "PROMPT<<recreated>>";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].requestedByAgentId, "agent-77");
  } finally {
    await h.cleanup();
  }
});

test("the recreate path passes the remote recorded in the marker into the prompt", async () => {
  const h = await harness();
  try {
    freeName(h.exec);
    const settings = { ...SETTINGS, root: h.root, gitHost: "gitea" as const, giteaBase: GITEA_BASE };
    const first = await runProvision(input(h, { settings }));
    assert.equal(first.ok, true, first.ok ? "" : first.error);
    h.sdk.dropAgent("agent-1");

    const prompts: { remote?: string }[] = [];
    const result = await runProvision(
      input(h, {
        settings,
        buildPrompt: (arg: { remote?: string }) => {
          prompts.push(arg);
          return "PROMPT<<recreated>>";
        },
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].remote, "gitea");
  } finally {
    await h.cleanup();
  }
});

test("complete re-run reports the existing orchestrator without new side effects", async () => {
  const h = await harness();
  try {
    await runProvision(input(h));
    h.exec.calls.length = 0;

    const result = await runProvision(input(h, { goal: undefined }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) {
      assert.equal(result.kind, "existing");
      assert.match(result.report, /no goal was supplied|exists/);
    }
    assert.equal(h.exec.calls.length, 0);
    assert.equal(h.sdk.workspacesCreated.length, 1);
    assert.equal(h.sdk.agentsCreated.length, 1);
    assert.equal(h.sdk.agentSends.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("re-run with a running orchestrator reports instead of prompting", async () => {
  const h = await harness();
  try {
    await runProvision(input(h));
    h.sdk.setAgentStatus("agent-1", "running");

    const result = await runProvision(input(h, { goal: "second goal" }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    if (result.ok) assert.equal(result.kind, "existing");
    assert.equal(h.sdk.agentSends.length, 0);
    assert.equal(h.sdk.agentsCreated.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("re-run with an idle orchestrator and a new goal sends exactly one prompt", async () => {
  const h = await harness();
  try {
    await runProvision(input(h));
    h.sdk.setAgentStatus("agent-1", "idle");
    h.sdk.agentSends.length = 0;

    const result = await runProvision(input(h, { goal: "follow-up goal" }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.sdk.agentSends.length, 1);
    assert.equal(h.sdk.agentSends[0].agentId, "agent-1");
    assert.match(h.sdk.agentSends[0].text, /follow-up goal/);
    assert.equal(h.sdk.agentsCreated.length, 1);
    assert.equal(h.sdk.workspacesCreated.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("step failure reports step and message without secret-shaped content", async () => {
  const h = await harness();
  try {
    h.exec.failOn = "npx";
    const leakedToken = ["sk-abc", "def", "123456"].join("");
    h.exec.failWith = new Error(`npx exploded; env contained ${["API_KEY", leakedToken].join("=")}`);
    const result = await runProvision(input(h));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "bmad-install");
      assert.doesNotMatch(result.error, new RegExp(leakedToken));
      assert.match(result.error, /\[redacted\]/);
    }
    assert.equal(h.sdk.workspacesCreated.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("resume skips completed steps and continues from the marker", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: { mkdir: true, "git-init": true, marker: true, "bmad-install": true } }),
    );

    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.exec.calls.length, 0);
    assert.equal(h.sdk.workspacesCreated.length, 1);
    assert.equal(h.sdk.agentsCreated.length, 1);

    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.steps.workspace, true);
    assert.equal(marker.steps.orchestrator, true);
  } finally {
    await h.cleanup();
  }
});

test("crash-gap directory is adopted and provisioned", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });

    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    const files = h.exec.calls.map((c) => c.file);
    // adoption asks git about remotes and commits, then re-runs the idempotent
    // git init before the installer
    assert.deepEqual(files, ["git", "git", "git", "npx"]);
    assert.deepEqual(h.exec.calls[2]?.args, ["init"]);
    assert.equal(h.sdk.workspacesCreated.length, 1);

    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.steps.mkdir, true);
    assert.equal(marker.steps["git-init"], true);
    assert.equal(marker.steps["bmad-install"], true);
  } finally {
    await h.cleanup();
  }
});

test("an existing empty target directory completes the mkdir step without recreating it", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(target);
    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.steps.mkdir, true);
  } finally {
    await h.cleanup();
  }
});

test("a live installer pid recorded in the marker blocks a rerun", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({
        version: 1,
        steps: { mkdir: true, "git-init": true, marker: true },
        install: { pid: process.pid, startedAt: "2026-01-01T00:00:00Z" },
      }),
    );
    const result = await runProvision(input(h));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "bmad-install");
      assert.match(result.error, /still be running/);
      assert.match(result.error, new RegExp(`pid ${process.pid}`));
    }
    assert.equal(h.exec.calls.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("a dead installer pid does not block the install and success clears the record", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const deadPid = dead.pid;
    await new Promise<void>((resolve) => dead.on("exit", () => resolve()));
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({
        version: 1,
        steps: { mkdir: true, "git-init": true, marker: true },
        install: { pid: deadPid, startedAt: "2026-01-01T00:00:00Z" },
      }),
    );

    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.exec.calls.filter((c) => c.file === "npx").length, 1);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.install, undefined);
    assert.equal(marker.steps["bmad-install"], true);
    assert.ok(h.exec.spawnedPids.length > 0);
  } finally {
    await h.cleanup();
  }
});

test("an unreadable marker fails preflight with a clear message instead of re-provisioning", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    // a directory where the marker file should be makes the read fail loudly
    await mkdir(join(target, MARKER_PATH));
    const result = await runProvision(input(h));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.step, "preflight");
      assert.match(result.error, /marker/i);
      assert.match(result.error, /cannot be read/i);
    }
    assert.equal(h.exec.calls.length, 0);
    assert.equal(h.sdk.workspacesCreated.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("non-empty unmarked directory is refused", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(target);
    await writeFile(join(target, "notes.txt"), "precious");
    const result = await runProvision(input(h));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /not empty/);
    assert.equal(h.exec.calls.length, 0);
    assert.deepEqual(await readdir(target), ["notes.txt"]);
  } finally {
    await h.cleanup();
  }
});

test("vanished orchestrator on a complete marker is recreated in the existing workspace", async () => {
  const h = await harness();
  try {
    await runProvision(input(h));
    h.sdk.dropAgent("agent-1");

    const result = await runProvision(input(h, { goal: undefined }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.sdk.agentsCreated.length, 2);
    assert.equal(h.sdk.agentsCreated[1].workspaceId, "ws-1");
    assert.equal(h.sdk.workspacesCreated.length, 1);

    const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
    assert.equal(marker.orchestratorAgentId, "agent-2");
  } finally {
    await h.cleanup();
  }
});

test("a live non-idle orchestrator is reported, never duplicated, and keeps its marker id", async () => {
  const h = await harness();
  try {
    await runProvision(input(h));
    for (const status of ["running", "initializing", "error", "closed"]) {
      h.sdk.setAgentStatus("agent-1", status);
      const result = await runProvision(input(h, { goal: "try again" }));
      assert.equal(result.ok, true, `${status}: ${result.ok ? "" : result.error}`);
      if (result.ok) {
        assert.equal(result.kind, "existing");
        assert.match(result.report, new RegExp(status));
      }
      assert.equal(h.sdk.agentsCreated.length, 1);
      assert.equal(h.sdk.agentSends.length, 0);
      const marker = JSON.parse(await readFile(join(h.root, "demo", MARKER_PATH), "utf8"));
      assert.equal(marker.orchestratorAgentId, "agent-1");
    }
  } finally {
    await h.cleanup();
  }
});

test("goal text never appears in any command argument", async () => {
  const h = await harness();
  try {
    const tricky = "goal; rm -rf / && $(cat /etc/passwd) `id` \"quoted\"";
    await runProvision(input(h, { goal: tricky }));
    for (const call of h.exec.calls) {
      for (const arg of [call.file, ...call.args]) {
        assert.notEqual(arg, tricky);
        assert.doesNotMatch(arg, /rm -rf/);
      }
    }
    assert.ok((h.sdk.agentsCreated[0]?.prompt ?? "").includes(tricky));
  } finally {
    await h.cleanup();
  }
});

test("crash between workspace create and marker write reuses the workspace", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: { mkdir: true, "git-init": true, marker: true, "bmad-install": true } }),
    );
    h.sdk.workspaceStore.push({ id: "ws-existing", directory: target, archivingAt: null });

    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.sdk.workspacesCreated.length, 0);
    assert.equal(h.sdk.agentsCreated.length, 1);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.workspaceId, "ws-existing");
    assert.equal(h.sdk.agentsCreated[0].workspaceId, "ws-existing");
  } finally {
    await h.cleanup();
  }
});

test("crash between agent create and marker write reuses the orchestrator", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: { mkdir: true, "git-init": true, marker: true, "bmad-install": true, workspace: true }, workspaceId: "ws-1" }),
    );
    h.sdk.agentStore.push({ id: "agent-existing", cwd: target, archivedAt: null });
    const owned: string[] = [];

    const result = await runProvision(input(h, { onOwnedAgent: (id: string) => owned.push(id) }));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.sdk.agentsCreated.length, 0);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.orchestratorAgentId, "agent-existing");
    assert.deepEqual(owned, ["agent-existing"]);
  } finally {
    await h.cleanup();
  }
});

test("archived workspace or agent for the target is not reused", async () => {
  const h = await harness();
  try {
    const target = join(h.root, "demo");
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(
      join(target, MARKER_PATH),
      JSON.stringify({ version: 1, steps: { mkdir: true, "git-init": true, marker: true, "bmad-install": true } }),
    );
    h.sdk.workspaceStore.push({ id: "ws-dead", directory: target, archivingAt: "2026-01-01T00:00:00Z" });
    h.sdk.agentStore.push({ id: "agent-dead", cwd: target, archivedAt: "2026-01-01T00:00:00Z" });

    const result = await runProvision(input(h));
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(h.sdk.workspacesCreated.length, 1);
    assert.equal(h.sdk.agentsCreated.length, 1);
    const marker = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(marker.workspaceId, "ws-1");
    assert.equal(marker.orchestratorAgentId, "agent-1");
  } finally {
    await h.cleanup();
  }
});
