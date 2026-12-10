#!/usr/bin/env bash
# Mangekyō 私有单机一键启动/预检脚本
#
# 幂等：可重复执行。先检查前置依赖，再启动 compose 服务，
# 等待健康检查通过后自动执行数据库迁移（由 Studio 启动时 applyKernelSchema 完成），
# 最后探测 HTTP 就绪并打印访问地址。
#
# 用法：
#   cd deploy
#   ./start.sh             # 启动全部服务（首启自动生成 .env 并写入随机强密码）
#   ./start.sh --check     # 仅预检，不启动；.env 缺失时报错而不是悄悄创建
#   ./start.sh --down      # 停止全部服务（保留数据卷）
#   ./start.sh --logs      # 跟随日志
#   ./start.sh --restart   # 重启全部服务
#   ./start.sh --with-sandbox  # 同 start，另确保本机已构建 mangekyo-calculation:1 沙箱镜像
#
# 详见 docs/deploy/self-hosted.md

set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
ENV_EXAMPLE="${DEPLOY_DIR}/.env.example"
COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.yml"
PROJECT_NAME="mangekyo"
STUDIO_PORT="${STUDIO_PORT:-4317}"
HEALTH_TIMEOUT=180

log() { printf '[mangekyo] %s\n' "$*"; }
err() { printf '[mangekyo] ERROR: %s\n' "$*" >&2; }

die() { err "$*"; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "缺少前置命令：$1。请先安装。"
}

