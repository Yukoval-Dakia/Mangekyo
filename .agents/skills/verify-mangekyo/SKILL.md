---
name: verify-mangekyo
description: 冷启动实跑验证 Mangekyō（隔离 PG18、临时数据、五地方/交入、同面证据与全量门禁）
---
# verify-mangekyo
本地/并行 agent 提交前用本技能冷启动实跑；不依赖个人库、真实密钥或默认 4317 端口。
并行 agent 各自分配容器名、端口、schema 与临时目录；禁止复用彼此或开发库，退出必须清理。
## 1. 隔离启动（PG18 + 临时目录 + Studio）
```sh
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mk-verify.XXXXXX")"
PG="mk-verify-pg-$$"
STUDIO_PID=""
cleanup() {
  [ -n "$STUDIO_PID" ] && kill "$STUDIO_PID" 2>/dev/null || true
  docker rm -f "$PG" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM
docker run -d --rm --name "$PG" -e POSTGRES_USER=mangekyo -e POSTGRES_PASSWORD=verify \
  -e POSTGRES_DB=mangekyo -p 127.0.0.1::5432 pgvector/pgvector:0.8.2-pg18-trixie >/dev/null
for _ in $(seq 1 40); do
  docker exec "$PG" pg_isready -U mangekyo -d mangekyo >/dev/null 2>&1 && break
  sleep 0.5
done
PGP="$(docker port "$PG" 5432/tcp | head -1 | sed 's/.*://')"
export MANGEKYO_DATABASE_URL="postgresql://mangekyo:verify@127.0.0.1:$PGP/mangekyo"
export MANGEKYO_DATABASE_SCHEMA="verify_$$"
export MANGEKYO_DATA_DIR="$TMP/data"
export MANGEKYO_INTAKE_DATA_DIR="$TMP/data/intake"
export MANGEKYO_SETTINGS_FILE="$TMP/data/provider.json"
export MANGEKYO_WORKSPACE_ACCESS_FILE="$TMP/data/workspace-access.json"
export MANGEKYO_VAULT_DIR="$TMP/data/vault"
export MANGEKYO_PORT="${MANGEKYO_PORT:-4317}"
mkdir -p "$MANGEKYO_DATA_DIR" "$MANGEKYO_INTAKE_DATA_DIR"
pnpm studio:serve >"$TMP/studio.log" 2>&1 &
STUDIO_PID=$!
BASE="http://127.0.0.1:$MANGEKYO_PORT"
for _ in $(seq 1 90); do
  curl -fsS "$BASE/api/system/health?db=1" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "$BASE/api/system/health?db=1" >"$TMP/health.json"
curl -fsS "$BASE/api/settings" >"$TMP/settings.json"
```
健康唯一契约是 `GET /api/system/health?db=1`（ADR-0028；`/api/health` 不存在，404 不能当作在线）。
真会话/教学复验另起隔离 Temporal：`temporal server start-dev --ip 127.0.0.1 --port 7423 --ui-port 8423
--db-filename "$TMP/temporal.db"`（退出时随 `$TMP` 删除）。
## 2. 五地方 + 交入路径
```sh
curl -fsS "$BASE/api/today" >"$TMP/today.json"              # 今天
curl -fsS "$BASE/api/classrooms" >"$TMP/classrooms.json"    # 课堂
curl -fsS "$BASE/api/conversations" >"$TMP/companion.json"  # 同伴
curl -fsS "$BASE/api/review" >"$TMP/materials.json"         # 材料
curl -fsS "$BASE/api/settings" >"$TMP/me.json"              # 我
node scripts/acceptance/studio/student-workspace-acceptance.mjs "$BASE"  # 交入材料/改错/试卷/错题/笔记/我
```
教学路径复用 `pnpm verify:teaching`（`scripts/acceptance/studio/teaching-acceptance.mjs`）：
有模型时跑 `pnpm verify:teaching --live`；只读复验传独立作答与看过例题两份会话 ID：
`pnpm verify:teaching <independentULID> <workedExampleULID>`。
呈现路径复用 `scripts/eval/display.mjs`（`verifyDisplay(blocks, slider)` 与 `exerciseDrawing(ask)`）：
```sh
pnpm exec tsx -e "import { verifyDisplay } from './scripts/eval/display.mjs';
const b=[{ kind: 'explanation', markdown: '3 × 4' }];
if (!verifyDisplay(b)) process.exit(1)"
```
真实模型可参考 `scripts/eval/flash-studio.mjs` 传入 `ask` 回调驱动 `exerciseDrawing`。
## 3. bug-fix 同面证据协议（强制）
1. 修复前未改代码时，以同一命令/接口/夹具把失败响应落盘到 `.verify-evidence/<ticket>/before.json`。
2. 修复后不改探针口径，同面重跑并落盘 `.verify-evidence/<ticket>/after.json`，两份都保留。
3. 证据写明 ticket、提交 SHA、命令、HTTP 状态与关键响应；禁止用重跑成功覆盖首次失败。
4. 结束前停止 Studio、移除容器、临时 schema、`$TMP`；除 `.verify-evidence` 外不留临时文件。
```sh
TICKET=MAN-xxx
mkdir -p ".verify-evidence/$TICKET"
# 修复前：写入 before.json；修复后：同一命令写入 after.json
curl -fsS "$BASE/api/today" >".verify-evidence/$TICKET/before.json"
curl -fsS "$BASE/api/today" >".verify-evidence/$TICKET/after.json"
```
## 4. 全量 Anti-Goodhart Gate v2 门禁
```sh
pnpm check:contracts && pnpm build:kernel && pnpm typecheck && pnpm check:structure \
  && pnpm check:architecture-map && pnpm check:baseline-direction \
  && pnpm check:test-budget && pnpm test:boundary && pnpm eval:offline && pnpm test
```
任一命令失败即停并保留日志；禁止通过修改 `.swarm-contracts/FROZEN.sha256`、
`scripts/ratchet-baselines.json` 或压缩代码行来绕过门禁。
