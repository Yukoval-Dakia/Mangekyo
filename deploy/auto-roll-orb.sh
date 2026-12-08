#!/usr/bin/env bash
# Zero-touch rolling updater for Mangekyō OrbStack container stack on :4317.
#
# Triggered automatically by LaunchAgent (WatchPaths on branch ref + 60s StartInterval).
# Behavior:
#   1. Fast-exits (<50ms) when HEAD matches last-deployed SHA and :4317 is healthy.
#   2. Builds new Docker image mangekyo-studio:<short-sha> while existing :4317 stays live.
#   3. Fail-safe: if docker build fails, never touches the running container.
#   4. Recreates ONLY the `studio` container (postgres & temporal stay untouched).
#   5. Verifies HTTP 200 on http://127.0.0.1:4317/api/system/version; if unhealthy,
#      automatically rolls back to the previous known-good image tag!
#   6. Prunes old dangling images to keep OrbStack disk clean.
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/Users/yuqi/.orbstack/bin:/usr/bin:/bin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${MANGEKYO_REPO_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
DEPLOY_DIR="$REPO_DIR/deploy"
STATE_DIR="${MANGEKYO_ORB_STATE_DIR:-$HOME/.local/share/mangekyo-orb}"
LOCK_DIR="$STATE_DIR/roll.lock"
LAST_SHA_FILE="$STATE_DIR/last-deployed-sha"
LOG_FILE="$STATE_DIR/auto-roll.log"
STUDIO_PORT="${STUDIO_PORT:-4317}"

mkdir -p "$STATE_DIR"

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE"
}

# Atomic lock (prevents concurrent builds from WatchPaths + StartInterval)
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  # Clear stale lock older than 20 minutes
  if [[ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +20 2>/dev/null || true)" ]]; then
    rmdir "$LOCK_DIR" 2>/dev/null || true
    mkdir "$LOCK_DIR" 2>/dev/null || exit 0
  else
    exit 0
  fi
fi
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

if [[ ! -d "$REPO_DIR/.git" && ! -f "$REPO_DIR/.git" ]]; then
  log "ERROR: repo dir not found: $REPO_DIR"
  exit 1
fi

# Verify Docker / OrbStack daemon is awake
if ! docker info >/dev/null 2>&1; then
  log "SKIP: Docker/OrbStack daemon not running"
  exit 0
fi

CUR_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
SHORT_SHA="${CUR_SHA:0:8}"
PREV_SHA="$(cat "$LAST_SHA_FILE" 2>/dev/null || true)"
PREV_SHORT="${PREV_SHA:0:8}"

is_healthy() {
  curl -fsS --max-time 3 "http://127.0.0.1:${STUDIO_PORT}/api/system/version" >/dev/null 2>&1
}

# Fast no-op path: already on HEAD and live container responds 200
if [[ "$CUR_SHA" == "$PREV_SHA" ]] && is_healthy; then
  exit 0
fi

# Keep postgres + temporal up if stopped (never recreate them)
if ! docker ps --format '{{.Names}}' | grep -qx 'mangekyo-v0142-postgres-1'; then
  log "Starting postgres & temporal dependencies..."
  (cd "$DEPLOY_DIR" && docker compose -f docker-compose.orb.yml --env-file .env up -d postgres temporal >> "$LOG_FILE" 2>&1)
fi

NEW_TAG="mangekyo-studio:${SHORT_SHA}"
log "Rolling update triggered: ${PREV_SHORT:-none} -> ${SHORT_SHA} (port ${STUDIO_PORT})"

# Step 1: Build new image while old container continues serving traffic
if ! docker build -f "$DEPLOY_DIR/Dockerfile.studio" -t "$NEW_TAG" -t "mangekyo-studio:0.14.2" "$REPO_DIR" >> "$LOG_FILE" 2>&1; then
  log "ERROR: docker build failed for ${SHORT_SHA}; keeping previous container untouched"
  exit 1
fi

# Step 2: Recreate ONLY studio container with new image
if ! (cd "$DEPLOY_DIR" && STUDIO_PORT="$STUDIO_PORT" STUDIO_IMAGE="$NEW_TAG" docker compose -f docker-compose.orb.yml --env-file .env up -d --no-deps --force-recreate studio >> "$LOG_FILE" 2>&1); then
  log "ERROR: docker compose up failed for ${SHORT_SHA}"
  exit 1
fi

# Step 3: Health verification (up to 45s)
HEALTH_OK=0
for _ in $(seq 1 30); do
  if is_healthy; then
    HEALTH_OK=1
    break
  fi
  sleep 1.5
done

if [[ "$HEALTH_OK" -eq 1 ]]; then
  printf '%s\n' "$CUR_SHA" > "$LAST_SHA_FILE"
  log "SUCCESS: ${SHORT_SHA} is live & healthy on http://127.0.0.1:${STUDIO_PORT}"
  # Keep current + previous sha tag; prune older mangekyo-studio tags & dangling layers
  for img in $(docker images --format '{{.Repository}}:{{.Tag}}' mangekyo-studio | grep -v -E ":(0\.14\.2|${SHORT_SHA}|${PREV_SHORT:-__none__})$" || true); do
    docker rmi "$img" >> "$LOG_FILE" 2>&1 || true
  done
  docker image prune -f >> "$LOG_FILE" 2>&1 || true
  exit 0
fi

# Step 4: Automatic rollback to previous known-good image if healthcheck failed
log "ROLLBACK: ${SHORT_SHA} failed healthcheck on :${STUDIO_PORT}; reverting to ${PREV_SHORT:-0.14.2}"
if [[ -n "$PREV_SHORT" ]] && docker image inspect "mangekyo-studio:${PREV_SHORT}" >/dev/null 2>&1; then
  (cd "$DEPLOY_DIR" && STUDIO_PORT="$STUDIO_PORT" STUDIO_IMAGE="mangekyo-studio:${PREV_SHORT}" docker compose -f docker-compose.orb.yml --env-file .env up -d --no-deps --force-recreate studio >> "$LOG_FILE" 2>&1) || true
fi
exit 1
