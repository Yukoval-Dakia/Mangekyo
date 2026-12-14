# Mangekyō 私有单机部署与备份恢复

本文档面向私有单机部署。目标是：一台机器、一条命令启动 PostgreSQL + Temporal + Studio，数据与原件持久化，备份/恢复可验证。

## 1. 架构与隐私边界

| 组件 | 作用 | 端口（仅 loopback） |
| --- | --- | --- |
| PostgreSQL 18 | 领域事实、推导、命令、回执、效果账本 | `127.0.0.1:55432` |
| Temporal | 耐久执行、重试、等待、版本路由（ADR-0007） | `127.0.0.1:7423`（gRPC） |
| Temporal UI | Temporal Web 控制台 | `127.0.0.1:8423`（独立服务 `temporalio/ui:2.42.1`） |
| Mangekyō Studio | Web + Worker（`MANGEKYO_PROCESS=studio`） | `127.0.0.1:4317` |
| 原件/Blob 卷 | 交入原件、模型/工作区配置 | 持久卷 `intakedata` |

**隐私边界**：所有端口默认只绑定 `127.0.0.1`。容器内 Studio 监听 `0.0.0.0` 仅为接收端口映射，宿主机侧仍只发布到 `127.0.0.1:${STUDIO_PORT}`。如需远程访问，请使用 SSH 隧道或自行改绑并加固，不要直接暴露公网。原件含用户提交的学习材料，备份文件同样敏感。

## 2. 前置条件

- Docker Engine + Compose v2
- Node.js ≥ 22.12（本机开发/构建镜像时需要；容器内已内置）
- pnpm 10.33（本机开发需要）
- 可选：`temporal` CLI（本机开发验收用；容器部署用 `temporalio/auto-setup` 镜像）

## 3. 一键启动

```sh
cd deploy
./start.sh             # 幂等：预检 → 构建 → 启动 → 健康检查 → 迁移确认
```

首次启动时如果 `deploy/.env` 不存在，`start.sh` 会自动从 `deploy/.env.example` 复制一份，写入强随机 32 位十六进制 `POSTGRES_PASSWORD`（`openssl rand -hex 16`，无 `openssl` 时回退 `/dev/urandom`），并把权限设为 `600`；日志会打印 `已自动生成 deploy/.env 并写入随机数据库密码` 一行提示，**不会**像旧版那样直接报错退出。如果你已经手动 `cp .env.example .env` 但没改占位符 `CHANGE_ME*`，`start.sh` 仍会拒绝启动并提示你如何修复。

`./start.sh --check` 是严格预检模式：`.env` 缺失时报错而不是悄悄创建。

`start.sh` 会：
1. 检查 `docker`、`docker compose`、`.env` 是否存在且密码非占位符；
2. 检查端口占用（仅警告，不阻断）；
3. `docker compose up -d --build`；
4. 等待 postgres / temporal / studio 健康检查（用 `docker inspect` 直接读容器 `.State.Health.Status`，**不依赖宿主 `python3`**）；
5. 探测 `http://127.0.0.1:4317/api/system/health?db=1` 就绪（identity + schema + 数据库 ping）后打印访问地址。

可选：`./start.sh --with-sandbox` 会在启动核心服务的同时，顺带在本机构建 `mangekyo-calculation:1` Python 计算沙箱镜像（详见 §6；沙箱镜像缺失不会阻断核心启动）。

数据库迁移由 Studio 启动时 `applyKernelSchema` 自动执行（版本化迁移，见 `kernel/src/schema.ts`）。如需手动核对：

```sh
docker compose -p mangekyo exec postgres \
  psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c 'SELECT max(version) FROM mangekyo_studio.kernel_schema_migrations'
```

## 3.1 Temporal Worker Deployments 动态配置

`deploy/temporal-dynamicconfig.yaml` 以只读挂载方式注入 `temporal` 服务
（`DYNAMIC_CONFIG_FILE_PATH=/etc/temporal/config/dynamicconfig/development.yaml`），
启用 7 条 PINNED Worker Deployment 所需的全部 API：

- `frontend.workerVersioningWorkflowAPIs`
- `frontend.workerVersioningRuleAPIs`
- `system.enableDeployments`
- `system.enableDeploymentVersions`

