import assert from "assert/strict";
import { test } from "node:test";
import { readRestartParams, writeRestartParams, type RestartOutcome } from "./restart-params.ts";

const STARTED: RestartOutcome = {
  agentId: "agent-1",
  workspaceTitle: "Demo Orchestrator",
  projectName: "Demo",
  notices: ["First notice.", "Second notice."],
  shared: false,
};

test("restart params round-trip: two notices in order, shared false", () => {
  const params = writeRestartParams(STARTED);
  assert.deepEqual(params, {
    agentId: "agent-1",
    workspaceTitle: "Demo Orchestrator",
    projectName: "Demo",
    notices: '["First notice.","Second notice."]',
    shared: "false",
  });
  assert.deepEqual(readRestartParams(params), STARTED);
});

test("a shared restart round-trips as shared true", () => {
  const joined: RestartOutcome = { ...STARTED, agentId: "agent-2", notices: [], shared: true };
  const params = writeRestartParams(joined);
  assert.equal(params.shared, "true");
  assert.deepEqual(readRestartParams(params), joined);
});

test("an unparsable notices string reads back as no notices, with the rest intact", () => {
  const outcome = readRestartParams({ ...writeRestartParams(STARTED), notices: "not json" });
  assert.deepEqual(outcome, { ...STARTED, notices: [] });
});

test("a missing agentId reads back as no result", () => {
  assert.equal(readRestartParams({ workspaceTitle: "Demo Orchestrator", projectName: "Demo", notices: "[]", shared: "false" }), null);
  assert.equal(readRestartParams({}), null);
});
