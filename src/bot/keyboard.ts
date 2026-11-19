import { Keyboard, type Bot, type Context } from "grammy";
import { logger } from "../utils/logger.js";

const UPDATE_DEBOUNCE_MS = 2_000;
const MIN_REFRESH_INTERVAL_MS = 10_000;
const EPHEMERAL_DELETE_MS = 3_000;

// Assumed context window when vibe-acp does not report one.
export const CONTEXT_LIMIT_CHARS = 200_000;

export type ReplyKeyboardAction = "model" | "mode" | "thinking" | "files" | "context";

// Buttons carry live values (current model, context usage, mode, thinking) so
// the persistent keyboard doubles as a status display, opencode-telegram-bot
// style. Presses are matched by emoji prefix, not exact text.
const ACTION_PREFIXES: [string, ReplyKeyboardAction][] = [
  ["🧠", "model"],
  ["🎯", "model"], // legacy static label
  ["📊", "context"],
  ["⚙", "mode"],
  ["💭", "thinking"],
  ["📁", "files"],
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
  }

  private formatTokenCount(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
    return String(n);
  }

  private contextLabel(): string {
    const pct = Math.round((this.state.contextChars / CONTEXT_LIMIT_CHARS) * 100);
    return `📊 ${this.formatTokenCount(this.state.contextChars)} / ${this.formatTokenCount(CONTEXT_LIMIT_CHARS)} (${pct}%)`;
  }

  private labelsSignature(): string {
    const s = this.state;
    return JSON.stringify([
      `🧠 ${s.currentModel}`,
      this.contextLabel(),
      `⚙️ ${s.currentMode}`,
      `💭 ${s.currentThinking}`,
      "📁 Fichiers",
    ]);
  }

  getKeyboard(): Keyboard {
    const s = this.state;
    const kb = new Keyboard();
    kb.text(`🧠 ${s.currentModel}`).text(this.contextLabel()).row();
    kb.text(`⚙️ ${s.currentMode}`).text(`💭 ${s.currentThinking}`).row();
    kb.text("📁 Fichiers").row();
    return kb.resized().persistent();
  }

  buildKeyboard(): Keyboard {
    return this.getKeyboard();
  }

  /** Schedule a self-deleting keyboard-sync message so live values reach the
   * persistent keyboard without waiting for the next reply. Skipped when the
   * labels were already sent (attach or previous sync) or refreshed recently. */
  refreshKeyboard(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const signature = this.labelsSignature();
      if (signature === this.lastSentLabels) return;
      if (Date.now() - this.lastRefreshAt < MIN_REFRESH_INTERVAL_MS) return;
      this.lastRefreshAt = Date.now();
      this.lastSentLabels = signature;
      void this.sendKeyboardUpdate();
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
      const msg = await this.bot.api.sendMessage(this.chatId, "⌨️", {
        reply_markup: this.getKeyboard(),
        disable_notification: true,
      });
      // The reply keyboard persists after deletion; the marker is only there
      // to push the new labels to the client.
      setTimeout(() => {
        this.bot.api.deleteMessage(this.chatId, msg.message_id).catch(() => {});
      }, EPHEMERAL_DELETE_MS);
    } catch (e) {
      logger.warn("[Keyboard] Failed to sync keyboard:", e);
    }
  }
}
