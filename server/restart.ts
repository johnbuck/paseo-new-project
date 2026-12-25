import type { PaseoApi, PaseoWorkspace } from "@getpaseo/client";
import type { SettingsValues } from "../shared/settings.ts";
import { orchestratorPrompt } from "../shared/prompts.ts";
import { shellFreeExec } from "./exec.ts";
import {
  createOrchestrator,
  listAllPages,
  profileName,
  type AgentProfile,
  type ExecFn,
  type PageResult,
  type SdkPage,
  type WorkspaceAgentCreateInput,
} from "./provisioner.ts";
import { loadResolvedSettings } from "./provision-service.ts";
import { readMarker, recordOrchestrator, type Marker } from "./resume.ts";
import { scrubSecrets } from "./scrub.ts";

/**
 * `/restart-orchestrator`: starts a fresh top-level, plugin-labelled
 * orchestrator in the project behind a workspace, from the configured profile,
 * with the provisioner's own prompt rendered for a restart.
 *
 * It provisions nothing and never touches an existing agent: the SDK below
 * has no agent listing, archive or send, so nothing here can inspect, end or
 * reconfigure one. Every run adds one orchestrator.
 */

export type RestartStep = "resolve" | "preflight" | "workspace" | "orchestrator" | "marker";

export class RestartError extends Error {
  readonly step: RestartStep;
  /** The scrubbed detail, without the step prefix. */
  readonly detail: string;
  constructor(step: RestartStep, detail: string) {
    const scrubbed = scrubSecrets(detail);
    super(`Restart failed at ${step}: ${scrubbed}`);
    this.name = "RestartError";
    this.step = step;
    this.detail = scrubbed;
  }
}

/** A workspace as the daemon records it: enough to name its project. */
export interface RestartWorkspaceRecord {
  id: string;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  /** Operator-set title; null when the name is derived from the branch or directory. */
  title: string | null;
  /** Resolved name: the title when one is set, else the branch or directory. */
  name: string;
  archivingAt: string | null;
}

export interface RestartWorkspaceEntry {
  id: string;
  projectId: string;
  projectRootPath: string;
  workspaceDirectory: string;
  title: string | null;
  name: string;
  archivingAt: string | null;
}

export interface RestartSdk {
  config: { get(): Promise<{ agentProfiles?: unknown[] }> };
  workspaces: {
    create(input: { title: string; source: { kind: "directory"; path: string } }): Promise<{ id: string }>;
    ref(id: string): {
      refresh(): Promise<RestartWorkspaceRecord | null>;
      agents: { create(input: WorkspaceAgentCreateInput): Promise<{ id: string }> };
    };
    list(input?: { page?: SdkPage }): Promise<PageResult<RestartWorkspaceEntry>>;
  };
}

function toRecord(workspace: PaseoWorkspace): RestartWorkspaceRecord {
  return {
    id: workspace.id,
    projectId: workspace.projectId,
    projectDisplayName: workspace.projectDisplayName,
    projectRootPath: workspace.projectRootPath,
    title: workspace.title ?? null,
    name: workspace.name,
    archivingAt: workspace.archivingAt ?? null,
  };
}

export function adaptRestartSdk(paseo: PaseoApi): RestartSdk {
  return {
    config: {
      get: async () => {
        const result = await paseo.config.get();
        return { agentProfiles: result.config.agentProfiles };
      },
    },
    workspaces: {
      create: async (input) => ({ id: (await paseo.workspaces.create(input)).id }),
      ref: (id) => {
        const handle = paseo.workspaces.ref(id);
        return {
          refresh: async () => {
            const workspace = await handle.refresh();
            return workspace ? toRecord(workspace) : null;
          },
          agents: { create: (input) => handle.agents.create(input) },
        };
      },
      list: async (input) => {
        const result = await paseo.workspaces.list(input);
        return {
          entries: result.entries.map((workspace) => ({
            ...toRecord(workspace),
            workspaceDirectory: workspace.workspaceDirectory,
          })),
          pageInfo: result.pageInfo,
        };
      },
    },
  };
}

/** What the daemon knows about the project behind the command's workspace. */
export interface ResolvedProject {
  projectId: string;
  projectRootPath: string;
  projectDisplayName: string;
}

