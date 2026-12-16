import fs from "node:fs";
import { Bot } from "grammy";
import { config } from "./config.js";
import { setLogLevel, logger } from "./utils/logger.js";
import { AcpClient } from "./acp/client.js";
import { SessionManager, type PersistedSession } from "./acp/session.js";
import { TodoManager } from "./todo.js";
import { createBot, botRuntime } from "./bot/index.js";
import { startAutoUpdate } from "./update.js";
import {
  loadApiKey,
  validateApiKey,
  startSignIn,
  pollAndExchange,
  saveApiKey,
} from "./acp/auth.js";

const LOCK_FILE = "/tmp/vibe-telegram-bot.pid";
const SHUTDOWN_TIMEOUT_MS = 10_000;

function checkLock(): void {
  try {
    const existing = fs.readFileSync(LOCK_FILE, "utf-8").trim();
    const pid = parseInt(existing, 10);
    if (pid > 0) {
      try {
        process.kill(pid, 0);
        logger.error(`[Lock] Another instance already running (PID ${pid}). Exiting.`);
        process.exit(1);
      } catch {
        // Stale lock — PID is dead, we can proceed
      }
    }
  } catch {
    // No lock file — proceed
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid), "utf-8");
}

function removeLock(): void {
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {
    // Ignore if file doesn't exist
  }
}

async function ensureValidApiKey(
  onKeyRenewed?: () => void,
): Promise<boolean> {
  const key = loadApiKey();
  if (key) {
    const result = await validateApiKey(key);
    if (result === true) {
      logger.info("[Auth] API key is valid");
      return true;
    }
    if (result === null) {
      logger.warn("[Auth] API key validation skipped (network), proceeding");
      return true;
    }
    logger.warn("[Auth] API key is invalid (rejected by server)");
  }

  logger.warn("[Auth] API key missing or invalid, starting sign-in flow...");

  let signInUrl: string;
  try {
    const attempt = await startSignIn();
    signInUrl = attempt.signInUrl;
  } catch (err) {
    logger.error("[Auth] Failed to start sign-in process:", err);
    return false;
  }

  const authBot = new Bot(config.telegram.token);
  await authBot.api.sendMessage(
    config.telegram.allowedUserId,
    `🔑 Clé API Mistral invalide.\nClique ici pour te reconnecter (valide 10 min) :\n${signInUrl}\n\n⚠️ Tu peux aussi coller une clé API existante ici directement.`,
    { link_preview_options: { is_disabled: true } },
  );

  // Start background polling — don't block startup
  pollAndExchange()
    .then((newKey) => {
      saveApiKey(newKey);
      process.env.MISTRAL_API_KEY = newKey;
      logger.info("[Auth] API key renewed successfully");
      return authBot.api.sendMessage(
        config.telegram.allowedUserId,
        "✅ Clé API renouvelée avec succès ! Redémarrage du service...",
      );
    })
    .then(() => {
      if (onKeyRenewed) onKeyRenewed();
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[Auth] Poll failed: ${msg}`);
      return authBot.api.sendMessage(
        config.telegram.allowedUserId,
        `❌ Renouvellement de clé API impossible : ${msg}\n\n⚠️ Tu peux aussi obtenir une clé manuellement sur https://console.mistral.ai et l'envoyer ici.`,
      );
    });

  return false;
}

