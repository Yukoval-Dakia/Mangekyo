"""Deterministic pure-stdlib Monte Carlo synthetic student generator for Track GPU-Lab.

Models the unified cognition v4 ground-truth process (docs/design/... §3 & §7.2):
- 4 KLI knowledge profiles with distinct forgetting dynamics and prior scales
- Acyclic prerequisite DAG (sparse & dense strata) + bidirectional confusable pairs
- Multi-KC Soft-AND (conjunctive) and compensatory criteria with IRT (a, b, g, s)
- Strict separation between independent vs assisted (hinted / solution_seen) exposures
- Three sample-size tiers: N < 30, 30 <= N < 500, and N >= 500
- Dedicated unattempted items (F37 zero-drift probe) and prior-only concepts (tristate probe)
"""
from __future__ import annotations

import math
import random
from typing import Any

from dataset_splits import KLI_PROFILES

# Ground-truth population parameters used to simulate synthetic learners (distinct from
# the calibrated estimates so offline calibration genuinely recovers them from data).
TRUE_KLI_PARAMS: dict[str, dict[str, float]] = {
    "memory_discrimination": {"mu": -0.15, "tau": 0.85, "kappa": 1.10, "gamma": 0.52, "psi": 1.15},
    "procedural_fluency": {"mu": 0.10, "tau": 0.90, "kappa": 2.40, "gamma": 0.34, "psi": 1.00},
    "principle_intuition": {"mu": 0.25, "tau": 1.05, "kappa": 4.20, "gamma": 0.18, "psi": 0.85},
    "open_construction": {"mu": -0.05, "tau": 0.95, "kappa": 3.00, "gamma": 0.24, "psi": 0.90},
}

NOVELTY_WEIGHTS: dict[str, float] = {"same": 0.45, "isomorphic": 0.80, "transfer": 1.00}
NOVELTY_SHIFT: dict[str, float] = {"same": -0.25, "isomorphic": 0.0, "transfer": 0.30}


def sigmoid(x: float) -> float:
    if x >= 0.0:
        z = math.exp(-min(x, 40.0))
        return 1.0 / (1.0 + z)
    z = math.exp(max(x, -40.0))
    return z / (1.0 + z)


def build_synthetic_concept_graph(rng: random.Random, n_concepts: int = 24) -> dict[str, Any]:
    """Generate a layered, strictly acyclic prerequisite DAG + confusable pairs across 4 KLI profiles."""
    nodes: list[dict[str, Any]] = []
    for idx in range(n_concepts):
        kli = KLI_PROFILES[idx % len(KLI_PROFILES)]
        layer = idx // max(1, n_concepts // 4)
        density = "dense" if (idx % 2 == 1 and layer > 0) else "sparse"
        nodes.append({
            "kc_id": f"kc_{idx:02d}",
            "kli_profile": kli,
            "layer": layer,
            "graph_density": density,
            "study_stage": "not_started" if idx == n_concepts - 1 else ("learned" if layer == 0 else "current"),
        })

    prereq_edges: list[dict[str, Any]] = []
    parents_of: dict[str, list[tuple[str, float]]] = {n["kc_id"]: [] for n in nodes}
    children_of: dict[str, list[tuple[str, float]]] = {n["kc_id"]: [] for n in nodes}

    # Strictly connect lower layer -> higher layer so DAG acyclicity holds by construction.
    for node in nodes:
        if node["layer"] == 0:
            continue
        earlier = [cand for cand in nodes if cand["layer"] < node["layer"]]
        max_parents = 3 if node["graph_density"] == "dense" else 1
        k = min(len(earlier), max_parents)
        chosen = rng.sample(earlier, k=k)
        raw_weights = [rng.uniform(0.25, 0.70) for _ in chosen]
        total = sum(raw_weights)
        cap = min(0.92, total)
        for parent, rw in zip(chosen, raw_weights):
            w = round(rw / total * cap, 6)
            edge = {
                "from_kc_id": parent["kc_id"],
                "to_kc_id": node["kc_id"],
                "kind": "prereq_of",
                "weight": w,
                "verified": True,
            }
            prereq_edges.append(edge)
            parents_of[node["kc_id"]].append((parent["kc_id"], w))
            children_of[parent["kc_id"]].append((node["kc_id"], w))

    # Bidirectional confusable pairs concentrated among memory_discrimination / procedural nodes.
    confusable_edges: list[dict[str, Any]] = []
    confusable_of: dict[str, list[tuple[str, float]]] = {n["kc_id"]: [] for n in nodes}
    mem_nodes = [n["kc_id"] for n in nodes if n["kli_profile"] in ("memory_discrimination", "procedural_fluency")]
    for idx in range(0, len(mem_nodes) - 1, 2):
        left, right = mem_nodes[idx], mem_nodes[idx + 1]
        kappa_ck = round(rng.uniform(0.18, 0.42), 6)
        confusable_edges.append({"from_kc_id": left, "to_kc_id": right, "kind": "confuses_with", "weight": kappa_ck})
        confusable_of[left].append((right, kappa_ck))
        confusable_of[right].append((left, kappa_ck))

    return {
        "nodes": nodes,
        "prereq_edges": prereq_edges,
        "confusable_edges": confusable_edges,
        "parents_of": parents_of,
        "children_of": children_of,
        "confusable_of": confusable_of,
    }


