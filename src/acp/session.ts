import { promises as fs } from "node:fs";
import { join } from "node:path";
import { logger } from "../utils/logger.js";
import { config } from "../config.js";
import type { AcpClient } from "./client.js";
import type { ACPModel, ACPMode, ACPConfigOption, ACPSessionInfo } from "./protocol.js";

const DATA_DIR = join(process.cwd(), "data");
const LAST_SESSION_FILE = join(DATA_DIR, "last-session.json");
const SESSION_HISTORY_FILE = join(DATA_DIR, "session-history.json");
const SESSION_HISTORY_MAX = 25;

export interface PersistedSession {
  sessionId: string;
  cwd: string;
  title?: string;
}

type ModelsState = NonNullable<SessionState["models"]>;
type ModesState = NonNullable<SessionState["modes"]>;

/** Shape of the responses returned by the ACP client (unknown at the protocol boundary). */
interface SessionResponse {
  sessionId?: string;
  models?: ModelsState;
  modes?: ModesState;
  configOptions?: ACPConfigOption[];
  sessions?: ACPSessionInfo[];
}

export class SessionManager {
  private client: AcpClient;
  private sessions = new Map<string, SessionState>();
  private currentId: string | null = null;

  constructor(client: AcpClient) {
    this.client = client;
  }

