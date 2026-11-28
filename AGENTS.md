# Mangekyo

一位学习者的私人教研团。本仓库为 pnpm Monorepo，包含 `kernel/`（内核与声明契约）、`modules/`（领域模块）、`executors/`（教学与 Python 推导等执行器）、`runtime/`（运行时与持久化宿主）、`surfaces/web/`（Web 表面），以及离线校准研究目录 `research/gpu-lab/`（离线 GPU 标杆与先验包实验，线上推导保持纯标准库零 GPU）。

- 产品、结构与验收以 `docs/PRD.md` 为准。新能力必须是它 §5 列出的四种可写的东西之一；做不到时停下来报告，这是 §11 的推翻信号。
- 实现从 `docs/kernel-design.md`（规格）与 `docs/BACKLOG.md`（排好序的工作单元）开始；拿单元先读这两份。
- 实现边界、预算与验收契约参照 `docs/implementation-contract.md`。
- 术语以 `GLOSSARY.md` 为准，含义变化时就地修改它。
- 难以反悔的决定记在 `docs/adr/`。
- `docs/prior-design/` 是被取代的早先设计，只作背景。
- 旧项目 the-learning-project 的代码不复制进本仓库。
- 与 owner 交流用中文。
