# ADR-0024：code-sandbox 单一有界进程原语与统一准入

2026-12-10｜已采用（平台化审计 F4 批次 3；Owner 批准「3 条执行路径 → 1，container 生命周期保留独立」；关联 `MAN-200`、`MAN-174`）。

## 背景

审计 F4 发现学习者代码存在三条互不一致的执行路径：

1. `executors/code-sandbox/process.ts` 的 `runIsolatedProcess`（进程组回收、RSS 监视、输出上限）。
2. `executors/teaching/python-ast-check.ts` 直接 `execFile('python3', …)`（`env: {}`，无进程组回收）。
3. `executors/document-extraction/{local,image}.ts` 直接 `execFile` 调 `swift`/`sips`（无进程组回收，env 继承宿主）。

同时，沙箱准入（镜像、unsafe 进程模式、生产拒绝）在 `runtime/host/server.ts`、`runtime/host/classroom-workbook/workbook-assessment.ts`、`executors/code-sandbox/validate.ts` 各写一份，生产环境与 `code-sample-run` 的失败关闭语义可能漂移。

## 决定

### 1. 唯一有界进程原语

`executors/code-sandbox/process.ts` 导出 `runBoundedProcess(spec)`，作为以下能力的唯一实现：

- 超时与 abort 后的**进程组** `SIGKILL`（`detached: true` + `kill(-pid)`）；
- stdout/stderr 独立上限与可选合计上限；
- 显式 `env`（调用方用 `cleanEnv` 白名单构造）；
- 可选 POSIX rlimit（CPU/文件大小/文件描述符经 `/bin/sh` 的 `ulimit` 应用；内存 `RLIMIT_AS`/`RLIMIT_DATA` best-effort）。

`runIsolatedProcess` 保留为带 fd3 RSS 元数据的薄封装；`document-extraction` 的 Swift/sips 调用与 `teaching/python-ast-check` 改为复用 `runBoundedProcess`。Python AST 验算仍在脚本内保留内存 `setrlimit`，因为 macOS 的 `ulimit -v/-d` 不可改。

### 2. 唯一准入

`resolveCodeSandboxRunner(env)`（`runner.ts`）是宿主与教学工具共用的唯一准入：

- 配置 `MANGEKYO_CODE_SANDBOX_IMAGE` → 强制 container 模式与镜像；
- 未配镜像且 `MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX=1` → 仅非生产返回 process runner；
- 生产环境未配镜像 → 失败关闭（无 runner）；
- `validate.ts` 对 `mode: 'process'` 同样执行生产拒绝；`teaching/agent-tools` 通过 `resolveCodeSandboxImage(env, 'mangekyo-calculation:1')` 统一镜像来源。

### 3. 容器生命周期独立

`container.ts` 继续拥有 `docker run` 参数、`docker rm -f` 清理与容器报告解析；`runDockerCommand` 仅把 CLI I/O 交给 `runBoundedProcess`，不把容器生命周期下沉到进程原语。

## 约束与不做

- 不改判分语义：`runCodeSandbox` 的请求/报告契约、`modules/activity` 判分逻辑与容器报告字段零改动。
- 不合并 `code-sandbox/Dockerfile` 与 `teaching/calculation.Dockerfile`；只统一镜像引用方式。
- 不删除未接线的既有能力；不为通过行数棘轮做无意义压缩。

## 后果

- 同一台宿主上的 Swift/sips、Python AST 验算与判分沙盒共享同一套超时、输出上限、abort 与进程组回收。
- 生产环境未配置镜像时，workbook 评估与 `code-sample-run` 不可用，而不是回退到同 UID 进程模式。
- `mangekyo-calculation:1` 成为教学 `python` 与 `run_calculation` 的共同默认镜像；部署文档已按此镜像配置。
- 行数棘轮：本票在 `executors/code-sandbox` 内以 `container.ts` 收口与格式压缩抵消新增原语，`lineBudgets.executors.code-sandbox` 维持 1001，不上调。

## 复核

- 复核日：**2027-01-10**（下一次 `ratchet:down` 窗口）。
- 若后续容器运行时报告契约稳定，可评估把 `runDockerCommand` 的清理语义也并入统一原语；当前明确保留独立。
