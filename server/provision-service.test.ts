import assert from "assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { homedir } from "node:os";
import { createProvisionService, loadResolvedSettings } from "./provision-service.ts";
import { RecordingExec } from "./test-helpers.ts";
import type { SettingsValues } from "../shared/settings.ts";
import type { PaseoApi } from "@getpaseo/client";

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
};

/** Minimal PaseoApi fake: enough of config/workspaces/agents for one provision. */
function fakePaseo(): PaseoApi {
  return {
    config: {
      get: async () => ({
        requestId: "r",
        config: {
          agentProfiles: [
            { name: "BMAD Orchestrator", provider: "claude", model: "opus" },
            { name: "BMAD Build", provider: "opencode", model: "glm" },
          ],
        },
      }),
    },
    workspaces: {
      create: async () => ({
        id: "ws-1",
        agents: { create: async () => ({ id: "agent-1" }) },
      }),
      ref: (id: string) => ({ agents: { create: async () => ({ id: `agent-${id}` }) } }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", archivedAt: null, labels: {} } }),
        send: async () => {},
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  } as never;
}

async function settle(provision: ReturnType<typeof createProvisionService>, name: string) {
  for (let i = 0; i < 100; i++) {
    const status = provision.status({ name });
    if (status && status.state !== "running") return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job never settled");
}

test("a release slot is called exactly once when the provision job settles", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-svc-"));
  try {
    let released = 0;
    const exec = new RecordingExec();
    const provision = createProvisionService(async () => ({ ...SETTINGS, root }), {}, { exec: exec.exec });
    const deps = { paseo: fakePaseo() };

    const first = provision.start({ name: "demo", release: () => { released += 1; } }, deps);
    assert.equal(first.existed, false);
    assert.equal(released, 0, "release must wait for the job to settle");
    const status = await settle(provision, "demo");
    assert.equal(status.state, "complete", status.message ?? "");
    assert.equal(released, 1, "release fires exactly once on settle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a release slot is called immediately when a job is already running for the name", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-svc-"));
  try {
    let released = 0;
    // The exec blocks until released, keeping the first job running.
    let unblock: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const exec = new RecordingExec();
    const slowExec = exec.exec.bind(exec);
    exec.exec = async (file, args, options) => {
      if (file === "npx") await gate;
      return slowExec(file, args, options);
    };
    const provision = createProvisionService(async () => ({ ...SETTINGS, root }), {}, { exec: exec.exec });
    const deps = { paseo: fakePaseo() };

    const first = provision.start({ name: "demo", release: () => { released += 1; } }, deps);
    assert.equal(first.existed, false);
    const second = provision.start({ name: "demo", release: () => { released += 1; } }, deps);
    assert.equal(second.existed, true);
    assert.equal(released, 1, "the duplicate call releases immediately: it started nothing");

    unblock();
    await settle(provision, "demo");
    assert.equal(released, 2, "the real job released once on settle");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolved settings expand a tilde in the leak guard path like the root", async () => {
  const resolved = await loadResolvedSettings(async () => ({
    ...SETTINGS,
    root: "~/Projects",
    leakguardPath: "~/.local/share/leakguard/current/bin/leakguard",
  }));
  assert.equal(resolved.root, join(homedir(), "Projects"));
  assert.equal(resolved.leakguardPath, join(homedir(), ".local/share/leakguard/current/bin/leakguard"));
});