/** Step `resolve`: the project is whatever the daemon's own record says it is. */
export async function resolveProject(sdk: RestartSdk, workspaceId: string): Promise<ResolvedProject> {
  let record: RestartWorkspaceRecord | null;
  try {
    record = await sdk.workspaces.ref(workspaceId).refresh();
  } catch (error) {
    throw new RestartError(
      "resolve",
      `workspace ${workspaceId} could not be read on this daemon: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!record) {
    throw new RestartError("resolve", `workspace not found on this daemon: ${workspaceId}`);
  }
  if (!record.projectId || !record.projectRootPath || !record.projectDisplayName) {
    throw new RestartError("resolve", `workspace ${workspaceId} has no project recorded on this daemon`);
  }
  return {
    projectId: record.projectId,
    projectRootPath: record.projectRootPath,
    projectDisplayName: record.projectDisplayName,
  };
}

function displayTitle(entry: Pick<RestartWorkspaceEntry, "title" | "name">): string {
  return entry.title ?? entry.name;
}

/** A path without its trailing separators, so "/p/demo" and "/p/demo/" compare equal. */
function directory(path: string): string {
  return path.replace(/[/\\]+$/, "");
}

/**
 * Where the replacement orchestrator goes: the marker's workspace while it is
 * live in the project; else the live workspace of the project titled
 * `* Orchestrator` that sits on the project root, the lowest id winning when
 * several qualify, so a worktree is never chosen; else null, meaning create one.
 */
export function chooseOrchestratorWorkspace(input: {
  project: ResolvedProject;
  marker: Marker | null;
  workspaces: RestartWorkspaceEntry[];
}): { workspaceId: string; workspaceTitle: string; source: "marker" | "title" } | null {
  const live = input.workspaces.filter(
    (entry) => entry.projectId === input.project.projectId && entry.archivingAt === null,
  );
  const markerWorkspaceId = input.marker?.workspaceId;
  if (markerWorkspaceId) {
    const own = live.find((entry) => entry.id === markerWorkspaceId);
    if (own) return { workspaceId: own.id, workspaceTitle: displayTitle(own), source: "marker" };
  }
  const root = directory(input.project.projectRootPath);
  const pick = live
    .filter((entry) => displayTitle(entry).endsWith(" Orchestrator") && directory(entry.workspaceDirectory) === root)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return pick ? { workspaceId: pick.id, workspaceTitle: displayTitle(pick), source: "title" } : null;
}

/**
 * Whether the repository itself has leak guard hooks configured, asked of git
 * in the project root. Only non-empty stdout counts as armed: an empty answer,
 * a non-zero exit (git's "no match") or any other failure means not armed.
 */
export async function isLeakguardArmed(projectRoot: string, exec: ExecFn): Promise<boolean> {
  try {
    const { stdout } = await exec("git", ["config", "--name-only", "--get-regexp", "^hook\\.leakguard-"], {
      cwd: projectRoot,
    });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export interface RestartInput {
  project: ResolvedProject;
  goal?: string;
  settings: SettingsValues;
  exec: ExecFn;
  sdk: RestartSdk;
  /** Reports the id of the orchestrator this run creates. */
  onOwnedAgent?: (agentId: string) => void;
}

export interface RestartOutcome {
  agentId: string;
  workspaceId: string;
  workspaceTitle: string;
  projectName: string;
  notices: string[];
}

export type RestartResult = RestartOutcome & { shared: boolean };

/**
 * Steps `preflight`, `workspace`, `orchestrator`, `marker`, in that order,
 * after the project is resolved. The marker is read before any side effect,
 * so a corrupt one fails the restart and creates nothing.
 */
export async function runRestart(input: RestartInput): Promise<RestartOutcome> {
  const { project, settings, exec, sdk } = input;
  const notices: string[] = [];
  let step: RestartStep = "preflight";
  let createdWorkspaceTitle: string | null = null;
  try {
    let marker: Marker | null = null;
    try {
      marker = await readMarker(project.projectRootPath);
    } catch (error) {
      throw new RestartError("preflight", error instanceof Error ? error.message : String(error));
    }

    const config = await sdk.config.get();
    const profiles = (config.agentProfiles ?? []).map((entry) =>
      typeof entry === "string" ? ({ name: entry } as AgentProfile) : (entry as AgentProfile),
    );
    const orchestratorProfile = profiles.find((profile) => profileName(profile) === settings.orchestratorProfile);
    if (!orchestratorProfile) {
      throw new RestartError("preflight", `orchestrator profile not found on this daemon: ${settings.orchestratorProfile}`);
    }
    if (!profiles.some((profile) => profileName(profile) === settings.builderProfile)) {
      throw new RestartError("preflight", `builder profile not found on this daemon: ${settings.builderProfile}`);
    }
    if (!orchestratorProfile.provider) {
      throw new RestartError("preflight", `orchestrator profile has no provider: ${orchestratorProfile.name ?? "unnamed"}`);
    }

    const armed = await isLeakguardArmed(project.projectRootPath, exec);
    if (settings.leakguardEnabled && !armed) {
      notices.push(
        "The leak guard setting is on, but this repository has no leak guard hooks configured, so the prompt carries no leak guard section.",
      );
    }

    step = "workspace";
    const listed = await listAllPages((page) => sdk.workspaces.list({ page }));
    const existing = chooseOrchestratorWorkspace({ project, marker, workspaces: listed });
    let workspaceId: string;
    let workspaceTitle: string;
    if (existing) {
      workspaceId = existing.workspaceId;
      workspaceTitle = existing.workspaceTitle;
    } else {
      // A workspace created here is kept whatever happens next, so it is
      // named like the provisioner names it and found again by title.
      const newWorkspaceTitle = `${project.projectDisplayName} Orchestrator`;
      const created = await sdk.workspaces.create({
        title: newWorkspaceTitle,
        source: { kind: "directory", path: project.projectRootPath },
      });
      // The workspace exists from here on and is kept whatever happens next,
      // so every failure after this point names it.
      createdWorkspaceTitle = newWorkspaceTitle;
      const record = await sdk.workspaces.ref(created.id).refresh();
      if (!record || record.projectId !== project.projectId) {
        throw new RestartError(
          "workspace",
          `the new workspace ${created.id} belongs to project ${record?.projectId ?? "(unknown)"}, not ${project.projectId}`,
        );
      }
      workspaceId = created.id;
      workspaceTitle = record.title ?? record.name;
    }

    step = "orchestrator";
    const prompt = orchestratorPrompt({
      builderProfile: settings.builderProfile,
      goal: input.goal,
      leakguard: armed,
      template: settings.promptTemplate,
      leakguardTemplate: settings.leakguardPromptTemplate,
      occasion: "restart",
    });
    const agent = await createOrchestrator({ sdk, workspaceId, orchestratorProfile, prompt });
    input.onOwnedAgent?.(agent.id);

    step = "marker";
    if (marker) {
      try {
        await recordOrchestrator(project.projectRootPath, { workspaceId, orchestratorAgentId: agent.id });
      } catch (error) {
        notices.push(
          `The orchestrator started, but the resume marker could not be updated to point at it: ${scrubSecrets(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      }
    }

    return {
      agentId: agent.id,
      workspaceId,
      workspaceTitle,
      projectName: project.projectDisplayName,
      notices,
    };
  } catch (error) {
    const failure = error instanceof RestartError ? error : new RestartError(step, error instanceof Error ? error.message : String(error));
    // A workspace created in this run is kept whatever happens next, so every
    // failure after its creation names it: nothing here archives, and the
    // operator should know it exists.
    if (createdWorkspaceTitle !== null) {
      throw new RestartError(failure.step, `${failure.detail}; the workspace "${createdWorkspaceTitle}" created for it was kept`);
    }
    throw failure;
  }
}

export interface RestartServiceHooks {
  /** Called with the id of every orchestrator agent a restart creates. */
  onOwnedAgent?: (agentId: string) => void;
}

export interface RestartServiceOverrides {
  /** Test seam: replaces the real execFile-backed exec. */
  exec?: ExecFn;
}

export interface RestartService {
  restart(input: { workspaceId: string; goal?: string }, deps: { paseo: PaseoApi }): Promise<RestartResult>;
}

/**
 * One restart per project at a time: a start already in flight is joined, not
 * duplicated. The joiner receives the same result with `shared: true`, and its
 * own goal is never used. A run may only be joined while it is in flight, so a
 * request after an earlier start finished starts a further orchestrator.
 */
export function createRestartService(
  loadSettings: () => Promise<SettingsValues>,
  hooks: RestartServiceHooks = {},
  overrides: RestartServiceOverrides = {},
): RestartService {
  const exec = overrides.exec ?? shellFreeExec;
  const inFlight = new Map<string, Promise<RestartOutcome>>();

  return {
    async restart(input, deps) {
      const sdk = adaptRestartSdk(deps.paseo);
      const project = await resolveProject(sdk, input.workspaceId);
      const running = inFlight.get(project.projectId);
      if (running) return { ...(await running), shared: true };

      const goal = input.goal !== undefined && input.goal.trim().length > 0 ? input.goal : undefined;
      const run = (async () => {
        let settings: SettingsValues;
        try {
          settings = await loadResolvedSettings(loadSettings);
        } catch (error) {
          throw new RestartError("preflight", error instanceof Error ? error.message : String(error));
        }
        return runRestart({ project, goal, settings, exec, sdk, onOwnedAgent: hooks.onOwnedAgent });
      })();
      inFlight.set(project.projectId, run);
      try {
        return { ...(await run), shared: false };
      } finally {
        inFlight.delete(project.projectId);
      }
    },
  };
}
