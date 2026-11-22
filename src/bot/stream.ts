import { type Bot, type Context, InlineKeyboard } from "grammy";
import { logger } from "../utils/logger.js";
import { markdownToTelegramHtml, escapeHtml } from "./render.js";

// Re-exported for callers/tests that only import from stream.js
export { escapeHtml };

const TEXT_LIMIT = 3_800;
const THINKING_DISPLAY_LIMIT = 3_400;
const THINKING_FLUSH_MS = 1_000;
const RESPONSE_FLUSH_MS = 1_200;
const RESPONSE_EDIT_LIMIT = 3_800;

interface UsageData {
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

interface ToolEntry {
  icon: string;
  label: string;
}

interface StreamState {
  chatId: number;
  generation: number;
  /** Single live message used as run header: "⏳ En cours…" grows into the
   *  thinking blockquote, and is finally edited into the stats footer. */
  progressMessageId: number | null;
  responseMessageId: number | null;
  thinkingRendered: string;
  toolEntries: ToolEntry[];
  toolMessageIds: number[];
  accumulatedText: string;
  hasShownThinking: boolean;
  thinkingFlushTimer: ReturnType<typeof setTimeout> | null;
  responseFlushTimer: ReturnType<typeof setTimeout> | null;
  lastSentLength: number;
  usage: UsageData | null;
  isActive: boolean;
}

export interface FinalizeOptions {
  model?: string;
  cancelled?: boolean;
  contextChars?: number;
  contextLimit?: number;
}

/** opencode-style token formatting: 1.2M / 12K / 42 */
export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

export class ResponseStreamer {
  private bot: Bot<Context>;
  private chatId: number;
  private state: StreamState | null = null;
  private taskQ: Promise<void> = Promise.resolve();
  contextChars = 0;

  constructor(bot: Bot<Context>, chatId: number) {
    this.bot = bot;
    this.chatId = chatId;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.taskQ.then(fn, fn);
    this.taskQ = p.then(() => {}, () => {});
    return p;
  }

  private stopKeyboard(): InlineKeyboard {
    return new InlineKeyboard().text("⏹️ Stop", `abort:${this.state?.generation ?? 0}`);
  }

  start(generation: number, replyToMessageId?: number): Promise<number> {
    this.state = {
      chatId: this.chatId,
      generation,
      progressMessageId: null,
      responseMessageId: null,
      thinkingRendered: "",
      toolEntries: [],
      toolMessageIds: [],
      accumulatedText: "",
      hasShownThinking: false,
      thinkingFlushTimer: null,
      responseFlushTimer: null,
      lastSentLength: 0,
      usage: null,
      isActive: true,
    };
    const extra: Record<string, unknown> = { reply_markup: this.stopKeyboard() };
    if (replyToMessageId) {
      extra.reply_to_message_id = replyToMessageId;
    }
    return this.sendProgressMessage(extra);
  }

  private async sendProgressMessage(extra: Record<string, unknown>): Promise<number> {
    try {
      const msg = await this.bot.api.sendMessage(this.chatId, "⏳ En cours…", extra as never);
      if (this.state) this.state.progressMessageId = msg.message_id;
      return msg.message_id;
    } catch (err) {
      logger.warn("[Stream] Failed to send progress message:", err);
      return 0;
    }
  }

  get isActive(): boolean {
    return this.state?.isActive ?? false;
  }

  get generation(): number {
    return this.state?.generation ?? 0;
  }

  get usage(): UsageData | null {
    return this.state?.usage ?? null;
  }

  get progressMessageId(): number | null {
    return this.state?.progressMessageId ?? null;
  }

  appendResponse(text: string): void {
    if (!this.state?.isActive) return;
    this.state.accumulatedText += text;
    this.scheduleResponseFlush();
  }

  appendThinking(text: string): void {
    if (!this.state?.isActive) return;
    this.state.hasShownThinking = true;
    this.state.thinkingRendered += text;
    this.scheduleThinkingFlush();
  }

