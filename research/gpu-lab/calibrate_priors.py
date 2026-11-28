"""Offline population prior calibration, fixed-grid hyperparameter sweep, and stratified Shadow PK.

100% pure Python standard library (zero torch/numpy/scipy/network dependencies).
Aligns with docs/design/dynamic-learning-environment-and-cognition-algorithm.md §3 & §7.1–7.2.

Boundary note (§7.4):
- This offline lab module may optionally load `executors/python-deriver/cognition.py` (and
  `cognition_v4.py` when present on `main`) in a strictly ONE-WAY direction so Shadow PK compares
  against the real production/shadow deriver rather than a drifted toy replica.
- `executors/python-deriver/` NEVER imports from `research/`.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import random
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from baselines_torch import evaluate_predictions
from dataset_splits import KLI_PROFILES, event_sort_key
from synthetic_students import NOVELTY_SHIFT, NOVELTY_WEIGHTS, sample_tier_label, sigmoid

DEFAULT_KLI_FALLBACK: dict[str, dict[str, float]] = {
    "memory_discrimination": {"mu": -0.1, "tau": 0.9, "kappa": 1.2, "gamma": 0.5, "psi": 1.1},
    "procedural_fluency": {"mu": 0.0, "tau": 0.9, "kappa": 2.2, "gamma": 0.35, "psi": 1.0},
    "principle_intuition": {"mu": 0.1, "tau": 1.0, "kappa": 3.8, "gamma": 0.2, "psi": 0.9},
    "open_construction": {"mu": 0.0, "tau": 1.0, "kappa": 2.8, "gamma": 0.25, "psi": 0.9},
}

DEFAULT_IRT_PRIOR: dict[str, dict[str, Any]] = {
    "discrimination": {"mean": 1.2, "interval": [0.6, 2.2]},
    "difficulty": {"mean": 0.0, "interval": [-1.8, 1.8]},
    "guess": {"mean": 0.08, "interval": [0.01, 0.25]},
    "slip": {"mean": 0.06, "interval": [0.01, 0.18]},
}

_DERIVER_CACHE: dict[str, Any] = {}


def _round6(value: float) -> float:
    return round(float(value), 6)


def _clamp(value: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, float(value)))


def _safe_logit(p: float) -> float:
    p_c = _clamp(p, 0.02, 0.98)
    return math.log(p_c / (1.0 - p_c))


def _quantile(sorted_vals: list[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    pos = _clamp(q, 0.0, 1.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = pos - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def _canonical_hash(obj: Any) -> str:
    payload = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(payload).hexdigest()


_MISSING = object()


def _load_python_module(
    path: Path,
    mod_name: str,
    *,
    sibling_modules: dict[str, Any] | None = None,
) -> Any | None:
    if not path.is_file():
        return None
    spec = importlib.util.spec_from_file_location(mod_name, str(path))
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    saved_siblings: dict[str, Any] = {}
    if sibling_modules:
        for name, sibling_mod in sibling_modules.items():
            saved_siblings[name] = sys.modules.get(name, _MISSING)
            sys.modules[name] = sibling_mod
    prev_mod = sys.modules.get(mod_name, _MISSING)
    try:
        sys.modules[mod_name] = mod
        spec.loader.exec_module(mod)
    except Exception:
        if prev_mod is _MISSING:
            sys.modules.pop(mod_name, None)
        else:
            sys.modules[mod_name] = prev_mod
        raise
    finally:
        for name, prev in saved_siblings.items():
            if prev is _MISSING:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev
    return mod


def _load_production_deriver_engines() -> dict[str, Any]:
    """One-way probe for real `executors/python-deriver/cognition.py` and `cognition_v4.py`."""
    if _DERIVER_CACHE:
        return _DERIVER_CACHE
    repo_root = Path(__file__).resolve().parents[2]
    deriver_dir = repo_root / "executors" / "python-deriver"
    alias_names = (
        "_mangekyo_prod_cognition_v3",
        "_mangekyo_prod_priors_v4",
        "_mangekyo_prod_cognition_v4",
    )
    prev_aliases = {name: sys.modules.get(name, _MISSING) for name in alias_names}
    try:
        cognition_v3_mod = _load_python_module(deriver_dir / "cognition.py", "_mangekyo_prod_cognition_v3")
        priors_v4_mod = _load_python_module(deriver_dir / "priors_v4.py", "_mangekyo_prod_priors_v4")
        siblings: dict[str, Any] = {}
        if cognition_v3_mod is not None:
            siblings["cognition"] = cognition_v3_mod
        if priors_v4_mod is not None:
            siblings["priors_v4"] = priors_v4_mod
        cognition_v4_mod = _load_python_module(
            deriver_dir / "cognition_v4.py",
            "_mangekyo_prod_cognition_v4",
            sibling_modules=siblings,
        )
    except Exception:
        for name, prev in prev_aliases.items():
            if prev is _MISSING:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev
        raise
    _DERIVER_CACHE["v3_mod"] = cognition_v3_mod
    _DERIVER_CACHE["v4_mod"] = cognition_v4_mod
    _DERIVER_CACHE["v3_source"] = (
        "executors/python-deriver/cognition.py#cognition@3"
        if cognition_v3_mod is not None
        else "research/gpu-lab/calibrate_priors.py#fallback_v3_replica"
    )
    _DERIVER_CACHE["v4_source"] = (
        "executors/python-deriver/cognition_v4.py#cognition@4"
        if cognition_v4_mod is not None
        else "research/gpu-lab/calibrate_priors.py#prototype_v4_forward"
    )
    _DERIVER_CACHE["v4_production_module_detected"] = cognition_v4_mod is not None
    return _DERIVER_CACHE


def _fit_kli_from_events(events: list[dict[str, Any]]) -> tuple[dict[str, dict[str, float]], dict[str, int]]:
    """Estimate (mu, tau, kappa, gamma, psi) per KLI profile strictly from witnessed independent events."""
    by_kli_student: dict[str, dict[str, list[float]]] = {k: defaultdict(list) for k in KLI_PROFILES}
    by_kli_spaced: dict[str, list[tuple[float, float]]] = {k: [] for k in KLI_PROFILES}
    counts: dict[str, int] = {k: 0 for k in KLI_PROFILES}

    for ev in events:
        if ev.get("help_level") != "independent" or not bool(ev.get("has_witness", True)):
            continue
        kli = str(ev.get("kli_profile", "procedural_fluency"))
        if kli not in by_kli_student:
            continue
        y = float(ev.get("score_norm", 1.0 if ev["outcome"] == "correct" else 0.0))
        by_kli_student[kli][str(ev["student_id"])].append(y)
        counts[kli] += 1
        dt = float(ev.get("delta_t_days", 0.0))
        if dt > 0.0:
            by_kli_spaced[kli].append((dt, y))

    fitted: dict[str, dict[str, float]] = {}
    kappa_grid = (0.8, 1.2, 1.8, 2.5, 3.5, 4.5)
    gamma_grid = (0.14, 0.22, 0.34, 0.48, 0.62)
    psi_grid = (0.75, 0.95, 1.15)

    for kli in KLI_PROFILES:
        fb = DEFAULT_KLI_FALLBACK[kli]
        stu_means = [
            _safe_logit((sum(ys) + 1.0) / (len(ys) + 2.0))
            for ys in by_kli_student[kli].values()
            if ys
        ]
        if len(stu_means) < 2:
            fitted[kli] = {k: _round6(v) for k, v in fb.items()}
            continue

        mu = sum(stu_means) / len(stu_means)
        var = sum((x - mu) ** 2 for x in stu_means) / max(1, len(stu_means) - 1)
        tau = _clamp(math.sqrt(max(0.09, var)), 0.30, 2.50)

        spaced = by_kli_spaced[kli]
        if len(spaced) < 8:
            kappa, gamma, psi = fb["kappa"], fb["gamma"], fb["psi"]
        else:
            best_loss = float("inf")
            best_triple = (fb["kappa"], fb["gamma"], fb["psi"])
            step = max(1, len(spaced) // 400)
            sample_rows = spaced[::step]
            for kappa in kappa_grid:
                for gamma in gamma_grid:
                    for psi in psi_grid:
                        nll = 0.0
                        for dt, y in sample_rows:
                            r = (1.0 + dt / (2.0 * kappa)) ** (-gamma)
                            p = sigmoid(mu + psi * math.log(max(1e-6, r)))
                            p = _clamp(p, 1e-6, 1.0 - 1e-6)
                            nll += -(y * math.log(p) + (1.0 - y) * math.log(1.0 - p))
                        reg = (
                            0.04 * (math.log(kappa / fb["kappa"]) ** 2)
                            + 0.08 * ((gamma - fb["gamma"]) ** 2)
                            + 0.05 * ((psi - fb["psi"]) ** 2)
                        )
                        score = (nll / len(sample_rows)) + reg
                        if score < best_loss:
                            best_loss = score
                            best_triple = (kappa, gamma, psi)
            kappa, gamma, psi = best_triple

        fitted[kli] = {
            "mu": _round6(_clamp(mu, -4.0, 4.0)),
            "tau": _round6(_clamp(tau, 0.25, 3.0)),
            "kappa": _round6(_clamp(kappa, 0.25, 20.0)),
            "gamma": _round6(_clamp(gamma, 0.05, 1.5)),
            "psi": _round6(_clamp(psi, 0.20, 3.0)),
        }
    return fitted, counts


def _fit_irt_from_events(
    events: list[dict[str, Any]],
    *,
    min_students_per_item: int = 5,
) -> tuple[dict[str, dict[str, Any]], int]:
    """Estimate item IRT priors (a, b, g, s) separately from individual learner ability (§7.1).

    Hard distinct-student guard: an item is eligible ONLY if attempted by at least
    `min_students_per_item` distinct learners, and each learner contributes equal weight 1 per item.
    This guarantees a single learner failing repeatedly can NEVER hijack population item difficulty
    or collapse intervals to zero width.
    """
    min_req = max(2, int(min_students_per_item))
    by_item_student: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    by_student: dict[str, list[float]] = defaultdict(list)

    for ev in events:
        if ev.get("help_level") != "independent" or not bool(ev.get("has_witness", True)):
            continue
        y = float(ev.get("score_norm", 1.0 if ev["outcome"] == "correct" else 0.0))
        sid = str(ev["student_id"])
        iid = str(ev["item_id"])
        by_student[sid].append(y)
        by_item_student[iid][sid].append(y)

    stu_score = {sid: sum(ys) / len(ys) for sid, ys in by_student.items() if ys}
    diffs: list[float] = []
    discs: list[float] = []
    guesses: list[float] = []
    slips: list[float] = []

    for stu_map in by_item_student.values():
        # Strict distinct-student requirement (§7.1: single learner's misses never define item difficulty).
        if len(stu_map) < min_req:
            continue
        # Equal weight per distinct learner on this item (prevents single-learner repeat domination).
        stu_ids = sorted(stu_map.keys())
        ys = [sum(stu_map[sid]) / len(stu_map[sid]) for sid in stu_ids]
        xs = [stu_score.get(sid, 0.5) for sid in stu_ids]

        p_bar = (sum(ys) + 1.0) / (len(ys) + 2.0)
        b_est = _clamp(-_safe_logit(p_bar), -5.0, 5.0)
        diffs.append(b_est)

        mx = sum(xs) / len(xs)
        my = sum(ys) / len(ys)
        cov = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
        varx = sum((x - mx) ** 2 for x in xs)
        slope = cov / varx if varx > 1e-6 else 0.5
        a_est = _clamp(0.85 + 1.15 * max(0.0, slope), 0.25, 4.0)
        discs.append(a_est)

        low_group = [y for x, y in zip(xs, ys) if x <= 0.45]
        high_group = [y for x, y in zip(xs, ys) if x >= 0.70]
        g_est = _clamp((sum(low_group) / len(low_group)) * 0.28 if low_group else 0.08, 0.01, 0.35)
        s_est = _clamp((1.0 - sum(high_group) / len(high_group)) * 0.35 if high_group else 0.06, 0.01, 0.30)
        if g_est + s_est > 0.75:
            s_est = 0.75 - g_est
        guesses.append(g_est)
        slips.append(s_est)

    eligible_items = len(diffs)

    def _summarize(
        vals: list[float],
        fallback: dict[str, Any],
        lo_bound: float,
        hi_bound: float,
        min_half_width: float,
    ) -> dict[str, Any]:
        if len(vals) < 3:
            return {
                "mean": _round6(fallback["mean"]),
                "interval": [_round6(fallback["interval"][0]), _round6(fallback["interval"][1])],
            }
        s_vals = sorted(vals)
        mean_v = _clamp(sum(s_vals) / len(s_vals), lo_bound, hi_bound)
        lo_v = _clamp(min(mean_v, _quantile(s_vals, 0.05)), lo_bound, hi_bound)
        hi_v = _clamp(max(mean_v, _quantile(s_vals, 0.95)), lo_bound, hi_bound)
        # Prevent degenerate zero-width collapse on homogeneous item subsets.
        if hi_v - lo_v < 2.0 * min_half_width:
            lo_v = _clamp(min(lo_v, mean_v - min_half_width), lo_bound, mean_v)
            hi_v = _clamp(max(hi_v, mean_v + min_half_width), mean_v, hi_bound)
        return {"mean": _round6(mean_v), "interval": [_round6(lo_v), _round6(hi_v)]}

    irt = {
        "discrimination": _summarize(discs, DEFAULT_IRT_PRIOR["discrimination"], 0.25, 4.0, 0.05),
        "difficulty": _summarize(diffs, DEFAULT_IRT_PRIOR["difficulty"], -6.0, 6.0, 0.10),
        "guess": _summarize(guesses, DEFAULT_IRT_PRIOR["guess"], 0.0, 0.4, 0.01),
        "slip": _summarize(slips, DEFAULT_IRT_PRIOR["slip"], 0.0, 0.4, 0.01),
    }
    if irt["guess"]["mean"] + irt["slip"]["mean"] > 0.8:
        irt["slip"]["mean"] = _round6(max(0.0, 0.8 - irt["guess"]["mean"]))
        irt["slip"]["interval"][0] = min(irt["slip"]["interval"][0], irt["slip"]["mean"])
        irt["slip"]["interval"][1] = max(irt["slip"]["interval"][1], irt["slip"]["mean"])
    return irt, eligible_items


def calibrate_population_priors(
    split: dict[str, Any],
    *,
    seed: int = 20261128,
    bootstrap_rounds: int = 24,
    min_students_per_item: int = 5,
) -> dict[str, Any]:
    """Fit KLI population priors + IRT priors strictly on one dataset's train partition with student bootstrap CIs."""
    train_events = split["train"]
    kli_point, kli_counts = _fit_kli_from_events(train_events)
    irt_point, eligible_items = _fit_irt_from_events(train_events, min_students_per_item=min_students_per_item)

    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ev in train_events:
        by_student[str(ev["student_id"])].append(ev)
    student_ids = sorted(by_student.keys())

    rng = random.Random(seed ^ 0x5A5A5A5A)
    kli_samples: dict[str, dict[str, list[float]]] = {
        kli: {p: [kli_point[kli][p]] for p in ("mu", "tau", "kappa", "gamma", "psi")}
        for kli in KLI_PROFILES
    }
    irt_samples: dict[str, list[float]] = {
        key: [irt_point[key]["mean"]] for key in ("discrimination", "difficulty", "guess", "slip")
    }

    if student_ids:
        for _ in range(max(4, bootstrap_rounds)):
            picked = [student_ids[rng.randrange(len(student_ids))] for _ in student_ids]
            boot_events: list[dict[str, Any]] = []
            for idx, sid in enumerate(picked):
                for ev in by_student[sid]:
                    boot_events.append({**ev, "student_id": f"{sid}#b{idx}"})
            k_fit, _ = _fit_kli_from_events(boot_events)
            i_fit, _ = _fit_irt_from_events(boot_events, min_students_per_item=min_students_per_item)
            for kli in KLI_PROFILES:
                for p_name in ("mu", "tau", "kappa", "gamma", "psi"):
                    kli_samples[kli][p_name].append(k_fit[kli][p_name])
            for key in ("discrimination", "difficulty", "guess", "slip"):
                irt_samples[key].append(i_fit[key]["mean"])

    confidence_bounds: dict[str, Any] = {"kli_profiles": {}, "irt_prior": {}}
    for kli in KLI_PROFILES:
        confidence_bounds["kli_profiles"][kli] = {}
        for p_name in ("mu", "tau", "kappa", "gamma", "psi"):
            s_vals = sorted(kli_samples[kli][p_name])
            lo = min(kli_point[kli][p_name], _quantile(s_vals, 0.05))
            hi = max(kli_point[kli][p_name], _quantile(s_vals, 0.95))
            confidence_bounds["kli_profiles"][kli][p_name] = [_round6(lo), _round6(hi)]

    for key in ("discrimination", "difficulty", "guess", "slip"):
        s_vals = sorted(irt_samples[key])
        lo = min(irt_point[key]["mean"], _quantile(s_vals, 0.05))
        hi = max(irt_point[key]["mean"], _quantile(s_vals, 0.95))
        confidence_bounds["irt_prior"][key] = [_round6(lo), _round6(hi)]

    low_coverage_kpis = [k for k, c in kli_counts.items() if c < 20]
    return {
        "dataset_id": str(split.get("dataset_id", "unknown")),
        "split_hash": str(split.get("split_hash", "")),
        "kli_profiles": kli_point,
        "irt_prior": irt_point,
        "confidence_bounds": confidence_bounds,
        "effective_sample_counts": kli_counts,
        "low_coverage_profiles": sorted(low_coverage_kpis),
        "irt_eligible_item_count": eligible_items,
        "min_students_per_item": int(min_students_per_item),
        "bootstrap_rounds": int(bootstrap_rounds),
    }


