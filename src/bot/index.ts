import { Bot, type Context, InlineKeyboard, InputFile } from "grammy";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { promises as fs } from 'node:fs';
import { dirname, basename, join, resolve as resolvePath } from 'node:path';
import { homedir } from 'node:os';
import type { AcpClient } from "../acp/client.js";
import { SessionManager } from "../acp/session.js";
import { TodoManager } from "../todo.js";
import {
  validateApiKey,
  startSignIn,
  pollAndExchange,
  saveApiKey,
} from "../acp/auth.js";

const MAX_PROMPT_RETRIES = 1;

// Patterns for API errors that should be retried
const RETRYABLE_ERRORS = [
  "PoolTimeout",
  "API error",
  "Network error",
  "Connection error",
  "incomplete chunked read",
  "peer closed connection",
  "chunked",
  "RPC -32603",
];

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { relative as relativePath } from 'node:path';
const execFileAsync = promisify(execFile);

// Branch of each cwd, cached (git rev-parse is not free; the pinned message
// renders often). null = not a git repo or detached HEAD.
const branchCache = new Map<string, string | null>();
async function cachedGitBranch(cwd: string): Promise<string | null> {
  const hit = branchCache.get(cwd);
  if (hit !== undefined) return hit;
  let branch: string | null = null;
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 5_000 });
    branch = stdout.trim() || null;
    if (branch === "HEAD") branch = null;
  } catch { /* not a git repo */ }
  branchCache.set(cwd, branch);
  return branch;
}

function relativeToCwd(cwd: string, file: string): string {
  if (!file) return "?";
  try {
    const rel = relativePath(cwd, file);
    return rel && !rel.startsWith("..") ? rel : basename(file);
  } catch {
    return basename(file);
  }
}

const TOOL_EMOJI: Record<string, string> = {
  read: "📖", write: "✍️", edit: "✏️", bash: "💻",
  grep: "🔍", search: "🔍", glob: "📁", file: "📄",
  task: "🤖", question: "❓", webfetch: "🌐", skill: "🎓",
  todoread: "📋", todowrite: "📝", apply_patch: "🩹",
};
import {
  buildModelMenu, buildModeMenu, buildThinkingMenu, buildSessionList, buildQuestionMenu,
  isModelSelect, isModeSelect, isThinkingSelect, isSessionSelect, isSessionPage, isMenuCancel, isFileAction, isQuestionSelect,
  parseModelData, parseModeData, parseThinkingData, parseSessionSelect, parseSessionPage, parseQuestionData,
  QUESTION_CUSTOM, QUESTION_SKIP,
} from "./menus.js";
import { KeyboardManager, mapReplyKeyboardText } from "./keyboard.js";
import { ResponseStreamer, formatTokenCount } from "./stream.js";

/** Live prompt-activity flag, read by the auto-updater before restarting the
 *  process (never restart mid-prompt). Safe module-scoped: the PID lock file
 *  guarantees a single instance. */
export const botRuntime = { busy: false };
import {
  parseFileAction,
  buildFileMenu,
  getFileContent,
  type FileAction,
} from "./files.js";
import { formatFileSize } from "../utils/fs.js";
import { PromptQueue, type QueuedPrompt } from "./queue.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Single in-flight ACP restart: concurrent /reauth, key-paste or auth-error
// retries share one restart instead of racing each other (and each reloading
// the session twice). Prompts wait for it before hitting the fresh ACP.
let acpRestartInFlight: Promise<boolean> | null = null;

function restartAcp(acpClient: AcpClient, sessionManager: SessionManager): Promise<boolean> {
  if (acpRestartInFlight) return acpRestartInFlight;
  acpRestartInFlight = doRestartAcp(acpClient, sessionManager).finally(() => {
    acpRestartInFlight = null;
  });
  return acpRestartInFlight;
}