async function main(): Promise<void> {
  checkLock();
  setLogLevel(config.server.logLevel);

  logger.info("Starting Vibe Telegram Bot...");
  logger.info(`Allowed User ID: ${config.telegram.allowedUserId}`);
  logger.info(`Project directory: ${config.vibe.projectDir}`);

  // Attend 3s pour éviter de concurrencer les autres bots Telegram au démarrage
  await new Promise((r) => setTimeout(r, 3000));

  const acpClient = new AcpClient();
  const sessionManager = new SessionManager(acpClient);
  const todoManager = new TodoManager();
  await todoManager.load();

  let shuttingDown = false;

  acpClient.onDisconnect(async () => {
    logger.error("[ACP] Disconnected from vibe-acp");
    if (shuttingDown) return;

    logger.info("[ACP] Attempting restart in 3 seconds...");
    await new Promise((r) => setTimeout(r, 3000));
    if (shuttingDown) return;

    try {
      await acpClient.start();
      await acpClient.initialize();
      logger.info("[ACP] Reconnected successfully");

      // Reload current session on the new ACP server
      const sid = sessionManager.currentSessionId;
      if (sid) {
        const cwd = sessionManager.current?.cwd || config.vibe.projectDir;
        try {
          await sessionManager.loadSession(sid, cwd, { silent: true });
          logger.info(`[Session] Reloaded after reconnect: ${sid.slice(0, 8)}...`);
        } catch {
          logger.warn(`[Session] Reload failed after reconnect, creating new`);
          await sessionManager.createSession(cwd);
        }
      }
    } catch (err) {
      logger.error("[ACP] Reconnection failed:", err);
    }
  });

  await ensureValidApiKey(async () => {
    // Key was renewed in background — restart ACP to pick it up
    if (!shuttingDown) {
      logger.info("[Auth] Restarting ACP with new API key...");
      acpClient.stop(true);
      await new Promise((r) => setTimeout(r, 1000));
      try {
        await acpClient.start();
        await acpClient.initialize();
        logger.info("[Auth] ACP restarted with new API key");
      } catch (err) {
        logger.error("[Auth] Failed to restart ACP:", err);
      }
    }
  });

  await acpClient.start();

  try {
    await acpClient.initialize();
  } catch (err) {
    logger.warn(`[ACP] Initialization: ${err}`);
    // Continue anyway — prompts will fail with bad key but bot is up for other commands
  }

  // Restore the previously active session: saved file first, then session
  // history (dedup), then the most recent remote sessions, then fresh.
  const restoreOk = (cwd: string): boolean => {
    try {
      return !!cwd && fs.statSync(cwd).isDirectory();
    } catch {
      return false;
    }
  };
  const [saved, history] = await Promise.all([
    sessionManager.loadLastSession(),
    sessionManager.loadSessionHistory(),
  ]);
  const candidates: PersistedSession[] = [];
  if (saved?.sessionId && saved.sessionId.length > 5 && restoreOk(saved.cwd)) candidates.push(saved);
  for (const h of history) {
    if (h.sessionId && restoreOk(h.cwd) && candidates.every((c) => c.sessionId !== h.sessionId)) {
      candidates.push({ sessionId: h.sessionId, cwd: h.cwd || config.vibe.projectDir, title: h.title });
    }
  }
  let sessionOk = false;
  for (const cand of candidates.slice(0, 6)) {
    try {
      await sessionManager.loadSession(cand.sessionId, cand.cwd || config.vibe.projectDir, { silent: true });
      logger.info(`[Session] Restored session ${cand.sessionId.slice(0, 8)}... (active before restart)`);
      sessionOk = true;
      break;
    } catch (err) {
      logger.warn(
        `[Session] Restore of ${cand.sessionId.slice(0, 8)}... failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!sessionOk) {
    // Fall back to the most recent remote sessions (up to 4)
    try {
      const { sessions } = await sessionManager.listSessions();
      for (const remote of sessions.slice(-4).reverse()) {
        const dir = remote.cwd || config.vibe.projectDir;
        if (!restoreOk(dir)) {
          logger.warn(`[Session] Remote session ${remote.sessionId.slice(0, 8)}... cwd gone (${dir})`);
          continue;
        }
        try {
          await sessionManager.loadSession(remote.sessionId, dir, { silent: true });
          logger.info(`[Session] Restored most recent remote session ${remote.sessionId.slice(0, 8)}...`);
          sessionOk = true;
          break;
        } catch {
          logger.warn(`[Session] Remote session ${remote.sessionId.slice(0, 8)}... not loadable`);
        }
      }
    } catch {
      logger.warn("[Session] listSessions failed, creating fresh session");
    }
  }
  if (!sessionOk) {
    try {
      await sessionManager.createSession(config.vibe.projectDir);
      logger.info("[Session] Created fresh session");
    } catch (err2) {
      logger.error("[Session] Failed to create session:", err2);
    }
  }
  // Sync remote sessions for /sessions listing (best-effort)
  sessionManager.syncRemoteSessions().catch(() => {});

  const bot = await createBot(acpClient, sessionManager, todoManager);

  // Scheduled source updates (git pull + build + safe restart), skipped
  // while a prompt runs and after a shutdown signal.
  startAutoUpdate({ isBusy: () => botRuntime.busy, shouldStop: () => shuttingDown });

  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down...`);
    shuttingDown = true;
    removeLock();

    setTimeout(() => {
      logger.warn(`Shutdown timeout (${SHUTDOWN_TIMEOUT_MS}ms), forcing exit.`);
      process.exit(0);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
      bot.stop();
    } catch (err) {
      logger.warn("Failed to stop bot:", err);
    }

    acpClient.stop();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("exit", removeLock);

  await bot.start({
    onStart: (botInfo) => {
      logger.info(`Bot @${botInfo.username} started!`);
      logger.info("Send /start in Telegram to begin.");
    },
  });
}

void main().catch((err) => {
  logger.error("Fatal error:", err);
  removeLock();
  process.exit(1);
});
