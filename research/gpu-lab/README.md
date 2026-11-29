# Mangekyō Track GPU-Lab（Google Colab A100 离线校准、标杆对照与 §7.3 先验包套件）

本目录是 Mangekyō 的**离线教研与群体先验校准轨（Track GPU-Lab）**，严格对齐：
- [动态学习环境与认知 v4 设计方案 §7](../../docs/design/dynamic-learning-environment-and-cognition-algorithm.md)
- [ADR-0011：动态学习环境与认知 v4](../../docs/adr/0011-dynamic-learning-environment-and-cognition-v4.md)

---

## 一、§7.4 线上零重依赖边界与生产铁律（不可违背）

1. **严格离线隔离**：`research/gpu-lab/` 仅用于 Google Colab A100 离线实验、群体先验校准、深度标杆对照（DKT / AKT / FSRS-5）与固定网格超参研究。
2. **生产推导器零重依赖**：`executors/python-deriver/` 永久保持 **5–30 ms 纯 Python stdlib 确定性推导**，严禁引入 GPU、网络、`torch`、`numpy`、`scipy`、`pandas`、`scikit-learn` 或训练 checkpoint。
3. **FSRS-5 仅作离线参照**：`baselines_torch.py` 中的 `FSRS5Model` 明确标注 `offline_reference_only = True`，**绝不进入生产引擎**，也不取代自研具名版本化保持算法。
4. **群体先验 ≠ 个人观测**：离线校准只产出群体先验与置信区间，绝不把公开数据集规律写成任何学习者的 `observed` 证据；任何硬门禁失败（`assisted_contamination`、`tristate_mislabel`、`f37_drift`、`missing_witness`）都不得以平均指标改善抵销。

---

## 二、目录结构与模块职责

| 文件 | 职责 | 运行时依赖 |
|---|---|---|
| `requirements-colab.txt` | Colab A100 离线依赖清单（严格与主仓隔离） | Colab GPU 环境 |
| `dataset_splits.py` | 公开数据集清单 `DATASET_MANIFEST`、学生级无泄漏前向切分 `build_forward_splits` 与 `assert_no_temporal_or_student_leakage` | 纯 Python stdlib（读 Parquet/CSV 时按需用 pandas） |
| `synthetic_students.py` | 确定性蒙特卡洛合成学生生成器（4 KLI 形态、先修 DAG、易混对、Multi-KC Soft-AND `(a,b,g,s)`、独立 vs 受助曝光、`N<30` / `30..500` / `>=500` 三档） | 纯 Python stdlib |
| `baselines_torch.py` | **A100 优化（TF32 + `torch.bfloat16` autocast）** 同切分 DKT / AKT / FSRS-5 标杆 + 纯 stdlib 指标评估器（无 torch 时可安全导入） | PyTorch（可选；指标器纯 stdlib） |
| `calibrate_priors.py` | KLI 4 形态 `(mu, tau, kappa, gamma, psi)` + IRT `(a, b, g, s)` 离线校准 + Bootstrap 置信区间 + 固定网格扫描（`lambda_reg`, `rho_prereq`, `gamma_fire`, `tau_axis_sq`，含稳定区间/边界/失败记录）+ 分层 Shadow PK 与 4 项硬门禁反证 | 纯 Python stdlib |
| `export_prior_bundle.py` | §7.3 版本化只读 JSON 先验包导出器（6 位小数、`sort_keys=True`、Wave B-1 字节级对齐 `content_hash`）与纯 stdlib 校验器 `verify_prior_bundle_stdlib` | 纯 Python stdlib |
| `run_benchmark.py` | 统一 CLI（`--mode smoke` 本地零下载 `< 10s` 自检；`--mode full` Colab A100 全量运行） | 纯 Python stdlib（`full` 启用 PyTorch） |
| `colab_a100_cognition_lab.ipynb` | Google Colab A100 一键可复现 Notebook（`nbformat: 4`） | Google Colab A100 |

---

## 三、Google Colab A100 推荐配置与一键运行步骤

### 3.1 推荐硬件规格
- **GPU**：Google Colab **A100（40GB 或 80GB VRAM）**
- **精度与加速**：默认开启 `allow_tf32=True`（TensorFloat-32）与 `torch.amp.autocast("cuda", dtype=torch.bfloat16)`，推荐 `--batch-size 256`、`--epochs 12`
- **CPU 回退**：无 GPU 环境自动回退至 `cpu` / `float32`，本地 `--mode smoke` 无需安装 PyTorch

### 3.2 Colab 一键运行步骤
1. 在 Google Colab 中打开 `research/gpu-lab/colab_a100_cognition_lab.ipynb`，将运行时切换为 **GPU → A100**。
2. 依次运行 Step 1–2：自动探测 A100 / TF32 / bf16 并安装 `requirements-colab.txt`。
3. 运行 Step 3：按下方核对表挂载 Google Drive 中的公开数据集目录（可选；未提供时自动使用全规模 `synthetic_kli_mc`）。
4. 运行 Step 4：先跑 `--mode smoke`（`< 10s`）完成纯 stdlib 冒烟与反证自检。
5. 运行 Step 5–7：在 A100 上执行 `--mode full --device cuda --dtype bf16`，查看分层 Shadow PK 表与 4 项硬门禁计数，自动导出并经纯 stdlib 复验 `prior_bundle.v1.json`。