# ---------------------------------------------------------------------------
# Pure-bash .env reader — 绝不 source/eval .env，防 Shell 注入。
# 用法：env_get KEY —— 把经 shell 安全解码后的值写入 stdout（找不到时输出空）。
# 支持：
#   - `KEY=value`、`export KEY=value`、KEY 周围空白
#   - 单引号：完全字面量，不做任何转义
#   - 双引号：识别 \\ \" \n \r \t \$，其它反斜杠保留原样
#   - 无引号：去掉末尾 ` #` 行内注释（# 前必须是空格/制表符）与首尾空白
# 兼容 macOS 自带 Bash 3.2（无 mapfile / `declare -A` 关联数组的若干用法）。
# ---------------------------------------------------------------------------
env_get() {
  local want_key="$1" line key val ch out i n endcut
  [[ -f "${ENV_FILE}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    # 去首尾空白
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "${line}" ]] && continue
    [[ "${line}" == \#* ]] && continue
    if [[ "${line}" == export\ * ]]; then
      line="${line#export }"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    key="${line%%=*}"
    [[ "${line}" == *=* ]] || continue
    # key 去尾空白
    key="${key%"${key##*[![:space:]]}"}"
    [[ "${key}" == "${want_key}" ]] || continue
    val="${line#*=}"
    # val 去首空白
    val="${val#"${val%%[![:space:]]*}"}"
    if [[ "${val}" == \'* ]]; then
      # 单引号：完全字面量到下一个 '
      val="${val#\'}"
      endcut="${val%%\'*}"
      if [[ "${endcut}" != "${val}" ]]; then
        printf '%s' "${endcut}"
      else
        # 未闭合，按字面量全部返回
        printf '%s' "${val}"
      fi
      return 0
    elif [[ "${val}" == \"* ]]; then
      # 双引号：处理 \\ \" \n \r \t \$
      val="${val#\"}"
      out=""
      i=0
      local len=${#val}
      while (( i < len )); do
        ch="${val:i:1}"
        if [[ "${ch}" == '"' ]]; then
          break
        elif [[ "${ch}" == "\\" ]] && (( i + 1 < len )); then
          n="${val:i+1:1}"
          case "${n}" in
            '"')  out+='"';;
            '\\') out+='\';;
            'n')  out+=$'\n';;
            'r')  out+=$'\r';;
            't')  out+=$'\t';;
            '$')  out+='$';;
            *)    out+="\\${n}";;
          esac
          i=$((i+2))
        else
          out+="${ch}"
          i=$((i+1))
        fi
      done
      printf '%s' "${out}"
      return 0
    else
      # 无引号：去掉 ` #` 行内注释与首尾空白
      # 找 " #"。bash 3.2 兼容做法：循环剥离
      local result="" j=0 vlen=${#val}
      while (( j < vlen )); do
        ch="${val:j:1}"
        if [[ "${ch}" == " " || "${ch}" == $'\t' ]]; then
          # 检查下一个非空字符是否为 #
          local rest="${val:j}"
          # 跳过连续空白
          local k=0
          while (( j + k < vlen )); do
            local c2="${val:j+k:1}"
            [[ "${c2}" == " " || "${c2}" == $'\t' ]] || break
            k=$((k+1))
          done
          if (( j + k < vlen )) && [[ "${val:j+k:1}" == "#" ]]; then
            break
          fi
        fi
        result+="${ch}"
        j=$((j+1))
      done
      # 去尾空白
      result="${result%"${result##*[![:space:]]}"}"
      printf '%s' "${result}"
      return 0
    fi
  done < "${ENV_FILE}"
  return 0
}

# 生成强随机密码（32 hex chars = 128 bit）。优先 openssl，失败则退到 /dev/urandom。
generate_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16 2>/dev/null && return 0
  fi
  # /dev/urandom fallback：读 16 字节并 hex 化（macOS / Linux 都有 od）
  if command -v od >/dev/null 2>&1 && [[ -r /dev/urandom ]]; then
    od -An -tx1 -N16 /dev/urandom 2>/dev/null | tr -d ' \n' && return 0
  fi
  return 1
}

# 首次启动：自动从 .env.example 生成 .env 并写入强随机 POSTGRES_PASSWORD。
# 返回值：0 = 新建或已存在；1 = 无法生成。
bootstrap_env_file() {
  [[ -f "${ENV_FILE}" ]] && return 0
  [[ -f "${ENV_EXAMPLE}" ]] || die "未找到 ${ENV_EXAMPLE}；deploy 目录不完整。"
  local password
  password="$(generate_password)" || die "无法生成强随机密码（缺少 openssl 与 /dev/urandom）。"
  # 复制模板，然后把 POSTGRES_PASSWORD=CHANGE_ME* 一行替换为随机值。
  # 用 awk 而非 sed -i，跨 macOS / Linux 一致。
  awk -v pw="${password}" '
    /^POSTGRES_PASSWORD=/ { print "POSTGRES_PASSWORD=" pw; next }
    { print }
  ' "${ENV_EXAMPLE}" > "${ENV_FILE}.tmp" || die "无法写入 ${ENV_FILE}.tmp"
  mv "${ENV_FILE}.tmp" "${ENV_FILE}"
  chmod 600 "${ENV_FILE}" 2>/dev/null || true
  log "已自动生成 deploy/.env 并写入随机数据库密码（请自行妥善备份；可用编辑器修改其它字段）。"
  return 0
}

check_env() {
  local auto_create="${1:-yes}"  # yes = 首启自动建；no = --check 模式严格报错
  if [[ ! -f "${ENV_FILE}" ]]; then
    if [[ "${auto_create}" == "yes" ]]; then
      bootstrap_env_file
    else
      die "未找到 ${ENV_FILE}。首次启动请直接运行 ./start.sh（会自动生成）；或手动 cp .env.example .env 后填写真实值。"
    fi
  fi
  local postgres_password studio_port_value postgres_port_value temporal_port_value temporal_ui_port_value
  postgres_password="$(env_get POSTGRES_PASSWORD)"
  studio_port_value="$(env_get STUDIO_PORT)"
  postgres_port_value="$(env_get POSTGRES_PORT)"
  temporal_port_value="$(env_get TEMPORAL_PORT)"
  temporal_ui_port_value="$(env_get TEMPORAL_UI_PORT)"
  [[ -n "${postgres_password}" ]] || die ".env 中 POSTGRES_PASSWORD 为空。请设置强密码或删除 .env 后重跑 ./start.sh 让它重新生成。"
  [[ "${postgres_password}" != "CHANGE_ME"* ]] || die "POSTGRES_PASSWORD 仍是占位符 CHANGE_ME*，请设置强密码；或删除 .env 后重跑 ./start.sh 让它重新生成。"
  # 端口变量：.env 未设置时保留已有环境变量或默认值。
  STUDIO_PORT="${studio_port_value:-${STUDIO_PORT:-4317}}"
  POSTGRES_PORT="${postgres_port_value:-${POSTGRES_PORT:-55432}}"
  TEMPORAL_PORT="${temporal_port_value:-${TEMPORAL_PORT:-7423}}"
  TEMPORAL_UI_PORT="${temporal_ui_port_value:-${TEMPORAL_UI_PORT:-8423}}"
}

check_docker() {
  require_cmd docker
  docker info >/dev/null 2>&1 || die "Docker daemon 不可用。请先启动 Docker。"
  docker compose version >/dev/null 2>&1 || die "docker compose 插件不可用。"
}

check_ports() {
  local pair port_var port_num
  for pair in "POSTGRES_PORT:55432" "TEMPORAL_PORT:7423" "TEMPORAL_UI_PORT:8423" "STUDIO_PORT:4317"; do
    port_var="${pair%%:*}"
    port_num="${!port_var:-${pair##*:}}"
    if command -v lsof >/dev/null 2>&1; then
      if lsof -nP -iTCP:"${port_num}" -sTCP:LISTEN >/dev/null 2>&1; then
        log "端口 ${port_num}（${port_var}）已被占用，可能已有实例在运行；继续检查健康状态。"
      fi
    fi
  done
}

compose() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" -p "${PROJECT_NAME}" "$@"
}

# 取容器健康状态。优先用 `docker inspect`（纯 Docker CLI，零外部依赖，跨 Compose v2 各版本稳定）；
# 失败或为空时退回 `docker compose ps` 的 human-readable Status 字段（含 "(healthy)" 字样）。
# 完全不依赖 python3 / jq。
ps_health() {
  local service="$1" cid status
  cid="$(compose ps -q "${service}" 2>/dev/null | head -n1)"
  if [[ -n "${cid}" ]]; then
    status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "${cid}" 2>/dev/null || true)"
    if [[ -n "${status}" ]]; then
      printf '%s' "${status}"
      return 0
    fi
  fi
  # Fallback：从 `compose ps` 文本输出里抓 "(healthy)" / "(unhealthy)" / "starting"
  compose ps "${service}" 2>/dev/null | awk 'NR>1 {
    if (match($0, /\(healthy\)/))      { print "healthy"; exit }
    if (match($0, /\(unhealthy\)/))    { print "unhealthy"; exit }
    if (match($0, /health: starting/)) { print "starting"; exit }
  }' || true
}

