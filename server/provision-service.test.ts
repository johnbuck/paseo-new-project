import assert from "assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { homedir } from "node:os";
import { createProvisionService, loadResolvedSettings } from "./provision-service.ts";
import { RecordingExec, argMatch } from "./test-helpers.ts";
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
  promptTemplate: "",
  leakguardPromptTemplate: "",
  gitHost: "none",
  giteaBase: "",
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

test("a provision run sends the operator's saved prompt templates, not the defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-svc-"));
  try {
    const prompts: string[] = [];
    const paseo = fakePaseo() as unknown as {
      workspaces: { ref: (id: string) => { agents: { create: (input: { prompt?: string }) => Promise<{ id: string }> } } };
    };
    paseo.workspaces.ref = () => ({
      agents: {
        create: async (input) => {
          prompts.push(input.prompt ?? "");
          return { id: "agent-1" };
        },
      },
    });
    const provision = createProvisionService(
      async () => ({
        ...SETTINGS,
        root,
        promptTemplate: "Custom orchestrator. Builders come from {{builderProfile}}.\n\n{{goal}}",
      }),
      {},
      { exec: new RecordingExec().exec },
    );
    provision.start({ name: "demo", goal: "ship it" }, { paseo: paseo as never });
    const status = await settle(provision, "demo");
    assert.equal(status.state, "complete", status.message ?? "");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /^Custom orchestrator\. Builders come from BMAD Build\./);
    assert.match(prompts[0]!, /ship it/);
    assert.doesNotMatch(prompts[0]!, /Sub-agents and permissions/);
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

test("a configured host reaches the orchestrator prompt and the report through the service, under the slugged name", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-svc-"));
  try {
    const exec = new RecordingExec();
    exec.answer(argMatch("gh", "api", "user"), { stdout: "stub-owner\n", stderr: "" });
    exec.answer((file, args) => file === "gh" && args[1]?.startsWith("repos/"), Object.assign(new Error("Command failed: gh api"), { code: 1, stderr: "gh: Not Found (HTTP 404)\n" }));
    exec.answer(argMatch("git", "remote", "get-url"), new Error("error: No such remote 'origin'"));
    const prompts: string[] = [];
    const titles: string[] = [];
    const paseo = fakePaseo() as unknown as {
      workspaces: {
        create: (input: { title: string }) => Promise<{ id: string }>;
        ref: (id: string) => { agents: { create: (input: { prompt?: string }) => Promise<{ id: string }> } };
      };
    };
    const innerCreate = paseo.workspaces.create;
    paseo.workspaces.create = async (input) => {
      titles.push(input.title);
      return innerCreate(input);
    };
    paseo.workspaces.ref = () => ({
      agents: {
        create: async (input) => {
          prompts.push(input.prompt ?? "");
          return { id: "agent-1" };
        },
      },
    });
    const provision = createProvisionService(async () => ({ ...SETTINGS, root, gitHost: "github" }), {}, { exec: exec.exec });

    provision.start({ name: "Demo Web App", goal: "ship it" }, { paseo: paseo as never });
    const status = await settle(provision, "Demo Web App");
    assert.equal(status.state, "complete", status.message ?? "");
    const address = "https://github.com/stub-owner/demo-web-app.git";
    assert.equal(status.report, `provisioned ${join(root, "demo-web-app")}; remote origin -> ${address}`);
    assert.deepEqual(titles, ["Demo Web App Orchestrator"]);
    assert.deepEqual(
      exec.calls.map((call) => [call.file, ...call.args]).filter((argv) => argv[0] === "gh" || argv[1] === "remote"),
      [
        ["gh", "api", "user", "--jq", ".login"],
        ["git", "remote", "get-url", "origin"],
        ["gh", "api", "repos/stub-owner/demo-web-app", "--silent"],
        ["gh", "repo", "create", "stub-owner/demo-web-app", "--private"],
        ["git", "remote", "add", "origin", address],
      ],
    );
    assert.match(
      prompts[0] ?? "",
      /## Remote\n\nThis repository has a remote named `origin`: a private repository on GitHub that the plugin created for this project\.\nRun `git remote -v` for its address\. Pushing to it is outward-facing: it is the operator's decision, not a worker's\.\n\n## Sub-agents and permissions/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
