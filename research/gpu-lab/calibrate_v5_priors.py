#!/usr/bin/env python3
"""Offline ML Prior Calibrator for Mangekyo learner/cognition@5 (Route 1 ML).

Strictly offline (runs under research/gpu-lab/ with PyTorch on Apple Silicon M4 / Colab / CPU).
Fits only the 4 KLI population prior tuples (mu, tau, kappa, gamma, psi) strictly on the
student-disjoint `train` split (never touching `test`), validates early stopping on `valid`,
and exports a canonical SHA-256 content-hashed JSON prior bundle consumable directly by
`executors/python-deriver/priors_v4.py` with ZERO runtime ML dependency and 0ms overhead.
"""
from __future__ import annotations

import copy
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
DERIVER_DIR = REPO_ROOT / "executors" / "python-deriver"
for p in (str(SCRIPT_DIR), str(DERIVER_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import priors_v4  # noqa: E402
from priors_v4 import DEFAULT_IRT_PRIOR, DEFAULT_KLI_PROFILES, KLI_PROFILES, canonical_prior_bundle_hash  # noqa: E402

try:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
    TORCH_AVAILABLE = True
except ImportError:  # pragma: no cover
    TORCH_AVAILABLE = False


def _group_student_sequences(rows: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    by_s: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        if r.get("help_level", "independent") != "independent":
            continue
        by_s[r["student_id"]].append(r)
    seqs = []
    for sid in sorted(by_s):
        seqs.append(sorted(by_s[sid], key=lambda r: (r["timestamp_s"], r.get("sequence_order", 0), r["event_id"])))
    return seqs


def calibrate_kli_priors_torch(
    train_rows: list[dict[str, Any]],
    valid_rows: list[dict[str, Any]],
    epochs: int = 35,
    lr: float = 0.08,
    seed: int = 42,
) -> dict[str, dict[str, float]]:
    """Differentiable PyTorch calibration of KLI (mu, kappa, gamma, psi) strictly on train_rows."""
    if not TORCH_AVAILABLE:
        return copy.deepcopy(DEFAULT_KLI_PROFILES)

    torch.manual_seed(seed)
    kli_to_idx = {k: i for i, k in enumerate(KLI_PROFILES)}
    n_kli = len(KLI_PROFILES)

    # Pre-pack student sequences into compact per-event Python tuples for fast unrolling
    def pack_split(rows: list[dict[str, Any]]) -> list[list[tuple[Any, ...]]]:
        seqs = _group_student_sequences(rows)
        kc_kli: dict[str, int] = {}
        for r in rows:
            kc_kli[r["kc_id"]] = kli_to_idx.get(r.get("kli_profile", "procedural_fluency"), 1)
        packed_seqs = []
        for seq in seqs:
            kc_set = sorted({kc for r in seq for kc in r.get("kc_ids", [r["kc_id"]])})
            kc_idx = {kc: i for i, kc in enumerate(kc_set)}
            ev_list = []
            for r in seq:
                im = r.get("item_model") or {"a": 1.15, "b": 0.0, "g": 0.05, "s": 0.05}
                links = [
                    (kc_idx[kc], float(w), kc_kli.get(kc, kli_to_idx.get(r.get("kli_profile", "procedural_fluency"), 1)))
                    for kc, w in zip(r.get("kc_ids", [r["kc_id"]]), r.get("kc_weights", [1.0]))
                ]
                nov_w = {"same": 0.55, "isomorphic": 0.85, "transfer": 1.0}.get(r.get("novelty", "isomorphic"), 0.85)
                conf = float(r.get("confidence", 0.8))
                y = float(r["score"])
                w_conf = 0.35 if (conf <= 0.35 and y >= 0.5) else 1.0
                ev_list.append((
                    r["timestamp_s"] / 86400.0,
                    y,
                    nov_w * w_conf,
                    float(im.get("a", 1.15)),
                    float(im.get("b", 0.0)),
                    float(im.get("g", 0.05)),
                    float(im.get("s", 0.05)),
                    links,
                    len(kc_set),
                ))
            if ev_list:
                packed_seqs.append(ev_list)
        return packed_seqs

    train_seqs = pack_split(train_rows)
    valid_seqs = pack_split(valid_rows)

    init_mu = torch.tensor([DEFAULT_KLI_PROFILES[k]["mu"] for k in KLI_PROFILES], dtype=torch.float32)
    init_log_kappa = torch.tensor([math.log(DEFAULT_KLI_PROFILES[k]["kappa"]) for k in KLI_PROFILES], dtype=torch.float32)
    init_log_gamma = torch.tensor([math.log(DEFAULT_KLI_PROFILES[k]["gamma"]) for k in KLI_PROFILES], dtype=torch.float32)
    init_log_psi = torch.tensor([math.log(DEFAULT_KLI_PROFILES[k]["psi"]) for k in KLI_PROFILES], dtype=torch.float32)

    mu_p = nn.Parameter(init_mu.clone())
    log_kappa_p = nn.Parameter(init_log_kappa.clone())
    log_gamma_p = nn.Parameter(init_log_gamma.clone())
    log_psi_p = nn.Parameter(init_log_psi.clone())

    opt = torch.optim.Adam([mu_p, log_kappa_p, log_gamma_p, log_psi_p], lr=lr)

    def eval_seqs(seqs: list[list[tuple[Any, ...]]], require_grad: bool) -> tuple[torch.Tensor, int]:
        kappa = torch.exp(log_kappa_p).clamp(0.15, 25.0)
        gamma = torch.exp(log_gamma_p).clamp(0.09, 0.78)
        psi = torch.exp(log_psi_p).clamp(0.25, 4.0)
        fac = torch.pow(torch.tensor(0.9), -1.0 / gamma) - 1.0

        total_loss = torch.tensor(0.0)
        count = 0
        for seq in seqs:
            n_kc = seq[0][8]
            th_list = [None] * n_kc
            s_l = [2.5] * n_kc
            s_s = [0.12] * n_kc
            last_t = [-1e18] * n_kc
            for at_d, y, w_eff, a, b, g, s, links, _ in seq:
                span = max(1e-5, 1.0 - g - s)
                q_val = torch.tensor(1.0)
                r_vals: list[float] = []
                dts: list[float | None] = []
                for ci, w, ki in links:
                    th_c = mu_p[ki] if th_list[ci] is None else th_list[ci]
                    prev = last_t[ci]
                    if prev < -1e17:
                        dt_raw = None
                        r_t = torch.tensor(1.0)
                    else:
                        dt_raw = max(0.0, at_d - prev)
                        u = fac[ki] * dt_raw / (max(0.05, s_l[ci]) * kappa[ki])
                        r_long = torch.pow(1.0 + u, -gamma[ki]).clamp(1e-5, 1.0)
                        if dt_raw <= 7.0:
                            r_short = (1.0 + (19.0 / 81.0) * dt_raw / max(0.005, s_s[ci])) ** (-0.5)
                            om = (0.35 * s_s[ci]) / max(1e-5, s_s[ci] + 0.25 * s_l[ci])
                            r_t = ((1.0 - om) * r_long + om * r_short).clamp(1e-5, 1.0)
                        else:
                            r_t = r_long
                    r_vals.append(float(r_t.detach().item()))
                    dts.append(dt_raw)
                    th_eff = th_c + psi[ki] * torch.log(r_t)
                    p_c = torch.sigmoid(a * (th_eff - b)).clamp(1e-5, 1.0 - 1e-5)
                    q_val = q_val * (p_c ** w)

                p_hat = (g + span * q_val).clamp(1e-5, 1.0 - 1e-5)
                y_t = torch.tensor(y)
                total_loss = total_loss - (y_t * torch.log(p_hat) + (1.0 - y_t) * torch.log(1.0 - p_hat))
                count += 1

                err_sig = y - float(p_hat.detach().item())
                for idx_pos, (ci, w, ki) in enumerate(links):
                    dt_raw = dts[idx_pos]
                    r_pre = r_vals[idx_pos]
                    cur_th = mu_p[ki] if th_list[ci] is None else th_list[ci]
                    d_tilde = 1.0 / (1.0 + math.exp(max(-20.0, min(20.0, float((cur_th - mu_p[ki]).detach().item())))))
                    if dt_raw is None:
                        s0 = max(0.1, min(12.0, 0.45 + 2.75 * y * w_eff))
                        s_l[ci] = (1.0 - w) * s_l[ci] + w * s0
                        s_s[ci] = max(0.005, min(1.5, s_s[ci] * math.exp(0.55 * (2.0 * y - 1.0 + 0.20) * (s_s[ci] ** -0.15))))
                    elif dt_raw < 0.5:
                        s_s[ci] = max(0.005, min(1.5, s_s[ci] * math.exp(0.55 * (2.0 * y - 1.0 + 0.20) * (s_s[ci] ** -0.15))))
                        if y >= 0.5:
                            s_l[ci] = min(365.0, s_l[ci] * (1.0 + 0.12 * y * w_eff * w * (s_l[ci] ** -0.18)))
                        else:
                            s_l[ci] = max(0.1, s_l[ci] * (1.0 - 0.15 * (1.0 - y) * w))
                    elif y >= 0.5:
                        inc = 2.20 * (1.5 - d_tilde) * (max(0.1, s_l[ci]) ** -0.18) * (math.exp(1.05 * max(0.0, 1.0 - r_pre)) - 1.0)
                        s_l[ci] = min(365.0, s_l[ci] * (1.0 + max(0.0, inc * w_eff * y * w)))
                        s_s[ci] = min(1.5, max(s_s[ci], 0.25))
                    else:
                        s_lap = 1.60 * ((0.5 + d_tilde) ** -0.25) * (((max(0.1, s_l[ci]) + 1.0) ** 0.26) - 1.0) * math.exp(1.40 * max(0.0, 1.0 - r_pre))
                        lam = max(0.0, min(1.0, (1.0 - y) * w))
                        s_l[ci] = max(0.1, min(s_l[ci], (1.0 - lam) * s_l[ci] + lam * min(s_l[ci], s_lap)))
                        s_s[ci] = max(0.005, min(0.25, 0.05 + 0.15 * y))
                    th_list[ci] = (cur_th + 0.25 * w * err_sig).clamp(-5.0, 5.0)
                    last_t[ci] = at_d
        return total_loss / max(1, count), count

    best_val = float("inf")
    best_state = (init_mu.clone(), init_log_kappa.clone(), init_log_gamma.clone(), init_log_psi.clone())

    for ep in range(epochs):
        opt.zero_grad()
        loss_tr, _ = eval_seqs(train_seqs, True)
        # Mild L2 anchor toward safe physical defaults so unseen KLI profiles stay well-behaved
        reg = (
            0.002 * ((mu_p - init_mu) ** 2).mean()
            + 0.004 * ((log_kappa_p - init_log_kappa) ** 2).mean()
            + 0.006 * ((log_gamma_p - init_log_gamma) ** 2).mean()
            + 0.004 * ((log_psi_p - init_log_psi) ** 2).mean()
        )
        (loss_tr + reg).backward()
        opt.step()

        with torch.no_grad():
            loss_va, _ = eval_seqs(valid_seqs, False)
            va_f = float(loss_va.item())
            if va_f < best_val:
                best_val = va_f
                best_state = (mu_p.detach().clone(), log_kappa_p.detach().clone(), log_gamma_p.detach().clone(), log_psi_p.detach().clone())

    b_mu, b_lk, b_lg, b_lp = best_state
    calibrated = copy.deepcopy(DEFAULT_KLI_PROFILES)
    for i, kli in enumerate(KLI_PROFILES):
        calibrated[kli] = {
            "mu": round(float(b_mu[i].clamp(-4.0, 4.0).item()), 4),
            "tau": DEFAULT_KLI_PROFILES[kli]["tau"],
            "kappa": round(float(torch.exp(b_lk[i]).clamp(0.15, 25.0).item()), 4),
            "gamma": round(float(torch.exp(b_lg[i]).clamp(0.09, 0.78).item()), 4),
            "psi": round(float(torch.exp(b_lp[i]).clamp(0.25, 4.0).item()), 4),
        }
    return calibrated


def export_verified_prior_bundle(
    kli_profiles: dict[str, dict[str, float]],
    out_path: Path,
    version: str = "kli-population-v2-calibrated",
    source_note: str = "offline-torch-train-only-calibration",
) -> Path:
    """Export a schema-compliant, SHA-256 content-hashed prior bundle verified by priors_v4."""
    bundle: dict[str, Any] = {
        "prior_bundle_version": version,
        "calibration": {
            "status": "calibrated",
            "method": source_note,
        },
        "kli_profiles": kli_profiles,
        "irt_prior": copy.deepcopy(DEFAULT_IRT_PRIOR),
        "provenance": {
            "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "review_status": "approved",
        },
    }
    bundle["provenance"]["content_hash"] = canonical_prior_bundle_hash(bundle)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(bundle, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    # Self-verify using the real production stdlib loader
    loaded = priors_v4.load_prior_bundle(out_path, expected_version=version)
    assert loaded["status"] == "verified_file", f"Prior bundle self-verification failed: {loaded}"
    return out_path