def build_synthetic_item_bank(
    rng: random.Random,
    graph: dict[str, Any],
    n_items: int = 96,
) -> list[dict[str, Any]]:
    """Create single-KC and multi-KC (2..4) items with bounded IRT (a, b, g, s) parameters."""
    nodes = graph["nodes"]
    # Reserve last 2 concepts as prior-only probes (no direct attempts during simulation).
    active_nodes = nodes[:-2]
    items: list[dict[str, Any]] = []
    for idx in range(n_items):
        is_multi = (idx % 3 == 2) and len(active_nodes) >= 3
        if is_multi:
            k = rng.choice([2, 3, 4])
            picked = rng.sample(active_nodes, k=min(k, len(active_nodes)))
            raw_w = [rng.uniform(0.2, 1.0) for _ in picked]
            s_w = sum(raw_w)
            weights = [round(w / s_w, 6) for w in raw_w]
            weights[-1] = round(1.0 - sum(weights[:-1]), 6)
            interaction = "compensatory" if (idx % 6 == 5) else "conjunctive"
        else:
            picked = [active_nodes[idx % len(active_nodes)]]
            weights = [1.0]
            interaction = "conjunctive"

        primary = picked[0]
        kli = primary["kli_profile"]
        # Realistic IRT ranges strictly inside §5.1 bounds: a in [0.25,4], b in [-6,6], g,s in [0,0.4], g+s<=0.8
        a = round(min(3.5, max(0.45, rng.gauss(1.35, 0.35))), 6)
        b = round(min(2.8, max(-2.8, rng.gauss(0.05, 0.95))), 6)
        is_mcq = kli == "memory_discrimination" and (idx % 2 == 0)
        g = round(min(0.32, max(0.01, rng.gauss(0.22 if is_mcq else 0.04, 0.03))), 6)
        s = round(min(0.22, max(0.01, rng.gauss(0.08 if kli == "procedural_fluency" else 0.05, 0.02))), 6)
        if g + s > 0.75:
            s = round(0.75 - g, 6)

        items.append({
            "item_id": f"item_{idx:03d}",
            "kc_ids": [n["kc_id"] for n in picked],
            "kc_weights": weights,
            "kli_profile": kli,
            "interaction": interaction,
            "discrimination": a,
            "difficulty": b,
            "guess": g,
            "slip": s,
            "graph_density": primary["graph_density"],
            "is_unattempted_probe": idx >= n_items - 4,
        })
    return items


def _effective_ability(
    kc_id: str,
    now_days: float,
    theta: dict[str, float],
    stability: dict[str, float],
    last_seen_days: dict[str, float],
    kli_of: dict[str, str],
    confusable_of: dict[str, list[tuple[str, float]]],
    lambda_interference: float = 0.35,
) -> tuple[float, float]:
    """Single-source coupled power-law retention & effective ability (§3 Pillar 3)."""
    p = TRUE_KLI_PARAMS[kli_of[kc_id]]
    dt = max(0.0, now_days - last_seen_days.get(kc_id, now_days))
    if dt == 0.0:
        return theta[kc_id], 1.0

    # Interference uses neighbors' base retention so bidirectional confusables never recurse.
    interference = 0.0
    for nb, kappa_ck in confusable_of.get(kc_id, ()):
        nb_p = TRUE_KLI_PARAMS[kli_of[nb]]
        nb_dt = max(0.0, now_days - last_seen_days.get(nb, now_days))
        r_nb_base = (1.0 + nb_dt / max(0.2, stability[nb] * nb_p["kappa"])) ** (-nb_p["gamma"])
        interference += kappa_ck * (1.0 - r_nb_base)

    eff_dt = dt * math.exp(lambda_interference * interference)
    r_now = (1.0 + eff_dt / max(0.2, stability[kc_id] * p["kappa"])) ** (-p["gamma"])
    r_now = min(1.0, max(1e-6, r_now))
    theta_eff = theta[kc_id] + p["psi"] * math.log(r_now)
    return theta_eff, r_now