async function doRestartAcp(acpClient: AcpClient, sessionManager: SessionManager): Promise<boolean> {
  const timeoutPromise = <T>(promise: Promise<T>, ms: number, desc: string): Promise<T> => {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timeout: ${desc}`)), ms))
    ]);
  };

  try {
    acpClient.stop(true);
    await sleep(1000);
    await timeoutPromise(acpClient.start(), 15_000, "acpClient.start()");
    
    // initialize is idempotent (skip if already done by disconnectHandler)
    try {
      await timeoutPromise(acpClient.initialize(), 15_000, "acpClient.initialize()");
    } catch (initErr) {
      logger.warn("[Bot] restartAcp initial initialize failed, waiting for reconnect:", initErr);
      // ACP crashed — wait for disconnectHandler auto-restart (max 12s)
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        await sleep(500);
        if (acpClient.isConnected()) break;
      }
      if (!acpClient.isConnected()) return false;
      try {
        await timeoutPromise(acpClient.initialize(), 10_000, "acpClient.initialize() retry");
      } catch {
        return false;
      }
    }
    // Reload session on the new ACP server with timeout
    const sid = sessionManager.currentSessionId;
    if (sid) {
      const cwd = sessionManager.current?.cwd || config.vibe.projectDir;
      try {
        // silent: session/load replays the whole history as notifications;
        // without it the replay floods the streamer with old tool calls.
        await timeoutPromise(sessionManager.loadSession(sid, cwd, { silent: true }), 10_000, "sessionManager.loadSession()");
      } catch {
        try {
          await timeoutPromise(sessionManager.createSession(cwd), 10_000, "sessionManager.createSession()");
        } catch (createErr) {
          logger.error("[Bot] restartAcp session creation failed:", createErr);
          return false;
        }
      }
    }
    return true;
  } catch (err) {
    logger.error("[Bot] restartAcp timed out or failed:", err);
    return false;
  }
}

export async function createBot(acpClient: AcpClient, sessionManager: SessionManager, todoManager?: TodoManager): Promise<Bot<Context>> {
  const bot = new Bot(config.telegram.token);

  // Single instance is enforced by the PID lock file, so module-scoped state
  // is safe: the auto-updater reads it before restarting the process
  // (it must not restart mid-prompt).
  let busy = false;
  let liveRefreshInterval: ReturnType<typeof setInterval> | null = null;
  // Prompts received while busy wait here instead of cancelling the running one
  const promptQueue = new PromptQueue();
  let lastPromptText: string | null = null;
  let lastPromptUpload: string | null = null;
  let progressChatId: number | null = null;
  let progressMessageId: number | null = null;
  let progressText = "";
  let toolCallMap = new Map<string, { name: string; kind: string; input?: Record<string, unknown> }>();
  let promptGeneration = 0;

  // Streaming state (Phase 1a/1b/2) — managed by ResponseStreamer
  const responseStreamer = new ResponseStreamer(bot, config.telegram.allowedUserId);
  let promptStartTime = 0;

  // Pinned status message (Phase 3a)
  let pinnedMessageId: number | null = null;
  let lastRenderedPinned: string | null = null;

  // Tool call tracking for pinned message (mutable references for handleAcpNotification)
  const changedFiles = new Map<string, { additions: number; deletions: number }>();
  const toolCountWrapper = { n: 0 };

  // Active question state
  let activeQuestion: { sessionId: string; qid: string; options: string[]; messageId: number | null; pollId?: string; awaitingCustom: boolean } | null = null;
  let questionSeq = 0;
  const QUESTION_SKIP_PHRASE = "Passe cette question et continue avec ton meilleur jugement.";

  bot.on("poll_answer", async (ctx) => {
    if (!activeQuestion || !activeQuestion.pollId || ctx.pollAnswer.poll_id !== activeQuestion.pollId) return;
    
    const optionIndex = ctx.pollAnswer.option_ids[0];
    if (optionIndex === undefined) return;

    logger.info(`[Question] Poll answer for ${activeQuestion.qid}: option ${optionIndex}`);
    
    const answerText = activeQuestion.options[optionIndex];
    if (answerText && activeQuestion.sessionId) {
      logger.info(`[Question] Answering ${activeQuestion.qid} via poll with "${answerText.slice(0, 80)}"`);
      acpClient.sendPrompt(activeQuestion.sessionId, answerText).catch((err) => {
        logger.error("[Question] Failed to send answer:", err);
      });
      activeQuestion = null;
    }
  });

  // Pending file upload state
  let pendingUpload: string | null = null;

  // Context metrics (from ACP stderr)
  let contextChars = 0;
  let contextMessages = 0;
  let lastUsagePaintAt = 0;

  // Flag to suppress streaming notifications during auto-compact
  let isCompacting = false;

  // Permission state
  let pendingPermission: { id: number; sessionId: string } | null = null;
  let permissionTimeout: ReturnType<typeof setTimeout> | null = null;

  function startTypingInterval(chatId: number): () => void {
    const interval = setInterval(() => {
      bot.api.sendChatAction(chatId, "typing").catch(() => {});
    }, 4000);
    bot.api.sendChatAction(chatId, "typing").catch(() => {});
    return () => clearInterval(interval);
  }

  /** Minimal Context shim so queued prompts reuse runPrompt's reply paths. */
  function jobContext(job: QueuedPrompt): Context {
    return {
      message: { text: job.text, message_id: job.messageId },
      chat: { id: job.chatId },
      reply: (text: string, extra?: Record<string, unknown>) =>
        bot.api.sendMessage(job.chatId, text, extra as never),
    } as unknown as Context;
  }

  async function startPrompt(job: QueuedPrompt, sid: string): Promise<void> {
    const generation = ++promptGeneration;
    busy = true;
    botRuntime.busy = true;
    lastPromptText = job.text;
    lastPromptUpload = job.upload ?? null;
    progressText = "";
    toolCallMap = new Map();
    changedFiles.clear();
    toolCountWrapper.n = 0;
    promptStartTime = Date.now();
    if (liveRefreshInterval) { clearInterval(liveRefreshInterval); liveRefreshInterval = null; }
    liveRefreshInterval = setInterval(() => {
      if (!busy) return;
      keyboardManager.updateContext(acpClient.contextChars, acpClient.contextMessages);
      keyboardManager.refreshKeyboard();
      const now = Date.now();
      if (now - lastUsagePaintAt > 2_000) { lastUsagePaintAt = now; void updatePinnedMessage(); }
    }, 2_000);
    await updatePinnedMessage();

    // Streaming message with an abort button
    progressMessageId = await responseStreamer.start(generation, job.messageId);
    progressChatId = job.chatId;
    const stopTyping = startTypingInterval(job.chatId);

    runPrompt(acpClient, jobContext(job), sid, generation, stopTyping, 0, job.upload ?? null).catch((err) => {
      logger.error("[Prompt] Background error:", err);
    });
  }

  async function drainQueue(): Promise<void> {
    if (busy) return;
    const next = promptQueue.dequeue();
    if (!next) return;
    const sid = sessionManager.currentSessionId;
    if (!sid) {
      await bot.api.sendMessage(next.chatId, "❌ Aucune session active — message en attente ignoré.").catch(() => {});
      return drainQueue();
    }
    logger.info(`[Queue] Starting queued prompt (${promptQueue.size} left)`);
    await startPrompt(next, sid);
  }

  async function abortCurrentPrompt(): Promise<{ aborted: boolean; cleared: number }> {
    const sid = sessionManager.currentSessionId;
    const wasBusy = busy;
    const cleared = promptQueue.clear();

    if (pendingPermission) {
      logger.info(`[Permission] Auto-rejected id=${pendingPermission.id} (abort)`);
      if (permissionTimeout) { clearTimeout(permissionTimeout); permissionTimeout = null; }
      acpClient.respondPermissionError(pendingPermission.id);
      pendingPermission = null;
    }

    if (wasBusy && sid) {
      logger.info("[Abort] Cancelling current prompt");
      // Invalidate the in-flight completion so it cannot finalize the stream
      promptGeneration++;
      acpClient.cancelPrompt(sid);
      responseStreamer.abort();
      if (liveRefreshInterval) { clearInterval(liveRefreshInterval); liveRefreshInterval = null; }
      busy = false;
      botRuntime.busy = false;
      progressChatId = null;
      progressMessageId = null;
      progressText = "";
      toolCallMap = new Map();
      keyboardManager.flushKeyboard();
    }
    await updatePinnedMessage();
    return { aborted: wasBusy, cleared };
  }

  async function updatePinnedMessage(): Promise<void> {
    const chatId = config.telegram.allowedUserId;
    const sid = sessionManager.currentSessionId;
    if (!sid) return;
    const session = sessionManager.getSession(sid);
    if (!session) return;
    keyboardManager.updateCwd(session.cwd || config.vibe.projectDir);
    keyboardManager.updateModel(session.models?.currentModelId || "?");
    keyboardManager.updateMode(session.modes?.currentModeId || "?");

    const model = session.models?.currentModelId || "?";
    const mode = session.modes?.currentModeId || "?";
    const cwd = session.cwd || "?";
    const title = session.title || sid.slice(0, 8);
    const thinking = session.configOptions?.find((o) => o.id === "thinking")?.currentValue || "?";
    const usage = responseStreamer.usage;

    // Live keyboard labels (model, context, mode, thinking) — opencode-style
    keyboardManager.updateThinking(String(thinking));
    contextChars = acpClient.contextChars;
    contextMessages = acpClient.contextMessages;
    keyboardManager.updateContext(contextChars, contextMessages);
    keyboardManager.refreshKeyboard();

    // opencode-style pinned status: plain text (no markdown noise), edited in
    // place, skipped when the rendered content is unchanged.
    const lines: string[] = [title];

    const branch = await cachedGitBranch(cwd);
    lines.push(branch ? `Projet : ${cwd} (${branch})` : `Projet : ${cwd}`);
    lines.push(`Modèle : ${model}`);
    lines.push(`Mode : ${mode} · Thinking : ${thinking}`);

    if (contextChars > 0) {
      const pct = Math.min(100, Math.round((contextChars / 200_000) * 100));
      let ctxLine = `Contexte : ${formatTokenCount(contextChars)} / 200K (${pct}%)`;
      if (contextMessages > 0) ctxLine += ` · ${contextMessages} msg`;
      lines.push(ctxLine);
    }
    if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
      const totalTokens = usage.inputTokens + usage.outputTokens;
      const usagePct = Math.min(100, Math.round((totalTokens / 200_000) * 100));
      let usageLine = `Usage : ${usagePct}% · ${formatTokenCount(usage.inputTokens)} in · ${formatTokenCount(usage.outputTokens)} out`;
      if (usage.cost > 0) usageLine += ` · $${usage.cost.toFixed(2)}`;
      lines.push(usageLine);
    }

    if (changedFiles.size > 0) {
      lines.push("");
      lines.push(`Fichiers (${changedFiles.size}) :`);
      const entries = Array.from(changedFiles.entries());
      const maxFiles = 10;
      for (const [file, diff] of entries.slice(0, maxFiles)) {
        const rel = relativeToCwd(cwd, file);
        const diffParts: string[] = [];
        if (diff.additions > 0) diffParts.push(`+${diff.additions}`);
        if (diff.deletions > 0) diffParts.push(`-${diff.deletions}`);
        lines.push(`  ${rel}${diffParts.length > 0 ? ` (${diffParts.join(" ")})` : ""}`);
      }
      if (entries.length > maxFiles) {
        lines.push(`  ... et encore ${entries.length - maxFiles}`);
      }
    }

    lines.push("");
    lines.push(`Statut : actif, ${busy ? "busy" : "idle"}`);

    const text = lines.join("\n");
    if (text === lastRenderedPinned) return;
    lastRenderedPinned = text;

    if (pinnedMessageId !== null) {
      try {
        await bot.api.editMessageText(chatId, pinnedMessageId, text);
        return;
      } catch {
        // Message was likely unpinned — re-send
        pinnedMessageId = null;
        lastRenderedPinned = null;
      }
    }

    try {
      const msg = await bot.api.sendMessage(chatId, text, { disable_notification: true });
      pinnedMessageId = msg.message_id;
      // Pin like opencode-telegram-bot does (quiet, survive restarts)
      try { await bot.api.pinChatMessage(chatId, pinnedMessageId, { disable_notification: true }); } catch { /* already pinned or no rights */ }
    } catch (e) {
      logger.warn("[Pinned] Failed to create pinned message:", e);
    }
  }

  // Context button: compact status reply, opencode-style context menu shortcut
  async function contextStatusReply(ctx: Context): Promise<void> {
    const sid = sessionManager.currentSessionId;
    if (!sid) {
      await ctx.reply("Aucune session. Utilise /start.");
      return;
    }
    const session = sessionManager.getSession(sid);
    const contextChars = acpClient.contextChars;
    const contextMessages = acpClient.contextMessages;
    const usage = responseStreamer.usage;
    const lines: string[] = ["📊 Contexte"];
    if (contextChars > 0) {
      const pct = Math.min(100, Math.round((contextChars / 200_000) * 100));
      lines.push(`Contexte : ${formatTokenCount(contextChars)} / 200K (${pct}%)${contextMessages > 0 ? ` · ${contextMessages} msg` : ""}`);
    }
    if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
      let usageLine = `Tokens : ${formatTokenCount(usage.inputTokens)} in · ${formatTokenCount(usage.outputTokens)} out`;
      if (usage.cost > 0) usageLine += ` · $${usage.cost.toFixed(2)}`;
      lines.push(usageLine);
    }
    lines.push(`Modèle : ${session?.models?.currentModelId || "?"}`);
    lines.push(`Mode : ${session?.modes?.currentModeId || "?"}`);
    await ctx.reply(lines.join("\n"), { reply_markup: keyboardManager.getKeyboard() });
  }

  // Persistent reply keyboard (Phase 3c)
  const keyboardManager = new KeyboardManager(bot, config.telegram.allowedUserId);
  // === AUTH MIDDLEWARE ===
  bot.use(async (ctx, next) => {
    if (ctx.callbackQuery) {
      logger.info(`[Middleware] callbackQuery data="${ctx.callbackQuery.data}"`);
    }
    if (ctx.from?.id !== config.telegram.allowedUserId) {
      logger.warn(`[Auth] Rejected ${ctx.from?.id}`);
      return;
    }
    await next();
  });

  // === COMMANDS ===
  // A Telegram network hiccup here must not crash the whole bot (unhandled
  // rejection kills Node): commands stay registered from the previous run and
  // are retried on the next startup.
  await bot.api.setMyCommands([
    { command: "start", description: "Créer une session Vibe" },
    { command: "model", description: "Changer de modèle IA" },
    { command: "mode", description: "Changer de mode d'agent" },
    { command: "thinking", description: "Budget de réflexion" },
    { command: "sessions", description: "Lister / changer de session" },
    { command: "files", description: "Naviguer dans les fichiers" },
    { command: "cd", description: "Changer de dossier de travail" },
    { command: "pwd", description: "Dossier de travail actuel" },
    { command: "close", description: "Fermer la session en cours" },
    { command: "abort", description: "Annuler le prompt en cours" },
    { command: "retry", description: "Relancer le dernier prompt" },
    { command: "rename", description: "Renommer la session" },
    { command: "status", description: "Infos sur la session" },
    { command: "compact", description: "Compresser le contexte" },
    { command: "todo", description: "Gérer la liste de tâches" },
    { command: "help", description: "Afficher l'aide" },
    { command: "reauth", description: "Reconnecter la clé Mistral" },
    { command: "setkey", description: "Définir la clé Mistral" },
    { command: "plan", description: "Passer en mode plan" },
  ]).catch((err) => {
    logger.warn("[Bot] setMyCommands failed (Telegram network?):", err instanceof Error ? err.message : String(err));
  });

  bot.command("start", wrap(startHandler(sessionManager, keyboardManager)));
  bot.command("model", modelHandler(sessionManager));
  bot.command("mode", modeHandler(sessionManager));
  bot.command("thinking", thinkingHandler(sessionManager));
  bot.command("plan", planHandler(sessionManager));
  bot.command("sessions", sessionsHandler(sessionManager));
  bot.command("files", filesHandler(sessionManager));
  bot.command("cd", wrap(cdHandler(sessionManager, keyboardManager, () => { void updatePinnedMessage(); })));
  bot.command("pwd", pwdHandler(sessionManager));
  bot.command("close", closeHandler(acpClient, sessionManager));
  bot.command("abort", async (ctx) => {
    const { aborted, cleared } = await abortCurrentPrompt();
    const suffix = cleared > 0 ? ` ${cleared} message(s) en attente supprimé(s).` : "";
    await ctx.reply(aborted ? `⏹️ Prompt annulé.${suffix}` : `Aucun prompt en cours.${suffix}`);
  });
  bot.command("retry", async (ctx) => {
    if (!lastPromptText) { await ctx.reply("Aucun prompt à relancer."); return; }
    const sid = sessionManager.currentSessionId;
    if (!sid) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const job: QueuedPrompt = {
      text: lastPromptText,
      messageId: ctx.message?.message_id ?? 0,
      chatId: ctx.chat?.id ?? config.telegram.allowedUserId,
      upload: lastPromptUpload,
    };
    if (busy) {
      promptQueue.enqueue(job);
      await ctx.reply(`📥 Relance mise en file d'attente (#${promptQueue.size}).`);
      return;
    }
    await startPrompt(job, sid);
  });
  bot.command("rename", wrap(renameHandler(acpClient, sessionManager)));
  bot.command("status", statusHandler(sessionManager, () => pendingPermission, () => busy, () => promptQueue.size));
  bot.command("compact", wrap(compactHandler(acpClient, sessionManager)));
  bot.command("todo", todoHandler(todoManager));
  bot.command("help", (ctx) => helpHandler(ctx, keyboardManager));
  bot.command("reauth", reauthHandler(acpClient, sessionManager));
  bot.command("setkey", setkeyHandler(acpClient, sessionManager));

  // Wraps a handler to update the pinned message after completion
  function wrap(handler: (ctx: Context) => Promise<void>): (ctx: Context) => Promise<void> {
    return async (ctx: Context) => {
      await handler(ctx);
      await updatePinnedMessage();
    };
  }

  // === TEXT MESSAGE HANDLER (prompts + API key injection) ===
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    if (text.startsWith("/")) return;

    // Persistent reply keyboard buttons open their menus — they must never
    // be forwarded to Vibe as prompts (mapReplyKeyboardText: trim-tolerant match).
    const kbAction = mapReplyKeyboardText(text);
    if (kbAction) {
      logger.info(`[Keyboard] button "${text}" -> menu ${kbAction}`);
      switch (kbAction) {
        case "model": await modelHandler(sessionManager)(ctx); return;
        case "mode": await modeHandler(sessionManager)(ctx); return;
        case "thinking": await thinkingHandler(sessionManager)(ctx); return;
        case "context": await contextStatusReply(ctx); return;
      }
    }

    // If message looks like a Mistral API key (32 chars, opportunistic), save and restart
    if (/^[A-Za-z0-9_-]{32}$/.test(text.trim())) {
      const key = text.trim();
      try {
        const valid = await validateApiKey(key);
        if (valid === false) {
          await ctx.reply("❌ Clé API invalide. Vérifie la clé et réessaie.");
          return;
        }
        await ctx.reply("✅ Clé API valide ! Enregistrement et redémarrage...");
        saveApiKey(key);
        process.env.MISTRAL_API_KEY = key;
        logger.info("[Auth] API key updated via chat message");

        const restartOk = await restartAcp(acpClient, sessionManager);
        if (restartOk) {
          await ctx.reply("✅ Service redémarré avec la nouvelle clé !");
        } else {
          logger.warn("[Auth] ACP restart failed after key paste");
          await ctx.reply("⚠️ Redémarrage impossible. Le service va réessayer automatiquement.");
        }
        return;
      } catch {
        await ctx.reply("⚠️ Vérification réseau impossible. On utilise la clé quand même.");
        saveApiKey(key);
        process.env.MISTRAL_API_KEY = key;
        logger.info("[Auth] API key saved via chat message (validation skipped due to network)");

        const restartOk = await restartAcp(acpClient, sessionManager);
        if (restartOk) {
          await ctx.reply("✅ Service redémarré avec la nouvelle clé !");
        } else {
          logger.warn("[Auth] ACP restart failed after key paste (catch)");
          await ctx.reply("⚠️ Redémarrage impossible. Le service va réessayer automatiquement.");
        }
        return;
      }
    }

    const sid = sessionManager.currentSessionId;
    if (!sid) { await ctx.reply("Aucune session. Utilise /start."); return; }

    // A prompt is already running: queue this message instead of killing it.
    const upload = pendingUpload;
    pendingUpload = null;
    const job: QueuedPrompt = {
      text,
      messageId: ctx.message.message_id,
      chatId: ctx.chat.id,
      upload,
    };

    if (busy) {
      const position = promptQueue.enqueue(job);
      await ctx.reply(
        `📥 **Message mis en attente** (${position} dans la file).\n` +
        `Il sera traité dès la fin du prompt en cours. /abort pour tout arrêter.`,
        { parse_mode: "Markdown" },
      );
      return;
    }

    await startPrompt(job, sid);
  });

  // === FILE UPLOAD HANDLER ===
  bot.on("message:document", async (ctx) => {
    const sid = sessionManager.currentSessionId;
    if (!sid) { await ctx.reply("Aucune session. Utilise /start."); return; }

    const file = ctx.message.document;
    const fileName = file.file_name || `document_${Date.now()}`;
    const fileSize = file.file_size || 0;

    // Max 20MB
    if (fileSize > 20 * 1024 * 1024) {
      await ctx.reply("❌ Fichier trop volumineux (max 20MB)");
      return;
    }

    try {
      const fileInfo = await bot.api.getFile(file.file_id);
      if (!fileInfo.file_path) {
        await ctx.reply("❌ Impossible de récupérer le fichier");
        return;
      }

      const url = `https://api.telegram.org/file/bot${config.telegram.token}/${fileInfo.file_path}`;
      const ext = fileName.includes(".") ? "" : ".bin";
      const destPath = join(process.cwd(), "data", "uploads", `${Date.now()}_${fileName}${ext}`);
      await fs.mkdir(dirname(destPath), { recursive: true });

      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      await fs.writeFile(destPath, buffer);

      pendingUpload = destPath;
      await ctx.reply(
        `📄 Fichier reçu : \`${escapeMarkdown(fileName)}\` (${formatFileSize(fileSize)})\n📍 Sauvegardé dans le projet.\n📝 Envoie maintenant un message pour dire à Vibe quoi en faire.`,
        { parse_mode: "Markdown" },
      );
    } catch (err) {
      logger.error("[Upload] Failed:", err);
      await ctx.reply(`❌ Erreur lors du téléchargement: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  async function runPrompt(acpClient: AcpClient, ctx: Context, sid: string, generation: number, stopTyping?: () => void, retry = 0, upload: string | null = null, prefix?: string) {
    const text = ctx.message?.text;
    if (!text) {
      stopTyping?.();
      return;
    }
    // A prompt arriving during an ACP restart would hit a server whose session
    // is not loaded yet ("Session not found" → history replay). Wait for it.
    if (acpRestartInFlight) {
      logger.info("[Prompt] Waiting for ACP restart to finish before sending...");
      await acpRestartInFlight.catch(() => false);
    }
    // Clean up input text — trim whitespace, collapse excessive newlines
    const cleanText = text.trim().replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
    let effectiveText = cleanText;
    // Uploads are carried per prompt so a file sent while another prompt is
    // queued stays attached to the message it was sent with.
    if (upload) {
      const relPath = upload.startsWith(config.vibe.projectDir)
        ? upload.slice(config.vibe.projectDir.length + 1)
        : upload;
      effectiveText = `[File uploaded to ${relPath}]\n\n${cleanText}`;
    }
    // A retry re-sends the prompt with a marker the model can see; runPrompt
    // rebuilds the text from ctx, so the marker has to be passed in.
    if (prefix) effectiveText = `${prefix}\n\n${effectiveText}`;
    let recovered = false;
    try {
      // Auto-compact before the context window fills up (opencode-style: ~80%)
      const AUTO_COMPACT_THRESHOLD = 160_000;
      if (acpClient.contextChars > AUTO_COMPACT_THRESHOLD) {
        const prevTitle = sessionManager.getSession(sid)?.title;
        logger.info(`[Compact] Auto-compact triggered: ${acpClient.contextChars} chars > ${AUTO_COMPACT_THRESHOLD}`);
        await ctx.reply("🧹 Contexte élevé — compactage automatique en cours…").catch(() => {});
        isCompacting = true;
        try {
          await acpClient.sendPrompt(sid,
            "[system compact] Compact/compress the conversation history above into a short concise summary, " +
            "preserving all decisions, code changes, and important context. Output only the summary."
          );
        } catch (e) {
          logger.warn("[Compact] Auto-compact prompt failed, continuing:", e);
        }
        isCompacting = false;
        await new Promise(r => setTimeout(r, 1500));
        // Restore title if it was changed to the compact prompt (opencode-style)
        try {
          const cur = sessionManager.getSession(sid);
          if (prevTitle && cur && cur.title !== prevTitle && cur.title?.toLowerCase().includes("compact")) {
            await sessionManager.setTitle(sid, prevTitle);
            logger.info(`[Compact] Restored title after auto-compact: ${prevTitle}`);
          }
        } catch { /* ignore */ }
      }
      await acpClient.sendPrompt(sid, effectiveText);

      // Stale — a newer prompt has superseded this one
      if (generation < promptGeneration) {
        logger.debug(`[Prompt] Stale generation ${generation} < ${promptGeneration}, ignoring result`);
        return;
      }

      // Finalize stream with footer (model included, like opencode's footer)
      const toolSummary = buildToolSummary(toolCallMap);
      const duration = Date.now() - promptStartTime;
      const durationStr = duration > 60_000
        ? `${Math.floor(duration / 60_000)}m ${Math.floor((duration % 60_000) / 1000)}s`
        : `${Math.floor(duration / 1000)}s`;
      const curSession = sessionManager.getSession(sid);
      const curModel = curSession?.models?.currentModelId;

      await responseStreamer.finalize(toolSummary, durationStr, {
        model: curModel,
        contextChars: acpClient.contextChars,
      });

      // Phase 3b: upload written files as documents
      if (progressChatId) {
        const writtenFiles = new Set<string>();
        for (const [, v] of toolCallMap) {
          if ((v.kind === "write" || v.name === "write_file" || v.name === "write") && v.input?.filePath) {
            writtenFiles.add(v.input.filePath as string);
          }
        }
        for (const fp of writtenFiles) {
          try {
            const inputFile = new InputFile(fp);
            await bot.api.sendDocument(progressChatId, inputFile, {
              caption: `📄 \`${escapeMarkdown(fp)}\``,
              parse_mode: "Markdown",
            }).catch(() => {});
          } catch {
            logger.debug("[Upload] Failed to upload file:", fp);
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);

      // Stale — a newer prompt has superseded this one
      if (generation < promptGeneration) {
        logger.debug(`[Prompt] Stale generation ${generation} < ${promptGeneration}, ignoring`);
        return;
      }

      const stderr = acpClient.getRecentStderr?.() || "";
      if (stderr) logger.warn("[Bot] ACP stderr during error:\n" + stderr.slice(-1000));

      // Kill the active stream (progress message, flush timers) so the error
      // paths below never leave a stale streamer that replay notifications
      // would render as Telegram messages. A concurrent-prompt rejection must
      // leave the running prompt's stream untouched.
      const isConcurrentError = msg.includes("Concurrent prompts") || msg.includes("already busy") || stderr.includes("Concurrent");
      if (!isConcurrentError) responseStreamer.abort();

      // Send accumulated progress before error message
      if (progressText) {
        for (const chunk of splitMessage(progressText.slice(0, 4000))) {
          await replyWithFallback(ctx, `📝 **Progression avant erreur:**\n\n${chunk}`);
        }
      }

      // Update status message to show error
      if (progressChatId && progressMessageId) {
        bot.api.editMessageText(progressChatId, progressMessageId, "❌ **Erreur**").catch(() => {});
      }

      // Payment / subscription error — do NOT retry, surface directly (opencode-style)
      const isPaymentError = msg.includes("402") || msg.toLowerCase().includes("payment required") || msg.toLowerCase().includes("subscription") || stderr.toLowerCase().includes("payment required") || stderr.toLowerCase().includes("subscription");
      if (isPaymentError) {
        logger.error("[Bot] Payment/subscription error:", msg);
        await ctx.reply(
          "❌ **Quota épuisé / Abonnement requis**\n\n" +
          "Mistral a refusé la requête (402 Payment Required).\n" +
          "• Vérifie https://admin.mistral.ai/subscription\n" +
          "• Ou passe en modèle gratuit : /model → `devstral-small` / `local`\n" +
          "• Ou reconnecte : /reauth",
          { parse_mode: "Markdown" },
        );
        return;
      }

      // Auth error — restart ACP + retry before declaring permanent
      const isAuthError = msg.toLowerCase().includes("invalid key") || msg.toLowerCase().includes("invalid api") || msg.toLowerCase().includes("authorization") || msg.toLowerCase().includes("401") || msg.toLowerCase().includes("unauthorized") || msg.toLowerCase().includes("forbidden") || stderr.toLowerCase().includes("invalid key");
      if (isAuthError) {
        if (retry < MAX_PROMPT_RETRIES) {
          logger.warn("[Bot] Auth error — restarting ACP and retrying");
          responseStreamer.abort();
          progressText = "";
          toolCallMap = new Map();
          changedFiles.clear();
          await responseStreamer.start(generation, ctx.message.message_id);
          await ctx.reply(`🔄 **Erreur d'authentification** — redémarrage ACP et nouvelle tentative... (tentative ${retry + 1}/${MAX_PROMPT_RETRIES})`);
          await new Promise(r => setTimeout(r, 500));
          const restartOk = await restartAcp(acpClient, sessionManager);
          if (!restartOk) {
            logger.error("[Bot] Auth error — ACP restart failed");
            await ctx.reply(
              "❌ Erreur d'authentification — échec du redémarrage ACP.\n\n" +
              "Crée une nouvelle clé : https://console.mistral.ai\n" +
              "Puis `/setkey <ta_clé>`",
              { parse_mode: "Markdown" },
            );
            return;
          }
          recovered = true;
          await runPrompt(acpClient, ctx, sid, generation, stopTyping, retry + 1, upload, "[retry after auth error]");
          return;
        }
        logger.error("[Bot] Auth error — permanent after retry:", msg);
        await ctx.reply(
          "❌ Erreur d'authentification.\n\n" +
          "Crée une nouvelle clé : https://console.mistral.ai\n" +
          "Puis `/setkey <ta_clé>`",
          { parse_mode: "Markdown" },
        );
        return;
      }

      // API error — retry with backoff (PoolTimeout, network errors, etc.)
      const isRetryable = retry < MAX_PROMPT_RETRIES && RETRYABLE_ERRORS.some(e => msg.includes(e) || stderr.includes(e));
      if (isRetryable) {
        responseStreamer.abort();
        progressText = "";
        toolCallMap = new Map();
        changedFiles.clear();
        await responseStreamer.start(generation, ctx.message.message_id);
        const backoff = 1000 * (1 + retry);
        await ctx.reply(`🔄 **Erreur API** (PoolTimeout). Nouvelle tentative dans ${backoff / 1000}s... (tentative ${retry + 1}/${MAX_PROMPT_RETRIES})`);
        await new Promise(r => setTimeout(r, backoff));
        recovered = true;
        await runPrompt(acpClient, ctx, sid, generation, stopTyping, retry + 1, upload, "[retry after timeout]");
        return;
      }

      // Session not found — try to reload from disk, then create new if that fails
      const recoveryCwd = sessionManager.current?.cwd || config.vibe.projectDir;
      if (msg.includes("Session not found")) {
        try {
          await sessionManager.loadSession(sid, recoveryCwd, { silent: true });
          // The loadSession may replay old agent_message_chunk notifications into
          // the streamer — kill the stale stream and start fresh for the retry
          responseStreamer.abort();
          progressText = "";
          toolCallMap = new Map();
          changedFiles.clear();
          await responseStreamer.start(generation, ctx.message.message_id);
          await ctx.reply(`🔄 Session rechargée. Je relance...`);
          recovered = true;
          await runPrompt(acpClient, ctx, sid, generation, stopTyping, retry + 1, upload);
          return;
        } catch (loadErr) {
          logger.warn(`[Bot] Session ${sid.slice(0, 8)}... load failed, creating new:`, loadErr);
        }
        try {
          const newSid = await sessionManager.createSession(recoveryCwd);
          responseStreamer.abort();
          progressText = "";
          toolCallMap = new Map();
          changedFiles.clear();
          await responseStreamer.start(generation, ctx.message.message_id);
          await ctx.reply(`🔄 Nouvelle session créée. Je relance...`);
          recovered = true;
          await runPrompt(acpClient, ctx, newSid, generation, stopTyping, retry + 1, upload);
          return;
        } catch (createErr) {
          logger.error("[Bot] Session recovery failed:", createErr);
        }
        // Dernier recours : restart ACP + retry
        if (retry === 0) {
          logger.warn("[Bot] Recovery failed, restarting ACP as last resort");
          await ctx.reply("🔄 Réparation automatique...");
          responseStreamer.abort();
          progressText = "";
          toolCallMap = new Map();
          changedFiles.clear();
          await responseStreamer.start(generation, ctx.message.message_id);
          acpClient.stop(true);
          await sleep(1000);
          try {
            await acpClient.start();
            await acpClient.initialize();
            const newSid = await sessionManager.createSession(recoveryCwd);
            recovered = true;
            await runPrompt(acpClient, ctx, newSid, generation, stopTyping, retry + 1, upload);
            return;
          } catch (restartErr) {
            logger.error("[Bot] ACP restart recovery also failed:", restartErr);
            await ctx.reply("❌ Réparation impossible. Essaie /start pour créer une nouvelle session.");
          }
        } else {
          await ctx.reply("❌ Session expirée et impossible d'en créer une nouvelle. Essaie /start.");
        }
      } else if (msg.includes("Concurrent prompts") || msg.includes("already busy") || stderr.includes("Concurrent")) {
        logger.warn("[Bot] Concurrent prompt ignored:", msg);
        await ctx.reply("⏳ Déjà occupé — attends la fin ou /abort", { parse_mode: "Markdown" });
        return;
      } else {
        logger.error("[Bot] Prompt error:", msg);
        if (retry === 0) {
          logger.warn("[Bot] Restarting ACP as last resort after error:", msg);
          await ctx.reply("🔄 Réparation automatique...");
          responseStreamer.abort();
          progressText = "";
          toolCallMap = new Map();
          changedFiles.clear();
          await responseStreamer.start(generation, ctx.message.message_id);
          acpClient.stop(true);
          await sleep(1000);
          try {
            await acpClient.start();
            await acpClient.initialize();
            const newSid = await sessionManager.createSession(recoveryCwd);
            recovered = true;
            await runPrompt(acpClient, ctx, newSid, generation, stopTyping, retry + 1, upload);
            return;
          } catch (restartErr) {
            logger.error("[Bot] ACP restart recovery failed for non-session error:", restartErr);
            await ctx.reply(`❌ Réparation impossible. Essaie /start.\n\n${msg}`);
          }
        } else {
          await ctx.reply(`❌ ${msg}`);
        }
      }
    } finally {
      stopTyping?.();
      if (!recovered && generation >= promptGeneration) {
        if (liveRefreshInterval) { clearInterval(liveRefreshInterval); liveRefreshInterval = null; }
        busy = false;
        botRuntime.busy = false;
        progressChatId = null;
        progressMessageId = null;
        keyboardManager.flushKeyboard();
        await updatePinnedMessage();
        await drainQueue();
      } else {
        updatePinnedMessage();
      }
    }
  }

  const PERMISSION_FEEDBACK: Record<string, string> = {
    "allow_once": "✅ Autorisé une fois",
    "allow_always": "🔁 Toujours autorisé",
    "once": "✅ Autorisé une fois",
    "always": "🔁 Toujours autorisé",
    "deny": "❌ Refusé",
    "reject": "❌ Refusé",
    "cancel": "❌ Refusé",
    "allow": "✅ Autorisé",
  };

  // === CALLBACK QUERY HANDLER ===
  // Handle ALL callback queries with regex catcher
  bot.callbackQuery(/.*/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const data = ctx.callbackQuery.data;
    logger.info(`[Callback] data="${data}" user=${ctx.from?.id}`);
    const sid = sessionManager.currentSessionId;

    // Abort prompt (same path as the /abort command)
    if (data.startsWith("abort:")) {
      const { aborted } = await abortCurrentPrompt();
      await ctx.editMessageText(aborted ? "⏹️ Annulé" : "✅ Déjà terminé").catch(() => {});
      return;
    }

    // Permission response
    if (data.startsWith("perm:")) {
      const parts = data.split(":");
      if (parts.length === 3) {
        const [, idStr, optionId] = parts;
        const permId = parseInt(idStr, 10);
        if (pendingPermission && permId === pendingPermission.id) {
          if (permissionTimeout) { clearTimeout(permissionTimeout); permissionTimeout = null; }
          await ctx.answerCallbackQuery().catch(() => {});
          try {
            logger.info(`[Permission] Responding id=${permId} option=${optionId}`);
            await acpClient.respondPermission(pendingPermission.id, optionId);
            const feedback = PERMISSION_FEEDBACK[optionId] || `✅ ${optionId}`;
            await ctx.editMessageText(feedback);

          } catch (err) {
            await ctx.editMessageText(`❌ ${err}`).catch(() => {});
          }
          pendingPermission = null;
        } else {
          logger.warn(`[Permission] Expired or mismatched: got id=${permId} expected=${pendingPermission?.id}`);
          await ctx.answerCallbackQuery({ text: "⏳ Expiré, envoie un message" }).catch(() => {});
        }
        return;
      }
      logger.warn(`[Permission] Malformed callback data: "${data}"`);
      await ctx.answerCallbackQuery({ text: "Action invalide" }).catch(() => {});
      return;
    }

    if (isMenuCancel(data)) {
      await ctx.deleteMessage();
      return;
    }

    if (isModelSelect(data)) {
      if (!sid) { await ctx.answerCallbackQuery({ text: "Aucune session" }).catch(() => {}); return; }
      await ctx.answerCallbackQuery().catch(() => {});
      const modelId = parseModelData(data);
      try {
        await sessionManager.setModel(sid, modelId);
        await ctx.editMessageText(`✅ **Modèle actif :** \`${escapeMarkdown(modelId)}\``, { parse_mode: "Markdown" });
        keyboardManager.updateModel(modelId);
        keyboardManager.refreshKeyboard();
        updatePinnedMessage();
      } catch (err) {
        await ctx.editMessageText(`❌ ${err}`).catch(() => {});
      }
      return;
    }

    if (isModeSelect(data)) {
      if (!sid) { await ctx.answerCallbackQuery({ text: "Aucune session" }).catch(() => {}); return; }
      await ctx.answerCallbackQuery().catch(() => {});
      const modeId = parseModeData(data);
      try {
        await sessionManager.setMode(sid, modeId);
        await ctx.editMessageText(`✅ **Mode actif :** \`${escapeMarkdown(modeId)}\``, { parse_mode: "Markdown" });
        keyboardManager.updateMode(modeId);
        keyboardManager.refreshKeyboard();
        updatePinnedMessage();
      } catch (err) {
        await ctx.editMessageText(`❌ ${err}`).catch(() => {});
      }
      return;
    }

    if (isThinkingSelect(data)) {
      if (!sid) { await ctx.answerCallbackQuery({ text: "Aucune session" }).catch(() => {}); return; }
      await ctx.answerCallbackQuery().catch(() => {});
      const level = parseThinkingData(data);
      try {
        await sessionManager.setConfigOption(sid, "thinking", level);
        await ctx.editMessageText(`💭 **Thinking actif :** \`${level}\``, { parse_mode: "Markdown" });
        updatePinnedMessage();
      } catch (err) {
        await ctx.editMessageText(`❌ ${err}`).catch(() => {});
      }
      return;
    }

    if (isSessionPage(data)) {
      const page = parseSessionPage(data);
      await ctx.answerCallbackQuery().catch(() => {});
      try {
        const result = await sessionManager.listSessions();
        const menu = buildSessionList(result.sessions, page);
        await ctx.editMessageText(menu.text, {
          parse_mode: "Markdown",
          reply_markup: menu.keyboard,
        });
      } catch (err) {
        await ctx.editMessageText(`❌ ${err}`).catch(() => {});
      }
      return;
    }

    if (isSessionSelect(data)) {
      const selectSid = parseSessionSelect(data);
      await ctx.answerCallbackQuery().catch(() => {});
      const s = sessionManager.getSession(selectSid);
      try {
        if (s) {
          const cwd = s.cwd || config.vibe.projectDir;
          await sessionManager.loadSession(selectSid, cwd, { silent: true });
          const title = s.title || selectSid.slice(0, 8);
          await ctx.editMessageText(`✅ **Session active :** \`${title}\``, { parse_mode: "Markdown" });
          updatePinnedMessage();
        } else {
          await ctx.editMessageText("Session introuvable en local. Utilise /start pour en créer une nouvelle.");
        }
      } catch {
        await ctx.editMessageText(`❌ Erreur : la session est introuvable sur le serveur`).catch(() => {});
      }
      return;
    }

    // File navigation callbacks
    if (isFileAction(data)) {
      const action = parseFileAction(data);
      if (!action) {
        await ctx.answerCallbackQuery({ text: "Action fichier invalide" }).catch(() => {});
        return;
      }

      await handleFileCallback(
        action,
        ctx,
        sessionManager,
        acpClient,
        (menu) => ctx.editMessageText(menu.text, {
          parse_mode: "Markdown",
          reply_markup: menu.keyboard,
        }),
        (msg) => ctx.answerCallbackQuery({ text: msg }).catch(() => {}),
        (msg) => ctx.reply(msg, { parse_mode: "Markdown" }),
        () => { void updatePinnedMessage(); },
      );
      return;
    }

    // Question response
    if (isQuestionSelect(data)) {
      const { qid, option } = parseQuestionData(data);
      if (!activeQuestion || activeQuestion.qid !== qid) {
        await ctx.answerCallbackQuery({ text: "⏳ Question expirée" }).catch(() => {});
        return;
      }
      await ctx.answerCallbackQuery().catch(() => {});
      if (option === QUESTION_CUSTOM) {
        activeQuestion.awaitingCustom = true;
        await ctx.editMessageText(
          `❓ Écris ta réponse en message.`,
        ).catch(() => {});
        return;
      }
      let answerText: string | undefined;
      if (option === QUESTION_SKIP) {
        answerText = QUESTION_SKIP_PHRASE;
      } else {
        const idx = parseInt(option, 10);
        answerText = Number.isFinite(idx) ? activeQuestion.options[idx] : undefined;
      }
      if (answerText && activeQuestion.sessionId) {
        logger.info(`[Question] Answering ${qid} with "${answerText.slice(0, 80)}"`);
        acpClient.sendPrompt(activeQuestion.sessionId, answerText).catch((err) => {
          logger.error("[Question] Failed to send answer:", err);
        });
      }
      const cardNote = option === QUESTION_SKIP ? "⏭️ Décision laissée à l'agent" : `✅ ${(answerText || "").slice(0, 200)}`;
      await ctx.editMessageText(cardNote).catch(() => {});
      activeQuestion = null;
      return;
    }

    await ctx.answerCallbackQuery({ text: "Action inconnue" }).catch(() => {});
    logger.warn(`[Callback] Unhandled callback data="${data}"`);
  });

  // === ACP NOTIFICATIONS ===
  acpClient.onContextUpdate((chars, messages) => {
    responseStreamer.contextChars = chars;
    keyboardManager.updateContext(chars, messages);
    keyboardManager.refreshKeyboard();
    const now = Date.now();
    if (now - lastUsagePaintAt > 2_000) {
      lastUsagePaintAt = now;
      void updatePinnedMessage();
    }
  });

  acpClient.onMessage((msg) => {
    handleAcpNotification(msg, bot, (t) => { progressText += t; }, (p) => {
      // Clear previous timeout
      if (permissionTimeout) { clearTimeout(permissionTimeout); permissionTimeout = null; }
      pendingPermission = p;
      // Auto-reject after 10 minutes if user doesn't respond
      if (p) {
        logger.info(`[Permission] Started timeout for id=${p.id}`);
        permissionTimeout = setTimeout(() => {
          if (pendingPermission && pendingPermission.id === p.id) {
            logger.warn(`[Permission] Timeout for id=${p.id}, auto-rejecting`);
            const chatId = config.telegram.allowedUserId;
            bot.api.sendMessage(chatId, `⏳ Permission #${p.id} expirée (délai dépassé)`).catch(() => {});
            acpClient.respondPermissionError(p.id);
            pendingPermission = null;
          }
          permissionTimeout = null;
        }, 600_000); // 10 minutes
      }
    }, toolCallMap, changedFiles, toolCountWrapper, (sessionId: string, questionText: string, options: string[]) => {
      // Interactive question — show inline menu and native Telegram poll
      const qid = `q${++questionSeq}`;
      const menu = buildQuestionMenu(qid, questionText, options);
      const chatId = config.telegram.allowedUserId;
      activeQuestion = { sessionId, qid, options, messageId: null, awaitingCustom: false };
      
      // Send native Telegram poll if options are available
      if (options.length >= 2 && options.length <= 10) {
        bot.api.sendPoll(chatId, questionText.slice(0, 300), options.map(o => o.slice(0, 100)), {
          is_anonymous: false,
          type: "regular",
        }).catch((err) => {
          logger.warn("[Question] Failed to send native poll:", err);
        });
      }

      bot.api.sendMessage(chatId, menu.text, { parse_mode: "Markdown", reply_markup: menu.keyboard }).then((sent) => {
        if (activeQuestion && activeQuestion.qid === qid) activeQuestion.messageId = sent.message_id;
      }).catch(() => {});
    }, (text) => {
      if (isCompacting || !busy) return;
      responseStreamer.contextChars = acpClient.contextChars;
      keyboardManager.updateContext(acpClient.contextChars, acpClient.contextMessages);
      keyboardManager.refreshKeyboard();
      const now = Date.now();
      if (now - lastUsagePaintAt > 2_000) { lastUsagePaintAt = now; void updatePinnedMessage(); }
      responseStreamer.appendResponse(text);
    }, (text) => {
      if (isCompacting || !busy) return;
      responseStreamer.contextChars = acpClient.contextChars;
      keyboardManager.updateContext(acpClient.contextChars, acpClient.contextMessages);
      keyboardManager.refreshKeyboard();
      const now = Date.now();
      if (now - lastUsagePaintAt > 2_000) { lastUsagePaintAt = now; void updatePinnedMessage(); }
      responseStreamer.appendThinking(text);
    }, (usage) => {
      responseStreamer.setUsage(usage);
      keyboardManager.updateUsage(usage.inputTokens, usage.outputTokens, usage.cost);
      keyboardManager.updateContext(acpClient.contextChars, acpClient.contextMessages);
      keyboardManager.refreshKeyboard();
      // Live pinned repaint (throttled): tokens/context visible mid-run
      const now = Date.now();
      if (now - lastUsagePaintAt > 2_000) {
        lastUsagePaintAt = now;
        void updatePinnedMessage();
      }
    }, (icon, label) => {
      if (isCompacting || !busy) return;
      responseStreamer.addToolEntry(icon, label);
      keyboardManager.updateContext(acpClient.contextChars, acpClient.contextMessages);
      keyboardManager.refreshKeyboard();
      const now = Date.now();
      if (now - lastUsagePaintAt > 2_000) { lastUsagePaintAt = now; void updatePinnedMessage(); }
    }).catch((err) => {
      logger.error("[Bot] notification error:", err);
    });
  });

  // === GLOBAL ERROR HANDLER ===
  bot.catch((err) => {
    logger.error("[Bot] Unhandled error:", err.error ?? err);
  });

  // Create startup pinned message (fire-and-forget)
  updatePinnedMessage();

  return bot;
}

