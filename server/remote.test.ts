import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shellFreeExec } from "./exec.ts";
import type { ExecFn } from "./provisioner.ts";
import { ensureRemote, githubHost, probeEnvironment, probeRemote, resolveGiteaBase } from "./remote.ts";
import { markStep, planRemote, readMarker, writeInitialMarker, type MarkerRemote } from "./resume.ts";
import { RecordingExec, type ExecAnswer, type ExecCall } from "./test-helpers.ts";
import { MARKER_PATH } from "./validate.ts";

const GITEA_BASE = "https://git.example.com/team";
const GITEA_ADDRESS = `${GITEA_BASE}/demo-web-app.git`;
const GITHUB_ADDRESS = "https://github.com/stub-owner/demo-web-app.git";
const GH_CURE = "Run gh auth login on the daemon, or set the git host setting to none";
const GH_MISSING = `GitHub CLI (gh) was not found on the daemon's PATH. Install it there and run gh auth login, or set the git host setting to none`;
const LOGIN_ARGS = ["api", "user", "--jq", ".login"];
const REPO_ARGS = ["api", "repos/stub-owner/demo-web-app", "--silent"];
const CREATE_ARGS = ["repo", "create", "stub-owner/demo-web-app", "--private"];
const LOGIN_QUERY = ["gh", ...LOGIN_ARGS];
const REPO_QUERY = ["gh", ...REPO_ARGS];
const CREATE = ["gh", ...CREATE_ARGS];

async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof Error, "a failure must be an Error");
    return error.message;
  }
  throw new Error("expected a failure");
}

async function assertFailure(run: () => Promise<unknown>, expected: string | RegExp): Promise<void> {
  const message = await failureOf(run);
  if (typeof expected === "string") assert.equal(message, expected);
  else assert.match(message, expected);
}

function refusalsOf(bases: string[]): string[] {
  return bases.map((base) => {
    try {
      resolveGiteaBase(base);
    } catch (error) {
      assert.ok(error instanceof Error);
      return error.message;
    }
    throw new Error(`expected "${base}" to be refused`);
  });
}

test("resolveGiteaBase keeps a bare http(s) address with a path and drops trailing slashes", () => {
  assert.equal(resolveGiteaBase(GITEA_BASE), GITEA_BASE);
  assert.equal(resolveGiteaBase(`${GITEA_BASE}/`), GITEA_BASE);
  assert.equal(resolveGiteaBase("  http://127.0.0.1:3000/stub-owner/  "), "http://127.0.0.1:3000/stub-owner");
  assert.equal(resolveGiteaBase("https://git.example.com:8443/org/sub"), "https://git.example.com:8443/org/sub");
});

test("resolveGiteaBase refuses everything else with one fixed message that echoes nothing", () => {
  const messages = refusalsOf([
    "",
    "   ",
    "git.example.com/team",
    "ftp://git.example.com/team",
    "file:///srv/git/team",
    "ssh://git.example.com/team",
    "git@git.example.com:team",
    "https://user@git.example.com/team",
    "https://user:secret-word@git.example.com/team",
    "https://git.example.com/team?token=abcdefghijklmnopqrst",
    "https://git.example.com/team#fragment",
    "https://git.example.com",
    "https://git.example.com/",
    "https://git.example.com/team/..",
    "https://git.example.com/te am",
    "https:///team",
  ]);
  assert.equal(new Set(messages).size, 1, "every malformed value gets the same wording");
  const message = messages[0]!;
  assert.match(message, /^the Gitea base address setting is empty or malformed: give an http or https address with a path and nothing else, such as https:\/\/git\.example\.com\/team$/);
  assert.doesNotMatch(message, /secret-word|abcdefghijklmnopqrst|user@/);
});

test("probeEnvironment copies the environment, forbids terminal prompts and drops every askpass program", () => {
  const env = probeEnvironment({ PATH: "/bin", GIT_ASKPASS: "/a", SSH_ASKPASS: "/b", GIT_TERMINAL_PROMPT: "1", KEEP: "yes" });
  assert.deepEqual(env, { PATH: "/bin", GIT_TERMINAL_PROMPT: "0", KEEP: "yes" });
});

