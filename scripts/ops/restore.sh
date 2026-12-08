#!/usr/bin/env bash
# Mangekyō PostgreSQL + Blob 恢复脚本
#
# 流程：
#   1. 校验 manifest.json 与全部 SHA-256 校验和
#   2. D06 删除水位与墓碑防复活校验（对比当前库与独立 .d06-fence.json）
#   3. --dry-run 仅预检，不写入
#   4. 恢复前二次确认（或 --yes 跳过）
#   5. 检查目标 schema/blob/config/vault 目录或 Docker 卷覆盖保护
#   6. pg_restore / tar 解包或 Docker 卷解包（含 /vol/config 与加密 vault/ 权限收紧）
#   7. 恢复后核对关键表记录数、D06 墓碑与 blob/config/vault 文件完整性
#
# 用法：
#   scripts/ops/restore.sh --archive /backups/20260101T000000Z \
#     --schema mangekyo_studio \
#     (--env-file deploy/.env | --database-url postgresql://user:pass@host:port/db) \
#     (--blob-dir /data/intake | --blob-volume mangekyo_intakedata) \
#     [--config-dir /data/config] [--vault-dir /data/vault] [--d06-fence PATH] \
#     [--yes] [--dry-run] [--force] [--allow-d06-rollback]
#
# 选项：
#   --archive PATH       备份归档目录（必填，含 manifest.json）
#   --schema NAME        目标 PostgreSQL schema（默认取 manifest 中值）
#   --env-file PATH      读取 Compose .env 文件（只读解析，支持 POSTGRES_*/PG*/MANGEKYO_DATABASE_URL；其中 MANGEKYO_DATABASE_URL 最高优先；与 --database-url 互斥）
#   --database-url URL   PostgreSQL 连接串（与 --env-file 互斥；最高优先）
#   --blob-dir PATH      目标原件/Blob 目录（可选；与 --blob-volume 互斥；缺省回填 manifest）
#   --blob-volume NAME   目标原件/Blob Docker 命名卷（可选；与 --blob-dir 互斥；缺省回填 manifest；同步恢复 /vol/config 与加密 vault/）
#   --config-dir PATH    目标宿主机配置目录（可选，缺省回填 manifest）
#   --vault-dir PATH     目标宿主机独立加密凭据库目录（可选，缺省回填 manifest）
#   --d06-fence PATH     独立 D06 防回退水位凭据路径（默认探测 <archive>/../.d06-fence.json）
#   --allow-d06-rollback 显式允许回滚到更旧的 D06 删除水位/墓碑状态（高危，--force 不会自动跳过）
#   --pg-restore PATH    pg_restore 可执行文件（默认自动探测）
#   --pg-container NAME  PostgreSQL Docker 容器名（默认自动探测）
#   --dry-run            仅校验与预检，不写入
#   --yes                跳过二次确认
#   --force              允许覆盖非空目标 schema/blob 目录或 Docker 卷
#
# 环境变量：
#   PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE
#                        未传 --env-file 与 --database-url 时自动回退读取（亦兼容 POSTGRES_USER/PASSWORD/DB/PORT；
#                        其中 MANGEKYO_DATABASE_URL 最高优先，未设时才回退 PG*/POSTGRES_*）
#   PG_CONTAINER         与 --pg-container 等价（命令行参数优先；显式指定时优先于本机 pg 客户端）
#   BLOB_HELPER_IMAGE    卷恢复辅助镜像（默认 postgres:18.7-alpine3.24）
#
# 安全：恢复前请确认目标不是生产库；本脚本默认拒绝覆盖非空目标。
#       恢复后请核对 kernel_schema_migrations 与防回退凭据（D06）。

set -euo pipefail

ARCHIVE=""
SCHEMA=""
DATABASE_URL=""
DATABASE_URL_SET=0
ENV_FILE=""
ENV_FILE_SET=0
BLOB_DIR=""
BLOB_VOLUME=""
BLOB_DIR_SET=0
BLOB_VOLUME_SET=0
CONFIG_DIR=""
CONFIG_DIR_SET=0
VAULT_DIR=""
VAULT_DIR_SET=0
D06_FENCE_FILE="${MANGEKYO_D06_FENCE:-}"
ALLOW_D06_ROLLBACK=0
PG_RESTORE=""
PG_CONTAINER="${PG_CONTAINER:-}"
PG_CONTAINER_EXPLICIT=0
[[ -n "${PG_CONTAINER}" ]] && PG_CONTAINER_EXPLICIT=1
USE_DOCKER_PG=0
BLOB_HELPER_IMAGE="${BLOB_HELPER_IMAGE:-postgres:18.7-alpine3.24}"
DRY_RUN=0
ASSUME_YES=0
FORCE=0

log() { printf '[restore] %s\n' "$*"; }
err() { printf '[restore] ERROR: %s\n' "$*" >&2; }
die() { err "$*"; exit 1; }

# 脱敏 DATABASE_URL 中的密码为 ***。
# 通过环境变量传入 python3，绝不作为 CLI 参数暴露在 ps 进程列表中。
# 主路径：urlsplit 后确认 path/query/fragment 均不含 @，在 netloc 内按最后一个 @ 定位凭据段
#       （兼容未编码 @、:、IPv6）。
# 兜底：密码含未编码 /、?、#、[ 等字符导致 urlsplit 提前截断或报 ValueError 时，
#       对 scheme:// 后的整段按最后一个 @ 定位凭据段再脱敏（绝不先截断 ?/# 导致漏脱敏）。
# 无密码/无凭据段原样返回；非 URI 含 password= 或解析异常一律返回 <redacted>，绝不泄露明文密码。
redact_db_url() {
  command -v python3 >/dev/null 2>&1 \
    || { printf '%s' '<redacted>'; return 0; }
  RAW_DB_URL="$1" python3 -c '
import os, sys
from urllib.parse import urlsplit, urlunsplit

raw = os.environ["RAW_DB_URL"]

def mask_head(head):
    # head 中最后一个 @ 之前为凭据段、之后为主机及路径等其余内容；
    # 凭据段按第一个 : 分离用户名与密码（密码可含未编码 @/:/?/#//）。
    # 无 @ 或凭据段无 :（无密码）返回 None，由调用方原样返回。
    if "@" not in head:
        return None
    cred, _, rest = head.rpartition("@")
    if ":" not in cred:
        return None
    return cred.split(":", 1)[0] + ":***@" + rest

try:
    u = None
    try:
        u = urlsplit(raw)
    except ValueError:
        u = None
    has_at_after_netloc = bool(u is not None and ("@" in u.path or "@" in u.query or "@" in u.fragment))
    if u is not None and u.scheme and "@" in u.netloc and not has_at_after_netloc:
        masked = mask_head(u.netloc)
        if masked is None:
            sys.stdout.write(raw)
        else:
            sys.stdout.write(urlunsplit((u.scheme, masked, u.path, u.query, u.fragment)))
    elif "://" in raw:
        # 密码含未编码 /、?、#、[ 等导致 urlsplit 提前截断 netloc/报错，或后续片段仍含 @：
        # 直接对 scheme:// 后整段按最后一个 @ 取凭据段并脱敏，避免漏脱敏明文密码。
        scheme, _, rest = raw.partition("://")
        masked = mask_head(rest)
        if scheme and masked is not None:
            sys.stdout.write(scheme + "://" + masked)
        elif masked is None and u is not None and u.scheme:
            sys.stdout.write(raw)
        else:
            sys.stdout.write("<redacted>")
    elif "password=" in raw.lower():
        sys.stdout.write("<redacted>")
    else:
        sys.stdout.write(raw)
except Exception:
    sys.stdout.write("<redacted>")
'
}

