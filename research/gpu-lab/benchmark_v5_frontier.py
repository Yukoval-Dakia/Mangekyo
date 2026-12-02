#!/usr/bin/env python3
"""Industry Frontier Benchmark: Mangekyo cognition@5 vs cognition@4 (repaired) vs cognition@3
vs FSRS-5 (19p) vs FSRS-6 (21p) vs FSRS-7 (34p) vs DKT (LSTM) vs AKT (Transformer).

Evaluates two complementary regimes under strict student-disjoint forward splits:
  1. Regime A (Comprehensive Learning Environment):
     4 KLI profiles, multi-KC Soft-AND + IRT (a,b,g,s), assisted vs independent exposures,
     same-day Etude micro-practice, post-lapse recovery, heterogeneous learner gamma_i,
     and decoupled encompasses vs prereq_of DAG edges.
  2. Regime B (Pure Spaced-Repetition Flashcard Regime):
     Single-KC atomic recall with fractional-day same-day & long-term reviews, heterogeneous
     decay exponents, and FSRS-6/7 nonlinear lapse dynamics (no multi-KC IRT / no hints).

Strictly offline under research/gpu-lab/; calls the real production derivers
`executors/python-deriver/{cognition,cognition_v4,cognition_v5}.py` in a one-way direction.
"""
from __future__ import annotations

