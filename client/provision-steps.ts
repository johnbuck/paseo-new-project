/**
 * The status screen's step rows, in run order: preflight, then the
 * provisioner's steps as `STEP_ORDER` in `server/resume.ts` names them.
 * `provision-steps.test.ts` holds the two lists together.
 */
export const STEP_LIST = [
  { id: "preflight", label: "Preflight checks" },
  { id: "mkdir", label: "Create directory" },
  { id: "git-init", label: "git init (and leak guard, when on)" },
  { id: "marker", label: "Write resume marker" },
  { id: "remote", label: "Set up remote repository (when a host is set)" },
  { id: "bmad-install", label: "Install BMAD" },
  { id: "workspace", label: "Create Orchestrator workspace" },
  { id: "orchestrator", label: "Start orchestrator agent" },
] as const;

export type StepId = (typeof STEP_LIST)[number]["id"];