test("probeRemote runs one prompt-free git ls-remote from the project with a 20 s timeout", async () => {
  const previousAskpass = process.env.GIT_ASKPASS;
  const previousSshAskpass = process.env.SSH_ASKPASS;
  process.env.GIT_ASKPASS = "/usr/bin/git-askpass";
  process.env.SSH_ASKPASS = "/usr/bin/ssh-askpass";
  try {
    const isProbe = (file: string, args: string[]) => file === "git" && args[0] === "ls-remote";
    const verdicts: [string, RecordingExec][] = [];
    const notFound = new RecordingExec();
    notFound.answer(isProbe, new Error("fatal: repository not found"));
    verdicts.push(["free", notFound]);
    const taken = new RecordingExec();
    taken.answer(isProbe, { stdout: "", stderr: "" });
    verdicts.push(["exists", taken]);
    const stalled = new RecordingExec();
    stalled.answer(isProbe, Object.assign(new Error("Command failed: git ls-remote"), { killed: true, signal: "SIGTERM" }));
    verdicts.push(["free", stalled]);

    const pluginPath = process.env.PATH;
    const pluginHomeDir = process.env["HOME"];
    for (const [expected, exec] of verdicts) {
      assert.equal(await probeRemote(exec.exec, "/projects/demo-web-app", GITEA_ADDRESS), expected);
      assert.equal(exec.calls.length, 1);
      const call = exec.calls[0]!;
      assert.deepEqual([call.file, ...call.args], ["git", "ls-remote", GITEA_ADDRESS]);
      assert.equal(call.cwd, "/projects/demo-web-app");
      assert.equal(call.timeoutMs, 20_000);
      assert.equal(call.env?.GIT_TERMINAL_PROMPT, "0");
      assert.equal("GIT_ASKPASS" in (call.env ?? {}), false);
      assert.equal("SSH_ASKPASS" in (call.env ?? {}), false);
      assert.equal(call.env?.PATH, pluginPath);
      assert.equal(call.env?.HOME, pluginHomeDir);
    }
  } finally {
    if (previousAskpass === undefined) delete process.env.GIT_ASKPASS;
    else process.env.GIT_ASKPASS = previousAskpass;
    if (previousSshAskpass === undefined) delete process.env.SSH_ASKPASS;
    else process.env.SSH_ASKPASS = previousSshAskpass;
  }
});

