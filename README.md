# Mangekyō

一位学习者的私人教研团。可以从[产品需求](docs/PRD.md)与[架构说明](docs/ARCHITECTURE.md)了解题库、个人教材、课堂和试卷如何配合。

## 3 分钟 Docker 单机启动（推荐）

只需要 Docker（含 Compose v2）与一次 `git clone`：

```sh
git clone <本仓库地址> mangekyo
cd mangekyo/deploy && ./start.sh
# 打开 http://127.0.0.1:4317/
```

首次启动 `./start.sh` 会自动生成 `deploy/.env` 并写入强随机 32 位十六进制 `POSTGRES_PASSWORD`（不需要你手工编辑任何文件），然后构建并启动 PostgreSQL 18 + pgvector 0.8.2 + Temporal + Studio 四个容器。所有端口只绑定 `127.0.0.1`，主 Studio 容器以非 root `USER node` 运行、启用 `no-new-privileges:true`、**不挂载** `docker.sock`。后续的版本升级直接在 Studio **「我 → 关于与更新」** 里点几下就完成（容器内置发行更新器，签名验证 + 45s 健康窗口自动回滚），无需 shell。详见 [docs/deploy/self-hosted.md](docs/deploy/self-hosted.md)。

## 在本机打开 Mangekyō

从**今天**进入自己的材料、当天安排、笔记和练习。可以导入课文、PDF 或照片，在材料页核对识别结果，选段让同伴备课，保存笔记和自编小卷，再独立作答、回看错题或打印。**我**里可以留下教学偏好，让下一次同伴对话接着用。详见 [PRD](docs/PRD.md) 与 [术语表](GLOSSARY.md)。

普通同伴对话通过 SSE 接收所选模型的公开正文增量。顶部 5 个独立地方为**今天 / 课堂 / 同伴 / 材料 / 我**（随处可**交入**）；诊断示例「同一个 45，两份不同的学习史」与已有课堂均在独立主标签「课堂」（`/classroom`）中直接打开。这里会先显示阅读、核对阶段，再呈现经过验证的题目与教研依据。已有会话的旧链接可以继续使用。

照片识别和 PDF 文字提取在 macOS 本机使用 Vision、PDFKit 和本机 Swift。原件默认存于当前用户的私人数据目录，设置 `MANGEKYO_INTAKE_DATA_DIR` 可指定位置。其他系统可以导入 UTF-8 文本或手动补充原件文字。**在 Docker / Linux 容器内没有 Vision/PDFKit**：图像与扫描版 PDF 的 OCR 会调用你在「模型设置」里配置的带视觉能力的 LLM，或者可选设置 `MANGEKYO_MINERU_TOKEN` 使用 MinerU 云识别。

### 本地开发启动（非容器）

本地开发使用 Node 26、pnpm 10、PostgreSQL 和 Temporal CLI。为这个项目准备独立的本地数据库，设置 `MANGEKYO_DATABASE_URL`。服务默认在该库的 `mangekyo_studio` schema 建表并写入示例。先启动持久化的开发用 Temporal 服务。

```sh
mkdir -p "$HOME/.local/share/mangekyo"
temporal server start-dev --ip 127.0.0.1 --port 7423 --ui-port 8423 \
  --db-filename "$HOME/.local/share/mangekyo/temporal.db" \
  --dynamic-config-value frontend.workerVersioningWorkflowAPIs=true \
  --dynamic-config-value frontend.workerVersioningRuleAPIs=true \
  --dynamic-config-value system.enableDeploymentVersions=true
```

在另一个终端启动应用。

```sh
pnpm install --frozen-lockfile
MANGEKYO_ACTIVATE_LOCAL_BUILD=1 pnpm dev
```

