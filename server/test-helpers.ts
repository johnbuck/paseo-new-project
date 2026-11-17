import type { ExecFn } from "./provisioner.ts";

export interface ExecCall {
  file: string;
  args: string[];
  cwd?: string;
  shell?: undefined;
}

export class RecordingExec {
  calls: ExecCall[] = [];
  failOn: string | null = null;
  failWith: Error | null = null;
  spawnedPids: number[] = [];

  exec: ExecFn = async (file, args, options) => {
    this.calls.push({ file, args, cwd: options?.cwd });
    if (options?.onSpawn) {
      const pid = 4200 + this.calls.length;
      this.spawnedPids.push(pid);
      options.onSpawn(pid);
    }
    if (this.failOn && file === this.failOn && this.failWith) throw this.failWith;
    return { stdout: "", stderr: "" };
  };
}
