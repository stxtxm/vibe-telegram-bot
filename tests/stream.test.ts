import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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

vi.mock("grammy", () => ({
  Bot: vi.fn(),
  InlineKeyboard: vi.fn().mockImplementation(function () {
    return {
      text: vi.fn().mockReturnThis(),
      row: vi.fn().mockReturnThis(),
    };
  }),
}));

import { ResponseStreamer, splitMessage, escapeHtml, escapeMarkdown } from "../src/bot/stream.js";
import type { Bot, Context } from "grammy";

type MockFn = ReturnType<typeof vi.fn>;

interface MockBot {
  api: {
    sendMessage: MockFn;
    editMessageText: MockFn;
    deleteMessage: MockFn;
  };
}

// Tool entries are sent through the streamer's task queue, so give the
// queued promises enough microtask turns to run before asserting.
async function flushQueue(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("ResponseStreamer", () => {
  let bot: MockBot;
  let chatId: number;
  let streamer: ResponseStreamer;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    bot = {
      api: {
        sendMessage: vi.fn().mockResolvedValue({ message_id: 100 }),
        editMessageText: vi.fn().mockResolvedValue(undefined),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
      },
    };
    chatId = 12345;
    streamer = new ResponseStreamer(bot as unknown as Bot<Context>, chatId);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should start and send initial message", async () => {
    const msgId = await streamer.start(1);
    expect(msgId).toBe(100);
    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      chatId,
      "⏳ En cours…",
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    expect(streamer.isActive).toBe(true);
    expect(streamer.generation).toBe(1);
  });

  it("should start with reply to message", async () => {
    await streamer.start(1, 42);
    expect(bot.api.sendMessage).toHaveBeenCalledWith(
      chatId,
      "⏳ En cours…",
      expect.objectContaining({ reply_to_message_id: 42 }),
    );
  });

  it("should handle send error gracefully", async () => {
    bot.api.sendMessage = vi.fn().mockRejectedValue(new Error("API error"));
    const msgId = await streamer.start(1);
    expect(msgId).toBe(0);
  });

  it("should accumulate response text without sending", async () => {
    await streamer.start(1);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    streamer.appendResponse("Hello ");
    streamer.appendResponse("world");
    expect(streamer["state"]?.accumulatedText).toBe("Hello world");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("should accumulate thinking text", async () => {
    await streamer.start(1);
    streamer.appendThinking("Step 1: ");
    streamer.appendThinking("Step 2: ");
    expect(streamer["state"]?.thinkingRendered).toBe("Step 1: Step 2: ");
    expect(streamer["state"]?.hasShownThinking).toBe(true);
  });

  it("should render thinking as a live blockquote in the progress message", async () => {
    await streamer.start(1);
    streamer.appendThinking("Step 1 ");
    streamer.appendThinking("Step 2 ");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    const call = bot.api.editMessageText.mock.calls.find((c: unknown[]) => c[1] === 100);
    expect(call).toBeDefined();
    expect(call[2]).toContain("💭");
    expect(call[2]).toContain("Step 1 Step 2");
    expect(call[2]).toContain("<blockquote expandable>");
    expect(call[3]?.parse_mode).toBe("HTML");
  });

  it("should update progress to a collapsed thinking indicator between flushes", async () => {
    await streamer.start(1);
    streamer.appendThinking("thinking...");
    await vi.advanceTimersByTimeAsync(1000);
    const call = bot.api.editMessageText.mock.calls.find((c: unknown[]) => c[1] === 100);
    expect(call).toBeDefined();
    expect(call[2]).toContain("💭");
  });

  it("should send tool entry immediately", async () => {
    await streamer.start(1);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    streamer.addToolEntry("📖", "read src/index.ts");
    await flushQueue();
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
    const call = bot.api.sendMessage.mock.calls[1];
    expect(call[0]).toBe(chatId);
    expect(call[1]).toBe("📖 <b>read</b> src/index.ts");
  });

  it("should accumulate multiple tool entries", async () => {
    await streamer.start(1);
    streamer.addToolEntry("📖", "read a.ts");
    streamer.addToolEntry("💻", "ls -la");
    await flushQueue();
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(3);
    expect(streamer["state"]?.toolEntries).toHaveLength(2);
  });

  it("should send response text at finalize only", async () => {
    await streamer.start(1);
    streamer.appendResponse("Full response content. ");
    streamer.appendResponse("Sent at the end only.");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    await streamer.finalize("", "5s");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
    const resp = bot.api.sendMessage.mock.calls[1];
    expect(resp[0]).toBe(chatId);
    expect(resp[1]).toBe("Full response content. Sent at the end only.");
    expect(resp[2]?.parse_mode).toBe("HTML");
  });

  it("should escape HTML in response at finalize", async () => {
    await streamer.start(1);
    streamer.appendResponse("<script>alert('xss')</script>");
    await streamer.finalize("", "5s");
    const resp = bot.api.sendMessage.mock.calls[1];
    expect(resp[1]).toBe("&lt;script&gt;alert('xss')&lt;/script&gt;");
    expect(resp[2]?.parse_mode).toBe("HTML");
  });

  it("should render markdown in the response at finalize", async () => {
    await streamer.start(1);
    streamer.appendResponse("Voici **le gras** et un `code`.");
    await streamer.finalize("", "5s");
    const resp = bot.api.sendMessage.mock.calls[1];
    expect(resp[1]).toBe("Voici <b>le gras</b> et un <code>code</code>.");
    expect(resp[2]?.parse_mode).toBe("HTML");
  });

  it("should render thinking first then response at finalize", async () => {
    await streamer.start(1);
    streamer.appendThinking("Step 1: thinking...");
    streamer.appendResponse("Final answer here.");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    await streamer.finalize("", "5s");
    const think = bot.api.editMessageText.mock.calls.find((c: unknown[]) => c[1] === 100 && String(c[2]).includes("💭"));
    expect(think).toBeDefined();
    const resp = bot.api.sendMessage.mock.calls[1];
    expect(resp[1]).toBe("Final answer here.");
  });

  it("should set usage data", async () => {
    await streamer.start(1);
    streamer.setUsage({ inputTokens: 100, outputTokens: 50, cost: 0.01 });
    expect(streamer.usage).toEqual({ inputTokens: 100, outputTokens: 50, cost: 0.01 });
  });

  it("should abort and cleanup", async () => {
    await streamer.start(1);
    streamer.appendResponse("Partial text");
    streamer.abort();
    expect(streamer.isActive).toBe(false);
    expect(streamer["state"]?.thinkingFlushTimer).toBeNull();
  });

  it("should cancel with accumulated text", async () => {
    await streamer.start(1);
    streamer.appendResponse("Partial response");
    await streamer.cancelWithAccumulated();
    expect(streamer.isActive).toBe(false);
  });

  it("should ignore appends after abort", async () => {
    await streamer.start(1);
    streamer.abort();
    streamer.appendResponse("Should not be stored");
    expect(streamer["state"]?.accumulatedText).toBe("");
  });

  it("should edit the progress message into a footer with cost", async () => {
    await streamer.start(1);
    streamer.setUsage({ inputTokens: 500, outputTokens: 100, cost: 0.05 });
    await streamer.finalize("", "5s");

    const footerCall = bot.api.editMessageText.mock.calls.find(
      (c: unknown[]) => c[0] === chatId && typeof c[2] === "string" && c[2].includes("💰")
    );
    expect(footerCall).toBeDefined();
    expect(footerCall[2]).toContain("$0.05");
    expect(footerCall[2]).toContain("500→100 tok");
  });

  it("should send footer without cost", async () => {
    streamer.start(1);
    streamer.setUsage({ inputTokens: 500, outputTokens: 100, cost: 0 });
    await streamer.finalize("", "5s");

    const footerCall = bot.api.editMessageText.mock.calls.find(
      (c: unknown[]) => c[0] === chatId && typeof c[2] === "string" && (c[2].includes("🕒") || c[2].includes("⏱"))
    );
    expect(footerCall).toBeDefined();
    expect(footerCall[2]).not.toContain("💰");
  });

  it("should not send anything on flushNow when no thinking", async () => {
    await streamer.start(1);
    await streamer.flushNow();
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("should flush pending thinking on flushNow", async () => {
    await streamer.start(1);
    streamer.appendThinking("Pending thought");
    await streamer.flushNow();
    const call = bot.api.editMessageText.mock.calls.find((c: unknown[]) => c[1] === 100);
    expect(call).toBeDefined();
    expect(call[2]).toContain("💭");
    expect(call[2]).toContain("Pending thought");
  });

  it("should send nothing after finalize when no response", async () => {
    await streamer.start(1);
    await streamer.finalize("", "5s");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("should split long response into multiple messages at finalize", async () => {
    await streamer.start(1);
    const longText = "a".repeat(5000);
    streamer.appendResponse(longText);
    await streamer.finalize("", "5s");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(3);
    const chunk1 = bot.api.sendMessage.mock.calls[1][1];
    const chunk2 = bot.api.sendMessage.mock.calls[2][1];
    expect(chunk1 + chunk2).toBe(longText);
  });

  it("should edit progress into the footer on finalize", async () => {
    await streamer.start(1);
    await streamer.finalize("", "5s");
    expect(bot.api.editMessageText).toHaveBeenCalledWith(chatId, 100, "✅ 🕒 5s");
  });

  it("should include the model in the footer", async () => {
    await streamer.start(1);
    await streamer.finalize("", "5s", { model: "glm-5-3-flash" });
    expect(bot.api.editMessageText).toHaveBeenCalledWith(
      chatId, 100, "✅ 🧠 glm-5-3-flash · 🕒 5s",
    );
  });

  it("should delete the progress message on abort", async () => {
    await streamer.start(1);
    streamer.abort();
    expect(bot.api.deleteMessage).toHaveBeenCalledWith(chatId, 100);
  });

  it("should fall back to ⏹️ Annulé when the progress message cannot be deleted", async () => {
    await streamer.start(1);
    bot.api.deleteMessage = vi.fn().mockRejectedValue(new Error("message can't be deleted"));
    streamer.abort();
    await Promise.resolve();
    await Promise.resolve();
    expect(bot.api.editMessageText).toHaveBeenCalledWith(chatId, 100, "⏹️ Annulé");
  });
});

describe("splitMessage", () => {
  it("should return single chunk for short messages", () => {
    expect(splitMessage("Hello world", 4096)).toEqual(["Hello world"]);
  });

  it("should split messages over max length", () => {
    const long = "a".repeat(5000);
    const result = splitMessage(long, 2000);
    expect(result).toHaveLength(3);
    expect(result[0]).toBe("a".repeat(2000));
    expect(result[1]).toBe("a".repeat(2000));
    expect(result[2]).toBe("a".repeat(1000));
  });

  it("should break at newline when possible", () => {
    const a = "x".repeat(3000);
    const b = "y".repeat(3000);
    const text = a + "\n" + b;
    const result = splitMessage(text, 4000);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(a + "\n");
    expect(result[1]).toBe(b);
  });
});

describe("escapeHtml", () => {
  it("should escape &, <, >", () => {
    expect(escapeHtml("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
  });
});

describe("escapeMarkdown", () => {
  it("should escape markdown special characters", () => {
    expect(escapeMarkdown("_*[]()~`>#+-=|{}.!")).toBe("\\_\\*\\[\\]\\(\\)\\~\\`\\>\\#\\+\\-\\=\\|\\{\\}\\.\\!");
  });
});