`temporalio/auto-setup:1.32.2` 不监听 8233，原 `temporal` 服务的 `8233` 端口映射已移除；
Temporal UI 改由独立服务 `temporal-ui`（`temporalio/ui:2.42.1`）提供，
仅绑定 `127.0.0.1:${TEMPORAL_UI_PORT:-8423}`。

## 3.2 探活与版本契约

- `GET /api/system/version`：只报告运行中构建的身份（`releaseId` / `commitSha` / `version` / `channel` / `codename` / `builtAt` / `managementMode`），不查询数据库；数据库故障时仍返回 200，旧版探针继续可用。
- `GET /api/system/health`：部署健康检查的唯一权威。返回 `identity`、`schema.applied`（已安装迁移版本）与 `schema.compatible`（当前构建是否接受该 schema）。`?db=1` 追加一次带延迟的数据库 ping；`?fresh=1` 跳过短 TTL 缓存。健康时 200，任一检查失败时 503，响应体带 `reason.code`（如 `schema_incompatible`、`schema_unreadable`）。
- 只有健康结果会进入短缓存（默认 3 秒）；失败结果绝不缓存，下一次探测立即重试。
- `docker-compose.yml` / `docker-compose.orb.yml` 的 studio 健康检查与 `./start.sh` 的 HTTP 等待都使用 `/api/system/health?db=1`；配置了 `MANGEKYO_ACCESS_TOKEN` 时探针自动携带 Bearer 令牌。

## 4. 环境变量

完整列表见 `deploy/.env.example`。与源码 100% 对齐的关键变量：

| 变量 | 用途 | 默认 |
| --- | --- | --- |
| `MANGEKYO_DATABASE_URL` | 内核 PG 连接串（最高优先；compose 改用下方独立 PG 变量） | compose 内自动注入 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` |
| `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` | 内核 PG 独立连接参数（`MANGEKYO_DATABASE_URL` 未设时生效；`PGPORT` 默认 `5432`） | compose 内自动注入 |
| `MANGEKYO_DATABASE_SCHEMA` | 内核 schema | `mangekyo_studio` |
| `MANGEKYO_PORT` | Studio HTTP 端口 | `4317` |
| `MANGEKYO_HOST` | Studio 监听地址（仅允许 `127.0.0.1`/`::1`/`0.0.0.0`） | `127.0.0.1`（容器内为 `0.0.0.0`） |
| `MANGEKYO_ALLOWED_HOSTS` | 额外放行的 Host 头（逗号分隔） | compose 自动含本机 `127.0.0.1/localhost/[::1]:${STUDIO_PORT}` |
| `MANGEKYO_PROCESS` | `studio`/`web`/`worker` | `studio` |
| `TEMPORAL_ADDRESS` / `TEMPORAL_NAMESPACE` | Temporal 连接 | `temporal:7233` / `default` |
| `MANGEKYO_TASK_QUEUE` | Worker 任务队列前缀 | `mangekyo-studio` |
| `MANGEKYO_INTAKE_DATA_DIR` | 原件根目录 | `/data/intake`（容器） |
| `MANGEKYO_SETTINGS_FILE` | 模型供应商配置 | `/data/config/provider.json` |
| `MANGEKYO_WORKSPACE_ACCESS_FILE` | 工作区访问路由 | `/data/config/workspace-access.json` |
| `MANGEKYO_LLM_BASE_URL` / `MANGEKYO_LLM_API_KEY` | 首次默认模型 | 可选；也可在 UI 保存 |
| `MANGEKYO_CRUISE_BUDGET_USD` | 每日后台教研美元上限。学习者保存的上限优先，含显式保存的 0 | 0 |
| `MANGEKYO_FACULTY_MODEL_RATES` | 云端后台教研的价格上界，按供应商配置 ID 提供 `model`、`inputPerMillion`、`outputPerMillion`。输入与输出价格均为每百万单位的美元金额 | 未设价格时保留基础整理 |
| `MANGEKYO_MINERU_TOKEN` | MinerU 云识别 | 可选 |
| `MANGEKYO_CITATION_SECRET` | 引文签名 | 可选。单机留空时首次启动自动生成 256 位随机密钥，加密保存在本地 vault 中，重启复用。 |
| `MANGEKYO_NOTION_TOKEN` | Notion 集成 | 可选 |
| `MANGEKYO_PYTHON` / `MANGEKYO_SWIFT` | 本机计算/抽取工具 | 可选 |
| `MANGEKYO_IQDB_LOCAL_WASM` | IQDB 本机核验模块 | 可选 |
| `MANGEKYO_RETENTION_METHOD` | 保持方法覆盖 | 默认 `cognition@6.1` |

日限额在宿主的本地午夜重置。每次云端发送前按费用上界占用额度，发送失败或用量低于上界时，当天仍保留已登记的额度。
分开部署 Web 和 Worker 时，请为两者使用同一时区和价格配置。

**引文签名**默认使用配置目录下的 `vault/`，可用 `MANGEKYO_VAULT_DIR` 指定。请单独安全备份凭据库及其主密钥。
目录不可写时宿主会告警并使用进程临时密钥，重启或切换进程后需重新获取引文。
多实例部署或轮换时，建议用 `openssl rand -hex 32` 生成 `MANGEKYO_CITATION_SECRET`，由所有宿主共用并随部署机密备份。
显式值优先且不改写本地密钥，去除首尾空白后非空但不足 16 个字符会拒绝启动。升级旧默认配置或更换密钥后，请重新获取引文。

**安全**：`.env` 已被 `.gitignore` 的 `.env*` 规则忽略。`deploy/.env.example` 只含占位符与注释，不含真实密钥。生产环境请使用强随机密码，并通过秘密管理器注入。

**数据库连接**：compose 中 Studio 不再把密码拼进 `postgresql://` URI，而是通过 `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` 独立变量连接 `postgres` 服务，因此密码可安全包含 `@ / ? # : % &` 等 URI 特殊字符。`start.sh` 预检用一段纯 Bash 的 `.env` 解析器（绝不 `source`/`eval`，也不依赖宿主 `python3`），支持单/双引号与行内注释；若密码含 `$`、空格或 ` #`，建议用单引号包裹。