  addToolEntry(icon: string, label: string): void {
    if (!this.state?.isActive) return;
    // Ephemeral one-liners (like opencode); deleted at finalize.
    this.state.toolEntries.push({ icon, label });
    const sp = label.indexOf(" ");
    const tool = sp > 0 ? label.slice(0, sp) : label;
    const rest = sp > 0 ? ` ${label.slice(sp + 1)}` : "";
    const text = `${icon} <b>${escapeHtml(tool)}</b>${escapeHtml(rest.slice(0, 300))}`;
    this.enqueue(async () => {
      if (!this.state?.isActive) return;
      try {
        const msg = await this.bot.api.sendMessage(this.chatId, text, { parse_mode: "HTML" } as never);
        this.state?.toolMessageIds.push(msg.message_id);
      } catch {
        try {
          const msg = await this.bot.api.sendMessage(this.chatId, text);
          this.state?.toolMessageIds.push(msg.message_id);
        } catch { /* ignore */ }
      }
    }).catch(() => {});
  }

  private scheduleThinkingFlush(): void {
    const s = this.state;
    if (!s) return;
    if (s.thinkingFlushTimer) {
      clearTimeout(s.thinkingFlushTimer);
    }
    s.thinkingFlushTimer = setTimeout(() => {
      if (this.state?.isActive) {
        this.flushThinking().catch(() => {});
      }
    }, THINKING_FLUSH_MS);
  }

  private scheduleResponseFlush(): void {
    const s = this.state;
    if (!s) return;
    if (s.responseFlushTimer) return; // already scheduled
    s.responseFlushTimer = setTimeout(() => {
      if (this.state?.isActive) {
        this.flushResponse().catch(() => {});
      }
    }, RESPONSE_FLUSH_MS);
  }

  /** Live thinking render inside the progress message: status header +
   *  collapsed expandable blockquote (Telegram collapses it by default). */
  private renderThinkingHtml(s: StreamState): string {
    const shown = s.thinkingRendered.slice(0, THINKING_DISPLAY_LIMIT);
    const more = s.thinkingRendered.length > THINKING_DISPLAY_LIMIT ? "\n…" : "";
    return `💭 <b>Réflexion</b>\n<blockquote expandable>${escapeHtml(shown + more)}</blockquote>`;
  }

  /** Live thinking render (must run OUTSIDE the task queue when finalize calls it). */
  private async renderThinkingNow(): Promise<void> {
    const s = this.state;
    if (!s) return;
    if (s.thinkingFlushTimer) s.thinkingFlushTimer = null; // timer fired or finalize path
    if (!s.hasShownThinking || s.thinkingRendered.trim() === "") return;

    if (s.progressMessageId) {
      try {
        // reply_markup re-attached on every edit, otherwise Telegram clears it
        await this.bot.api.editMessageText(s.chatId, s.progressMessageId, this.renderThinkingHtml(s), {
          parse_mode: "HTML",
          reply_markup: this.stopKeyboard(),
        } as never);
        return;
      } catch { /* fall through */ }
    }

    // No progress message to edit — escalate thinking as its own message
    const html = this.renderThinkingHtml(s);
    const mid = await this.sendHtml(html);
    if (mid && s.progressMessageId === null) {
      // becomes the live message until finalize
      s.progressMessageId = mid;
    }
  }

  private async flushThinking(): Promise<void> {
    return this.enqueue(() => this.renderThinkingNow());
  }