wait_healthy() {
  local service="$1" timeout="${2:-${HEALTH_TIMEOUT}}"
  local elapsed=0 interval=3
  log "等待 ${service} 健康（最长 ${timeout}s）…"
  while (( elapsed < timeout )); do
    local status
    status="$(ps_health "${service}")"
    if [[ "${status}" == "healthy" ]]; then
      log "${service} 已健康。"
      return 0
    fi
    sleep "${interval}"
    elapsed=$((elapsed + interval))
  done
  err "${service} 在 ${timeout}s 内未变为 healthy。查看日志：docker compose -p ${PROJECT_NAME} logs ${service}"
  return 1
}

wait_studio_http() {
  local url="http://127.0.0.1:${STUDIO_PORT}/api/system/health?db=1"
  local token curl_cmd
  token="$(env_get MANGEKYO_ACCESS_TOKEN)"
  curl_cmd=(curl -fsS -o /dev/null --max-time 3)
  [[ -n "${token}" ]] && curl_cmd+=(-H "Authorization: Bearer ${token}")
  local elapsed=0 interval=3
  log "等待 Studio 健康探针 ${url}（最长 ${HEALTH_TIMEOUT}s）…"
  while (( elapsed < HEALTH_TIMEOUT )); do
    if "${curl_cmd[@]}" "${url}" 2>/dev/null; then
      log "Studio 已健康：${url}"
      return 0
    fi
    sleep "${interval}"
    elapsed=$((elapsed + interval))
  done
  err "Studio 在 ${HEALTH_TIMEOUT}s 内未通过健康探针。查看日志：docker compose -p ${PROJECT_NAME} logs studio"
  return 1
}