  async loadLastSession(): Promise<PersistedSession | null> {
    try {
      const raw = await fs.readFile(LAST_SESSION_FILE, "utf-8");
      return JSON.parse(raw) as PersistedSession;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        logger.debug("[Session] No last-session.json yet");
      } else {
        logger.warn(`[Session] last-session.json unreadable: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }

  /** Recently active bot sessions, most recent first, for boot restore fallback. */
  async loadSessionHistory(): Promise<PersistedSession[]> {
    try {
      const raw = await fs.readFile(SESSION_HISTORY_FILE, "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (e): e is PersistedSession =>
            !!e && typeof e === "object" && typeof (e as PersistedSession).sessionId === "string",
        );
      }
      return [];
    } catch {
      return [];
    }
  }

  private tmpSeq = 0;
  private writeQueues = new Map<string, Promise<void>>();

  /** Serialize read-modify-write operations per file (history is read then
   *  written; concurrent loads must not lose entries). */
  private enqueueWrite(file: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.writeQueues.get(file) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.writeQueues.set(file, next.catch(() => {}));
    return next;
  }

  private async atomicWrite(file: string, content: string): Promise<void> {
    // Unique temp name: concurrent writes to the same file (e.g. two session
    // loads racing during a restart) must not rename each other's temp file.
    const tmp = `${file}.tmp.${process.pid}.${++this.tmpSeq}`;
    await fs.writeFile(tmp, content);
    await fs.rename(tmp, file);
  }

  private async saveLastSession(): Promise<void> {
    if (!this.currentId) return;
    await this.enqueueWrite(LAST_SESSION_FILE, async () => {
      if (!this.currentId) return;
      try {
        await fs.mkdir(DATA_DIR, { recursive: true });
        const s = this.sessions.get(this.currentId);
        const data: PersistedSession = {
          sessionId: this.currentId,
          cwd: s?.cwd || "",
          title: s?.title,
        };
        await this.atomicWrite(LAST_SESSION_FILE, JSON.stringify(data, null, 2));
      } catch (err) {
        logger.warn("[Session] Failed to persist session:", err);
      }
    });
  }

  private async recordSessionHistory(id: string): Promise<void> {
    await this.enqueueWrite(SESSION_HISTORY_FILE, async () => {
      try {
        await fs.mkdir(DATA_DIR, { recursive: true });
        let history: PersistedSession[] = [];
        try {
          const raw = await fs.readFile(SESSION_HISTORY_FILE, "utf-8");
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) history = parsed as PersistedSession[];
        } catch {
          // Fresh history
        }
        const s = this.sessions.get(id);
        history = history.filter((h) => h?.sessionId !== id);
        history.unshift({ sessionId: id, cwd: s?.cwd || "", title: s?.title });
        if (history.length > SESSION_HISTORY_MAX) history = history.slice(0, SESSION_HISTORY_MAX);
        await this.atomicWrite(SESSION_HISTORY_FILE, JSON.stringify(history, null, 2));
      } catch (err) {
        logger.warn("[Session] Failed to record session history:", err);
      }
    });
  }

  get currentSessionId(): string | null {
    return this.currentId;
  }

  set currentSessionId(id: string | null) {
    this.currentId = id;
    if (id) {
      void this.saveLastSession();
      void this.recordSessionHistory(id);
    }
  }

  get current(): SessionState | undefined {
    return this.currentId ? this.sessions.get(this.currentId) : undefined;
  }

  async loadSession(sessionId: string, cwd: string, opts?: { silent?: boolean; preserveCurrent?: boolean }): Promise<string> {
    const resp = (opts?.silent
      ? await this.client.loadSession(sessionId, cwd, { silent: true })
      : await this.client.loadSession(sessionId, cwd)) as SessionResponse | null;
    const prev = this.sessions.get(sessionId);
    this.sessions.set(sessionId, {
      id: sessionId,
      cwd,
      title: prev?.title,
      models: resp?.models ?? prev?.models,
      modes: resp?.modes ?? prev?.modes,
      configOptions: resp?.configOptions ?? prev?.configOptions,
    });
    if (!opts?.preserveCurrent || this.currentId === sessionId) {
      this.currentId = sessionId;
    }
    if (this.currentId === sessionId) {
      await this.saveLastSession();
      await this.recordSessionHistory(sessionId);
    }
    logger.info(`[Session] loaded ${sessionId.slice(0, 8)}...`);
    return sessionId;
  }

  async createSession(cwd: string): Promise<string> {
    const resp = await this.client.newSession(cwd) as SessionResponse | null;
    if (!resp?.sessionId) throw new Error(`Invalid response: ${JSON.stringify(resp)}`);
    this.sessions.set(resp.sessionId, {
      id: resp.sessionId,
      cwd,
      models: resp.models,
      modes: resp.modes,
      configOptions: resp.configOptions,
    });
    this.currentId = resp.sessionId;
    await this.saveLastSession();
    await this.recordSessionHistory(resp.sessionId);
    logger.info(`[Session] created ${resp.sessionId}`);
    return resp.sessionId;
  }

  async updateCwd(sessionId: string, newCwd: string): Promise<void> {
    // vibe-acp has no session cwd config option; it sets cwd on session/load (and session/new).
    // Reload the session in the new directory so the agent actually runs there.
    // silent=true suppresses history-replay notifications that would pollute the UI/streamer.
    try {
      await this.loadSession(sessionId, newCwd, { silent: true, preserveCurrent: this.currentId !== sessionId });
      logger.info(`[Session] cwd updated via reload: ${sessionId.slice(0, 8)}... -> ${newCwd}`);
    } catch (err) {
      // Fallback: persist locally so at least restart restores the intended directory
      const s = this.sessions.get(sessionId);
      if (s) s.cwd = newCwd;
      if (this.currentId === sessionId) await this.saveLastSession();
      logger.warn(`[Session] cwd reload failed, saved locally: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  async syncRemoteSessions(): Promise<void> {
    try {
      const resp = await this.client.listSessions() as SessionResponse | null;
      const sessions = resp?.sessions ?? [];
      for (const s of sessions) {
        if (!this.sessions.has(s.sessionId)) {
          this.sessions.set(s.sessionId, {
            id: s.sessionId,
            cwd: s.cwd || config.vibe.projectDir,
            title: s.title,
          });
        }
      }
    } catch (err) {
      logger.warn("[Session] Failed to load remote sessions:", err);
    }
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    const resp = await this.client.setModel(sessionId, modelId) as SessionResponse | null;
    if (resp === null) throw new Error(`Server refused model change to "${modelId}"`);
    const s = this.sessions.get(sessionId);
    if (s) {
      if (resp?.models) {
        s.models = resp.models;
      } else if (s.models) {
        s.models.currentModelId = modelId;
      }
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const resp = await this.client.setMode(sessionId, modeId) as SessionResponse | null;
    if (resp === null) throw new Error(`Server refused mode change to "${modeId}"`);
    const s = this.sessions.get(sessionId);
    if (s) {
      if (resp?.modes) {
        s.modes = resp.modes;
      } else if (s.modes) {
        s.modes.currentModeId = modeId;
      }
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    const resp = await this.client.setConfigOption(sessionId, configId, value) as SessionResponse | null;
    if (resp === null) throw new Error(`Server refused config change for "${configId}"`);
    const s = this.sessions.get(sessionId);
    if (s && resp?.configOptions) s.configOptions = resp.configOptions;
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.client.closeSession(sessionId);
    this.sessions.delete(sessionId);
    if (this.currentId === sessionId) {
      this.currentId = null;
      try { await fs.unlink(LAST_SESSION_FILE); } catch { /* ignore */ }
    }
  }

  async listSessions(): Promise<{ sessions: ACPSessionInfo[] }> {
    const resp = await this.client.listSessions() as SessionResponse | null;
    const sessions = resp?.sessions ?? [];

    for (const s of sessions) {
      if (!this.sessions.has(s.sessionId)) {
        this.sessions.set(s.sessionId, {
          id: s.sessionId,
          cwd: s.cwd || config.vibe.projectDir,
          title: s.title,
        });
      }
    }

    return { sessions };
  }

  async setTitle(sessionId: string, title: string): Promise<void> {
    await this.client.setTitle(sessionId, title);
    const s = this.sessions.get(sessionId);
    if (s) {
      s.title = title;
      if (this.currentId === sessionId) {
        await this.saveLastSession();
      }
    }
  }

  async sendPrompt(sessionId: string, text: string): Promise<void> {
    await this.client.sendPrompt(sessionId, text);
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }
}

export interface SessionState {
  id: string;
  cwd: string;
  title?: string;
  models?: { availableModels: ACPModel[]; currentModelId: string };
  modes?: { availableModes: ACPMode[]; currentModeId: string };
  configOptions?: ACPConfigOption[];
}