def _item_success_prob(
    item: dict[str, Any],
    now_days: float,
    novelty: str,
    theta: dict[str, float],
    stability: dict[str, float],
    last_seen_days: dict[str, float],
    kli_of: dict[str, str],
    confusable_of: dict[str, list[tuple[str, float]]],
) -> float:
    a = item["discrimination"]
    b = item["difficulty"] + NOVELTY_SHIFT[novelty]
    g = item["guess"]
    s = item["slip"]
    kcs = item["kc_ids"]
    ws = item["kc_weights"]
    effs = [
        _effective_ability(kc, now_days, theta, stability, last_seen_days, kli_of, confusable_of)[0]
        for kc in kcs
    ]
    if item["interaction"] == "compensatory":
        logit = sum(w * a * (th - b) for w, th in zip(ws, effs))
        q = sigmoid(logit)
    else:
        # Soft-AND weighted geometric mean (§3 Pillar 1).
        log_q = sum(w * math.log(max(1e-6, sigmoid(a * (th - b)))) for w, th in zip(ws, effs))
        q = math.exp(log_q)
    return min(1.0 - 1e-6, max(1e-6, g + (1.0 - g - s) * q))


def sample_tier_label(event_count: int) -> str:
    if event_count < 30:
        return "N<30"
    if event_count < 500:
        return "30<=N<500"
    return "N>=500"