# 可选：确保 Python 计算沙箱镜像 mangekyo-calculation:1 已在本机构建（不阻断核心启动）。
ensure_sandbox_image() {
  local image="mangekyo-calculation:1"
  if docker image inspect "${image}" >/dev/null 2>&1; then
    log "沙箱镜像 ${image} 已存在。"
    return 0
  fi
  log "构建沙箱镜像 ${image}（Python 3.12 + numpy/sympy/matplotlib，无网络、无挂载运行）…"
  if docker build -t "${image}" - <<'EOF' >/dev/null 2>&1
FROM python:3.12-alpine
RUN pip install --no-cache-dir numpy==2.3.5 sympy==1.14.0 matplotlib==3.10.7
ENV MPLBACKEND=Agg MPLCONFIGDIR=/tmp/matplotlib OPENBLAS_NUM_THREADS=1
EOF
  then
    log "沙箱镜像 ${image} 构建完成。"
    return 0
  else
    err "沙箱镜像 ${image} 构建失败；Studio 核心功能不受影响，仅 Python 计算沙箱不可用。"
    err "可稍后手动执行：docker build -t ${image} -f- . <<EOF  （详见 docs/deploy/self-hosted.md §6）"
    return 0  # 永不阻断核心启动
  fi
}

precheck() {
  log "预检：依赖与配置"
  check_docker
  check_env yes
  check_ports
  log "预检通过。"
}

start_all() {
  local with_sandbox="${1:-no}"
  precheck
  if [[ "${with_sandbox}" == "yes" ]]; then
    ensure_sandbox_image
  fi
  log "构建并启动 compose 服务…"
  # 源码重建也必须有镜像身份：supervisor 据此在镜像变更时接管发布权威（MAN-191）。
  if [[ -z "${MANGEKYO_COMMIT_SHA:-}" ]]; then
    MANGEKYO_COMMIT_SHA="$(git -C "${DEPLOY_DIR}/.." rev-parse HEAD 2>/dev/null || true)"
  fi
  if [[ -z "${MANGEKYO_BUILT_AT:-}" ]]; then
    MANGEKYO_BUILT_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  fi
  export MANGEKYO_COMMIT_SHA MANGEKYO_BUILT_AT
  compose up -d --build
  wait_healthy postgres 120
  wait_healthy temporal 300
  wait_healthy studio 300
  wait_studio_http
  log "全部服务已启动。"
  log "  Studio:  http://127.0.0.1:${STUDIO_PORT}/"
  log "  健康探针: http://127.0.0.1:${STUDIO_PORT}/api/system/health?db=1"
  log "  Temporal UI: http://127.0.0.1:${TEMPORAL_UI_PORT:-8423}/"
  if [[ "${with_sandbox}" == "yes" ]]; then
    if docker image inspect mangekyo-calculation:1 >/dev/null 2>&1; then
      log "  Python 沙箱镜像 mangekyo-calculation:1 已就绪（需另配 Docker Socket Proxy 才能从容器内调用，详见 docs/deploy/self-hosted.md §6）。"
    fi
  fi
  log "数据库迁移由 Studio 启动时自动执行（applyKernelSchema）；如需手动核对："
  log "  docker compose -p ${PROJECT_NAME} exec postgres psql -U \"\${POSTGRES_USER:-mangekyo}\" -d \"\${POSTGRES_DB:-mangekyo}\" -c 'SELECT max(version) FROM mangekyo_studio.kernel_schema_migrations'"
}

case "${1:-start}" in
  --check|-c|check)
    # --check：严格模式，不自动创建 .env
    check_docker
    check_env no
    check_ports
    log "预检通过。"
    ;;
  --down|-d|down)
    check_env yes
    compose down
    log "已停止（数据卷保留）。"
    ;;
  --logs|-l|logs)
    check_env yes
    compose logs -f --tail=200
    ;;
  --restart)
    check_env yes
    compose restart
    ;;
  --with-sandbox)
    start_all yes
    ;;
  start|"")
    start_all no
    ;;
  *)
    die "未知参数：$1。用法：./start.sh [--check|--down|--logs|--restart|--with-sandbox]"
    ;;
esac
