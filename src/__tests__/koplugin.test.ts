import { describe, it, expect } from "vitest";
import { execSync } from "node:child_process";

function hasLuajit(): boolean {
  try {
    execSync("command -v luajit", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("KOReader Plugin Automated Test Suite", () => {
  it("executes standalone Lua unit test suite with 100% pass rate", () => {
    if (!hasLuajit()) {
      console.warn("[koplugin.test] luajit not found in PATH — skipping Lua plugin suite");
      return;
    }
    const output = execSync("luajit integrations/koreader/wallaflare.koplugin/__tests__/test_plugin.lua", {
      encoding: "utf8"
    });
    expect(output).toContain("All KOReader plugin unit tests passed successfully!");
    expect(output).toContain("0 failed");
  }, 45000);
});
