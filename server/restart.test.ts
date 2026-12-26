import assert from "assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { SettingsValues } from "../shared/settings.ts";
import { RESTART_NO_GOAL_BLOCK, RESTART_NOTICE } from "../shared/prompts.ts";
import {
  RestartError,
  adaptRestartSdk,
  chooseOrchestratorWorkspace,
  createRestartService,
  isLeakguardArmed,
  resolveProject,
  runRestart,
  type ResolvedProject,
  type RestartSdk,
  type RestartWorkspaceEntry,
} from "./restart.ts";
import type { ExecFn, WorkspaceAgentCreateInput } from "./provisioner.ts";
import { shellFreeExec } from "./exec.ts";
import { markStep, readMarker, recordOrchestrator, writeInitialMarker, type StepName } from "./resume.ts";
import { RecordingExec } from "./test-helpers.ts";
import { MARKER_PATH } from "./validate.ts";

const SETTINGS: SettingsValues = {
  root: "",
  orchestratorProfile: "BMAD Orchestrator",
  builderProfile: "BMAD Build",
  bmadTools: "claude-code,opencode,pi,hermes",
  // The restart is an operator trigger: the daily cap is 0 and the agent
  // tool is off, and neither may stop it.
  agentToolEnabled: false,
  escalationDelaySeconds: 120,
  agentDailyCap: 0,
  leakguardEnabled: false,
  leakguardPath: "/nonexistent/leakguard",
  promptTemplate: "",
  leakguardPromptTemplate: "",
  gitHost: "none",
  giteaBase: "",
};

const COMPLETE_STEPS: Partial<Record<StepName, true>> = {
  mkdir: true,
  "git-init": true,
  marker: true,
  remote: true,
  "bmad-install": true,
  workspace: true,
  orchestrator: true,
};

const LEAKGUARD_QUERY = ["config", "--name-only", "--get-regexp", "^hook\\.leakguard-"];

interface FakeWorkspace {
  id: string;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  workspaceDirectory: string;
  title: string | null;
  name: string;
  archivingAt: string | null;
}

/**
 * Just the daemon surface a restart may use, over one shared store. Every
 * call is recorded, so a test can prove a restart read no agent, archived
 * nothing and sent nothing.
 */
class FakeDaemon {
  agentProfiles: unknown[] = [
    {
      name: "BMAD Orchestrator",
      provider: "claude",
      model: "opus",
      modeId: "auto",
      thinkingOptionId: "high",
      featureValues: { fast: true },
    },
    { name: "BMAD Build", provider: "opencode", model: "glm" },
  ];
  workspaces: FakeWorkspace[] = [];
  created: { title: string; source: { kind: "directory"; path: string } }[] = [];
  agentsCreated: (WorkspaceAgentCreateInput & { workspaceId: string })[] = [];
  readonly calls: string[] = [];
  unreadable = new Set<string>();
  /** Project id stamped on workspaces created here; by default the path's own project. */
  createdProjectId: string | null = null;
  agentCreateError: Error | null = null;
  /** Holds agent creation open until it resolves, so two restarts can overlap. */
  agentCreateGate: Promise<void> | null = null;
  /** Runs once an agent exists and before the create call returns. */
  afterAgentCreate: (() => Promise<void>) | null = null;
  readonly projects: Record<string, { displayName: string; rootPath: string }>;

  constructor(projects: Record<string, { displayName: string; rootPath: string }>) {
    this.projects = projects;
  }

  addWorkspace(input: Partial<FakeWorkspace> & { id: string; projectId: string }): FakeWorkspace {
    const project = this.projects[input.projectId]!;
    const workspace: FakeWorkspace = {
      projectDisplayName: project.displayName,
      projectRootPath: project.rootPath,
      workspaceDirectory: project.rootPath,
      title: null,
      name: `name-${input.id}`,
      archivingAt: null,
      ...input,
    };
    this.workspaces.push(workspace);
    return workspace;
  }

  archive(id: string): void {
    const workspace = this.workspaces.find((entry) => entry.id === id);
    if (workspace) workspace.archivingAt = "2026-12-25T00:00:00.000Z";
  }

  sdk(): RestartSdk {
    return adaptRestartSdk(this.paseo());
  }

