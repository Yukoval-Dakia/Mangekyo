# 声明式学科包 v1

MAN-304 第一批采用单学习者宿主的启动配置。Web 与 Temporal Worker 必须挂载相同的只读目录并使用相同配置。更新时同步重启。未设置目录或目录为空时沿用原有行为。

| 配置 | 含义 |
| --- | --- |
| `MANGEKYO_PACK_DIR` | 管理员安装目录。每个非隐藏子目录是一份包，入口固定为 `mangekyo-pack.yaml`。启动时一次性读取，拒绝链接文件。 |
| `MANGEKYO_PACK_DISCIPLINE` | 当前宿主学科键，精确匹配 `disciplines` 中的一项。未设置时不启用包。它适用于整个进程，同一进程内不会根据对话猜测或切换学科。 |
| `MANGEKYO_PACK_IMAGES` | 管理员预先核准并下载的完整镜像引用，以逗号分隔，格式为 `image@sha256:` 加 64 位小写十六进制摘要。默认为空。 |

只安装经管理员审核的教学内容。技能正文和量规会进入已获授权的模型上下文。不得在包中放入个人资料、密钥或任意脚本。格式校验无法证明自然语言指令的教学质量。加载失败时检查错误所指的声明，移走有问题的包后再启动。

## 最小示例

```yaml
apiVersion: mangekyo.pack/v1
id: graph-lab
version: 1.0.0
disciplines: [science]
rubrics:
  - id: exam
    calculatorAllowed: false
    significantFiguresStrict: true
    checks: ["@check 单位与量纲一致", "@unknown 未呈现的步骤"]
mkxPresets:
  - { id: oscillator, mode: sim, periodSeconds: 3, fallback: 横向往复运动，周期三秒 }
fastPassPresets:
  - { id: distance, evaluator: numeric-equivalence@1, tolerance: 0.001, significantFigures: 3, unit: m }
```

可运行的技能、追问和事件订阅样例见 [测试包](../../runtime/host/research/test/fixtures/packs/lab/mangekyo-pack.yaml)。必填项为上面前四项，版本为三段非负整数。包与条目标识用小写英文字母开头，后接小写字母、数字或连字符，总长至多 31。各可选声明段均为数组，每段至多 16 项。未知字段、YAML 标签、锚点、别名和重复键均拒绝。

## 扩展点

1. **技能与量规**。每项技能声明 `id`、`scope`（`companion` 或 `background`）、唯一 `liftId` 与可选 `references: [card.md]`。正文位于 `skills/<id>/SKILL.md`，具名资源位于相邻的 `references/`。前言中的 `name` 与 id 一致，须有 description 和 metadata（runtime 为 agent，scope、liftId 与声明一致）。激活记录中的技能名为包名、连字符和技能名，凭该名可关联 Lift 标识。标识仅用于追踪，不代表已通过实证。量规可以禁用伴学计算与阅卷验算工具，要求新出数值题声明有效数字，并向伴学、命题与阅卷提供检查项。不会改写已冻结题版。
2. **图解和追问**。`presentation` 和 `prompt` 模板提供标准 mkx `source` 与无剧透纯文本 `fallback`。仅 `sim` 模式可生成平台内置的往复运动，周期为 0.5 到 60 秒。直接填写 Sim 脚本会被拒绝。伴学可用 `promptMkx: "@pack/包名/模板名"`，同时提供对应 slots、intent 与 fallback，服务端展开并复验后才挂起。
3. **判定与运行时**。正式命题时数值判定器可用 `parameters: {packPreset: graph-lab/distance, expected: 2}`，发布前展开并经原判定器校验。判定未命中沿原路径升格。追问的 `fastPassPresets` 以 prompt、slotId 和私有 expected 绑定单个文字或数值作答，未命中交回原回合。严格有效数字模式下数值追问交给原回合复核。`sandboxRuntimes` 每种 language 只能选一个获批 image，沿用正式代码评估的无网容器和资源上限。
4. **事件与后台**。每项 `eventHooks` 提供 id、标准 event、cooldownHours（至少一小时）和 action。每次处理单个事件，minCount 只接受 1 或省略，不跨事件累计。`exam.taper_entered` 只接受 `{kind: read_projection, projection: exam}`。其余事件可选 `{kind: schedule_agent_job, recipe: review}` 或 `{kind: proposal, topic: review, level: 2, recipe: review}`。两者都只调度后台维护中的待审知识关联步骤，关怀和考前静音。触发作业仅携带事实版本凭据。配方只接收获准教学的概念标识和标题，其他材料还需开放后台教研用途。配方以 `backgroundRecipes` 的 id 引用后台 skill，maxTokens 限 256 至 4096。包或学科变化后旧作业失效。
5. **只读采集**。`ingestConnectors` 每项声明 id、label、固定 HTTPS url 与 `readOnly: true`。从现有连接器设置取得绑定 URL 的 root，显式授权 storage、空 recipients，再调用选源同步。只读取公开纯文本或 Markdown，最大 64 KiB，禁止重定向。沿用外源复验与撤权机制。
6. **只读 MCP**。`mcpTools` 每项声明 serverId、name 与 `readOnly: true`。不会注册新服务器或授予权限。对声明涉及的服务器，仅发送本回合已授权、服务端明确标为只读且无破坏性标记的工具调用。参数限单个 query，命中隐私策略时整次拒发。服务端的只读声明仍需管理员核实。