打开[本机应用](http://127.0.0.1:4317/today)。在「模型设置」保存多套模型配置，每套指定服务地址、协议、模型、思考强度和可选密钥。默认使用本机 Magpie 的 DeepSeek 4.1 Flash（high）。支持 OpenAI 兼容的 Chat Completions 和 Anthropic Messages。可为同伴对话、材料备课、诊断教学和试卷批改分别选模型，或跟随当前配置。远程端点使用 HTTPS，本机支持 HTTP。服务端保存密钥，浏览器只显示配置状态。

在同一面板添加采用 Streamable HTTP 的 MCP 服务，点击「从服务读取工具」并勾选允许的项目。在同伴的输入框旁选择本轮可调用的服务；对话里的「本轮信息」记录工具名和返回内容。每轮重新选择。开放题评阅使用评分约定允许的内建工具。

要复验外部工具，可选一个返回已知回执的只读工具，用下面的命令新开真实同伴对话。预期回执仅供验收脚本核对，问题中应省略回执。

```sh
node scripts/acceptance/studio/mcp-acceptance.mjs http://127.0.0.1:4317 服务ID 工具名 本轮问题 预期回执 --live
```

同伴答疑、从材料备课与试卷的 LLM 判分使用多轮工具调用。Python 代码在可选的 `mangekyo-calculation:1` 容器镜像里运行（无网络、无宿主挂载、资源受限）；首次使用前需构建镜像——最简单的办法是在 Docker 单机部署下运行 `./start.sh --with-sandbox`，或参考 [docs/deploy/self-hosted.md](docs/deploy/self-hosted.md) §6 手动 `docker build`。容器部署下还需为 Studio 配置最小权限 Docker Socket Proxy（`DOCKER_HOST`）才能从容器内拉起沙箱。每次调用在独立的临时文本文件中交换数据。「模型与工具」可开启 Exa 的公共额度或填写单独的 API 密钥。带材料、备忘或历史的对话需要检索时，在当前消息中另起一行写「公开检索：主题」。模型端点需支持所选协议的流式回复和工具调用。

在试卷中添加「评分标准」题，填写题面和评阅标准，交卷后点「发送本题并批改」。标准写明「总分 3 分」等数值总分时，模型按标准逐项给分，系统核对分值范围和满分合计。系统核对原答引用，保存评阅方法版本、来源和工具记录。可在批改前单独填写允许发送给 Exa 的公开主题。

复验 LLM 判分可运行 `node scripts/acceptance/studio/assessment-acceptance.mjs http://127.0.0.1:4317 --live`。它会在指定本机实例新建一份开放题试卷，通过正式交卷与评阅入口检查部分得分、原文引用、Python 结果、重复请求和重新打开。

打开服务后，`pnpm verify:teaching --live` 会通过同一个 HTTP 入口新建两份会话并调用模型，检查读取原作、追问或跳过，以及对明确错步的回应。传入两个已有会话 ID 可以只读复验。这两种用法都会打印当轮依据和回答。

`pnpm studio:serve` 可启动已构建的前后端。设置 `MANGEKYO_PROCESS=web` 可单独接收命令，`MANGEKYO_PROCESS=worker` 可单独运行交接和 Worker。开发构建按源码指纹固定版本；发行环境应使用唯一构建 ID、显式管理版本流量，并保留仍有在途任务的旧 Worker。保存模型设置后，新会话使用对应配置。续聊时会核对原会话绑定的模型和端点，切回原配置即可继续。[Temporal 适配器](executors/temporal/README.md)

Studio 支持本机零费用题库核验。将 `MANGEKYO_IQDB_LOCAL_WASM` 设置为包含 `solve-1`、`solve-2`、`solve-3`、`contract` 四键的 JSON 对象，值为各自审定的本机 `.wasm` 绝对路径。三个求解模块须独立编写，第四个模块验收评分契约。宿主拒绝可执行内容相同的配置和带导入的模块。Web 和 Worker 应使用同一套文件。

旧核验回执和历史发放记录照原账保存。当前题版要创建新的发放，须通过绑定四个模块的新核验。已发卷仍按原题版及当前来源授权读取。付费核验待接共享费用预留与结算。

模块须导出 `memory`、`buffer() → offset` 和 `verify(inputLength) → outputLength`。宿主从 `offset` 写入 UTF-8 JSON `{stepKey,label,input,invocationId}`，模块在同一位置存入 UTF-8 JSON 结果。输入和结果各限 256 KiB，每步限时 10 秒。结果经领域核验后才可供发卷。第一次收到不确定回执时停止后续调用，原效果标识保留供核对。

### 保持方法对照

向本机 Studio 的 `POST /api/retention/comparisons` 提交 `{ requestId, method, reconciliationKeys }`，每批可选 1–32 条已有对账。用返回的 `key` 调用 `GET /api/retention/comparisons/:key`。Temporal 使用原预测冻结输入和原对账观察水位，回读覆盖率、分类错误率和缺项。当前方法输出类别或未知，比较不估计概率校准。对账依据失效时，报告变为 `stale`。

生产默认认知引擎为 `learner/cognition@6.1`（`executors/python-deriver/cognition_v6.py`）；保持对照旧基线方法为 `last-independent-result@1`，候选 `elapsed-independent-evidence@1` 使用固定的时间衰减规则。维护者可用 `MANGEKYO_RETENTION_METHOD` 明确选择方法，重启接收预测请求的 Studio 或 Web 进程。方法随新预测冻结，清除配置即可切回默认，旧预测和对账保留。影子结果不参与生产推导选择与排程。

### MinerU 云识别

在运行 Studio 的环境设置从 [MinerU API 管理页](https://mineru.net/apiManage/) 取得的 `MANGEKYO_MINERU_TOKEN`。Web 与 Worker 分开运行时，两者都需这个变量，并使用同一数据库和交入原件目录。重启后可在「交入材料」为 PDF、PNG 或 JPEG 选择 MinerU。原件会先保存在本地，再由 Worker 发送给 MinerU。材料详情显示结果，也可在等待或失败时查看原件和手动更正。本地抽取仍是默认选项。

升级接收上传的 Web 时，内核会先应用 outbox v10。新选的云识别在交入事务内登记为 `routed_pending`，由配置了 MinerU 的新版 Worker 投递至独立 OCR 队列，在该部署激活前保留待办。通常部署名为 `<原队列及 store_id>-ocr-v1`；拼接后超过 128 字符时，Worker 注册以 `capability-` 开头的确定性摘要名称。手动切流时，从 Temporal 中选择该 Worker 实际注册的部署名。发行环境需为这个独立部署指定当前版本，本机开发可用 `MANGEKYO_ACTIVATE_LOCAL_BUILD=1`。原队列继续承接升级前已登记的识别；保留它的 PINNED Worker 及原件目录，直到这些运行结束。存在共用对象根时，先替换所有仍使用旧目录安装文件的 Web 写入进程。

## 当前实现

- 持久化工作流与执行器层涵盖版本化数据库迁移、事务内登记工作、幂等交接、真实 Worker 恢复、版本隔离、迟到结果和未知外部效果，详见[架构说明](docs/ARCHITECTURE.md)与 [Temporal 适配 ADR](docs/adr/0007-temporal-durable-execution.md)。
- 教研室、自由对话、起步课堂、个人教材、四页拍卷、个人化排课与删除生命周期均在统一宿主 `runtime/host` 下装配，详见[产品需求](docs/PRD.md)与[模块装配 ADR](docs/adr/0013-module-five-primitives-and-host-assembly.md)。
- 产品行为以 [PRD](docs/PRD.md) 与[术语表](GLOSSARY.md)为准，架构与边界以[架构说明](docs/ARCHITECTURE.md)、[仓库协作指引](AGENTS.md)及 [docs/adr/](docs/adr/0002-facts-derivations-commands.md) 为准。

教学 Agent 可按[专项验收指南](docs/AGENT.md)单独测试。对照样本、真实工具回执与未通过项见 [Magpie Flash 实测报告](docs/agent-flash-evaluation.md)。

### 教学账户确认的滚动切换

1. 暂停旧 Web 的附件、受账户约束的续轮和 JIT 流量，等这些写入完成。确认仍可能处理这些任务且缺少最终发前锁的 Worker 已退出，包括 v8。保留原部署、构建 ID 和 Temporal 历史，供屏障完成后恢复普通 PINNED 任务。
2. 用具备触发器安装权限的数据库身份启动新版 Studio Web。它先在同一学习者锁内安装写入屏障并封存待处理的旧受保护教学任务，然后开始监听。屏障保留旧事实、效果凭据和 outbox 身份。已开始发送的旧请求可能仍到达提供方，其在途回复无法在屏障之后被采纳。旧 Web 如仍服务普通流量，受保护的读写均应切到新版 Web。历史回放沿用原回执。重新授权时由本人以新请求标识开启一轮。
3. 使用相同的基础队列启动新版 Worker。用 `capabilityTaskQueue(baseQueue, 'teaching-confirmed-v1')` 算出专用部署，单独把新版设为 current。原 `jit-v1`、普通队列和 `ocr-v1` 的 current 与已 PINNED 执行沿各自发布流程处理。新部署激活前，新受保护任务可以排队。JIT 保持关闭时，此部署继续处理已确认的附件及续轮。