  paseo(): PaseoApi {
    const self = this;
    const handle = (id: string) => ({
      id,
      refresh: async () => {
        self.calls.push(`refresh:${id}`);
        if (self.unreadable.has(id)) throw new Error("daemon refused the lookup");
        const workspace = self.workspaces.find((entry) => entry.id === id);
        return workspace ? { ...workspace } : null;
      },
      agents: {
        create: async (input: WorkspaceAgentCreateInput) => {
          self.calls.push(`agents.create:${id}`);
          if (self.agentCreateGate) await self.agentCreateGate;
          if (self.agentCreateError) throw self.agentCreateError;
          const agentId = `agent-${self.agentsCreated.length + 1}`;
          self.agentsCreated.push({ ...input, workspaceId: id });
          await self.afterAgentCreate?.();
          return { id: agentId };
        },
      },
    });
    return {
      config: {
        get: async () => {
          self.calls.push("config.get");
          return { requestId: "r", config: { agentProfiles: self.agentProfiles } };
        },
      },
      workspaces: {
        create: async (input: { title: string; source: { kind: "directory"; path: string } }) => {
          self.calls.push("workspaces.create");
          self.created.push(input);
          const id = `ws-new-${self.created.length}`;
          const projectId =
            self.createdProjectId ??
            Object.entries(self.projects).find(([, project]) => project.rootPath === input.source.path)?.[0] ??
            "proj-unknown";
          const project = self.projects[projectId];
          self.workspaces.push({
            id,
            projectId,
            projectDisplayName: project?.displayName ?? "Unknown",
            projectRootPath: project?.rootPath ?? input.source.path,
            workspaceDirectory: input.source.path,
            title: input.title,
            name: input.title,
            archivingAt: null,
          });
          return handle(id);
        },
        ref: (id: string) => handle(id),
        list: async () => {
          self.calls.push("workspaces.list");
          return {
            entries: self.workspaces.map((workspace) => ({ ...workspace })),
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    } as never;
  }
}

interface Harness {
  daemon: FakeDaemon;
  exec: RecordingExec;
  projectRoot: string;
  project: ResolvedProject;
  cleanup: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pnp-restart-"));
  const projectRoot = join(root, "demo");
  await mkdir(projectRoot);
  const daemon = new FakeDaemon({
    "proj-demo": { displayName: "Demo", rootPath: projectRoot },
    "proj-other": { displayName: "Other", rootPath: join(root, "other") },
  });
  const exec = new RecordingExec();
  return {
    daemon,
    exec,
    projectRoot,
    project: { projectId: "proj-demo", projectRootPath: projectRoot, projectDisplayName: "Demo" },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

type RunInput = Parameters<typeof runRestart>[0];

function run(h: Harness, overrides: Partial<RunInput> = {}) {
  return runRestart({ project: h.project, settings: SETTINGS, exec: h.exec.exec, sdk: h.daemon.sdk(), ...overrides });
}

function service(h: Harness, hooks: { onOwnedAgent?: (id: string) => void } = {}, settings: SettingsValues = SETTINGS) {
  return createRestartService(async () => settings, hooks, { exec: h.exec.exec });
}

/** git answers the hook query with leak guard's real key names; everything else records as usual. */
function armedExec(recording: RecordingExec): ExecFn {
  return async (file, args, options) => {
    if (file === "git" && args.includes("--get-regexp")) {
      recording.calls.push({ file, args, cwd: options?.cwd });
      return { stdout: "hook.leakguard-pre-commit.command\nhook.leakguard-push.command\n", stderr: "" };
    }
    return recording.exec(file, args, options);
  };
}

async function writeCompleteMarker(h: Harness, ids: { workspaceId: string; orchestratorAgentId: string }) {
  await mkdir(join(h.projectRoot, ".git"), { recursive: true });
  await writeInitialMarker(h.projectRoot, COMPLETE_STEPS, { source: "operator", createdAt: "2026-12-25T09:00:00.000Z" }, { host: "none" });
  await recordOrchestrator(h.projectRoot, ids);
}

/** Polls until the condition holds; a few seconds, since a loaded machine can be slow to schedule. */
async function settleUntil(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition was never met");
}

const createdPrompt = (h: Harness, index = 0) => h.daemon.agentsCreated[index]?.prompt ?? "";

test("the restart SDK has no agent listing, archive or send", () => {
  const daemon = new FakeDaemon({ "proj-demo": { displayName: "Demo", rootPath: "/projects/demo" } });
  const sdk = daemon.sdk();
  assert.equal("agents" in sdk, false);
  assert.deepEqual(Object.keys(sdk.workspaces).sort(), ["create", "list", "ref"]);
  assert.deepEqual(Object.keys(sdk.workspaces.ref("ws-1")).sort(), ["agents", "refresh"]);
  assert.deepEqual(Object.keys(sdk.workspaces.ref("ws-1").agents), ["create"]);
});

test("a plugin project whose orchestrator is archived gets a replacement in the marker's workspace", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    await writeCompleteMarker(h, { workspaceId: "ws-orch", orchestratorAgentId: "agent-archived" });
    const owned: string[] = [];

    const result = await run(h, { onOwnedAgent: (id) => owned.push(id) });

    assert.deepEqual(result, {
      agentId: "agent-1",
      workspaceId: "ws-orch",
      workspaceTitle: "Demo Orchestrator",
      projectName: "Demo",
      notices: [],
    });
    const agent = h.daemon.agentsCreated[0];
    assert.ok(agent);
    assert.equal(agent.workspaceId, "ws-orch");
    assert.equal(agent.title, undefined);
    assert.deepEqual(agent.labels, { "pnp/owned": "true" });
    assert.deepEqual(agent.config, {
      provider: "claude/opus",
      modeId: "auto",
      thinkingOptionId: "high",
      featureValues: { fast: true },
    });
    const prompt = agent.prompt ?? "";
    assert.ok(prompt.startsWith(`${RESTART_NOTICE}\n\n`), "the restart notice leads");
    assert.ok(prompt.endsWith(`${RESTART_NO_GOAL_BLOCK}\n`), "the BMAD-documentation goal block closes");
    assert.doesNotMatch(prompt, /Wait for instructions/);
    assert.match(prompt, /agent profile named "BMAD Build"/);
    assert.doesNotMatch(prompt, /Leak guard/);
    const marker = await readMarker(h.projectRoot);
    assert.ok(marker);
    assert.equal(marker.workspaceId, "ws-orch");
    assert.equal(marker.orchestratorAgentId, "agent-1");
    assert.deepEqual(marker.steps, COMPLETE_STEPS);
    assert.equal(marker.source, "operator");
    assert.equal(marker.createdAt, "2026-12-25T09:00:00.000Z");
    assert.equal(h.daemon.created.length, 0, "no new workspace");
    assert.deepEqual(owned, ["agent-1"], "onOwnedAgent ran exactly once, with the new id");
    // The whole daemon surface the restart used: config, a workspace listing,
    // one agent creation. No agent was read, archived, messaged or reconfigured.
    assert.deepEqual(h.daemon.calls, ["config.get", "workspaces.list", "agents.create:ws-orch"]);
    // The one command a restart runs, asked of the project root.
    assert.deepEqual(h.exec.calls.map((call) => [call.file, call.args, call.cwd]), [["git", LEAKGUARD_QUERY, h.projectRoot]]);
  } finally {
    await h.cleanup();
  }
});

test("a non-plugin project gets <name> Orchestrator on the project root, an agent, and no marker", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });

    const result = await run(h, { goal: "Reply READY and do nothing else." });

    assert.equal(result.agentId, "agent-1");
    assert.equal(result.workspaceId, "ws-new-1");
    assert.equal(result.workspaceTitle, "Demo Orchestrator");
    assert.deepEqual(h.daemon.created, [
      { title: "Demo Orchestrator", source: { kind: "directory", path: h.projectRoot } },
    ]);
    assert.equal(h.daemon.agentsCreated[0]?.workspaceId, "ws-new-1");
    assert.match(createdPrompt(h), /The operator supplied this goal when restarting the orchestrator\./);
    assert.ok(createdPrompt(h).includes("Reply READY and do nothing else."));
    assert.equal(await readMarker(h.projectRoot), null, "no marker is written");
    assert.deepEqual(
      h.daemon.calls,
      ["config.get", "workspaces.list", "workspaces.create", "refresh:ws-new-1", "agents.create:ws-new-1"],
      "one workspace creation, verified by a refresh; nothing else beyond the listing",
    );
  } finally {
    await h.cleanup();
  }
});

