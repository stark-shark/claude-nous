import { describe, it, expect } from "vitest";
import { argVal, argValRest, KNOWN_FLAGS } from "../../src/lib/cli-args.js";

// A filesystem path is the one CLI value shape a forgotten shell quote silently
// corrupts: unquoted, the shell splits "C:\OneDrive - My Company\nous" into
// several argv tokens BEFORE Node ever sees them. Plain argVal (used for every
// other flag) takes only the first token, which is correct for those flags but
// would silently take just "C:\OneDrive" for a --dest path — writing a backup
// to the wrong place with no error. argValRest exists so --dest recovers the
// whole path regardless of the caller's quoting.
describe("argVal", () => {
  it("returns the single token after the flag", () => {
    expect(argVal(["node", "x", "--chunk", "3"], "--chunk")).toBe("3");
  });
  it("returns undefined when the flag is absent or trailing with no value", () => {
    expect(argVal(["node", "x"], "--chunk")).toBeUndefined();
    expect(argVal(["node", "x", "--chunk"], "--chunk")).toBeUndefined();
  });
});

describe("argValRest", () => {
  it("rejoins multiple tokens split by an unquoted space", () => {
    // Simulates: --dest C:\OneDrive - Midwest Industrial Supply, Inc\nous
    const argv = ["node", "x", "--backup", "--dest", "C:\\OneDrive", "-", "Midwest", "Industrial", "Supply,", "Inc\\nous"];
    expect(argValRest(argv, "--dest")).toBe("C:\\OneDrive - Midwest Industrial Supply, Inc\\nous");
  });

  it("returns a single token unchanged (no regression for the common case)", () => {
    expect(argValRest(["node", "x", "--dest", "D:\\Backups\\nous"], "--dest")).toBe("D:\\Backups\\nous");
  });

  it("stops rejoining at the next recognized flag rather than swallowing it", () => {
    const argv = ["node", "x", "--backup", "--dest", "flagged", "dir", "--scan"];
    expect(argValRest(argv, "--dest")).toBe("flagged dir");
  });

  it("stops at EVERY known flag, not just the one under test", () => {
    for (const flag of KNOWN_FLAGS) {
      if (flag === "--dest") continue;
      const argv = ["node", "x", "--dest", "some", "path", flag, "trailing"];
      expect(argValRest(argv, "--dest")).toBe("some path");
    }
  });

  it("returns undefined when the flag is absent or trailing with no value", () => {
    expect(argValRest(["node", "x"], "--dest")).toBeUndefined();
    expect(argValRest(["node", "x", "--dest"], "--dest")).toBeUndefined();
  });

  it("returns undefined rather than a stray flag when nothing separates them", () => {
    // --dest immediately followed by another flag: no path was actually given.
    expect(argValRest(["node", "x", "--dest", "--scan"], "--dest")).toBeUndefined();
  });
});
