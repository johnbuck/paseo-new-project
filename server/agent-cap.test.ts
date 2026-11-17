import assert from "assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  capRefusalMessage,
  countAgentProjectsToday,
  createCapGuard,
  decideAgentCap,
} from "./agent-cap.ts";
import { MARKER_PATH } from "./validate.ts";

interface MarkerFixture {
  source?: "operator" | "agent";
  createdAt?: string;
  requestedByAgentId?: string;
  steps?: Record<string, true>;
}

async function seedProject(root: string, name: string, marker: MarkerFixture | null): Promise<void> {
  const target = join(root, name);
  await mkdir(join(target, ".git"), { recursive: true });
  if (marker === null) return;
  await writeFile(join(target, MARKER_PATH), `${JSON.stringify({ version: 1, steps: marker.steps ?? {}, ...marker }, null, 2)}\n`, "utf8");
}

// Constructed from local Date components so the fixtures stay on the same
// local calendar day in every timezone the suite may run under.
const NOW = new Date(2026, 10, 16, 15, 0, 0);
const TODAY_AM = new Date(2026, 10, 16, 9, 0, 0).toISOString();
const YESTERDAY = new Date(2026, 10, 15, 9, 0, 0).toISOString();

test("countAgentProjectsToday counts agent-source markers created today under the root", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    await seedProject(root, "a", { source: "agent", createdAt: TODAY_AM, requestedByAgentId: "agent-1" });
    await seedProject(root, "b", { source: "agent", createdAt: TODAY_AM, requestedByAgentId: "agent-2" });
    await seedProject(root, "c", { source: "operator", createdAt: TODAY_AM });
    await seedProject(root, "d", { source: "agent", createdAt: YESTERDAY });
    await seedProject(root, "e", { source: "agent" });
    await seedProject(root, "f", null);
    assert.equal(await countAgentProjectsToday(root, NOW), 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the count is derived from disk alone, so a restart or reload resets nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    assert.equal(await countAgentProjectsToday(root, NOW), 0);
    await seedProject(root, "a", { source: "agent", createdAt: TODAY_AM });
    // Each call re-reads the markers: no in-memory state survives a restart.
    assert.equal(await countAgentProjectsToday(root, NOW), 1);
    assert.equal(await countAgentProjectsToday(root, NOW), 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing or corrupt marker never breaks the count", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    await seedProject(root, "good", { source: "agent", createdAt: TODAY_AM });
    const bad = join(root, "bad", ".git");
    await mkdir(bad, { recursive: true });
    await writeFile(join(bad, "paseo-new-project.json"), "not json", "utf8");
    await mkdir(join(root, "empty", ".git"), { recursive: true });
    assert.equal(await countAgentProjectsToday(root, NOW), 1);
    assert.equal(await countAgentProjectsToday(join(root, "no-such-root"), NOW), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("decideAgentCap allows below the cap and refuses at or above it", () => {
  assert.deepEqual(decideAgentCap(3, 0), { allowed: true, count: 0, cap: 3 });
  assert.deepEqual(decideAgentCap(3, 2), { allowed: true, count: 2, cap: 3 });
  const at = decideAgentCap(3, 3);
  assert.equal(at.allowed, false);
  assert.match(at.message ?? "", /cap/i);
  assert.match(at.message ?? "", /operator can create the project directly/);
  assert.equal(decideAgentCap(3, 4).allowed, false);
});

test("a cap of 0 disables agent-created projects entirely", () => {
  const zero = decideAgentCap(0, 0);
  assert.equal(zero.allowed, false);
  assert.match(zero.message ?? "", /disabled/i);
  assert.match(zero.message ?? "", /operator can create the project directly/);
});

test("capRefusalMessage names the count, the cap, and the operator path", () => {
  const message = capRefusalMessage(3, 3);
  assert.match(message, /3/);
  assert.match(message, /today/);
  assert.match(message, /operator can create the project directly/);
  assert.match(message, /\/new-project/);
});

function guardFor(root: string, cap: number) {
  return createCapGuard(async () => ({ root, cap }), () => NOW);
}

test("a name that already has a marker is a resume, never capped", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    const guard = guardFor(root, 3);
    await seedProject(root, "a", { source: "agent", createdAt: TODAY_AM });
    await seedProject(root, "b", { source: "agent", createdAt: TODAY_AM });
    await seedProject(root, "c", { source: "agent", createdAt: TODAY_AM });

    // The cap is reached for new creations...
    const fresh = await guard.check("fresh");
    assert.equal(fresh.allowed, false);
    assert.equal(fresh.reserved, false);
    // ...but re-running an existing project (resume or follow-up goal) creates
    // nothing, reserves nothing, and passes regardless.
    const resume = await guard.check("a");
    assert.equal(resume.allowed, true);
    assert.equal(resume.reserved, false);
    const resumeAtZero = await guardFor(root, 0).check("a");
    assert.equal(resumeAtZero.allowed, true);
    assert.equal(resumeAtZero.reserved, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an invalid name never probes the filesystem and falls through to the count", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    await seedProject(root, "a", { source: "agent", createdAt: TODAY_AM });
    const refused = await guardFor(root, 1).check("../../etc");
    assert.equal(refused.allowed, false);
    assert.equal(refused.count, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("two concurrent checks with one slot left allow exactly one and reserve it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    await seedProject(root, "a", { source: "agent", createdAt: TODAY_AM });
    await seedProject(root, "b", { source: "agent", createdAt: TODAY_AM });
    const guard = guardFor(root, 3);

    const [first, second] = await Promise.all([guard.check("alpha"), guard.check("beta")]);
    const decisions = [first, second];
    assert.equal(decisions.filter((d) => d.allowed).length, 1);
    assert.equal(decisions.filter((d) => !d.allowed).length, 1);
    assert.equal(decisions.find((d) => d.allowed)?.reserved, true);
    assert.match(decisions.find((d) => !d.allowed)?.message ?? "", /cap/i);

    // The reserved slot still blocks a later sequential call...
    const third = await guard.check("gamma");
    assert.equal(third.allowed, false);
    // ...and is freed only by release, after the job settles.
    decisions.find((d) => d.allowed)?.releaseSlot();
    const fourth = await guard.check("gamma");
    assert.equal(fourth.allowed, true);
    fourth.releaseSlot();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("releasing beyond zero reservations is a harmless no-op", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-cap-"));
  try {
    const guard = guardFor(root, 3);
    const first = await guard.check("alpha");
    assert.equal(first.allowed, true);
    first.releaseSlot();
    first.releaseSlot();
    const second = await guard.check("beta");
    assert.equal(second.allowed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