  private async flushResponse(): Promise<void> {
    return this.enqueue(async () => {
      const s = this.state;
      if (!s || !s.isActive) return;
      if (s.accumulatedText.length <= s.lastSentLength) {
        s.responseFlushTimer = null;
        return;
      }
      // Defer response streaming while thinking is still buffering (like opencode:
      // one message changes at a time so edits never race).
      if (s.hasShownThinking && s.thinkingFlushTimer) {
        s.responseFlushTimer = null;
        this.scheduleResponseFlush();
        return;
      }
      const display = s.accumulatedText.slice(0, RESPONSE_EDIT_LIMIT);
      const suffix = s.accumulatedText.length > RESPONSE_EDIT_LIMIT ? " …" : "";
      const html = markdownToTelegramHtml(display + suffix);
      try {
        if (s.responseMessageId) {
          await this.bot.api.editMessageText(s.chatId, s.responseMessageId, html, {
            parse_mode: "HTML",
          } as never);
        } else {
          const msg = await this.bot.api.sendMessage(s.chatId, html, { parse_mode: "HTML" } as never);
          s.responseMessageId = msg.message_id;
        }
        s.lastSentLength = Math.min(s.accumulatedText.length, RESPONSE_EDIT_LIMIT);
      } catch {
        try {
          if (!s.responseMessageId) {
            const msg = await this.bot.api.sendMessage(s.chatId, html);
            s.responseMessageId = msg.message_id;
            s.lastSentLength = Math.min(s.accumulatedText.length, RESPONSE_EDIT_LIMIT);
          }
        } catch { /* ignore */ }
      } finally {
        s.responseFlushTimer = null;
        if (s.accumulatedText.length > s.lastSentLength) {
          this.scheduleResponseFlush();
        }
      }
    });
  }

  setUsage(usage: UsageData): void {
    if (!this.state?.isActive) return;
    this.state.usage = usage;
  }

  async finalize(_toolSummary: string, duration: string, opts?: FinalizeOptions): Promise<void> {
    const s = this.state;
    if (!s) { logger.debug("[Stream] finalize: no state"); return; }
    logger.debug(`[Stream] finalize: acc=${s.accumulatedText.length} chars, thinking=${s.thinkingRendered.length}`);

    this.cancelTimers();
    this.cleanup();

    await this.enqueue(async () => {
      if (!this.state) return;
      logger.debug("[Stream] finalize: starting finalization");

      // Final thinking render (live message holds the full reasoning), removing stop keyboard.
      if (this.state.hasShownThinking && this.state.thinkingRendered.trim() !== "") {
        logger.debug("[Stream] finalize: rendering thinking");
        const html = this.renderThinkingHtml(this.state);
        if (this.state.progressMessageId) {
          try {
            await this.bot.api.editMessageText(this.chatId, this.state.progressMessageId, html, {
              parse_mode: "HTML",
            } as never);
            logger.debug("[Stream] finalize: thinking edited");
          } catch {
            await this.sendHtml(html);
          }
        } else {
          const mid = await this.sendHtml(html);
          if (mid) this.state.progressMessageId = mid;
        }
      } else if (this.state.progressMessageId) {
        // If there was a progress message without thinking, delete it or clear it
        try { await this.bot.api.deleteMessage(this.chatId, this.state.progressMessageId); } catch { /* ignore */ }
        this.state.progressMessageId = null;
      }

      // Flush all accumulated response - downwards streaming (responseMessageId at bottom)
      if (this.state.accumulatedText.length > 0) {
        logger.debug("[Stream] finalize: flushing response");
        const chunks = chunkText(this.state.accumulatedText, TEXT_LIMIT);
        if (this.state.responseMessageId) {
          // Already streaming downwards - edit final first chunk
          try {
            await this.bot.api.editMessageText(this.chatId, this.state.responseMessageId, markdownToTelegramHtml(chunks[0] ?? ""), { parse_mode: "HTML" } as never);
          } catch {
            try { await this.bot.api.editMessageText(this.chatId, this.state.responseMessageId, chunks[0] ?? ""); } catch { /* ignore */ }
          }
          for (let i = 1; i < chunks.length; i++) {
            await this.sendHtml(markdownToTelegramHtml(chunks[i] ?? ""));
          }
        } else {
          // No streaming yet - create response message(s) at bottom
          for (const chunk of chunks) {
            const mid = await this.sendHtml(markdownToTelegramHtml(chunk));
            if (!this.state.responseMessageId && mid) this.state.responseMessageId = mid;
          }
        }
      }

      // Ephemeral tool lines are deleted (like opencode): only model output remains
      for (const mid of this.state.toolMessageIds) {
        try { await this.bot.api.deleteMessage(this.chatId, mid); } catch { /* ignore */ }
      }
      this.state.toolMessageIds = [];

      // Footer sent as a separate clean status message at the bottom
      logger.debug("[Stream] finalize: sending footer");
      const footer = buildFooter(duration, this.state.usage, {
        ...opts,
        contextChars: opts?.contextChars ?? this.contextChars,
      });
      await this.sendHtml(footer);
      logger.debug("[Stream] finalize: finished");
    });
  }

