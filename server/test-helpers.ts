import type { ExecFn } from "./provisioner.ts";

export interface ExecCall {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  shell?: undefined;
}

export type ExecAnswer = { stdout: string; stderr: string } | Error;

export interface ExecAnswerRule {
  match: (file: string, args: string[]) => boolean;
  result: ExecAnswer;
}

export class RecordingExec {
  calls: ExecCall[] = [];
  failOn: string | null = null;
  failWith: Error | null = null;
  spawnedPids: number[] = [];
  answers: ExecAnswerRule[] = [];

  exec: ExecFn = async (file, args, options) => {
    this.calls.push({ file, args, cwd: options?.cwd, env: options?.env, timeoutMs: options?.timeoutMs });
    if (options?.onSpawn) {
      const pid = 4200 + this.calls.length;
      this.spawnedPids.push(pid);
      options.onSpawn(pid);
    }
    for (const answer of this.answers) {
      if (answer.match(file, args)) {
        if (answer.result instanceof Error) throw answer.result;
        return answer.result;
      }
    }
    if (this.failOn && file === this.failOn && this.failWith) throw this.failWith;
    return { stdout: "", stderr: "" };
  };

  answer(match: (file: string, args: string[]) => boolean, result: ExecAnswer): void {
    this.answers.push({ match, result });
  }

  callsTo(file: string, ...prefix: string[]): ExecCall[] {
    return this.calls.filter((call) => call.file === file && prefix.every((part, index) => call.args[index] === part));
  }
}

export function argMatch(file: string, ...prefix: string[]): (file: string, args: string[]) => boolean {
  return (callFile, args) => callFile === file && prefix.every((part, index) => args[index] === part);
}
