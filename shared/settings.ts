import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const settingsSchema = z.object({
  root: z.string().min(1).default("~/Projects"),
  orchestratorProfile: z.string().min(1).default("BMAD Orchestrator"),
  builderProfile: z.string().min(1).default("BMAD Build"),
  bmadTools: z.string().min(1).default("claude-code,opencode,pi,hermes"),
  agentToolEnabled: z.boolean().default(false),
  // Per-day cap on projects created through the agent tool, counted from the
  // resume markers under the root. 0 disables agent-created projects
  // entirely; the operator triggers are never capped.
  agentDailyCap: z.number().int().min(0).max(1000).default(3),
  // Capped at 24h: the escalation runs on setTimeout, which overflows past
  // ~2^31 ms and would fire immediately.
  escalationDelaySeconds: z.number().int().min(5).max(86400).default(120),
  // Arm the Unjangled Leakguard git hooks in every new repository right after
  // git init. Off by default: the guard is an optional machine install, and
  // provisioning fails at preflight when this is on and the binary is missing.
  leakguardEnabled: z.boolean().default(false),
  leakguardPath: z.string().min(1).default("~/.local/share/leakguard/current/bin/leakguard"),
  // Operator-edited orchestrator prompt. Empty means the built-in default, so
  // improvements to the default keep reaching anyone who has not customised.
  promptTemplate: z.string().max(50000).default(""),
  // Operator-edited leak guard section, inserted at {{leakguard}} while the
  // leak guard toggle is on. Empty means the built-in default.
  leakguardPromptTemplate: z.string().max(20000).default(""),
  gitHost: z.enum(["none", "gitea", "github"]).default("none"),
  giteaBase: z.string().default(""),
});

export type SettingsValues = z.output<typeof settingsSchema>;

export const settings = defineSettings({
  id: "pnp-settings",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});