test("probeRemote asks real git: a repository answers exists, a missing one free", async () => {
  const root = await mkdtemp(join(tmpdir(), "pnp-remote-probe-"));
  try {
    const bare = join(root, "taken.git");
    await shellFreeExec("git", ["init", "--bare", bare]);
    const project = join(root, "demo-web-app");
    await mkdir(project);
    assert.equal(await probeRemote(shellFreeExec, project, `file://${bare}`), "exists");
    assert.equal(await probeRemote(shellFreeExec, project, `file://${join(root, "missing.git")}`), "free");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function ghError(argv: string[], code: number, stderr: string): Error {
  return Object.assign(new Error(`Command failed: ${argv.join(" ")}\n${stderr}`), { code, stdout: "", stderr });
}

test("githubHost asks gh with exact argv: the login, a silent existence check, a private create, each with a 20 s timeout", async () => {
  const isLogin = (file: string, args: string[]) => file === "gh" && args[0] === "api" && args[1] === "user";
  const isRepoQuery = (file: string, args: string[]) => file === "gh" && args[1]?.startsWith("repos/");
  const exec = new RecordingExec();
  exec.answer(isLogin, { stdout: "stub-owner\n", stderr: "" });
  exec.answer(isRepoQuery, ghError(REPO_QUERY, 1, "gh: Not Found (HTTP 404)\n"));
  const gh = githubHost(exec.exec);
  assert.equal(await gh.login(), "stub-owner");
  assert.equal(await gh.exists("stub-owner", "demo-web-app"), false);
  await gh.create("stub-owner", "demo-web-app");
  assert.deepEqual(exec.calls.map((call) => [call.file, ...call.args]), [LOGIN_QUERY, REPO_QUERY, CREATE]);
  assert.ok(exec.calls.every((call) => call.cwd === undefined && call.env === undefined));
  assert.deepEqual(exec.calls.map((call) => call.timeoutMs), [20_000, 20_000, 20_000]);

  const present = new RecordingExec();
  present.answer((file) => file === "gh", { stdout: "", stderr: "" });
  assert.equal(await githubHost(present.exec).exists("stub-owner", "demo-web-app"), true);
});

test("githubHost names the cure when gh is missing or not logged in, and never a secret", async () => {
  const missing = new RecordingExec();
  missing.answer((file) => file === "gh", Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
  assert.equal(await failureOf(() => githubHost(missing.exec).login()), GH_MISSING);
  await assertFailure(() => githubHost(missing.exec).exists("stub-owner", "demo-web-app"), GH_MISSING);
  await assertFailure(() => githubHost(missing.exec).create("stub-owner", "demo-web-app"), GH_MISSING);

  const secretToken = ["ghp_", "abcdefghijklmnopqrstuvwxyz012345"].join("");
  const loggedOut = new RecordingExec();
  loggedOut.answer(
    (file) => file === "gh",
    ghError(LOGIN_QUERY, 4, `gh: To get started with GitHub CLI, please run:  gh auth login\ntoken=${secretToken}\n`),
  );
  const message = await failureOf(() => githubHost(loggedOut.exec).login());
  assert.match(message, /^gh did not name a logged-in GitHub account\. Run gh auth login on the daemon, or set the git host setting to none\. gh said: /);
  assert.match(message, /gh auth login/);
  assert.match(message, /\[redacted\]/);
  assert.doesNotMatch(message, new RegExp(secretToken.slice(4)));
});

test("githubHost truncates a long stderr and refuses an answer it cannot read", async () => {
  const loud = new RecordingExec();
  loud.answer((file) => file === "gh", ghError(LOGIN_QUERY, 1, "x".repeat(5000)));
  const message = await failureOf(() => githubHost(loud.exec).login());
  assert.ok(message.length < 1200, "a long stderr is cut");
  assert.ok(message.endsWith("…"), "the cut is marked");

  const odd = new RecordingExec();
  odd.answer((file) => file === "gh", { stdout: "not a login\n", stderr: "" });
  await assertFailure(() => githubHost(odd.exec).login(), `gh did not name a logged-in GitHub account: gh answered "not a login". ${GH_CURE}`);
  const blank = new RecordingExec();
  blank.answer((file) => file === "gh", { stdout: "  \n", stderr: "" });
  await assertFailure(() => githubHost(blank.exec).login(), `gh did not name a logged-in GitHub account: gh answered "". ${GH_CURE}`);

  const broken = new RecordingExec();
  broken.answer((file, args) => file === "gh" && args[1]?.startsWith("repos/"), ghError(REPO_QUERY, 1, "gh: HTTP 502 Bad Gateway\n"));
  await assertFailure(
    () => githubHost(broken.exec).exists("stub-owner", "demo-web-app"),
    "gh could not say whether stub-owner/demo-web-app exists on GitHub. gh said: gh: HTTP 502 Bad Gateway",
  );

  const refused = new RecordingExec();
  refused.answer((file, args) => file === "gh" && args[0] === "repo", ghError(CREATE, 1, "GraphQL: Name already exists on this account (createRepository)\n"));
  await assertFailure(
    () => githubHost(refused.exec).create("stub-owner", "demo-web-app"),
    "gh could not create the private GitHub repository stub-owner/demo-web-app. gh said: GraphQL: Name already exists on this account (createRepository)",
  );
});

const GH_STUB = String.raw`#!/bin/sh
for arg in "$@"; do printf '%s\037' "$arg" >> "$GH_STUB_LOG"; done
printf '\n' >> "$GH_STUB_LOG"
case "$1 $2" in
  "api user")
    if [ -z "$GH_STUB_LOGIN" ]; then
      echo "gh: To get started with GitHub CLI, please run:  gh auth login" >&2
      echo "Alternatively, populate the GH_TOKEN environment variable with your GitHub authentication token." >&2
      exit 4
    fi
    printf '%s\n' "$GH_STUB_LOGIN"
    exit 0
    ;;
  "api repos/"*)
    if [ "$GH_STUB_EXISTS" = "yes" ]; then exit 0; fi
    if [ "$GH_STUB_EXISTS" = "broken" ]; then
      echo "gh: HTTP 502 Bad Gateway" >&2
      exit 1
    fi
    echo "gh: Not Found (HTTP 404)" >&2
    exit 1
    ;;
  "repo create")
    printf 'marker-at-create:%s\n' "$(tr -d '\n' < "$GH_STUB_MARKER" 2>/dev/null)" >> "$GH_STUB_LOG"
    if [ "$GH_STUB_CREATE_FAILS" = "yes" ]; then
      echo "GraphQL: Name already exists on this account (createRepository)" >&2
      exit 1
    fi
    exit 0
    ;;
esac
echo "gh: unexpected command" >&2
exit 2
`;

class ProjectExec {
  readonly calls: ExecCall[] = [];
  readonly env: NodeJS.ProcessEnv;
  probe: ExecAnswer = new Error("fatal: repository not found");
  private readonly inner: ExecFn;

  constructor(env: NodeJS.ProcessEnv, inner: ExecFn = shellFreeExec) {
    this.env = env;
    this.inner = inner;
  }

  readonly exec: ExecFn = async (file, args, options) => {
    const env = options?.env ?? this.env;
    this.calls.push({ file, args, cwd: options?.cwd, env, timeoutMs: options?.timeoutMs });
    if (file === "git" && args[0] === "ls-remote") {
      if (this.probe instanceof Error) throw this.probe;
      return this.probe;
    }
    return this.inner(file, args, { ...options, env });
  };

  argv(file: string): string[][] {
    return this.calls.filter((call) => call.file === file).map((call) => [call.file, ...call.args]);
  }
}

interface Project {
  root: string;
  target: string;
  env: NodeJS.ProcessEnv;
  exec: ProjectExec;
  cleanup: () => Promise<void>;
}

async function project(): Promise<Project> {
  const root = await mkdtemp(join(tmpdir(), "pnp-remote-"));
  const emptyConfig = join(root, "empty-gitconfig");
  await writeFile(emptyConfig, "");
  const stubDir = join(root, "stub-bin");
  await mkdir(stubDir);
  const ghLog = join(root, "gh.log");
  await writeFile(ghLog, "");
  await writeFile(join(stubDir, "gh"), GH_STUB, { mode: 0o755 });
  const target = join(root, "demo-web-app");
  await mkdir(target);
  const env: NodeJS.ProcessEnv = {
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_SYSTEM: emptyConfig,
    GH_STUB_LOG: ghLog,
    GH_STUB_MARKER: join(target, MARKER_PATH),
    GH_STUB_LOGIN: "stub-owner",
    GH_STUB_EXISTS: "no",
    GH_STUB_CREATE_FAILS: "no",
  };
  const exec = new ProjectExec(env);
  await shellFreeExec("git", ["init"], { cwd: target, env });
  return {
    root,
    target,
    env,
    exec,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function ghCalls(p: Project): Promise<string[][]> {
  const log = await readFile(p.env.GH_STUB_LOG as string, "utf8");
  return log
    .split("\n")
    .filter((line) => line.length > 0 && !line.startsWith("marker-at-create:"))
    .map((line) => line.split("\u001f").slice(0, -1));
}

async function markerAtCreate(p: Project): Promise<string | null> {
  const line = (await readFile(p.env.GH_STUB_LOG as string, "utf8")).split("\n").find((entry) => entry.startsWith("marker-at-create:"));
  return line === undefined ? null : line.slice("marker-at-create:".length);
}

async function originOf(p: Project): Promise<string | null> {
  try {
    return (await shellFreeExec("git", ["remote", "get-url", "origin"], { cwd: p.target, env: p.env })).stdout.trim();
  } catch {
    return null;
  }
}

async function addOriginByHand(p: Project, address: string): Promise<void> {
  await shellFreeExec("git", ["remote", "add", "origin", address], { cwd: p.target, env: p.env });
}

async function commitCount(p: Project): Promise<string> {
  return (await shellFreeExec("git", ["rev-list", "--all", "--count"], { cwd: p.target, env: p.env })).stdout.trim();
}

async function provisionedMarker(p: Project): Promise<void> {
  await writeInitialMarker(
    p.target,
    { mkdir: true, "git-init": true, marker: true },
    { source: "operator", createdAt: "2026-12-25T09:00:00.000Z" },
    { host: "github" },
  );
}

const GITEA = { host: "gitea", settings: { giteaBase: GITEA_BASE } } as const;
const GITHUB = { host: "github", settings: { giteaBase: "" } } as const;

const TAKEN_GITEA = `a repository already exists at ${GITEA_ADDRESS}; the plugin never adopts an existing repository, and never pushes to or overwrites one. Choose another project name, or remove that repository on the host yourself`;
const TAKEN_GITHUB = `a repository already exists at ${GITHUB_ADDRESS}; the plugin never adopts an existing repository, and never pushes to or overwrites one. Choose another project name, or remove that repository on the host yourself`;

test("host none runs nothing and records none", async () => {
  const p = await project();
  try {
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", host: "none", settings: { giteaBase: GITEA_BASE }, exec: p.exec.exec });
    assert.deepEqual(result, { host: "none" });
    assert.equal(p.exec.calls.length, 0);
    assert.equal(await originOf(p), null);
  } finally {
    await p.cleanup();
  }
});

test("gitea with a free name adds origin at <base>/<slug>.git after exactly one probe and commits nothing", async () => {
  const p = await project();
  try {
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITEA, exec: p.exec.exec });
    assert.deepEqual(result, { host: "gitea", url: GITEA_ADDRESS });
    assert.equal(await originOf(p), GITEA_ADDRESS);
    assert.deepEqual(p.exec.argv("git"), [
      ["git", "remote", "get-url", "origin"],
      ["git", "ls-remote", GITEA_ADDRESS],
      ["git", "remote", "add", "origin", GITEA_ADDRESS],
    ]);
    assert.ok(p.exec.calls.every((call) => call.cwd === p.target && call.file === "git"));
    assert.equal(await commitCount(p), "0");
  } finally {
    await p.cleanup();
  }
});

test("gitea with a taken name refuses to adopt, adds no origin and never pushes", async () => {
  const p = await project();
  try {
    p.exec.probe = { stdout: `${"0".repeat(40)}\tHEAD\n`, stderr: "" };
    const message = await failureOf(() => ensureRemote({ target: p.target, name: "demo-web-app", ...GITEA, exec: p.exec.exec }));
    assert.equal(message, TAKEN_GITEA);
    assert.equal(await originOf(p), null);
    assert.deepEqual(p.exec.argv("git"), [
      ["git", "remote", "get-url", "origin"],
      ["git", "ls-remote", GITEA_ADDRESS],
    ]);
  } finally {
    await p.cleanup();
  }
});

test("gitea unreachable, by timeout or connection failure: origin is set all the same", async () => {
  for (const probe of [
    Object.assign(new Error("Command failed: git ls-remote"), { killed: true, signal: "SIGTERM" }),
    new Error("fatal: unable to access 'https://git.example.com/team/demo-web-app.git/': Could not resolve host: git.example.com"),
    new Error("fatal: could not read Username for 'https://git.example.com': terminal prompts disabled"),
  ]) {
    const p = await project();
    try {
      p.exec.probe = probe;
      const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITEA, exec: p.exec.exec });
      assert.deepEqual(result, { host: "gitea", url: GITEA_ADDRESS });
      assert.equal(await originOf(p), GITEA_ADDRESS);
    } finally {
      await p.cleanup();
    }
  }
});

test("gitea crash after remote add: an origin with the expected address is kept and never probed again", async () => {
  const p = await project();
  try {
    await addOriginByHand(p, GITEA_ADDRESS);
    p.exec.probe = { stdout: `${"0".repeat(40)}\tHEAD\n`, stderr: "" };
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITEA, exec: p.exec.exec });
    assert.deepEqual(result, { host: "gitea", url: GITEA_ADDRESS });
    assert.deepEqual(p.exec.argv("git"), [["git", "remote", "get-url", "origin"]]);
    assert.equal(await originOf(p), GITEA_ADDRESS);
  } finally {
    await p.cleanup();
  }
});