## 5. 备份与恢复

备份包含 PostgreSQL schema 转储（`pg_dump --format=custom`）与原件/Blob（宿主机目录或 Docker 命名卷，打包为 `tar.gz`），外加 `manifest.json`（schema 版本、迁移水位、SHA-256 校验和、备份时间、`blobDir`/`blobVolume` 来源）和 `SHA256SUMS`。`manifest.json` 的 `databaseUrl` 会自动把密码替换为 `***`，不落明文密码（D06）。

### 5.1 备份

原件/Blob 有两种存储形态，`--blob-dir` 与 `--blob-volume` 互斥，按部署方式二选一：

- **Compose 单机部署（推荐）**：直接通过 `--env-file deploy/.env` 只读解析数据库配置（与 `start.sh` 同款 `python3` 只读解析器，绝不 `source`/`eval`；密码含 `@ / ? # : % & $` 等特殊字符无需 URI 编码，且凭据不经命令行参数暴露），原件在 Compose 命名卷 `mangekyo_intakedata`（卷内路径 `/intake`）：

  ```sh
  scripts/ops/backup.sh \
    --schema mangekyo_studio \
    --blob-volume mangekyo_intakedata \
    --env-file deploy/.env \
    --backup-root /backups \
    --keep 30
  ```

- **宿主机直接部署**：原件在宿主机目录（可用 `--database-url`，或直接依赖标准 `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` 环境变量）：

  ```sh
  scripts/ops/backup.sh \
    --schema mangekyo_studio \
    --blob-dir /path/to/intake \
    --database-url "postgresql://user:pass@127.0.0.1:55432/mangekyo" \
    --backup-root /backups \
    --keep 30
  ```

产物：`/backups/<UTC时间戳>/{database.dump, blobs.tar.gz, manifest.json, SHA256SUMS}`。

- **连接参数来源**（按优先级互斥/回退）：`--database-url URL` 最高优先，与 `--env-file PATH` 互斥；`--env-file` 只读解析 `PG*`/`POSTGRES_*` 或 `MANGEKYO_DATABASE_URL`（其中 `MANGEKYO_DATABASE_URL` 最高优先，`DB_HOST` 默认 `127.0.0.1`、`DB_PORT` 按 `PGPORT` → `POSTGRES_PORT` → `5432` 回退）；两者均未传时自动回退读取当前进程环境变量，同样 `MANGEKYO_DATABASE_URL` 最高优先、未设时才回退 `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`（兼容 `POSTGRES_USER`/`POSTGRES_PASSWORD`/`POSTGRES_DB`/`POSTGRES_PORT`）。所有路径均通过环境变量（本机子 shell `PG*` 或 `docker exec -e PGPASSWORD`）向 `pg_dump`/`pg_restore`/`psql` 传递密码，避免 `ps` 进程列表明文密码暴露。

