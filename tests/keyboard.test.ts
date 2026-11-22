
// Mock config
vi.mock("../src/config.js", () => ({
  config: {
    telegram: { token: "mock-token", allowedUserId: 12345 },
    vibe: { projectDir: "/project" },
    server: { logLevel: "info" },
  },
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("grammy", () => {
  const mockKeyboard = vi.fn().mockImplementation(function () {
    return {
      text: vi.fn().mockReturnThis(),
      row: vi.fn().mockReturnThis(),
      resized: vi.fn().mockReturnThis(),
      persistent: vi.fn().mockReturnThis(),
    };
  });
  return {
    Keyboard: mockKeyboard,
    InlineKeyboard: vi.fn().mockImplementation(function () {
      return {
        text: vi.fn().mockReturnThis(),
        row: vi.fn().mockReturnThis(),
      };
    }),
  };
});

import { KeyboardManager, mapReplyKeyboardText, CONTEXT_LIMIT_CHARS } from "../src/bot/keyboard.js";
import { Keyboard } from "grammy";
import type { Bot, Context } from "grammy";

type MockFn = ReturnType<typeof vi.fn>;

interface MockBot {
  api: {
    sendMessage: MockFn;
    deleteMessage: MockFn;
  };
}

describe("KeyboardManager", () => {
  let bot: MockBot;
  let chatId: number;

  function makeKm(): KeyboardManager {
    return new KeyboardManager(bot as unknown as Bot<Context>, chatId);
  }

  function lastKeyboardTexts(): string[] {
    const results = (Keyboard as unknown as MockFn).mock.results;
    if (results.length === 0) return [];
    const inst = results[results.length - 1].value as { text: MockFn };
    return inst.text.mock.calls.map((c) => c[0] as string);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    bot = {
      api: {
        sendMessage: vi.fn().mockResolvedValue({ message_id: 42 }),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
      },
    };
    chatId = 12345;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should initialize with default state", () => {
    const km = makeKm();
    expect(km["state"]).toEqual({
      currentModel: "?",
      currentMode: "?",
      currentThinking: "off",
      contextChars: 0,
      contextMessages: 0,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      sessionCwd: "?",
    });
  });

  it("should update model, mode, thinking and context", () => {
    const km = makeKm();
    km.updateModel("glm-5.3-flash");
    km.updateMode("code");
    km.updateThinking("high");
    km.updateContext(12_000, 14);
    km.updateUsage(1500, 300, 0.025);
    km.updateCwd("/home/user/project");
    expect(km["state"].currentModel).toBe("glm-5.3-flash");
    expect(km["state"].currentMode).toBe("code");
    expect(km["state"].currentThinking).toBe("high");
    expect(km["state"].contextChars).toBe(12_000);
    expect(km["state"].contextMessages).toBe(14);
    expect(km["state"].inputTokens).toBe(1500);
    expect(km["state"].outputTokens).toBe(300);
    expect(km["state"].cost).toBe(0.025);
    expect(km["state"].sessionCwd).toBe("/home/user/project");
  });

  it("should build keyboard with live model and context labels", () => {
    const km = makeKm();
    km.updateModel("glm-5.3-flash");
    km.updateMode("code");
    km.updateThinking("high");
    km.updateContext(12_000, 14);

    km.buildKeyboard();
    expect(lastKeyboardTexts()).toEqual([
      "🧠 glm-5.3-flash",
      "📊 Ctx 6% · Usg 0%",
      "⚙️ code",
      "💭 high",
    ]);
  });

  it("should show zero context when no metrics yet", () => {
    const km = makeKm();
    km.updateModel("mistral-large");
    km.buildKeyboard();
    expect(lastKeyboardTexts()[1]).toBe("📊 Ctx 0% · Usg 0%");
  });

  it("should use the shared context limit constant", () => {
    expect(CONTEXT_LIMIT_CHARS).toBe(200_000);
  });

  it("mapReplyKeyboardText should route buttons by emoji prefix", () => {
    expect(mapReplyKeyboardText("🧠 glm-5.3-flash")).toBe("model");
    expect(mapReplyKeyboardText("🎯 Modèle")).toBe("model"); // legacy label
    expect(mapReplyKeyboardText("📊 12K / 200K (6%)")).toBe("context");
    expect(mapReplyKeyboardText("⚙️ code")).toBe("mode");
    expect(mapReplyKeyboardText("💭 high")).toBe("thinking");
    expect(mapReplyKeyboardText("📁 Fichiers")).toBeNull(); // files button removed
    // Trim-tolerant
    expect(mapReplyKeyboardText("  🧠 glm-5.3-flash ")).toBe("model");
  });

  it("mapReplyKeyboardText should reject prompts and the sync marker", () => {
    expect(mapReplyKeyboardText("Salut Vibe, explique ce fichier")).toBeNull();
    expect(mapReplyKeyboardText("⌨️")).toBeNull();
    expect(mapReplyKeyboardText("")).toBeNull();
  });

  it("refreshKeyboard should send a debounced sync message and keep it until replaced", async () => {
    const km = makeKm();
    km.updateModel("glm-5.3-flash");
    km.updateContext(12_000, 14);

    km.refreshKeyboard();
    km.refreshKeyboard();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bot.api.sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(bot.api.sendMessage.mock.calls[0][0]).toBe(12345);
    expect(bot.api.sendMessage.mock.calls[0][1]).toBe("⌨️");
    expect(bot.api.sendMessage.mock.calls[0][2].reply_markup).toBeDefined();
    expect(bot.api.sendMessage.mock.calls[0][2].disable_notification).toBe(true);

    // No auto-delete timer: marker stays until replaced (avoids keyboard disappearing).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bot.api.deleteMessage).not.toHaveBeenCalled();

    // Next sync replaces the previous marker.
    bot.api.sendMessage.mockResolvedValue({ message_id: 43 });
    km.updateModel("glm-5.4");
    km.refreshKeyboard();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
    expect(bot.api.deleteMessage).toHaveBeenCalledWith(12345, 42);
  });

  it("refreshKeyboard should skip when labels are unchanged", async () => {
    const km = makeKm();
    km.updateModel("glm-5.3-flash");

    km.refreshKeyboard();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);

    km.refreshKeyboard(); // same labels, no change
    await vi.advanceTimersByTimeAsync(2_000);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("absorbKeyboard should suppress redundant sync after an attached send", () => {
    const km = makeKm();
    km.updateModel("mistral-large");
    km.absorbKeyboard(); // /start or /help attached the fresh keyboard
    km.refreshKeyboard();
    vi.advanceTimersByTime(5_000);
    expect(bot.api.sendMessage).not.toHaveBeenCalled();
  });

  it("flushKeyboard should cancel a pending sync", () => {
    const km = makeKm();
    km.updateModel("mistral-large");
    km.refreshKeyboard();
    km.flushKeyboard();
    vi.advanceTimersByTime(5_000);
    expect(bot.api.sendMessage).not.toHaveBeenCalled();
  });

  it("should handle send error gracefully", async () => {
    bot.api.sendMessage = vi.fn().mockRejectedValue(new Error("API error"));
    const km = makeKm();
    km.updateModel("mistral-large");
    km.refreshKeyboard();
    await vi.advanceTimersByTimeAsync(2_000);
    // No throw propagates from the debounce callback
  });
});
