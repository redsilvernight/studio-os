import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { preserveInstallMemory } from "./installer-memory.mjs";

// In-memory `reg`: the real registry is never touched.
function fakeReg(value) {
  const state = { value };
  const reg = (verb, target, file) => {
    if (verb === "export") {
      if (state.value === undefined) return { status: 1 };
      writeFileSync(file, state.value, "utf16le");
    } else if (verb === "delete") state.value = undefined;
    else if (verb === "import") state.value = "restored";
    return { status: 0 };
  };
  return { state, reg };
}

function after(before) {
  const { state, reg } = fakeReg(before);
  const restore = preserveInstallMemory("Studio OS", "App", reg);
  state.value = "C:\\Temp\\studio-install-test-new\\Programs\\App";
  restore();
  return state.value;
}

test("a test install leaves no remembered folder behind", () => {
  assert.equal(after(undefined), undefined);
});

test("a folder remembered for a real install comes back", () => {
  assert.equal(after("C:\\Apps\\App"), "restored");
});

test("a folder left by an earlier test run is dropped", () => {
  assert.equal(after("C:\\Temp\\studio-install-test-old\\Programs\\App"), undefined);
});