test("an origin with another address fails the step for either host and is left untouched", async () => {
  const other = "https://elsewhere.example.net/someone/demo-web-app.git";
  for (const host of [GITEA, GITHUB]) {
    const p = await project();
    try {
      await addOriginByHand(p, other);
      const expected = host.host === "gitea" ? GITEA_ADDRESS : GITHUB_ADDRESS;
      const message = await failureOf(() => ensureRemote({ target: p.target, name: "demo-web-app", ...host, exec: p.exec.exec }));
      assert.equal(
        message,
        `an origin remote already exists with another address than the one this step would set (${expected}); the plugin never changes an existing remote. Remove or correct it yourself, then re-run`,
      );
      assert.equal(await originOf(p), other);
      assert.equal(p.exec.argv("git").some((argv) => argv[1] === "add"), false);
      assert.deepEqual(await ghCalls(p), host.host === "gitea" ? [] : [LOGIN_ARGS]);
    } finally {
      await p.cleanup();
    }
  }
});

test("github with a free name: login, silent check, then a private create that was planned in the marker first", async () => {
  const p = await project();
  try {
    await provisionedMarker(p);
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec });
    assert.deepEqual(result, { host: "github", url: GITHUB_ADDRESS, created: true });
    assert.equal(await originOf(p), GITHUB_ADDRESS);
    assert.deepEqual(await ghCalls(p), [LOGIN_ARGS, REPO_ARGS, CREATE_ARGS]);
    assert.deepEqual(p.exec.argv("git"), [
      ["git", "remote", "get-url", "origin"],
      ["git", "remote", "add", "origin", GITHUB_ADDRESS],
    ]);
    const atCreate = await markerAtCreate(p);
    assert.match(atCreate ?? "", /"remote": \{[^}]*"host": "github",\s*"created": false/);
    const marker = await readMarker(p.target);
    assert.deepEqual(marker?.remote, { host: "github", created: false });
    assert.deepEqual(marker?.steps, { mkdir: true, "git-init": true, marker: true });
    assert.equal(marker?.source, "operator");
    assert.equal(marker?.createdAt, "2026-12-25T09:00:00.000Z");
    assert.equal(await commitCount(p), "0");
  } finally {
    await p.cleanup();
  }
});

