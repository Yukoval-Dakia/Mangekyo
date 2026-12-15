# ADR-0046 · 主动呈递与确定性表面编排

2026-12-16 · accepted · MAN-517。依据 [PRD D07](../PRD.md#d07)、[架构 §4–5](../ARCHITECTURE.md)、ADR-0008、0039、0044、0045 与 Owner 确认的 Look 03。原型中两端共享会话、订阅和授权均为演示状态，不能用作生产见证。

## 裁决与责任

1. **生产**由成品所属域把关。教研、教材、纸卡、语音、错题或原作沿已有流水线取得版次、出处和使用权。核验、费用上限和拒绝边界照旧。适配器只组合已核验的成品，不复制原件，不为临时视图造教材页。没有依据就留空。
2. **呈递**由 companion 持有 `companion.offering`。安静登记或撤回一次可展示意图只走 `companion.manageOffering`。同一组来源可以有不同载体和锚点。登记不表示展示、本人批准、授权或完成学习。
3. **编排**用只读视图 `surfacePlan` 临时选位，零模型、零新表、未持久化。companion 单向引用 plan。采用现有九原语中的受控读、展示、动作与教学节律，不增平台原语、常驻工具、轮询或推送。今天主链不取候选。

绿灯 0 级包含内部登记、确定性投影和有资格时的临时接管。授权内改变业务事实的 1 级操作仍带 `undo_token`。黄灯 2 级保留原位差异、非打扰提议与独立注意力限制，不准以主焦、轻札或动作代替待审。红灯 3 级的目标、锁定、原创覆写、外发、超预算与永久删除须本人明确确认。打开不会采纳、外发或授权。本人拒绝或稍后按目标与意图持续生效，变更载体、改写、跨日或恢复布局不重开。

## v1 写入与读取契约

权威类型在 [views/offering.ts](../../modules/companion/views/offering.ts) 与 [views/surface-plan.ts](../../modules/companion/views/surface-plan.ts)，公开子路径为 `@mangekyo/module-companion/views/offering` 和 `@mangekyo/module-companion/views/surface-plan`。一级事实只装载默认声明。[私有解析器](../../modules/companion/facts/offering/contract.ts) 对每层字段取闭集。

- `OfferingDraft` 指定目标键 `goal`、目标对象 `target`、`intent`（review / compare / practice / resume）、`validFrom`、`expiresAt`、`artifact`、`placement`。时间均为 Unix 毫秒，左闭右开。稳定 `intentKey` 来自对象和动作，`id` 由目标与意图键确定，均为稳定标识。模型、位置、版本、日期不进入身份。同一身份从 1 起按事实版次递增，`replaces` 为前版号，首版为 null。撤回产生只含身份与版次的 withdrawn 版。
- `OfferingSources.facts` 由适配器传入已读的 `{id, rev, epoch}`，至少含 target。依赖最新认知等结论时必须同时传入 `slots` 的 `{slotType, slotKey, derivationId}`，不能以缺席推断未知。所有直接输入共限 32 个。用 teaching 权限读取，本阶段不接需远端重验的外部原件。后台生产还须独立通过研究用途、费用、同意及内容适配校验，不能将教学授权提升为后台授权。
- `artifact` 含 primary、可为 null 的 fallback 和可信成品时间 preparedAt（未备为 null）。每个载体的 kind 限 reminder、evidence、compare、mkx、audio、transcript、paper、practice，refs 是有序且不重复的事实 ID。两次作答与两稿作文都用 compare 和至少两个引用。ActionRef 限 `{kind, ref}`，kind 仅 source、play、print、practice、classroom。动作必须指向本载体已见证的引用，播放、打印、练习各绑定相应载体。解析器不接受正文、媒体地址、脚本、样式、DOM、路由、函数或任意参数。播放能力和真实音频是否就绪由适配器查实，执行时仍须重新走原业务授权。
- `placement` 只含 anchor（focus / shelf / inline / note）、group（0–99）、order（0–999）、prominence（high / normal / quiet）、density（compact / regular）。先显著性，再分组、顺序，最后按稳定 ID 打破平手。主焦最多一处。

在宿主的学习者快照里调用 `prepareOffering(tx, draft, sources, expectedRev)`，目标首版传 0。它按 following 实读事实与槽位，记录内核时钟、用途、学习者、授权代次、推导 ID 与删除水位并复验。只把服务端结果交给命令，不能从 HTTP 或工具照抄 manifest。宿主命令请求示意如下。

```ts
const input = await host.snapshot(tx => prepareOffering(tx, draft, sources, expectedRev))
await handle({
  learner, actor: 'companion', purpose: 'teaching', type: manageOffering,
  id: requestId, deletionWatermark: input.value.deletionWatermark, input,
})
await handle({
  learner, actor: 'companion', purpose: 'teaching', type: manageOffering,
  id: withdrawalId, input: { op: 'withdraw', id: input.value.id, expectedRev: input.value.revision },
})
```

命令在学习者锁下比较版次并重读依据，撤回不依赖原件仍可用。宿主必须把准备时的水位绑定到命令信封，过水位由内核拒绝。同一请求号仅供同参重放。已存事实、命令回执、客户端 JSON 或曾经获租均不能代替当前资格。

每次投影、领用、确认可见和动作前以新快照调用 `readOffering(tx, id, now)`。只接受当前命令写入的有效版，核实学习者、时间、水位、真实时钟、事实版次与授权代次。失效、撤回、更正、重授权或删除后旧版不可复活。内核不会沿 following 传递 behind，因此逐层检查最新值依赖的生效版、错误、freshness 及其自身 manifest（含 asof / range），保持 pinned 的历史语义。返回的 VerifiedOffering 只供同次时钟投影，序列化后丢失资格。不可跨请求缓存。

## 确定性与不打断

`surfacePlan(input: SurfaceInput): SurfacePlan` 取显式 now、timeZone、taper、carePaused、base、protected、device、event、previous、candidates 和 attention。输出 `version: 1`、permanent、base、slots 与规范 JSON 摘要 planRevision。时钟本身不进摘要，展示状态不变就保持同版。上一版由可信宿主持有，仅用于位置和身份比对。

- 五地、交入、安全提示、撤销、费用与暂停常驻。基础业务项保留，临时主焦覆盖展示优先级，不修改默认顺序。已有锁定占用对应位置。临时布局 restore 只清空动态槽位。长期固定或调序用 `previewBaseChange` 预览已有基础项，保持已锁位置与锚点，只有本人确认完全匹配的预览版本才能交给保存流程。本票没有保存入口。
- 仅 arrival、本人 refresh、task-end 可直接升主焦，无弹窗。timer、idle、stream 不重排。阅读、选区、编辑、拖动、播放、作答、高专注或未保存期间冻结。失效优先，原位只剩 `{anchor, exit}`，丢弃旧标题、正文、音频、动作与缓存。只有主载体设备不支持时才可选同一有效依据的备选。
- 主动项必需服务端给出的同 ID、同版、未超时注意力资格。无模型、无额度、离线或无候选时基础布局独立可用。主动展示可全天为零。本人点名的只读内联取用独立于主动曝光。曝光租约、结算、本人反馈、拒绝及跨端幂等交 MAN-518，成品资格与组合交 MAN-519。

## 考期与照护

宿主每次用 `surfaceRhythm` 重读现行规则并以学习者时区取当地日期，复用 deriveExamTaper 选最近未过期的考日并合并同日范围。跨日、改期与暂停均重算。后台生产还受 faculty-budget 的 backgroundBlock 约束，宿主与学习者时区不同取保守阻断，节律允许不等于付费授权。暂停时不编排。

| 本地日 | 最大可用范围 |
| --- | --- |
| T−3 | 收束并停止付费后台教研。练习只接受同目标且通过 permitsExamTaperSuggestion 的既有缺口复习。steady 不授权出新题 |
| T−2 | 仅合体进入 T−2 之前已备的纸卡、只听讲解与文字稿，主备都只读。缺件不现买、不唤起生产 |
| T−1 | 默认全静默。只在同版、仍有权、本人于当日之前已订阅且主动原位取用时开放上述只读成品。不展示练习 |
| T0 | 无主动呈递、无练习。此投影留空，原业务手动阅读仍按各自权限处理 |

## 只读 HTTP v1

`GET /api/surface-plan` 返回 200 与 `Cache-Control: no-store`。可带有效 IANA timeZone，省略沿用宿主本地时区。支持同时指定 id 与正整数 revision 手动读取一个内联版。只投影 reminder、evidence、compare、transcript 主载体。未知字段、重复参数或格式错误返回 400。缺失、过版、失效、未获权和不可用统一退回基础布局。此入口不接受租约、时钟、选区、草稿、同意或订阅断言，不发起生产、扣费、写事实或确认曝光。当前无订阅解析器，T−1 保持静默。

以下为隔离 PG18 快照的合成请求与实测响应。空库可直接调用首例。

```http
GET /api/surface-plan HTTP/1.1
```

```json
{
  "version": 1,
  "permanent": ["today","classroom","companion","materials","me","intake","safety","undo","cost","pause"],
  "base": [{"key":"today","anchor":"focus","locked":false},{"key":"library","anchor":"shelf","locked":false}],
  "slots": [],
  "planRevision": "6563AAE2BD8B6CE19DEEE6DB8C"
}
```

```http
GET /api/surface-plan?id=223D7CCA718298ADEC74AF818E&revision=1 HTTP/1.1
```

```json
{
  "version": 1,
  "permanent": ["today","classroom","companion","materials","me","intake","safety","undo","cost","pause"],
  "base": [{"key":"today","anchor":"focus","locked":false},{"key":"library","anchor":"shelf","locked":false}],
  "slots": [{
    "anchor": "inline",
    "item": {
      "id": "223D7CCA718298ADEC74AF818E", "revision": 1,
      "placement": {"anchor":"inline","group":0,"order":0,"prominence":"high","density":"compact"},
      "rendition": {
        "kind": "transcript", "refs": ["83CCEA5787CDDF8375CE87EF56"],
        "actions": [{"kind":"source","ref":"83CCEA5787CDDF8375CE87EF56"}]
      },
      "expiresAt": 2051222400000, "mode": "manual"
    }
  }],
  "planRevision": "6E8B8D3F71601BE7EADC6F6E2C"
}
```

[四组可执行契约](../../runtime/host/companion/test/surface-plan.pg.test.ts) 用同一真实命令串起空态、选区保护、到达接管和撤权占位。设置指向隔离 PG18 的 `MANGEKYO_TEST_DATABASE_URL` 后运行 `pnpm test:pg --maxWorkers=1 runtime/host/companion/test/surface-plan.pg.test.ts`。
