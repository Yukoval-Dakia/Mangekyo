"""Expected information from an independent answer to a planning candidate."""
from collections import defaultdict
import math

from cognition import (
    AXES, dimensions, estimate, event_attributions, event_source_key, information, instant, observation_signature,
    omission_matches, unknown,
)

_NOVELTY_SCALE = {"same": 0.7, "isomorphic": 1.0, "transfer": 1.15}
_MAX_DENSE_KCS = 48


def _collect_posteriors(evidence):
    now = instant(evidence["as_of_at"])
    omissions = evidence.get("omissions", [])
    unavailable = {entry["ref"]["id"] for entry in omissions} | set(evidence["constraints"]["locks"])
    groups = defaultdict(dict)
    seen_obs = {}
    for event in evidence["events"]:
        at = instant(event["occurred_at"])
        if at > now or omission_matches(event, omissions):
            continue
        unavailable.add(event["ref"])
        if event["help_level"] != "independent":
            continue
        source_key = event_source_key(event)
        for kc_id, observation, weight, criterion_key in event_attributions(event):
            key = (kc_id, *(observation.get(axis) for axis in AXES), observation["item_novelty"])
            identity = (key, source_key, None if criterion_key is None else (criterion_key, kc_id))
            sig = observation_signature(event, observation, weight)
            if identity in seen_obs:
                if seen_obs[identity] != sig:
                    raise ValueError("conflicting observations of one source in one dimension")
                continue
            seen_obs[identity] = sig
            if observation["outcome"] == "unknown" or weight <= 0:
                continue
            groups[key][(source_key, criterion_key, kc_id)] = (at, observation, weight)

    # Only observations establish a posterior. The cold-start prior used by
    # information() selects a probe without creating an estimate for it.
    posterior_by_dimension = {
        key: estimate(key, observations.values(), now, dynamic=True, graded=True, confidence_weighted=False)
        for key, observations in groups.items()
    }
    return unavailable, posterior_by_dimension


def derive(evidence):
    unavailable, posterior_by_dimension = _collect_posteriors(evidence)
    ranked = []
    seen = set()
    for item in evidence["candidate_pool"]:
        ref = item["ref"]
        if ref in seen:
            raise ValueError("duplicate planning candidate")
        seen.add(ref)
        keys = list(dimensions(item))
        if ref in unavailable or not keys:
            continue
        buckets = [posterior_by_dimension.get(key) for key in keys]
        gain = sum(information(bucket[1] if bucket else None, item["item_novelty"]) for bucket in buckets)
        missing = any(bucket is None or bucket[1] is None for bucket in buckets)
        if missing:
            uncertainty = unknown("missing-independent-scored-evidence")
        elif len(buckets) > 1:
            uncertainty = unknown("multiple-dimensions")
        else:
            uncertainty = buckets[0][0]["uncertainty"]
        ranked.append({"ref": ref, "est_min": item["est_min"], "info_gain": gain / len(keys),
                       "reason_code": "probe-unknown" if missing else "reduce-uncertainty",
                       "uncertainty": uncertainty})
    ranked.sort(key=lambda row: (-row["info_gain"], row["ref"]))
    return {"method_version": "plan/information-gain@1", "ranked_candidates": ranked}


def _candidate_design_rows(item):
    """Build rank-1 observation vectors (kc_id -> loading) and diagnostic identifiability."""
    criteria = item.get("criteria")
    rows = []
    if isinstance(criteria, list) and criteria:
        for criterion in criteria:
            links = criterion.get("kc_links") if isinstance(criterion, dict) else None
            if not isinstance(links, list) or not links:
                continue
            weights = {}
            for link in links:
                kc_id = link.get("kc_id")
                w = float(link.get("weight", 1.0))
                if kc_id and w > 0:
                    weights[kc_id] = weights.get(kc_id, 0.0) + w
            total = sum(weights.values())
            if total > 0:
                rows.append({kc: w / total for kc, w in weights.items()})
    if not rows:
        unique_kcs = list(dict.fromkeys(item["concept_ids"]))
        if unique_kcs:
            w = 1.0 / len(unique_kcs)
            rows.append({kc: w for kc in unique_kcs})
    max_row_kcs = max((len(row) for row in rows), default=1)
    identifiability = round(1.0 / max_row_kcs, 6)
    return rows, identifiability


