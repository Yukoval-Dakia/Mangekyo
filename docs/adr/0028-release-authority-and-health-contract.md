# ADR-0028：发布权威与探活契约收敛

2026-12-10｜**提案（Proposed；由 MAN-191 实施，随 PR 评审）**｜关联 `MAN-191`、`MAN-174`

> 本 ADR 收敛发布/探活的三处漂移：三套发布器各自写 `:4317`、`/api/system/version` 在数据库故障时仍返回 200、版本自述在 `release-meta.json` / `runtime/host/package.json` / `auto-roll` 之间不一致。实现随 MAN-191 落地；部署文档同步更新。

## 背景

- **三套发布权威互不相通**：容器内 supervisor、宿主机双槽 daemon、`deploy/auto-roll-orb.sh` 都能改写线上 `:4317`，但状态根（release store / docker image tag / `current-release.json`）互不可见。源码重建后 supervisor 仍可能从持久卷里的旧 release 启动。
- **探活失真**：`/api/system/version` 只做文件身份读取，schema 读取失败被 `catch(() => null)` 永久缓存；数据库挂掉时该路由仍是 200，compose `up` 与自动回滚都无法据此判断真实健康。
- **版本多源**：`release-meta.json`（0.17.5）、`runtime/host/package.json`（0.0.0）、`auto-roll` 镜像标签（0.14.2）各说各话。
- **失败不可观测**：`schema_incompatible` / `temporal_not_registered` 等已知码落回 500；损坏的 `releases.json` 被静默当作空登记表；`spawn` 的 `error` 事件不进崩溃重启链。

## 决策

1. **唯一 health 契约**：`GET /api/system/health` 是部署探活与发布探针的唯一权威，返回 `identity` + `schema.applied` + `schema.compatible`；`?db=1` 追加数据库 ping，`?fresh=1` 跳过短 TTL。健康 200、失败 503，失败结果绝不缓存。`GET /api/system/version` 只报告身份、不查询数据库，旧探针继续可用。
2. **单一自动发布权威**：容器部署中，PID 1 `ops/release-updater/container-supervisor.ts` 是唯一自动发布权威；宿主机双槽 daemon 仅用于无容器监管器的宿主模式；`auto-roll-orb.sh` 降级为显式源码重建工具（`MANGEKYO_SOURCE_REBUILD=1`），默认自动触发直接退出。
3. **镜像重建的权威交接**：release store 记录 `bootstrapCommitSha`（铺底的镜像 commit）。同一镜像重启保留受管 release；镜像 commit 变化（源码重建）时，supervisor 将受管 `releases.json` 隔离为 `.image-rebuild-<ts>` 并让新镜像作为 bootstrap 启动，历史保留在磁盘但不参与发布决策。
4. **版本单一来源**：发行版本只来自仓库根 `release-meta.json`；部署产物（compose / 脚本）不得硬编码版本号或版本化镜像标签。`runtime/host/package.json` 的 `0.0.0` 仅用于 workspace 链接，不是发行版本。
5. **失败可观测**：补齐已知发布错误码的 HTTP 映射；pipeline 失败写结构化日志 + `lastError`；损坏的 registry 改名 `.corrupt-<ts>` 并上报；`spawn` 错误进入崩溃重启链。

## 后果与边界

- 现有安装升级到本版本后，首次 boot 会采纳当前镜像身份；之后源码重建才会触发隔离交接。受管更新在容器重启后仍按原 registry 恢复。
- 宿主机 LaunchAgent 若仍在轮询 `auto-roll-orb.sh`，脚本会静默空转并只记录一次 IDLE 日志；退役该 LaunchAgent 属于 Owner 的用户级配置操作，不在本 ADR 自动化范围。
- `releases.json.image-rebuild-*` 与 `releases.json.corrupt-*` 是审计证据，不自动删除。
- 本 ADR 不改变签名包、schema 兼容与 rollback 目标选择规则（B2 的发布目标仍由 release store + manifest 决定）。