test("github crash after the create call: the re-run sets origin, completes the record and creates nothing", async () => {
  const p = await project();
  try {
    await provisionedMarker(p);
    await planRemote(p.target, "github");
    p.env.GH_STUB_EXISTS = "yes";
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec });
    assert.deepEqual(result, { host: "github", url: GITHUB_ADDRESS, created: true });
    assert.equal(await originOf(p), GITHUB_ADDRESS);
    assert.deepEqual(await ghCalls(p), [LOGIN_ARGS, REPO_ARGS]);
    assert.equal(await markerAtCreate(p), null);
  } finally {
    await p.cleanup();
  }
});

test("github crash after the create call and after remote add: the origin is kept", async () => {
  const p = await project();
  try {
    await provisionedMarker(p);
    await planRemote(p.target, "github");
    await addOriginByHand(p, GITHUB_ADDRESS);
    p.env.GH_STUB_EXISTS = "yes";
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec });
    assert.deepEqual(result, { host: "github", url: GITHUB_ADDRESS, created: true });
    assert.deepEqual(await ghCalls(p), [LOGIN_ARGS, REPO_ARGS]);
    assert.deepEqual(p.exec.argv("git"), [["git", "remote", "get-url", "origin"]]);
  } finally {
    await p.cleanup();
  }
});