def _sherman_morrison_gain_and_update(cov, kc_index, rows, weight, commit):
    """Exact Laplace Fisher log-det gain via sequential rank-1 Sherman-Morrison updates."""
    dense = isinstance(cov, list)
    if dense:
        work = cov if commit else [r[:] for r in cov]
        total_log_det = 0.0
        for row in rows:
            nz = [(kc_index[kc], val) for kc, val in row.items() if kc in kc_index]
            if not nz:
                continue
            k = len(work)
            u = [0.0] * k
            for i in range(k):
                acc = 0.0
                wi = work[i]
                for j, val in nz:
                    acc += wi[j] * val
                u[i] = acc
            quad = sum(val * u[j] for j, val in nz)
            if quad <= 0.0:
                continue
            denom = 1.0 + weight * quad
            total_log_det += math.log(denom)
            scale = weight / denom
            if commit or len(rows) > 1:
                for i in range(k):
                    ui = u[i]
                    if ui == 0.0:
                        continue
                    wi = work[i]
                    si = scale * ui
                    for j in range(k):
                        wi[j] -= si * u[j]
        return total_log_det
    # Diagonal fallback when active KC count exceeds dense cap.
    work = cov if commit else dict(cov)
    total_log_det = 0.0
    for row in rows:
        quad = sum((val * val) * work.get(kc, 0.0) for kc, val in row.items())
        if quad <= 0.0:
            continue
        denom = 1.0 + weight * quad
        total_log_det += math.log(denom)
        scale = weight / denom
        if commit or len(rows) > 1:
            for kc, val in row.items():
                var = work.get(kc, 0.0)
                work[kc] = max(1e-6, var - scale * (val * var) * (val * var))
    return total_log_det