// === FILE NAVIGATION HANDLERS ===

function filesHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    const sid = sm.currentSessionId;
    if (!sid) {
      await ctx.reply("No active session. Use /start.");
      return;
    }

    const session = sm.getSession(sid);
    if (!session) {
      await ctx.reply("Session introuvable. Utilise /start.");
      return;
    }

    const currentPath = session.cwd || config.vibe.projectDir;
    try {
      const menu = await buildFileMenu(currentPath, 0, sid);
      await ctx.reply(menu.text, {
        parse_mode: "Markdown",
        reply_markup: menu.keyboard,
      });
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

function cdHandler(
  sm: SessionManager,
  km?: { updateCwd: (cwd: string) => void },
  onSessionChanged?: () => void,
) {
  return async (ctx: Context) => {
    const sid = sm.currentSessionId;
    if (!sid) {
      await ctx.reply("No active session. Use /start.");
      return;
    }

    const text = ctx.message?.text?.trim() || '';
    const pathArg = text.replace('/cd', '').trim();

    // If no path provided, open file browser menu
    if (!pathArg) {
      const session = sm.getSession(sid);
      if (!session) {
        await ctx.reply("Session introuvable. Utilise /start.");
        return;
      }
      const currentPath = session.cwd || config.vibe.projectDir;
      try {
        const menu = await buildFileMenu(currentPath, 0, sid);
        await ctx.reply(menu.text, {
          parse_mode: "Markdown",
          reply_markup: menu.keyboard,
        });
      } catch (err) {
        await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    // Change directory => create a new session in that directory (option B)
    try {
      const session = sm.getSession(sid);
      const base = session?.cwd || config.vibe.projectDir;
      // Expand a leading ~ to the user home, then resolve to an absolute path
      // (path.join would NOT treat a later absolute arg as absolute).
      let expanded = pathArg;
      if (expanded === '~' || expanded.startsWith('~/')) {
        expanded = join(homedir(), expanded.slice(1));
      } else if (expanded.startsWith('~')) {
        expanded = join(homedir(), expanded.slice(1));
      }
      const resolvedPath = resolvePath(base, expanded);
      const stats = await fs.stat(resolvedPath);
      if (!stats.isDirectory()) {
        await ctx.reply(`❌ \`${resolvedPath}\` n'est pas un dossier`, { parse_mode: "Markdown" });
        return;
      }
      await sm.createSession(resolvedPath);
      const s = sm.current;
      const newCwd = s?.cwd || resolvedPath;
      km?.updateCwd(newCwd);
      onSessionChanged?.();
      await ctx.reply(
        `✅ **Nouvelle session créée**\n📍 Dossier : \`${newCwd}\``,
        { parse_mode: "Markdown" },
      );
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`, { parse_mode: "Markdown" });
    }
  };
}

function pwdHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    const sid = sm.currentSessionId;
    if (!sid) {
      await ctx.reply("No active session. Use /start.");
      return;
    }

    const session = sm.getSession(sid);
    if (!session) {
      await ctx.reply("Session introuvable.");
      return;
    }

    const currentPath = session.cwd || config.vibe.projectDir;
    await ctx.reply(`📍 Dossier courant :\n\`${currentPath}\``, { parse_mode: "Markdown" });
  };
}

async function handleFileCallback(
  action: FileAction,
  ctx: Context,
  sm: SessionManager,
  acpClient: AcpClient,
  editMessage: (menu: { text: string; keyboard: InlineKeyboard }) => Promise<unknown>,
  answerCallback: (text: string) => Promise<unknown>,
  sendMessage: (text: string) => Promise<unknown>,
  onSessionChanged?: () => void,
) {
  const { action: act, path, sessionId: sid, page = 0 } = action;
  const effectiveSid = sid || sm.currentSessionId;

  // Answer immediately so Telegram doesn't show a spinner
  await ctx.answerCallbackQuery().catch(() => {});

  if (!effectiveSid && act !== 'cancel' && act !== 'back') {
    return;
  }

  try {
    switch (act) {
      case 'dir':
      case 'parent': {
        const menu = await buildFileMenu(path, 0, effectiveSid || undefined);
        await editMessage(menu);
        break;
      }

      case 'page': {
        const menu = await buildFileMenu(path, page, effectiveSid || undefined);
        await editMessage(menu);
        break;
      }

      case 'set_cwd': {
        if (!effectiveSid) { return; }
        const session = sm.getSession(effectiveSid);
        if (!session) { return; }
        const stats = await fs.stat(path);
        if (!stats.isDirectory()) { return; }
        await sm.updateCwd(effectiveSid, path);
        await ctx.deleteMessage().catch(() => {});
        await ctx.reply(`✅ Dossier de la session (conservée) : \`${path}\``, { parse_mode: "Markdown" });
        onSessionChanged?.();
        break;
      }

      case 'new_session_here': {
        const stats = await fs.stat(path);
        if (!stats.isDirectory()) { return; }
        await sm.createSession(path);
        const s = sm.current;
        await ctx.deleteMessage().catch(() => {});
        await ctx.reply(
          `✅ **Nouvelle session créée**\n📍 Dossier : \`${s?.cwd || path}\``,
          { parse_mode: "Markdown" },
        );
        onSessionChanged?.();
        break;
      }

      case 'view': {
        const content = await getFileContent(path);
        const fileName = basename(path);
        const preview = content.length > 3000
          ? content.slice(0, 3000) + '\n\n... (fichier tronqué)'
          : content;
        await sendMessage(`📄 **${fileName}**\n\`\`\`\n${preview}\n\`\`\``);
        await answerCallback(`Affiche ${fileName}`);
        break;
      }

      case 'cancel':
      case 'back':
        await ctx.deleteMessage();
        break;

      default:
        await answerCallback(`Action inconnue : ${act}`);
    }
  } catch (err) {
    await answerCallback(`❌ ${err instanceof Error ? err.message : String(err)}`);
  }
}

// === COMMAND HANDLER FACTORIES ===

function startHandler(sm: SessionManager, km?: KeyboardManager) {
  return async (ctx: Context) => {
    try {
      const currentSession = sm.current;
      const nextCwd = currentSession?.cwd || config.vibe.projectDir;
      await sm.createSession(nextCwd);
      const s = sm.current;
      if (!s) throw new Error("No session created");
      await ctx.reply(
        `✅ **Session créée !**\n📍 Dossier : \`${s.cwd}\`\nEnvoie un message pour parler à Vibe.`,
        {
          parse_mode: "Markdown",
          // Re-assert the persistent reply keyboard (repairs a stale keyboard
          // after restarts/Telegram quirks); labels are fetched fresh.
          ...(km ? (km.absorbKeyboard(), { reply_markup: km.getKeyboard() }) : {}),
        },
      );
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

function modelHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    const s = sm.current;
    if (!s?.models) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const menu = buildModelMenu(s.models.availableModels, s.models.currentModelId);
    await ctx.reply(menu.text, { parse_mode: "Markdown", reply_markup: menu.keyboard });
  };
}

function modeHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    const s = sm.current;
    if (!s?.modes) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const menu = buildModeMenu(s.modes.availableModes, s.modes.currentModeId);
    await ctx.reply(menu.text, { parse_mode: "Markdown", reply_markup: menu.keyboard });
  };
}

function thinkingHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    const s = sm.current;
    if (!s) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const current = s.configOptions?.find((o) => o.id === "thinking")?.currentValue || "off";
    const menu = buildThinkingMenu(current);
    await ctx.reply(menu.text, { parse_mode: "Markdown", reply_markup: menu.keyboard });
  };
}

function planHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    const s = sm.current;
    if (!s?.modes) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const planMode = s.modes.availableModes.find(m => m.id.toLowerCase().includes("plan")) || s.modes.availableModes.find(m => m.name.toLowerCase().includes("plan"));
    const targetId = planMode?.id || "plan";
    try {
      await sm.setMode(s.id, targetId);
      await ctx.reply(`✅ Mode plan activé (\`${targetId}\`)`, { parse_mode: "Markdown" });
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

function sessionsHandler(sm: SessionManager) {
  return async (ctx: Context) => {
    try {
      const result = await sm.listSessions();
      const menu = buildSessionList(result.sessions, 0);
      await ctx.reply(menu.text, { parse_mode: "Markdown", reply_markup: menu.keyboard });
    } catch (err) {
      await ctx.reply("❌ " + (err instanceof Error ? err.message : String(err)));
    }
  };
}

function closeHandler(acp: AcpClient, sm: SessionManager) {
  return async (ctx: Context) => {
    const sid = sm.currentSessionId;
    if (!sid) { await ctx.reply("Aucune session à fermer."); return; }
    try {
      await sm.closeSession(sid);
      await ctx.reply("✅ Session fermée.");
    } catch (err) {
      await ctx.reply("❌ " + (err instanceof Error ? err.message : String(err)));
    }
  };
}

function compactHandler(acp: AcpClient, sm: SessionManager) {
  return async (ctx: Context) => {
    const sid = sm.currentSessionId;
    if (!sid) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const prevTitle = sm.getSession(sid)?.title;
    await ctx.reply("🔄 **Compactage du contexte...** Envoi d'une demande de compression mémoire.", { parse_mode: "Markdown" });
    try {
      await acp.sendPrompt(sid, "[system compact] Please compact/compress the conversation history to reduce context usage while preserving all important information.");
      // Restore title if compact prompt overwrote it
      try {
        const cur = sm.getSession(sid);
        if (prevTitle && cur && cur.title !== prevTitle && cur.title?.toLowerCase().includes("compact")) {
          await sm.setTitle(sid, prevTitle);
        }
      } catch { /* ignore */ }
      await ctx.reply("✅ Compactage terminé. Contexte réduit.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Don't recreate session on compact failure - just report
      if (msg.includes("Session not found")) {
        await ctx.reply("❌ Session expirée. Utilise /start pour une nouvelle session.");
      } else {
        await ctx.reply(`❌ ${msg}`);
      }
    }
  };
}

function renameHandler(acp: AcpClient, sm: SessionManager) {
  return async (ctx: Context) => {
    const sid = sm.currentSessionId;
    if (!sid) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const text = ctx.message?.text?.trim();
    const title = text?.replace("/rename", "").trim();
    if (!title) { await ctx.reply("Usage : `/rename <titre>`", { parse_mode: "Markdown" }); return; }
    try {
      await sm.setTitle(sid, title);
      await ctx.reply(`✅ Session renommée : \`${title}\``, { parse_mode: "Markdown" });
    } catch (err) {
      await ctx.reply("❌ " + (err instanceof Error ? err.message : String(err)));
    }
  };
}

function statusHandler(
  sm: SessionManager,
  getPendingPermission?: () => { id: number; sessionId: string } | null,
  getBusy?: () => boolean,
  getQueueSize?: () => number,
) {
  return async (ctx: Context) => {
    const s = sm.current;
    if (!s) { await ctx.reply("Aucune session. Utilise /start."); return; }
    const model = s.models?.currentModelId || "?";
    const mode = s.modes?.currentModeId || "?";
    const thinking = s.configOptions?.find((o) => o.id === "thinking")?.currentValue || "?";
    const title = s.title || s.id.slice(0, 8);
    const directory = s.cwd || config.vibe.projectDir;
    let status = `🤖 **Session**\n` +
      `Title: \`${title}\`\n` +
      `📍 Directory: \`${directory}\`\n` +
      `🤖 Model: \`${model}\`\n` +
      `🎯 Mode: \`${mode}\`\n` +
      `💭 Thinking: \`${thinking}\``;
    if (getBusy?.()) {
      status += `\n\n⏳ **Busy**`;
      if (getPendingPermission?.()) {
        status += ` — permission en attente`;
      }
    }
    const queued = getQueueSize?.() ?? 0;
    if (queued > 0) status += `\n📥 **File d'attente : ${queued}**`;
    await ctx.reply(status, { parse_mode: "Markdown" });
  };
}

function reauthHandler(acpClient: AcpClient, sessionManager: SessionManager) {
  return async (ctx: Context) => {
    await ctx.reply("🔑 Lancement de l'authentification Mistral...");

    let signInUrl: string;
    try {
      const attempt = await startSignIn();
      signInUrl = attempt.signInUrl;
    } catch (err) {
      await ctx.reply(`❌ Impossible de démarrer l'authentification : ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    await ctx.reply(
      `🔑 Clique ici pour te reconnecter à Mistral (valide 10 min) :\n${signInUrl}\n\n⚠️ Tu peux aussi coller une clé API existante ici directement.`,
      { link_preview_options: { is_disabled: true } },
    );

    pollAndExchange()
      .then(async (newKey) => {
        saveApiKey(newKey);
        process.env.MISTRAL_API_KEY = newKey;
        logger.info("[Auth] API key renewed via /reauth");
        await ctx.reply("✅ Clé API renouvelée ! Redémarrage du service ACP...");
        logger.info("[Auth] Restarting ACP with new API key...");
        const restartOk = await restartAcp(acpClient, sessionManager);
        if (restartOk) {
          logger.info("[Auth] ACP restarted with new API key");
          await ctx.reply("✅ Service redémarré avec la nouvelle clé !");
        } else {
          logger.warn("[Auth] ACP restart failed after /reauth");
          await ctx.reply("⚠️ Redémarrage impossible. Le service va réessayer automatiquement.");
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`[Auth] /reauth poll failed: ${msg}`);
        ctx.reply(
          `❌ Échec de l'authentification : ${msg}\n\n⚠️ Tu peux obtenir une clé sur https://console.mistral.ai et la coller ici.`,
        ).catch(() => {});
      });
  };
}

function setkeyHandler(acpClient: AcpClient, sessionManager: SessionManager) {
  return async (ctx: Context) => {
    const text = ctx.message?.text?.trim() || '';
    const key = text.replace('/setkey', '').trim();

    if (!key) {
      await ctx.reply("Usage: `/setkey <votre_clé_API>`\n\nTu peux obtenir une clé sur https://console.mistral.ai", { parse_mode: "Markdown" });
      return;
    }

    await ctx.reply("⏳ Validation de la clé...");
    try {
      const valid = await validateApiKey(key);
      if (valid === false) {
        await ctx.reply("❌ Clé API invalide. Vérifie la clé et réessaie.");
        return;
      }
      saveApiKey(key);
      process.env.MISTRAL_API_KEY = key;
      await ctx.reply("✅ Clé API enregistrée ! Redémarrage du service ACP...");
      logger.info("[Auth] API key updated via /setkey");

      const restartOk = await restartAcp(acpClient, sessionManager);
      if (restartOk) {
        await ctx.reply("✅ Service redémarré avec la nouvelle clé !");
      } else {
        logger.warn("[Auth] ACP restart failed after /setkey");
        await ctx.reply("⚠️ Redémarrage impossible. Le service va réessayer automatiquement.");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[Auth] /setkey validation error: ${msg}`);
      await ctx.reply(`❌ Erreur : ${msg}`);
    }
  };
}

const helpHandler = async (ctx: Context, km?: KeyboardManager) => {
  await ctx.reply(
    "🤖 **Vibe Bot**\n\n" +
    "**Sessions**\n" +
    "/start - Créer une session Vibe\n" +
    "/sessions - Lister / changer de session\n" +
    "/close - Fermer la session en cours\n" +
    "/rename <titre> - Renommer la session\n" +
    "/status - Infos sur la session\n" +
    "/abort - Annuler le prompt en cours (et la file)\n" +
    "/retry - Relancer le dernier prompt\n\n" +
    "**Configuration IA**\n" +
    "/model - Changer de modèle IA\n" +
    "/mode - Changer de mode d'agent\n" +
    "/thinking - Budget de réflexion\n\n" +
    "**Fichiers**\n" +
    "/files - Naviguer dans les fichiers\n" +
    "/cd <chemin> - Changer de dossier de travail\n" +
    "/pwd - Dossier de travail actuel\n\n" +
    "**Tâches**\n" +
    "/todo - Liste des tâches\n" +
    "/todo add <texte> - Ajouter une tâche\n" +
    "/todo done <id> - Marquer faite / non faite\n" +
    "/todo rm <id> - Supprimer une tâche\n" +
    "/todo clear - Effacer les tâches terminées\n\n" +
    "**Compte**\n" +
    "/reauth - Reconnecter la clé Mistral (OAuth)\n" +
    "/setkey <clé> - Définir la clé Mistral\n\n" +
    "*Astuce : les boutons du clavier persistent (🧠 modèle, 📊 contexte, ⚙️ mode, " +
    "💭 thinking, 📁 fichiers) ouvrent directement les menus — le modèle et le " +
    "contexte affichés sont toujours à jour.*",
    {
      parse_mode: "Markdown",
      ...(km ? (km.absorbKeyboard(), { reply_markup: km.getKeyboard() }) : {}),
    },
  );
};

function todoHandler(tm?: TodoManager) {
  return async (ctx: Context) => {
    if (!tm) { await ctx.reply("Gestionnaire de tâches indisponible"); return; }
    const text = ctx.message?.text?.trim() || "/todo";
    const parts = text.split(/\s+/);
    const sub = parts[1];

    if (sub === "add") {
      const todoText = parts.slice(2).join(" ");
      if (!todoText) { await ctx.reply("Usage : `/todo add <texte>`", { parse_mode: "Markdown" }); return; }
      const item = await tm.add(todoText);
      await ctx.reply(`✅ Added #${item.id}: ${item.text}`);
    } else if (sub === "done") {
      const id = parseInt(parts[2], 10);
      if (isNaN(id)) { await ctx.reply("Usage : `/todo done <id>`", { parse_mode: "Markdown" }); return; }
      const ok = await tm.toggle(id);
      await ctx.reply(ok ? `✅ Tâche #${id} mise à jour` : `❌ Tâche #${id} introuvable`);
    } else if (sub === "rm") {
      const id = parseInt(parts[2], 10);
      if (isNaN(id)) { await ctx.reply("Usage : `/todo rm <id>`", { parse_mode: "Markdown" }); return; }
      const ok = await tm.remove(id);
      await ctx.reply(ok ? `✅ Tâche #${id} supprimée` : `❌ Tâche #${id} introuvable`);
    } else if (sub === "clear") {
      await tm.clearDone();
      await ctx.reply("✅ Tâches terminées effacées");
    } else {
      await ctx.reply(tm.format(), { parse_mode: "Markdown" });
    }
  };
}

// === ACP NOTIFICATION HANDLER ===

/** Count +/- lines of a write/edit input for the pinned message diff display. */
function countLineChanges(input: Record<string, unknown>): { additions: number; deletions: number } {
  const linesOf = (v: unknown) => (typeof v === "string" && v.length > 0 ? v.split("\n").length : 0);
  // edit-style old/new strings
  if (typeof input.old_string === "string" || typeof input.new_string === "string") {
    return { additions: linesOf(input.new_string), deletions: linesOf(input.old_string) };
  }
  if (typeof input.before === "string" || typeof input.after === "string") {
    return { additions: linesOf(input.after), deletions: linesOf(input.before) };
  }
  // write-style: whole content is added
  return { additions: linesOf(input.content), deletions: 0 };
}

async function handleAcpNotification(
  msg: unknown,
  bot: Bot<Context>,
  appendProgress: (t: string) => void,
  setPendingPermission: (p: { id: number; sessionId: string } | null) => void,
  toolCallMap: Map<string, { name: string; kind: string; input?: Record<string, unknown> }>,
  changedFiles: Map<string, { additions: number; deletions: number }>,
  toolCountWrapper: { n: number },
  onQuestion?: (sessionId: string, questionText: string, options: string[]) => void,
  onTextChunk?: (text: string) => void,
  onThinkingChunk?: (text: string) => void,
  onUsage?: (usage: { inputTokens: number; outputTokens: number; cost: number }) => void,
  onToolEntry?: (icon: string, label: string) => void,
): Promise<void> {
  const m = msg as Record<string, unknown>;
  const method = m.method as string | undefined;
  const params = m.params as Record<string, unknown> | undefined;
  const chatId = config.telegram.allowedUserId;

  // Permission request → show inline keyboard
  if (method === "session/request_permission" && params) {
    const toolCall = params.toolCall as Record<string, unknown> | undefined;
    const options = params.options as { optionId: string; name: string }[] | undefined;
    if (options) {
      // Look up stored tool call details by toolCallId
      const toolCallId = toolCall?.toolCallId as string || "";
      const stored = toolCallId ? toolCallMap.get(toolCallId) : undefined;
      const toolName = stored?.name || toolCall?.name as string || toolCallId || "unknown";
      const kindLabel = stored?.kind && stored?.kind !== toolName ? ` (${stored.kind})` : "";
      const inputStr = stored?.input ? formatToolInput(toolName, stored.input) : "";
      logger.info(`[Permission] id=${m.id} toolCallId=${toolCallId} toolName=${toolName} stored=${!!stored} inputStr=${!!inputStr}`);
      const kb = new InlineKeyboard();
      for (const o of options) {
        kb.text(o.name, `perm:${m.id}:${o.optionId}`);
      }
      // Register permission BEFORE sending — ensures it's tracked even if Telegram API fails
      setPendingPermission({ id: m.id as number, sessionId: params.sessionId as string });
      const permText = `🔒 **${toolName}**${kindLabel}${inputStr}`;
      try {
        await bot.api.sendMessage(chatId, permText, { parse_mode: "Markdown", reply_markup: kb });
        logger.info(`[Permission] Message sent for id=${m.id}`);
      } catch {
        try { await bot.api.sendMessage(chatId, permText, { reply_markup: kb }); }
        catch (e) { logger.error(`[Permission] Failed to send message for id=${m.id}:`, e); }
      }
    }
    return;
  }

  // Session update
  if (method === "session/update" && params) {
    const update = params.update as Record<string, unknown> | undefined;
    if (!update) return;
    const sessionUpdate = update.sessionUpdate as string;

    if (sessionUpdate === "session_info_update") return;
    if (sessionUpdate === "available_commands_update") return;

    if (sessionUpdate === "agent_thought_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      const text = content?.text as string | undefined;
      if (text && onThinkingChunk) {
        onThinkingChunk(text);
      }
      return;
    }

    if (sessionUpdate === "agent_message_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      const text = content?.text as string | undefined;
      if (text) {
        logger.debug(`[Progress] chunk ${text.length} chars`);
        appendProgress(text);
        if (onTextChunk) onTextChunk(text);
      } else {
        logger.debug("[ACP msg_chunk] no text", JSON.stringify(update).slice(0, 300));
      }
      return;
    }

    if (sessionUpdate === "tool_call") {
      const toolCallId = update.toolCallId as string;
      if (!toolCallId) return;
      const toolName = (update._meta as Record<string, unknown> | undefined)?.tool_name as string || update.title as string;
      const kind = update.kind as string || "";
      let input: Record<string, unknown> | undefined;
      const rawInput = update.rawInput;
      if (typeof rawInput === "string") {
        try { input = JSON.parse(rawInput); } catch { input = undefined; }
      } else if (rawInput && typeof rawInput === "object") {
        input = rawInput as Record<string, unknown>;
      }
      logger.debug(`[ToolCall] id=${toolCallId} name=${toolName} kind=${kind} input=${JSON.stringify(input)}`);
      const existing = toolCallMap.get(toolCallId);
      if (input) {
        // Interactive question — show inline keyboard with options
        if ((kind === "question" || toolName === "question") && Array.isArray(input.options) && input.options.length > 0 && onQuestion) {
          const questionText = (input.question || input.text || input.message || "") as string;
          const options = input.options as string[];
          onQuestion(params.sessionId as string, questionText, options);
          toolCallMap.set(toolCallId, { name: toolName, kind, input });
          return;
        }
        toolCallMap.set(toolCallId, { name: toolName, kind, input });
        toolCountWrapper.n++;
        // Track changed files (+/- line counts) for the pinned message
        const fileKey = (input.filePath || input.path) as string | undefined;
        if (typeof fileKey === "string" && (kind === "write" || kind === "edit" || toolName === "write" || toolName === "write_file" || toolName === "edit")) {
          changedFiles.set(fileKey, countLineChanges(input));
        }
      } else if (!existing) {
        toolCallMap.set(toolCallId, { name: toolName, kind, input: undefined });
        toolCountWrapper.n++;
      }
      // Notify tool entry for live streaming
      if (onToolEntry && input) {
        const icon = TOOL_EMOJI[kind] || TOOL_EMOJI[toolName] || "🛠️";
        const fp = (input?.filePath || input?.path || input?.file_path || "") as string;
        const cmd = (input?.command || input?.code || "") as string;
        const label = fp ? `${toolName} ${fp.slice(0, 200)}` : cmd ? `${toolName} ${cmd.slice(0, 200)}` : toolName;
        onToolEntry(icon, label);
      }
      return;
    }

    if (sessionUpdate === "usage_update") {
      // Usage stats arrive mid-stream, not final – don't finalize here
      const usage = update.usage as Record<string, unknown> | undefined;
      if (usage) {
        const cost = usage.totalCostDollars as number;
        const inp = usage.inputTokens as number;
        const out = usage.outputTokens as number;
        logger.info(`[Usage] in=${inp} out=${out} cost=$${(cost ?? 0).toFixed(4)}`);
        if (onUsage) onUsage({ inputTokens: inp, outputTokens: out, cost: cost ?? 0 });
      }
      return;
    }
  }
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
      // Break after the newline
      out.push(text.slice(start, nl + 1));
      start = nl + 1;
    } else {
      // No newline found, hard break
      out.push(text.slice(start, end));
      start = end;
    }
  }
  return out;
}