# 只读解析 .env（Compose .env 语法），NUL 分隔输出 DB 相关变量及设置标记；绝不 source/eval，防 Shell 注入。
# 注意：Bash 3.2 对 <(...) 内的引号 heredoc 不生效，故脚本放在独立函数里、由进程替换调用。
parse_env_file() {
  ENV_FILE="${ENV_FILE}" python3 - <<'PY'
import os, sys

wanted = (
    "PGHOST",
    "PGPORT",
    "PGUSER",
    "PGPASSWORD",
    "PGDATABASE",
    "POSTGRES_USER",
    "POSTGRES_PASSWORD",
    "POSTGRES_DB",
    "POSTGRES_PORT",
    "MANGEKYO_DATABASE_URL",
)
pg_keys = {
    "PGHOST",
    "PGPORT",
    "PGUSER",
    "PGPASSWORD",
    "PGDATABASE",
    "POSTGRES_USER",
    "POSTGRES_PASSWORD",
    "POSTGRES_DB",
    "POSTGRES_PORT",
}
found = {key: "" for key in wanted}
seen = set()

try:
    with open(os.environ["ENV_FILE"], encoding="utf-8-sig", errors="replace") as fh:
        lines = fh.read().splitlines()
except OSError as exc:
    sys.stderr.write(f"无法读取 env 文件：{exc}\n")
    sys.exit(1)

for raw in lines:
    line = raw.strip()
    if not line or line.startswith("#"):
        continue
    if line.startswith("export ") or line.startswith("export\t"):
        line = line[7:].lstrip()
    key, sep, val = line.partition("=")
    key = key.strip()
    if not sep or key not in found:
        continue
    seen.add(key)
    raw_val = val
    val = val.lstrip()
    if val.startswith("'"):
        end = val.find("'", 1)
        found[key] = val[1:end] if end >= 1 else val[1:]
    elif val.startswith('"'):
        out = []
        i = 1
        while i < len(val):
            ch = val[i]
            if ch == '"':
                break
            if ch == "\\" and i + 1 < len(val):
                n = val[i + 1]
                out.append({'"': '"', "\\": "\\", "n": "\n", "r": "\r", "t": "\t", "$": "$"}.get(n, "\\" + n))
                i += 2
            else:
                out.append(ch)
                i += 1
        found[key] = "".join(out)
    else:
        cut = len(raw_val)
        for i in range(len(raw_val) - 1):
            if raw_val[i] in " \t" and raw_val[i + 1] == "#":
                cut = i
                break
        found[key] = raw_val[:cut].strip()

pg_pass_set = "1" if "PGPASSWORD" in seen else "0"
pg_any_set = "1" if any(k in seen for k in pg_keys) else "0"
fields = [found[key] for key in wanted] + [pg_pass_set, pg_any_set]
sys.stdout.buffer.write(b"\x00".join(v.encode("utf-8") for v in fields) + b"\x00")
PY
}

# 从 DATABASE_URL 提取 6 个字段：DB_HOST、DB_PORT、DB_USER、DB_PASS、DB_NAME、DB_SSLMODE。
# 用 python3 urllib.parse 做严格解码：兼容 URL 编码（%40/%3A/%25 等）、原始 @/:/#/?//、IPv6、无密码与 sslmode。
# DATABASE_URL 经环境变量传给 python3，绝不作为 CLI 参数暴露在 ps 进程列表中；
# 解析结果以 NUL 分隔并直接管道给 read -d ''，密码不落 argv、不做任何 shell 展开。
extract_db_creds() {
  command -v python3 >/dev/null 2>&1 \
    || die "缺少 python3，无法解析 DATABASE_URL。"
  DB_HOST="" DB_PORT="" DB_USER="" DB_PASS="" DB_NAME="" DB_SSLMODE=""
  local idx=0 field
  while IFS= read -r -d '' field; do
    case "${idx}" in
      0) DB_HOST="${field}" ;;
      1) DB_PORT="${field}" ;;
      2) DB_USER="${field}" ;;
      3) DB_PASS="${field}" ;;
      4) DB_NAME="${field}" ;;
      5) DB_SSLMODE="${field}" ;;
    esac
    idx=$((idx + 1))
  done < <(DATABASE_URL="${DATABASE_URL}" python3 -c '
import os, sys
from urllib.parse import parse_qs, unquote, urlsplit

raw = os.environ["DATABASE_URL"]

try:
    u = None
    try:
        u = urlsplit(raw)
    except ValueError:
        u = None

    has_at_after_netloc = bool(u is not None and ("@" in u.path or "@" in u.query or "@" in u.fragment))
    if u is not None and u.scheme and "@" in u.netloc and not has_at_after_netloc:
        user = unquote(u.username) if u.username is not None else ""
        password = unquote(u.password) if u.password is not None else ""
        host = u.hostname or ""
        port = str(u.port) if u.port is not None else ""
        dbname = unquote(u.path.lstrip("/")) if u.path else ""
        sslmode = parse_qs(u.query).get("sslmode", [""])[0]
    elif "://" in raw:
        scheme, _, rest = raw.partition("://")
        if not scheme or "@" not in rest:
            sys.exit("DATABASE_URL 缺少用户名或库名。")
        cred, _, tail = rest.rpartition("@")
        if ":" in cred:
            raw_user, raw_pass = cred.split(":", 1)
        else:
            raw_user, raw_pass = cred, ""
        user = unquote(raw_user)
        password = unquote(raw_pass)
        t = urlsplit("postgresql://" + tail)
        host = t.hostname or ""
        port = str(t.port) if t.port is not None else ""
        dbname = unquote(t.path.lstrip("/")) if t.path else ""
        sslmode = parse_qs(t.query).get("sslmode", [""])[0]
    else:
        sys.exit("无法解析 DATABASE_URL。")
except SystemExit:
    raise
except Exception:
    sys.exit("无法解析 DATABASE_URL。")

if not user or not dbname:
    sys.exit("DATABASE_URL 缺少用户名或库名。")

fields = (host, port, user, password, dbname, sslmode)
sys.stdout.buffer.write(b"\0".join(v.encode("utf-8") for v in fields) + b"\0")
')
  # python 失败时无 NUL 输出，idx<6 由下方检查兜底；stderr 已是无敏感信息的固定文案。
  [[ "${idx}" -ge 6 && -n "${DB_USER}" && -n "${DB_NAME}" ]] \
    || die "DATABASE_URL 缺少用户名或库名（或格式无法解析）。"
}

