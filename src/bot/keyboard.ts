import { Keyboard, type Bot, type Context } from "grammy";
import { logger } from "../utils/logger.js";

const UPDATE_DEBOUNCE_MS = 1_500;
const MIN_REFRESH_INTERVAL_MS = 3_000;

// Assumed context window when vibe-acp does not report one.
export const CONTEXT_LIMIT_CHARS = 200_000;

export type ReplyKeyboardAction = "model" | "mode" | "thinking" | "context";

// Buttons carry live values (current model, context usage, mode, thinking) so
// the persistent keyboard doubles as a status display, opencode-telegram-bot
// style. Presses are matched by emoji prefix, not exact text.
const ACTION_PREFIXES: [string, ReplyKeyboardAction][] = [
  ["🧠", "model"],
  ["🎯", "model"], // legacy static label
  ["📊", "context"],
  ["⚙", "mode"],
  ["💭", "thinking"],
];

/** Map raw message text to a reply-keyboard action (prefix match). */
export function mapReplyKeyboardText(text: string): ReplyKeyboardAction | null {
  const t = text.trim();
  if (!t || t.startsWith("⌨")) return null; // ephemeral keyboard-sync marker
  for (const [prefix, action] of ACTION_PREFIXES) {
    if (t.startsWith(prefix)) return action;
  }
  return null;
}

export interface KeyboardState {
  currentModel: string;
  currentMode: string;
  currentThinking: string;
  contextChars: number;
  contextMessages: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  sessionCwd: string;
}

export class KeyboardManager {
  private bot: Bot<Context>;
  private chatId: number;
  private state: KeyboardState;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSentLabels: string | null = null;
  private lastRefreshAt = 0;
  private lastSyncMessageId: number | null = null;

  constructor(bot: Bot<Context>, chatId: number) {
    this.bot = bot;
    this.chatId = chatId;
    this.state = {
      currentModel: "?",
      currentMode: "?",
      currentThinking: "off",
      contextChars: 0,
      contextMessages: 0,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      sessionCwd: "?",
    };
  }

  updateModel(model: string): void {
    this.state.currentModel = model;
  }

  updateMode(mode: string): void {
    this.state.currentMode = mode;
  }

  updateThinking(thinking: string): void {
    this.state.currentThinking = thinking;
  }

  updateContext(contextChars: number, contextMessages: number): void {
    this.state.contextChars = contextChars;
    this.state.contextMessages = contextMessages;
  }

  updateUsage(inputTokens: number, outputTokens: number, cost: number): void {
    this.state.inputTokens = inputTokens;
    this.state.outputTokens = outputTokens;
    this.state.cost = cost;
  }

  updateCwd(cwd: string): void {
    this.state.sessionCwd = cwd;
  }

  /** Called when a message is sent with the freshly built keyboard attached:
   * Telegram already shows these labels, so a standalone refresh is redundant. */
  absorbKeyboard(): void {
    this.lastSentLabels = this.labelsSignature();
    if (this.lastSyncMessageId !== null) {
      const prevId = this.lastSyncMessageId;
      this.lastSyncMessageId = null;
      this.bot.api.deleteMessage(this.chatId, prevId).catch(() => {});
    }
  }

  private formatTokenCount(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
    return String(n);
  }

  private contextLabel(): string {
    const ctxPct = Math.min(100, Math.round((this.state.contextChars / CONTEXT_LIMIT_CHARS) * 100));
    const totalTokens = this.state.inputTokens + this.state.outputTokens;
    const usgPct = Math.min(100, Math.round((totalTokens / CONTEXT_LIMIT_CHARS) * 100));
    return `📊 Ctx ${ctxPct}% · Usg ${usgPct}%`;
  }

  get contextPercent(): number {
    return Math.min(100, Math.round((this.state.contextChars / CONTEXT_LIMIT_CHARS) * 100));
  }

  get usagePercent(): number {
    const total = this.state.inputTokens + this.state.outputTokens;
    return Math.min(100, Math.round((total / CONTEXT_LIMIT_CHARS) * 100));
  }

  private labelsSignature(): string {
    const s = this.state;
    return JSON.stringify([
      `🧠 ${s.currentModel}`,
      this.contextLabel(),
      `⚙️ ${s.currentMode}`,
      `💭 ${s.currentThinking}`,
    ]);
  }

  getKeyboard(): Keyboard {
    const s = this.state;
    const kb = new Keyboard();
    kb.text(`🧠 ${s.currentModel}`).text(this.contextLabel()).row();
    kb.text(`⚙️ ${s.currentMode}`).text(`💭 ${s.currentThinking}`).row();
    return kb.resized().persistent();
  }

  buildKeyboard(): Keyboard {
    return this.getKeyboard();
  }

  /** Schedule a self-deleting keyboard-sync message so live values reach the
   * persistent keyboard without waiting for the next reply. Skipped when the
   * labels were already sent (attach or previous sync) or refreshed recently. */
  refreshKeyboard(): void {
    // Don't reset a pending debounce - continuous streaming would starve updates.
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const signature = this.labelsSignature();
      if (signature === this.lastSentLabels) return;
      const now = Date.now();
      if (this.lastRefreshAt > 0 && now - this.lastRefreshAt < MIN_REFRESH_INTERVAL_MS) {
        // Retry after the remaining interval so the update isn't lost.
        const wait = MIN_REFRESH_INTERVAL_MS - (now - this.lastRefreshAt);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          this.refreshKeyboard();
        }, wait);
        return;
      }
      this.lastRefreshAt = now;
      const prevLabels = this.lastSentLabels;
      this.lastSentLabels = signature;
      void this.sendKeyboardUpdate().catch(() => {
        // Allow retry on next refresh if send failed
        if (this.lastSentLabels === signature) this.lastSentLabels = prevLabels;
      });
    }, UPDATE_DEBOUNCE_MS);
  }

  flushKeyboard(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async sendKeyboardUpdate(): Promise<void> {
    try {
      const prevId = this.lastSyncMessageId;
      const msg = await this.bot.api.sendMessage(this.chatId, "⌨️", {
        reply_markup: this.getKeyboard(),
        disable_notification: true,
      });
      this.lastSyncMessageId = msg.message_id;
      // Delete the previous sync marker (keep only the latest keyboard-bearing message).
      if (prevId !== null) {
        this.bot.api.deleteMessage(this.chatId, prevId).catch(() => {});
      }
      // Keep the latest marker until replaced to avoid keyboard disappearing on
      // clients that drop the reply keyboard when the carrier message is deleted.
    } catch (e) {
      logger.warn("[Keyboard] Failed to sync keyboard:", e);
      throw e;
    }
  }
}