- `--keep N` 保留最近 N 份，超出删除最旧（默认 30，与 D06 备份保留期一致）；过期归档清理仅依赖 `python3`（`shutil.rmtree`），宿主机无需安装 Node.js。`--keep` 仅按 UTC 时间戳清理带 `manifest.json` 的归档目录，不触碰 `--backup-root` 下其他目录。
- `--blob-volume` 通过一次性 `--rm` 容器（默认 `BLOB_HELPER_IMAGE=postgres:18.7-alpine3.24`）只读打包卷内 `/intake`；卷不存在会报错，`/intake` 缺失则告警跳过，与 `--blob-dir` 行为一致。
- `manifest.json` 记录 `blobDir` 或 `blobVolume`；`restore.sh` 在两者都未显式指定时按此回填，显式指定其一则不会回填另一个。
- 无本机 `pg_dump`/`pg_restore`/`psql` 时，`backup.sh` 与 `restore.sh` 按 `mangekyo-postgres-1` → `mangekyo_postgres_1` → `mangekyo-dev` 顺序探测运行中的 PostgreSQL 容器；显式 `--pg-container`/`PG_CONTAINER` 优先于本机客户端（`pg_dump`/`pg_restore`/`psql` 全部走同一容器），容器部署也可安装 `postgresql-client` 或用 `--pg-dump`/`--pg-restore` 指定本机二进制（显式本机路径时 `psql` 亦走本机）。`restore.sh` 的 Docker 路径同样执行非空 schema/blob 覆盖保护（需 `--force`），且无论成功或异常退出都会清理容器内 `/tmp/mangekyo-restore.dump` 临时文件（D06 零残余）。

### 5.2 恢复预检

```sh
scripts/ops/restore.sh \
  --archive /backups/<时间戳> \
  --env-file deploy/.env \
  --dry-run
```

同时兼容 `--database-url "..."` 与标准 `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` 环境变量。`--dry-run` 只校验 manifest 与 SHA-256，不写入。dry-run 与二次确认会把卷目标显示为 `volume:<name>`，数据库地址仅显示脱敏后的 URL。不传 `--blob-dir`/`--blob-volume` 时，`restore.sh` 依次回填 manifest 的 `blobDir` 或 `blobVolume`；显式指定其一不会回填另一个，避免互斥冲突。

### 5.3 实际恢复

同样按原件形态二选一（也可都不传，按 manifest 回填）：

Compose 单机部署（推荐）：

```sh
scripts/ops/restore.sh \
  --archive /backups/<时间戳> \
  --env-file deploy/.env \
  --blob-volume mangekyo_intakedata \
  --yes   # 或去掉 --yes 手动输入 RESTORE 确认
```

宿主机直接部署（亦可用 `--env-file` 或 `PG*` 环境变量代替 `--database-url`）：

```sh
scripts/ops/restore.sh \
  --archive /backups/<时间戳> \
  --database-url "postgresql://user:pass@127.0.0.1:55432/mangekyo" \
  --blob-dir /path/to/intake \
  --yes   # 或去掉 --yes 手动输入 RESTORE 确认
```

恢复流程：校验和 → 目标覆盖保护（非空 schema/blob 目录或 Docker 卷 `/intake` 需 `--force`）→ `pg_restore` / `tar` 解包或一次性容器解包到卷 → 核对关键表记录数与 blob 文件数（卷目标统计 `/intake` 文件数）。目标为 Docker 命名卷时，覆盖保护用一次性只读容器检查 `/intake` 是否含文件；卷不存在时允许创建。

`--force` 会先彻底清空目标再写入，杜绝残留脏数据：数据库侧优先以 `DROP SCHEMA ... CASCADE` 清空目标 schema（本机 `psql`，否则经运行中的 PostgreSQL 容器执行 `psql`；两者皆无时退回 `pg_restore --clean --if-exists` 逐对象清理），schema 已清空后 `pg_restore` 非零退出会直接报错终止、不再静默吞错；blob 侧 `--blob-dir` 先校验解析后的真实路径安全（拒绝空路径、`/`、`$HOME` 本身及其上级目录）再仅清空目录内子项、保留目录本身，`--blob-volume` 则在一次性 `--rm` 容器内先清空 `/vol/intake` 再解压。

### 5.4 D06 删除边界与备份

