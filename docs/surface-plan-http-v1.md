# 临时呈递 HTTP v1 · MAN-518

面向 Look 和宿主集成。沿用同源学习者会话、JSON 与 `Cache-Control: no-store`。本页承接 [ADR-0046](adr/0046-offering-surface-plan.md) 的只读首版。客户端不缓存载体、不轮询，也不把投影写进长期布局。

## 一次安全点

1. 到达、主动刷新或任务结束时 GET。即使拿到 `claimable`，也只知道有一项可领，不能据此渲染、计次或替学习者打开。
2. 确认当前页在前台、即将呈现且没有保护状态，再按原对象与计划版 POST claim。仅使用成功返回的 `plan.slots`。当前设备私存 `previous`，禁止复制给另一端。
3. 实际进入可见区域且仍在前台，再用当下的保护状态 POST visible。失败、隐藏、离开、保护状态变化或恢复布局时，未展示则直接 release。展示后释放也不退回已计次数。断线或过期立即降回基础布局，不凭缓存继续展示或补报。
4. 新安全点重新读取。保护中用 `previous` 复查原位，遇到 `exit` 原位退出，不递补。服务端最多保留一处主动焦点，租期至多 45 秒且不超过对象有效期，不续租。可见才结算，每个本地日最多两次，相邻至少四小时，跨午夜照算。手动取用不占位、不计数。

## GET /api/surface-plan

参数均为字符串，同一键只能出现一次。claim、visible 的 `context` 传同名 JSON 字符串字段，前六项必填，`previous` 可省略。没有保护状态也要传空串。

| 字段 | 允许值与 GET 默认值 |
| --- | --- |
| surface | today（默认）、classroom、companion、materials、me |
| anchor | focus（默认）、inline、note、shelf |
| event | arrival（默认）、refresh、task-end 是安全点。idle、timer、stream 不能引入新主动项。restore 清空本次临时槽位。open 用于手取 |
| supports | 逗号分隔。默认 reminder,evidence,compare,transcript。另可声明 mkx、paper、audio、practice。空串表示均不支持 |
| online | 字符串 true（默认）或 false |
| protected | 空串（默认）或逗号分隔的 reading、selection、editing、dragging、playing、answering、deep-focus、unsaved |
| previous | 同表面、同锚点上一次成功响应的签名位置串，只含身份、版次、载体种类和位置，不带正文或动作。新会话丢弃 |
| id 与 revision | 仅 GET，同时指定时表示本人点名手取，限定 event=open、anchor=inline，省略这两项时自动填入。revision 为正整数 |
| timeZone | 仅 GET，可省略。单学习者部署沿用宿主的学习者本地时区，传值须与返回的 IANA 名相同。设备切区不改变考日或额度 |

响应含 `version: 1`、`serverTime`、`timeZone`、`planRevision`、`permanent`、`base`、`slots`。时间均为 Unix 毫秒。计划版不透明，不能自行推算。永久入口包括五地、交入、安全、撤销、费用与暂停。锁定的基础位置不可覆盖。

- 可预留时有 `claimable: {id, revision}` 和空 slots。无候选、暂停、离线或权限不足可以全天空白。GET 零写入、零曝光，不触发模型。
- 同一合法持有者或本人手取可收到 `previous` 和槽位。槽位为 `{anchor, item}` 或 `{anchor, exit}`。item 含 id、revision、mode（active / manual）、placement、expiresAt、rendition（kind、refs、actions）。主动项另有外层 until。exit 可为 locked、unavailable、expired、unsupported、attention、paused、exam、offline。
- 只读引用和 ActionRef 遵循 ADR-0046。执行前走原业务权限与确认。MAN-519 负责成品引用适配。已备只读纸卡、音频、文字稿按原考期规则收束。T−1 仅允许当日以前本人已订阅的同版手取，T0 与暂停均留空。

## POST /api/surface-plan/{claim,visible,release,feedback,events}

只接受 JSON 对象，禁止附加查询参数。每次新操作都带 `requestId`，全端点共享，8–100 个 ASCII 字母、数字、下划线或连字符。对象 id、版次 revision（正整数）与计划版 planRevision 均从响应原样取出。以下每行省略公共 requestId。

| 路径 | 请求字段 | 成功结果与边界 |
| --- | --- | --- |
| claim | id、revision、planRevision、context | leaseId、until、plan、previous。学习者锁内复算，两个端竞争最多一端成功 |
| visible | 同 claim 加 leaseId | leaseId、until。仅在当前未结算租期内有效，必须重新报告当前 context |
| release | id、revision、planRevision、leaseId | leaseId、原 until。立即释放，只能释放本次租约 |
| events | action 为 open、use 或 hide，另传 previous | open 和 use 核验手取或已可见资格，hide 释放对应占位。仅记录操作，消费对账由 4/4 接入。不可据此采纳、授权、收费或标记学完 |
| feedback | action 为 subscribe 或 unsubscribe，另传 previous | 订阅只接受本人取用或已可见的非练习内联版。改版需重新订阅，T−1 不补订 |
| feedback | action 为 reject 或 later，另传 previous。later 另带未来 UTC 毫秒 at | 返回 directiveId。同事务释放同项占位并写入本人 Directive，稳定 goal + intent_key 跨位置、载体、改写、版次、模型和日期生效。later 到 at 自动重开，reject 等本人重开 |
| feedback | action 为 undo 或 reopen，另传 directiveId | 仅撤销本人仍有效的这条呈递反馈。并发不同请求只有一个成功。不会复活旧租约 |
| feedback | action 为 preview，另传 order 和 pin 字符串数组 | 返回 state、proposed、previewId、previewRevision、until。仅可同锚点内调序，现有 today 与 library 锚点不同，当前可固定，不能互换或解锁 |
| feedback | action 为 save，另传 previewId、previewRevision、confirm 布尔真 | 必须先向本人展示 proposed，再由本人明确确认。服务端校验五分钟内、未消费且布局仍匹配的预览。模型没有该入口 |