CLI 直接调用示例（Colab 终端）：
```bash
python3 research/gpu-lab/run_benchmark.py \
  --mode full \
  --device cuda \
  --dtype bf16 \
  --datasets synthetic_kli_mc,fsrs_anki,ednet_kt1_kt3,assistments_2009_2017,algebra_2005_2006 \
  --data-dir /content/drive/MyDrive/mangekyo-datasets \
  --epochs 12 \
  --batch-size 256 \
  --out /content/mangekyo-gpu-lab-out
```

---

## 四、四大公开数据集获取与许可证核对表

| 数据集 ID | 名称与来源 | 主要 KLI 形态 | 许可证与合规提醒 | 放置文件名（`--data-dir`） |
|---|---|---|---|---|
| `fsrs_anki` | FSRS / Anki-Revlogs-10k ([HuggingFace](https://huggingface.co/datasets/open-spaced-repetition/anki-revlogs-10k)) | `memory_discrimination` | **自定义非商业研究许可（`commercial_ok=False`、`license_review_required=True`，禁止未经单独授权直接商业化）** | `fsrs_anki.parquet` / `.csv` |
| `duolingo_hlr` | Duolingo 13M Spaced Repetition / Half-Life Regression ([Harvard Dataverse](https://dataverse.harvard.edu/dataset.xhtml?persistentId=doi:10.7910/DVN/N8XJME)) | `memory_discrimination` | **CC-BY-4.0 / Harvard Dataverse 研究条款（`commercial_ok=False`、`license_review_required=True`，商业使用前须核对署名与再分发条款）** | `duolingo_hlr.parquet` / `.csv` |
| `ednet_kt1_kt3` | EdNet KT1 / KT3 ([GitHub](https://github.com/riiid/ednet)) | `memory_discrimination`, `procedural_fluency`, `principle_intuition` | **CC-BY-NC-4.0（仅限非商业学术/离线研究；商业入仓须单独许可核准）** | `ednet_kt1_kt3.parquet` / `.csv` + `questions.csv` |
| `assistments_2009_2017` | ASSISTments 2009 / 2017 ([Official](https://sites.google.com/site/assistmentsdata/)) | `procedural_fluency`, `principle_intuition` | ASSISTments 学术数据使用协议（核对再分发条款） | `assistments_2009_2017.parquet` / `.csv` |
| `algebra_2005_2006` | KDD Cup 2010 Algebra I 2005–2006 ([PSLC DataShop](https://pslcdatashop.web.cmu.edu/KDDCup/)) | `procedural_fluency`, `principle_intuition`, `open_construction` | PSLC DataShop 学术许可（需注册下载） | `algebra_2005_2006.parquet` / `.csv` |

> **切分硬约束**：所有数据集一律经 `build_forward_splits(...)` + `assert_no_temporal_or_student_leakage(...)` 执行严格 student-disjoint（跨集零学生重叠）与学生内时间单调递增前向切分，并将规范化 `split_hash` 写入先验包。

---

## 五、§7.3 先验包审校与入仓流程（与 Wave B-1 字节级对齐）

### 5.1 规范化 `content_hash` 规则
`export_prior_bundle.py` 与线上 Wave B-1 加载器严格共享同一校验和规则：
1. 复制完整 bundle 字典；
2. **仅删除 `provenance` 中的 `"content_hash"` 与 `"review_status"` 两键**（完整保留 `"created_at"` 与其他全部字段）；
3. 以 `json.dumps(cleaned, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")` 序列化并计算 SHA-256，前缀 `"sha256:"`。

> **关键设计**：人工评审将 `provenance.review_status` 由 `"pending"` 改为 `"approved"` 时，**不会破坏 `content_hash`**；但任何对参数、指标、数据集、切分哈希或 `created_at` 的篡改都会立即触发校验失败。

### 5.2 人工审校入仓检查表
1. 核对 `datasets[].license`（商业发布包不得混入未获商业授权的 NC 数据集）；
2. 核对 `datasets[].split_hash` 与离线切分无泄漏审计日志；
3. 核对 `kli_profiles` 与 `irt_prior` 参数均在物理合法边界内、置信区间无异常坍缩；
4. 核对 `calibration.shadow_summary.hard_gates` 四项全部为 `0`（`assisted_contamination=0`、`tristate_mislabel=0`、`f37_drift=0`、`missing_witness=0`），并审阅 `grid_search_report.json` 中的稳定区间与失败边界记录；
5. 在无网络、无 GPU、无 `torch`/`numpy`/`scipy` 环境下运行纯 stdlib 校验：
   ```bash
   python3 -c "from pathlib import Path; import sys; sys.path.insert(0, 'research/gpu-lab'); from export_prior_bundle import verify_prior_bundle_stdlib; print(verify_prior_bundle_stdlib(Path('prior_bundle.v1.json')))"
   ```
6. 审校通过后将 `provenance.review_status` 更新为 `"approved"`，**版本号变更时严禁原地覆盖旧包**，提交 PR 供合并入仓。

---

## 六、本地零依赖冒烟验证命令（`< 10s`）

在无 GPU、无 PyTorch、无外部网络的本地环境中执行：
```bash
# 1. 语法编译检查
python3 -m py_compile research/gpu-lab/*.py

# 2. Notebook 结构校验
python3 -c "import json; nb=json.load(open('research/gpu-lab/colab_a100_cognition_lab.ipynb')); assert nb['nbformat'] == 4 and len(nb['cells']) >= 6"

# 3. 纯 stdlib 端到端冒烟（含泄漏检测/篡改拦截/哈希不变性/4项硬门禁自检）
python3 research/gpu-lab/run_benchmark.py --mode smoke --out /tmp/gpu-lab-smoke-verify

# 4. 仓库结构与测试预算门禁
pnpm check:structure && pnpm check:test-budget
```
