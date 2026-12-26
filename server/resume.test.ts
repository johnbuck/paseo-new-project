import assert from "assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  STEP_ORDER,
  canAdoptCrashGap,
  decideOrchestratorInteraction,
  firstIncompleteStep,
  markStep,
  planRemote,
  planResume,
  readMarker,
  recordOrchestrator,
  writeInitialMarker,
  type Marker,
  type MarkerRemote,
  type StepName,
} from "./resume.ts";
import type { ExecFn } from "./provisioner.ts";
import { MARKER_PATH } from "./validate.ts";

const LOCAL: MarkerRemote = { host: "none" };

function markerOf(steps: Partial<Record<StepName, true>>, remote?: MarkerRemote): Marker {
  return { version: 1, steps, ...(remote ? { remote } : {}) };
}

async function tempTarget(): Promise<{ root: string; target: string }> {
  const root = await mkdtemp(join(tmpdir(), "pnp-resume-"));
  const target = join(root, "demo");
  await mkdir(target);
  return { root, target };
}

/** Fake git: fresh by default; tests flip stdout per argv. */
function fakeGit(answers: { match: string[]; stdout: string }[] = []): ExecFn {
  return async (file, args) => {
    assert.equal(file, "git");
    for (const answer of answers) {
      if (answer.match.every((part) => args.includes(part))) return { stdout: answer.stdout, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
}

async function gitInitLike(target: string) {
  await mkdir(join(target, ".git"));
}

test("marker round-trips through .git", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    const marker = await writeInitialMarker(target, { mkdir: true }, undefined, LOCAL);
    assert.equal(marker.steps.mkdir, true);
    const read = await readMarker(target);
    assert.ok(read);
    assert.equal(read.version, 1);
    assert.equal(read.steps.mkdir, true);
    assert.deepEqual(STEP_ORDER, ["mkdir", "git-init", "marker", "remote", "bmad-install", "workspace", "orchestrator"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("initial marker provenance round-trips and survives later step writes", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(
      target,
      { mkdir: true },
      { source: "agent", createdAt: "2026-11-16T10:00:00.000Z", requestedByAgentId: "agent-9" },
      LOCAL,
    );
    await markStep(target, "git-init");
    await markStep(target, "workspace", { workspaceId: "ws-4" });
    const read = await readMarker(target);
    assert.ok(read);
    assert.equal(read.source, "agent");
    assert.equal(read.createdAt, "2026-11-16T10:00:00.000Z");
    assert.equal(read.requestedByAgentId, "agent-9");
    assert.equal(read.workspaceId, "ws-4");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writeInitialMarker without provenance stores no provenance fields", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(target, { mkdir: true }, undefined, LOCAL);
    const read = await readMarker(target);
    assert.ok(read);
    assert.equal(read.source, undefined);
    assert.equal(read.createdAt, undefined);
    assert.equal(read.requestedByAgentId, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readMarker returns null only when the marker is absent", async () => {
  const { root, target } = await tempTarget();
  try {
    assert.equal(await readMarker(target), null);
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(join(target, MARKER_PATH), "not json");
    await assert.rejects(() => readMarker(target));
    // a marker that exists but cannot be read (here: a directory) rejects too
    await rm(join(target, MARKER_PATH));
    await mkdir(join(target, MARKER_PATH));
    await assert.rejects(() => readMarker(target), /cannot be read/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("markStep preserves earlier steps and persists atomically", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(target, { mkdir: true }, undefined, LOCAL);
    const marker = await markStep(target, "git-init");
    assert.equal(marker.steps.mkdir, true);
    assert.equal(marker.steps["git-init"], true);
    const read = await readMarker(target);
    assert.ok(read);
    assert.equal(read.steps["git-init"], true);
    assert.equal(read.steps.mkdir, true);
    const raw = JSON.parse(await readFile(join(target, MARKER_PATH), "utf8"));
    assert.equal(raw.steps["git-init"], true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("firstIncompleteStep walks the ordered list", () => {
  assert.equal(firstIncompleteStep(null), "mkdir");
  assert.equal(firstIncompleteStep(markerOf({})), "mkdir");
  assert.equal(firstIncompleteStep(markerOf({ mkdir: true, "git-init": true })), "marker");
  assert.equal(firstIncompleteStep(markerOf({ mkdir: true })), "git-init");
  assert.equal(firstIncompleteStep(markerOf({}, { host: "none" })), "mkdir");
  assert.equal(firstIncompleteStep(markerOf({ mkdir: true, "git-init": true, marker: true }, { host: "gitea" })), "remote");
  assert.equal(
    firstIncompleteStep(markerOf({ mkdir: true, "git-init": true, marker: true, remote: true }, { host: "gitea" })),
    "bmad-install",
  );
  const complete = Object.fromEntries(STEP_ORDER.map((step) => [step, true]));
  assert.equal(firstIncompleteStep(markerOf(complete)), null);
  assert.equal(firstIncompleteStep(markerOf(complete, { host: "none" })), null);
});

test("firstIncompleteStep treats the remote step as complete for a marker written before it existed", () => {
  const before = { mkdir: true, "git-init": true, marker: true } as const;
  assert.equal(firstIncompleteStep(markerOf(before)), "bmad-install");
  assert.equal(firstIncompleteStep(markerOf({ ...before, "bmad-install": true })), "workspace");
  assert.equal(
    firstIncompleteStep(markerOf({ ...before, "bmad-install": true, workspace: true, orchestrator: true })),
    null,
  );
  assert.equal(firstIncompleteStep({ version: 1, steps: {}, install: { pid: 4242, startedAt: "x" } }), "mkdir");
});

test("writeInitialMarker carries the remote stamp from the marker's first write", async () => {
  for (const provenance of [undefined, { source: "operator" as const, createdAt: "2026-12-25T09:00:00.000Z" }]) {
    const { root, target } = await tempTarget();
    try {
      const written = await writeInitialMarker(target, { mkdir: true }, provenance, { host: "gitea" });
      assert.deepEqual(written.remote, { host: "gitea" });
      const read = await readMarker(target);
      assert.deepEqual(read?.remote, { host: "gitea" });
      assert.deepEqual(Object.keys(read ?? {}).sort(), ["remote", "steps", "version", ...(provenance ? ["createdAt", "source"] : [])].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("planRemote records a planned GitHub creation without touching steps or provenance", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(
      target,
      { mkdir: true, "git-init": true, marker: true },
      { source: "agent", createdAt: "2026-12-25T09:00:00.000Z", requestedByAgentId: "agent-9" },
      { host: "github" },
    );
    const planned = await planRemote(target, "github");
    assert.deepEqual(planned.remote, { host: "github", created: false });
    const read = await readMarker(target);
    assert.deepEqual(read?.remote, { host: "github", created: false });
    assert.deepEqual(read?.steps, { mkdir: true, "git-init": true, marker: true });
    assert.equal(read?.source, "agent");
    assert.equal(read?.requestedByAgentId, "agent-9");
    assert.equal(read?.createdAt, "2026-12-25T09:00:00.000Z");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("planRemote creates a marker holding only the plan when none exists", async () => {
  const { root, target } = await tempTarget();
  try {
    assert.equal(await readMarker(target), null);
    const planned = await planRemote(target, "github");
    assert.deepEqual(planned, { version: 1, steps: {}, remote: { host: "github", created: false } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("markStep records the remote with its step and every later write keeps it", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(target, { mkdir: true, "git-init": true, marker: true }, undefined, { host: "github" });
    const record: MarkerRemote = { host: "github", url: "https://github.com/stub-owner/demo.git", created: true };
    const marked = await markStep(target, "remote", { remote: record });
    assert.deepEqual(marked.remote, record);
    assert.equal(marked.steps.remote, true);
    await markStep(target, "bmad-install");
    await markStep(target, "workspace", { workspaceId: "ws-4" });
    await markStep(target, "orchestrator", { orchestratorAgentId: "agent-1" });
    const restarted = await recordOrchestrator(target, { workspaceId: "ws-5", orchestratorAgentId: "agent-2" });
    assert.deepEqual(restarted?.remote, record);
    assert.equal(restarted?.workspaceId, "ws-5");
    assert.deepEqual((await readMarker(target))?.remote, record);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("planResume stops a new project at the remote step and resumes an older one past it", () => {
  const before: Partial<Record<StepName, true>> = { mkdir: true, "git-init": true, marker: true };
  assert.deepEqual(planResume("marker", markerOf(before, { host: "github" })), { startAt: "remote", backfill: [] });
  assert.deepEqual(planResume("marker", markerOf(before)), { startAt: "bmad-install", backfill: [] });
});

test("recordOrchestrator rewrites only the two ids in an existing marker", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(
      target,
      { mkdir: true, "git-init": true, marker: true, workspace: true },
      { source: "agent", createdAt: "2026-11-16T10:00:00.000Z", requestedByAgentId: "agent-9" },
      LOCAL,
    );
    await markStep(target, "workspace", { workspaceId: "ws-old", orchestratorAgentId: "agent-old" });
    const marker = await recordOrchestrator(target, { workspaceId: "ws-4", orchestratorAgentId: "agent-77" });
    assert.ok(marker);
    assert.equal(marker.workspaceId, "ws-4");
    assert.equal(marker.orchestratorAgentId, "agent-77");
    const read = await readMarker(target);
    assert.ok(read);
    assert.equal(read.workspaceId, "ws-4");
    assert.equal(read.orchestratorAgentId, "agent-77");
    // Everything else is exactly as it was: no step marked, no provenance touched.
    assert.deepEqual(read.steps, { mkdir: true, "git-init": true, marker: true, workspace: true });
    assert.equal(read.steps.orchestrator, undefined);
    assert.equal(read.source, "agent");
    assert.equal(read.createdAt, "2026-11-16T10:00:00.000Z");
    assert.equal(read.requestedByAgentId, "agent-9");
    assert.equal(read.version, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recordOrchestrator keeps an in-flight install record and operator provenance intact", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeInitialMarker(target, { mkdir: true }, { source: "operator", createdAt: "2026-12-25T09:00:00.000Z" }, LOCAL);
    const before = await readMarker(target);
    await writeFile(join(target, MARKER_PATH), `${JSON.stringify({ ...before, install: { pid: 4242, startedAt: "x" } }, null, 2)}\n`);
    await recordOrchestrator(target, { workspaceId: "ws-1", orchestratorAgentId: "agent-1" });
    const read = await readMarker(target);
    assert.deepEqual(read?.install, { pid: 4242, startedAt: "x" });
    assert.equal(read?.source, "operator");
    assert.deepEqual(read?.steps, { mkdir: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recordOrchestrator creates nothing when no marker exists", async () => {
  const { root, target } = await tempTarget();
  try {
    assert.equal(await recordOrchestrator(target, { workspaceId: "ws-1", orchestratorAgentId: "agent-1" }), null);
    await mkdir(join(target, ".git"), { recursive: true });
    assert.equal(await recordOrchestrator(target, { workspaceId: "ws-1", orchestratorAgentId: "agent-1" }), null);
    assert.equal(await readMarker(target), null);
    await assert.rejects(() => readFile(join(target, MARKER_PATH)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recordOrchestrator refuses a corrupt marker and leaves it untouched", async () => {
  const { root, target } = await tempTarget();
  try {
    await mkdir(join(target, ".git"), { recursive: true });
    await writeFile(join(target, MARKER_PATH), "not json");
    await assert.rejects(
      () => recordOrchestrator(target, { workspaceId: "ws-1", orchestratorAgentId: "agent-1" }),
      /not valid JSON/,
    );
    assert.equal(await readFile(join(target, MARKER_PATH), "utf8"), "not json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canAdoptCrashGap adopts a bare git init directory", async () => {
  const { root, target } = await tempTarget();
  try {
    await gitInitLike(target);
    assert.equal(await canAdoptCrashGap(target, fakeGit()), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canAdoptCrashGap refuses once a commit exists", async () => {
  const { root, target } = await tempTarget();
  try {
    await gitInitLike(target);
    const git = fakeGit([{ match: ["rev-list"], stdout: "0123456789abcdef\n" }]);
    assert.equal(await canAdoptCrashGap(target, git), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canAdoptCrashGap refuses a configured remote", async () => {
  const { root, target } = await tempTarget();
  try {
    await gitInitLike(target);
    const git = fakeGit([{ match: ["remote"], stdout: "origin\n" }]);
    assert.equal(await canAdoptCrashGap(target, git), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canAdoptCrashGap refuses when git itself fails", async () => {
  const { root, target } = await tempTarget();
  try {
    await gitInitLike(target);
    const failing: ExecFn = async () => {
      throw new Error("not a git repository");
    };
    assert.equal(await canAdoptCrashGap(target, failing), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canAdoptCrashGap refuses extra content beside .git", async () => {
  const { root, target } = await tempTarget();
  try {
    await gitInitLike(target);
    await writeFile(join(target, "readme.txt"), "x");
    assert.equal(await canAdoptCrashGap(target, fakeGit()), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canAdoptCrashGap refuses missing, non-directory, or symlinked .git", async () => {
  const emptyRoot = await mkdtemp(join(tmpdir(), "pnp-resume-"));
  try {
    const emptyTarget = join(emptyRoot, "empty");
    await mkdir(emptyTarget);
    assert.equal(await canAdoptCrashGap(emptyTarget, fakeGit()), false);

    const fileTarget = join(emptyRoot, "gitfile");
    await mkdir(fileTarget);
    await writeFile(join(fileTarget, ".git"), "gitdir: elsewhere\n");
    assert.equal(await canAdoptCrashGap(fileTarget, fakeGit()), false);

    const realGit = join(emptyRoot, "real-git");
    const linkTarget = join(emptyRoot, "linked");
    await mkdir(realGit);
    await mkdir(linkTarget);
    await symlink(realGit, join(linkTarget, ".git"));
    assert.equal(await canAdoptCrashGap(linkTarget, fakeGit()), false);
  } finally {
    await rm(emptyRoot, { recursive: true, force: true });
  }
});

test("planResume starts fresh for absent or empty targets", () => {
  assert.deepEqual(planResume("none", null), { startAt: "mkdir", backfill: [] });
  assert.deepEqual(planResume("empty", null), { startAt: "mkdir", backfill: [] });
});

test("planResume backfills the crash gap and re-runs git init", () => {
  assert.deepEqual(planResume("adoptable", null), {
    startAt: "git-init",
    backfill: ["mkdir"],
  });
});

test("planResume resumes from the first incomplete step", () => {
  const plan = planResume("marker", { version: 1, steps: { mkdir: true, "git-init": true, marker: true } });
  assert.deepEqual(plan, { startAt: "bmad-install", backfill: [] });
});

test("planResume reports completion when every step is done", () => {
  const complete = Object.fromEntries(STEP_ORDER.map((step) => [step, true]));
  const plan = planResume("marker", { version: 1, steps: complete });
  assert.deepEqual(plan, { startAt: null, backfill: [] });
});

test("decideOrchestratorInteraction never re-prompts a running orchestrator", () => {
  const running = decideOrchestratorInteraction({
    hasGoal: true,
    orchestrator: { status: "running", archivedAt: null },
  });
  assert.equal(running.action, "report");
  assert.match(running.reason, /running/);
});

test("decideOrchestratorInteraction sends the goal to an idle orchestrator once", () => {
  const idle = decideOrchestratorInteraction({
    hasGoal: true,
    orchestrator: { status: "idle", archivedAt: null },
  });
  assert.deepEqual(idle, { action: "send-goal" });
});

test("decideOrchestratorInteraction only reports when no goal was supplied", () => {
  const idleNoGoal = decideOrchestratorInteraction({
    hasGoal: false,
    orchestrator: { status: "idle", archivedAt: null },
  });
  assert.equal(idleNoGoal.action, "report");
  assert.match(idleNoGoal.reason, /no goal/);
});

test("decideOrchestratorInteraction recreates a vanished orchestrator", () => {
  const decision = decideOrchestratorInteraction({ hasGoal: false, orchestrator: undefined });
  assert.deepEqual(decision, { action: "recreate" });
});

test("decideOrchestratorInteraction recreates only an archived orchestrator, by archivedAt", () => {
  const decision = decideOrchestratorInteraction({
    hasGoal: true,
    orchestrator: { status: "closed", archivedAt: "2026-01-01T00:00:00Z" },
  });
  assert.deepEqual(decision, { action: "recreate" });
});

test("decideOrchestratorInteraction reports non-idle live states clearly and never recreates them", () => {
  for (const status of ["initializing", "error", "closed"] as const) {
    const decision = decideOrchestratorInteraction({
      hasGoal: true,
      orchestrator: { status, archivedAt: null },
    });
    assert.equal(decision.action, "report", `status ${status} must report, not recreate`);
    assert.ok(decision.action === "report" && decision.reason.includes(status));
  }
});