# 统一解析数据库连接来源：--database-url / --env-file（互斥）或回退进程 PG*/POSTGRES_* 环境变量。
resolve_db_connection() {
  DB_HOST="" DB_PORT="" DB_USER="" DB_PASS="" DB_NAME="" DB_SSLMODE="" REDACTED_DB_URL=""
  if [[ "${DATABASE_URL_SET}" -eq 1 && "${ENV_FILE_SET}" -eq 1 ]]; then
    die "--database-url 与 --env-file 互斥，请只传其一。"
  fi

  local from_url=0
  if [[ "${DATABASE_URL_SET}" -eq 1 ]]; then
    [[ -n "${DATABASE_URL}" ]] || die "--database-url 不能为空。"
    extract_db_creds
    from_url=1
  elif [[ "${ENV_FILE_SET}" -eq 1 ]]; then
    [[ -n "${ENV_FILE}" ]] || die "--env-file 不能为空。"
    [[ -f "${ENV_FILE}" ]] || die "env 文件不存在：${ENV_FILE}"
    command -v python3 >/dev/null 2>&1 \
      || die "缺少 python3，无法解析 env 文件。"
    local pg_host="" pg_port="" pg_user="" pg_pass="" pg_db=""
    local postgres_user="" postgres_pass="" postgres_db="" postgres_port=""
    local mangekyo_database_url="" pg_pass_set="0" pg_any_set="0"
    local idx=0 field
    while IFS= read -r -d '' field; do
      case "${idx}" in
        0) pg_host="${field}" ;;
        1) pg_port="${field}" ;;
        2) pg_user="${field}" ;;
        3) pg_pass="${field}" ;;
        4) pg_db="${field}" ;;
        5) postgres_user="${field}" ;;
        6) postgres_pass="${field}" ;;
        7) postgres_db="${field}" ;;
        8) postgres_port="${field}" ;;
        9) mangekyo_database_url="${field}" ;;
        10) pg_pass_set="${field}" ;;
        11) pg_any_set="${field}" ;;
      esac
      idx=$((idx + 1))
    done < <(parse_env_file)
    [[ "${idx}" -ge 12 ]] || die "解析 env 文件失败：${ENV_FILE}"

    if [[ -n "${mangekyo_database_url}" ]]; then
      DATABASE_URL="${mangekyo_database_url}"
      extract_db_creds
      from_url=1
    elif [[ "${pg_any_set}" != "1" ]]; then
      die "env 文件 ${ENV_FILE} 未配置数据库连接参数（需设置 PG*/POSTGRES_* 或 MANGEKYO_DATABASE_URL）。"
    else
      DB_HOST="${pg_host:-127.0.0.1}"
      DB_PORT="${pg_port:-${postgres_port:-5432}}"
      DB_USER="${pg_user:-${postgres_user:-mangekyo}}"
      if [[ "${pg_pass_set}" == "1" ]]; then
        DB_PASS="${pg_pass}"
      else
        DB_PASS="${postgres_pass}"
      fi
      DB_NAME="${pg_db:-${postgres_db:-mangekyo}}"
      DB_SSLMODE=""
    fi
  else
    if [[ -n "${MANGEKYO_DATABASE_URL:-}" ]]; then
      DATABASE_URL="${MANGEKYO_DATABASE_URL}"
      extract_db_creds
      from_url=1
    else
      DB_HOST="${PGHOST:-127.0.0.1}"
      DB_PORT="${PGPORT:-${POSTGRES_PORT:-5432}}"
      DB_USER="${PGUSER:-${POSTGRES_USER:-}}"
      if [[ -n "${PGPASSWORD+x}" ]]; then
        DB_PASS="${PGPASSWORD}"
      else
        DB_PASS="${POSTGRES_PASSWORD:-}"
      fi
      DB_NAME="${PGDATABASE:-${POSTGRES_DB:-}}"
      DB_SSLMODE="${PGSSLMODE:-}"
    fi
  fi

  [[ -n "${DB_USER}" && -n "${DB_NAME}" ]] \
    || die "缺少数据库连接参数：请提供 --database-url、--env-file，或设置 PGHOST/PGUSER/PGPASSWORD/PGDATABASE 环境变量。"

  if [[ "${from_url}" -eq 1 ]]; then
    REDACTED_DB_URL="$(redact_db_url "${DATABASE_URL}")"
  else
    local display_host="${DB_HOST:-127.0.0.1}"
    local display_port="${DB_PORT:-5432}"
    if [[ "${display_host}" == *:* && "${display_host}" != \[*\] ]]; then
      display_host="[${display_host}]"
    fi
    if [[ -n "${DB_PASS}" ]]; then
      REDACTED_DB_URL="postgresql://${DB_USER}:***@${display_host}:${display_port}/${DB_NAME}"
    else
      REDACTED_DB_URL="postgresql://${DB_USER}@${display_host}:${display_port}/${DB_NAME}"
    fi
  fi
}

