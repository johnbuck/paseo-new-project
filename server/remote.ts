import type { SettingsValues } from "../shared/settings.ts";
import type { ExecFn } from "./provisioner.ts";
import { planRemote, readMarker, type MarkerRemote, type RemoteHost } from "./resume.ts";
import { scrubSecrets } from "./scrub.ts";

export const PROBE_TIMEOUT_MS = 20_000;
// Every `gh` call is a network round trip; none may hold a job for the
// exec seam's ten-minute default.
export const GH_TIMEOUT_MS = 20_000;

const STDERR_LIMIT = 600;
const LOGIN_PATTERN = /^[A-Za-z0-9-]+$/;
const GITHUB_ORIGIN = "https://github.com";

const GITEA_BASE_MESSAGE =
  "the Gitea base address setting is empty or malformed: give an http or https address with a path and nothing else, such as https://git.example.com/team";
const GH_MISSING_MESSAGE =
  "GitHub CLI (gh) was not found on the daemon's PATH. Install it there and run gh auth login, or set the git host setting to none";
const GH_LOGIN_FAILURE = "gh did not name a logged-in GitHub account";
const GH_CURE = "Run gh auth login on the daemon, or set the git host setting to none";
const TAKEN_MESSAGE = "the plugin never adopts an existing repository, and never pushes to or overwrites one";
const ORIGIN_MESSAGE = "the plugin never changes an existing remote";

export function resolveGiteaBase(base: string): string {
  const malformed = () => new Error(GITEA_BASE_MESSAGE);
  const trimmed = base.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) throw malformed();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw malformed();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw malformed();
  if (url.hostname.length === 0 || url.username !== "" || url.password !== "") throw malformed();
  if (url.search !== "" || url.hash !== "") throw malformed();
  const path = url.pathname.replace(/\/+$/, "");
  if (path.length < 2) throw malformed();
  return `${url.origin}${path}`;
}

export function probeEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...environment };
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export type RemoteProbe = "exists" | "free";

export async function probeRemote(exec: ExecFn, target: string, address: string): Promise<RemoteProbe> {
  try {
    await exec("git", ["ls-remote", address], { cwd: target, env: probeEnvironment(), timeoutMs: PROBE_TIMEOUT_MS });
    return "exists";
  } catch {
    return "free";
  }
}

function cleanse(text: string): string {
  const scrubbed = scrubSecrets(text).trim();
  return scrubbed.length > STDERR_LIMIT ? `${scrubbed.slice(0, STDERR_LIMIT)}…` : scrubbed;
}

function commandDetail(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === "string" && stderr.trim().length > 0 ? stderr : error instanceof Error ? error.message : String(error);
  return cleanse(text);
}

function said(tool: "gh" | "git", detail: string): string {
  return detail.length > 0 ? ` ${tool} said: ${detail}` : "";
}

function isMissingBinary(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

export interface GithubHost {
  login(): Promise<string>;
  exists(owner: string, name: string): Promise<boolean>;
  create(owner: string, name: string): Promise<void>;
}

export function githubHost(exec: ExecFn): GithubHost {
  const run = async (args: string[], failure: string): Promise<{ stdout: string; stderr: string }> => {
    try {
      return await exec("gh", args, { timeoutMs: GH_TIMEOUT_MS });
    } catch (error) {
      if (isMissingBinary(error)) throw new Error(GH_MISSING_MESSAGE);
      throw new Error(`${failure}.${said("gh", commandDetail(error))}`);
    }
  };
  return {
    async login() {
      const { stdout } = await run(["api", "user", "--jq", ".login"], `${GH_LOGIN_FAILURE}. ${GH_CURE}`);
      const login = stdout.trim();
      if (!LOGIN_PATTERN.test(login)) throw new Error(`${GH_LOGIN_FAILURE}: gh answered ${JSON.stringify(cleanse(login))}. ${GH_CURE}`);
      return login;
    },
    async exists(owner, name) {
      const repository = `${owner}/${name}`;
      try {
        await exec("gh", ["api", `repos/${repository}`, "--silent"], { timeoutMs: GH_TIMEOUT_MS });
        return true;
      } catch (error) {
        if (isMissingBinary(error)) throw new Error(GH_MISSING_MESSAGE);
        const detail = commandDetail(error);
        if (/HTTP 404\b/.test(detail)) return false;
        throw new Error(`gh could not say whether ${repository} exists on GitHub.${said("gh", detail)}`);
      }
    },
    async create(owner, name) {
      await run(["repo", "create", `${owner}/${name}`, "--private"], `gh could not create the private GitHub repository ${owner}/${name}`);
    },
  };
}

async function originAddress(exec: ExecFn, target: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["remote", "get-url", "origin"], { cwd: target });
    const address = stdout.trim();
    return address.length > 0 ? address : null;
  } catch {
    return null;
  }
}

async function addOrigin(exec: ExecFn, target: string, address: string): Promise<void> {
  try {
    await exec("git", ["remote", "add", "origin", address], { cwd: target });
  } catch (error) {
    throw new Error(`git could not add origin for ${address}.${said("git", commandDetail(error))}`);
  }
}

function takenRefusal(address: string): string {
  return `a repository already exists at ${address}; ${TAKEN_MESSAGE}. Choose another project name, or remove that repository on the host yourself`;
}

function originRefusal(address: string): string {
  return `an origin remote already exists with another address than the one this step would set (${address}); ${ORIGIN_MESSAGE}. Remove or correct it yourself, then re-run`;
}

async function ensureGiteaRemote(input: EnsureRemoteInput): Promise<MarkerRemote> {
  const { target, name, settings, exec } = input;
  const address = `${resolveGiteaBase(settings.giteaBase)}/${name}.git`;
  const origin = await originAddress(exec, target);
  if (origin !== null) {
    if (origin !== address) throw new Error(originRefusal(address));
    return { host: "gitea", url: address };
  }
  if ((await probeRemote(exec, target, address)) === "exists") throw new Error(takenRefusal(address));
  await addOrigin(exec, target, address);
  return { host: "gitea", url: address };
}

async function ensureGithubRemote(input: EnsureRemoteInput): Promise<MarkerRemote> {
  const { target, name, exec } = input;
  const gh = githubHost(exec);
  const owner = await gh.login();
  const address = `${GITHUB_ORIGIN}/${owner}/${name}.git`;
  const origin = await originAddress(exec, target);
  if (origin !== null && origin !== address) throw new Error(originRefusal(address));

  const record = (await readMarker(target))?.remote;
  if (await gh.exists(owner, name)) {
    if (record?.host !== "github" || typeof record.created !== "boolean") throw new Error(takenRefusal(address));
  } else {
    await planRemote(target, "github");
    await gh.create(owner, name);
  }
  if (origin === null) await addOrigin(exec, target, address);
  return { host: "github", url: address, created: true };
}

export interface EnsureRemoteInput {
  target: string;
  name: string;
  host: RemoteHost;
  settings: Pick<SettingsValues, "giteaBase">;
  exec: ExecFn;
}

export async function ensureRemote(input: EnsureRemoteInput): Promise<MarkerRemote> {
  if (input.host === "none") return { host: "none" };
  if (input.host === "gitea") return ensureGiteaRemote(input);
  return ensureGithubRemote(input);
}
