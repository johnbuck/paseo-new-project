import assert from "assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createNewProjectTool,
  createOrchestratorPromptTool,
  createToolHookControl,
  type StartProvisionFn,
} from "./tool-attach.ts";
import { createCapGuard } from "./agent-cap.ts";
import { MARKER_PATH } from "./validate.ts";
import { OWNED_LABEL, PARENT_LABEL } from "../shared/labels.ts";
import { orchestratorPrompt } from "../shared/prompts.ts";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import type { SettingsValues } from "../shared/settings.ts";
import type { AgentCapDecision } from "./agent-cap.ts";

function makeRequest(overrides: Record<string, unknown> & { labels: Record<string, string> }): PluginSessionOpenRequest {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "/tmp/demo",
    reason: "resume",
    purpose: "interactive",
    title: "Demo",
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  } as PluginSessionOpenRequest;
}

const DEFAULTS: SettingsValues = {
  root: "~/Projects",
  orchestratorProfile: "BMAD Orchestrator",
  builderProfile: "BMAD Build",
  bmadTools: "claude-code,opencode,pi,hermes",
  agentToolEnabled: true,
  escalationDelaySeconds: 120,
  agentDailyCap: 3,
  leakguardEnabled: false,
  leakguardPath: "/nonexistent/leakguard",
  promptTemplate: "",
  leakguardPromptTemplate: "",
  gitHost: "none",
  giteaBase: "",
};

type HookResult = { tools: AgentToolDefinition[] } | void;

function hookControl(tools: AgentToolDefinition[]) {
  let handler: ((payload: { request: PluginSessionOpenRequest }) => Promise<HookResult>) | null = null;
  const server = {
    addHook: (name: string, h: typeof handler) => {
      assert.equal(name, "agent.open.before");
      handler = h;
      return () => {
        handler = null;
      };
    },
  } as never;
  const control = createToolHookControl({
    server,
    tools,
    readInitial: async () => DEFAULTS,
    subscribe: () => () => {},
  });
  return {
    control,
    call: async (request: PluginSessionOpenRequest) => {
      if (!handler) throw new Error("hook not registered");
      return (await handler({ request })) as HookResult;
    },
  };
}

const allowCap: AgentCapDecision = { allowed: true, count: 0, cap: 3 };
const refuseCap: AgentCapDecision = {
  allowed: false,
  count: 3,
  cap: 3,
  message: "new_project refused: the daily cap on agent-created projects is reached (3/3 today). The operator can create the project directly.",
};

function bothTools(): AgentToolDefinition[] {
  return [
    createNewProjectTool((() => ({ jobId: "j", existed: false })) as StartProvisionFn, async () => allowCap),
    createOrchestratorPromptTool(async () => ({ builderProfile: "BMAD Build", leakguard: false })),
  ];
}test("an unlabelled top-level agent is offered both tools", async () => {
  const tools = bothTools();
  const { control, call } = hookControl(tools);
  await control.start();

  const attached = await call(makeRequest({ labels: {} }));
  assert.ok(attached);
  assert.equal(attached.tools.length, 2);
  assert.equal(attached.tools.includes(tools[0]), true);
  assert.equal(attached.tools.includes(tools[1]), true);
  assert.deepEqual(attached.tools.map((tool) => tool.name).sort(), ["new_project", "orchestrator_prompt"]);
  control.dispose();
});

test("a labelled plugin orchestrator is still offered both tools", async () => {
  const tools = bothTools();
  const { control, call } = hookControl(tools);
  await control.start();

  const attached = await call(makeRequest({ labels: { [OWNED_LABEL]: "true" } }));
  assert.ok(attached);
  assert.equal(attached.tools.length, 2);
  control.dispose();
});

test("a sub-agent carrying the parent label is offered neither tool", async () => {
  const tools = bothTools();
  const { control, call } = hookControl(tools);
  await control.start();

  const child = await call(makeRequest({ labels: { [PARENT_LABEL]: "some-parent" } }));
  assert.equal(child, undefined);
  // A forged owned label must not change that.
  const forgedChild = await call(makeRequest({ labels: { [OWNED_LABEL]: "true", [PARENT_LABEL]: "some-parent" } }));
  assert.equal(forgedChild, undefined);
  control.dispose();
});

function topLevelContext(id = "a1") {
  return {
    agent: { id, workspaceId: "ws-1", parentAgentId: null, provider: "claude", cwd: "/tmp", title: null },
    paseo: {},
  } as never;
}

