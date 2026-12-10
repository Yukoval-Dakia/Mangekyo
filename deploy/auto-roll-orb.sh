#!/usr/bin/env bash
# Explicit source-rebuild tool for the Mangekyō OrbStack container stack on :4317.
#
# Release authority (MAN-191): the in-container supervisor is the ONLY automatic release authority.
# This script no longer rolls automatically; a LaunchAgent/watch loop that calls it simply exits until
# the owner opts in with MANGEKYO_SOURCE_REBUILD=1. Use it only to rebuild the base image from source.
# Behavior when explicitly enabled:
#   1. Fetches origin/main (without touching $REPO_DIR working tree) and resolves target SHA.
#   2. Fast-exits when target SHA matches last-deployed SHA and :4317 /api/system/version reports the same commitSha.
#   3. Extracts a clean git archive of target SHA into $STATE_DIR/build-ctx and builds
#      mangekyo-studio:<release-meta version>-<short-sha> while existing :4317 stays live.
#   4. Fail-safe: if archive or docker build fails, never touches the running container.
#   5. Recreates ONLY the `studio` container (postgres & temporal stay untouched), injecting
#      MANGEKYO_COMMIT_SHA/MANGEKYO_BUILT_AT; the in-container supervisor reconciles its managed
#      release store against the new image identity and hands authority to the image.
#   6. Verifies the single health contract (identity + /api/system/health) on :4317; if unhealthy,
#      rolls back to the previous image tag.
#   7. Writes $STATE_DIR/current-release.json, atomically syncs $STATE_DIR/auto-roll-orb.sh,
#      and prunes old dangling images to keep OrbStack disk clean.
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/Users/yuqi/.orbstack/bin:/usr/bin:/bin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "${MANGEKYO_REPO_DIR:-}" ]]; then
  REPO_DIR="$MANGEKYO_REPO_DIR"
elif [[ -d "$SCRIPT_DIR/../.git" || -f "$SCRIPT_DIR/../.git" ]]; then
  REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
elif [[ -d "$HOME/dev/mangekyo/.git" || -f "$HOME/dev/mangekyo/.git" ]]; then
  REPO_DIR="$HOME/dev/mangekyo"
else
  REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
fi
DEPLOY_DIR="$REPO_DIR/deploy"
STATE_DIR="${MANGEKYO_ORB_STATE_DIR:-$HOME/.local/share/mangekyo-orb}"
LOCK_DIR="$STATE_DIR/roll.lock"
BUILD_CTX="$STATE_DIR/build-ctx"
LAST_SHA_FILE="$STATE_DIR/last-deployed-sha"
CURRENT_RELEASE_FILE="$STATE_DIR/current-release.json"
SYNCED_SCRIPT_FILE="$STATE_DIR/auto-roll-orb.sh"
LOG_FILE="$STATE_DIR/auto-roll.log"
STUDIO_PORT="${STUDIO_PORT:-4317}"
ROLL_REF="${MANGEKYO_ROLL_REF:-origin/main}"

mkdir -p "$STATE_DIR"

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE"
}

# Release authority guard (MAN-191): never roll automatically. The in-container supervisor owns
# automatic updates; this script is an explicit source-rebuild tool opted into by the owner.
if [[ "${MANGEKYO_SOURCE_REBUILD:-0}" != "1" ]]; then
  if [[ ! -f "$STATE_DIR/.source-rebuild-only" ]]; then
    log "IDLE: automatic rolling updates are retired (MAN-191); set MANGEKYO_SOURCE_REBUILD=1 to rebuild the image from source."
    : > "$STATE_DIR/.source-rebuild-only"
  fi
  exit 0
fi
rm -f "$STATE_DIR/.source-rebuild-only"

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

