# 学习安排、证据与纸卷恢复的分批验收

独立分支 `fix/learning-authority`，基线 `657285a7724b339ba11c1369d6b7fc6bbfa7c43b`，代码终点 `93bf66497687bbbeb9b22eb7fae0a366c1dc4e09`。以下仅记录本分支的行为和本机结果。

## 六批变更

| 提交 | 复现输入及原结果 | 修改后的观察点 |
|---|---|---|
| `d803c84f` · MAN-212 | 同伴核销作业或开启过载保护，命令和事实作者均为学习者。核销 5 分钟代数作业后，同主题可选刷题仍入选 | 命令和事实作者均为同伴。单日核销、至多三天保护只许新增，重放只写一次。作业只免除当天同主题的可选活动复习，保留锁定、指定替代、订正、备考和当天到期项。锁定和目标走提议。学习者按 ID 和修订撤回，重新读取「今天」复核 |
| `0f4ac4d9` · MAN-212 | 未经验证的变式关系可直接通过复测准入。验算产物和复核提议由宿主直接写事实 | 变式边和题目分别验真，核对授权、版本与曝光，组卷命令发放可读练习。相同订正重放同一张卷，第二次不同订正不能复用曝光题。两类宿主直写改经领域命令，复核建议不覆盖原答。宿主 API 移除原始写入出口 |
| `0716c6e0` · MAN-231 | 缺乏展示见证的两次正确作答仍使迁移桥返回 HTTP 200 | 此时 HTTP 400，未调用模型。两次真实展示和独立作答，再撤掉一次授权，选题独立证据数依次为 0、1、2、1，只有两条合格时可用作锚点。教材引子直接读作答，不构造完整记录流 |
| `e4f9a583` · MAN-216 | 上传已返回 `pending`，新实例重放却得到 `skipped` | 上传和排队同事务。另一进程从原件和耐久作业恢复，重复投递不重复识别。换路由、撤权和旧代次不能写入。显式单页重试建立新代次 |
| `43041b64` · MAN-216 | 受控接收端收到整页请求后断开连接，手动重试导致接收两次 | 接收端只收到一次。将发送结果不明写入槽位，禁止另起代次。确知没发出的失败仍可单页重试。分段定位关闭空结果与截断后重发 |
| `93bf6649` · MAN-212 验收 | 普通 JSON 接口收到声明长度为 1,048,577 字节的请求时，测试偶发 `ECONNRESET`，独立复跑也出现 `EPIPE` | 大小上限不变，拒绝前最多用 100 ms 丢弃已在途的数据，不缓冲、不交给业务处理。补只发请求头对照，用例连续 10 轮通过 |

## 复验

本机使用 Node 26.10.0、pnpm 10.33.0 和独立空 PostgreSQL 18（含 pgvector）。PG 测试只指向自己创建的可丢弃开发库。复验命令假设依赖已缓存，单测与 PG 串行运行。本次在单测和 PG 并跑时，本机 Swift 四图 OCR 曾超过 20 秒。该文件单跑 6 项通过，最终全量串行复验也通过，未放宽超时。

```sh
pnpm install --frozen-lockfile --offline
pnpm check:contracts && pnpm build:kernel && pnpm typecheck
pnpm check:structure && pnpm check:architecture-map
MANGEKYO_BASELINE_BASE_REF=657285a7724b339ba11c1369d6b7fc6bbfa7c43b pnpm check:baseline-direction
pnpm check:test-budget && pnpm test:boundary
(unset MANGEKYO_TEST_DATABASE_URL && pnpm test)
MANGEKYO_PG_WORKERS=1 pnpm test:pg
pnpm --filter @mangekyo/web build
```

- 最终代码通过上述门禁。单测 297 个文件、1,563 项，PG 58 个文件、172 项。冻结契约和行数基线无改动。
- 另从 Git 逐个导出前三批提交，各自独立安装依赖并通过类型、结构和架构地图检查。第一批定向单测 14 项、第二批定向 PG 22 项、第三批定向 PG 6 项均通过。第四批全量单测 1,563 项、PG 171 项通过。第五批增加一项 PG 用例，复跑全量单测时发现第六批记录的连接问题。
- 针对校园共驾，单测覆盖 `school-copilot.test.ts`、`school-copilot-tools.test.ts`、`TodayCoPilotPanel.test.ts`。工具实调、命令审计、组件点击和撤回读回分别验证，尚未做真实浏览器整轮对话。
- PG 定向复验可用 `pnpm vitest run --config vitest.pg.config.ts` 加文件名。复测和写入检查见 `correction-practice.pg.test.ts`、`man22-stage1.pg.test.ts`、`research-maintenance.pg.test.ts`。证据可见性检查见 `w3-host.pg.test.ts`、`iqdb-storage-visibility.pg.test.ts`，纸卷恢复检查见 `paper-return-recovery.pg.test.ts` 和单测 `capture-papers-async.test.ts`。
## 跨进程中断实验

实验在第五批代码上进行。三组均通过本机回环 HTTP 提交 `multipart POST /api/intake`，使用 `intent=paper-return`，首次收到 `pending` 后退出。新 Node 进程连接同一隔离 PG 与原件目录，用相同请求重放。断言页 ID、重试 ID、原件 SHA-256、作业 ID 和代次保持一致。详见[逐进程记录](paper-recovery.jsonl)。计时从重放并核对身份之后开始，含读取终态，不能据此估算线上延迟。

| 中断位置 | 恢复方式 | 新进程核对结果 | 接收总次数 |
|---|---|---|---|
| 上传提交后、派发前 | 真实 Temporal 工作进程 | 2,912 ms，修订 2，`ready`，`satisfied` | 1 |
| 本地接收端收到请求、进程退出未回包 | 对同一作业调用重试、终止处理和人工重试 | 72 ms，修订 1，`failed`，`blocked`，`effect_outcome_unknown` | 1 |
| 效果已入账、尚未追加修订 | 真实 Temporal 工作进程复用已登记的结果 | 2,680 ms，修订 2，`ready`，`satisfied` | 1 |

这些实验另用本地受控识别器，读取真实持久化原件，向回环接收端发送原件哈希。未验证付费提供商、计费额度或真实识别准确率。中间一组直接调用工作处理函数，未等待 Temporal 自然耗尽重试。三组均独立于默认测试。

## 部署、回退及未覆盖范围

1. 先部署能消费 `paper-return-vision-v1` 的 worker，确认与上传进程共用原件目录和已授权路由，再启用新上传端。回退时先停止新任务入队，保留匹配的 worker 至在途任务结束。对发送结果不明的任务先核查效果回执，保持阻断。本批未增加核账后解除阻断的用户入口。
2. 其余变更可按提交逆序回退。保留命令和事实历史，不追改旧作者。没有数据库迁移，也没有从旧进程丢失的内存队列重建任务。显式单页重试沿用宿主入口，本批未新增公开路由。未能区分服务端已处理和回包丢失的无结果请求按未决处理。
3. 选题和迁移桥按需读取作答见证，沿用最近 256 条提交的读取上限。缺失或不完整时不认定独立。尚未测量生产规模的额外查询开销。订正复测检索已有卷也有规模成本。
4. 本批未涉及 MAN-214 的同伴更正与明日安排。[后续验收](architecture-continuation.md) 已补充同伴展示原值、新值与题号，学习者确认后复用题卡更正命令。其他执行器、发布回退演练和 D01–D10 产品验收不在本次结果内。
