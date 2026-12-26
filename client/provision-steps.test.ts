import assert from "assert/strict";
import { test } from "node:test";
import { STEP_ORDER } from "../server/resume.ts";
import { STEP_LIST } from "./provision-steps.ts";

test("the status screen lists preflight, then every provisioner step in run order", () => {
  assert.deepEqual(
    STEP_LIST.map((step) => step.id),
    ["preflight", ...STEP_ORDER],
  );
});