test("github with a taken name and no creation record refuses to adopt and creates nothing", async () => {
  const records: MarkerRemote[] = [
    { host: "github" },
    { host: "gitea", created: false },
    { host: "github", url: "https://github.com/stub-owner/other.git" },
  ];
  for (const record of records) {
    const p = await project();
    try {
      await provisionedMarker(p);
      await markStep(p.target, "marker", { remote: record });
      p.env.GH_STUB_EXISTS = "yes";
      const message = await failureOf(() => ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec }));
      assert.equal(message, TAKEN_GITHUB);
      assert.equal(await originOf(p), null);
      assert.deepEqual(await ghCalls(p), [LOGIN_ARGS, REPO_ARGS]);
      assert.deepEqual((await readMarker(p.target))?.remote, record);
    } finally {
      await p.cleanup();
    }
  }
});

test("github with gh missing or not logged in fails naming the cure and touches neither git nor the host", async () => {
  const missing = await project();
  try {
    const emptyPath = join(missing.root, "no-bin");
    await mkdir(emptyPath);
    const pluginPath = missing.env.PATH;
    missing.env.PATH = emptyPath;
    assert.equal(await failureOf(() => ensureRemote({ target: missing.target, name: "demo-web-app", ...GITHUB, exec: missing.exec.exec })), GH_MISSING);
    // Read the repository with git back on PATH, or "no origin" proves nothing.
    missing.env.PATH = pluginPath;
    assert.equal(await originOf(missing), null);
    assert.deepEqual(missing.exec.argv("git"), []);
  } finally {
    await missing.cleanup();
  }

  const loggedOut = await project();
  try {
    loggedOut.env.GH_STUB_LOGIN = "";
    const message = await failureOf(() => ensureRemote({ target: loggedOut.target, name: "demo-web-app", ...GITHUB, exec: loggedOut.exec.exec }));
    assert.match(
      message,
      /^gh did not name a logged-in GitHub account\. Run gh auth login on the daemon, or set the git host setting to none\. gh said: gh: To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with your GitHub authentication token\.$/,
    );
    assert.equal(await originOf(loggedOut), null);
    assert.deepEqual(await ghCalls(loggedOut), [LOGIN_ARGS]);
    assert.deepEqual(loggedOut.exec.argv("git"), []);
  } finally {
    await loggedOut.cleanup();
  }
});