function buildToolSummary(map: Map<string, { name: string; kind: string; input?: Record<string, unknown> }>): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [, v] of map) {
    if (!v.input) continue;
    const key = `${v.kind}:${JSON.stringify(v.input)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(formatToolCallLine(v.name, v.kind, v.input));
    if (lines.length >= 5) break;
  }
  if (lines.length === 0) return "";
  let result = lines.join("\n");
  if (result.length > 1500) result = result.slice(0, 1500) + "...";
  return result;
}

function formatToolCallLine(toolName: string, kind: string, input?: Record<string, unknown>): string {
  const icon = TOOL_EMOJI[kind] || TOOL_EMOJI[toolName] || "🛠️";
  const fp = input?.filePath || input?.path || input?.file_path || "";
  if (kind === "read" || kind === "edit" || toolName === "read" || toolName === "edit") {
    const path = typeof fp === "string" ? fp : "";
    return `${icon} **${toolName}** \`${path}\``;
  }
  if (kind === "write" || toolName === "write" || toolName === "write_file") {
    const path = typeof fp === "string" ? fp : "";
    const lines = (input?.content && typeof input.content === "string") ? input.content.split("\n").length : 0;
    const lineInfo = lines > 0 ? ` (+${lines})` : "";
    return `${icon} **${toolName}** \`${path}\`${lineInfo}`;
  }
  if (kind === "bash" || toolName === "bash") {
    const cmd = (input?.command || input?.code || "") as string;
    const c = cmd.slice(0, 300);
    return `${icon} **${toolName}**\n\`\`\`bash\n$ ${c}\n\`\`\``;
  }
  if (kind === "grep" || kind === "search" || toolName === "grep") {
    const q = (input?.query || input?.pattern || "") as string;
    return `${icon} **${toolName}** \`${q}\``;
  }
  if (kind === "glob" || toolName === "glob") {
    const p = (input?.pattern || "") as string;
    return `${icon} **${toolName}** \`${p}\``;
  }
  if (kind === "question" || toolName === "question") {
    const q = (input?.question || input?.text || input?.message || "") as string;
    return `${icon} **${toolName}**\n${escapeMarkdown(q.slice(0, 500))}`;
  }
  // Fallback: show whatever detail we can find
  const detail = (input?.url || input?.name || input?.query || input?.command || input?.path || fp || input?.text || "") as string;
  if (detail) return `${icon} **${toolName}** \`${String(detail).slice(0, 300)}\``;
  return `${icon} **${toolName}**`;
}