test("a created workspace that lands in another project fails at workspace with no agent", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    h.daemon.createdProjectId = "proj-other";

    await assert.rejects(() => run(h), {
      message:
        'Restart failed at workspace: the new workspace ws-new-1 belongs to project proj-other, not proj-demo; the workspace "Demo Orchestrator" created for it was kept',
    });

    assert.equal(h.daemon.agentsCreated.length, 0);
    assert.deepEqual(h.daemon.created.map((entry) => entry.title), ["Demo Orchestrator"], "the workspace exists and is named");
  } finally {
    await h.cleanup();
  }
});

test("when the refresh after a workspace create throws, the failure names the workspace it created and kept", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    // The id a workspace created in this run will get; the daemon then refuses to read it back.
    h.daemon.unreadable.add("ws-new-1");

    await assert.rejects(() => run(h), {
      step: "workspace",
      message: 'Restart failed at workspace: daemon refused the lookup; the workspace "Demo Orchestrator" created for it was kept',
    });

    assert.deepEqual(h.daemon.created.map((entry) => entry.title), ["Demo Orchestrator"], "the workspace exists and is named");
    assert.equal(h.daemon.agentsCreated.length, 0, "no agent follows a workspace that could not be verified");
  } finally {
    await h.cleanup();
  }
});

test("run from a worktree, the orchestrator lands in the marker's workspace, never the worktree", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    h.daemon.addWorkspace({
      id: "ws-wt",
      projectId: "proj-demo",
      workspaceDirectory: join(h.projectRoot, "..", "demo-wt"),
      name: "feature-branch",
    });
    await writeCompleteMarker(h, { workspaceId: "ws-orch", orchestratorAgentId: "agent-archived" });

    const result = await service(h).restart({ workspaceId: "ws-wt" }, { paseo: h.daemon.paseo() });

    assert.equal(result.workspaceId, "ws-orch");
    assert.equal(h.daemon.agentsCreated[0]?.workspaceId, "ws-orch");
    assert.equal(h.daemon.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("with no marker, a worktree loses to the project's titled workspace on the project root", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    // Even a worktree that carries an orchestrator-style title loses to the root.
    h.daemon.addWorkspace({
      id: "ws-wt",
      projectId: "proj-demo",
      workspaceDirectory: join(h.projectRoot, "..", "demo-wt"),
      title: "Feature Orchestrator",
      name: "Feature Orchestrator",
    });

    const result = await service(h).restart({ workspaceId: "ws-wt" }, { paseo: h.daemon.paseo() });

    assert.equal(result.workspaceId, "ws-orch");
    assert.equal(h.daemon.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("with no marker and no Orchestrator workspace, a worktree gets <name> Orchestrator on the project root", async () => {
  const h = await harness();
  try {
    const worktreeDir = join(h.projectRoot, "..", "demo-wt");
    h.daemon.addWorkspace({ id: "ws-wt", projectId: "proj-demo", workspaceDirectory: worktreeDir, name: "feature-branch" });

    const result = await service(h).restart({ workspaceId: "ws-wt" }, { paseo: h.daemon.paseo() });

    assert.equal(result.workspaceId, "ws-new-1");
    assert.deepEqual(h.daemon.created, [
      { title: "Demo Orchestrator", source: { kind: "directory", path: h.projectRoot } },
    ]);
    assert.equal(await readMarker(worktreeDir), null);
  } finally {
    await h.cleanup();
  }
});

test("a later restart finds the workspace an earlier one created, by title", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    await run(h);
    await run(h);

    assert.equal(h.daemon.created.length, 1, "the second run created no workspace");
    assert.deepEqual(
      h.daemon.agentsCreated.map((agent) => agent.workspaceId),
      ["ws-new-1", "ws-new-1"],
    );
  } finally {
    await h.cleanup();
  }
});

test("an existing orchestrator, whatever its state, is ignored: another starts beside it", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    await writeCompleteMarker(h, { workspaceId: "ws-orch", orchestratorAgentId: "agent-live" });

    const result = await run(h);

    assert.equal(result.agentId, "agent-1");
    assert.notEqual(result.agentId, "agent-live");
    assert.equal(
      h.daemon.calls.some((call) => call.includes("agent-live")),
      false,
      "the earlier agent was never read, archived, messaged or reconfigured",
    );
    assert.deepEqual(h.daemon.calls, ["config.get", "workspaces.list", "agents.create:ws-orch"]);
  } finally {
    await h.cleanup();
  }
});

