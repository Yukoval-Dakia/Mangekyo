"""A100-optimized PyTorch offline baselines (DKT, AKT, FSRS-5) & pure-stdlib metric evaluators.

STRICT BOUNDARY (§7.2 & §7.4):
- All models here are OFFLINE research benchmarks only and MUST NEVER be imported by
  `executors/python-deriver/` or any online serving path.
- FSRS-5 is strictly an offline memory benchmark (`offline_reference_only=True`).
- Importing this module without PyTorch installed is safe so `--mode smoke` runs on
  pure Python stdlib with zero heavy dependencies.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import math
import time
from collections import defaultdict
from typing import Any, Sequence

try:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    TORCH_AVAILABLE = True
except ImportError:  # pragma: no cover - exercised in pure-stdlib smoke environments
    torch = None  # type: ignore[assignment]
    nn = None  # type: ignore[assignment]
    F = None  # type: ignore[assignment]
    TORCH_AVAILABLE = False


A100_HOURLY_USD_ESTIMATE = 1.80  # Reference Colab Pro+ / cloud A100-40GB hourly rate


def _round6(value: float) -> float:
    return round(float(value), 6)


def _prediction_hash(rows: Sequence[tuple[str, float]]) -> str:
    payload = [[eid, _round6(prob)] for eid, prob in rows]
    encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def evaluate_predictions(
    y_true: Sequence[float],
    y_prob: Sequence[float],
    intervals: Sequence[tuple[float, float]] | None = None,
    *,
    unknown_count: int = 0,
    wall_ms: float = 0.0,
    peak_vram_mb: float = 0.0,
    a100_hourly_usd: float = A100_HOURLY_USD_ESTIMATE,
    n_bins: int = 10,
) -> dict[str, Any]:
    """Pure Python stdlib evaluator for Brier, LogLoss, ECE, 90% interval coverage, and cost."""
    n = len(y_true)
    if n != len(y_prob):
        raise ValueError(f"y_true ({n}) and y_prob ({len(y_prob)}) length mismatch.")
    total_events = n + max(0, int(unknown_count))
    unknown_rate = (unknown_count / total_events) if total_events > 0 else 0.0
    if n == 0:
        return {
            "count": 0,
            "brier": None,
            "logloss": None,
            "ece": None,
            "interval_coverage_90": None,
            "unknown_rate": _round6(unknown_rate),
            "wall_ms": _round6(wall_ms),
            "peak_vram_mb": _round6(peak_vram_mb),
            "estimated_a100_usd": _round6((wall_ms / 3_600_000.0) * a100_hourly_usd),
        }

    eps = 1e-7
    brier_sum = 0.0
    logloss_sum = 0.0
    bins: list[list[tuple[float, float]]] = [[] for _ in range(n_bins)]

    for y, raw_p in zip(y_true, y_prob):
        p = min(1.0 - eps, max(eps, float(raw_p)))
        yf = min(1.0, max(0.0, float(y)))
        brier_sum += (p - yf) ** 2
        logloss_sum += -(yf * math.log(p) + (1.0 - yf) * math.log(1.0 - p))
        b_idx = min(n_bins - 1, int(p * n_bins))
        bins[b_idx].append((p, yf))

    ece = 0.0
    for bucket in bins:
        if not bucket:
            continue
        mean_p = sum(p for p, _ in bucket) / len(bucket)
        mean_y = sum(y for _, y in bucket) / len(bucket)
        ece += (len(bucket) / n) * abs(mean_p - mean_y)

    coverage: float | None = None
    if intervals is not None and len(intervals) == n:
        hits = 0
        for y, (lo, hi) in zip(y_true, intervals):
            # For binary/continuous outcomes evaluate whether calibrated posterior prob or outcome falls in interval.
            if lo <= float(y) <= hi:
                hits += 1
        coverage = _round6(hits / n)

    return {
        "count": n,
        "brier": _round6(brier_sum / n),
        "logloss": _round6(logloss_sum / n),
        "ece": _round6(ece),
        "interval_coverage_90": coverage,
        "unknown_rate": _round6(unknown_rate),
        "wall_ms": _round6(wall_ms),
        "peak_vram_mb": _round6(peak_vram_mb),
        "estimated_a100_usd": _round6((wall_ms / 3_600_000.0) * a100_hourly_usd),
    }


def configure_a100_runtime(
    *,
    device: str = "auto",
    dtype: str = "bf16",
    seed: int = 20261128,
) -> dict[str, Any]:
    """Configure deterministic seeds, TF32, and bfloat16 autocast tuned for Google Colab A100."""
    if not TORCH_AVAILABLE:
        return {
            "torch_available": False,
            "device": "cpu-stdlib",
            "dtype": "float64",
            "tf32_enabled": False,
            "gpu_name": None,
            "seed": int(seed),
        }

    torch.manual_seed(seed)
    use_cuda = (device == "cuda") or (device == "auto" and torch.cuda.is_available())
    resolved_device = "cuda" if (use_cuda and torch.cuda.is_available()) else "cpu"
    tf32_enabled = False
    gpu_name = None
    amp_dtype = None

    if resolved_device == "cuda":
        torch.cuda.manual_seed_all(seed)
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.set_float32_matmul_precision("high")
        tf32_enabled = True
        gpu_name = torch.cuda.get_device_name(0)
        if dtype == "bf16" and torch.cuda.is_bf16_supported():
            amp_dtype = torch.bfloat16
        elif dtype in ("fp16", "bf16"):
            amp_dtype = torch.float16
        torch.cuda.reset_peak_memory_stats()

    return {
        "torch_available": True,
        "device": resolved_device,
        "dtype": "bfloat16" if amp_dtype == getattr(torch, "bfloat16", None) else ("float16" if amp_dtype is not None else "float32"),
        "amp_dtype": amp_dtype,
        "tf32_enabled": tf32_enabled,
        "gpu_name": gpu_name,
        "seed": int(seed),
    }


if TORCH_AVAILABLE:

    class DKTModel(nn.Module):
        """Deep Knowledge Tracing (LSTM) offline benchmark aligned to forward student sequences."""

        def __init__(self, n_kcs: int, embed_dim: int = 64, hidden_dim: int = 128, num_layers: int = 2, dropout: float = 0.1) -> None:
            super().__init__()
            self.n_kcs = n_kcs
            self.interaction_emb = nn.Embedding(n_kcs * 2 + 1, embed_dim, padding_idx=0)
            self.dt_proj = nn.Linear(1, embed_dim)
            self.lstm = nn.LSTM(
                embed_dim,
                hidden_dim,
                num_layers=num_layers,
                batch_first=True,
                dropout=dropout if num_layers > 1 else 0.0,
            )
            self.head = nn.Linear(hidden_dim, n_kcs)

        def forward(self, prev_tokens: Any, delta_t_log: Any, target_kc: Any) -> Any:
            x = self.interaction_emb(prev_tokens) + self.dt_proj(delta_t_log.unsqueeze(-1))
            h, _ = self.lstm(x)
            logits_all = self.head(h)
            return logits_all.gather(-1, target_kc.unsqueeze(-1)).squeeze(-1)


    class AKTModel(nn.Module):
        """Attentive Knowledge Tracing with monotonic distance-decayed causal attention."""

        def __init__(self, n_kcs: int, n_items: int, d_model: int = 64, n_heads: int = 4, dropout: float = 0.1) -> None:
            super().__init__()
            self.d_model = d_model
            self.n_heads = n_heads
            self.head_dim = d_model // n_heads
            self.kc_emb = nn.Embedding(n_kcs + 1, d_model, padding_idx=0)
            self.item_diff = nn.Embedding(n_items + 1, 1, padding_idx=0)
            self.kc_var = nn.Embedding(n_kcs + 1, d_model, padding_idx=0)
            self.resp_emb = nn.Embedding(3, d_model, padding_idx=0)
            self.q_proj = nn.Linear(d_model, d_model)
            self.k_proj = nn.Linear(d_model, d_model)
            self.v_proj = nn.Linear(d_model, d_model)
            self.out_proj = nn.Linear(d_model, d_model)
            self.gamma_decay = nn.Parameter(torch.full((n_heads, 1, 1), 0.15))
            self.norm = nn.LayerNorm(d_model)
            self.ffn = nn.Sequential(
                nn.Linear(d_model * 2, d_model),
                nn.GELU(),
                nn.Dropout(dropout),
                nn.Linear(d_model, 1),
            )

        def forward(self, target_kc: Any, target_item: Any, prev_kc: Any, prev_resp: Any) -> Any:
            # Rasch-style item-conditioned query representation.
            q_vec = self.kc_emb(target_kc) + self.item_diff(target_item) * self.kc_var(target_kc)
            k_vec = self.kc_emb(prev_kc)
            v_vec = self.kc_emb(prev_kc) + self.resp_emb(prev_resp)

            bsz, seq_len, _ = q_vec.shape
            q = self.q_proj(q_vec).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            k = self.k_proj(k_vec).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            v = self.v_proj(v_vec).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)

            scores = torch.matmul(q, k.transpose(-2, -1)) / math.sqrt(self.head_dim)
            pos = torch.arange(seq_len, device=q_vec.device)
            dist = (pos.unsqueeze(1) - pos.unsqueeze(0)).clamp(min=0).float()
            decay = torch.exp(-F.softplus(self.gamma_decay) * dist.unsqueeze(0))
            causal_mask = torch.triu(torch.ones(seq_len, seq_len, device=q_vec.device, dtype=torch.bool), diagonal=1)
            scores = scores * decay.unsqueeze(0)
            scores = scores.masked_fill(causal_mask.unsqueeze(0).unsqueeze(0), -1e4)
            attn = torch.softmax(scores, dim=-1)
            ctx = torch.matmul(attn, v).transpose(1, 2).contiguous().view(bsz, seq_len, self.d_model)
            ctx = self.norm(self.out_proj(ctx) + q_vec)
            return self.ffn(torch.cat([ctx, q_vec], dim=-1)).squeeze(-1)


    class FSRS5Model(nn.Module):
        """Differentiable FSRS-5 power-law memory baseline (OFFLINE REFERENCE ONLY, never production)."""

        OFFLINE_REFERENCE_ONLY = True

        def __init__(self) -> None:
            super().__init__()
            # Compact differentiable parameterization of FSRS-5 power-law forgetting + stability update.
            self.log_s0 = nn.Parameter(torch.tensor(0.5))
            self.log_factor = nn.Parameter(torch.tensor(math.log(19.0 / 81.0)))
            self.log_decay = nn.Parameter(torch.tensor(math.log(0.5)))
            self.log_gain = nn.Parameter(torch.tensor(math.log(0.85)))
            self.log_fail_scale = nn.Parameter(torch.tensor(math.log(0.45)))
            self.logit_bias = nn.Parameter(torch.tensor(0.0))

        def forward(self, delta_t_days: Any, prev_correct_count: Any, prev_fail_count: Any) -> Any:
            s0 = F.softplus(self.log_s0) + 0.25
            gain = F.softplus(self.log_gain)
            fail_scale = torch.sigmoid(self.log_fail_scale)
            factor = F.softplus(self.log_factor) + 1e-4
            decay = F.softplus(self.log_decay) + 0.05
            stability = s0 * torch.exp(0.35 * gain * torch.log1p(prev_correct_count)) * (fail_scale ** prev_fail_count.clamp(max=4.0))
            retrievability = torch.pow(1.0 + factor * delta_t_days.clamp(min=0.0) / stability.clamp(min=0.1), -decay)
            retrievability = retrievability.clamp(1e-5, 1.0 - 1e-5)
            return torch.logit(retrievability) + self.logit_bias


def _prepare_sequences(
    rows: list[dict[str, Any]],
    kc_to_idx: dict[str, int],
    item_to_idx: dict[str, int],
    max_seq_len: int = 256,
) -> list[dict[str, Any]]:
    """Build causal sliding-window sequences covering 100% of independent witnessed events exactly once.

    For students with more than `max_seq_len` events, overlapping causal windows with stride
    `max_seq_len // 2` preserve prior context while `eval_mask` marks each event as scored
    exactly once so offline baselines align 1:1 with full-test Shadow PK anchors.
    """
    if max_seq_len < 2:
        raise ValueError(f"max_seq_len must be >= 2; got {max_seq_len}")
    stride = max(1, max_seq_len // 2)

    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        if row.get("help_level") != "independent" or not row.get("has_witness", True):
            continue
        by_student[str(row["student_id"])].append(row)

    seqs: list[dict[str, Any]] = []
    for sid in sorted(by_student):
        seq = by_student[sid]
        if not seq:
            continue
        prev_tokens: list[int] = []
        target_kcs: list[int] = []
        target_kcs_1based: list[int] = []
        target_items: list[int] = []
        target_items_1based: list[int] = []
        prev_kcs: list[int] = []
        prev_resps: list[int] = []
        dts: list[float] = []
        dt_logs: list[float] = []
        prev_ok: list[float] = []
        prev_fail: list[float] = []
        targets: list[float] = []
        eids: list[str] = []

        ok_by_kc: dict[int, float] = defaultdict(float)
        fail_by_kc: dict[int, float] = defaultdict(float)
        last_kc_idx = 0
        last_resp_idx = 0
        last_token = 0

        for ev in seq:
            kc_id = str(ev["kc_ids"][0])
            kc_idx = kc_to_idx.get(kc_id, 0)
            item_idx = item_to_idx.get(str(ev["item_id"]), 0)
            y = float(ev.get("score_norm", 1.0 if ev["outcome"] == "correct" else 0.0))
            dt = max(0.0, float(ev.get("delta_t_days", 0.0)))

            prev_tokens.append(last_token)
            target_kcs.append(kc_idx)
            target_kcs_1based.append(kc_idx + 1)
            target_items.append(item_idx)
            target_items_1based.append(item_idx + 1)
            prev_kcs.append(last_kc_idx)
            prev_resps.append(last_resp_idx)
            dts.append(dt)
            dt_logs.append(math.log1p(dt))
            prev_ok.append(ok_by_kc[kc_idx])
            prev_fail.append(fail_by_kc[kc_idx])
            targets.append(y)
            eids.append(str(ev["event_id"]))

            is_ok = 1 if y >= 0.5 else 0
            last_kc_idx = kc_idx + 1
            last_resp_idx = 2 if is_ok else 1
            last_token = (kc_idx * 2 + is_ok) + 1
            if is_ok:
                ok_by_kc[kc_idx] += 1.0
            else:
                fail_by_kc[kc_idx] += 1.0

        total = len(targets)
        win_start = 0
        scored_until = 0
        while scored_until < total:
            win_end = min(total, win_start + max_seq_len)
            local_score_start = scored_until - win_start
            win_len = win_end - win_start
            eval_mask = [j >= local_score_start for j in range(win_len)]
            seqs.append({
                "student_id": sid,
                "event_ids": eids[win_start:win_end],
                "eval_mask": eval_mask,
                "prev_tokens": prev_tokens[win_start:win_end],
                "target_kcs": target_kcs[win_start:win_end],
                "target_kcs_1based": target_kcs_1based[win_start:win_end],
                "target_items": target_items[win_start:win_end],
                "target_items_1based": target_items_1based[win_start:win_end],
                "prev_kcs": prev_kcs[win_start:win_end],
                "prev_resps": prev_resps[win_start:win_end],
                "dts": dts[win_start:win_end],
                "dt_logs": dt_logs[win_start:win_end],
                "prev_ok": prev_ok[win_start:win_end],
                "prev_fail": prev_fail[win_start:win_end],
                "targets": targets[win_start:win_end],
            })
            scored_until = win_end
            win_start += stride
    return seqs


def _collate_batch(batch: list[dict[str, Any]], device: str) -> dict[str, Any]:
    max_len = max(len(s["targets"]) for s in batch)
    bsz = len(batch)

    def _pad_int(key: str) -> Any:
        mat = [[0] * max_len for _ in range(bsz)]
        for i, s in enumerate(batch):
            mat[i][: len(s[key])] = s[key]
        return torch.tensor(mat, dtype=torch.long, device=device)

    def _pad_float(key: str) -> Any:
        mat = [[0.0] * max_len for _ in range(bsz)]
        for i, s in enumerate(batch):
            mat[i][: len(s[key])] = s[key]
        return torch.tensor(mat, dtype=torch.float32, device=device)

    mask = [[False] * max_len for _ in range(bsz)]
    for i, s in enumerate(batch):
        em = s["eval_mask"]
        for j, keep in enumerate(em):
            mask[i][j] = bool(keep)

    return {
        "prev_tokens": _pad_int("prev_tokens"),
        "target_kcs": _pad_int("target_kcs"),
        "target_kcs_1based": _pad_int("target_kcs_1based"),
        "target_items": _pad_int("target_items"),
        "target_items_1based": _pad_int("target_items_1based"),
        "prev_kcs": _pad_int("prev_kcs"),
        "prev_resps": _pad_int("prev_resps"),
        "dts": _pad_float("dts"),
        "dt_logs": _pad_float("dt_logs"),
        "prev_ok": _pad_float("prev_ok"),
        "prev_fail": _pad_float("prev_fail"),
        "targets": _pad_float("targets"),
        "mask": torch.tensor(mask, dtype=torch.bool, device=device),
        "event_ids": [s["event_ids"] for s in batch],
        "eval_masks": [s["eval_mask"] for s in batch],
    }


def _train_and_eval_torch_model(
    model_name: str,
    model: Any,
    train_seqs: list[dict[str, Any]],
    test_seqs: list[dict[str, Any]],
    runtime: dict[str, Any],
    *,
    split_hash: str,
    epochs: int,
    batch_size: int,
    lr: float = 2e-3,
) -> dict[str, Any]:
    device = runtime["device"]
    amp_dtype = runtime.get("amp_dtype")
    model = model.to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)

    t0 = time.perf_counter()
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()

    def _autocast():
        if device == "cuda" and amp_dtype is not None:
            return torch.amp.autocast("cuda", dtype=amp_dtype)
        return contextlib.nullcontext()

    def _forward(batch_t: dict[str, Any]) -> Any:
        if model_name == "DKT":
            return model(batch_t["prev_tokens"], batch_t["dt_logs"], batch_t["target_kcs"])
        if model_name == "AKT":
            return model(
                batch_t["target_kcs_1based"],
                batch_t["target_items_1based"],
                batch_t["prev_kcs"],
                batch_t["prev_resps"],
            )
        return model(batch_t["dts"], batch_t["prev_ok"], batch_t["prev_fail"])

    model.train()
    for _ in range(max(1, epochs)):
        for start in range(0, len(train_seqs), batch_size):
            batch_t = _collate_batch(train_seqs[start : start + batch_size], device)
            optimizer.zero_grad(set_to_none=True)
            with _autocast():
                logits = _forward(batch_t)
                loss = F.binary_cross_entropy_with_logits(logits[batch_t["mask"]], batch_t["targets"][batch_t["mask"]])
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            optimizer.step()

    model.eval()
    y_true: list[float] = []
    y_prob: list[float] = []
    pred_pairs: list[tuple[str, float]] = []
    with torch.no_grad():
        for start in range(0, len(test_seqs), batch_size):
            batch_t = _collate_batch(test_seqs[start : start + batch_size], device)
            with _autocast():
                probs = torch.sigmoid(_forward(batch_t)).float().cpu()
            targets_cpu = batch_t["targets"].cpu()
            for i, (eids, emask) in enumerate(zip(batch_t["event_ids"], batch_t["eval_masks"])):
                for j, (eid, keep) in enumerate(zip(eids, emask)):
                    if not keep:
                        continue
                    prob = float(probs[i, j].item())
                    y = float(targets_cpu[i, j].item())
                    y_true.append(y)
                    y_prob.append(prob)
                    pred_pairs.append((eid, prob))

    wall_ms = (time.perf_counter() - t0) * 1000.0
    peak_vram_mb = (torch.cuda.max_memory_allocated() / (1024.0 * 1024.0)) if device == "cuda" else 0.0

    # Deterministic digest of final weights (checkpoint fingerprint without shipping binary weights).
    hasher = hashlib.sha256()
    for pname, param in sorted(model.state_dict().items()):
        hasher.update(pname.encode("utf-8"))
        hasher.update(param.detach().float().cpu().numpy().tobytes() if hasattr(param.detach().float().cpu(), "numpy") else str(param.detach().float().cpu().tolist()).encode("utf-8"))
    checkpoint_digest = "sha256:" + hasher.hexdigest()

    metrics = evaluate_predictions(y_true, y_prob, wall_ms=wall_ms, peak_vram_mb=peak_vram_mb)
    return {
        "model": model_name,
        "model_version": f"offline-{model_name.lower()}@1",
        "offline_reference_only": True,
        "never_enters_production_engine": True,
        "status": "completed",
        "train_data_hash": split_hash,
        "budget": {"epochs": epochs, "batch_size": batch_size, "device": device, "dtype": runtime["dtype"]},
        "checkpoint_digest": checkpoint_digest,
        "prediction_hash": _prediction_hash(pred_pairs),
        "metrics": metrics,
        "failed_runs": [],
    }


def run_offline_baselines(
    split: dict[str, Any],
    *,
    mode: str = "smoke",
    device: str = "auto",
    dtype: str = "bf16",
    seed: int = 20261128,
    epochs: int = 8,
    batch_size: int = 128,
) -> dict[str, Any]:
    """Run DKT, AKT, and FSRS-5 on the exact same forward split (or report skipped status in stdlib smoke)."""
    runtime = configure_a100_runtime(device=device, dtype=dtype, seed=seed)
    all_rows = split["train"] + split["valid"] + split["test"]
    kc_vocab = sorted({str(kc) for r in all_rows for kc in r["kc_ids"]})
    item_vocab = sorted({str(r["item_id"]) for r in all_rows})
    kc_to_idx = {kc: i for i, kc in enumerate(kc_vocab)}
    item_to_idx = {it: i for i, it in enumerate(item_vocab)}

    if mode == "smoke" or not TORCH_AVAILABLE:
        reason = "smoke_mode_stdlib_only" if mode == "smoke" else "torch_not_installed"
        skipped = {}
        for name in ("DKT", "AKT", "FSRS-5"):
            skipped[name] = {
                "model": name,
                "model_version": f"offline-{name.lower()}@1",
                "offline_reference_only": True,
                "never_enters_production_engine": True,
                "status": "skipped",
                "skip_reason": reason,
                "train_data_hash": split["split_hash"],
                "metrics": None,
                "failed_runs": [],
            }
        return {
            "runtime": {k: v for k, v in runtime.items() if k != "amp_dtype"},
            "vocab_sizes": {"kcs": len(kc_vocab), "items": len(item_vocab)},
            "models": skipped,
        }

    train_seqs = _prepare_sequences(split["train"], kc_to_idx, item_to_idx)
    test_seqs = _prepare_sequences(split["test"], kc_to_idx, item_to_idx)

    models_to_run = [
        ("DKT", DKTModel(len(kc_vocab))),
        ("AKT", AKTModel(len(kc_vocab), len(item_vocab))),
        ("FSRS-5", FSRS5Model()),
    ]
    results: dict[str, Any] = {}
    for name, model in models_to_run:
        try:
            results[name] = _train_and_eval_torch_model(
                name,
                model,
                train_seqs,
                test_seqs,
                runtime,
                split_hash=split["split_hash"],
                epochs=epochs,
                batch_size=batch_size,
            )
        except Exception as exc:  # noqa: BLE001 - capture failed benchmark runs transparently (§7.2)
            results[name] = {
                "model": name,
                "model_version": f"offline-{name.lower()}@1",
                "offline_reference_only": True,
                "never_enters_production_engine": True,
                "status": "failed",
                "train_data_hash": split["split_hash"],
                "metrics": None,
                "failed_runs": [{"error_type": type(exc).__name__, "message": str(exc)}],
            }

    return {
        "runtime": {k: v for k, v in runtime.items() if k != "amp_dtype"},
        "vocab_sizes": {"kcs": len(kc_vocab), "items": len(item_vocab)},
        "models": results,
    }
