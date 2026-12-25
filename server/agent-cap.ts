import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { hasMarker, MARKER_PATH, toProjectSlug, validateName } from "./validate.ts";

/**
 * Per-day cap on projects created through the agent tool. The count is
 * derived from the resume markers under the root (source + createdAt), so a
 * plugin reload or daemon restart resets nothing and no extra store exists.
 * The slash command and Command Center form are never capped: enforcement
 * lives only on the agent-tool path.
 */

export interface AgentCapDecision {
  allowed: boolean;
  /** Agent-created projects today, from markers under the root. */
  count: number;
  cap: number;
  /** Present when refused; always offers the operator-direct path. */
  message?: string;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export async function countAgentProjectsToday(root: string, now: Date = new Date()): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of entries) {
    let raw: string;
    try {
      raw = await readFile(join(root, name, MARKER_PATH), "utf8");
    } catch {
      continue;
    }
    let marker: { source?: unknown; createdAt?: unknown };
    try {
      marker = JSON.parse(raw) as { source?: unknown; createdAt?: unknown };
    } catch {
      continue;
    }
    if (marker.source !== "agent" || typeof marker.createdAt !== "string") continue;
    const created = new Date(marker.createdAt);
    if (Number.isFinite(created.getTime()) && sameLocalDay(created, now)) count += 1;
  }
  return count;
}

export function capRefusalMessage(count: number, cap: number): string {
  if (cap <= 0) {
    return "new_project refused: agent-created projects are disabled (daily cap 0). The operator can create the project directly with the /new-project slash command or the Command Center form.";
  }
  return `new_project refused: the daily cap on agent-created projects is reached (${count}/${cap} today). The operator can create the project directly with the /new-project slash command or the Command Center form.`;
}

export function decideAgentCap(cap: number, count: number): AgentCapDecision {
  if (cap <= 0) return { allowed: false, count, cap, message: capRefusalMessage(count, cap) };
  if (count >= cap) return { allowed: false, count, cap, message: capRefusalMessage(count, cap) };
  return { allowed: true, count, cap };
}

export interface CapGuardLoad {
  root: string;
  cap: number;
}

export interface CapGuardCheckResult extends AgentCapDecision {
  /** True when this check consumed an in-flight slot that must be released when the job settles. */
  reserved: boolean;
  /** Releases the reserved slot; a no-op when nothing was reserved. */
  releaseSlot: () => void;
}

export interface CapGuard {
  /**
   * Serialized check-then-reserve: two simultaneous calls can never both
   * pass when one slot is left. The count is markers under the root plus
   * in-flight reservations; a name that already has a marker is a resume
   * and reserves nothing.
   */
  check(name: string): Promise<CapGuardCheckResult>;
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function createCapGuard(load: () => Promise<CapGuardLoad>, now: () => Date = () => new Date()): CapGuard {
  let reserved = 0;
  let reservedDay = localDayKey(now());

  // In-process async mutex: the check (filesystem read) and the slot
  // reservation happen as one critical section, so only one caller at a
  // time can pass the cap and take the last slot.
  let tail: Promise<unknown> = Promise.resolve();
  const runExclusive = async <T>(section: () => Promise<T>): Promise<T> => {
    const prior = tail;
    let unlock: () => void = () => {};
    tail = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    await prior;
    try {
      return await section();
    } finally {
      unlock();
    }
  };

  return {
    async check(name) {
      return runExclusive(async () => {
        const { root, cap } = await load();
        const day = localDayKey(now());
        if (reservedDay !== day) {
          reserved = 0;
          reservedDay = day;
        }
        // A name that already has a marker is a resume or a follow-up goal,
        // not a new creation: re-runs create nothing, so they are never
        // capped. Only a validated name is probed, so a hostile name cannot
        // use this as a filesystem existence oracle.
        const slug = toProjectSlug(name.trim());
        const nameCheck = validateName(slug);
        if (nameCheck.ok && (await hasMarker(join(root, slug)))) {
          return { allowed: true, count: 0, cap, reserved: false, releaseSlot: () => {} };
        }
        const markerCount = await countAgentProjectsToday(root, now());
        const decision = decideAgentCap(cap, markerCount + reserved);
        if (!decision.allowed) {
          return { ...decision, reserved: false, releaseSlot: () => {} };
        }
        reserved += 1;
        const releaseSlot = () => {
          reserved = Math.max(0, reserved - 1);
        };
        return { ...decision, reserved: true, releaseSlot };
      });
    },
  };
}