test("two overlapping restarts for one project create one orchestrator; the second joins with shared: true", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    let release: () => void = () => {};
    h.daemon.agentCreateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const owned: string[] = [];
    const restart = service(h, { onOwnedAgent: (id) => owned.push(id) });
    const deps = { paseo: h.daemon.paseo() };

    const first = restart.restart({ workspaceId: "ws-plain", goal: "first goal" }, deps);
    await settleUntil(() => h.daemon.calls.includes("agents.create:ws-new-1"));
    const second = restart.restart({ workspaceId: "ws-plain", goal: "second goal, must be ignored" }, deps);
    await settleUntil(() => h.daemon.calls.filter((call) => call.startsWith("refresh:")).length >= 2);
    release();

    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.agentId, b.agentId);
    assert.equal(h.daemon.agentsCreated.length, 1, "exactly one orchestrator was created");
    assert.deepEqual([a.shared, b.shared].sort(), [false, true]);
    const prompt = createdPrompt(h);
    assert.ok(prompt.includes("first goal"));
    assert.ok(!prompt.includes("second goal"), "the joiner's goal is not used");
    assert.deepEqual(owned, ["agent-1"], "onOwnedAgent ran once for the one agent");
    assert.equal(h.daemon.created.length, 1, "one workspace, not two");
  } finally {
    await h.cleanup();
  }
});

test("a restart from a second workspace of the same project joins the start already in flight", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-root", projectId: "proj-demo" });
    h.daemon.addWorkspace({
      id: "ws-wt",
      projectId: "proj-demo",
      workspaceDirectory: join(h.projectRoot, "..", "demo-wt"),
      name: "feature-branch",
    });
    let release: () => void = () => {};
    h.daemon.agentCreateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const restart = service(h);
    const deps = { paseo: h.daemon.paseo() };

    const first = restart.restart({ workspaceId: "ws-root", goal: "first goal" }, deps);
    await settleUntil(() => h.daemon.calls.includes("agents.create:ws-new-1"));
    const second = restart.restart({ workspaceId: "ws-wt", goal: "joiner goal, must be ignored" }, deps);
    await settleUntil(() => h.daemon.calls.includes("refresh:ws-wt"));
    release();

    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.agentId, b.agentId);
    assert.deepEqual([a.shared, b.shared].sort(), [false, true]);
    assert.equal(h.daemon.agentsCreated.length, 1, "the joiner from the other workspace started nothing");
    assert.equal(h.daemon.created.length, 1, "one workspace, on the project root");
    assert.ok(createdPrompt(h).includes("first goal"));
    assert.ok(!createdPrompt(h).includes("joiner goal"), "the joiner's goal is not used");
  } finally {
    await h.cleanup();
  }
});

test("a shared start that fails fails both callers the same way", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    let release: () => void = () => {};
    h.daemon.agentCreateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.daemon.agentCreateError = new Error("provider rejected the create");
    const restart = service(h);
    const deps = { paseo: h.daemon.paseo() };

    const first = restart.restart({ workspaceId: "ws-plain" }, deps);
    await settleUntil(() => h.daemon.calls.includes("agents.create:ws-new-1"));
    const second = restart.restart({ workspaceId: "ws-plain" }, deps);
    await settleUntil(() => h.daemon.calls.filter((call) => call.startsWith("refresh:")).length >= 2);
    release();

    const messages = await Promise.allSettled([first, second]).then((outcomes) =>
      outcomes.map((outcome) => (outcome.status === "rejected" ? outcome.reason.message : "fulfilled")),
    );
    // Both callers see the same failure, and it names the workspace the run created and kept.
    const expected = 'Restart failed at orchestrator: provider rejected the create; the workspace "Demo Orchestrator" created for it was kept';
    assert.deepEqual(messages, [expected, expected]);
  } finally {
    await h.cleanup();
  }
});

test("after an earlier start finished, a further orchestrator starts", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    const restart = service(h);
    const deps = { paseo: h.daemon.paseo() };

    const first = await restart.restart({ workspaceId: "ws-plain" }, deps);
    const second = await restart.restart({ workspaceId: "ws-plain" }, deps);

    assert.equal(first.shared, false);
    assert.equal(second.shared, false);
    assert.equal(first.agentId, "agent-1");
    assert.equal(second.agentId, "agent-2");
    assert.deepEqual(
      h.daemon.agentsCreated.map((agent) => agent.workspaceId),
      ["ws-new-1", "ws-new-1"],
    );
    assert.equal(h.daemon.created.length, 1, "the second run reused the workspace by title");
  } finally {
    await h.cleanup();
  }
});