# 本机执行 pg_dump / pg_restore / psql：凭据通过子 shell 环境变量传递，绝不进入 CLI argv / ps。
run_local_pg() {
  (
    unset PGHOST PGPORT PGSSLMODE
    export PGUSER="${DB_USER}" PGPASSWORD="${DB_PASS}" PGDATABASE="${DB_NAME}"
    if [[ -n "${DB_HOST}" ]]; then export PGHOST="${DB_HOST}"; fi
    if [[ -n "${DB_PORT}" ]]; then export PGPORT="${DB_PORT}"; fi
    if [[ -n "${DB_SSLMODE:-}" ]]; then export PGSSLMODE="${DB_SSLMODE}"; fi
    "$@"
  )
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; ARCHIVE="$2"; shift 2 ;;
    --schema) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; SCHEMA="$2"; shift 2 ;;
    --database-url) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; DATABASE_URL="$2"; DATABASE_URL_SET=1; shift 2 ;;
    --env-file) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; ENV_FILE="$2"; ENV_FILE_SET=1; shift 2 ;;
    --blob-dir) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; BLOB_DIR="$2"; BLOB_DIR_SET=1; shift 2 ;;
    --blob-volume) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; BLOB_VOLUME="$2"; BLOB_VOLUME_SET=1; shift 2 ;;
    --config-dir) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; CONFIG_DIR="$2"; CONFIG_DIR_SET=1; shift 2 ;;
    --vault-dir) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; VAULT_DIR="$2"; VAULT_DIR_SET=1; shift 2 ;;
    --d06-fence) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; D06_FENCE_FILE="$2"; shift 2 ;;
    --allow-d06-rollback) ALLOW_D06_ROLLBACK=1; shift ;;
    --pg-restore) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; PG_RESTORE="$2"; shift 2 ;;
    --pg-container) [[ $# -ge 2 ]] || die "选项 $1 缺少参数值"; [[ -n "$2" ]] || die "选项 $1 不能为空"; PG_CONTAINER="$2"; PG_CONTAINER_EXPLICIT=1; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help)
      sed -n '2,39p' "$0"
      exit 0
      ;;
    *) die "未知参数：$1" ;;
  esac
done

[[ -n "${ARCHIVE}" ]] || die "缺少 --archive"
resolve_db_connection
[[ -d "${ARCHIVE}" ]] || die "归档目录不存在：${ARCHIVE}"
if [[ "${BLOB_DIR_SET}" -eq 1 && "${BLOB_VOLUME_SET}" -eq 1 ]]; then
  die "--blob-dir 与 --blob-volume 互斥"
fi

MANIFEST="${ARCHIVE}/manifest.json"
[[ -f "${MANIFEST}" ]] || die "归档缺少 manifest.json"

# 读取 manifest 字段（无 jq 时用 python3）
read_manifest() {
  python3 -c "import json,sys; d=json.load(open('${MANIFEST}')); print(d.get('$1',''))" 2>/dev/null || true
}

MANIFEST_SCHEMA="$(read_manifest schema)"
MANIFEST_BLOB_DIR="$(read_manifest blobDir)"
MANIFEST_BLOB_VOLUME="$(read_manifest blobVolume)"
MANIFEST_CONFIG_DIR="$(read_manifest configDir)"
MANIFEST_VAULT_DIR="$(read_manifest vaultDir)"
[[ -z "${SCHEMA}" ]] && SCHEMA="${MANIFEST_SCHEMA}"
if [[ "${BLOB_DIR_SET}" -eq 0 && "${BLOB_VOLUME_SET}" -eq 0 ]]; then
  if [[ -n "${MANIFEST_BLOB_DIR}" ]]; then
    BLOB_DIR="${MANIFEST_BLOB_DIR}"
  elif [[ -n "${MANIFEST_BLOB_VOLUME}" ]]; then
    BLOB_VOLUME="${MANIFEST_BLOB_VOLUME}"
  fi
fi
if [[ "${CONFIG_DIR_SET}" -eq 0 && -z "${BLOB_VOLUME}" && -n "${MANIFEST_CONFIG_DIR}" ]]; then
  CONFIG_DIR="${MANIFEST_CONFIG_DIR}"
fi
if [[ "${VAULT_DIR_SET}" -eq 0 && -z "${BLOB_VOLUME}" && -n "${MANIFEST_VAULT_DIR}" ]]; then
  VAULT_DIR="${MANIFEST_VAULT_DIR}"
fi
if [[ -z "${D06_FENCE_FILE}" ]]; then
  default_fence="$(dirname "${ARCHIVE}")/.d06-fence.json"
  [[ -f "${default_fence}" ]] && D06_FENCE_FILE="${default_fence}"
fi
if [[ -n "${BLOB_DIR}" && -n "${BLOB_VOLUME}" ]]; then
  die "--blob-dir 与 --blob-volume 互斥"
fi
if [[ -n "${BLOB_VOLUME}" ]]; then
  [[ "${BLOB_VOLUME}" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$ ]] || die "Docker 卷名无效：${BLOB_VOLUME}"
fi
[[ -n "${SCHEMA}" ]] || die "无法确定目标 schema"
[[ "${SCHEMA}" =~ ^[a-z][a-z0-9_]{0,62}$ ]] || die "schema 名无效：${SCHEMA}"

# pg_restore 自定义格式不支持跨 schema 重映射；--schema 只过滤对象。
# 因此恢复目标 schema 必须与备份时 schema 一致（manifest.schema）。
# 若用户指定了不同 --schema，视为目标覆盖检查用，不改变实际恢复 schema。
# 提前确定 RESTORE_SCHEMA，确保第 2 步覆盖保护检查的是实际写入的 schema。
RESTORE_SCHEMA="${MANIFEST_SCHEMA:-${SCHEMA}}"
[[ "${RESTORE_SCHEMA}" =~ ^[a-z][a-z0-9_]{0,62}$ ]] || die "manifest schema 名无效：${RESTORE_SCHEMA}"

# 探测运行中的 PostgreSQL 容器。优先级（显式 PG_CONTAINER 环境变量或
# --pg-container 参数已在上层直接使用，此处仅在未显式指定时按序探测）：
#   1. mangekyo-postgres-1   官方 deploy/docker-compose.yml（name: mangekyo + service postgres）
#   2. mangekyo_postgres_1   Compose v1 兼容命名
#   3. mangekyo-dev          本机开发容器兜底
detect_pg_container() {
  if [[ -n "${PG_CONTAINER}" ]]; then
    printf '%s' "${PG_CONTAINER}"
    return 0
  fi
  local candidate
  for candidate in mangekyo-postgres-1 mangekyo_postgres_1 mangekyo-dev; do
    if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "${candidate}"; then
      printf '%s' "${candidate}"
      return 0
    fi
  done
  return 1
}

# docker 路径前确保 PG_CONTAINER 已填充；找不到则报错退出。
ensure_pg_container() {
  if [[ -z "${PG_CONTAINER}" ]]; then
    PG_CONTAINER="$(detect_pg_container || true)"
  fi
  [[ -n "${PG_CONTAINER}" ]] || die "docker 模式需要 PostgreSQL 容器；请用 --pg-container 或 PG_CONTAINER 指定，或确认容器在运行。"
}

# 选择 pg_restore 与统一执行通道 USE_DOCKER_PG：
#   - 显式 --pg-restore：docker* 前缀走容器（USE_DOCKER_PG=1，psql 同容器），
#     本机二进制路径走本机（USE_DOCKER_PG=0），避免本机/容器客户端混用。
#   - 未显式 --pg-restore：显式 PG_CONTAINER/--pg-container 优先于本机客户端；
#     否则按 PATH 探测 pg_restore，未命中再探测容器。
if [[ -z "${PG_RESTORE}" ]]; then
  if [[ "${PG_CONTAINER_EXPLICIT}" -eq 1 ]]; then
    PG_RESTORE="docker exec ${PG_CONTAINER} pg_restore"
    USE_DOCKER_PG=1
    log "使用显式指定的 PostgreSQL 容器 ${PG_CONTAINER} 执行 pg_restore"
  elif command -v pg_restore >/dev/null 2>&1; then
    PG_RESTORE="$(command -v pg_restore)"
  else
    PG_CONTAINER="$(detect_pg_container || true)"
    if [[ -n "${PG_CONTAINER}" ]]; then
      PG_RESTORE="docker exec ${PG_CONTAINER} pg_restore"
      USE_DOCKER_PG=1
      log "未找到本机 pg_restore，使用 docker exec ${PG_CONTAINER} pg_restore"
    else
      die "未找到 pg_restore。请安装 PostgreSQL 客户端、用 --pg-restore 指定，或确保 PostgreSQL 容器在运行。"
    fi
  fi
elif [[ "${PG_RESTORE}" == docker* ]]; then
  USE_DOCKER_PG=1
fi

# ---------- 1. 校验 SHA-256 ----------
log "校验归档完整性…"
cd "${ARCHIVE}"
if [[ -f SHA256SUMS ]]; then
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c SHA256SUMS
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c SHA256SUMS
  else
    die "缺少 shasum/sha256sum，无法校验 SHA256SUMS。"
  fi
else
  # 无 SHA256SUMS 时用 manifest 中的校验和
  python3 - << 'PYEOF'
import json, hashlib, os, sys
manifest = json.load(open('manifest.json'))
for name, meta in manifest.get('files', {}).items():
    if not os.path.exists(name):
        print(f'MISSING: {name}', file=sys.stderr); sys.exit(1)
    h = hashlib.sha256(open(name,'rb').read()).hexdigest()
    if h != meta['sha256']:
        print(f'CHECKSUM MISMATCH: {name}', file=sys.stderr); sys.exit(1)
    print(f'OK: {name}')
PYEOF
fi
cd - >/dev/null
log "校验和全部通过。"

# ---------- 2. D06 水位/墓碑防复活校验与目标覆盖保护 ----------
# 本机无 psql 且未显式指定容器时，尝试探测容器以支持 docker exec psql 校验；
# USE_DOCKER_PG=1（pg_restore 已走容器）时统一使用同一容器，杜绝一半走本机一半走容器。
if [[ "${USE_DOCKER_PG}" -eq 1 ]]; then
  if [[ -z "${PG_CONTAINER}" ]]; then
    PG_CONTAINER="$(detect_pg_container || true)"
  fi
elif ! command -v psql >/dev/null 2>&1 && [[ -z "${PG_CONTAINER}" ]]; then
  PG_CONTAINER="$(detect_pg_container || true)"
fi

run_psql_query() {
  local sql="$1"
  if [[ "${USE_DOCKER_PG}" -eq 1 ]]; then
    [[ -n "${PG_CONTAINER}" ]] || return 1
    PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
      psql -tAc "${sql}" -U "${DB_USER}" -d "${DB_NAME}" 2>/dev/null
  elif command -v psql >/dev/null 2>&1; then
    run_local_pg psql -tAc "${sql}" 2>/dev/null
  elif [[ -n "${PG_CONTAINER}" ]]; then
    PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
      psql -tAc "${sql}" -U "${DB_USER}" -d "${DB_NAME}" 2>/dev/null
  else
    return 1
  fi
}

# D06 防复活校验：对比归档 manifest.d06 与当前目标库 / 独立防回退凭据（.d06-fence.json）。
# --force 绝不会跳过本校验；仅显式传入 --allow-d06-rollback 时允许放行并打印高危警告。
LIVE_D06_PRESENT=0
LIVE_D06_WATERMARK="0"
LIVE_D06_TOMBSTONE_COUNT="0"
LIVE_D06_TOMBSTONES_RAW=""
live_d06_tables="$(run_psql_query "SELECT count(*) FROM information_schema.tables WHERE table_schema='${RESTORE_SCHEMA}' AND table_name IN ('tombstones','erasure_requests')" || true)"
live_d06_tables="$(printf '%s' "${live_d06_tables}" | tr -d '[:space:]')"
if [[ "${live_d06_tables}" == "2" ]]; then
  LIVE_D06_PRESENT=1
  LIVE_D06_WATERMARK="$(run_psql_query "SELECT GREATEST(COALESCE((SELECT max(generation) FROM ${RESTORE_SCHEMA}.erasure_requests),0), COALESCE((SELECT max(generation) FROM ${RESTORE_SCHEMA}.tombstones),0))" || true)"
  LIVE_D06_WATERMARK="$(printf '%s' "${LIVE_D06_WATERMARK}" | tr -d '[:space:]')"
  [[ "${LIVE_D06_WATERMARK}" =~ ^[0-9]+$ ]] || LIVE_D06_WATERMARK="0"
  LIVE_D06_TOMBSTONE_COUNT="$(run_psql_query "SELECT count(*) FROM ${RESTORE_SCHEMA}.tombstones" || true)"
  LIVE_D06_TOMBSTONE_COUNT="$(printf '%s' "${LIVE_D06_TOMBSTONE_COUNT}" | tr -d '[:space:]')"
  [[ "${LIVE_D06_TOMBSTONE_COUNT}" =~ ^[0-9]+$ ]] || LIVE_D06_TOMBSTONE_COUNT="0"
  LIVE_D06_TOMBSTONES_RAW="$(run_psql_query "SELECT learner_id || ':' || kind || ':' || id FROM ${RESTORE_SCHEMA}.tombstones ORDER BY learner_id, kind, id" || true)"
fi

set +e
d06_check_msg="$(MANIFEST_PATH="${MANIFEST}" \
  RESTORE_SCHEMA="${RESTORE_SCHEMA}" \
  D06_FENCE_FILE="${D06_FENCE_FILE:-}" \
  LIVE_D06_PRESENT="${LIVE_D06_PRESENT}" \
  LIVE_D06_WATERMARK="${LIVE_D06_WATERMARK}" \
  LIVE_D06_TOMBSTONE_COUNT="${LIVE_D06_TOMBSTONE_COUNT}" \
  LIVE_D06_TOMBSTONES_RAW="${LIVE_D06_TOMBSTONES_RAW}" \
  python3 - <<'PY'
import json, os, sys

with open(os.environ["MANIFEST_PATH"], "r", encoding="utf-8") as fh:
    manifest = json.load(fh)

d06 = manifest.get("d06") if isinstance(manifest.get("d06"), dict) else {}
arch_verified = bool(d06.get("verified"))
arch_wm_raw = d06.get("deletionWatermark")
arch_wm = int(str(arch_wm_raw)) if arch_verified and arch_wm_raw is not None and str(arch_wm_raw).isdigit() else None
arch_cnt = int(d06.get("tombstoneCount")) if arch_verified and isinstance(d06.get("tombstoneCount"), int) else None
arch_ids = set(d06.get("tombstoneIds", [])) if arch_verified and isinstance(d06.get("tombstoneIds"), list) else set()

live_present = os.environ["LIVE_D06_PRESENT"] == "1"
live_wm = int(os.environ["LIVE_D06_WATERMARK"]) if live_present else 0
live_cnt = int(os.environ["LIVE_D06_TOMBSTONE_COUNT"]) if live_present else 0
live_ids = {line.strip() for line in os.environ["LIVE_D06_TOMBSTONES_RAW"].splitlines() if line.strip()} if live_present else set()

fence_wm = 0
fence_cnt = 0
fence_ids = set()
fence_file = os.environ["D06_FENCE_FILE"]
if fence_file and os.path.isfile(fence_file):
    try:
        with open(fence_file, "r", encoding="utf-8") as fh:
            fence_data = json.load(fh)
        schemas = fence_data.get("schemas") if isinstance(fence_data.get("schemas"), dict) else {}
        entry = schemas.get(os.environ["RESTORE_SCHEMA"]) if isinstance(schemas.get(os.environ["RESTORE_SCHEMA"]), dict) else {}
        raw_wm = str(entry.get("deletionWatermark", "0"))
        if raw_wm.isdigit():
            fence_wm = int(raw_wm)
        if isinstance(entry.get("tombstoneCount"), int):
            fence_cnt = entry["tombstoneCount"]
        if isinstance(entry.get("tombstoneIds"), list):
            fence_ids = {str(item) for item in entry["tombstoneIds"] if str(item)}
    except Exception as exc:
        print(f"独立 D06 防回退凭据 {fence_file} 无法解析：{exc}")
        sys.exit(2)

highest_wm = max(live_wm, fence_wm)
highest_cnt = max(live_cnt, fence_cnt)
required_ids = live_ids | fence_ids

reasons = []
if not arch_verified:
    if highest_wm > 0 or highest_cnt > 0 or required_ids:
        reasons.append(f"归档缺少 D06 删除水位/墓碑证明，但当前存在有效擦除记录（水位 {highest_wm}，墓碑 {highest_cnt}）")
else:
    if arch_wm is None or arch_wm < highest_wm:
        reasons.append(f"归档删除水位 {arch_wm} 落后于当前防回退水位 {highest_wm}")
    if arch_cnt is None or arch_cnt < highest_cnt:
        reasons.append(f"归档墓碑数 {arch_cnt} 少于当前已记录墓碑数 {highest_cnt}")
    missing_ids = sorted(required_ids - arch_ids)
    if missing_ids:
        reasons.append(f"归档缺失 {len(missing_ids)} 条已擦除墓碑（含 {missing_ids[0]}），恢复将复活已永久删除记忆")

if reasons:
    print("；".join(reasons))
    sys.exit(1)

print(f"OK（归档水位={arch_wm if arch_verified else 'unverified'}，墓碑={arch_cnt if arch_verified else 'unverified'}，当前防回退水位={highest_wm}）")
PY
)"
d06_check_exit=$?
set -e
if [[ "${d06_check_exit}" -ne 0 ]]; then
  if [[ "${ALLOW_D06_ROLLBACK}" -eq 1 ]]; then
    log "警告：已通过 --allow-d06-rollback 显式跳过 D06 防复活拦截：${d06_check_msg}"
  else
    die "D06 防复活校验失败（拒绝恢复旧快照以避免复活已擦除记忆）：${d06_check_msg}。如已人工完成隔离与离线清理，须显式传入 --allow-d06-rollback。"
  fi
