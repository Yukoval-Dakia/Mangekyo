# ADR-0034 Web 传输入口与结构门禁

2026-12-10 · 已采用 · MAN-174

## 背景

`webRawFetchCalls` 原先只检查散落的 `fetch()` 调用，并跳过整个 `surfaces/web/src/api.ts`。卷册的图片上传需要进度回调，因此在卷册目录直接使用了 `XMLHttpRequest`。`useLiveResource` 也有一条直接构造 `EventSource` 的分支，仓内没有调用方使用其 `ssePath` 选项。

## 决定

`pnpm check:structure` 在 `surfaces/web/src/` 的生产代码中执行两条 AST 棘轮。`semanticRatchets.webRawFetchCalls` 统计裸 `fetch` 调用。`semanticRatchets.webAltTransportCalls` 统计 `XMLHttpRequest`、`EventSource`、`sendBeacon`、`WebSocket` 的调用，以及对这些传输函数和 `fetch` 的静态别名绑定，例如 `const f = fetch`。两条基线均为 0。

白名单限于 `surfaces/web/src/api.ts` 中的三行。每条源代码行只允许出现一次，缩进变化不影响匹配。

| 入口 | 保留原生调用的原因 |
| --- | --- |
| `apiFetch` | `fetch` 提供统一 HTTP 入口和原始 `Response`。调用方可保留已有的 401 处理、流读取和删除水位校验。 |
| `sessionEvents` | 原生 `EventSource` 为会话事件提供连接重建和事件分发。 |
| `apiUpload` | `XMLHttpRequest.upload` 提供上传进度。卷册仍负责回执校验，传输层负责进度、取消和 `ApiError`。 |

卷册通过 `apiUpload` 上传附件。`useLiveResource` 删除 `ssePath` 选项。耐久作业通过 `apiFetch` 读取响应，并继续使用 `@mangekyo/kernel/sse-parser` 的 `readSseFrames`。

## 后果

新增原生传输调用时，结构门禁会报告文件、行号和命中的棘轮。门禁覆盖 AST 可识别的静态调用和绑定。动态计算的属性名和运行期拼装的函数超出本次静态检查范围。