test("a corrupt marker fails at preflight with the readMarker message and creates nothing", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    await mkdir(join(h.projectRoot, ".git"), { recursive: true });
    await writeFile(join(h.projectRoot, MARKER_PATH), "not json");

    await assert.rejects(() => service(h).restart({ workspaceId: "ws-orch" }, { paseo: h.daemon.paseo() }), {
      name: "RestartError",
      step: "preflight",
      message: `Restart failed at preflight: resume marker is not valid JSON: ${join(h.projectRoot, MARKER_PATH)}`,
    });

    assert.equal(h.daemon.agentsCreated.length, 0);
    assert.equal(h.daemon.created.length, 0);
    assert.deepEqual(
      h.daemon.calls.filter((call) => !call.startsWith("refresh:")),
      [],
      "the marker is read before anything else: no config read, no listing, no creation",
    );
    assert.deepEqual(h.exec.calls, []);
    assert.equal(await readFile(join(h.projectRoot, MARKER_PATH), "utf8"), "not json");
  } finally {
    await h.cleanup();
  }
});

test("an incomplete marker gets the agent; its steps stay as they were and the ids are recorded", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    const steps: Partial<Record<StepName, true>> = { mkdir: true, "git-init": true, marker: true, remote: true, "bmad-install": true, workspace: true };
    await mkdir(join(h.projectRoot, ".git"), { recursive: true });
    await writeInitialMarker(
      h.projectRoot,
      steps,
      { source: "agent", createdAt: "2026-12-25T09:00:00.000Z", requestedByAgentId: "agent-9" },
      { host: "none" },
    );
    // Provisioning stopped right after the workspace step: an id, no orchestrator.
    await markStep(h.projectRoot, "workspace", { workspaceId: "ws-orch" });

    const result = await run(h);

    assert.equal(result.agentId, "agent-1");
    assert.deepEqual(result.notices, []);
    const marker = await readMarker(h.projectRoot);
    assert.ok(marker);
    assert.deepEqual(marker.steps, steps, "the orchestrator step is not marked for a half-provisioned project");
    assert.equal(marker.orchestratorAgentId, "agent-1");
    assert.equal(marker.workspaceId, "ws-orch");
    assert.equal(marker.source, "agent");
    assert.equal(marker.requestedByAgentId, "agent-9");
  } finally {
    await h.cleanup();
  }
});

test("an unknown workspace fails at resolve, naming the id, with no side effect", async () => {
  const h = await harness();
  try {
    await assert.rejects(() => service(h).restart({ workspaceId: "ws-bogus" }, { paseo: h.daemon.paseo() }), {
      name: "RestartError",
      step: "resolve",
      message: "Restart failed at resolve: workspace not found on this daemon: ws-bogus",
    });

    assert.equal(h.daemon.agentsCreated.length, 0);
    assert.equal(h.daemon.created.length, 0);
    assert.deepEqual(h.daemon.calls, ["refresh:ws-bogus"]);
    assert.deepEqual(h.exec.calls, []);
  } finally {
    await h.cleanup();
  }
});

test("a workspace the daemon refuses to read fails at resolve too, naming the id", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    h.daemon.unreadable.add("ws-plain");

    await assert.rejects(() => service(h).restart({ workspaceId: "ws-plain" }, { paseo: h.daemon.paseo() }), {
      step: "resolve",
      message: "Restart failed at resolve: workspace ws-plain could not be read on this daemon: daemon refused the lookup",
    });

    assert.equal(h.daemon.created.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("a workspace with no project recorded fails at resolve", async () => {
  const sdk: RestartSdk = {
    config: { get: async () => ({}) },
    workspaces: {
      create: async () => ({ id: "ws-x" }),
      ref: () => ({
        refresh: async () => ({
          id: "ws-1",
          projectId: "",
          projectDisplayName: "Demo",
          projectRootPath: "/projects/demo",
          title: null,
          name: "demo",
          archivingAt: null,
        }),
        agents: { create: async () => ({ id: "agent-x" }) },
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  };

  await assert.rejects(() => resolveProject(sdk, "ws-1"), {
    step: "resolve",
    message: "Restart failed at resolve: workspace ws-1 has no project recorded on this daemon",
  });
});

test("a missing orchestrator or builder profile fails at preflight with provisioning's message and no side effect", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    await writeCompleteMarker(h, { workspaceId: "ws-orch", orchestratorAgentId: "agent-archived" });
    const restart = service(h);
    const deps = { paseo: h.daemon.paseo() };

    h.daemon.agentProfiles = [{ name: "BMAD Build", provider: "opencode", model: "glm" }];
    await assert.rejects(() => restart.restart({ workspaceId: "ws-orch" }, deps), {
      step: "preflight",
      message: "Restart failed at preflight: orchestrator profile not found on this daemon: BMAD Orchestrator",
    });
    h.daemon.agentProfiles = [{ name: "BMAD Orchestrator", provider: "claude", model: "opus" }];
    await assert.rejects(() => restart.restart({ workspaceId: "ws-orch" }, deps), {
      step: "preflight",
      message: "Restart failed at preflight: builder profile not found on this daemon: BMAD Build",
    });
    h.daemon.agentProfiles = [
      { name: "BMAD Orchestrator", model: "opus" },
      { name: "BMAD Build", provider: "opencode", model: "glm" },
    ];
    await assert.rejects(() => restart.restart({ workspaceId: "ws-orch" }, deps), {
      step: "preflight",
      message: "Restart failed at preflight: orchestrator profile has no provider: BMAD Orchestrator",
    });

    assert.equal(h.daemon.agentsCreated.length, 0);
    assert.equal(h.daemon.created.length, 0);
    // The three attempts read config three times and never got as far as a listing.
    assert.deepEqual(
      h.daemon.calls.filter((call) => call !== "refresh:ws-orch"),
      ["config.get", "config.get", "config.get"],
    );
    const marker = await readMarker(h.projectRoot);
    assert.equal(marker?.orchestratorAgentId, "agent-archived", "the marker is untouched");
  } finally {
    await h.cleanup();
  }
});

test("when agent creation fails, the restart fails at orchestrator and names the workspace it created and kept", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    h.daemon.agentCreateError = new Error("provider rejected the create");

    await assert.rejects(() => run(h), {
      step: "orchestrator",
      message:
        'Restart failed at orchestrator: provider rejected the create; the workspace "Demo Orchestrator" created for it was kept',
    });

    assert.deepEqual(h.daemon.created.map((entry) => entry.title), ["Demo Orchestrator"]);
    assert.equal(h.daemon.workspaces.at(-1)?.title, "Demo Orchestrator");
  } finally {
    await h.cleanup();
  }
});

test("when agent creation fails on a plugin project, the marker still names the earlier orchestrator", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    await writeCompleteMarker(h, { workspaceId: "ws-orch", orchestratorAgentId: "agent-archived" });
    h.daemon.agentCreateError = new Error("provider rejected the create");

    await assert.rejects(() => run(h), { step: "orchestrator" });

    const marker = await readMarker(h.projectRoot);
    assert.equal(marker?.orchestratorAgentId, "agent-archived");
  } finally {
    await h.cleanup();
  }
});