def derive_v2(evidence):
    """Joint EIG + Fisher identifiability with submodular greedy selection (plan/information-gain@2)."""
    unavailable, posterior_by_dimension = _collect_posteriors(evidence)
    eligible = []
    seen = set()
    active_kcs = set()
    for item in evidence["candidate_pool"]:
        ref = item["ref"]
        if ref in seen:
            raise ValueError("duplicate planning candidate")
        seen.add(ref)
        keys = list(dimensions(item))
        if ref in unavailable or not keys:
            continue
        rows, identifiability = _candidate_design_rows(item)
        for row in rows:
            active_kcs.update(row.keys())
        active_kcs.update(item["concept_ids"])
        eligible.append((item, keys, rows, identifiability))

    # Build per-KC posterior summary (mean probability & baseline variance) deterministically.
    kc_stats = {}
    for (kc_id, *_rest), bucket in sorted(posterior_by_dimension.items(), key=lambda kv: tuple("" if x is None else str(x) for x in kv[0])):
        if bucket is None or bucket[1] is None:
            continue
        alpha, beta = bucket[1]
        p = alpha / (alpha + beta)
        unc = bucket[0]["uncertainty"]
        width = (unc["high"] - unc["low"]) if unc["kind"] == "interval" else 0.8
        var = min(1.0, max(0.04, (width / 0.5) ** 2))
        prev = kc_stats.get(kc_id)
        if prev is None or var > prev[1]:
            kc_stats[kc_id] = (p, var)

    # KST prerequisite frontier factor: prefer unknown KCs whose prerequisites are already observed and non-failing.
    prereqs_of = defaultdict(set)
    graph = evidence.get("concept_graph")
    if isinstance(graph, dict):
        for edge in graph.get("edges", []):
            if edge.get("kind") == "prereq_of":
                prereqs_of[edge["to_kc_id"]].add(edge["from_kc_id"])

    kc_frontier_scale = {}
    for kc_id in active_kcs:
        prereqs = prereqs_of.get(kc_id)
        if kc_id in kc_stats:
            kc_frontier_scale[kc_id] = 1.0
        elif not prereqs or all(pr in kc_stats and kc_stats[pr][0] >= 0.5 for pr in prereqs):
            kc_frontier_scale[kc_id] = 1.15
        else:
            kc_frontier_scale[kc_id] = 0.78

    kc_order = sorted(active_kcs)
    kc_index = {kc: idx for idx, kc in enumerate(kc_order)}
    if len(kc_order) <= _MAX_DENSE_KCS:
        k = len(kc_order)
        cov = [[0.0] * k for _ in range(k)]
        for idx, kc in enumerate(kc_order):
            base_var = kc_stats[kc][1] if kc in kc_stats else 1.0
            cov[idx][idx] = base_var
    else:
        cov = {kc: (kc_stats[kc][1] if kc in kc_stats else 1.0) for kc in kc_order}

    # Precompute static per-candidate metadata.
    prepared = []
    for item, keys, rows, identifiability in eligible:
        buckets = [posterior_by_dimension.get(key) for key in keys]
        missing = any(bucket is None or bucket[1] is None for bucket in buckets)
        if missing:
            uncertainty = unknown("missing-independent-scored-evidence")
        elif len(buckets) > 1:
            uncertainty = unknown("multiple-dimensions")
        else:
            uncertainty = buckets[0][0]["uncertainty"]

        # Expected Bernoulli Fisher information weight p*(1-p)*a^2*novelty.
        probs = [kc_stats[kc][0] if kc in kc_stats else 0.5 for kc in dict.fromkeys(item["concept_ids"])]
        mean_p = sum(probs) / len(probs)
        bernoulli_info = max(0.08, 4.0 * mean_p * (1.0 - mean_p))
        item_model = item.get("item_model") or {}
        disc = float(item_model.get("discrimination", 1.0))
        disc = min(2.5, max(0.3, disc))
        novelty_scale = _NOVELTY_SCALE.get(item["item_novelty"], 1.0)
        weight = bernoulli_info * (disc * disc) * novelty_scale
        frontier_factor = sum(kc_frontier_scale.get(kc, 1.0) for kc in dict.fromkeys(item["concept_ids"])) / len(dict.fromkeys(item["concept_ids"]))
        prepared.append({
            "item": item,
            "rows": rows,
            "identifiability": identifiability,
            "missing": missing,
            "uncertainty": uncertainty,
            "weight": weight,
            "frontier_factor": frontier_factor,
        })

    # Sequential submodular greedy selection updating inverse Fisher covariance after each pick.
    remaining = list(prepared)
    ranked = []
    budget_aware = evidence.get("constraints", {}).get("budget_min") is not None
    step = 0
    while remaining:
        step += 1
        best_idx = 0
        best_tuple = None
        best_metrics = None
        for idx, cand in enumerate(remaining):
            fisher_gain = _sherman_morrison_gain_and_update(cov, kc_index, cand["rows"], cand["weight"], commit=False)
            joint_eig = 0.5 * fisher_gain
            effective = joint_eig * cand["frontier_factor"]
            if budget_aware:
                time_denom = max(1.0, cand["item"]["est_min"] ** 0.25)
                score = (1.0 - math.exp(-effective)) / time_denom
            else:
                score = 1.0 - math.exp(-effective)
            info_gain = min(1.0, max(0.0, score))
            order_key = (round(score, 9), cand["identifiability"], -cand["item"]["est_min"], cand["item"]["ref"])
            # Maximize score & identifiability, minimize est_min, lexicographic ref tie-break.
            cmp_key = (order_key[0], order_key[1], order_key[2])
            if best_tuple is None or cmp_key > best_tuple[0] or (cmp_key == best_tuple[0] and order_key[3] < best_tuple[1]):
                best_tuple = (cmp_key, order_key[3])
                best_idx = idx
                best_metrics = (fisher_gain, joint_eig, info_gain)
        chosen = remaining.pop(best_idx)
        _sherman_morrison_gain_and_update(cov, kc_index, chosen["rows"], chosen["weight"], commit=True)
        fisher_gain, joint_eig, info_gain = best_metrics
        item = chosen["item"]
        ranked.append({
            "ref": item["ref"],
            "est_min": item["est_min"],
            "info_gain": round(info_gain, 6),
            "reason_code": "probe-unknown" if chosen["missing"] else "reduce-uncertainty",
            "uncertainty": chosen["uncertainty"],
            "joint_eig": round(max(0.0, joint_eig), 6),
            "fisher_gain": round(max(0.0, fisher_gain), 6),
            "identifiability": chosen["identifiability"],
            "marginal_rank": step,
        })
    return {"method_version": "plan/information-gain@2", "ranked_candidates": ranked}