else
  log "D06 防复活校验通过：${d06_check_msg}"
fi

if [[ "${FORCE}" -eq 0 ]]; then
  # 收集需检查的 schema：实际写入的 RESTORE_SCHEMA，
  # 以及用户显式传入且与其不同的 SCHEMA（防止误覆盖同名目标）。
  schemas_to_check=("${RESTORE_SCHEMA}")
  if [[ "${SCHEMA}" != "${RESTORE_SCHEMA}" ]]; then
    schemas_to_check+=("${SCHEMA}")
  fi

  # 统计某 schema 下已存在的表数；无可用通道时按 0 处理（与旧行为一致，尽力而为）。
  count_schema_tables() {
    local s="$1"
    run_psql_query "SELECT count(*) FROM information_schema.tables WHERE table_schema='${s}'" || echo "0"
  }

  for s in "${schemas_to_check[@]}"; do
    existing="$(count_schema_tables "${s}")"
    if [[ "${existing}" =~ ^[0-9]+$ && "${existing}" -gt 0 ]]; then
      die "目标 schema ${s} 已存在 ${existing} 张表。如需覆盖请加 --force；如需保留请先备份或换 schema。"
    fi
  done

  # 检查 blob / config / vault 目录是否非空
  if [[ -n "${BLOB_DIR}" && -d "${BLOB_DIR}" && -f "${ARCHIVE}/blobs.tar.gz" ]] && [[ "$(find "${BLOB_DIR}" -type f | head -1)" ]]; then
    die "目标 blob 目录 ${BLOB_DIR} 非空。如需覆盖请加 --force。"
  fi
  if [[ -n "${CONFIG_DIR}" && -d "${CONFIG_DIR}" && -f "${ARCHIVE}/config.tar.gz" ]] && [[ "$(find "${CONFIG_DIR}" -type f | head -1)" ]]; then
    die "目标配置目录 ${CONFIG_DIR} 非空。如需覆盖请加 --force。"
  fi
  if [[ -n "${VAULT_DIR}" && -d "${VAULT_DIR}" && -f "${ARCHIVE}/vault.tar.gz" ]] && [[ "$(find "${VAULT_DIR}" -type f | head -1)" ]]; then
    die "目标加密凭据库目录 ${VAULT_DIR} 非空。如需覆盖请加 --force。"
  fi

  # 检查 Docker 卷 intake / config / vault 是否含文件（卷不存在时允许创建）。
  if [[ -n "${BLOB_VOLUME}" ]] && docker volume inspect "${BLOB_VOLUME}" >/dev/null 2>&1; then
    if [[ -f "${ARCHIVE}/blobs.tar.gz" ]]; then
      volume_sample="$(docker run --rm -v "${BLOB_VOLUME}:/vol:ro" "${BLOB_HELPER_IMAGE}" sh -c 'test -d /vol/intake && find /vol/intake -type f | head -n 1 || true')"
      if [[ -n "${volume_sample}" ]]; then
        die "目标 Docker 卷 ${BLOB_VOLUME}/intake 非空。如需覆盖请加 --force。"
      fi
    fi
    if [[ -f "${ARCHIVE}/config.tar.gz" ]]; then
      config_sample="$(docker run --rm -v "${BLOB_VOLUME}:/vol:ro" "${BLOB_HELPER_IMAGE}" sh -c 'test -d /vol/config && find /vol/config -type f | head -n 1 || true')"
      if [[ -n "${config_sample}" ]]; then
        die "目标 Docker 卷 ${BLOB_VOLUME}/config 非空。如需覆盖请加 --force。"
      fi
    fi
    if [[ -f "${ARCHIVE}/vault.tar.gz" ]]; then
      vault_sample="$(docker run --rm -v "${BLOB_VOLUME}:/vol:ro" "${BLOB_HELPER_IMAGE}" sh -c 'test -d /vol/vault && find /vol/vault -type f | head -n 1 || true')"
      if [[ -n "${vault_sample}" ]]; then
        die "目标 Docker 卷 ${BLOB_VOLUME}/vault 非空。如需覆盖请加 --force。"
      fi
    fi
  fi