test("an unarmed repository gets no leak guard section, and a notice when the leak guard setting is on", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });

    const off = await run(h);
    assert.deepEqual(off.notices, []);
    assert.doesNotMatch(createdPrompt(h, 0), /Leak guard/);

    const on = await run(h, {
      settings: { ...SETTINGS, leakguardEnabled: true, leakguardPromptTemplate: "## Guard\n\nCustom rules." },
    });
    assert.deepEqual(on.notices, [
      "The leak guard setting is on, but this repository has no leak guard hooks configured, so the prompt carries no leak guard section.",
    ]);
    assert.doesNotMatch(createdPrompt(h, 1), /Leak guard|Custom rules/);
  } finally {
    await h.cleanup();
  }
});

test("an armed repository gets the leak guard section, whatever the setting says", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });

    const result = await run(h, { settings: { ...SETTINGS, leakguardEnabled: false }, exec: armedExec(h.exec) });

    assert.deepEqual(result.notices, []);
    assert.match(createdPrompt(h), /## Leak guard/);
    assert.match(createdPrompt(h), /leak guard git hooks armed/);
    assert.deepEqual(h.exec.calls, [{ file: "git", args: LEAKGUARD_QUERY, cwd: h.projectRoot }]);
  } finally {
    await h.cleanup();
  }
});

test("the leak guard section follows the operator's template when the repository is armed", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });

    await run(h, { settings: { ...SETTINGS, leakguardPromptTemplate: "## Guard\n\nHouse rules." }, exec: armedExec(h.exec) });

    assert.match(createdPrompt(h), /## Guard\n\nHouse rules\./);
    assert.doesNotMatch(createdPrompt(h), /## Leak guard/);
  } finally {
    await h.cleanup();
  }
});