cleanup() {
  rm -rf "$BUILD_CTX" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT

if [[ ! -d "$REPO_DIR/.git" && ! -f "$REPO_DIR/.git" ]]; then
  log "ERROR: repo dir not found: $REPO_DIR"
  exit 1
fi

# Verify Docker / OrbStack daemon is awake
if ! docker info >/dev/null 2>&1; then
  log "SKIP: Docker/OrbStack daemon not running"
  exit 0
fi

# Refresh remote tracking ref without touching working tree or current checkout
git -C "$REPO_DIR" fetch --quiet origin main 2>>"$LOG_FILE" || true

CUR_SHA="$(git -C "$REPO_DIR" rev-parse --verify "${ROLL_REF}^{commit}")"
SHORT_SHA="${CUR_SHA:0:8}"
# Version comes only from the target build's release-meta.json; never hardcode a release number here.
TARGET_VERSION="$(git -C "$REPO_DIR" show "${CUR_SHA}:release-meta.json" 2>/dev/null | python3 -c 'import json, sys
try:
  print(json.load(sys.stdin).get("version") or "source")
except Exception:
  print("source")' 2>/dev/null || echo source)"
TARGET_VERSION="${TARGET_VERSION//[^0-9A-Za-z_.-]/_}"
TARGET_VERSION="${TARGET_VERSION:-source}"
NEW_TAG="mangekyo-studio:${TARGET_VERSION}-${SHORT_SHA}"
PREV_SHA="$(cat "$LAST_SHA_FILE" 2>/dev/null || true)"
PREV_SHORT="${PREV_SHA:0:8}"
PREV_BUILT_AT=""
PREV_IMAGE=""
if [[ -f "$CURRENT_RELEASE_FILE" ]]; then
  PREV_BUILT_AT="$(python3 -c 'import json, sys
try:
  print(json.load(open(sys.argv[1])).get("builtAt") or "")
except Exception:
  pass' "$CURRENT_RELEASE_FILE" 2>/dev/null || true)"
  PREV_IMAGE="$(python3 -c 'import json, sys
try:
  print(json.load(open(sys.argv[1])).get("imageTag") or "")
except Exception:
  pass' "$CURRENT_RELEASE_FILE" 2>/dev/null || true)"
fi
if [[ -z "$PREV_IMAGE" && -n "$PREV_SHORT" ]]; then
  PREV_IMAGE="mangekyo-studio:${PREV_SHORT}"
fi

# Probe through the container so a configured MANGEKYO_ACCESS_TOKEN is presented from its own env,
# without copying secrets onto the host command line.
studio_http() {
  local path="$1"
  docker compose -f "$DEPLOY_DIR/docker-compose.orb.yml" --project-directory "$DEPLOY_DIR" --env-file "$DEPLOY_DIR/.env" \
    exec -T studio node -e "fetch('http://127.0.0.1:4317${path}', { headers: process.env.MANGEKYO_ACCESS_TOKEN ? { authorization: 'Bearer ' + process.env.MANGEKYO_ACCESS_TOKEN } : {} }).then(async r => { process.stdout.write(await r.text()); process.exit(r.ok ? 0 : 1); }).catch(() => process.exit(1))" 2>/dev/null
}

fetch_version_json() {
  studio_http /api/system/version
}

# The single health contract is authoritative: identity + schema + database (MAN-191).
is_healthy() {
  local expected_sha="${1:-}"
  local body
  body="$(studio_http '/api/system/health?db=1')" || return 1
  if [[ -z "$expected_sha" ]]; then
    return 0
  fi
  python3 -c 'import json, sys
try:
  data = json.loads(sys.stdin.read())
except Exception:
  sys.exit(1)
identity = data.get("identity") or {}
sys.exit(0 if data.get("ok") is True and identity.get("commitSha") == sys.argv[1] else 1)' "$expected_sha" <<< "$body"
}

# Fast no-op path: already on target SHA and live container reports matching commitSha
if [[ "$CUR_SHA" == "$PREV_SHA" ]] && is_healthy "$CUR_SHA"; then
  exit 0
fi

NEW_TAG="mangekyo-studio:${TARGET_VERSION}-${SHORT_SHA}"
BUILT_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
log "Source rebuild triggered (${ROLL_REF}): ${PREV_SHORT:-none} -> ${SHORT_SHA} (port ${STUDIO_PORT})"

# Step 0: Extract clean build context from target commit via git archive (never touch $REPO_DIR working tree)
rm -rf "$BUILD_CTX"
mkdir -p "$BUILD_CTX"
if ! git -C "$REPO_DIR" archive "$CUR_SHA" | tar -x -C "$BUILD_CTX" >> "$LOG_FILE" 2>&1; then
  log "ERROR: git archive failed for ${SHORT_SHA}; keeping previous container untouched"
  exit 1
fi

COMPOSE_FILE="$BUILD_CTX/deploy/docker-compose.orb.yml"
if [[ ! -f "$COMPOSE_FILE" ]]; then
  COMPOSE_FILE="$DEPLOY_DIR/docker-compose.orb.yml"
fi

compose() {
  docker compose -f "$COMPOSE_FILE" --project-directory "$DEPLOY_DIR" --env-file "$DEPLOY_DIR/.env" "$@"
}

# Keep postgres + temporal up if stopped (never recreate them)
if [[ -z "$(compose ps -q postgres 2>/dev/null || true)" ]]; then
  log "Starting postgres & temporal dependencies..."
  compose up -d postgres temporal >> "$LOG_FILE" 2>&1
fi

# Step 1: Build new image from clean archive while old container continues serving traffic
if ! docker build -f "$BUILD_CTX/deploy/Dockerfile.studio" -t "$NEW_TAG" "$BUILD_CTX" >> "$LOG_FILE" 2>&1; then
  log "ERROR: docker build failed for ${SHORT_SHA}; keeping previous container untouched"
  exit 1
fi

# Step 2: Recreate ONLY studio container with new image and release identity env vars
if ! STUDIO_PORT="$STUDIO_PORT" \
  STUDIO_IMAGE="$NEW_TAG" \
  MANGEKYO_COMMIT_SHA="$CUR_SHA" \
  MANGEKYO_BUILT_AT="$BUILT_AT" \
  compose up -d --no-deps --force-recreate studio >> "$LOG_FILE" 2>&1; then
  log "ERROR: docker compose up failed for ${SHORT_SHA}"
  exit 1
fi

# Step 3: Health verification (up to 45s, asserting live commitSha == target SHA)
HEALTH_OK=0
LIVE_VERSION_JSON=""
for _ in $(seq 1 30); do
  if is_healthy "$CUR_SHA"; then
    LIVE_VERSION_JSON="$(fetch_version_json || true)"
    HEALTH_OK=1
    break
  fi
  sleep 1.5
done

if [[ "$HEALTH_OK" -eq 1 ]]; then
  DEPLOYED_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  RECENT_COMMITS="$(git -C "$REPO_DIR" log --oneline -n 15 "$CUR_SHA" 2>/dev/null || true)"
  printf '%s\n' "$CUR_SHA" > "$LAST_SHA_FILE"

  TMP_RELEASE_FILE="${CURRENT_RELEASE_FILE}.tmp.$$"
  LIVE_VERSION_JSON="$LIVE_VERSION_JSON" \
  RECENT_COMMITS="$RECENT_COMMITS" \
  IMAGE_TAG="$NEW_TAG" \
  python3 - "$CUR_SHA" "$SHORT_SHA" "$BUILT_AT" "$DEPLOYED_AT" "$STUDIO_PORT" "$ROLL_REF" "$BUILD_CTX/release-meta.json" "$TMP_RELEASE_FILE" <<'PY'
import json, os, sys

commit_sha, short_sha, built_at, deployed_at, port_str, roll_ref, meta_path, out_path = sys.argv[1:9]
live = {}
try:
    live = json.loads(os.environ.get("LIVE_VERSION_JSON") or "{}")
except Exception:
    live = {}
meta = {}
try:
    with open(meta_path, "r", encoding="utf-8") as fh:
        meta = json.load(fh)
except Exception:
    meta = {}

version = live.get("version") or meta.get("version") or "unknown"
release_id = live.get("releaseId") or f"{version}+{commit_sha[:7]}"
recent_commits = [line for line in (os.environ.get("RECENT_COMMITS") or "").splitlines() if line.strip()]
payload = {
    "commitSha": commit_sha,
    "shortSha": short_sha,
    "releaseId": release_id,
    "version": version,
    "imageTag": os.environ.get("IMAGE_TAG") or f"mangekyo-studio:{version}-{short_sha}",
    "builtAt": built_at,
    "deployedAt": deployed_at,
    "port": int(port_str),
    "rollRef": roll_ref,
    "recentCommits": recent_commits,
}
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY
  mv -f "$TMP_RELEASE_FILE" "$CURRENT_RELEASE_FILE"

  # Atomically sync latest auto-roll script from origin/main so LaunchAgent stays self-updating
  if [[ -f "$BUILD_CTX/deploy/auto-roll-orb.sh" ]]; then
    TMP_SCRIPT="${SYNCED_SCRIPT_FILE}.tmp.$$"
    cp "$BUILD_CTX/deploy/auto-roll-orb.sh" "$TMP_SCRIPT"
    chmod +x "$TMP_SCRIPT"
    mv -f "$TMP_SCRIPT" "$SYNCED_SCRIPT_FILE"
  fi

  log "SUCCESS: ${SHORT_SHA} is live & healthy on http://127.0.0.1:${STUDIO_PORT}"
  # Keep the new image and the rollback image; prune older mangekyo-studio tags & dangling layers.
  for img in $(docker images --format '{{.Repository}}:{{.Tag}}' mangekyo-studio | grep -v -E ":(${NEW_TAG##*:}|${PREV_IMAGE##*:}|source)$" || true); do
    docker rmi "$img" >> "$LOG_FILE" 2>&1 || true
  done
  docker image prune -f >> "$LOG_FILE" 2>&1 || true
  exit 0
fi

# Step 4: Automatic rollback to the previous known-good image if the health contract failed
log "ROLLBACK: ${SHORT_SHA} failed healthcheck on :${STUDIO_PORT}; reverting to ${PREV_IMAGE:-none}"
if [[ -n "$PREV_IMAGE" ]] && docker image inspect "$PREV_IMAGE" >/dev/null 2>&1; then
  STUDIO_PORT="$STUDIO_PORT" \
  STUDIO_IMAGE="$PREV_IMAGE" \
  MANGEKYO_COMMIT_SHA="$PREV_SHA" \
  MANGEKYO_BUILT_AT="$PREV_BUILT_AT" \
  compose up -d --no-deps --force-recreate studio >> "$LOG_FILE" 2>&1 || true
fi
exit 1