function childContext() {
  return {
    agent: { id: "a2", workspaceId: "ws-1", parentAgentId: "a1", provider: "claude", cwd: "/tmp", title: null },
    paseo: {},
  } as never;
}

test("new_project executes for a top-level agent as an agent-source run with provenance", async () => {
  const starts: unknown[] = [];
  const capChecks: string[] = [];
  const tool = createNewProjectTool(((input, _paseo) => {
    starts.push(input);
    return { jobId: "j", existed: false };
  }) as StartProvisionFn, async (name) => {
    capChecks.push(name);
    return allowCap;
  });

  const ok = await tool.execute({ name: "demo", goal: "ship it" }, topLevelContext("agent-77"));
  assert.match(ok.text ?? "", /started as j/);
  assert.equal(ok.isError, undefined);
  assert.equal(starts.length, 1);
  const start = starts[0] as { name: string; goal?: string; goalSource: string; source: string; requestedByAgentId?: string };
  assert.equal(start.name, "demo");
  assert.equal(start.goal, "ship it");
  assert.equal(start.goalSource, "agent");
  assert.equal(start.source, "agent");
  assert.equal(start.requestedByAgentId, "agent-77");
  assert.deepEqual(capChecks, ["demo"]);
});

test("new_project's description says what a configured git host adds, and that nothing is pushed", () => {
  const tool = createNewProjectTool((() => ({ jobId: "j", existed: false })) as StartProvisionFn, async () => allowCap);
  assert.match(tool.description, /When a git host is set in the plugin settings, the repository also gets an origin remote on that host, named after the project's directory slug/);
  assert.match(tool.description, /a private GitHub repository created at provisioning, or a Gitea repository that the first push creates\. Nothing is committed or pushed\./);
});

test("new_project refuses a sub-agent even if the tool somehow reached it", async () => {
  const starts: unknown[] = [];
  const capChecks: string[] = [];
  const tool = createNewProjectTool(((input) => {
    starts.push(input);
    return { jobId: "j", existed: false };
  }) as StartProvisionFn, async (name) => {
    capChecks.push(name);
    return allowCap;
  });

  const refused = await tool.execute({ name: "demo" }, childContext());
  assert.equal(refused.isError, true);
  assert.match(refused.text ?? "", /top-level|parent/i);
  assert.equal(starts.length, 0);
  assert.equal(capChecks.length, 0);
});

test("new_project refuses when the daily cap is reached and starts nothing", async () => {
  const starts: unknown[] = [];
  const tool = createNewProjectTool(((input) => {
    starts.push(input);
    return { jobId: "j", existed: false };
  }) as StartProvisionFn, async () => refuseCap);

  const refused = await tool.execute({ name: "demo" }, topLevelContext());
  assert.equal(refused.isError, true);
  assert.match(refused.text ?? "", /cap/i);
  assert.match(refused.text ?? "", /operator can create the project directly/);
  assert.equal(starts.length, 0);
});

const PROMPT_SETTINGS = { builderProfile: DEFAULTS.builderProfile, leakguard: false };

test("orchestrator_prompt returns the standard prompt for the configured builder", async () => {
  const tool = createOrchestratorPromptTool(async () => PROMPT_SETTINGS);
  const result = await tool.execute({}, topLevelContext());
  assert.equal(result.isError, undefined);
  assert.equal(result.text, orchestratorPrompt({ builderProfile: DEFAULTS.builderProfile }));
});

test("orchestrator_prompt with a goal returns the agent-supplied goal variant", async () => {
  const tool = createOrchestratorPromptTool(async () => PROMPT_SETTINGS);
  const result = await tool.execute({ goal: "ship it" }, topLevelContext());
  assert.equal(result.text, orchestratorPrompt({ builderProfile: DEFAULTS.builderProfile, goal: "ship it", goalSource: "agent" }));
  assert.match(result.text ?? "", /another Paseo agent/i);
});

test("orchestrator_prompt carries the leak guard section exactly when the setting is on", async () => {
  const armed = createOrchestratorPromptTool(async () => ({ ...PROMPT_SETTINGS, leakguard: true }));
  const armedResult = await armed.execute({}, topLevelContext());
  assert.equal(armedResult.text, orchestratorPrompt({ builderProfile: DEFAULTS.builderProfile, leakguard: true }));
  assert.match(armedResult.text ?? "", /## Leak guard/);
  const plain = await createOrchestratorPromptTool(async () => PROMPT_SETTINGS).execute({}, topLevelContext());
  assert.doesNotMatch(plain.text ?? "", /Leak guard|Leakguard/);
});

test("orchestrator_prompt returns the operator's custom template", async () => {
  const tool = createOrchestratorPromptTool(async () => ({
    ...PROMPT_SETTINGS,
    template: "Edited prompt for {{builderProfile}}.\n\n{{goal}}",
  }));
  const result = await tool.execute({}, topLevelContext());
  assert.match(result.text ?? "", /^Edited prompt for BMAD Build\./);
  assert.doesNotMatch(result.text ?? "", /Sub-agents and permissions/);
});

test("orchestrator_prompt refuses a sub-agent and creates nothing", async () => {
  const tool = createOrchestratorPromptTool(async () => PROMPT_SETTINGS);
  const refused = await tool.execute({}, childContext());
  assert.equal(refused.isError, true);
  assert.match(refused.text ?? "", /top-level|parent/i);
});

async function seedAgentMarker(root: string, name: string): Promise<void> {
  const target = join(root, name);
  await mkdir(join(target, ".git"), { recursive: true });
  const marker = { version: 1, steps: {}, source: "agent", createdAt: new Date().toISOString() };
  await writeFile(join(target, MARKER_PATH), `${JSON.stringify(marker, null, 2)}\n`, "utf8");
}

test("two simultaneous new_project calls with one slot left: exactly one proceeds", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-tool-cap-"));
  try {
    await seedAgentMarker(root, "taken-1");
    await seedAgentMarker(root, "taken-2");
    const guard = createCapGuard(async () => ({ root, cap: 3 }));

    const starts: string[] = [];
    const tool = createNewProjectTool(((input) => {
      starts.push(input.name);
      assert.equal(typeof input.release, "function");
      return { jobId: `j-${starts.length}`, existed: false };
    }) as StartProvisionFn, (name) => guard.check(name));

    const [a, b] = await Promise.all([
      tool.execute({ name: "alpha" }, topLevelContext()),
      tool.execute({ name: "beta" }, topLevelContext()),
    ]);

    const ok = [a, b].filter((result) => !result.isError);
    const refused = [a, b].filter((result) => result.isError);
    assert.equal(ok.length, 1, "exactly one call proceeds");
    assert.equal(refused.length, 1, "exactly one call is refused");
    assert.match(ok[0].text ?? "", /started as/);
    assert.match(refused[0].text ?? "", /cap/i);
    assert.match(refused[0].text ?? "", /operator can create the project directly/);
    assert.equal(starts.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function lifecycleControl(initial: SettingsValues) {
  let registered = 0;
  let unregistered = 0;
  let listener: ((values: SettingsValues) => void) | null = null;
  const server = {
    addHook: (name: string, handler: unknown) => {
      assert.equal(name, "agent.open.before");
      assert.ok(handler);
      registered += 1;
      return () => {
        unregistered += 1;
      };
    },
  } as never;
  const control = createToolHookControl({
    server,
    tools: bothTools(),
    readInitial: async () => initial,
    subscribe: (l) => {
      listener = l;
      return () => {
        listener = null;
      };
    },
  });
  return {
    control,
    counts: () => ({ registered, unregistered }),
    push: (values: Partial<SettingsValues>) => listener?.({ ...initial, ...values }),
  };
}

test("the hook lifecycle follows the setting: off at startup, on and off on change, off on dispose", async () => {
  const off: SettingsValues = { ...DEFAULTS, agentToolEnabled: false };
  const { control, counts, push } = lifecycleControl(off);
  await control.start();
  assert.deepEqual(counts(), { registered: 0, unregistered: 0 });

  push({ agentToolEnabled: true });
  assert.deepEqual(counts(), { registered: 1, unregistered: 0 });

  // A redundant push while already registered must not double-register.
  push({ agentToolEnabled: true });
  assert.deepEqual(counts(), { registered: 1, unregistered: 0 });

  push({ agentToolEnabled: false });
  assert.deepEqual(counts(), { registered: 1, unregistered: 1 });

  push({ agentToolEnabled: true });
  assert.deepEqual(counts(), { registered: 2, unregistered: 1 });

  control.dispose();
  assert.deepEqual(counts(), { registered: 2, unregistered: 2 });
});

test("the hook registers exactly once when the setting is on at startup", async () => {
  const { control, counts, push } = lifecycleControl(DEFAULTS);
  await control.start();
  assert.deepEqual(counts(), { registered: 1, unregistered: 0 });
  push({ agentToolEnabled: true });
  assert.deepEqual(counts(), { registered: 1, unregistered: 0 });
  control.dispose();
  assert.deepEqual(counts(), { registered: 1, unregistered: 1 });
});
