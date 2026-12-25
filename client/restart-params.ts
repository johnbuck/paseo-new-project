/**
 * The restart result as the slash command hands it to the result screen.
 * Screen params travel in the URL as strings, so both directions of that
 * contract live here and nowhere else.
 */

/** What `/restart-orchestrator` sends on, and what the result screen reads back. */
export interface RestartOutcome {
  agentId: string;
  workspaceTitle: string;
  projectName: string;
  notices: string[];
  shared: boolean;
}

export function writeRestartParams(result: RestartOutcome): Record<string, string> {
  return {
    agentId: result.agentId,
    workspaceTitle: result.workspaceTitle,
    projectName: result.projectName,
    notices: JSON.stringify(result.notices),
    shared: String(result.shared),
  };
}

/** Null when no result was handed over, or when its agent id is missing. */
export function readRestartParams(params: Record<string, string>): RestartOutcome | null {
  const agentId = params.agentId;
  const projectName = params.projectName;
  if (!agentId || !projectName) return null;
  let notices: string[] = [];
  try {
    const parsed: unknown = JSON.parse(params.notices ?? "[]");
    if (Array.isArray(parsed)) notices = parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    notices = [];
  }
  return {
    agentId,
    workspaceTitle: params.workspaceTitle || "the project's Orchestrator workspace",
    projectName,
    notices,
    shared: params.shared === "true",
  };
}