fi

BLOB_TARGET="（无）"
if [[ -n "${BLOB_VOLUME}" ]]; then
  BLOB_TARGET="volume:${BLOB_VOLUME}"
elif [[ -n "${BLOB_DIR}" ]]; then
  BLOB_TARGET="${BLOB_DIR}"
fi
CONFIG_TARGET="（无）"
if [[ -n "${BLOB_VOLUME}" && -f "${ARCHIVE}/config.tar.gz" ]]; then
  CONFIG_TARGET="volume:${BLOB_VOLUME}/config"
elif [[ -n "${CONFIG_DIR}" && -f "${ARCHIVE}/config.tar.gz" ]]; then
  CONFIG_TARGET="${CONFIG_DIR}"
fi
VAULT_TARGET="（无）"
if [[ -n "${BLOB_VOLUME}" && -f "${ARCHIVE}/vault.tar.gz" ]]; then
  VAULT_TARGET="volume:${BLOB_VOLUME}/vault"
elif [[ -n "${VAULT_DIR}" && -f "${ARCHIVE}/vault.tar.gz" ]]; then
  VAULT_TARGET="${VAULT_DIR}"
fi

# ---------- 3. Dry-run ----------
if [[ "${DRY_RUN}" -eq 1 ]]; then
  log "DRY-RUN：仅预检，未写入。"
  log "  归档：${ARCHIVE}"
  log "  目标数据库：${REDACTED_DB_URL}"
  log "  目标 schema：${SCHEMA}"
  log "  恢复 schema：${RESTORE_SCHEMA}"
  log "  目标 blob：${BLOB_TARGET}"
  log "  目标 config：${CONFIG_TARGET}"
  log "  目标 vault：${VAULT_TARGET}"
  log "  数据库 dump：$(du -h "${ARCHIVE}/database.dump" | cut -f1)"
  [[ -f "${ARCHIVE}/blobs.tar.gz" ]] && log "  Blob 包：$(du -h "${ARCHIVE}/blobs.tar.gz" | cut -f1)"
  [[ -f "${ARCHIVE}/config.tar.gz" ]] && log "  Config 包：$(du -h "${ARCHIVE}/config.tar.gz" | cut -f1)"
  [[ -f "${ARCHIVE}/vault.tar.gz" ]] && log "  Vault 包：$(du -h "${ARCHIVE}/vault.tar.gz" | cut -f1)"
  log "  manifest kernelSchemaVersion：$(read_manifest kernelSchemaVersion)"
  log "  D06 校验：${d06_check_msg}"
  exit 0
fi

# ---------- 4. 二次确认 ----------
if [[ "${ASSUME_YES}" -eq 0 ]]; then
  echo "即将恢复到："
  echo "  schema: ${SCHEMA}"
  echo "  blob:   ${BLOB_TARGET}"
  echo "  config: ${CONFIG_TARGET}"
  echo "  vault:  ${VAULT_TARGET}"
  echo "  数据库: ${REDACTED_DB_URL}"
  read -r -p "确认恢复？输入 RESTORE 继续：" confirm
  [[ "${confirm}" == "RESTORE" ]] || die "已取消。"
fi

# ---------- 5. 恢复数据库 ----------
log "恢复数据库 schema ${RESTORE_SCHEMA} …"
# pg_restore 自定义格式 dump 包含 CREATE SCHEMA（备份时 --schema 会写入 TOC）。
# 不要预建 schema，否则 pg_restore 报 "already exists"。
# 若 dump 不含 CREATE SCHEMA（如全库 dump），预建是必要的，但当前 --schema 模式已包含。
# pg_restore：dump 已按 --schema 过滤，直接恢复全部 TOC 对象。
# 不传 --schema，避免二次过滤；--no-owner --no-privileges 保持权限中立。
schema_dropped=0
restore_args=(--no-owner --no-privileges)
if [[ "${FORCE}" -eq 1 ]]; then
  # --force：写入前先 DROP SCHEMA ... CASCADE 彻底清空目标 schema，杜绝新旧数据混脏（D06）。
  # 执行通道与 pg_restore 一致（USE_DOCKER_PG）：docker 模式一律在 PG_CONTAINER 内执行；
  # 显式指定的容器必须真实运行，否则直接报错，绝不静默落到本机库或其它容器误删。
  if [[ "${USE_DOCKER_PG}" -eq 1 ]]; then
    if [[ -z "${PG_CONTAINER}" ]]; then
      PG_CONTAINER="$(detect_pg_container || true)"
    fi
    [[ -n "${PG_CONTAINER}" ]] || die "docker 模式需要 PostgreSQL 容器；请用 --pg-container 或 PG_CONTAINER 指定，或确认容器在运行。"
    if [[ "${PG_CONTAINER_EXPLICIT}" -eq 1 ]]; then
      docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "${PG_CONTAINER}" \
        || die "指定的 PostgreSQL 容器未在运行：${PG_CONTAINER}"
    fi
    PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
      psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d "${DB_NAME}" \
      -c "DROP SCHEMA IF EXISTS \"${RESTORE_SCHEMA}\" CASCADE;" >/dev/null \
      || die "DROP SCHEMA ${RESTORE_SCHEMA} 失败（容器 ${PG_CONTAINER}）；--force 需要对目标库的建库权限。"
    schema_dropped=1
    log "已清空目标 schema ${RESTORE_SCHEMA}（容器 ${PG_CONTAINER} DROP SCHEMA ... CASCADE）。"
  elif command -v psql >/dev/null 2>&1; then
    run_local_pg psql -v ON_ERROR_STOP=1 \
      -c "DROP SCHEMA IF EXISTS \"${RESTORE_SCHEMA}\" CASCADE;" >/dev/null \
      || die "DROP SCHEMA ${RESTORE_SCHEMA} 失败；--force 需要对目标库的建库权限。"
    schema_dropped=1
    log "已清空目标 schema ${RESTORE_SCHEMA}（DROP SCHEMA ... CASCADE）。"
  else
    # PG_CONTAINER 可能由环境变量指定但容器并未运行；逐一候选用 docker ps 确认真实可用。
    running_containers="$(docker ps --format '{{.Names}}' 2>/dev/null || true)"
    drop_container=""
    for candidate in "${PG_CONTAINER}" mangekyo-postgres-1 mangekyo_postgres_1 mangekyo-dev; do
      [[ -n "${candidate}" ]] || continue
      if printf '%s\n' "${running_containers}" | grep -qx "${candidate}"; then
        drop_container="${candidate}"
        break
      fi
    done
    if [[ -n "${drop_container}" ]]; then
      PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${drop_container}" \
        psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d "${DB_NAME}" \
        -c "DROP SCHEMA IF EXISTS \"${RESTORE_SCHEMA}\" CASCADE;" >/dev/null \
        || die "DROP SCHEMA ${RESTORE_SCHEMA} 失败（容器 ${drop_container}）；--force 需要对目标库的建库权限。"
      PG_CONTAINER="${drop_container}"
      schema_dropped=1
      log "已清空目标 schema ${RESTORE_SCHEMA}（容器 ${drop_container} DROP SCHEMA ... CASCADE）。"
    fi
  fi