async function replyWithFallback(ctx: Context, text: string): Promise<void> {
  try {
    await ctx.reply(text, { parse_mode: "Markdown" });
  } catch {
    try { await ctx.reply(text); } catch (e) { logger.warn("[Bot] Failed to send text:", e); }
  }
}

function escapeMarkdown(text: string): string {
  return text.replace(/([_*[\]()~`>#+\-=|{}.!])/g, "\\$1");
}

function formatToolInput(toolName: string, input: Record<string, unknown>): string {
  const fp = input.filePath as string || input.path as string || input.file_path as string || "";
  if (toolName === "bash" || toolName === "execute") {
    const cmd = input.command as string || input.code as string || "";
    if (cmd) return `\n\`\`\`bash\n$ ${cmd.slice(0, 1000)}\n\`\`\``;
  }
  if (/^(read|write|write_file|edit)$/.test(toolName)) {
    if (fp) return `\n📄 \`${fp.slice(0, 300)}\``;
  }
  if (toolName === "search" || toolName === "grep") {
    const q = input.query as string || input.pattern as string || "";
    if (q) return `\n🔍 \`${q.slice(0, 300)}\``;
  }
  if (toolName === "glob") {
    const p = input.pattern as string || "";
    if (p) return `\n🔎 \`${p.slice(0, 300)}\``;
  }
  const fallback = JSON.stringify(input).slice(0, 500);
  return fallback ? `\n\`${fallback}\`` : "";
}