test("the goal reaches the prompt verbatim and never a path, a title or a command argument", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    const goal = "  spaced  goal\n\twith tabs `tick` ``` and $HOME; $(id) \"quoted\"  ";

    const result = await run(h, { goal });

    assert.ok(createdPrompt(h).includes(goal), "verbatim, whitespace and all");
    const fenceLines = createdPrompt(h).split("\n").filter((line) => /^`{4,}$/.test(line));
    assert.equal(fenceLines.length, 2);
    assert.ok((fenceLines[0]?.length ?? 0) > 3, "the fence outlasts the backtick run in the goal");
    assert.deepEqual(result.notices, []);
    for (const needle of ["spaced", "$HOME", "$(id)", "tabs"]) {
      assert.ok(!h.daemon.created[0]?.title.includes(needle), "the workspace title carries no goal text");
      assert.ok(!h.daemon.created[0]?.source.path.includes(needle), "the workspace path carries no goal text");
      assert.ok(!h.exec.calls.some((call) => call.args.join(" ").includes(needle) || call.cwd?.includes(needle)), "no argv carries goal text");
    }
  } finally {
    await h.cleanup();
  }
});

test("a whitespace-only goal is no goal", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });

    const result = await service(h).restart({ workspaceId: "ws-plain", goal: " \n\t " }, { paseo: h.daemon.paseo() });

    assert.ok(createdPrompt(h).endsWith(`${RESTART_NO_GOAL_BLOCK}\n`));
    assert.equal(result.agentId, "agent-1");
  } finally {
    await h.cleanup();
  }
});

test("a failed marker update is a notice, not a failure", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-orch", projectId: "proj-demo", title: "Demo Orchestrator", name: "Demo Orchestrator" });
    await writeCompleteMarker(h, { workspaceId: "ws-orch", orchestratorAgentId: "agent-archived" });
    // Once the agent exists, the marker becomes unreadable.
    h.daemon.afterAgentCreate = async () => {
      await rm(join(h.projectRoot, MARKER_PATH));
      await mkdir(join(h.projectRoot, MARKER_PATH));
    };

    const result = await run(h);

    assert.equal(result.agentId, "agent-1");
    assert.equal(result.notices.length, 1);
    assert.match(
      result.notices[0]!,
      /^The orchestrator started, but the resume marker could not be updated to point at it: resume marker exists but cannot be read: .*\(EISDIR\)$/,
    );
    assert.equal(h.daemon.agentsCreated.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("RestartError names the step and scrubs its detail", () => {
  const error = new RestartError("orchestrator", "provider said token=abcdefghijklmnopqrstuvwx and left");
  assert.equal(error.name, "RestartError");
  assert.equal(error.step, "orchestrator");
  // The scrubber takes the whole credential-shaped assignment, key included.
  assert.equal(error.message, "Restart failed at orchestrator: provider said [redacted] and left");
  assert.ok(error instanceof Error);
});

test("a provider failure carrying a secret is scrubbed before it reaches the operator", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    h.daemon.agentCreateError = new Error("Authorization: Bearer abcdefghijklmnop");

    await assert.rejects(
      () => run(h),
      (error: unknown) =>
        error instanceof RestartError &&
        error.step === "orchestrator" &&
        error.message ===
          'Restart failed at orchestrator: [redacted]; the workspace "Demo Orchestrator" created for it was kept',
    );
  } finally {
    await h.cleanup();
  }
});

test("isLeakguardArmed asks git in the project root and only non-empty stdout counts as armed", async () => {
  const calls: { file: string; args: string[]; cwd?: string }[] = [];
  const answering =
    (answer: string | Error): ExecFn =>
    async (file, args, options) => {
      calls.push({ file, args, cwd: options?.cwd });
      if (answer instanceof Error) throw answer;
      return { stdout: answer, stderr: "" };
    };

  assert.equal(await isLeakguardArmed("/projects/demo", answering("hook.leakguard.pre-commit\n")), true);
  assert.equal(await isLeakguardArmed("/projects/demo", answering("   \n")), false, "empty output means not armed");
  assert.equal(
    await isLeakguardArmed("/projects/demo", answering(new Error("exit code 1"))),
    false,
    "git's no-match exit means not armed",
  );
  assert.deepEqual(calls[0], { file: "git", args: LEAKGUARD_QUERY, cwd: "/projects/demo" });
});

test("isLeakguardArmed asks real git: unarmed in a fresh repository, armed once a hook.leakguard key exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-restart-git-"));
  try {
    await shellFreeExec("git", ["init"], { cwd: root });
    assert.equal(await isLeakguardArmed(root, shellFreeExec), false, "a fresh repository has no leak guard hooks");

    await shellFreeExec("git", ["config", "hook.leakguard-pre-commit.command", "true"], { cwd: root });
    assert.equal(await isLeakguardArmed(root, shellFreeExec), true, "one hook.leakguard key means armed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function entry(input: Partial<RestartWorkspaceEntry> & { id: string }): RestartWorkspaceEntry {
  return {
    projectId: "proj-demo",
    projectRootPath: "/projects/demo",
    workspaceDirectory: "/projects/demo",
    title: null,
    name: `name-${input.id}`,
    archivingAt: null,
    ...input,
  };
}

const DEMO: ResolvedProject = { projectId: "proj-demo", projectRootPath: "/projects/demo", projectDisplayName: "Demo" };

test("chooseOrchestratorWorkspace prefers the marker's live workspace, then a titled one on the root, else nothing", () => {
  const marker = { version: 1 as const, steps: {}, workspaceId: "ws-marker" };
  const complete = {
    version: 1 as const,
    steps: { orchestrator: true as const },
    workspaceId: "ws-marker",
    orchestratorAgentId: "agent-1",
  };
  const viaMarker = { workspaceId: "ws-marker", workspaceTitle: "name-ws-marker", source: "marker" as const };

  // The marker's workspace, while it is live in the project.
  assert.deepEqual(
    chooseOrchestratorWorkspace({
      project: DEMO,
      marker,
      workspaces: [entry({ id: "ws-titled", title: "Demo Orchestrator" }), entry({ id: "ws-marker" })],
    }),
    viaMarker,
  );
  // Steps on the marker play no part: an incomplete marker's workspace counts the same.
  assert.deepEqual(chooseOrchestratorWorkspace({ project: DEMO, marker: complete, workspaces: [entry({ id: "ws-marker" })] }), viaMarker);

  // The marker's workspace archived, or in another project: fall through to the title.
  const viaTitle = { workspaceId: "ws-titled", workspaceTitle: "Demo Orchestrator", source: "title" as const };
  for (const workspaces of [
    [entry({ id: "ws-marker", archivingAt: "2026-12-25T00:00:00.000Z" }), entry({ id: "ws-titled", title: "Demo Orchestrator" })],
    [entry({ id: "ws-marker", projectId: "proj-other" }), entry({ id: "ws-titled", title: "Demo Orchestrator" })],
  ]) {
    assert.deepEqual(chooseOrchestratorWorkspace({ project: DEMO, marker, workspaces }), viaTitle);
  }

  // No marker: a live workspace of the project titled * Orchestrator that sits on the project root.
  assert.deepEqual(
    chooseOrchestratorWorkspace({
      project: DEMO,
      marker: null,
      workspaces: [
        entry({ id: "ws-wt", workspaceDirectory: "/projects/demo-wt", title: "Feature Orchestrator" }),
        entry({ id: "ws-archiving", title: "Old Orchestrator", archivingAt: "2026-12-25T00:00:00.000Z" }),
        entry({ id: "ws-root", title: "Demo Orchestrator" }),
        entry({ id: "ws-plain", title: "Scratch" }),
      ],
    }),
    { workspaceId: "ws-root", workspaceTitle: "Demo Orchestrator", source: "title" },
  );
  // A titled worktree never qualifies: with nothing titled on the root, one is created.
  for (const workspaces of [
    [entry({ id: "ws-wt", workspaceDirectory: "/projects/demo-wt", title: "Feature Orchestrator" })],
    [
      entry({ id: "ws-wt", workspaceDirectory: "/projects/demo/.worktrees/demo-wt", title: "Feature Orchestrator" }),
      entry({ id: "ws-nested", workspaceDirectory: "/projects/demo/nested", title: "Nested Orchestrator" }),
    ],
  ]) {
    assert.equal(chooseOrchestratorWorkspace({ project: DEMO, marker: null, workspaces }), null);
  }
  // Several on the root qualify: the lowest id wins, whatever the listing order.
  assert.deepEqual(
    chooseOrchestratorWorkspace({
      project: DEMO,
      marker: null,
      workspaces: [entry({ id: "ws-b", title: "Second Orchestrator" }), entry({ id: "ws-a", title: "Demo Orchestrator" })],
    }),
    { workspaceId: "ws-a", workspaceTitle: "Demo Orchestrator", source: "title" },
  );
  // A trailing separator on either side does not hide the project root.
  const viaRoot = { workspaceId: "ws-root", workspaceTitle: "Demo Orchestrator", source: "title" as const };
  assert.deepEqual(
    chooseOrchestratorWorkspace({
      project: { ...DEMO, projectRootPath: "/projects/demo/" },
      marker: null,
      workspaces: [entry({ id: "ws-root", title: "Demo Orchestrator" })],
    }),
    viaRoot,
  );
  assert.deepEqual(
    chooseOrchestratorWorkspace({
      project: DEMO,
      marker: null,
      workspaces: [entry({ id: "ws-root", title: "Demo Orchestrator", workspaceDirectory: "/projects/demo/" })],
    }),
    viaRoot,
  );
  // An untitled workspace whose derived name ends in Orchestrator counts as titled.
  assert.deepEqual(
    chooseOrchestratorWorkspace({ project: DEMO, marker: null, workspaces: [entry({ id: "ws-named", name: "Demo Orchestrator" })] }),
    { workspaceId: "ws-named", workspaceTitle: "Demo Orchestrator", source: "title" },
  );

  // Only the project's own live workspaces count, and only a trailing " Orchestrator".
  for (const workspaces of [
    [],
    [entry({ id: "ws-other-project", projectId: "proj-other", title: "Other Orchestrator" })],
    [entry({ id: "ws-archiving", title: "Demo Orchestrator", archivingAt: "2026-12-25T00:00:00.000Z" })],
    [entry({ id: "ws-plain", title: "Demo" })],
    [entry({ id: "ws-notes", title: "Orchestrator notes" })],
  ]) {
    assert.equal(chooseOrchestratorWorkspace({ project: DEMO, marker: null, workspaces }), null);
  }
  // A marker whose workspace is gone, with nothing titled: create.
  assert.equal(chooseOrchestratorWorkspace({ project: DEMO, marker, workspaces: [entry({ id: "ws-plain" })] }), null);
});

test("the service applies the dev settings override like every other runtime setting", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    const previous = process.env.PNP_DEV_SETTINGS;
    process.env.PNP_DEV_SETTINGS = JSON.stringify({ builderProfile: "BMAD Orchestrator" });
    try {
      await service(h).restart({ workspaceId: "ws-plain" }, { paseo: h.daemon.paseo() });
    } finally {
      if (previous === undefined) delete process.env.PNP_DEV_SETTINGS;
      else process.env.PNP_DEV_SETTINGS = previous;
    }
    assert.match(createdPrompt(h), /agent profile named "BMAD Orchestrator"/);
  } finally {
    await h.cleanup();
  }
});

test("unreadable settings fail at preflight and leave the project free for a later restart", async () => {
  const h = await harness();
  try {
    h.daemon.addWorkspace({ id: "ws-plain", projectId: "proj-demo" });
    let broken = true;
    const restart = createRestartService(
      async () => {
        if (broken) throw new Error("settings not ready: file missing");
        return SETTINGS;
      },
      {},
      { exec: h.exec.exec },
    );
    const deps = { paseo: h.daemon.paseo() };

    await assert.rejects(() => restart.restart({ workspaceId: "ws-plain" }, deps), {
      step: "preflight",
      message: "Restart failed at preflight: settings not ready: file missing",
    });
    assert.equal(h.daemon.created.length, 0);
    assert.equal(h.daemon.agentsCreated.length, 0);

    broken = false;
    const result = await restart.restart({ workspaceId: "ws-plain" }, deps);
    assert.equal(result.agentId, "agent-1");
    assert.equal(result.shared, false);
  } finally {
    await h.cleanup();
  }
});
