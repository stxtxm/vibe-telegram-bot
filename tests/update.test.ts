import { describe, it, expect } from "vitest";
import { decideUpdate } from "../src/update.js";

describe("decideUpdate", () => {
  it("decides to update only when ahead-from-origin, clean and idle", () => {
    expect(decideUpdate({ enabled: true, busy: false, dirty: false, commitsBehind: 1 })).toBe("update");
    expect(decideUpdate({ enabled: true, busy: false, dirty: false, commitsBehind: 3 })).toBe("update");
  });

  it("skips when disabled", () => {
    expect(decideUpdate({ enabled: false, busy: false, dirty: false, commitsBehind: 5 })).toBe("disabled");
  });

  it("postpones while a prompt is running", () => {
    expect(decideUpdate({ enabled: true, busy: true, dirty: false, commitsBehind: 2 })).toBe("busy");
  });

  it("never clobbers a dirty working tree", () => {
    expect(decideUpdate({ enabled: true, busy: false, dirty: true, commitsBehind: 2 })).toBe("dirty-tree");
  });

  it("skips when already up to date", () => {
    expect(decideUpdate({ enabled: true, busy: false, dirty: false, commitsBehind: 0 })).toBe("up-to-date");
  });

  it("treats negative behind counts as up to date", () => {
    expect(decideUpdate({ enabled: true, busy: false, dirty: false, commitsBehind: -1 })).toBe("up-to-date");
  });
});