def calibrate_hierarchical_priors(
    constituent_splits: list[dict[str, Any]],
    *,
    seed: int = 20261128,
    bootstrap_rounds: int = 24,
    min_students_per_item: int = 5,
) -> dict[str, Any]:
    """§7.1 two-stage calibration: fit every dataset INDEPENDENTLY first, then hierarchically aggregate.

    Low-coverage profiles (< 20 events) are down-weighted during aggregation; inter-dataset
    disagreements expand the conservative confidence envelope and are flagged explicitly.
    """
    if not constituent_splits:
        raise ValueError("calibrate_hierarchical_priors requires at least one constituent split.")

    per_dataset: dict[str, dict[str, Any]] = {}
    ordered_splits = sorted(constituent_splits, key=lambda sp: str(sp.get("dataset_id", "")))
    for ds_idx, sp in enumerate(ordered_splits):
        ds_id = str(sp.get("dataset_id", f"ds_{ds_idx}"))
        per_dataset[ds_id] = calibrate_population_priors(
            sp,
            seed=seed + ds_idx * 997,
            bootstrap_rounds=bootstrap_rounds,
            min_students_per_item=min_students_per_item,
        )

    if len(per_dataset) == 1:
        only_id, only_fit = next(iter(per_dataset.items()))
        return {
            **only_fit,
            "aggregation_method": "single_dataset_direct",
            "per_dataset": {only_id: only_fit},
            "inter_dataset_conflict_profiles": [],
        }

    # Stage 2: hierarchical coverage-weighted aggregation across independently calibrated datasets.
    agg_kli: dict[str, dict[str, float]] = {}
    agg_kli_bounds: dict[str, dict[str, list[float]]] = {}
    total_counts: dict[str, int] = {k: 0 for k in KLI_PROFILES}
    conflict_profiles: list[str] = []

    for kli in KLI_PROFILES:
        covering: list[tuple[str, float, dict[str, float], dict[str, list[float]]]] = []
        for ds_id, fit in sorted(per_dataset.items()):
            cnt = int(fit["effective_sample_counts"].get(kli, 0))
            total_counts[kli] += cnt
            if cnt <= 0:
                continue
            # Sublinear sqrt(n) cap prevents one massive corpus from drowning out smaller domains;
            # low-coverage datasets (< 20 samples) are further down-weighted by 0.25x (§7.1).
            base_w = math.sqrt(float(cnt))
            weight = base_w * (0.25 if cnt < 20 else 1.0)
            covering.append((ds_id, weight, fit["kli_profiles"][kli], fit["confidence_bounds"]["kli_profiles"][kli]))

        if not covering:
            fb = DEFAULT_KLI_FALLBACK[kli]
            agg_kli[kli] = {p: _round6(fb[p]) for p in ("mu", "tau", "kappa", "gamma", "psi")}
            agg_kli_bounds[kli] = {
                p: [_round6(fb[p] * 0.7 if fb[p] > 0 else fb[p] - 0.5), _round6(fb[p] * 1.3 if fb[p] > 0 else fb[p] + 0.5)]
                for p in ("mu", "tau", "kappa", "gamma", "psi")
            }
            continue

        w_sum = sum(item[1] for item in covering)
        agg_kli[kli] = {}
        agg_kli_bounds[kli] = {}
        profile_has_conflict = False
        for p_name in ("mu", "tau", "kappa", "gamma", "psi"):
            pt_val = sum(w * row[p_name] for _, w, row, _ in covering) / w_sum
            lo_env = min(min(cb[p_name][0], row[p_name]) for _, _, row, cb in covering)
            hi_env = max(max(cb[p_name][1], row[p_name]) for _, _, row, cb in covering)
            # Detect inter-dataset CI conflict (disjoint intervals across two datasets).
            if len(covering) >= 2:
                max_lo = max(cb[p_name][0] for _, _, _, cb in covering)
                min_hi = min(cb[p_name][1] for _, _, _, cb in covering)
                if max_lo > min_hi + 1e-6:
                    profile_has_conflict = True
            agg_kli[kli][p_name] = _round6(pt_val)
            agg_kli_bounds[kli][p_name] = [_round6(min(pt_val, lo_env)), _round6(max(pt_val, hi_env))]
        if profile_has_conflict:
            conflict_profiles.append(kli)

    # Hierarchical IRT aggregation across datasets with eligible multi-student items.
    irt_covering = [
        (ds_id, math.sqrt(float(fit["irt_eligible_item_count"])), fit["irt_prior"], fit["confidence_bounds"]["irt_prior"])
        for ds_id, fit in sorted(per_dataset.items())
        if int(fit.get("irt_eligible_item_count", 0)) >= 3
    ]
    agg_irt: dict[str, dict[str, Any]] = {}
    agg_irt_bounds: dict[str, list[float]] = {}
    if not irt_covering:
        for key in ("discrimination", "difficulty", "guess", "slip"):
            fb_i = DEFAULT_IRT_PRIOR[key]
            agg_irt[key] = {
                "mean": _round6(fb_i["mean"]),
                "interval": [_round6(fb_i["interval"][0]), _round6(fb_i["interval"][1])],
            }
            agg_irt_bounds[key] = list(agg_irt[key]["interval"])
    else:
        iw_sum = sum(item[1] for item in irt_covering)
        for key in ("discrimination", "difficulty", "guess", "slip"):
            mean_v = sum(w * ip[key]["mean"] for _, w, ip, _ in irt_covering) / iw_sum
            lo_v = min(min(ip[key]["interval"][0], cb[key][0]) for _, _, ip, cb in irt_covering)
            hi_v = max(max(ip[key]["interval"][1], cb[key][1]) for _, _, ip, cb in irt_covering)
            agg_irt[key] = {
                "mean": _round6(mean_v),
                "interval": [_round6(min(mean_v, lo_v)), _round6(max(mean_v, hi_v))],
            }
            agg_irt_bounds[key] = list(agg_irt[key]["interval"])
        if agg_irt["guess"]["mean"] + agg_irt["slip"]["mean"] > 0.8:
            agg_irt["slip"]["mean"] = _round6(max(0.0, 0.8 - agg_irt["guess"]["mean"]))
            agg_irt["slip"]["interval"][0] = min(agg_irt["slip"]["interval"][0], agg_irt["slip"]["mean"])
            agg_irt["slip"]["interval"][1] = max(agg_irt["slip"]["interval"][1], agg_irt["slip"]["mean"])
            agg_irt_bounds["slip"] = list(agg_irt["slip"]["interval"])

    low_coverage = [k for k, c in total_counts.items() if c < 20]
    return {
        "aggregation_method": "hierarchical_independent_dataset_pooling_v1",
        "kli_profiles": agg_kli,
        "irt_prior": agg_irt,
        "confidence_bounds": {"kli_profiles": agg_kli_bounds, "irt_prior": agg_irt_bounds},
        "effective_sample_counts": total_counts,
        "low_coverage_profiles": sorted(low_coverage),
        "inter_dataset_conflict_profiles": sorted(conflict_profiles),
        "irt_eligible_item_count": sum(int(f.get("irt_eligible_item_count", 0)) for f in per_dataset.values()),
        "min_students_per_item": int(min_students_per_item),
        "bootstrap_rounds": int(bootstrap_rounds),
        "per_dataset": per_dataset,
    }


