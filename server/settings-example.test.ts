import assert from "assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { settingsSchema } from "../shared/settings.ts";
import { orchestratorPrompt } from "../shared/prompts.ts";

const EXAMPLE = join(dirname(fileURLToPath(import.meta.url)), "..", "examples", "pnp-settings.example.json");

async function loadExample(): Promise<{ version: number; values: Record<string, unknown> }> {
  return JSON.parse(await readFile(EXAMPLE, "utf8"));
}

test("the settings example is a valid settings document carrying every key", async () => {
  const doc = await loadExample();
  assert.equal(doc.version, 1);
  const parsed = settingsSchema.strict().parse(doc.values);
  assert.deepEqual(Object.keys(parsed).sort(), Object.keys(settingsSchema.shape).sort());
  assert.ok(parsed.promptTemplate.trim().length > 0, "the example shows a custom prompt");
  assert.ok(parsed.leakguardPromptTemplate.trim().length > 0, "the example shows a custom leak guard section");
});

test("the example prompt renders every placeholder and keeps its custom section", async () => {
  const values = settingsSchema.parse((await loadExample()).values);
  for (const placeholder of ["{{builderProfile}}", "{{leakguard}}", "{{provenance}}", "{{goal}}"]) {
    assert.ok(values.promptTemplate.includes(placeholder), `example uses ${placeholder}`);
  }
  const prompt = orchestratorPrompt({
    builderProfile: values.builderProfile,
    leakguard: true,
    template: values.promptTemplate,
    leakguardTemplate: values.leakguardPromptTemplate,
    goal: "ship it",
    goalSource: "agent",
    requestedByAgentId: "agent-77",
  });
  assert.doesNotMatch(prompt, /\{\{\w+\}\}/);
  assert.match(prompt, /named "BMAD Build"/);
  assert.match(prompt, /## House rules/);
  assert.match(prompt, /## Leak guard/);
  assert.ok(prompt.indexOf("## Provenance") < prompt.indexOf("## Project goal"));
});