备份文件包含用户原件与学习记录。已离线备份的副本在本人永久删除后**不会自动消失**，恢复上线前需：

1. 核对 `kernel_schema_migrations` 版本与防回退凭据（独立于快照持久保存）；
2. 确认恢复区间内无未应用的删除/用途收窄/临时密钥销毁/收费效果凭据；
3. 无法证明凭据完整覆盖时保持隔离，禁止外发、付费重放和旧执行续跑；
4. 已擦除内容在旧离线归档中标为 `unverified`，需用户自行清理旧备份文件。

备份默认保留 30 天；删除凭据独立于可回退快照。详见 `docs/PRD.md#d06` 与 `docs/adr/0008-data-lifecycle-and-erasure.md`。

## 6. Python 计算沙箱镜像（可选，默认未启用）

`executors/teaching/agent-tools.ts` 默认使用 `mangekyo-calculation:1` 镜像运行 Python 计算（无网络、只读、资源受限）；设置 `MANGEKYO_CODE_SANDBOX_IMAGE` 时优先使用该镜像，与判分沙箱共用同一准入。生产环境未配置镜像时教学 Python 工具失败关闭。

### 6.1 默认安全姿态：主 Studio 容器零 `docker.sock`

主 Studio 容器**不挂载**宿主机原始 `/var/run/docker.sock`，以非 root `USER node` 运行，并启用 `no-new-privileges:true` —— 即使 Studio 进程被攻破，也无法直接控制宿主 Docker daemon 或加载其他容器。这是 `docker-compose.yml` 的默认姿态，请不要为了方便而改回直接挂载 `docker.sock`。

### 6.2 如何启用 Python 沙箱（可选）

如果你需要使用 Studio 内的 Python 计算沙箱（数学/绘图/数据分析题），需要做两件事：

**步骤 1**：构建沙箱镜像。最方便是用 `start.sh`：

```sh
./start.sh --with-sandbox
```

它会在本机用 `docker build` 构建 `mangekyo-calculation:1`（包含 Python 3.12 + numpy 2.3.5 + sympy 1.14.0 + matplotlib 3.10.7）。也可以手动执行：

```sh
docker build -t mangekyo-calculation:1 - <<'EOF'
FROM python:3.12-alpine
RUN pip install --no-cache-dir numpy==2.3.5 sympy==1.14.0 matplotlib==3.10.7
ENV MPLBACKEND=Agg MPLCONFIGDIR=/tmp/matplotlib OPENBLAS_NUM_THREADS=1
EOF
```