def _evaluate_cognition_v4_forward(
    events: list[dict[str, Any]],
    priors: dict[str, Any],
    graph: dict[str, Any] | None,
    params: dict[str, float],
    *,
    unattempted_probes: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Deterministic online forward evaluator for cognition@4 prototype under given hyperparameters.

    Strictly isolates independent vs assisted evidence, enforces three-state belief separation
    (`observed`, `prior_belief`, `unknown`), ignores missing-witness events, orders within-student
    sequences by `(timestamp_s, sequence_order, event_id)`, and leaves observed states strictly
    invariant to read-only unattempted probe queries (F37 zero drift).
    """
    lambda_reg = params["lambda_reg"]
    rho_prereq = params["rho_prereq"]
    gamma_fire = params["gamma_fire"]
    tau_axis_sq = params["tau_axis_sq"]

    if lambda_reg <= 0.0 or rho_prereq < 0.0 or rho_prereq > 1.0 or gamma_fire < 0.0 or gamma_fire > 1.0 or tau_axis_sq <= 0.0:
        raise ValueError(f"Hyperparameter boundary violation: {params}")

    engines = _load_production_deriver_engines()
    kli_priors = priors["kli_profiles"]
    irt_prior = priors["irt_prior"]
    parents_of = graph["parents_of"] if graph else {}
    confusable_of = graph["confusable_of"] if graph else {}
    kli_by_kc = {n["kc_id"]: n["kli_profile"] for n in graph["nodes"]} if graph else {}

    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ev in events:
        by_student[str(ev["student_id"])].append(ev)

    t0 = time.perf_counter()
    records: list[dict[str, Any]] = []
    unknown_count = 0
    missing_witness_leaks = 0
    final_observed_states: dict[tuple[str, str], float] = {}
    student_observed_kcs: dict[str, set[str]] = defaultdict(set)
    probe_belief_states: list[dict[str, str]] = []

    for sid in sorted(by_student):
        seq = sorted(by_student[sid], key=event_sort_key)
        indep_total = sum(
            1 for e in seq if bool(e.get("has_witness", True)) and str(e.get("help_level", "independent")) == "independent"
        )
        tier = sample_tier_label(indep_total)
        indep_seen_count = 0

        theta: dict[str, float] = {}
        var_theta: dict[str, float] = {}
        stability: dict[str, float] = {}
        last_seen_days: dict[str, float] = {}
        axis_offset: dict[tuple[str, str], float] = defaultdict(float)
        direct_obs: set[str] = set()
        fire_touched: set[str] = set()

        def _ensure_kc(kc_id: str, kli_hint: str) -> None:
            if kc_id in theta:
                return
            kli = kli_by_kc.get(kc_id, kli_hint if kli_hint in kli_priors else "procedural_fluency")
            p = kli_priors[kli]
            parent_mu = 0.0
            for pid, edge_w in parents_of.get(kc_id, ()):
                if pid in theta:
                    parent_mu += edge_w * theta[pid]
            theta[kc_id] = p["mu"] + rho_prereq * parent_mu
            var_theta[kc_id] = max(0.60, p["tau"] ** 2)
            stability[kc_id] = 1.6

        def _belief_state(kc_id: str) -> str:
            if kc_id in direct_obs:
                return "observed"
            has_parent_evidence = any(pid in direct_obs for pid, _ in parents_of.get(kc_id, ()))
            if has_parent_evidence or kc_id in fire_touched:
                return "prior_belief"
            return "unknown"

        def _eff_ability(kc_id: str, now_days: float, kli_hint: str, novelty: str) -> tuple[float, float, float]:
            _ensure_kc(kc_id, kli_hint)
            kli = kli_by_kc.get(kc_id, kli_hint if kli_hint in kli_priors else "procedural_fluency")
            p = kli_priors[kli]
            if kc_id not in last_seen_days:
                r_now = 1.0
            else:
                dt = max(0.0, now_days - last_seen_days[kc_id])
                interf = 0.0
                for nb, k_ck in confusable_of.get(kc_id, ()):
                    if nb in last_seen_days:
                        nb_p = kli_priors[kli_by_kc.get(nb, "memory_discrimination")]
                        nb_dt = max(0.0, now_days - last_seen_days[nb])
                        r_nb = (1.0 + nb_dt / max(0.2, stability[nb] * nb_p["kappa"])) ** (-nb_p["gamma"])
                        interf += k_ck * (1.0 - r_nb)
                eff_dt = dt * math.exp(0.30 * interf)
                r_now = _clamp((1.0 + eff_dt / max(0.2, stability[kc_id] * p["kappa"])) ** (-p["gamma"]), 1e-6, 1.0)
            axis_shift = axis_offset[(kc_id, novelty)]
            th_eff = theta[kc_id] + axis_shift + p["psi"] * math.log(r_now)
            return th_eff, r_now, var_theta[kc_id] + tau_axis_sq

        for ev in seq:
            has_witness = bool(ev.get("has_witness", True))
            help_level = str(ev.get("help_level", "independent"))
            now_days = float(ev["timestamp_s"]) / 86_400.0
            kcs = [str(k) for k in ev["kc_ids"]]
            ws = [float(w) for w in ev["kc_weights"]]
            kli_hint = str(ev.get("kli_profile", "procedural_fluency"))
            novelty = str(ev.get("item_novelty", "isomorphic"))
            interaction = str(ev.get("interaction", "conjunctive"))
            item_irt = ev.get("item_irt") or {}
            a = float(item_irt.get("discrimination", irt_prior["discrimination"]["mean"]))
            b = float(item_irt.get("difficulty", irt_prior["difficulty"]["mean"])) + NOVELTY_SHIFT.get(novelty, 0.0)
            g = float(item_irt.get("guess", irt_prior["guess"]["mean"]))
            s = float(item_irt.get("slip", irt_prior["slip"]["mean"]))

            if not has_witness:
                unknown_count += 1
                continue

            if help_level != "independent":
                records.append({
                    "event_id": str(ev["event_id"]),
                    "student_id": sid,
                    "sample_tier": tier,
                    "kli_profile": kli_hint,
                    "help_level": help_level,
                    "item_novelty": novelty,
                    "graph_density": str(ev.get("graph_density", "sparse")),
                    "scored": False,
                    "state": "assisted_excluded",
                })
                continue

            effs: list[float] = []
            variances: list[float] = []
            for kc in kcs:
                th_eff, _, v_eff = _eff_ability(kc, now_days, kli_hint, novelty)
                effs.append(th_eff)
                variances.append(v_eff)

            if interaction == "compensatory":
                q = sigmoid(sum(w * a * (th - b) for w, th in zip(ws, effs)))
            else:
                q = math.exp(sum(w * math.log(max(1e-6, sigmoid(a * (th - b)))) for w, th in zip(ws, effs)))
            p_pred = _clamp(g + (1.0 - g - s) * q, 1e-6, 1.0 - 1e-6)

            comb_sd = math.sqrt(sum((w ** 2) * (v + 0.25) for w, v in zip(ws, variances)))
            logit_center = _safe_logit(q)
            q_lo = sigmoid(logit_center - 1.645 * a * comb_sd)
            q_hi = sigmoid(logit_center + 1.645 * a * comb_sd)
            p_lo = _clamp(g + (1.0 - g - s) * q_lo, 0.0, 1.0)
            p_hi = _clamp(g + (1.0 - g - s) * q_hi, 0.0, 1.0)

            y_obs = float(ev.get("score_norm", 1.0 if ev["outcome"] == "correct" else 0.0))
            state_before = _belief_state(kcs[0])
            records.append({
                "event_id": str(ev["event_id"]),
                "student_id": sid,
                "sample_tier": tier,
                "kli_profile": kli_hint,
                "help_level": help_level,
                "item_novelty": novelty,
                "graph_density": str(ev.get("graph_density", "sparse")),
                "scored": True,
                "state": state_before,
                "y_true": y_obs,
                "p_pred": p_pred,
                "interval": (p_lo, p_hi),
                "true_indep_prob": ev.get("true_indep_prob"),
            })

            grads: list[float] = []
            for kc, w, th in zip(kcs, ws, effs):
                q_kc = sigmoid(a * (th - b))
                sens = w * a * (1.0 - q_kc) if interaction != "compensatory" else w * a * (1.0 - q)
                grads.append(max(1e-6, sens))
            grad_sum = sum(grads)
            resp = [gr / grad_sum for gr in grads]

            causal_tier_factor = 1.8 if indep_seen_count < 30 else (1.0 if indep_seen_count < 500 else 0.6)
            reg_scale = 1.0 / (1.0 + lambda_reg * causal_tier_factor)
            residual = y_obs - p_pred

            for kc, w, r_jc in zip(kcs, ws, resp):
                kli = kli_by_kc.get(kc, kli_hint if kli_hint in kli_priors else "procedural_fluency")
                p_kli = kli_priors[kli]
                _, r_prev, _ = _eff_ability(kc, now_days, kli_hint, novelty)
                prior_mean = p_kli["mu"] + rho_prereq * sum(
                    ew * theta[pid] for pid, ew in parents_of.get(kc, ()) if pid in theta
                )
                step = reg_scale * var_theta[kc] * a * r_jc * residual
                shrink = lambda_reg * 0.02 * (theta[kc] - prior_mean)
                theta[kc] = _clamp(theta[kc] + step - shrink, -4.5, 4.5)
                info = (a * r_jc) ** 2 * p_pred * (1.0 - p_pred)
                var_theta[kc] = max(0.18, 1.0 / (1.0 / max(0.18, var_theta[kc]) + info + 0.02 * lambda_reg))

                axis_step = (tau_axis_sq / (tau_axis_sq + 1.0)) * 0.25 * r_jc * residual
                axis_offset[(kc, novelty)] = _clamp(axis_offset[(kc, novelty)] + axis_step, -0.75, 0.75)

                if y_obs >= 0.5:
                    delta_s = stability[kc] * 0.50 * (1.0 - r_prev) * NOVELTY_WEIGHTS.get(novelty, 0.8) * r_jc
                    stability[kc] = min(180.0, stability[kc] + max(0.04 * r_jc, delta_s))
                    for pid, ew in parents_of.get(kc, ()):
                        if pid in stability:
                            stability[pid] = min(180.0, stability[pid] + min(0.5, gamma_fire * ew * max(0.04, delta_s)))
                            fire_touched.add(pid)
                else:
                    stability[kc] = max(0.5, stability[kc] * (1.0 - 0.22 * r_jc))
                last_seen_days[kc] = now_days
                direct_obs.add(kc)
                student_observed_kcs[sid].add(kc)
            indep_seen_count += 1

        for probe in (unattempted_probes or ()):
            for kc in probe.get("kc_ids", ()):
                probe_belief_states.append({
                    "student_id": sid,
                    "kc_id": str(kc),
                    "state": _belief_state(str(kc)),
                })

        for kc in direct_obs:
            final_observed_states[(sid, kc)] = _round6(sigmoid(theta[kc]))

    wall_ms = (time.perf_counter() - t0) * 1000.0
    scored_rows = [r for r in records if r["scored"]]
    y_true = [r["y_true"] for r in scored_rows]
    y_prob = [r["p_pred"] for r in scored_rows]
    metrics = evaluate_predictions(y_true, y_prob, unknown_count=unknown_count, wall_ms=wall_ms)

    if scored_rows:
        if all(r.get("true_indep_prob") is not None for r in scored_rows):
            hits = sum(1 for r in scored_rows if r["interval"][0] <= float(r["true_indep_prob"]) <= r["interval"][1])
            metrics["interval_coverage_90"] = _round6(hits / len(scored_rows))
        else:
            bins: list[list[dict[str, Any]]] = [[] for _ in range(10)]
            for r in scored_rows:
                bins[min(9, int(r["p_pred"] * 10))].append(r)
            covered_n = 0
            for b_rows in bins:
                if not b_rows:
                    continue
                emp = sum(r["y_true"] for r in b_rows) / len(b_rows)
                avg_lo = sum(r["interval"][0] for r in b_rows) / len(b_rows)
                avg_hi = sum(r["interval"][1] for r in b_rows) / len(b_rows)
                if avg_lo <= emp <= avg_hi:
                    covered_n += len(b_rows)
            metrics["interval_coverage_90"] = _round6(covered_n / len(scored_rows))

    return {
        "engine_source": "research/gpu-lab/calibrate_priors.py#prototype_v4_forward",
        "production_module_detected": engines["v4_production_module_detected"],
        "metrics": metrics,
        "records": records,
        "final_observed_states": final_observed_states,
        "student_observed_kcs": student_observed_kcs,
        "probe_belief_states": probe_belief_states,
        "missing_witness_leaks": missing_witness_leaks,
    }


def _evaluate_cognition_v3_baseline(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Causal pre-observation replay via the REAL production `executors/python-deriver/cognition.py` (`cognition@3`)."""
    engines = _load_production_deriver_engines()
    cognition_mod = engines["v3_mod"]

    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ev in events:
        by_student[str(ev["student_id"])].append(ev)

    t0 = time.perf_counter()
    preds_by_event: dict[str, tuple[float, float]] = {}

    if cognition_mod is not None:
        for sid in sorted(by_student):
            seq = sorted(by_student[sid], key=event_sort_key)
            obs_by_dim: dict[tuple[str, str], list[tuple[datetime, dict[str, Any], float]]] = defaultdict(list)
            for ev in seq:
                if not bool(ev.get("has_witness", True)):
                    continue
                ts = float(ev["timestamp_s"])
                at_dt = datetime.fromtimestamp(ts, tz=timezone.utc)
                kcs = [str(k) for k in ev["kc_ids"]]
                novelty = str(ev.get("item_novelty", "isomorphic"))
                if novelty not in ("same", "isomorphic", "transfer"):
                    novelty = "isomorphic"
                help_level = str(ev.get("help_level", "independent"))
                y_obs = float(ev.get("score_norm", 1.0 if ev["outcome"] == "correct" else 0.0))

                if help_level == "independent":
                    ps: list[float] = []
                    for kc in kcs:
                        prior_obs = obs_by_dim[(kc, novelty)]
                        if prior_obs:
                            dim = (kc, None, None, None, novelty)
                            row, _ = cognition_mod.estimate(dim, prior_obs, at_dt, True, True, True)
                            p_kc = float(row["r_now"]) if row.get("state") == "known" else 0.5
                        else:
                            p_kc = 0.5
                        ps.append(p_kc)
                    p_pred = _clamp(sum(ps) / max(1, len(ps)), 1e-6, 1.0 - 1e-6)
                    preds_by_event[str(ev["event_id"])] = (y_obs, p_pred)

                obs_dict = {
                    "ref": str(ev["event_id"]),
                    "rev": 1,
                    "item_id": str(ev.get("item_id", "")),
                    "occurred_at": cognition_mod.iso(at_dt),
                    "item_novelty": novelty,
                    "help_level": help_level,
                    "outcome": str(ev.get("outcome", "correct" if y_obs >= 0.5 else "incorrect")),
                    "score_norm": y_obs,
                    "confidence": 1.0,
                }
                share = 1.0 / max(1, len(kcs))
                for kc in kcs:
                    obs_by_dim[(kc, novelty)].append((at_dt, obs_dict, share))
    else:
        # Standalone fallback only if research/gpu-lab is copied outside the repository.
        for sid in sorted(by_student):
            seq = sorted(by_student[sid], key=event_sort_key)
            state: dict[tuple[str, str], list[float]] = {}
            for ev in seq:
                if not bool(ev.get("has_witness", True)):
                    continue
                now_days = float(ev["timestamp_s"]) / 86_400.0
                kcs = [str(k) for k in ev["kc_ids"]]
                novelty = str(ev.get("item_novelty", "isomorphic"))
                help_level = str(ev.get("help_level", "independent"))
                y_obs = float(ev.get("score_norm", 1.0 if ev["outcome"] == "correct" else 0.0))
                if help_level == "independent":
                    ps = []
                    for kc in kcs:
                        a, b, hl, last_d = state.get((kc, novelty), [1.0, 1.0, 2.0, now_days])
                        gap = max(0.0, now_days - last_d)
                        keep = 2.0 ** (-gap / hl)
                        at, bt = 1.0 + (a - 1.0) * keep, 1.0 + (b - 1.0) * keep
                        ps.append((at / (at + bt)) * keep)
                    p_pred = _clamp(sum(ps) / len(ps), 1e-6, 1.0 - 1e-6)
                    preds_by_event[str(ev["event_id"])] = (y_obs, p_pred)
                hw = 1.0 if help_level == "independent" else (0.3 if help_level == "hinted" else 0.2)
                nw = NOVELTY_WEIGHTS.get(novelty, 0.8)
                share = 1.0 / max(1, len(kcs))
                for kc in kcs:
                    a, b, hl, last_d = state.get((kc, novelty), [1.0, 1.0, 2.0, now_days])
                    gap = max(0.0, now_days - last_d)
                    keep = 2.0 ** (-gap / hl)
                    a, b = 1.0 + (a - 1.0) * keep, 1.0 + (b - 1.0) * keep
                    w = nw * hw * share
                    a += w * y_obs
                    b += w * (1.0 - y_obs)
                    if help_level == "independent":
                        hl = _clamp(hl * (1.0 - 0.35 * (1.0 - y_obs)) + w * y_obs * (1.0 + min(gap, hl)), 0.5, 365.0)
                    state[(kc, novelty)] = [a, b, hl, now_days]

    wall_ms = (time.perf_counter() - t0) * 1000.0
    ordered_eids = sorted(preds_by_event)
    y_true = [preds_by_event[e][0] for e in ordered_eids]
    y_prob = [preds_by_event[e][1] for e in ordered_eids]
    return {
        "engine_source": engines["v3_source"],
        "metrics": evaluate_predictions(y_true, y_prob, wall_ms=wall_ms),
        "preds_by_event": preds_by_event,
    }


def compute_sweep_report_hash(grid: dict[str, Any]) -> str:
    """Compute deterministic SHA-256 of grid search report excluding wall-clock telemetry."""
    deterministic_points = [
        {
            "tag": pt["tag"],
            "params": pt["params"],
            "status": pt["status"],
            "input_hash": pt["input_hash"],
            "output_hash": pt["output_hash"],
            "error_type": pt.get("error_type"),
        }
        for pt in grid.get("all_points", ())
    ]
    payload = {
        "mode": grid.get("mode"),
        "total_combinations": grid.get("total_combinations"),
        "succeeded_count": grid.get("succeeded_count"),
        "failed_count": grid.get("failed_count"),
        "best_point_input_hash": grid.get("best_point", {}).get("input_hash"),
        "best_point_output_hash": grid.get("best_point", {}).get("output_hash"),
        "stable_intervals": grid.get("stable_intervals"),
        "points": deterministic_points,
    }
    return _canonical_hash(payload)


def run_hyperparam_grid_search(
    split: dict[str, Any],
    priors: dict[str, Any],
    graph: dict[str, Any] | None,
    *,
    mode: str = "smoke",
    seed: int = 20261128,
) -> dict[str, Any]:
    """Fixed-grid sweep over (lambda_reg, rho_prereq, gamma_fire, tau_axis_sq) (§7.2).

    `input_hash` binds full split content (`split_hash`, covering all labels/features/timestamps),
    prior parameters, seed, and grid params. `best_point` and `stable_intervals` strictly consider
    interior combinations (never falling back to boundary stress-test points).
    """
    if mode == "smoke":
        grid_lambda = (0.3, 1.0)
        grid_rho = (0.25, 0.50)
        grid_gamma_fire = (0.15, 0.30)
        grid_tau_axis_sq = (0.10, 0.25)
    else:
        grid_lambda = (0.1, 0.3, 1.0, 2.5)
        grid_rho = (0.0, 0.25, 0.45, 0.70)
        grid_gamma_fire = (0.0, 0.15, 0.30)
        grid_tau_axis_sq = (0.05, 0.15, 0.30)

    candidates: list[tuple[dict[str, float], str]] = []
    for lam in grid_lambda:
        for rho in grid_rho:
            for g_fire in grid_gamma_fire:
                for tau_sq in grid_tau_axis_sq:
                    candidates.append((
                        {
                            "lambda_reg": lam,
                            "rho_prereq": rho,
                            "gamma_fire": g_fire,
                            "tau_axis_sq": tau_sq,
                        },
                        "interior",
                    ))

    candidates.extend([
        ({"lambda_reg": 0.05, "rho_prereq": 0.0, "gamma_fire": 0.0, "tau_axis_sq": 0.02}, "boundary_low"),
        ({"lambda_reg": 5.0, "rho_prereq": 0.95, "gamma_fire": 0.85, "tau_axis_sq": 0.80}, "boundary_high"),
        ({"lambda_reg": -0.5, "rho_prereq": 0.40, "gamma_fire": 0.20, "tau_axis_sq": 0.15}, "invalid_negative_lambda"),
        ({"lambda_reg": 0.5, "rho_prereq": 1.40, "gamma_fire": 0.20, "tau_axis_sq": 0.15}, "invalid_rho_gt_1"),
    ])

    priors_digest = _canonical_hash({
        "kli_profiles": priors["kli_profiles"],
        "irt_prior": priors["irt_prior"],
    })
    all_points: list[dict[str, Any]] = []
    failed_combinations: list[dict[str, Any]] = []
    boundary_behaviors: list[dict[str, Any]] = []

    for params, tag in candidates:
        input_hash = _canonical_hash({
            "split_hash": split["split_hash"],
            "priors_hash": priors_digest,
            "seed": seed,
            "params": params,
        })
        try:
            res = _evaluate_cognition_v4_forward(split["valid"], priors, graph, params)
            deterministic_metrics = {
                k: v
                for k, v in res["metrics"].items()
                if k not in ("wall_ms", "peak_vram_mb", "estimated_a100_usd")
            }
            out_hash = _canonical_hash({"metrics": deterministic_metrics, "params": params})
            point = {
                "tag": tag,
                "params": params,
                "status": "ok",
                "input_hash": input_hash,
                "output_hash": out_hash,
                "metrics": res["metrics"],
            }
            all_points.append(point)
            if tag.startswith("boundary_"):
                boundary_behaviors.append(point)
        except Exception as exc:  # noqa: BLE001
            fail_entry = {
                "tag": tag,
                "params": params,
                "status": "failed",
                "input_hash": input_hash,
                "output_hash": None,
                "error_type": type(exc).__name__,
                "error": str(exc),
            }
            all_points.append(fail_entry)
            failed_combinations.append(fail_entry)

    ok_points = [pt for pt in all_points if pt["status"] == "ok" and pt["metrics"]["brier"] is not None]
    interior_ok = [pt for pt in ok_points if pt["tag"] == "interior"]
    if not interior_ok:
        raise RuntimeError(
            "All interior hyperparameter grid combinations failed; refusing to promote boundary stress-test parameters."
        )
    interior_ok.sort(key=lambda pt: (pt["metrics"]["brier"], pt["metrics"]["logloss"], pt["input_hash"]))
    best_point = interior_ok[0]
    best_brier = best_point["metrics"]["brier"]

    stable_pts = [pt for pt in interior_ok if pt["metrics"]["brier"] <= best_brier + 0.005]
    stable_intervals = {
        key: [
            _round6(min(pt["params"][key] for pt in stable_pts)),
            _round6(max(pt["params"][key] for pt in stable_pts)),
        ]
        for key in ("lambda_reg", "rho_prereq", "gamma_fire", "tau_axis_sq")
    }

    report = {
        "mode": mode,
        "total_combinations": len(all_points),
        "succeeded_count": len(ok_points),
        "interior_succeeded_count": len(interior_ok),
        "failed_count": len(failed_combinations),
        "best_point": best_point,
        "stable_intervals": stable_intervals,
        "boundary_behaviors": boundary_behaviors,
        "failed_combinations": failed_combinations,
        "all_points": all_points,
    }
    report["sweep_report_hash"] = compute_sweep_report_hash(report)
    return report


def _stratify_metrics(
    v4_records: list[dict[str, Any]],
    v3_preds: dict[str, tuple[float, float]],
    key_fn: Any,
) -> dict[str, dict[str, Any]]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in v4_records:
        grouped[str(key_fn(r))].append(r)

    out: dict[str, dict[str, Any]] = {}
    for stratum in sorted(grouped):
        rows = grouped[stratum]
        scored = [r for r in rows if r["scored"]]
        if not scored:
            out[stratum] = {
                "count": len(rows),
                "scored_count": 0,
                "cognition_v4": None,
                "cognition_v3": None,
                "brier_delta": None,
            }
            continue
        v4_m = evaluate_predictions([r["y_true"] for r in scored], [r["p_pred"] for r in scored])
        paired_rows = [r for r in scored if r["event_id"] in v3_preds]
        v3_m = (
            evaluate_predictions(
                [v3_preds[r["event_id"]][0] for r in paired_rows],
                [v3_preds[r["event_id"]][1] for r in paired_rows],
            )
            if paired_rows
            else None
        )
        delta = (
            _round6(v3_m["brier"] - v4_m["brier"])
            if (v3_m and v3_m["brier"] is not None and v4_m["brier"] is not None and len(paired_rows) == len(scored))
            else None
        )
        out[stratum] = {
            "count": len(rows),
            "scored_count": len(scored),
            "paired_v3_count": len(paired_rows),
            "cognition_v4": v4_m,
            "cognition_v3": v3_m,
            "brier_delta": delta,
        }
    return out


def run_stratified_shadow_pk(
    split: dict[str, Any],
    priors: dict[str, Any],
    graph: dict[str, Any] | None,
    best_params: dict[str, float],
    *,
    unattempted_probes: list[dict[str, Any]] | None = None,
    prior_only_concepts: list[str] | None = None,
    baseline_reports: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run paired same-sample Shadow PK with stratification, real engine attribution, exact anchor intersection, and 4 hard safety gates (§7.2)."""
    test_events = split["test"]
    v4_run = _evaluate_cognition_v4_forward(test_events, priors, graph, best_params)
    v3_run = _evaluate_cognition_v3_baseline(test_events)

    # Hard Gate 1: assisted_contamination — strip all assisted events and assert zero change in independent predictions & states.
    indep_only_events = [ev for ev in test_events if ev.get("help_level") == "independent"]
    v4_no_assist = _evaluate_cognition_v4_forward(indep_only_events, priors, graph, best_params)
    v4_pred_map = {r["event_id"]: (r["y_true"], r["p_pred"]) for r in v4_run["records"] if r["scored"]}
    v4_clean_map = {r["event_id"]: r["p_pred"] for r in v4_no_assist["records"] if r["scored"]}
    assisted_contamination = sum(
        1 for eid, (_, p) in v4_pred_map.items() if eid not in v4_clean_map or abs(p - v4_clean_map[eid]) > 1e-12
    )
    for key, val in v4_run["final_observed_states"].items():
        other = v4_no_assist["final_observed_states"].get(key)
        if other is None or abs(val - other) > 1e-12:
            assisted_contamination += 1

    # Hard Gate 2: tristate_mislabel — ensure prior-only / unattempted concepts NEVER appear as observed.
    tristate_mislabel = 0
    prior_set = set(prior_only_concepts or [])
    for (_, kc_id) in v4_run["final_observed_states"]:
        if kc_id in prior_set:
            tristate_mislabel += 1

    # Hard Gate 3: f37_drift — read-only querying unattempted probes must produce strictly 0 drift on observed nodes & predictions.
    v4_with_probes = _evaluate_cognition_v4_forward(
        test_events, priors, graph, best_params, unattempted_probes=unattempted_probes or []
    )
    for pb in v4_with_probes.get("probe_belief_states", ()):
        if pb["kc_id"] in prior_set and pb["state"] == "observed":
            tristate_mislabel += 1
    f37_drift = 0
    for key, val in v4_run["final_observed_states"].items():
        other = v4_with_probes["final_observed_states"].get(key)
        if other is None or abs(val - other) > 1e-12:
            f37_drift += 1
    v4_probe_map = {r["event_id"]: r["p_pred"] for r in v4_with_probes["records"] if r["scored"]}
    for eid, (_, p) in v4_pred_map.items():
        if eid not in v4_probe_map or abs(p - v4_probe_map[eid]) > 1e-12:
            f37_drift += 1

    # Hard Gate 4: missing_witness — unwitnessed events must never enter scored predictions or alter observed states.
    unwitnessed_ids = {str(ev["event_id"]) for ev in test_events if not bool(ev.get("has_witness", True))}
    missing_witness = sum(1 for r in v4_run["records"] if r["scored"] and r["event_id"] in unwitnessed_ids)
    witnessed_only_events = [ev for ev in test_events if bool(ev.get("has_witness", True))]
    v4_witnessed = _evaluate_cognition_v4_forward(witnessed_only_events, priors, graph, best_params)
    for key, val in v4_run["final_observed_states"].items():
        other = v4_witnessed["final_observed_states"].get(key)
        if other is None or abs(val - other) > 1e-12:
            missing_witness += 1

    hard_gates = {
        "assisted_contamination": assisted_contamination,
        "tristate_mislabel": tristate_mislabel,
        "f37_drift": f37_drift,
        "missing_witness": missing_witness,
    }
    all_hard_gates_zero = all(v == 0 for v in hard_gates.values())

    v4_metrics = v4_run["metrics"]
    v3_metrics = v3_run["metrics"]
    brier_improvement = (
        _round6(v3_metrics["brier"] - v4_metrics["brier"])
        if (v3_metrics["brier"] is not None and v4_metrics["brier"] is not None)
        else None
    )
    ece_improvement = (
        _round6(v3_metrics["ece"] - v4_metrics["ece"])
        if (v3_metrics["ece"] is not None and v4_metrics["ece"] is not None)
        else None
    )

    strata = {
        "by_kli_profile": _stratify_metrics(v4_run["records"], v3_run["preds_by_event"], lambda r: r["kli_profile"]),
        "by_sample_tier": _stratify_metrics(v4_run["records"], v3_run["preds_by_event"], lambda r: r["sample_tier"]),
        "by_independence": _stratify_metrics(
            v4_run["records"],
            v3_run["preds_by_event"],
            lambda r: "independent" if r["help_level"] == "independent" else "assisted_excluded",
        ),
        "by_novelty": _stratify_metrics(v4_run["records"], v3_run["preds_by_event"], lambda r: r["item_novelty"]),
        "by_graph_density": _stratify_metrics(v4_run["records"], v3_run["preds_by_event"], lambda r: r["graph_density"]),
    }

    # Exact anchor-intersection comparison against DKT / AKT / FSRS-5 (never compare mismatched totals).
    offline_gap: dict[str, Any] = {}
    v4_eids = set(v4_pred_map.keys())
    for name, entry in (baseline_reports or {}).get("models", {}).items():
        m = entry.get("metrics")
        b_preds = entry.get("predictions_by_event") or {}
        shared_eids = sorted(v4_eids & set(b_preds.keys()))
        exact_match = bool(shared_eids) and len(shared_eids) == len(v4_eids) == len(b_preds)
        brier_gap: float | None = None
        logloss_gap: float | None = None
        if shared_eids:
            v4_paired = evaluate_predictions(
                [v4_pred_map[e][0] for e in shared_eids],
                [v4_pred_map[e][1] for e in shared_eids],
            )
            b_paired = evaluate_predictions(
                [v4_pred_map[e][0] for e in shared_eids],
                [float(b_preds[e]) for e in shared_eids],
            )
            if v4_paired["brier"] is not None and b_paired["brier"] is not None:
                brier_gap = _round6(v4_paired["brier"] - b_paired["brier"])
            if v4_paired["logloss"] is not None and b_paired["logloss"] is not None:
                logloss_gap = _round6(v4_paired["logloss"] - b_paired["logloss"])
        offline_gap[name] = {
            "status": entry.get("status"),
            "paired_anchor_count": len(shared_eids),
            "v4_total_count": len(v4_eids),
            "baseline_total_count": len(b_preds),
            "exact_anchor_match": exact_match,
            "brier_gap_vs_v4": brier_gap,
            "logloss_gap_vs_v4": logloss_gap,
            "wall_ms": m.get("wall_ms") if m else None,
            "peak_vram_mb": m.get("peak_vram_mb") if m else None,
            "estimated_a100_usd": m.get("estimated_a100_usd") if m else None,
        }

    return {
        "split_hash": split["split_hash"],
        "engine_sources": {
            "cognition_v3": v3_run["engine_source"],
            "cognition_v4": v4_run["engine_source"],
            "cognition_v4_production_module_detected": v4_run["production_module_detected"],
        },
        "overall": {
            "cognition_v4": v4_metrics,
            "cognition_v3": v3_metrics,
            "brier_improvement": brier_improvement,
            "ece_improvement": ece_improvement,
        },
        "hard_gates": hard_gates,
        "all_hard_gates_zero": all_hard_gates_zero,
        "strata": strata,
        "offline_benchmark_tradeoffs": offline_gap,
        "production_promotion_blocked_by_design": True,
    }