def generate_synthetic_cohort(
    *,
    seed: int = 20261128,
    mode: str = "smoke",
) -> dict[str, Any]:
    """Generate a deterministic synthetic student cohort covering all KLI profiles and sample tiers.

    - `smoke` mode: 15 students spanning N<30 (6), 30<=N<500 (6), and N>=500 (3), ~2,200 events (< 0.3s).
    - `full` mode: 90 students spanning all 3 sample tiers, ~18,000 events for Colab A100 benchmarks.
    """
    rng = random.Random(seed)
    n_concepts = 16 if mode == "smoke" else 32
    n_items = 64 if mode == "smoke" else 160
    graph = build_synthetic_concept_graph(rng, n_concepts=n_concepts)
    items = build_synthetic_item_bank(rng, graph, n_items=n_items)
    usable_items = [it for it in items if not it["is_unattempted_probe"]]
    unattempted_probes = [it for it in items if it["is_unattempted_probe"]]

    kli_of = {n["kc_id"]: n["kli_profile"] for n in graph["nodes"]}
    parents_of = graph["parents_of"]
    confusable_of = graph["confusable_of"]

    # Target witnessed-independent event counts per tier so N<30, 30<=N<500, and N>=500
    # strata are all strictly populated even after ~22% assisted + ~2% unwitnessed events.
    if mode == "smoke":
        tier_plan = [(14, 6), (60, 6), (510, 4)]
    else:
        tier_plan = [(16, 30), (110, 42), (520, 18)]

    rho_true = 0.45
    alpha_space_true = 0.55
    gamma_fire_true = 0.25
    base_epoch_s = 1_760_000_000.0  # deterministic reference epoch

    events: list[dict[str, Any]] = []
    student_meta: dict[str, dict[str, Any]] = {}
    student_counter = 0

    for target_indep, n_students in tier_plan:
        for _ in range(n_students):
            sid = f"stu_{student_counter:04d}"
            student_counter += 1
            student_offset = rng.gauss(0.0, 0.55)
            # Sample latent concept abilities in topological layer order via §3 Pillar 2 prior.
            theta: dict[str, float] = {}
            stability: dict[str, float] = {}
            last_seen_days: dict[str, float] = {}
            for node in graph["nodes"]:
                cid = node["kc_id"]
                p = TRUE_KLI_PARAMS[node["kli_profile"]]
                parent_signal = sum(w * theta[pid] for pid, w in parents_of[cid])
                theta[cid] = p["mu"] + student_offset + rho_true * parent_signal + rng.gauss(0.0, p["tau"] * 0.55)
                stability[cid] = max(0.5, rng.uniform(1.0, 2.5))

            now_days = 0.0
            indep_witnessed_count = 0
            step = 0
            max_steps = target_indep * 3
            while indep_witnessed_count < target_indep and step < max_steps:
                # Mix short intraday intervals and multi-day spacing to make power-law gamma identifiable.
                if step > 0:
                    gap_roll = rng.random()
                    if gap_roll < 0.45:
                        now_days += rng.uniform(0.01, 0.15)
                    elif gap_roll < 0.80:
                        now_days += rng.uniform(0.5, 4.0)
                    else:
                        now_days += rng.uniform(5.0, 21.0)

                item = usable_items[rng.randrange(len(usable_items))]
                primary_kc = item["kc_ids"][0]
                dt_primary = 0.0 if primary_kc not in last_seen_days else max(0.0, now_days - last_seen_days[primary_kc])

                nov_roll = rng.random()
                novelty = "same" if nov_roll < 0.30 else ("isomorphic" if nov_roll < 0.70 else "transfer")

                help_roll = rng.random()
                help_level = "independent" if help_roll < 0.78 else ("hinted" if help_roll < 0.92 else "solution_seen")

                p_indep = _item_success_prob(item, now_days, novelty, theta, stability, last_seen_days, kli_of, confusable_of)
                if help_level == "independent":
                    p_obs = p_indep
                elif help_level == "hinted":
                    p_obs = min(0.98, p_indep + 0.22 * (1.0 - p_indep))
                else:
                    p_obs = min(0.99, p_indep + 0.38 * (1.0 - p_indep))

                draw = rng.random()
                if item["kli_profile"] == "open_construction" and abs(draw - p_obs) < 0.12:
                    outcome = "partial"
                    score_norm = round(min(0.85, max(0.15, p_obs)), 6)
                elif draw < p_obs:
                    outcome = "correct"
                    score_norm = 1.0
                else:
                    outcome = "incorrect"
                    score_norm = 0.0

                # Occasionally flag missing witness (2%) so missing_witness hard gate is actively tested.
                has_witness = rng.random() >= 0.02

                events.append({
                    "event_id": f"{sid}_e{step:06d}",
                    "student_id": sid,
                    "item_id": item["item_id"],
                    "kc_ids": list(item["kc_ids"]),
                    "kc_weights": list(item["kc_weights"]),
                    "kli_profile": item["kli_profile"],
                    "timestamp_s": round(base_epoch_s + now_days * 86_400.0, 6),
                    "sequence_order": step,
                    "delta_t_days": round(dt_primary, 6),
                    "outcome": outcome,
                    "score_norm": score_norm,
                    "help_level": help_level,
                    "item_novelty": novelty,
                    "interaction": item["interaction"],
                    "graph_density": item["graph_density"],
                    "has_witness": has_witness,
                    "study_stage": "current",
                    "dataset_id": "synthetic_kli_mc",
                    "item_irt": {
                        "discrimination": item["discrimination"],
                        "difficulty": item["difficulty"],
                        "guess": item["guess"],
                        "slip": item["slip"],
                    },
                    "true_indep_prob": round(p_indep, 6),
                })

                # Update ground-truth latent state ONLY on witnessed independent events (§3 Pillar 3).
                if has_witness and help_level == "independent":
                    for kc, w in zip(item["kc_ids"], item["kc_weights"]):
                        _, r_prev = _effective_ability(kc, now_days, theta, stability, last_seen_days, kli_of, confusable_of)
                        if outcome == "correct":
                            delta_s = stability[kc] * alpha_space_true * (1.0 - r_prev) * NOVELTY_WEIGHTS[novelty] * w
                            stability[kc] = min(180.0, stability[kc] + max(0.05 * w, delta_s))
                            theta[kc] = min(3.5, theta[kc] + 0.06 * w)
                            # Bounded implicit FIRe stability credit to prerequisite parents.
                            for pid, edge_w in parents_of[kc]:
                                fire_credit = min(0.5, gamma_fire_true * edge_w * max(0.05, delta_s))
                                stability[pid] = min(180.0, stability[pid] + fire_credit)
                        elif outcome == "partial":
                            stability[kc] = max(0.5, stability[kc] * (1.0 - 0.08 * w))
                        else:
                            stability[kc] = max(0.5, stability[kc] * (1.0 - 0.25 * w))
                        last_seen_days[kc] = now_days
                    indep_witnessed_count += 1
                step += 1

            student_meta[sid] = {
                "event_count": step,
                "independent_witnessed_count": indep_witnessed_count,
                "sample_tier": sample_tier_label(indep_witnessed_count),
            }

    return {
        "seed": int(seed),
        "mode": mode,
        "true_kli_params": TRUE_KLI_PARAMS,
        "graph": graph,
        "items": items,
        "unattempted_probes": unattempted_probes,
        "prior_only_concepts": [n["kc_id"] for n in graph["nodes"][-2:]],
        "student_meta": student_meta,
        "events": events,
    }