**步骤 2**：为 Studio 提供一个最小权限的 Docker Socket Proxy，而不是直接挂载 `/var/run/docker.sock`。推荐使用 [`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy) 或同等最小授权代理，仅开放 `CONTAINERS`/`IMAGES`/`POST` 必要端点，**不要**开启 `AUTH`/`SECRETS`/`SYSTEM` 等高危权限。例：

```yaml
# 加到 docker-compose.yml（并在 .env 中启用）
services:
  docker-proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    restart: unless-stopped
    environment:
      CONTAINERS: "1"
      IMAGES: "1"
      POST: "1"
      # 其他权限默认 0；不要开启 AUTH/SECRETS/SYSTEM/NETWORKS 除非明确需要
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    security_opt:
      - no-new-privileges:true

  studio:
    environment:
      # 让 Studio 通过 socket proxy 调用 Docker，而不是直接看到宿主 daemon
      DOCKER_HOST: tcp://docker-proxy:2375
      MANGEKYO_CODE_SANDBOX_IMAGE: mangekyo-calculation:1
```

 Studio 容器内已预装 `docker` CLI（`COPY --from=docker:27.5.1-cli`），会通过 `DOCKER_HOST` 走 socket proxy 创建一次性 `mangekyo-calculation:1` 容器运行 Python 代码。未设置 `DOCKER_HOST` 或未构建镜像时，Python 沙箱调用会报错，但 Studio 其它功能不受影响。

### 6.3 镜像基底与运行时校验

`deploy/Dockerfile.studio` 基于 `node:26.10.0-bookworm-slim`（Debian glibc），
保证 `@temporalio/core-bridge` 等 `linux-gnu` 原生 `.node` 二进制在容器内正常加载；
Alpine musl 缺少 glibc 会导致加载崩溃，已不再使用。

运行层通过 `apt-get install` 显式安装 `python3` 与 `ca-certificates`，
并通过 `COPY --from=docker:27.5.1-cli` 引入纯 `docker` CLI（无 daemon）。
构建期硬校验 `RUN python3 --version && docker --version`，任一缺失立刻失败，绝不静默跳过。

## 7. 容器内自动更新

> **曾部署自定义学科包的管理员，请在升级前先核对授权。** 从 MAN-370 起，Studio 和 Worker 不再加载学科包。旧的目录挂载和环境配置不再生效。升级不会自动缩减已保存的 MCP 工具清单。此前被学科包排除的工具如果仍在清单中，可能在下次授权该连接时可用。

1. 在设置的「连接器」中停用受影响的 MCP 连接并保存。逐个检查「允许使用的工具」（`mcpServers[].allowedTools`），删除未使用、可写或无法确认只读性的工具。使用「自动读取可用工具」会把发现的工具加入清单，保存前须重新核对。
2. 通用 MCP 仍校验本轮授权和凭证，但不再额外限制为单个公开 `query`，也不再执行旧包的私密字段检查。仅当已核实服务端权限和允许外发的参数范围后，才重新启用连接并在新会话中授权。如果必须在外发前拦截私密内容而当前工具无法保障，请保持停用。
3. 升级前在旧版本中撤销不再使用的专用采集连接授权。仍需同步的来源应改用受支持的连接器并重新授权。旧包的计算器禁用规则和沙箱镜像选择也已退役，请按第 6 节核对通用沙箱配置。若必须禁止计算，请在确认部署能执行该限制前保持沙箱关闭。

`v0.15.11` 起 Studio 容器内置发行更新器（`MAN-39`），**无需在 shell 手动执行升级命令**：在 **「我 → 关于与更新」** 面板里点「检查更新」→「立即更新」即可。

### 7.1 工作机制

* **零 `docker.sock`**：更新器是 Studio 容器内的 PID 1 supervisor 子系统，不依赖宿主机 Docker daemon、不需要挂载 `/var/run/docker.sock`。
* **唯一自动发布权威**：容器部署中只有 `container-supervisor` 会自动切换版本；宿主机双槽 daemon 仅用于无容器监管器的宿主模式；`deploy/auto-roll-orb.sh` 已降级为显式源码重建工具，未设置 `MANGEKYO_SOURCE_REBUILD=1` 时不会自动滚动。
* **不可变 release bundle**：每个发行版是一份独立的、带签名与完整 SHA-256 校验的不可变目录树，存放在 `/data/releases/<releaseId>/`（`/data` 已挂载为持久卷）。 bundle 下载完成后必须全部字节验签通过才会进入“可切换”状态。
* **Ed25519 + SHA-256 双层校验**：发行清单使用 Ed25519 公钥签名（公钥通过 `MANGEKYO_RELEASE_PUBLIC_KEY` 配置），清单内每个文件附 SHA-256。签名验失败、SHA-256 不一致、或 bundle 缺失文件都会拒绝切换。
* **45s 健康窗口自动回滚**：切换到新版本后，supervisor 会在 45 秒内连续探测构建身份（`/api/system/version`）并读取 `/api/system/health` 的 schema；任一次失败或超时即自动切回上一个 healthy release，学习记录与进行中的会话不受影响。
* **Schema 兼容防护**：仅当目标 release 的 `maxSchemaVersion` ≥ 当前数据库 schema 版本时才允许切换；否则面板会提示 `rollback_schema_incompatible` 或 `schema_unknown` 并拒绝。
* **镜像重建交接**：`./start.sh` 与显式源码重建都会注入镜像 commit；supervisor 发现镜像 commit 变化时，会把受管 `releases.json` 隔离为 `releases.json.image-rebuild-<ts>` 并让新镜像作为 bootstrap 启动，避免“新镜像 + 旧 release store”互相打架。同一镜像的普通容器重启不会触发交接。
* **源码重建（显式）**：`MANGEKYO_SOURCE_REBUILD=1 deploy/auto-roll-orb.sh` 才会按 `origin/main` 重新构建镜像并按 `release-meta.json` 的版本打标签；默认的 LaunchAgent 轮询只会记录一次 IDLE 日志后退出。
* **`minNodeMajor` 基镜像防护**：release 清单声明所需 Node 大版本。如果当前 Studio 基镜像 Node 版本低于 `minNodeMajor`，面板会提示 `base_image_upgrade_required`，要求先 `git pull` 最新仓库并 `./start.sh` 重建镜像（这是一次性基镜像升级，之后的发行更新都会继续在容器内完成）。

### 7.2 关键环境变量

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `MANGEKYO_UPDATE_AUTHORITY` | compose 显式设为 `container-supervisor`；宿主默认 `host-daemon` | 唯一发布权威。容器栈必须是 `container-supervisor`，无容器监管器的宿主部署用 `host-daemon`；两者不得同时运行。 |
| `MANGEKYO_SOURCE_REBUILD` | 空 | 仅用于 `deploy/auto-roll-orb.sh` 的显式源码重建开关；未设为 `1` 时脚本不会自动滚动。 |
| `MANGEKYO_UPDATE_FEED_URL` | 构建时注入的官方发行 feed | 版本元数据 feed URL（含最新 releaseId、签名、SHA-256、highlights） |
| `MANGEKYO_RELEASE_PUBLIC_KEY` | 构建时注入的官方公钥 | Ed25519 发行签名公钥（base64） |
| `MANGEKYO_RELEASE_STORE` | `/data/releases` | 不可变 release bundle 存储根目录（在持久卷内，升级后保留历史版本以支持回滚） |
| `MANGEKYO_CONTAINER_SUPERVISOR` | `1`（compose 默认） | 启用容器内 PID 1 supervisor 与自动更新；设为 `0` 退化为纯单进程只读模式 |

一般情况下你**不需要**修改这些变量。只有在自建发行渠道（privately signed fork）时才需要覆盖 feed URL 与公钥。

### 7.3 用户操作流程

1. 打开 Studio → 我 → 关于与更新。
2. 点「检查更新」。面板会拉取 feed、下载 bundle、验证签名与 SHA-256、检查 schema 与 `minNodeMajor`。
3. 一切就绪后点「立即更新」。supervisor 会切换到新版本，同时旧版本继续服务进行中的请求，45s 内健康检查失败会自动回滚。
4. 如果新版本就绪，刷新页面即可。

**不需要**手动 `docker compose pull`、`docker compose up -d --build` 或 `git pull` —— 这些都只在基镜像 Node 大版本升级（`base_image_upgrade_required`）或你想重建镜像时才需要。

## 8. Linux/Docker 容器内 OCR 说明

macOS 上照片与扫描版 PDF 默认走 Vision 框架 + PDFKit 的本机 Swift 抽取；**Docker/Linux 容器没有 Vision/PDFKit**。在容器部署里：

* 图像与扫描页 OCR 默认调用你在「模型设置」里配置的**带视觉能力的 LLM**。
* 可选：在 `.env` 中设置 `MANGEKYO_MINERU_TOKEN` 使用 MinerU 云识别。
* 也可在材料详情里手动修正识别结果。

本机原生 macOS 开发（`pnpm dev`）依然使用 Vision/PDFKit，不受影响。

## 9. 本机开发（非容器）

```sh
pnpm install --frozen-lockfile
# 启动 Temporal（本机原生开发服务）
temporal server start-dev --ip 127.0.0.1 --port 7423 --ui-port 8423 \
  --db-filename "$HOME/.local/share/mangekyo/temporal.db" \
  --dynamic-config-value frontend.workerVersioningWorkflowAPIs=true \
  --dynamic-config-value frontend.workerVersioningRuleAPIs=true \
  --dynamic-config-value system.enableDeploymentVersions=true
# 启动 Studio
MANGEKYO_DATABASE_URL=postgresql://... MANGEKYO_ACTIVATE_LOCAL_BUILD=1 pnpm dev
```

详见仓库根 `README.md` 与 `executors/temporal/README.md`。

## 10. 验证清单

- [ ] `deploy/start.sh --check` 预检通过
- [ ] `docker compose -p mangekyo ps` 全部 healthy
- [ ] `curl -fsS http://127.0.0.1:4317/api/system/health?db=1` 返回 200 且 `"ok": true`
- [ ] `curl http://127.0.0.1:4317/` 返回 200
- [ ] `SELECT max(version) FROM mangekyo_studio.kernel_schema_migrations` 返回预期版本
- [ ] `scripts/ops/backup.sh` 生成含 manifest.json 的归档
- [ ] `scripts/ops/restore.sh --dry-run` 校验通过
- [ ] `scripts/ops/restore.sh` 后表记录数与 blob 文件数一致