成功为 200，公共回执 `{version:1, receiptId, action, duplicate, at}` 中 at 是首次处理的服务端时间。网络重试复用同号同参，duplicate 为真只回原结果，不二次生效。claim 仅在未结算且资格仍有效时可重取原租约，不延长 until。预览失配、删除代次改变、同号异参或过版返回 409。已结算的重复 visible 只能确认历史回执，不能恢复展示资格。

来源撤权、删除代次变化或对象失效后，旧租约立即让出焦点，已结算的次数保留。release 只可释放仍匹配的最后一笔租约，即使其依据已失效。本人点名手取时，在没有交互保护的情况下，旧位置的退场占位不遮挡新对象。

拒绝和稍后的 Directive 按既有本人规则用于存储与教学，可在记忆概览查看、更正、遗忘或撤回。呈递回执仅用于存储。记忆概览撤回和 feedback 的 undo / reopen 指向同一条规则，任何入口成功后其他入口不能再次撤回。

- 400 invalid_request 表示字段不合法。禁止选区正文、草稿、原始计划、授权、费用、时钟、学习完成或任意动作参数。只可上报保护枚举。
- 409 surface_changed 表示旧版本、无效租约或撤销冲突。409 surface_unavailable 表示当前没有资格，包括其他设备占位。两者均退出当前尝试，等下一安全点重读。
- 恢复布局用 GET event=restore，并对持有的租约单独 release。它不撤销反馈或业务写入。业务 undo_token 仅由原命令处理。上述接口不接受业务撤销令牌。

## 可执行请求与响应

在隔离 PG18 设置 MANGEKYO_TEST_DATABASE_URL 后，从仓库根执行。该回归自行创建学习目标、依据和候选，启动真实 HTTP 宿主，以本地模拟配置验证双端 200/409、可见重放、拒绝及并发撤销，不调用模型。

```sh
MANGEKYO_PG_WORKERS=1 pnpm exec vitest run --config vitest.pg.config.ts --maxWorkers=1 runtime/host/companion/test/surface-plan.pg.test.ts
```

以下 Node 22 示例只在本机隔离宿主运行。设置 SURFACE_ORIGIN 为其 loopback 地址，沿用宿主认证。空态可直接跑，存在候选时演示预留和未见释放。响应中的标识逐次取自服务端。

```js
import assert from 'node:assert/strict'
const root = new URL('/api/surface-plan', process.env.SURFACE_ORIGIN)
assert.equal(root.hostname, '127.0.0.1')
async function request(path, data) {
  const res = await fetch(root.href + path, {
    headers: { 'Content-Type': 'application/json' },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
  })
  const value = await res.json()
  console.log(res.status, value)
  assert.equal(res.status, 200)
  assert.equal(value.version, 1)
  return value
}
const context = { surface: 'today', anchor: 'focus', event: 'arrival',
  supports: 'reminder,evidence,transcript', online: 'true', protected: '' }
const view = await request('?' + new URLSearchParams(context))
assert.deepEqual(view.slots, [])
if (view.claimable) {
  const key = { ...view.claimable, planRevision: view.planRevision }
  const held = await request('/claim', { ...key, context, requestId: crypto.randomUUID() })
  assert.equal(held.plan.slots[0].item.mode, 'active')
  const release = { ...key, leaseId: held.leaseId, requestId: crypto.randomUUID() }
  const first = await request('/release', release)
  const replay = await request('/release', release)
  assert.equal(replay.receiptId, first.receiptId)
  assert.equal(replay.duplicate, true)
}
```

隔离夹具中一次实际 GET 的完整响应如下，示例中的计划版不能跨会话使用。

```json
{"version":1,"permanent":["today","classroom","companion","materials","me","intake","safety","undo","cost","pause"],
 "base":[{"key":"today","anchor":"focus","locked":false},{"key":"library","anchor":"shelf","locked":false}],
 "slots":[],"planRevision":"783C6C11C06BBE808AF6FFB3B4","timeZone":"Asia/Tokyo","serverTime":1830348000000,
 "claimable":{"id":"9984E946C412DF25986C584E8F","revision":1}}
```

## 工具接入

前台学习工具与已获研究授权的后台巡航共用 find_tools 发现链。inspect_surface 只接收本轮已知 target。响应给出对象版次、允许的 intent、anchors、stage、paused、blocked、remaining、available 和本轮 basis、expectedRev。后台仅可使用本批已核验的回访页，研究授权与教学授权分别核实。概念复习必须有当前可核验观测。

manage_offering 传 op、target、intent、basis、expectedRev。upsert 另传 anchor 和整数 hours（1–168）。withdraw 不带这两项。当前只登记教材页续读或已观测概念复习的 reminder，准备时间、来源、目标与动作由宿主生成。工具不能领租、确认曝光、写本人反馈或执行业务操作。
