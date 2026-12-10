# Mangekyō 私有单机部署

本目录包含私有单机一键部署产物。完整说明见 [docs/deploy/self-hosted.md](../docs/deploy/self-hosted.md)。

## 文件

- `docker-compose.yml` — PostgreSQL 18 + pgvector 0.8.2 + Temporal + Mangekyō Studio 单容器编排，仅 loopback 绑定，主 Studio 容器**不挂载** `docker.sock`、以非 root `USER node` 运行并启用 `no-new-privileges:true`。
- `Dockerfile.studio` — Studio 镜像（Node 26 + pnpm + 已构建 kernel/web，含 docker CLI 供可选沙箱调用）。
- `temporal-dynamicconfig.yaml` — Temporal 动态配置（Worker Deployments API），compose 只读挂载。
- `.env.example` — 全部环境变量模板（占位符，无真实密钥）。
- `start.sh` — 幂等一键启动/预检脚本；首启自动生成 `.env` 并写入随机强 `POSTGRES_PASSWORD`，零依赖宿主 `python3`。

## 快速开始

```sh
cd deploy
./start.sh             # 首启自动生成 .env 并写入强随机数据库密码；构建并启动，等待健康检查与迁移完成
```

打开 http://127.0.0.1:4317/ 。

可选：

- `./start.sh --check` 仅做预检（严格模式：`.env` 缺失时报错而不是悄悄创建）。
- `./start.sh --with-sandbox` 在启动核心的同时，顺带在本机构建可选的 Python 计算沙箱镜像 `mangekyo-calculation:1`（沙箱默认未启用；启用方式见 [self-hosted.md](../docs/deploy/self-hosted.md) §6）。
- `./start.sh --down` 停止全部服务（数据卷保留）；`./start.sh --logs` 跟随日志；`./start.sh --restart` 重启。

## 升级

在 Studio 内打开 **「我 → 关于与更新」** 检查并应用新版本即可，无需在 shell 手动执行升级命令。容器内建的发行更新器（`MAN-39`）是唯一的自动发布权威：下载经签名验证的不可变 release bundle 到 `/data/releases/`，在 45s 健康窗口内失败自动回滚；schema 不兼容或基镜像 Node 大版本不匹配时拒绝切换。健康探针统一为 `GET /api/system/health`（`/api/system/version` 只报告身份），详见 [self-hosted.md](../docs/deploy/self-hosted.md) §3.2 / §7。

源码重建（例如切换基础镜像）是显式操作：`./start.sh` 会注入镜像 commit；`deploy/auto-roll-orb.sh` 仅在 `MANGEKYO_SOURCE_REBUILD=1` 时构建并重建容器，默认不再自动滚动。

## 备份与恢复

```sh
# Compose 单机备份（推荐：通过 --env-file 只读读取 deploy/.env，密码含 @/?/#/: 等特殊字符无需 URI 编码）
scripts/ops/backup.sh --schema mangekyo_studio --blob-volume mangekyo_intakedata \
  --env-file deploy/.env --backup-root /backups

# 恢复预检
scripts/ops/restore.sh --archive /backups/<时间戳> --env-file deploy/.env --dry-run

# 实际恢复
scripts/ops/restore.sh --archive /backups/<时间戳> --env-file deploy/.env \
  --blob-volume mangekyo_intakedata --yes
```

宿主机直接部署可改用 `--blob-dir <目录>`；连接参数除 `--env-file` 外，也同时兼容 `--database-url <URL>`（与 `--env-file` 互斥）或标准 PostgreSQL 环境变量（`PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` 及 `POSTGRES_*`）。

## Linux/Docker 容器内 OCR 说明

macOS 上照片与扫描版 PDF 默认走 Vision 框架 + PDFKit 的本机 Swift 抽取；**Docker/Linux 容器没有 Vision/PDFKit**，此时请在「模型设置」配置带视觉能力的 LLM（图像与扫描页 OCR 默认走该视觉模型），或在 `.env` 中设置 `MANGEKYO_MINERU_TOKEN` 使用 MinerU 云识别。也可在材料详情里手动修正文字。
