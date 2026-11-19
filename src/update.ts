import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "./utils/logger.js";
import { config } from "./config.js";

const exec = promisify(execFile);

// Never check for updates more often than this, whatever AUTO_UPDATE_MINUTES says
const MIN_INTERVAL_MS = 5 * 60_000;
// First check after boot: let session restore and the ACP child settle first
const FIRST_CHECK_DELAY_MS = 120_000;

export type UpdateDecision = "update" | "disabled" | "busy" | "dirty-tree" | "up-to-date";

/** Pure decision core for the auto-updater. */
export function decideUpdate(opts: {
  enabled: boolean;
  busy: boolean;
  dirty: boolean;
  commitsBehind: number;
}): UpdateDecision {
  if (!opts.enabled) return "disabled";
  if (opts.busy) return "busy";
  if (opts.dirty) return "dirty-tree";
  if (opts.commitsBehind <= 0) return "up-to-date";
  return "update";
}

export interface AutoUpdateOptions {
  /** True while a prompt is running — updates are postponed, never forced. */
  isBusy: () => boolean;
  /** True once a shutdown signal was received. */
  shouldStop: () => boolean;
}

let updateInFlight = false;

const GIT_RETRIES = 3;
const GIT_RETRY_DELAY_MS = 1_500;

/**
 * Run git with a small retry loop. git status spawns worker threads and can
 * hit transient EAGAIN ("Ressource temporairement non disponible") on a busy
 * box; a short backoff turns that into a non-event.
 * --no-optional-locks: status must stay a pure read (no index writes).
 */
async function git(args: string[], repo: string): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= GIT_RETRIES; attempt++) {
    try {
      const { stdout } = await exec("git", ["--no-optional-locks", "-C", repo, ...args], {
        timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (err) {
      lastErr = err;
      if (attempt < GIT_RETRIES) {
        logger.warn(`[Update] git ${args[0]} failed (attempt ${attempt}/${GIT_RETRIES}), retrying...`);
        await new Promise((r) => setTimeout(r, GIT_RETRY_DELAY_MS));
      }
    }
  }
  throw lastErr;
}

function fileMtime(path: string): number | null {
  try {
    return statSync(join(process.cwd(), path)).mtimeMs;
  } catch {
    return null;
  }
}

async function runUpdateCycle(opts: AutoUpdateOptions): Promise<void> {
  if (updateInFlight) return;
  if (opts.shouldStop()) return;
  updateInFlight = true;
  try {
    const branch = config.autoUpdate.branch;
    await git(["fetch", "origin", branch], process.cwd());
    const behind = parseInt(await git(["rev-list", "--count", `HEAD..origin/${branch}`], process.cwd()), 10) || 0;
    // -uno: untracked scratch dirs (e.g. .kilo/) must never count as dirty.
    const dirty = (await git(["status", "--porcelain", "-uno"], process.cwd())).length > 0;
    const decision = decideUpdate({ enabled: true, busy: opts.isBusy(), dirty, commitsBehind: behind });
    logger.info(`[Update] ${decision} (behind=${behind}, dirty=${dirty})`);
    if (decision !== "update") return;

    await git(["pull", "--ff-only", "origin", branch], process.cwd());
    logger.info(`[Update] pulled origin/${branch}`);

    const lockBefore = fileMtime("package-lock.json");
    await exec("npm", ["install", "--no-audit", "--no-fund"], { cwd: process.cwd(), timeout: 300_000 });
    if (fileMtime("package-lock.json") !== lockBefore) {
      logger.info("[Update] dependencies were updated (package-lock.json changed)");
    }

    await exec("npm", ["run", "build"], { cwd: process.cwd(), timeout: 300_000 });
    logger.info("[Update] build OK");

    if (process.env.NODE_ENV === "production") {
      // systemd keeps this unit alive: restart.sh stops the current process,
      // systemd restarts it on the freshly built dist. Detached so the script
      // survives our own SIGTERM.
      logger.info("[Update] restarting via ./restart.sh");
      const child: ChildProcess = spawn("./restart.sh", [], { cwd: process.cwd(), detached: true, stdio: "ignore" });
      child.unref();
    } else {
      logger.info("[Update] dev mode — code pulled and built, restart manually (npm run dev)");
    }
  } catch (err) {
    const e = err as { code?: string | number; signal?: string; killed?: boolean };
    // On execFile failures node embeds stderr in err.message after a newline
    // (the e.stderr property itself is undefined), so logging the full
    // message is what surfaces git/npm errors. exit=null + signal=SIGTERM
    // means the timeout killed the command.
    const errParts = [
      `cwd=${process.cwd()}`,
      e.code !== undefined ? `exit=${JSON.stringify(e.code)}` : null,
      e.signal ? `signal=${e.signal}` : null,
      e.killed != null ? `killed=${e.killed}` : null,
    ].filter(Boolean).join(", ");
    logger.error(`[Update] failed — keeping current build: ${String(err instanceof Error ? err.message : err)} (${errParts})`);
  } finally {
    updateInFlight = false;
  }
}

/** Start the periodic background update check. Returns null if disabled. */
export function startAutoUpdate(opts: AutoUpdateOptions): void {
  if (!config.autoUpdate.enabled) {
    logger.info("[Update] auto-update disabled (AUTO_UPDATE=0)");
    return;
  }
  const interval = Math.max(config.autoUpdate.intervalMinutes * 60_000, MIN_INTERVAL_MS);
  const minutes = Math.round(interval / 60_000);
  logger.info(`[Update] auto-update enabled — checks origin every ${minutes} min`);
  setTimeout(() => { void runUpdateCycle(opts); }, FIRST_CHECK_DELAY_MS).unref();
  setInterval(() => { void runUpdateCycle(opts); }, interval).unref();
}
