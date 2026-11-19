import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/config.js", () => ({
  config: { vibe: { projectDir: "/default/project" } },
}));

// Keep persistence in-memory: tests must never write the real data/ directory.
vi.mock("node:fs", () => ({
  promises: {
    mkdir: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" })),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
  },
}));

import { SessionManager, type SessionState } from "../src/acp/session.js";
import type { AcpClient } from "../src/acp/client.js";
import { promises as fs } from "node:fs";

function createMockClient() {
  return {
    newSession: vi.fn(),
    loadSession: vi.fn(),
    setModel: vi.fn(),
    setMode: vi.fn(),
    setConfigOption: vi.fn(),
    closeSession: vi.fn(),
    listSessions: vi.fn(),
    sendPrompt: vi.fn(),
    setTitle: vi.fn(),
  };
}

const SAMPLE_NEW_SESSION_RESPONSE = {
  sessionId: "ses-12345678",
  models: {
    availableModels: [
      { modelId: "codestral-latest", name: "Codestral" },
      { modelId: "mistral-large-latest", name: "Mistral Large" },
    ],
    currentModelId: "codestral-latest",
  },
  modes: {
    availableModes: [
      { id: "architect", name: "Architect" },
      { id: "agent", name: "Agent" },
    ],
    currentModeId: "architect",
  },
  configOptions: [
    { id: "thinking", name: "Thinking", type: "select", category: "general", currentValue: "off", options: [] },
  ],
};

