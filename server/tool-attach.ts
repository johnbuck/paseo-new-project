import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { SettingsValues } from "../shared/settings.ts";
import { orchestratorPrompt } from "../shared/prompts.ts";
import { z } from "zod";
import { PARENT_LABEL } from "../shared/labels.ts";
import type { AgentCapDecision } from "./agent-cap.ts";

/**
 * T9+: the new_project and orchestrator_prompt agent tools, attached at
 * session open to every top-level agent (no parent), and only while the host
 * setting enables them. The agent.open.before hook registration is
 * conditional so a default install/reload never marks open sessions stale.
 */

export interface StartProvisionFn {
  (
    input: {
      name: string;
      goal?: string;
      goalSource: "operator" | "agent";
      source: "operator" | "agent";
      requestedByAgentId?: string;
      /** Releases the cap slot when the started job settles; called by the provision service. */
      release?: () => void;
    },
    paseo: unknown,
  ): { jobId: string; existed: boolean };
}

/** Returns the cap decision plus the releaseSlot the caller must pass through to the provision start. */
export type CheckCapFn = (name: string) => Promise<AgentCapDecision & { releaseSlot?: () => void }>;

const NOT_TOP_LEVEL = (tool: string) => ({
  text: `${tool} is limited to top-level agents; this agent has a parent and cannot use it.`,
  isError: true,
});

export function createNewProjectTool(start: StartProvisionFn, checkCap: CheckCapFn): AgentToolDefinition {
  return defineAgentTool({
    name: "new_project",
    title: "New project",
    description:
      "Provision a new project: directory with git and an unattended BMAD install, a registered Paseo project, an Orchestrator workspace titled with the project name, and a started orchestrator agent. When a git host is set in the plugin settings, the repository also gets an origin remote on that host, named after the project's directory slug: a private GitHub repository created at provisioning, or a Gitea repository that the first push creates. Nothing is committed or pushed. Safe to re-run for the same name. Subject to a per-day cap on agent-created projects. Returns a job id; the job keeps running after this call.",
    input: z.object({
      name: z.string().min(1).describe("Project name; spaces and capitals are fine, the directory uses a lowercase slug of it (e.g. \"Demo Web App\" -> demo-web-app)"),
      goal: z.string().optional().describe("Optional first goal for the orchestrator"),
    }),
    execute: async (input, context) => {
      // A forged label must not grant the tool: the executing agent's own
      // context must show it is top-level.
      if (context.agent.parentAgentId !== null) {
        return NOT_TOP_LEVEL("new_project");
      }
      // The per-day cap applies only to agent-initiated provisioning; the
      // operator's slash command and Command Center form bypass it entirely,
      // and so does re-running a project that already has a marker.
      const cap = await checkCap(input.name);
      if (!cap.allowed) {
        return { text: cap.message ?? "new_project refused by the agent daily cap.", isError: true };
      }
      const result = start(
        {
          name: input.name,
          goal: input.goal,
          goalSource: "agent",
          source: "agent",
          requestedByAgentId: context.agent.id,
          release: cap.releaseSlot,
        },
        context.paseo,
      );
      return {
        text: [
          `Provision job ${result.existed ? "already running as" : "started as"} ${result.jobId}.`,
          "The job runs in the background and survives this call.",
          "Status reaches the operator through the New project: provision status surface; do not block on it.",
        ].join(" "),
      };
    },
  });
}

export interface OrchestratorPromptSettings {
  builderProfile: string;
  leakguard: boolean;
  /** Operator-edited templates; empty means the built-in defaults. */
  template?: string;
  leakguardTemplate?: string;
}

export function createOrchestratorPromptTool(loadPromptSettings: () => Promise<OrchestratorPromptSettings>): AgentToolDefinition {
  return defineAgentTool({
    name: "orchestrator_prompt",
    title: "Orchestrator prompt",
    description:
      "Returns the standard prompt for a newly provisioned project's orchestrator agent, built for the configured builder profile and without the remote section a configured git host adds. Read-only: creates nothing and has no side effects. An optional goal returns the goal variant, with the goal marked as supplied by another agent.",
    input: z.object({
      goal: z.string().optional().describe("Optional project goal for the goal variant of the prompt"),
    }),
    execute: async (input, context) => {
      if (context.agent.parentAgentId !== null) {
        return NOT_TOP_LEVEL("orchestrator_prompt");
      }
      const promptSettings = await loadPromptSettings();
      const text = orchestratorPrompt(
        input.goal === undefined
          ? promptSettings
          : { ...promptSettings, goal: input.goal, goalSource: "agent" },
      );
      return { text };
    },
  });
}

export interface ToolHookControl {
  start(): Promise<void>;
  dispose(): void;
}

export interface ToolHookDeps {
  server: PluginServerContext;
  tools: AgentToolDefinition[];
  readInitial: () => Promise<SettingsValues>;
  subscribe: (listener: (values: SettingsValues) => void) => () => void;
  log?: (...args: unknown[]) => void;
}

export function createToolHookControl(deps: ToolHookDeps): ToolHookControl {
  const log = deps.log ?? (() => {});
  let disposeHook: (() => void) | null = null;
  let disposed = false;

  const handler = async ({ request }: { request: PluginSessionOpenRequest }) => {
    // Top-level means no parent: Paseo stamps the parent label on every
    // sub-agent, so its presence skips the tools. The label is forgeable in
    // principle, which is why each tool's execute re-checks
    // context.agent.parentAgentId before doing anything.
    if (request.labels?.[PARENT_LABEL]) return;
    log(`agent tools offered to top-level agent ${request.agentId} at session open`);
    return { ...request, tools: [...request.tools, ...deps.tools] };
  };

  const register = () => {
    if (disposed || disposeHook) return;
    disposeHook = deps.server.addHook("agent.open.before", handler);
    log("agent tools enabled: agent.open.before registered (open sessions will reopen once, before their next idle prompt)");
  };

  const unregister = () => {
    if (!disposeHook) return;
    disposeHook();
    disposeHook = null;
    log("agent tools disabled: agent.open.before unregistered");
  };

  const applySetting = (enabled: boolean) => {
    if (enabled) register();
    else unregister();
  };

  let unsubscribe: (() => void) | null = deps.subscribe((values) => applySetting(values.agentToolEnabled));

  return {
    async start() {
      try {
        const initial = await deps.readInitial();
        applySetting(initial.agentToolEnabled);
        if (!initial.agentToolEnabled) log("agent tools off at startup: agent.open.before not registered");
      } catch (error) {
        log("agent tool settings read failed; leaving the hook unregistered:", error instanceof Error ? error.message : String(error));
      }
    },
    dispose() {
      disposed = true;
      unsubscribe?.();
      unsubscribe = null;
      unregister();
    },
  };
}