test("github when the existence check is unreadable fails before anything is created", async () => {
  const p = await project();
  try {
    await provisionedMarker(p);
    p.env.GH_STUB_EXISTS = "broken";
    const message = await failureOf(() => ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec }));
    assert.equal(message, "gh could not say whether stub-owner/demo-web-app exists on GitHub. gh said: gh: HTTP 502 Bad Gateway");
    assert.equal(await originOf(p), null);
    assert.deepEqual(await ghCalls(p), [LOGIN_ARGS, REPO_ARGS]);
    assert.deepEqual((await readMarker(p.target))?.remote, { host: "github" });
  } finally {
    await p.cleanup();
  }
});

test("github when the create call fails leaves the plan record, adds no origin, and a re-run adopts the repository", async () => {
  const p = await project();
  try {
    await provisionedMarker(p);
    p.env.GH_STUB_CREATE_FAILS = "yes";
    const message = await failureOf(() => ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec }));
    assert.equal(
      message,
      "gh could not create the private GitHub repository stub-owner/demo-web-app. gh said: GraphQL: Name already exists on this account (createRepository)",
    );
    assert.equal(await originOf(p), null);
    assert.deepEqual((await readMarker(p.target))?.remote, { host: "github", created: false });

    p.env.GH_STUB_CREATE_FAILS = "no";
    p.env.GH_STUB_EXISTS = "yes";
    const result = await ensureRemote({ target: p.target, name: "demo-web-app", ...GITHUB, exec: p.exec.exec });
    assert.deepEqual(result, { host: "github", url: GITHUB_ADDRESS, created: true });
    assert.equal(await originOf(p), GITHUB_ADDRESS);
    assert.deepEqual(await ghCalls(p), [LOGIN_ARGS, REPO_ARGS, CREATE_ARGS, LOGIN_ARGS, REPO_ARGS]);
  } finally {
    await p.cleanup();
  }
});

test("an empty or malformed gitea base fails with the fixed message before any command runs", async () => {
  for (const giteaBase of ["", "   ", "git.example.com/team", "https://user:secret-word@git.example.com/team"]) {
    const p = await project();
    try {
      const message = await failureOf(() => ensureRemote({ target: p.target, name: "demo-web-app", host: "gitea", settings: { giteaBase }, exec: p.exec.exec }));
      assert.equal(
        message,
        "the Gitea base address setting is empty or malformed: give an http or https address with a path and nothing else, such as https://git.example.com/team",
      );
      assert.equal(p.exec.calls.length, 0);
      assert.equal(await originOf(p), null);
    } finally {
      await p.cleanup();
    }
  }
});
