#!/usr/bin/env bash
set -euo pipefail

# ────────────────────────────────────────────────────────────
# restart.sh – Redémarrage propre du Vibe Telegram Bot
#
# Usage:  ./restart.sh                (redémarrage normal)
#         ./restart.sh --build        (build + restart)
#         ./restart.sh --hard         (SIGKILL du MainPID si stuck)
#
# SÉCURITÉ (incident 2026-12-16) : ce script ne cherche JAMAIS un
# processus par dossier de travail (cwd), par nom "node" ou par
# pkill/pgrep. Un autre agent (FreePi) travaillant dans ce dossier
# a été tué par l'ancien fallback "premier node dont le cwd est
# BOT_DIR". Ici, seul le MainPID exact de l'unité systemd
# vibe-telegram-bot.service est signalé, après vérification que
# son cgroup appartient bien à cette unité. systemd
# (Restart=always) relance ensuite le service.
# ────────────────────────────────────────────────────────────

BOT_DIR="$(cd "$(dirname "$0")" && pwd)"
UNIT="vibe-telegram-bot.service"
WAIT_TIMEOUT=40

log()  { echo "[$(date '+%H:%M:%S')] $*"; }
err()  { echo "[$(date '+%H:%M:%S')] ERROR: $*" >&2; }

# ── PID exact du service, ou rien ──
# Affiche uniquement le MainPID de l'unité sur stdout.
service_pid() {
  local pid
  pid="$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null || true)"
  case "$pid" in
    ''|*[!0-9]*|0|1) return 1 ;;
  esac
  # Le processus doit appartenir au cgroup de CETTE unité exacte.
  if ! grep -q "/${UNIT}\$" "/proc/${pid}/cgroup" 2>/dev/null; then
    err "MainPID $pid n'appartient pas au cgroup de $UNIT — refus de le signaler"
    return 1
  fi
  echo "$pid"
}

# ── État (lecture seule) des bots voisins ──
check_bots() {
  local unit pid
  for unit in opencode-telegram-bot1.service gemini-telegram-bot.service; do
    pid="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
    if [ -n "$pid" ] && [ "$pid" != "0" ]; then
      log "✓ Voisin $unit actif (MainPID $pid)"
    fi
  done
  pid="$(systemctl --user show -p MainPID --value freepi-telegram-bot.service 2>/dev/null || true)"
  if [ -n "$pid" ] && [ "$pid" != "0" ]; then
    log "✓ Voisin freepi-telegram-bot.service (user) actif (MainPID $pid)"
  fi
}

# ── Build ──
do_build() {
  log "Building..."
  cd "$BOT_DIR"
  if ! npm run build; then
    err "Build failed — aborting restart"
    exit 1
  fi
  log "Build OK"
}

# ── Attendre un NOUVEAU MainPID actif pour l'unité ──
wait_for_vibe() {
  local old_pid="$1" waited=0 pid state
  log "Waiting for $UNIT to restart (max ${WAIT_TIMEOUT}s)..."
  while [ "$waited" -lt "$WAIT_TIMEOUT" ]; do
    sleep 2
    waited=$((waited + 2))
    state="$(systemctl show -p ActiveState --value "$UNIT" 2>/dev/null || true)"
    if pid="$(service_pid)" && [ "$pid" != "$old_pid" ] && [ "$state" = "active" ]; then
      log "✓ Vibe restarted — $UNIT MainPID $pid (ancien $old_pid)"
      return 0
    fi
  done
  err "Vibe did not restart after ${WAIT_TIMEOUT}s — check: systemctl status $UNIT"
  return 1
}

# ── Redémarrage : signal au seul MainPID exact du service ──
restart_with_signal() {
  local signal="$1" old_pid
  if ! old_pid="$(service_pid)"; then
    err "Aucun MainPID valide pour $UNIT — service arrêté ? (systemctl status $UNIT)"
    exit 1
  fi

  log "Service $UNIT : MainPID exact $old_pid"
  check_bots

  log "Sending SIG${signal} to MainPID $old_pid only (systemd Restart=always relancera)..."
  kill -s "$signal" "$old_pid"

  wait_for_vibe "$old_pid"
  check_bots
  log "✅ Restart complete"
}

case "${1:-}" in
  --build|-b)
    do_build
    restart_with_signal TERM
    ;;
  --hard)
    restart_with_signal KILL
    ;;
  --help|-h)
    echo "Usage: $0 [--build|--hard|--help]"
    echo "  --build     Build then restart"
    echo "  --hard      SIGKILL du MainPID exact du service (only if stuck)"
    echo "  (sans arg)  SIGTERM du MainPID exact de $UNIT, relance par systemd"
    exit 0
    ;;
  '')
    restart_with_signal TERM
    ;;
  *)
    err "Argument inconnu: $1"
    echo "Usage: $0 [--build|--hard|--help]" >&2
    exit 2
    ;;
esac