import argparse
import json
import math
import random
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
DERIVER_DIR = REPO_ROOT / "executors" / "python-deriver"
for p in (str(SCRIPT_DIR), str(DERIVER_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import cognition as cognition_v3  # noqa: E402
import cognition_v4  # noqa: E402
import cognition_v5  # noqa: E402
from calibrate_v5_priors import calibrate_kli_priors_torch, export_verified_prior_bundle  # noqa: E402
from baselines_torch import (  # noqa: E402
    TORCH_AVAILABLE,
    _prepare_fsrs5_kc_sequences,
    run_offline_baselines,
)


def compute_binary_metrics(y_true: list[float], y_pred: list[float], n_bins: int = 10) -> dict[str, float]:
    n = len(y_true)
    if n == 0:
        return {"count": 0, "brier": float("nan"), "log_loss": float("nan"), "auc": float("nan"), "ece": float("nan")}
    eps = 1e-7
    brier = 0.0
    ll = 0.0
    bins: list[list[tuple[float, float]]] = [[] for _ in range(n_bins)]
    pos, neg = [], []
    for y, p in zip(y_true, y_pred):
        pc = min(1.0 - eps, max(eps, float(p)))
        yf = min(1.0, max(0.0, float(y)))
        brier += (pc - yf) ** 2
        ll += -(yf * math.log(pc) + (1.0 - yf) * math.log(1.0 - pc))
        bins[min(n_bins - 1, int(pc * n_bins))].append((pc, yf))
        (pos if yf >= 0.5 else neg).append(pc)
    ece = sum((len(b) / n) * abs(sum(x for x, _ in b) / len(b) - sum(y for _, y in b) / len(b)) for b in bins if b)
    # Exact rank-based ROC-AUC
    if pos and neg:
        paired = sorted([(p, 1) for p in pos] + [(p, 0) for p in neg], key=lambda t: t[0])
        rank_sum = 0.0
        i = 0
        while i < len(paired):
            j = i
            while j < len(paired) and paired[j][0] == paired[i][0]:
                j += 1
            avg_rank = 0.5 * (i + 1 + j)
            pos_in_tie = sum(1 for k in range(i, j) if paired[k][1] == 1)
            rank_sum += pos_in_tie * avg_rank
            i = j
        auc = (rank_sum - len(pos) * (len(pos) + 1) / 2.0) / (len(pos) * len(neg))
    else:
        auc = 0.5
    return {"count": n, "brier": round(brier / n, 6), "log_loss": round(ll / n, 6), "auc": round(auc, 6), "ece": round(ece, 6)}
from dataset_splits import KLI_PROFILES, assert_no_temporal_or_student_leakage, build_forward_splits  # noqa: E402

if TORCH_AVAILABLE:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F


FSRS6_DEFAULT_WEIGHTS = [
    0.212, 1.2931, 2.3065, 8.2956,
    6.4133, 0.8334, 3.0194, 0.001,
    1.8722, 0.1666, 0.796,
    1.4835, 0.0614, 0.2629, 1.6483,
    0.6014, 1.8729,
    0.5425, 0.0912, 0.0658,
    0.1542,  # w20: trainable power-law shape exponent
]


def _sigmoid(x: float) -> float:
    if x >= 0.0:
        return 1.0 / (1.0 + math.exp(-min(x, 40.0)))
    z = math.exp(max(x, -40.0))
    return z / (1.0 + z)


def _iso(ts_s: float) -> str:
    return datetime.fromtimestamp(ts_s, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def generate_comprehensive_cohort(
    seed: int = 20260402,
    n_students: int = 90,
    events_per_student: int = 90,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Generate a realistic comprehensive learning environment cohort with all 4 KLI forms,
    multi-KC Soft-AND + IRT (a,b,g,s), same-day Etude, long-interval lapses, heterogeneous
    learner forgetting shape gamma_i, assisted exposures, and decoupled encompasses vs prereq_of.
    """
    rng = random.Random(seed)
    n_concepts = 20
    nodes = []
    for idx in range(n_concepts):
        kli = KLI_PROFILES[idx % 4]
        layer = idx // 5
        nodes.append({
            "kc_id": f"kc_{idx:02d}",
            "kli_profile": kli,
            "layer": layer,
            "study_stage": "learned" if layer == 0 else "current",
        })

    edges = []
    encompasses_of: dict[str, list[tuple[str, float]]] = defaultdict(list)
    prereq_of: dict[str, list[tuple[str, float]]] = defaultdict(list)
    confuses_of: dict[str, list[tuple[str, float]]] = defaultdict(list)

    for node in nodes:
        if node["layer"] == 0:
            continue
        earlier = [n["kc_id"] for n in nodes if n["layer"] < node["layer"]]
        chosen = rng.sample(earlier, k=min(2, len(earlier)))
        for idx_p, parent in enumerate(chosen):
            w = round(rng.uniform(0.35, 0.70), 4)
            edges.append({
                "from_kc_id": parent,
                "to_kc_id": node["kc_id"],
                "kind": "prereq_of",
                "weight": w,
                "verified": True,
                "ref": {"id": f"edge-pre-{parent}-{node['kc_id']}", "rev": 1},
            })
            prereq_of[node["kc_id"]].append((parent, w))
            # Only ~50% of higher-layer nodes truly encompass one child skill (Skycak Law #1!)
            if idx_p == 0 and (int(node["kc_id"].split("_")[1]) % 2 == 0):
                ew = round(rng.uniform(0.45, 0.80), 4)
                edges.append({
                    "from_kc_id": node["kc_id"],
                    "to_kc_id": parent,
                    "kind": "encompasses",
                    "weight": ew,
                    "verified": True,
                    "ref": {"id": f"edge-enc-{node['kc_id']}-{parent}", "rev": 1},
                })
                encompasses_of[node["kc_id"]].append((parent, ew))

    for i in range(0, n_concepts - 1, 4):
        u, v = f"kc_{i:02d}", f"kc_{i+1:02d}"
        cw = round(rng.uniform(0.20, 0.38), 4)
        edges.append({
            "from_kc_id": u,
            "to_kc_id": v,
            "kind": "confuses_with",
            "weight": cw,
            "verified": True,
            "ref": {"id": f"edge-conf-{u}-{v}", "rev": 1},
        })
        confuses_of[u].append((v, cw))
        confuses_of[v].append((u, cw))

    # Build item bank with realistic IRT (a, b, g, s) & 35% multi-KC Soft-AND items
    items = []
    for i in range(80):
        is_multi = (i % 3 == 0)
        if is_multi:
            k = rng.choice([2, 3])
            picked = rng.sample([n["kc_id"] for n in nodes], k=k)
            rw = [rng.uniform(0.3, 1.0) for _ in picked]
            sw = sum(rw)
            kc_links = [(kc, round(w / sw, 4)) for kc, w in zip(picked, rw)]
        else:
            kc = nodes[i % n_concepts]["kc_id"]
            kc_links = [(kc, 1.0)]
        items.append({
            "item_id": f"item_{i:03d}",
            "kc_links": kc_links,
            "a": round(rng.uniform(0.85, 2.1), 4),
            "b": round(rng.uniform(-1.6, 1.6), 4),
            "g": round(rng.uniform(0.02, 0.20), 4),
            "s": round(rng.uniform(0.02, 0.12), 4),
            "novelty": rng.choice(["same", "isomorphic", "transfer"]),
            "interaction": "conjunctive" if is_multi else "conjunctive",
        })

    base_ts = 1_735_689_600.0  # 2025-01-01T00:00:00Z
    true_kli = {
        "memory_discrimination": {"mu": -0.15, "tau": 0.90, "kappa": 1.15, "gamma": 0.42, "psi": 1.25},
        "procedural_fluency": {"mu": 0.05, "tau": 0.95, "kappa": 1.90, "gamma": 0.28, "psi": 1.10},
        "principle_intuition": {"mu": 0.20, "tau": 1.00, "kappa": 3.20, "gamma": 0.16, "psi": 0.95},
        "open_construction": {"mu": -0.05, "tau": 0.95, "kappa": 2.40, "gamma": 0.22, "psi": 1.00},
    }

    rows: list[dict[str, Any]] = []
    ev_seq = 0
    for s_idx in range(n_students):
        sid = f"stu_{s_idx:03d}"
        # Heterogeneous learner forgetting speed & shape (steep cliff vs flat tail!)
        stu_kappa_mult = math.exp(rng.gauss(0.0, 0.30))
        stu_gamma_mult = math.exp(rng.choice([-0.38, -0.15, 0.0, 0.22, 0.42]) + rng.gauss(0.0, 0.08))
        stu_ability_shift = rng.gauss(0.0, 0.65)
        stu_slip_shift = rng.uniform(-0.02, 0.04)

        theta: dict[str, float] = {}
        for n in nodes:
            kc = n["kc_id"]
            p = true_kli[n["kli_profile"]]
            parent_boost = 0.35 * sum(w * theta[pr] for pr, w in prereq_of.get(kc, ()) if pr in theta)
            theta[kc] = max(-3.5, min(3.5, p["mu"] + stu_ability_shift + parent_boost + rng.gauss(0.0, p["tau"] * 0.7)))

        s_long = {n["kc_id"]: 2.2 for n in nodes}
        s_short = {n["kc_id"]: 0.12 for n in nodes}
        t_eff: dict[str, float] = {}
        last_raw: dict[str, float] = {}
        lapsed_kcs: set[str] = set()
        kli_map = {n["kc_id"]: n["kli_profile"] for n in nodes}

        cur_day = 0.0
        for step in range(events_per_student):
            # Mix same-day Etude bursts (30%), normal 1-4d spacing (45%), and long gaps 7-35d (25%)
            mode_r = rng.random()
            if mode_r < 0.30:
                cur_day += rng.uniform(0.02, 0.30)
            elif mode_r < 0.75:
                cur_day += rng.uniform(0.8, 4.5)
            else:
                cur_day += rng.uniform(7.0, 32.0)

            item = rng.choice(items)
            # 12% assisted exposures (hints/solution seen) to test zero assisted contamination
            help_level = "hinted" if rng.random() < 0.08 else ("solution_seen" if rng.random() < 0.04 else "independent")

            # Compute true generative probability under anchored dual-track + IRT Soft-AND
            q_val = 1.0
            r_map: dict[str, float] = {}
            dt_map: dict[str, float | None] = {}
            for kc, w in item["kc_links"]:
                p = true_kli[kli_map[kc]]
                gm = max(0.09, min(0.75, p["gamma"] * stu_gamma_mult))
                kp = p["kappa"] * stu_kappa_mult
                prev_r = last_raw.get(kc)
                if prev_r is None:
                    r_mix = 1.0
                    dt_raw = None
                else:
                    dt_raw = max(0.0, cur_day - prev_r)
                    dt_eff = max(0.0, cur_day - t_eff.get(kc, prev_r))
                    interf = sum(
                        cw * (1.0 - cognition_v5.anchored_long_retention(
                            max(0.0, cur_day - t_eff.get(nb, last_raw[nb])), s_long[nb],
                            true_kli[kli_map[nb]]["kappa"] * stu_kappa_mult,
                            max(0.09, min(0.75, true_kli[kli_map[nb]]["gamma"] * stu_gamma_mult)),
                        ))
                        for nb, cw in confuses_of.get(kc, ()) if nb in last_raw
                    )
                    r_mix, _, _ = cognition_v5.dual_track_retention(dt_eff, dt_raw, s_long[kc], s_short[kc], kp, gm, interf)
                r_map[kc] = r_mix
                dt_map[kc] = dt_raw
                th_eff = theta[kc] + p["psi"] * math.log(max(1e-6, r_mix))
                q_val *= (_sigmoid(item["a"] * (th_eff - item["b"])) ** w)

            s_eff = max(0.01, min(0.25, item["s"] + stu_slip_shift))
            p_true = max(1e-4, min(1.0 - 1e-4, item["g"] + (1.0 - item["g"] - s_eff) * q_val))
            # Assisted attempts have higher observed success but MUST NOT pollute independent mastery
            p_obs = min(0.96, p_true + 0.30) if help_level != "independent" else p_true
            y = 1.0 if rng.random() < p_obs else 0.0
            conf = round(rng.uniform(0.15, 0.32), 2) if (y == 1.0 and p_true < 0.35 and rng.random() < 0.65) else round(rng.uniform(0.55, 0.95), 2)
            primary_kc = item["kc_links"][0][0]
            dt_primary = dt_map[primary_kc]
            was_post_lapse = any(kc in lapsed_kcs for kc, _ in item["kc_links"])

            ev_seq += 1
            rows.append({
                "event_id": f"ev_{ev_seq:06d}",
                "student_id": sid,
                "dataset": "comprehensive_env",
                "timestamp_s": base_ts + cur_day * 86400.0,
                "sequence_order": step,
                "kc_id": primary_kc,
                "kc_ids": [kc for kc, _ in item["kc_links"]],
                "kc_weights": [w for _, w in item["kc_links"]],
                "kli_profile": kli_map[primary_kc],
                "item_id": item["item_id"],
                "item_model": {"a": item["a"], "b": item["b"], "g": item["g"], "s": item["s"]},
                "novelty": item["novelty"],
                "help_level": help_level,
                "outcome": "correct" if y >= 0.5 else "incorrect",
                "score": y,
                "confidence": conf,
                "has_witness": True,
                "delta_t_days": 0.0 if dt_primary is None else round(dt_primary, 6),
                "is_same_day": dt_primary is not None and dt_primary < 0.5,
                "is_long_or_post_lapse": (dt_primary is not None and dt_primary >= 7.0) or was_post_lapse,
                "is_multi_kc": len(item["kc_links"]) >= 2,
                "p_true": round(p_true, 6),
            })

            # Only independent attempts update true latent memory dynamics + causal FIRe
            if help_level == "independent":
                w_nov = {"same": 0.55, "isomorphic": 0.85, "transfer": 1.0}[item["novelty"]]
                w_conf = 0.35 if (conf <= 0.35 and y >= 0.5) else 1.0
                for kc, w in item["kc_links"]:
                    p = true_kli[kli_map[kc]]
                    d_tilde = _sigmoid(-(theta[kc] - p["mu"]))
                    s_long[kc], s_short[kc] = cognition_v5._stability_transition(
                        s_long[kc], s_short[kc], dt_map[kc], r_map[kc], y, w_nov * w_conf, 1.0, w, 1.35, d_tilde
                    )
                    last_raw[kc] = cur_day
                    t_eff[kc] = cur_day
                    if y < 0.5:
                        lapsed_kcs.add(kc)
                    else:
                        theta[kc] = min(3.5, theta[kc] + 0.05 * w)
                        # True causal FIRe credit along encompasses edges ONLY
                        if kc in encompasses_of:
                            for sub_p, ew in encompasses_of[kc]:
                                if sub_p in t_eff and theta[sub_p] > -0.5:
                                    dt_p = max(0.0, cur_day - t_eff[sub_p])
                                    rp = cognition_v5.anchored_long_retention(
                                        dt_p, s_long[sub_p],
                                        true_kli[kli_map[sub_p]]["kappa"] * stu_kappa_mult,
                                        max(0.09, min(0.75, true_kli[kli_map[sub_p]]["gamma"] * stu_gamma_mult)),
                                    )
                                    disc = min(1.15, (1.0 - rp) / 0.15)
                                    cf = min(0.75, 0.70 * ew * disc * w)
                                    s_long[sub_p] = min(365.0, s_long[sub_p] * (1.0 + cf * 0.45 * (1.0 - rp)))
                                    t_eff[sub_p] = t_eff[sub_p] + cf * dt_p

    graph = {"nodes": nodes, "edges": edges}
    return rows, graph


def generate_flashcard_cohort(
    seed: int = 20260403,
    n_students: int = 90,
    events_per_student: int = 90,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Generate a pure spaced-repetition flashcard cohort (Anki / FSRS-6/7 native regime):
    atomic single-KC cards, uniform item difficulty, fractional-day same-day & long-term
    reviews, FSRS-6 anchored power-law forgetting with heterogeneous user w20, zero hints.
    """
    rng = random.Random(seed)
    n_cards = 20
    nodes = [{"kc_id": f"card_{i:02d}", "kli_profile": "memory_discrimination", "layer": 0, "study_stage": "current"} for i in range(n_cards)]
    base_ts = 1_735_689_600.0
    rows: list[dict[str, Any]] = []
    ev_seq = 0

    for s_idx in range(n_students):
        sid = f"fc_{s_idx:03d}"
        w20 = rng.choice([0.12, 0.18, 0.28, 0.42])
        fac = (0.9 ** (-1.0 / w20)) - 1.0
        s_state = {f"card_{i:02d}": rng.uniform(1.5, 3.5) for i in range(n_cards)}
        d_state = {f"card_{i:02d}": rng.uniform(3.5, 7.5) for i in range(n_cards)}
        last_t: dict[str, float] = {}
        cur_day = 0.0
        for step in range(events_per_student):
            cur_day += rng.uniform(0.03, 0.25) if rng.random() < 0.25 else rng.uniform(0.8, 12.0)
            cid = f"card_{rng.randrange(n_cards):02d}"
            prev = last_t.get(cid)
            if prev is None:
                dt = 0.0
                r_t = 0.72
            else:
                dt = max(0.0, cur_day - prev)
                r_t = max(1e-4, min(1.0 - 1e-4, (1.0 + fac * dt / max(0.1, s_state[cid])) ** (-w20)))
            y = 1.0 if rng.random() < r_t else 0.0
            ev_seq += 1
            rows.append({
                "event_id": f"fcev_{ev_seq:06d}",
                "student_id": sid,
                "dataset": "pure_flashcard_fsrs",
                "timestamp_s": base_ts + cur_day * 86400.0,
                "sequence_order": step,
                "kc_id": cid,
                "kc_ids": [cid],
                "kc_weights": [1.0],
                "kli_profile": "memory_discrimination",
                "item_id": cid,
                "item_model": {"a": 1.15, "b": 0.0, "g": 0.02, "s": 0.02},
                "novelty": "same",
                "help_level": "independent",
                "outcome": "correct" if y >= 0.5 else "incorrect",
                "score": y,
                "confidence": 0.8,
                "has_witness": True,
                "delta_t_days": round(dt, 6),
                "is_same_day": prev is not None and dt < 0.5,
                "is_long_or_post_lapse": prev is not None and dt >= 7.0,
                "is_multi_kc": False,
                "p_true": round(r_t, 6),
            })
            # FSRS-6 ground-truth transition
            if prev is not None:
                if dt < 0.5:
                    g_val = 3.0 if y >= 0.5 else 1.0
                    s_state[cid] = max(0.1, min(365.0, s_state[cid] * math.exp(0.54 * (g_val - 3.0 + 0.09) * (s_state[cid] ** -0.066))))
                elif y >= 0.5:
                    inc = math.exp(1.87) * (11.0 - d_state[cid]) * (s_state[cid] ** -0.167) * (math.exp(0.80 * (1.0 - r_t)) - 1.0)
                    s_state[cid] = min(365.0, s_state[cid] * (1.0 + max(0.0, inc)))
                else:
                    s_f = 1.48 * (d_state[cid] ** -0.061) * (((s_state[cid] + 1.0) ** 0.263) - 1.0) * math.exp(1.65 * (1.0 - r_t))
                    s_state[cid] = max(0.1, min(s_state[cid], s_f))
            last_t[cid] = cur_day

    return rows, {"nodes": nodes, "edges": []}


def _to_slice_event(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "ref": row["event_id"],
        "rev": 1,
        "fact_ref": {"id": row["event_id"], "rev": 1},
        "kind": "attempt",
        "occurred_at": _iso(row["timestamp_s"]),
        "concept_ids": list(row["kc_ids"]),
        "item_id": row["item_id"],
        "item_model": {**row["item_model"], "source": "calibrated"},
        "item_novelty": row["novelty"],
        "outcome": row["outcome"],
        "score": row["score"],
        "score_norm": row["score"],
        "help_level": row["help_level"],
        "confidence": row["confidence"],
        "criteria": [
            {
                "criterion_id": f"crit-{row['item_id']}",
                "outcome": row["outcome"],
                "maximum": 1.0,
                "earned": row["score"],
                "score_norm": row["score"],
                "help_level": row["help_level"],
                "interaction": "conjunctive",
                "attribution_status": "criterion",
                "kc_links": [
                    {"kc_id": kc, "weight": w, "role": "target", "source": "authored"}
                    for kc, w in zip(row["kc_ids"], row["kc_weights"])
                ],
            }
        ],
    }


def evaluate_mangekyo_deriver(
    name: str,
    deriver_mod: Any,
    test_rows: list[dict[str, Any]],
    graph: dict[str, Any],
    max_students: int = 24,
    prior_bundle_path: Path | None = None,
    use_exact_gh: bool = False,
) -> dict[str, Any]:
    """Run real production cognition_v3 / v4 / v5 sequentially (strict prequential 1-step ahead)."""
    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in test_rows:
        by_student[r["student_id"]].append(r)

    chosen_sids = sorted(by_student)[:max_students]
    y_true: list[float] = []
    y_pred: list[float] = []
    strata: dict[str, tuple[list[float], list[float]]] = {
        "cold_start": ([], []),
        "same_day": ([], []),
        "long_or_post_lapse": ([], []),
        "multi_kc": ([], []),
    }
    latencies_ms: list[float] = []
    hard_gates = {"assisted_contamination": 0, "tristate_mislabel": 0, "f37_drift": 0, "missing_witness": 0}

    for sid in chosen_sids:
        seq = sorted(by_student[sid], key=lambda r: (r["timestamp_s"], r["sequence_order"], r["event_id"]))
        history_events: list[dict[str, Any]] = []
        indep_seen = 0

        for idx, row in enumerate(seq):
            # Re-derive at current timestamp before seeing outcome (strict causal prequential!)
            if row["help_level"] == "independent" and history_events:
                sl = {
                    "schema_version": "CanonicalEvidenceSlice@v1",
                    "clock_watermark": str(idx),
                    "as_of_at": _iso(row["timestamp_s"]),
                    "authorization": {"purpose": "teaching", "mode": "pinned", "verified": True},
                    "concept_graph": graph,
                    "events": history_events,
                    "omissions": [],
                    "constraints": {},
                    "candidate_pool": [],
                }
                t0 = time.perf_counter()
                if name == "cognition@3":
                    res = deriver_mod.derive(sl)
                    post = None
                elif use_exact_gh and hasattr(deriver_mod, "derive_with_posterior"):
                    res, post = deriver_mod.derive_with_posterior(sl, prior_bundle_path=prior_bundle_path)
                else:
                    res = deriver_mod.derive(sl, prior_bundle_path=prior_bundle_path)
                    post = None
                latencies_ms.append((time.perf_counter() - t0) * 1000.0)

                # Predict item probability from belief_v2 (or exact posterior for v5 exact-GH)
                if name == "cognition@3":
                    sv_map = {r["concept_id"]: r["r_now"] for r in res.get("state_vector", []) if r.get("state") == "known"}
                    ps = [sv_map.get(kc, 0.5) for kc in row["kc_ids"]]
                    pred = 1.0
                    for p_c, w in zip(ps, row["kc_weights"]):
                        pred *= max(1e-4, min(1.0 - 1e-4, p_c)) ** w
                else:
                    # Safety gate check: no observed belief without independent evidence
                    for b in res.get("beliefs_v2", []):
                        if b["state"] == "observed" and not b.get("evidence_refs"):
                            hard_gates["missing_witness"] += 1
                    if post is not None:
                        pred = deriver_mod.predict_item_probability(
                            post,
                            row["item_model"],
                            list(zip(row["kc_ids"], row["kc_weights"])),
                            item_key=row["item_id"],
                        )
                    else:
                        b_map = {b["kc_id"]: b for b in res.get("beliefs_v2", [])}
                        im = row["item_model"]
                        q_prod = 1.0
                        for kc, w in zip(row["kc_ids"], row["kc_weights"]):
                            b = b_map.get(kc)
                            p_kc = b["probability"] if (b and b["state"] in ("observed", "prior_belief")) else 0.5
                            # Invert default read_irt (g=0.05, s=0.05, a=1.15) cleanly without double-counting g/s
                            q_def = max(0.01, min(0.99, (p_kc - 0.05) / 0.90))
                            th_est = math.log(q_def / (1.0 - q_def)) / 1.15
                            q_prod *= (_sigmoid(im["a"] * (th_est - im["b"])) ** w)
                        pred = max(1e-4, min(1.0 - 1e-4, im["g"] + (1.0 - im["g"] - im["s"]) * q_prod))

                y_val = float(row["score"])
                y_true.append(y_val)
                y_pred.append(pred)
                if indep_seen < 30:
                    strata["cold_start"][0].append(y_val)
                    strata["cold_start"][1].append(pred)
                if row["is_same_day"]:
                    strata["same_day"][0].append(y_val)
                    strata["same_day"][1].append(pred)
                if row["is_long_or_post_lapse"]:
                    strata["long_or_post_lapse"][0].append(y_val)
                    strata["long_or_post_lapse"][1].append(pred)
                if row["is_multi_kc"]:
                    strata["multi_kc"][0].append(y_val)
                    strata["multi_kc"][1].append(pred)

            history_events.append(_to_slice_event(row))
            if row["help_level"] == "independent":
                indep_seen += 1

    # Assisted contamination probe on one student: adding a hinted attempt must leave observed probabilities identical
    if name != "cognition@3" and chosen_sids:
        seq0 = sorted(by_student[chosen_sids[0]], key=lambda r: (r["timestamp_s"], r["sequence_order"]))[:25]
        indep_only = [_to_slice_event(r) for r in seq0 if r["help_level"] == "independent"]
        with_assisted = indep_only + [{
            **_to_slice_event(seq0[-1]),
            "ref": "assist-probe",
            "rev": 1,
            "fact_ref": {"id": "assist-probe", "rev": 1},
            "help_level": "solution_seen",
            "outcome": "correct",
            "score": 1.0,
            "criteria": [{**_to_slice_event(seq0[-1])["criteria"][0], "help_level": "solution_seen", "outcome": "correct", "score": 1.0}],
        }]
        base_sl = {
            "schema_version": "CanonicalEvidenceSlice@v1", "clock_watermark": "99",
            "as_of_at": _iso(seq0[-1]["timestamp_s"] + 3600.0),
            "authorization": {"purpose": "teaching", "mode": "pinned", "verified": True},
            "concept_graph": graph, "omissions": [], "constraints": {}, "candidate_pool": [],
        }
        r_a = deriver_mod.derive({**base_sl, "events": indep_only}, prior_bundle_path=prior_bundle_path)
        r_b = deriver_mod.derive({**base_sl, "events": with_assisted}, prior_bundle_path=prior_bundle_path)
        p_a = {b["kc_id"]: b.get("probability") for b in r_a["beliefs_v2"] if b["state"] == "observed"}
        p_b = {b["kc_id"]: b.get("probability") for b in r_b["beliefs_v2"] if b["state"] == "observed"}
        if p_a != p_b:
            hard_gates["assisted_contamination"] += 1

    lat_sorted = sorted(latencies_ms)
    p95 = lat_sorted[int(0.95 * len(lat_sorted))] if lat_sorted else 0.0
    mean_ms = sum(latencies_ms) / len(latencies_ms) if latencies_ms else 0.0

    return {
        "model": name,
        "overall": compute_binary_metrics(y_true, y_pred),
        "strata": {k: compute_binary_metrics(yt, yp) for k, (yt, yp) in strata.items() if yt},
        "latency_mean_ms": round(mean_ms, 3),
        "latency_p95_ms": round(p95, 3),
        "vram_mb": 0.0,
        "hard_gates": hard_gates,
    }


def evaluate_torch_frontiers(
    split: dict[str, Any],
    epochs: int = 12,
    seed: int = 42,
) -> list[dict[str, Any]]:
    """Train & evaluate real PyTorch DKT, AKT, FSRS-5 (19p), FSRS-6 (21p), and FSRS-7 (34p)."""
    if not TORCH_AVAILABLE:
        return []

    torch.manual_seed(seed)
    train_rows = split["train"]
    test_rows = split["test"]
    row_by_id = {r["event_id"]: r for r in test_rows}
    results = []

    def score_pred_map(m_name: str, pred_map: dict[str, float], train_s: float) -> dict[str, Any]:
        yt, yp = [], []
        strata: dict[str, tuple[list[float], list[float]]] = {"same_day": ([], []), "long_or_post_lapse": ([], []), "multi_kc": ([], [])}
        for ev_id, p in pred_map.items():
            raw = row_by_id.get(ev_id)
            if not raw or raw["help_level"] != "independent":
                continue
            y = float(raw["score"])
            yt.append(y); yp.append(float(p))
            if raw["is_same_day"]:
                strata["same_day"][0].append(y); strata["same_day"][1].append(float(p))
            if raw["is_long_or_post_lapse"]:
                strata["long_or_post_lapse"][0].append(y); strata["long_or_post_lapse"][1].append(float(p))
            if raw["is_multi_kc"]:
                strata["multi_kc"][0].append(y); strata["multi_kc"][1].append(float(p))
        return {
            "model": m_name,
            "train_s": round(train_s, 2),
            "overall": compute_binary_metrics(yt, yp),
            "strata": {k: compute_binary_metrics(a, b) for k, (a, b) in strata.items() if a},
        }

    # 1. Official repo PyTorch DKT, AKT, FSRS-5
    t0 = time.perf_counter()
    base_res = run_offline_baselines(split, mode="full", device="cpu", dtype="fp32", seed=seed, epochs=epochs, batch_size=64)
    tot_s = time.perf_counter() - t0
    for key, label in [("DKT", "DKT (LSTM)"), ("AKT", "AKT (Transformer)"), ("FSRS-5", "FSRS-5 (19p)")]:
        entry = base_res.get("models", {}).get(key, {})
        preds = entry.get("predictions_by_event") or {}
        if preds:
            results.append(score_pred_map(label, preds, tot_s / 3.0))

    class FSRS6Model(nn.Module):
        """Differentiable FSRS-6 (21 params): trainable w20 shape + orthogonal anchor + S^-w19 same-day."""
        def __init__(self) -> None:
            super().__init__()
            self.w = nn.Parameter(torch.tensor(FSRS6_DEFAULT_WEIGHTS, dtype=torch.float32))
            self.init_logit = nn.Parameter(torch.tensor(0.0, dtype=torch.float32))

        def forward(self, dts: torch.Tensor, grades: torch.Tensor, valid_mask: torch.Tensor) -> torch.Tensor:
            bsz, seq_len = dts.shape
            w = self.w
            s0_table = w[:4].clamp(0.05, 100.0)
            w4, w5, w6, w7 = w[4].clamp(1.0, 10.0), w[5].clamp(0.01, 3.0), w[6].clamp(0.01, 5.0), w[7].clamp(0.0, 0.5)
            w8, w9, w10 = w[8].clamp(-2.0, 4.0), w[9].clamp(0.0, 1.0), w[10].clamp(0.01, 5.0)
            w11, w12, w13, w14 = w[11].clamp(0.05, 10.0), w[12].clamp(0.0, 2.0), w[13].clamp(0.0, 1.0), w[14].clamp(0.0, 5.0)
            w17, w18, w19 = w[17].clamp(0.0, 2.0), w[18].clamp(0.0, 2.0), w[19].clamp(0.0, 1.0)
            w20 = w[20].clamp(0.10, 0.80)
            factor = torch.pow(torch.tensor(0.9, device=dts.device), -1.0 / w20) - 1.0
            d0_easy = (w4 - torch.exp(w5 * 3.0) + 1.0).clamp(1.0, 10.0)

            s = torch.ones(bsz, device=dts.device)
            d = torch.full((bsz,), 5.0, device=dts.device)
            init = torch.zeros(bsz, device=dts.device, dtype=torch.bool)
            logits = []
            for t in range(seq_len):
                dt_t = dts[:, t].float().clamp(min=0.0)
                g_t = grades[:, t].clamp(1, 4)
                g_f = g_t.float()
                act = valid_mask[:, t]
                r_t = torch.pow(1.0 + factor * dt_t / s.clamp(min=0.05), -w20).clamp(1e-5, 1.0 - 1e-5)
                logits.append(torch.where(init, torch.logit(r_t), self.init_logit.expand(bsz)))

                s_init = s0_table[g_t - 1]
                d_init = (w4 - torch.exp(w5 * (g_f - 1.0)) + 1.0).clamp(1.0, 10.0)
                d_lin = d - w6 * (g_f - 3.0) * ((10.0 - d) / 9.0)
                d_upd = (w7 * d0_easy + (1.0 - w7) * d_lin).clamp(1.0, 10.0)
                s_same = (s * torch.exp(w17 * (g_f - 3.0 + w18) * torch.pow(s.clamp(min=0.05), -w19))).clamp(0.05, 36500.0)
                inc = torch.exp(w8) * (11.0 - d) * torch.pow(s.clamp(min=0.05), -w9) * (torch.exp(w10 * (1.0 - r_t)) - 1.0)
                s_rec = (s * (1.0 + inc.clamp(min=0.0))).clamp(0.05, 36500.0)
                s_f = torch.minimum(
                    s, w11 * torch.pow(d.clamp(min=1.0), -w12) * (torch.pow(s.clamp(min=0.05) + 1.0, w13) - 1.0) * torch.exp(w14 * (1.0 - r_t))
                ).clamp(0.05, 36500.0)
                s_upd = torch.where(dt_t < 0.5, s_same, torch.where(g_t >= 2, s_rec, s_f))
                s = torch.where(act, torch.where(init, s_upd, s_init), s)
                d = torch.where(act, torch.where(init, d_upd, d_init), d)
                init = init | act
            return torch.stack(logits, dim=1)

    class FSRS7Model(nn.Module):
        """Differentiable FSRS-7 style dual-stability (S_long, S_short, D) fractional-day mixture."""
        def __init__(self) -> None:
            super().__init__()
            self.base = FSRS6Model()
            self.short_w = nn.Parameter(torch.tensor([0.12, 0.55, 0.20, 0.15, 0.35, 0.25, 0.0], dtype=torch.float32))

        def forward(self, dts: torch.Tensor, grades: torch.Tensor, valid_mask: torch.Tensor) -> torch.Tensor:
            bsz, seq_len = dts.shape
            w = self.base.w
            s0_table = w[:4].clamp(0.05, 100.0)
            w4, w5, w6, w7 = w[4].clamp(1.0, 10.0), w[5].clamp(0.01, 3.0), w[6].clamp(0.01, 5.0), w[7].clamp(0.0, 0.5)
            w8, w9, w10 = w[8].clamp(-2.0, 4.0), w[9].clamp(0.0, 1.0), w[10].clamp(0.01, 5.0)
            w11, w12, w13, w14 = w[11].clamp(0.05, 10.0), w[12].clamp(0.0, 2.0), w[13].clamp(0.0, 1.0), w[14].clamp(0.0, 5.0)
            w20 = w[20].clamp(0.10, 0.80)
            factor = torch.pow(torch.tensor(0.9, device=dts.device), -1.0 / w20) - 1.0
            d0_easy = (w4 - torch.exp(w5 * 3.0) + 1.0).clamp(1.0, 10.0)

            s_s0 = self.short_w[0].clamp(0.01, 1.0)
            eta1 = self.short_w[1].clamp(0.05, 2.0)
            eta2 = self.short_w[2].clamp(-0.5, 1.0)
            eta3 = self.short_w[3].clamp(0.0, 0.5)
            w_max = self.short_w[4].clamp(0.05, 0.65)
            tau_m = self.short_w[5].clamp(0.05, 2.0)
            d_rate = self.short_w[6].clamp(-0.3, 0.3)

            s_l = torch.ones(bsz, device=dts.device)
            s_s = s_s0.expand(bsz).clone()
            d = torch.full((bsz,), 5.0, device=dts.device)
            init = torch.zeros(bsz, device=dts.device, dtype=torch.bool)
            logits = []
            for t in range(seq_len):
                dt_t = dts[:, t].float().clamp(min=0.0)
                g_t = grades[:, t].clamp(1, 4)
                g_f = g_t.float()
                act = valid_mask[:, t]
                t_eff = dt_t * torch.exp(d_rate * (d - 5.0))
                r_l = torch.pow(1.0 + factor * t_eff / s_l.clamp(min=0.05), -w20).clamp(1e-5, 1.0 - 1e-5)
                r_s = torch.pow(1.0 + (19.0 / 81.0) * dt_t / s_s.clamp(min=0.005), -0.5).clamp(1e-5, 1.0 - 1e-5)
                om = (w_max * s_s) / (s_s + tau_m * s_l).clamp(min=1e-4)
                r_mix = ((1.0 - om) * r_l + om * r_s).clamp(1e-5, 1.0 - 1e-5)
                logits.append(torch.where(init, torch.logit(r_mix), self.base.init_logit.expand(bsz)))

                s_init = s0_table[g_t - 1]
                d_init = (w4 - torch.exp(w5 * (g_f - 1.0)) + 1.0).clamp(1.0, 10.0)
                d_lin = d - w6 * (g_f - 3.0) * ((10.0 - d) / 9.0)
                d_upd = (w7 * d0_easy + (1.0 - w7) * d_lin).clamp(1.0, 10.0)
                u = torch.where(g_t >= 2, torch.ones_like(g_f), -torch.ones_like(g_f))
                s_s_upd = (s_s * torch.exp(eta1 * (u + eta2) * torch.pow(s_s.clamp(min=0.005), -eta3))).clamp(0.005, 1.5)
                inc = torch.exp(w8) * (11.0 - d) * torch.pow(s_l.clamp(min=0.05), -w9) * (torch.exp(w10 * (1.0 - r_mix)) - 1.0)
                s_rec = (s_l * (1.0 + inc.clamp(min=0.0))).clamp(0.05, 36500.0)
                s_f = torch.minimum(
                    s_l, w11 * torch.pow(d.clamp(min=1.0), -w12) * (torch.pow(s_l.clamp(min=0.05) + 1.0, w13) - 1.0) * torch.exp(w14 * (1.0 - r_mix))
                ).clamp(0.05, 36500.0)
                s_l_same = torch.where(g_t >= 2, (s_l * 1.06).clamp(0.05, 36500.0), (s_l * 0.85).clamp(0.05, 36500.0))
                s_l_upd = torch.where(dt_t < 0.5, s_l_same, torch.where(g_t >= 2, s_rec, s_f))
                s_l = torch.where(act, torch.where(init, s_l_upd, s_init), s_l)
                s_s = torch.where(act, torch.where(init, s_s_upd, s_s0.expand(bsz)), s_s)
                d = torch.where(act, torch.where(init, d_upd, d_init), d)
                init = init | act
            return torch.stack(logits, dim=1)

    fsrs_train = _prepare_fsrs5_kc_sequences(train_rows)
    fsrs_test = _prepare_fsrs5_kc_sequences(test_rows)

    def collate_fsrs(batch: list[dict[str, Any]]) -> tuple[torch.Tensor, ...]:
        ml = max(len(s["dts"]) for s in batch)
        bsz = len(batch)
        dts = torch.zeros((bsz, ml), dtype=torch.float32)
        grades = torch.ones((bsz, ml), dtype=torch.long)
        ys = torch.zeros((bsz, ml), dtype=torch.float32)
        mask = torch.zeros((bsz, ml), dtype=torch.bool)
        for i, s in enumerate(batch):
            L = len(s["dts"])
            dts[i, :L] = torch.tensor(s["dts"], dtype=torch.float32)
            grades[i, :L] = torch.tensor(s["grades"], dtype=torch.long)
            ys[i, :L] = torch.tensor(s["targets"], dtype=torch.float32)
            mask[i, :L] = True
        return dts, grades, ys, mask

    for m_name, model in [("FSRS-6 (21p)", FSRS6Model()), ("FSRS-7 (34p-dual)", FSRS7Model())]:
        opt = torch.optim.Adam(model.parameters(), lr=3e-2)
        t0 = time.perf_counter()
        model.train()
        for _ in range(epochs):
            for i in range(0, len(fsrs_train), 128):
                dts, grades, ys, mask = collate_fsrs(fsrs_train[i:i+128])
                opt.zero_grad()
                logits = model(dts, grades, mask)
                loss = F.binary_cross_entropy_with_logits(logits[mask], ys[mask])
                loss.backward()
                opt.step()
        train_s = time.perf_counter() - t0

        model.eval()
        pred_map: dict[str, float] = {}
        with torch.no_grad():
            for i in range(0, len(fsrs_test), 128):
                chunk = fsrs_test[i:i+128]
                dts, grades, ys, mask = collate_fsrs(chunk)
                probs = torch.sigmoid(model(dts, grades, mask)).tolist()
                for bi, seq in enumerate(chunk):
                    for ti, ev_id in enumerate(seq["event_ids"]):
                        if seq["eval_mask"][ti]:
                            pred_map[ev_id] = probs[bi][ti]
        results.append(score_pred_map(m_name, pred_map, train_s))
    return results


def run_regime(label: str, rows: list[dict[str, Any]], graph: dict[str, Any], epochs: int) -> dict[str, Any]:
    split = build_forward_splits(rows, seed=42)
    assert_no_temporal_or_student_leakage(split)
    test_rows = split["test"]
    out: dict[str, Any] = {
        "regime": label,
        "counts": {k: len(split[k]) for k in ("train", "valid", "test")},
        "models": [],
    }
    # Offline Route-1 ML prior calibration strictly on train/valid (zero test leakage!)
    cal_path: Path | None = None
    if TORCH_AVAILABLE:
        slug = "comprehensive" if "Comprehensive" in label else "flashcard"
        cal_kli = calibrate_kli_priors_torch(split["train"], split["valid"], epochs=25, lr=0.08, seed=42)
        cal_path = export_verified_prior_bundle(
            cal_kli,
            Path(f"/tmp/mangekyo-calibrated-prior-{slug}.json"),
            version=f"kli-population-v2-{slug}",
        )
        out["calibrated_priors"] = cal_kli
        out["models"].append(
            evaluate_mangekyo_deriver(
                "cognition@5 (ML-cal)",
                cognition_v5,
                test_rows,
                graph,
                prior_bundle_path=cal_path,
                use_exact_gh=True,
            )
        )
    out["models"].append(
        evaluate_mangekyo_deriver("cognition@5 (0-shot)", cognition_v5, test_rows, graph, use_exact_gh=True)
    )
    out["models"].append(evaluate_mangekyo_deriver("cognition@4 (repaired)", cognition_v4, test_rows, graph))
    out["models"].append(evaluate_mangekyo_deriver("cognition@3", cognition_v3, test_rows, graph))
    out["models"].extend(evaluate_torch_frontiers(split, epochs=epochs))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--students", type=int, default=90)
    ap.add_argument("--out", type=str, default="/tmp/mangekyo-v5-frontier-benchmark.json")
    args = ap.parse_args()

    comp_rows, comp_graph = generate_comprehensive_cohort(n_students=args.students, events_per_student=85)
    fc_rows, fc_graph = generate_flashcard_cohort(n_students=args.students, events_per_student=85)

    report = {
        "torch_available": TORCH_AVAILABLE,
        "mps_available": bool(TORCH_AVAILABLE and torch.backends.mps.is_available()),
        "regimes": [
            run_regime("Regime A: Comprehensive Learning Environment (IRT+Multi-KC+Hints+FIRe)", comp_rows, comp_graph, args.epochs),
            run_regime("Regime B: Pure Spaced-Repetition Flashcards (Anki/FSRS Native)", fc_rows, fc_graph, args.epochs),
        ],
    }
    Path(args.out).write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    for reg in report["regimes"]:
        print(f"\n==================== {reg['regime']} ====================")
        print(f"{'Model':<22} {'Brier↓':>8} {'LogLoss↓':>9} {'AUC↑':>7} {'ECE↓':>7} {'SameDayLL':>10} {'PostLapseLL':>12} {'MultiKCLL':>10} {'P95(ms)':>8}")
        print("-" * 100)
        for m in reg["models"]:
            ov = m["overall"]
            st = m.get("strata", {})
            sd = st.get("same_day", {}).get("log_loss", float("nan"))
            pl = st.get("long_or_post_lapse", {}).get("log_loss", float("nan"))
            mk = st.get("multi_kc", {}).get("log_loss", float("nan"))
            p95 = m.get("latency_p95_ms", 0.0)
            print(f"{m['model']:<22} {ov['brier']:>8.4f} {ov['log_loss']:>9.4f} {ov['auc']:>7.4f} {ov['ece']:>7.4f} {sd:>10.4f} {pl:>12.4f} {mk:>10.4f} {p95:>8.2f}")


if __name__ == "__main__":
    main()