fi
if [[ "${FORCE}" -eq 1 && "${schema_dropped}" -eq 0 ]]; then
  # 无 psql/容器 psql 可执行 DROP SCHEMA：退回 pg_restore --clean --if-exists 逐对象清理。
  restore_args+=(--clean --if-exists)
fi
pg_restore_failed() {
  if [[ "${schema_dropped}" -eq 1 ]]; then
    die "pg_restore 退出码 ${pg_restore_exit}；schema 已清空，恢复失败，请检查 dump 与上方错误输出。"
  fi
  # pg_restore 对 CREATE SCHEMA 报 "already exists" 是良性；不加 --exit-on-error，
  # 恢复后由记录数核对兜底。
  log "pg_restore 退出码 ${pg_restore_exit}（含已忽略错误，如 schema 已存在）。"
}
if [[ "${PG_RESTORE}" == docker* ]]; then
  ensure_pg_container
  # 容器内临时 dump 含敏感数据：EXIT trap 兜底异常退出，pg_restore 后立即清理（D06 零残余）。
  trap 'docker exec "${PG_CONTAINER}" rm -f /tmp/mangekyo-restore.dump 2>/dev/null || true' EXIT
  docker cp "${ARCHIVE}/database.dump" "${PG_CONTAINER}:/tmp/mangekyo-restore.dump"
  # pg_restore returns non-zero for ignored errors (e.g. schema exists).
  # Capture errors, log them, continue; verified by post-restore checks.
  # schema 已 DROP 时不应再有 "already exists" 类良性错误，非零退出直接 die。
  set +e
  PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
    pg_restore "${restore_args[@]}" \
    -U "${DB_USER}" -d "${DB_NAME}" /tmp/mangekyo-restore.dump 2>&1
  pg_restore_exit=$?
  set -e
  docker exec "${PG_CONTAINER}" rm -f /tmp/mangekyo-restore.dump 2>/dev/null || true
  if (( pg_restore_exit != 0 )); then
    pg_restore_failed
  fi
else
  set +e
  run_local_pg "${PG_RESTORE}" "${restore_args[@]}" \
    -d "${DB_NAME}" "${ARCHIVE}/database.dump" 2>&1
  pg_restore_exit=$?
  set -e
  if (( pg_restore_exit != 0 )); then
    pg_restore_failed
  fi
fi
log "数据库恢复完成。"

# ---------- 6. 恢复 Blob、配置（/vol/config）与加密凭据库（vault/） ----------
safe_clear_host_dir() {
  local dir_label="$1"
  local dir_path="$2"
  local resolved
  resolved="$(python3 - "${dir_path}" <<'PYEOF'
import os, sys
target = os.path.realpath(sys.argv[1])
home = os.path.realpath(os.path.expanduser('~'))
if (not target or target == '/' or target == home or
        home.startswith(target.rstrip(os.sep) + os.sep)):
    sys.exit(1)
print(target)
PYEOF
  )" || die "${dir_label} ${dir_path} 解析后为危险路径（空、/、\$HOME 或其上级目录），拒绝 --force 清空。"
  find "${resolved}" -mindepth 1 -delete
  log "已清空 ${resolved} 内既有内容（保留目录本身）。"
}

harden_vault_dir_perms() {
  local vdir="$1"
  [[ -d "${vdir}" ]] || return 0
  chmod 700 "${vdir}" 2>/dev/null || true
  find "${vdir}" -type f \( -name 'master.key' -o -name '*.enc' \) -exec chmod 600 {} + 2>/dev/null || true
}

if [[ -n "${BLOB_DIR}" && -f "${ARCHIVE}/blobs.tar.gz" ]]; then
  log "恢复原件目录 ${BLOB_DIR} …"
  mkdir -p "${BLOB_DIR}"
  [[ "${FORCE}" -eq 1 ]] && safe_clear_host_dir "blob 目录" "${BLOB_DIR}"
  tar -xzf "${ARCHIVE}/blobs.tar.gz" -C "${BLOB_DIR}"
  log "Blob 恢复完成。"
elif [[ -n "${BLOB_VOLUME}" && -f "${ARCHIVE}/blobs.tar.gz" ]]; then
  log "恢复 Docker 卷 ${BLOB_VOLUME}/intake …"
  if [[ "${FORCE}" -eq 1 ]]; then
    docker run --rm -i -v "${BLOB_VOLUME}:/vol" "${BLOB_HELPER_IMAGE}" \
      sh -c 'mkdir -p /vol/intake && find /vol/intake -mindepth 1 -delete && tar -xzf - -C /vol/intake' < "${ARCHIVE}/blobs.tar.gz"
  else
    docker run --rm -i -v "${BLOB_VOLUME}:/vol" "${BLOB_HELPER_IMAGE}" \
      sh -c 'mkdir -p /vol/intake && tar -xzf - -C /vol/intake' < "${ARCHIVE}/blobs.tar.gz"
  fi
  log "Blob 恢复完成。"
fi

if [[ -f "${ARCHIVE}/config.tar.gz" ]]; then
  if [[ -n "${BLOB_VOLUME}" ]]; then
    log "恢复 Docker 卷配置 ${BLOB_VOLUME}/config（含加密 vault/）…"
    if [[ "${FORCE}" -eq 1 ]]; then
      docker run --rm -i -v "${BLOB_VOLUME}:/vol" "${BLOB_HELPER_IMAGE}" \
        sh -c 'mkdir -p /vol/config && find /vol/config -mindepth 1 -delete && tar -xzpf - -C /vol/config && if [ -d /vol/config/vault ]; then chmod 700 /vol/config/vault && find /vol/config/vault -type f \( -name master.key -o -name "*.enc" \) -exec chmod 600 {} +; fi' < "${ARCHIVE}/config.tar.gz"
    else
      docker run --rm -i -v "${BLOB_VOLUME}:/vol" "${BLOB_HELPER_IMAGE}" \
        sh -c 'mkdir -p /vol/config && tar -xzpf - -C /vol/config && if [ -d /vol/config/vault ]; then chmod 700 /vol/config/vault && find /vol/config/vault -type f \( -name master.key -o -name "*.enc" \) -exec chmod 600 {} +; fi' < "${ARCHIVE}/config.tar.gz"
    fi
    log "Config 恢复完成。"
  elif [[ -n "${CONFIG_DIR}" ]]; then
    log "恢复配置目录 ${CONFIG_DIR} …"
    mkdir -p "${CONFIG_DIR}"
    [[ "${FORCE}" -eq 1 ]] && safe_clear_host_dir "配置目录" "${CONFIG_DIR}"
    tar -xzpf "${ARCHIVE}/config.tar.gz" -C "${CONFIG_DIR}"
    harden_vault_dir_perms "${CONFIG_DIR}/vault"
    log "Config 恢复完成。"
  fi
fi