  cancelWithAccumulated(): Promise<void> {
    return this.finalize("", "", { cancelled: true });
  }

  abort(): void {
    const s = this.state;
    if (!s) return;
    this.cancelTimers();
    if (s.progressMessageId) {
      this.bot.api.deleteMessage(this.chatId, s.progressMessageId).catch(() => {
        this.bot.api.editMessageText(s.chatId, s.progressMessageId as number, "⏹️ Annulé").catch(() => {});
      });
    }
    this.cleanup();
  }

  flushNow(): Promise<void> {
    if (!this.state) return Promise.resolve();
    this.cancelTimers();
    if (this.state.hasShownThinking) {
      return this.flushThinking();
    }
    return Promise.resolve();
  }

  private cancelTimers(): void {
    if (this.state?.thinkingFlushTimer) {
      clearTimeout(this.state.thinkingFlushTimer);
      this.state.thinkingFlushTimer = null;
    }
    if (this.state?.responseFlushTimer) {
      clearTimeout(this.state.responseFlushTimer);
      this.state.responseFlushTimer = null;
    }
  }

  private cleanup(): void {
    if (this.state) {
      this.state.isActive = false;
    }
  }

  private async sendHtml(text: string): Promise<number | null> {
    try {
      const msg = await this.bot.api.sendMessage(this.chatId, text, { parse_mode: "HTML" } as never);
      return msg.message_id;
    } catch {
      try {
        const msg = await this.bot.api.sendMessage(this.chatId, text);
        return msg.message_id;
      } catch { /* ignore */ }
    }
    return null;
  }
}

/** opencode-style run footer, edited into (or sent under) the run header. */
export function buildFooter(duration: string, usage: UsageData | null, opts?: FinalizeOptions): string {
  const prefix = opts?.cancelled ? "⏹️ Annulé" : "✅";
  const parts: string[] = [];
  if (opts?.model) parts.push(`🧠 ${opts.model}`);
  if (duration) parts.push(`🕒 ${duration}`);
  const limit = opts?.contextLimit ?? 200_000;
  if (usage) {
    const totalTokens = usage.inputTokens + usage.outputTokens;
    const usagePct = Math.min(100, Math.round((totalTokens / limit) * 100));
    parts.push(`📊 ${usagePct}% · ${formatTokenCount(usage.inputTokens)}→${formatTokenCount(usage.outputTokens)} tok`);
    if (usage.cost > 0) parts.push(`💰 $${usage.cost.toFixed(2)}`);
  }
  if (opts?.contextChars && opts.contextChars > 0) {
    const ctxPct = Math.min(100, Math.round((opts.contextChars / limit) * 100));
    parts.push(`📐 ${ctxPct}% ctx`);
  }
  return parts.length > 0 ? `${prefix} ${parts.join(" · ")}` : prefix;
}

export function chunkText(text: string, limit: number): string[] {
  if (!text) return [];
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (start + limit >= text.length) {
      chunks.push(text.slice(start));
      break;
    }
    const end = start + limit;
    const nl = text.lastIndexOf("\n", end);
    if (nl > start && end - nl < 1000) {
      chunks.push(text.slice(start, nl + 1));
      start = nl + 1;
    } else {
      chunks.push(text.slice(start, end));
      start = end;
    }
  }
  return chunks;
}

export function splitMessage(text: string, max = 4096): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (start + max >= text.length) {
      out.push(text.slice(start));
      break;
    }
    const end = start + max;
    const nl = text.lastIndexOf("\n", end);
    if (nl > start) {
      out.push(text.slice(start, nl + 1));
      start = nl + 1;
    } else {
      out.push(text.slice(start, end));
      start = end;
    }
  }
  return out;
}

export function escapeMarkdown(text: string): string {
  return text.replace(/[_*[\]()~`>#+=|{}.!\\-]/g, "\\$&");
}
