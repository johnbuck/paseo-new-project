import { orchestratorPrompt } from "../shared/prompts.ts";
import type { SettingsValues } from "../shared/settings.ts";
import type { PaseoApi } from "@getpaseo/client";
import { JobRegistry, type JobStatus } from "./jobs.ts";
import { shellFreeExec } from "./exec.ts";
import { runProvision, type ExecFn, type ProvisionerSdk } from "./provisioner.ts";
import { applyDevOverrides, expandHome } from "./settings-resolve.ts";
import { toProjectSlug } from "./validate.ts";

export function adaptSdk(paseo: PaseoApi): ProvisionerSdk {
  return {
    config: {
      get: async () => {
        const result = await paseo.config.get();
        return { agentProfiles: result.config.agentProfiles };
      },
    },
    workspaces: {
      create: (input) => paseo.workspaces.create(input),
      ref: (id) => paseo.workspaces.ref(id),
      list: async (input) => {
        const result = await paseo.workspaces.list(input);
        return {
          entries: result.entries.map((workspace) => ({
            id: workspace.id,
            workspaceDirectory: workspace.workspaceDirectory ?? null,
            archivingAt: workspace.archivingAt ?? null,
          })),
          pageInfo: result.pageInfo,
        };
      },
    },
    agents: {
      ref: (id) => paseo.agents.ref(id),
      list: async (input) => {
        const result = await paseo.agents.list(input as never);
        return {
          entries: result.entries.map((entry) => ({
            id: entry.agent.id,
            cwd: entry.agent.cwd,
            archivedAt: entry.agent.archivedAt ?? null,
          })),
          pageInfo: result.pageInfo,
        };
      },
    },
  };
}

export interface ProvisionStartInput {
  name: string;
  goal?: string;
  /** "agent" only when the request came through the new_project agent tool. */
  goalSource?: "operator" | "agent";
  /** Marker provenance: "agent" runs are counted by the agent daily cap. */
  source?: "operator" | "agent";
  /** Requesting agent id for agent-created projects; reaches the marker and the prompt. */
  requestedByAgentId?: string;
  /**
   * Called exactly once when this start's job settles, or immediately when a
   * job for the name is already running (this call started nothing). The
   * agent-tool path uses it to release the cap slot it reserved.
   */
  release?: () => void;
}

export interface ProvisionServiceOverrides {
  /** Test seam: replaces the real execFile-backed exec. */
  exec?: ExecFn;
}

export interface ProvisionService {
  start(input: ProvisionStartInput, deps: { paseo: PaseoApi }): { jobId: string; existed: boolean };
  status(query: { jobId?: string; name?: string }): JobStatus | undefined;
}

export interface ProvisionServiceHooks {
  /** Called with the agent id whenever the provisioner creates or recreates an orchestrator. */
  onOwnedAgent?: (agentId: string) => void;
}

export function createProvisionService(
  loadSettings: () => Promise<SettingsValues>,
  hooks: ProvisionServiceHooks = {},
  overrides: ProvisionServiceOverrides = {},
): ProvisionService {
  const registry = new JobRegistry();
  const exec = overrides.exec ?? shellFreeExec;

  return {
    start(input, deps) {
      const sdk = adaptSdk(deps.paseo);
      const displayName = input.name.trim();
      const slug = toProjectSlug(displayName);
      const { job, existed } = registry.start(slug, async (report) => {
        try {
          const settings = await loadResolvedSettings(loadSettings);
          report("mkdir");
          const result = await runProvision({
            name: slug,
            title: displayName !== slug ? displayName : undefined,
            goal: input.goal,
            goalSource: input.goalSource ?? "operator",
            source: input.source,
            requestedByAgentId: input.requestedByAgentId,
            settings,
            exec,
            sdk,
            pathEnv: process.env.PATH ?? "",
            buildPrompt: ({ builderProfile, goal, goalSource, requestedByAgentId, leakguard, remote }) =>
              orchestratorPrompt({
                builderProfile,
                goal,
                goalSource,
                requestedByAgentId,
                leakguard,
                remote,
                template: settings.promptTemplate,
                leakguardTemplate: settings.leakguardPromptTemplate,
              }),
            onStep: report,
            onOwnedAgent: hooks.onOwnedAgent,
          });
          if (result.ok) {
            job.step = result.kind === "existing" ? "orchestrator" : job.step;
            job.report = result.report;
            job.kind = result.kind;
          } else {
            job.step = result.step;
            job.message = result.error;
            throw new Error(result.error);
          }
        } finally {
          // The cap slot must free whether the job completed or failed.
          input.release?.();
        }
      });
      if (existed) {
        // This call started nothing; a reserved slot frees immediately.
        input.release?.();
      }
      return { jobId: job.id, existed };
    },
    status(query) {
      if (query.jobId) return registry.get(query.jobId);
      if (query.name) return registry.latestForName(toProjectSlug(query.name.trim()));
      return undefined;
    },
  };
}

export async function loadResolvedSettings(loadSettings: () => Promise<SettingsValues>): Promise<SettingsValues> {
  const base = await loadSettings();
  const overridden = applyDevOverrides(base, process.env);
  if (overridden.active) {
    console.log(`[paseo-new-project] dev settings override active for keys: ${Object.keys(diff(base, overridden.values)).join(", ")}`);
  }
  return {
    ...overridden.values,
    root: expandHome(overridden.values.root),
    leakguardPath: expandHome(overridden.values.leakguardPath),
  };
}

function diff(base: SettingsValues, overridden: SettingsValues): Partial<SettingsValues> {
  const changed: Record<string, unknown> = {};
  for (const key of Object.keys(overridden) as (keyof SettingsValues)[]) {
    if (base[key] !== overridden[key]) changed[key] = overridden[key];
  }
  return changed as Partial<SettingsValues>;
}