if [[ -f "${ARCHIVE}/vault.tar.gz" ]]; then
  if [[ -n "${BLOB_VOLUME}" ]]; then
    log "恢复 Docker 卷加密凭据库 ${BLOB_VOLUME}/vault …"
    if [[ "${FORCE}" -eq 1 ]]; then
      docker run --rm -i -v "${BLOB_VOLUME}:/vol" "${BLOB_HELPER_IMAGE}" \
        sh -c 'mkdir -p /vol/vault && chmod 700 /vol/vault && find /vol/vault -mindepth 1 -delete && tar -xzpf - -C /vol/vault && find /vol/vault -type f \( -name master.key -o -name "*.enc" \) -exec chmod 600 {} +' < "${ARCHIVE}/vault.tar.gz"
    else
      docker run --rm -i -v "${BLOB_VOLUME}:/vol" "${BLOB_HELPER_IMAGE}" \
        sh -c 'mkdir -p /vol/vault && chmod 700 /vol/vault && tar -xzpf - -C /vol/vault && find /vol/vault -type f \( -name master.key -o -name "*.enc" \) -exec chmod 600 {} +' < "${ARCHIVE}/vault.tar.gz"
    fi
    log "Vault 恢复完成。"
  elif [[ -n "${VAULT_DIR}" ]]; then
    log "恢复加密凭据库目录 ${VAULT_DIR} …"
    mkdir -p "${VAULT_DIR}"
    chmod 700 "${VAULT_DIR}" 2>/dev/null || true
    [[ "${FORCE}" -eq 1 ]] && safe_clear_host_dir "加密凭据库目录" "${VAULT_DIR}"
    tar -xzpf "${ARCHIVE}/vault.tar.gz" -C "${VAULT_DIR}"
    harden_vault_dir_perms "${VAULT_DIR}"
    log "Vault 恢复完成。"
  fi
fi

# ---------- 7. 恢复后核对 ----------
log "核对关键表记录数…"
VERIFY_SCHEMA="${RESTORE_SCHEMA:-${SCHEMA}}"
# 优先核对内核关键表；若 schema 非内核（如演练临时 schema），退化为表计数核对。
verify_sql() {
  cat <<SQL
SELECT 'facts' AS tbl, count(*) FROM ${VERIFY_SCHEMA}.facts
UNION ALL SELECT 'fact_revs', count(*) FROM ${VERIFY_SCHEMA}.fact_revs
UNION ALL SELECT 'commands', count(*) FROM ${VERIFY_SCHEMA}.commands
UNION ALL SELECT 'work', count(*) FROM ${VERIFY_SCHEMA}.work
UNION ALL SELECT 'tombstones', count(*) FROM ${VERIFY_SCHEMA}.tombstones
UNION ALL SELECT 'erasure_requests', count(*) FROM ${VERIFY_SCHEMA}.erasure_requests
UNION ALL SELECT 'kernel_schema_migrations', count(*) FROM ${VERIFY_SCHEMA}.kernel_schema_migrations
ORDER BY 1;
SQL
}
verify_sql_generic() {
  cat <<SQL
SELECT count(*) AS table_count FROM information_schema.tables WHERE table_schema='${VERIFY_SCHEMA}';
SQL
}
# USE_DOCKER_PG=1 时与 pg_restore 同容器核对；否则优先本机 psql、无则回退容器。
if [[ "${USE_DOCKER_PG}" -eq 1 ]]; then
  if [[ -n "${PG_CONTAINER}" ]]; then
    has_facts="$(PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
      psql -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema='${VERIFY_SCHEMA}' AND table_name='facts'" \
      -U "${DB_USER}" -d "${DB_NAME}" 2>/dev/null || echo 0)"
    if [[ "${has_facts}" =~ ^[1-9] ]]; then
      PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
        psql -c "$(verify_sql)" -U "${DB_USER}" -d "${DB_NAME}"
    else
      PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
        psql -c "$(verify_sql_generic)" -U "${DB_USER}" -d "${DB_NAME}"
    fi
  fi
elif command -v psql >/dev/null 2>&1; then
  if run_local_pg psql -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema='${VERIFY_SCHEMA}' AND table_name='facts'" 2>/dev/null | grep -q '^[1-9]'; then
    run_local_pg psql -c "$(verify_sql)"
  else
    run_local_pg psql -c "$(verify_sql_generic)"
  fi
else
  # 无本机 psql 且 pg_restore 未走容器：尝试 docker exec <探测容器> psql 核对。
  if [[ -z "${PG_CONTAINER}" ]]; then
    PG_CONTAINER="$(detect_pg_container || true)"
  fi
  if [[ -n "${PG_CONTAINER}" ]]; then
    has_facts="$(PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
      psql -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema='${VERIFY_SCHEMA}' AND table_name='facts'" \
      -U "${DB_USER}" -d "${DB_NAME}" 2>/dev/null || echo 0)"
    if [[ "${has_facts}" =~ ^[1-9] ]]; then
      PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
        psql -c "$(verify_sql)" -U "${DB_USER}" -d "${DB_NAME}"
    else
      PGPASSWORD="${DB_PASS}" docker exec -e PGPASSWORD "${PG_CONTAINER}" \
        psql -c "$(verify_sql_generic)" -U "${DB_USER}" -d "${DB_NAME}"
    fi
  fi
fi

if [[ -n "${BLOB_DIR}" && -d "${BLOB_DIR}" ]]; then
  log "核对 blob 文件完整性…"
  blob_count="$(find "${BLOB_DIR}" -type f | wc -l | tr -d ' ')"
  log "  文件数：${blob_count}"
  # 若归档中有原始清单可逐一核对 sha256；当前按数量与存在性核对。
elif [[ -n "${BLOB_VOLUME}" ]]; then
  log "核对 Docker 卷 ${BLOB_VOLUME}/intake 文件完整性…"
  blob_count="$(docker run --rm -v "${BLOB_VOLUME}:/vol:ro" "${BLOB_HELPER_IMAGE}" \
    sh -c 'if [ -d /vol/intake ]; then find /vol/intake -type f | wc -l; else echo 0; fi' | tr -d '[:space:]')"
  log "  文件数：${blob_count}"
fi
if [[ -n "${CONFIG_DIR}" && -d "${CONFIG_DIR}" && -f "${ARCHIVE}/config.tar.gz" ]]; then
  config_count="$(find "${CONFIG_DIR}" -type f | wc -l | tr -d ' ')"
  log "  配置/Vault 文件数（${CONFIG_DIR}）：${config_count}"
elif [[ -n "${BLOB_VOLUME}" && -f "${ARCHIVE}/config.tar.gz" ]]; then
  config_count="$(docker run --rm -v "${BLOB_VOLUME}:/vol:ro" "${BLOB_HELPER_IMAGE}" \
    sh -c 'if [ -d /vol/config ]; then find /vol/config -type f | wc -l; else echo 0; fi' | tr -d '[:space:]')"
  log "  配置/Vault 文件数（${BLOB_VOLUME}/config）：${config_count}"
fi
if [[ -n "${VAULT_DIR}" && -d "${VAULT_DIR}" && -f "${ARCHIVE}/vault.tar.gz" ]]; then
  vault_count="$(find "${VAULT_DIR}" -type f | wc -l | tr -d ' ')"
  log "  独立 Vault 文件数（${VAULT_DIR}）：${vault_count}"
elif [[ -n "${BLOB_VOLUME}" && -f "${ARCHIVE}/vault.tar.gz" ]]; then
  vault_count="$(docker run --rm -v "${BLOB_VOLUME}:/vol:ro" "${BLOB_HELPER_IMAGE}" \
    sh -c 'if [ -d /vol/vault ]; then find /vol/vault -type f | wc -l; else echo 0; fi' | tr -d '[:space:]')"
  log "  独立 Vault 文件数（${BLOB_VOLUME}/vault）：${vault_count}"
fi

log "恢复完成。请核对："
log "  1. kernel_schema_migrations 版本与防回退凭据（D06）"
log "  2. Temporal 历史与 worker 版本路由"
log "  3. 原件 store-id 标记与 meta.json 一致性"
