import assert from "node:assert/strict";
import { test } from "node:test";
import { isMainPage } from "./app-page.mjs";

const ORIGIN = "http://tauri.localhost";

test("the hidden settings window is never taken for the application", () => {
  assert.equal(isMainPage(`${ORIGIN}/settings.html`, ORIGIN), false);
  assert.equal(isMainPage(`${ORIGIN}/`, ORIGIN), true);
  assert.equal(isMainPage(`${ORIGIN}/index.html#/bienvenue`, ORIGIN), true);
  assert.equal(isMainPage("about:blank", ORIGIN), false);
});
