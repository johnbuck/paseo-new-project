import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shellFreeExec } from "./exec.ts";

const PROBE_VAR = "PNP_EXEC_TEST_PROBE";

async function withEnvVar(name: string, value: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test("shellFreeExec replaces the child environment when env is given and inherits it otherwise", async () => {
  const print = ["-e", `process.stdout.write(String(process.env.${PROBE_VAR}))`];
  await withEnvVar(PROBE_VAR, "inherited", async () => {
    const inherited = await shellFreeExec(process.execPath, print);
    assert.equal(inherited.stdout, "inherited");
    const replaced = await shellFreeExec(process.execPath, print, { env: { PATH: process.env.PATH } });
    assert.equal(replaced.stdout, "undefined");
  });
  assert.equal(process.env[PROBE_VAR], undefined);
});

test("shellFreeExec kills the child once timeoutMs has passed", async () => {
  const startedAt = Date.now();
  await assert.rejects(
    () => shellFreeExec(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { timeoutMs: 200 }),
    (error: unknown) => (error as { killed?: boolean }).killed === true,
  );
  assert.ok(Date.now() - startedAt < 5000, "the child must be killed near the timeout, not when it finishes");
});

test("a failed child rejects with its exit code, its stdout and its stderr on the error", async () => {
  const failure = await shellFreeExec(process.execPath, ["-e", "process.stdout.write('partial out'); process.stderr.write('boom'); process.exit(3)"]).then(
    () => null,
    (error: unknown) => error,
  ) as (Error & { code?: unknown; stdout?: string; stderr?: string }) | null;
  assert.ok(failure instanceof Error);
  assert.equal(failure.code, 3);
  assert.equal(failure.stdout, "partial out");
  assert.equal(failure.stderr, "boom");

  const missing = await shellFreeExec("pnp-no-such-binary-xyz", []).then(
    () => null,
    (error: unknown) => error,
  ) as (Error & { code?: unknown }) | null;
  assert.equal(missing?.code, "ENOENT");
});

test("shellFreeExec runs git ls-remote against a bare repository with an isolated git configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-exec-"));
  try {
    const emptyConfig = join(root, "empty-gitconfig");
    await writeFile(emptyConfig, "");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_SYSTEM: emptyConfig,
      GIT_TERMINAL_PROMPT: "0",
    };
    const bare = join(root, "origin.git");
    const work = join(root, "work");
    await shellFreeExec("git", ["init", "--bare", "--initial-branch=probe", bare], { env });
    await shellFreeExec("git", ["init", "--initial-branch=probe", work], { env });
    await shellFreeExec(
      "git",
      ["-c", "user.name=probe", "-c", "user.email=probe@example.com", "commit", "--allow-empty", "-m", "init"],
      { cwd: work, env },
    );
    await shellFreeExec("git", ["push", bare, "probe"], { cwd: work, env });

    const listed = await shellFreeExec("git", ["ls-remote", bare], { env, timeoutMs: 20_000 });
    assert.match(listed.stdout, /\trefs\/heads\/probe\n$/);

    await assert.rejects(() => shellFreeExec("git", ["ls-remote", join(root, "missing.git")], { env, timeoutMs: 20_000 }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