describe("SessionManager", () => {
  let client: ReturnType<typeof createMockClient>;
  let sm: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    client = createMockClient();
    sm = new SessionManager(client as unknown as AcpClient);
  });

  describe("createSession", () => {
    it("should call client.newSession and store the session", async () => {
      client.newSession.mockResolvedValue(SAMPLE_NEW_SESSION_RESPONSE);

      const sid = await sm.createSession("/project");

      expect(client.newSession).toHaveBeenCalledWith("/project");
      expect(sid).toBe("ses-12345678");
      expect(sm.currentSessionId).toBe("ses-12345678");

      const s = sm.getSession("ses-12345678");
      expect(s).toBeDefined();
      expect(s!.id).toBe("ses-12345678");
      expect(s!.cwd).toBe("/project");
      expect(s!.models!.currentModelId).toBe("codestral-latest");
      expect(s!.modes!.currentModeId).toBe("architect");
    });

    it("should throw on invalid response", async () => {
      client.newSession.mockResolvedValue({});
      await expect(sm.createSession("/project")).rejects.toThrow("Invalid response");
    });
  });

  describe("loadSession", () => {
    it("should call client.loadSession and update local state", async () => {
      client.loadSession.mockResolvedValue({
        models: { currentModelId: "mistral-large" },
        modes: { currentModeId: "agent" },
        configOptions: [{ id: "thinking", name: "Thinking", type: "select", currentValue: "high" }],
      });

      const sid = await sm.loadSession("ses-existing", "/project");

      expect(client.loadSession).toHaveBeenCalledWith("ses-existing", "/project");
      expect(sid).toBe("ses-existing");
      expect(sm.currentSessionId).toBe("ses-existing");

      const s = sm.getSession("ses-existing");
      expect(s).toBeDefined();
      expect(s!.id).toBe("ses-existing");
      expect(s!.cwd).toBe("/project");
      expect(s!.models!.currentModelId).toBe("mistral-large");
      expect(s!.modes!.currentModeId).toBe("agent");
    });

    it("should handle null response gracefully", async () => {
      client.loadSession.mockResolvedValue(null);

      const sid = await sm.loadSession("ses-existing", "/project");

      expect(sid).toBe("ses-existing");
      const s = sm.getSession("ses-existing");
      expect(s).toBeDefined();
      expect(s!.models).toBeUndefined();
    });
  });

  describe("setModel", () => {
    it("should update local state optimistically when response has no models", async () => {
      sm["sessions"].set("ses-1", {
        id: "ses-1", cwd: "/p",
        models: { availableModels: [{ modelId: "old", name: "Old" }], currentModelId: "old" },
        modes: { availableModes: [], currentModeId: "" },
      } as SessionState);
      sm.currentSessionId = "ses-1";

      client.setModel.mockResolvedValue({}); // Empty response — no models field

      await sm.setModel("ses-1", "mistral-large-latest");

      expect(client.setModel).toHaveBeenCalledWith("ses-1", "mistral-large-latest");
      const s = sm.getSession("ses-1");
      expect(s!.models!.currentModelId).toBe("mistral-large-latest");
    });

    it("should use models from response when present", async () => {
      sm["sessions"].set("ses-1", {
        id: "ses-1", cwd: "/p",
        models: { availableModels: [], currentModelId: "old" },
      } as SessionState);

      client.setModel.mockResolvedValue({
        models: { availableModels: [{ modelId: "new", name: "New" }], currentModelId: "new" },
      });

      await sm.setModel("ses-1", "new");

      const s = sm.getSession("ses-1");
      expect(s!.models!.availableModels).toHaveLength(1);
      expect(s!.models!.currentModelId).toBe("new");
    });

    it("should throw on null response (server refused)", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      client.setModel.mockResolvedValue(null);

      await expect(sm.setModel("ses-1", "unknown")).rejects.toThrow("refused");
    });

    it("should not crash if session not in local state", async () => {
      client.setModel.mockResolvedValue({});
      await sm.setModel("unknown-session", "x");
    });
  });

  describe("setMode", () => {
    it("should update local state optimistically when response has no modes", async () => {
      sm["sessions"].set("ses-1", {
        id: "ses-1", cwd: "/p",
        modes: { availableModes: [{ id: "old", name: "Old" }], currentModeId: "old" },
        models: { availableModels: [], currentModelId: "" },
      } as SessionState);
      sm.currentSessionId = "ses-1";

      client.setMode.mockResolvedValue({}); // Empty response — no modes field

      await sm.setMode("ses-1", "agent");

      expect(client.setMode).toHaveBeenCalledWith("ses-1", "agent");
      const s = sm.getSession("ses-1");
      expect(s!.modes!.currentModeId).toBe("agent");
    });

    it("should use modes from response when present", async () => {
      sm["sessions"].set("ses-1", {
        id: "ses-1", cwd: "/p",
        modes: { availableModes: [], currentModeId: "old" },
      } as SessionState);

      client.setMode.mockResolvedValue({
        modes: { availableModes: [{ id: "new", name: "New" }], currentModeId: "new" },
      });

      await sm.setMode("ses-1", "new");

      const s = sm.getSession("ses-1");
      expect(s!.modes!.availableModes).toHaveLength(1);
      expect(s!.modes!.currentModeId).toBe("new");
    });

    it("should throw on null response (server refused)", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      client.setMode.mockResolvedValue(null);

      await expect(sm.setMode("ses-1", "unknown")).rejects.toThrow("refused");
    });

    it("should not crash if session not in local state", async () => {
      client.setMode.mockResolvedValue({});
      await sm.setMode("unknown-session", "x");
    });

    it("should not crash if session has no modes property yet", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      client.setMode.mockResolvedValue({});
      await sm.setMode("ses-1", "agent");
      // Should not throw
    });
  });

  describe("setConfigOption", () => {
    it("should update from response configOptions", async () => {
      const initialOptions = [
        { id: "thinking", name: "Thinking", type: "select", category: "general", currentValue: "off", options: [] },
      ];
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p", configOptions: initialOptions } as SessionState);
      client.setConfigOption.mockResolvedValue({
        configOptions: [
          { id: "thinking", name: "Thinking", type: "select", category: "general", currentValue: "high", options: [] },
        ],
      });

      await sm.setConfigOption("ses-1", "thinking", "high");

      expect(client.setConfigOption).toHaveBeenCalledWith("ses-1", "thinking", "high");
      const s = sm.getSession("ses-1");
      expect(s!.configOptions![0].currentValue).toBe("high");
    });

    it("should throw on null response (server refused)", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      client.setConfigOption.mockResolvedValue(null);

      await expect(sm.setConfigOption("ses-1", "bad_option", "x")).rejects.toThrow("refused");
    });
  });

  describe("closeSession", () => {
    it("should call client.closeSession and remove local state", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      sm.currentSessionId = "ses-1";
      client.closeSession.mockResolvedValue({});

      await sm.closeSession("ses-1");

      expect(client.closeSession).toHaveBeenCalledWith("ses-1");
      expect(sm.getSession("ses-1")).toBeUndefined();
      expect(sm.currentSessionId).toBeNull();
    });

    it("should not clear currentSessionId if closing different session", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1" } as SessionState);
      sm["sessions"].set("ses-2", { id: "ses-2" } as SessionState);
      sm.currentSessionId = "ses-2";
      client.closeSession.mockResolvedValue({});

      await sm.closeSession("ses-1");

      expect(sm.currentSessionId).toBe("ses-2");
    });
  });

  describe("listSessions", () => {
    it("should return sessions from client and sync to local map", async () => {
      client.listSessions.mockResolvedValue({
        sessions: [
          { sessionId: "ses-1", cwd: "/a", title: "Session A" },
          { sessionId: "ses-2", cwd: "/b" },
        ],
      });

      const result = await sm.listSessions();

      expect(client.listSessions).toHaveBeenCalled();
      expect(result.sessions).toHaveLength(2);
      expect(sm.getSession("ses-1")).toBeDefined();
      expect(sm.getSession("ses-1")!.cwd).toBe("/a");
      expect(sm.getSession("ses-2")).toBeDefined();
    });

    it("should not overwrite existing local sessions", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/local" } as SessionState);
      client.listSessions.mockResolvedValue({
        sessions: [{ sessionId: "ses-1", cwd: "/remote", title: "Remote" }],
      });

      await sm.listSessions();

      expect(sm.getSession("ses-1")!.cwd).toBe("/local");
    });
  });

  describe("setTitle", () => {
    it("should call client.setTitle and update local title", async () => {
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      client.setTitle.mockResolvedValue({});

      await sm.setTitle("ses-1", "New Title");

      expect(client.setTitle).toHaveBeenCalledWith("ses-1", "New Title");
      const s = sm.getSession("ses-1");
      expect(s!.title).toBe("New Title");
    });
  });

  describe("sendPrompt", () => {
    it("should delegate to client.sendPrompt", async () => {
      client.sendPrompt.mockResolvedValue({});
      await sm.sendPrompt("ses-1", "Hello");
      expect(client.sendPrompt).toHaveBeenCalledWith("ses-1", "Hello");
    });
  });

  describe("current", () => {
    it("should return current session or undefined", () => {
      expect(sm.current).toBeUndefined();
      sm["sessions"].set("ses-1", { id: "ses-1", cwd: "/p" } as SessionState);
      sm.currentSessionId = "ses-1";
      expect(sm.current).toBeDefined();
      expect(sm.current!.id).toBe("ses-1");
    });
  });

  describe("session persistence", () => {
    const noent = (): NodeJS.ErrnoException =>
      Object.assign(new Error("not found"), { code: "ENOENT" });
    const mockMkdir = fs.mkdir as unknown as ReturnType<typeof vi.fn>;
    const mockReadFile = fs.readFile as unknown as ReturnType<typeof vi.fn>;
    const mockWriteFile = fs.writeFile as unknown as ReturnType<typeof vi.fn>;
    const mockRename = fs.rename as unknown as ReturnType<typeof vi.fn>;

    // Play back the last captured write so sequential reads see earlier writes,
    // as the real filesystem would.
    beforeEach(() => {
      mockMkdir.mockResolvedValue(undefined);
      mockWriteFile.mockResolvedValue(undefined);
      mockRename.mockResolvedValue(undefined);
      mockReadFile.mockReset();
      mockReadFile.mockImplementation(async (p: string) => {
        if (String(p).endsWith("session-history.json")) {
          const writes = historyWrites();
          const last = writes[writes.length - 1];
          if (last) return last[1] as string;
        }
        throw noent();
      });
    });

    function historyWrites(): string[][] {
      const calls = (fs.writeFile as unknown as ReturnType<typeof vi.fn>).mock.calls as string[][];
      return calls.filter((c) => String(c[0]).includes("session-history"));
    }

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    async function createTestSession(sessionId: string, cwd: string): Promise<void> {
      client.newSession.mockResolvedValue({ ...SAMPLE_NEW_SESSION_RESPONSE, sessionId });
      await sm.createSession(cwd);
      await flush(); // history recording is fire-and-forget from the id setter
    }

    it("should record session history newest-first across creations", async () => {
      await createTestSession("ses-A", "/project-a");
      await createTestSession("ses-B", "/project-b");

      const writes = historyWrites();
      expect(writes.length).toBe(2);
      const last = JSON.parse(writes[writes.length - 1][1] as string);
      expect(last[0]).toMatchObject({ sessionId: "ses-B", cwd: "/project-b" });
      expect(last.some((e: { sessionId?: string }) => e.sessionId === "ses-A")).toBe(true);
    });

    it("should write last-session.json atomically (tmp + rename)", async () => {
      const mockRenameLocal = fs.rename as unknown as ReturnType<typeof vi.fn>;
      await createTestSession("ses-A", "/project-a");

      expect(mockWriteFile).toHaveBeenCalledWith(
        expect.stringContaining("last-session.json.tmp"),
        expect.any(String),
      );
      expect(mockRenameLocal).toHaveBeenCalledWith(
        expect.stringContaining("last-session.json.tmp"),
        expect.stringContaining("last-session.json"),
      );
    });

    it("loadSessionHistory should return [] on unreadable file", async () => {
      mockReadFile.mockReset();
      mockReadFile.mockRejectedValue(new Error("corrupt"));
      expect(await sm.loadSessionHistory()).toEqual([]);
    });

    it("loadSessionHistory should filter invalid entries", async () => {
      mockReadFile.mockReset();
      mockReadFile.mockResolvedValue(
        JSON.stringify([{ sessionId: "ses-A" }, { nope: true }, "junk"]),
      );
      const history = await sm.loadSessionHistory();
      expect(history).toEqual([{ sessionId: "ses-A" }]);
    });

    it("loadLastSession should return null and not crash on unreadable file", async () => {
      mockReadFile.mockReset();
      mockReadFile.mockRejectedValue(new Error("EACCES denied"));
      expect(await sm.loadLastSession()).toBeNull();
    });
  });
});
