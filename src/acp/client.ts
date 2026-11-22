import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logger } from "../utils/logger.js";
import type { JsonRpcResponse, JsonRpcNotification } from "./protocol.js";

type MessageHandler = (msg: JsonRpcResponse | JsonRpcNotification) => void;
type DisconnectHandler = () => void;
type ContextUpdateHandler = (chars: number, messages: number) => void;

const REQUEST_TIMEOUT = 0; // 0 = disabled (no timeout on ACP requests)

function loadMistralKey(): string | undefined {
  try {
    const file = readFileSync(join(homedir(), ".vibe", ".env"), "utf-8");
    const m = file.match(/MISTRAL_API_KEY=['"]?([^'"\n]+)/);
    return m?.[1];
  } catch { return undefined; }
}

export class AcpClient {
  private proc: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private msgHandler: MessageHandler | null = null;
  private disconnectHandler: DisconnectHandler | null = null;
  private stderrBuffer = "";
  private stderrLineCount = 0;
  private _contextChars = 0;
  private _contextMessages = 0;
  private _skipNextAutoRestart = false;
  private _initialized = false;
  private _suppressNotifications = 0;
  private contextUpdateHandler: ContextUpdateHandler | null = null;

  get contextChars(): number { return this._contextChars; }
  get contextMessages(): number { return this._contextMessages; }

  onMessage(h: MessageHandler) { this.msgHandler = h; }
  onDisconnect(h: DisconnectHandler) { this.disconnectHandler = h; }
  onContextUpdate(h: ContextUpdateHandler) { this.contextUpdateHandler = h; }

  async start(): Promise<void> {
    // Clear stale stderr from previous ACP instance
    this.stderrBuffer = "";
    this.stderrLineCount = 0;
    this._initialized = false;
    logger.info("[ACP] Starting vibe-acp...");
    const bin = process.env.VIBE_PATH || ".venv/bin/vibe-acp";
    const cwd = process.env.VIBE_CWD || process.cwd();
    const env: Record<string, string | undefined> = { ...process.env };
    // ~/.vibe/.env is the canonical key source (updated by /setkey, key-paste, /reauth).
    // Prefer it over process.env which may have a stale key from systemd's EnvironmentFile.
    const vibeKey = loadMistralKey();
    if (vibeKey) {
      env.MISTRAL_API_KEY = vibeKey;
    }

    this.proc = spawn(bin, [], { cwd, stdio: ["pipe", "pipe", "pipe"], env, detached: true });

    this.proc.on("error", (err) => {
      logger.error("[ACP] spawn error:", err.message);
      this.disconnectHandler?.();
    });
    this.proc.on("exit", (code) => {
      logger.warn(`[ACP] exited code ${code}`);
      this.rejectAllPending(new Error(`ACP process exited with code ${code}`));
      if (code !== 0 && !this._skipNextAutoRestart) this.disconnectHandler?.();
      this._skipNextAutoRestart = false;
    });

    this.rl = createInterface({ input: this.proc.stdout!, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.onLine(line));

    this.proc.stderr!.on("data", (d: Buffer) => {
      const chunk = d.toString();
      this.stderrBuffer += chunk;
      this.stderrLineCount += chunk.split("\n").length - 1;
      // Keep only last ~30 lines
      if (this.stderrLineCount > 60) {
        const lines = this.stderrBuffer.split("\n");
        this.stderrBuffer = lines.slice(-30).join("\n");
        this.stderrLineCount = 30;
      }
      const t = chunk.trim();
      if (t) {
        logger.debug(`[ACP stderr] ${t}`);
        // Parse context metrics from telemetry
        const charsMatch = t.match(/nb_context_chars['"}]?\s*[:=]\s*(\d+)/);
        if (charsMatch) this._contextChars = parseInt(charsMatch[1], 10);
        const msgMatch = t.match(/nb_context_messages['"}]?\s*[:=]\s*(\d+)/);
        if (msgMatch) this._contextMessages = parseInt(msgMatch[1], 10);
        if (charsMatch || msgMatch) {
          this.contextUpdateHandler?.(this._contextChars, this._contextMessages);
        }
      }
    });

    await new Promise((r) => setTimeout(r, 1500));
    logger.info("[ACP] vibe-acp ready");
  }

  private onLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    try {
      const msg = JSON.parse(line);
      const id = msg.id;
      const method = msg.method;
      logger.debug(`[ACP <<<] ${JSON.stringify({ id, method, hasResult: "result" in msg, hasError: "error" in msg })}`);

      // Server-to-client request (permission, fs, terminal)
      if (id != null && method) {
        this.msgHandler?.(msg);
        return;
      }

      // Response to our request
      if (id != null) {
        const cb = this.pending.get(id);
        if (cb) {
          this.pending.delete(id);
          if (msg.error) {
            let detail = msg.error.message || "";
            if (msg.error.data) {
              const dataStr = typeof msg.error.data === "string" ? msg.error.data : JSON.stringify(msg.error.data);
              if (dataStr !== detail) detail += ` — ${dataStr.slice(0, 500)}`;
            }
            // Attach recent stderr if error has no useful detail
            if ((!detail || detail === "Internal error") && this.stderrBuffer) {
              const last = this.stderrBuffer.split("\n").filter(Boolean).slice(-3).join("; ");
              if (last) detail += ` [stderr: ${last.slice(0, 300)}]`;
            }
            cb.reject(new Error(`RPC ${msg.error.code}: ${detail || "Internal error"}`));
          } else {
            cb.resolve(msg.result);
          }
        }
        return;
      }

      // Notification
      if (this._suppressNotifications === 0) {
        this.msgHandler?.(msg);
      }
    } catch {
      logger.warn("[ACP] parse error:", line.slice(0, 200));
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, cb] of this.pending) {
      cb.reject(err);
    }
    this.pending.clear();
  }

  private async request(method: string, params?: Record<string, unknown>, opts?: { suppressNotifications?: boolean }): Promise<unknown> {
    const id = this.nextId++;
    if (opts?.suppressNotifications) this._suppressNotifications++;
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");

        if (REQUEST_TIMEOUT > 0) {
          setTimeout(() => {
            const cb = this.pending.get(id);
            if (cb) {
              this.pending.delete(id);
              cb.reject(new Error(`ACP request timeout: ${method}`));
            }
          }, REQUEST_TIMEOUT);
        }
      });
    } finally {
      if (opts?.suppressNotifications) this._suppressNotifications--;
    }
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  isConnected(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  // === ACP methods ===

  async initialize(): Promise<unknown> {
    if (this._initialized) {
      logger.debug("[ACP] already initialized");
      return undefined;
    }
    logger.info("[ACP] initialize");
    const r = await this.request("initialize", {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "vibe-telegram-bot", version: "0.1.0" },
    });
    this._initialized = true;
    logger.info("[ACP] initialized");
    return r;
  }

  async newSession(cwd: string): Promise<unknown> {
    logger.info(`[ACP] newSession ${cwd}`);
    return this.request("session/new", { cwd, mcpServers: [] });
  }

  async loadSession(sessionId: string, cwd: string, opts?: { silent?: boolean }): Promise<unknown> {
    logger.info(`[ACP] loadSession ${sessionId.slice(0, 8)}...`);
    return this.request("session/load", { sessionId, cwd, mcpServers: [] }, { suppressNotifications: opts?.silent });
  }

  async setModel(sessionId: string, modelId: string): Promise<unknown> {
    logger.info(`[ACP] setModel ${sessionId.slice(0, 8)}... -> ${modelId}`);
    return this.request("session/set_model", { sessionId, modelId });
  }

  async setMode(sessionId: string, modeId: string): Promise<unknown> {
    logger.info(`[ACP] setMode ${sessionId.slice(0, 8)}... -> ${modeId}`);
    return this.request("session/set_mode", { sessionId, modeId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    logger.debug(`[ACP] setConfig ${configId}=${value}`);
    return this.request("session/set_config_option", { sessionId, configId, value });
  }

  async sendPrompt(sessionId: string, text: string): Promise<unknown> {
    logger.info(`[ACP] sendPrompt ${sessionId.slice(0, 8)}...`);
    return this.request("session/prompt", {
      sessionId, prompt: [{ type: "text", text }],
    });
  }

  async respondPermission(id: number, optionId: string): Promise<void> {
    logger.debug(`[ACP] respondPermission ${id} -> ${optionId}`);
    this.proc?.stdin?.write(JSON.stringify({
      jsonrpc: "2.0", id,
      result: { outcome: { outcome: "selected", optionId } },
    }) + "\n");
  }

  respondPermissionError(id: number): void {
    logger.debug(`[ACP] respondPermissionError ${id}`);
    this.proc?.stdin?.write(JSON.stringify({
      jsonrpc: "2.0", id,
      error: { code: -32000, message: "Permission timeout" },
    }) + "\n");
  }

  async closeSession(sessionId: string): Promise<unknown> {
    logger.info(`[ACP] closeSession ${sessionId.slice(0, 8)}...`);
    return this.request("session/close", { sessionId });
  }

  async listSessions(cursor?: string, cwd?: string): Promise<unknown> {
    logger.debug("[ACP] listSessions");
    return this.request("session/list", { cursor, cwd } as Record<string, unknown>);
  }

  cancelPrompt(sessionId: string): void {
    logger.info(`[ACP] cancelPrompt ${sessionId.slice(0, 8)}...`);
    this.sendNotification("session/cancel", { sessionId });
  }

  async setTitle(sessionId: string, title: string): Promise<unknown> {
    logger.info(`[ACP] setTitle ${sessionId.slice(0, 8)}... -> ${title}`);
    return this.request("_session/set_title", { sessionId, title });
  }

  getRecentStderr(): string {
    return this.stderrBuffer;
  }

  stop(skipAutoRestart?: boolean): void {
    logger.info("[ACP] stop");
    if (skipAutoRestart) this._skipNextAutoRestart = true;
    this.rejectAllPending(new Error("ACP client stopped"));
    const oldProc = this.proc;
    oldProc?.kill("SIGTERM");
    this.rl?.close();
    this.proc = null;
    this.rl = null;
    if (oldProc) {
      setTimeout(() => { if (!oldProc.killed) oldProc.kill("SIGKILL"); }, 3000);
    }
  }
}
