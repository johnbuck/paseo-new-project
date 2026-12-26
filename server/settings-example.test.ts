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

test("the example prompt renders every placeholder it uses and keeps its custom section", async () => {
  const values = settingsSchema.parse((await loadExample()).values);
  // The example carries its own "## Git remote" section, which lets the
  // orchestrator push to the project's private Gitea repository. The built-in
  // {{remote}} section leaves every push to the operator, so the two never
  // share a template.
  assert.ok(!values.promptTemplate.includes("{{remote}}"), "the example has no {{remote}} beside its own remote section");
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
  assert.doesNotMatch(prompt, /## Remote/);
  assert.ok(prompt.indexOf("## Provenance") < prompt.indexOf("## Project goal"));
  assert.ok(
    prompt.indexOf("## House rules") < prompt.indexOf("## Leak guard") &&
      prompt.indexOf("## Leak guard") < prompt.indexOf("## Git remote") &&
      prompt.indexOf("## Git remote") < prompt.indexOf("## Sub-agents") &&
      prompt.indexOf("## Sub-agents") < prompt.indexOf("## Provenance"),
    "the example places its Git remote section between its leak guard section and its sub-agent rules",
  );
  assert.match(prompt, /## Git remote\n\nIf `origin` points at the operator's Gitea/);
  assert.match(prompt, /every push except to the project's own private Gitea repository to the operator\./);

  const remote = orchestratorPrompt({
    builderProfile: values.builderProfile,
    leakguard: true,
    remote: "gitea",
    template: values.promptTemplate,
    leakguardTemplate: values.leakguardPromptTemplate,
    goal: "ship it",
    goalSource: "agent",
    requestedByAgentId: "agent-77",
  });
  assert.doesNotMatch(remote, /\{\{\w+\}\}/);
  // A configured host adds nothing: the example has no {{remote}} to fill,
  // so its own remote section is never contradicted by the built-in one.
  assert.doesNotMatch(remote, /^## Remote$/m);
  assert.equal(remote, prompt);
});
