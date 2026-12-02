"""learner/cognition@4: Pure Python stdlib unified cognition, graph prior, and KLI power-law engine.

Implements:
- Criterion-first multi-KC attribution (Soft-AND conjunctive / compensatory + g/s separation + Quasi-Binomial partial credit)
- Gradient-sensitivity responsibility allocation + Laplace covariance & unlocalized multi-KC diagnostics
- Kahn DAG cycle detection + forward prerequisite hierarchy prior + cross-axis partial pooling
- Strict bounded backward FIRe implicit stability renewal (zero floor removed; implicit_fire auditable; never observed)
- Bounded Beam Search KST frontier
- Unified single-source KLI power-law forgetting + confusion interference (exact R_c(0) == 1.0)
- Strict independent vs assisted separation (zero assisted contamination)
- Tiered Empirical Bayes MAP (N < 30 prior_locked; 30 <= N < 500 regularized_map with log_kappa/alpha_space/delta_slip;
  N >= 500 individualized_map adding Newton-MAP delta_log_s_kc & delta_b_item)
- Strict tristate beliefs_v2 (observed / prior_belief / unknown) and V1 state_vector projection invariant
"""
import calendar
import re
from collections import defaultdict, deque
from datetime import datetime, timezone
from math import exp, fsum, log, sqrt

from cognition import (
    AXES,
    CROSSING,
    DAY_SECONDS,
    ERROR_LOSS,
    NOVELTY,
    entropy,
    event_source_key,
    omission_matches,
    parse_ref_key,
    unknown,
)
from priors_v4 import KLI_PROFILES, load_prior_bundle, load_shipped_prior_bundle, prior_bundle_summary

_USE_SHIPPED_DEFAULT = object()

DEFAULT_KLI = "procedural_fluency"
RHO_GRAPH = 0.55
TAU_AXIS = 0.45
LAMBDA_INTERFERENCE = 0.85
ALPHA_SPACE = 0.65
GAMMA_FIRE = 0.45
BASE_STABILITY_DAYS = 2.5
MIN_STABILITY_DAYS = 0.5
MAX_STABILITY_DAYS = 365.0
BEAM_WIDTH = 16
MAX_PROPAGATION_DEPTH = 8
MAX_JOINT_BLOCK = 16
EPS = 1e-9

_TS_RE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z\Z")

# 9-point Gauss-Hermite nodes x_m = sqrt(2)*t_m and weights w_m = tilde_w_m / sqrt(pi)
_SQRT2 = sqrt(2.0)
_SQRT_PI = sqrt(3.14159265358979323846)
_GH_PHYS = (
    (-3.1909932017815279, 0.0000396069772633),
    (-2.2665805845318431, 0.0049436242755369),
    (-1.4685532892166680, 0.0884745273943766),
    (-0.7235510187528376, 0.4326515590025558),
    (0.0, 0.7202352156060510),
    (0.7235510187528376, 0.4326515590025558),
    (1.4685532892166680, 0.0884745273943766),
    (2.2665805845318431, 0.0049436242755369),
    (3.1909932017815279, 0.0000396069772633),
)
GH_NODES = tuple(t * _SQRT2 for t, _ in _GH_PHYS)
_raw_w = [w / _SQRT_PI for _, w in _GH_PHYS]
_w_sum = fsum(_raw_w)
GH_WEIGHTS = tuple(w / _w_sum for w in _raw_w)

KNOWLEDGE_FORMS = {
    "memory_discrimination": "contrast_card",
    "procedural_fluency": "faded_micro_drill",
    "principle_intuition": "plain_intuition_with_live_diagram",
    "open_construction": "rubric_draft_bench",
}


def _ts_to_days(value, cache):
    cached = cache.get(value)
    if cached is not None:
        return cached
    m = _TS_RE.match(value)
    if m is not None:
        sec = calendar.timegm((
            int(m.group(1)), int(m.group(2)), int(m.group(3)),
            int(m.group(4)), int(m.group(5)), int(m.group(6)),
        ))
        frac = m.group(7)
        if frac:
            sec += int(frac.ljust(3, "0")) * 0.001
        days = sec / DAY_SECONDS
    else:
        body = value.removesuffix("Z")
        seconds, dot, fraction = body.partition(".")
        if dot:
            seconds += "." + fraction.ljust(3, "0")
        days = datetime.fromisoformat(seconds + "+00:00").timestamp() / DAY_SECONDS
    cache[value] = days
    return days


def _days_to_iso(days):
    dt = datetime.fromtimestamp(days * DAY_SECONDS, tz=timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _clamp(value, low, high):
    return low if value < low else (high if value > high else value)


def _sigmoid(x):
    if x >= 0.0:
        return 1.0 / (1.0 + exp(-60.0 if x > 60.0 else -x))
    z = exp(-60.0 if x < -60.0 else x)
    return z / (1.0 + z)


def _item_response(theta, a, b, g, s):
    return g + (1.0 - g - s) * _sigmoid(a * (theta - b))


def _gh_predict(mean, std, a, b, g, s):
    std = 0.0 if std < 0.0 else std
    prob = 0.0
    for i in range(9):
        prob += GH_WEIGHTS[i] * (g + (1.0 - g - s) * _sigmoid(a * (mean + std * GH_NODES[i] - b)))
    prob = _clamp(prob, 0.0, 1.0)
    low = _clamp(_item_response(mean - 1.96 * std, a, b, g, s), 0.0, 1.0)
    high = _clamp(_item_response(mean + 1.96 * std, a, b, g, s), 0.0, 1.0)
    if low > prob:
        low = prob
    if high < prob:
        high = prob
    return prob, (low, high)


def _clamp_item_model(raw, default_irt):
    if isinstance(raw, dict):
        a = _clamp(float(raw.get("discrimination", default_irt[0])), 0.25, 4.0)
        b = _clamp(float(raw.get("difficulty", default_irt[1])), -6.0, 6.0)
        g = _clamp(float(raw.get("guess", default_irt[2])), 0.0, 0.4)
        s = _clamp(float(raw.get("slip", default_irt[3])), 0.0, 0.4)
        if g + s > 0.8:
            scale = 0.8 / (g + s)
            g *= scale
            s *= scale
        return (a, b, g, s)
    return default_irt


def _effective_slip(g, s, delta_slip):
    s_eff = s + delta_slip
    max_s = 0.4 if 0.8 - g > 0.4 else 0.8 - g
    return _clamp(s_eff, 0.0, max_s)


def _base_retention(dt_days, stability, kappa, gamma):
    if dt_days <= 0.0:
        return 1.0
    denom = stability * kappa
    if denom < EPS:
        denom = EPS
    return (1.0 + dt_days / denom) ** (-gamma)


def _retention_with_interference(dt_days, stability, kappa, gamma, interference):
    if dt_days <= 0.0:
        return 1.0
    denom = stability * kappa
    if denom < EPS:
        denom = EPS
    eff_dt = dt_days * exp(_clamp(LAMBDA_INTERFERENCE * (0.0 if interference < 0.0 else interference), 0.0, 20.0))
    return (1.0 + eff_dt / denom) ** (-gamma)


def _cholesky_solve(matrix, rhs):
    n = len(matrix)
    L = [[0.0] * n for _ in range(n)]
    for i in range(n):
        row_i = L[i]
        m_i = matrix[i]
        for j in range(i + 1):
            row_j = L[j]
            total = 0.0
            for k in range(j):
                total += row_i[k] * row_j[k]
            if i == j:
                diag = m_i[i] - total
                row_i[j] = sqrt(diag if diag > 1e-12 else 1e-12)
            else:
                row_i[j] = (m_i[j] - total) / row_j[j]
    y = [0.0] * n
    for i in range(n):
        row_i = L[i]
        total = 0.0
        for k in range(i):
            total += row_i[k] * y[k]
        y[i] = (rhs[i] - total) / row_i[i]
    x = [0.0] * n
    for i in range(n - 1, -1, -1):
        total = 0.0
        for k in range(i + 1, n):
            total += L[k][i] * x[k]
        x[i] = (y[i] - total) / L[i][i]
    return x


def _invert_spd(matrix):
    n = len(matrix)
    inv = [[0.0] * n for _ in range(n)]
    for col in range(n):
        e = [1.0 if i == col else 0.0 for i in range(n)]
        sol = _cholesky_solve(matrix, e)
        for row in range(n):
            inv[row][col] = sol[row]
    return inv


def _extract_fact_ref(event):
    fact_ref = event.get("fact_ref")
    if isinstance(fact_ref, dict) and isinstance(fact_ref.get("id"), str) and type(fact_ref.get("rev")) is int:
        return {"id": fact_ref["id"], "rev": fact_ref["rev"]}
    base, _ = parse_ref_key(event["ref"])
    return {"id": base, "rev": event["rev"]}


def _eval_criterion_idx(theta, links, a, b, g, s, is_comp, ext_term=0.0):
    """Fast integer-indexed evaluation -> (p, dq_list, dp_list).

    `ext_term` holds the exact fixed contribution of out-of-block KCs when a
    large connected component is partitioned into bounded blocks: linear logit
    sum for compensatory criteria, or log-probability sum for Soft-AND.
    """
    one_m_gs = 1.0 - g - s
    m = len(links)
    if is_comp:
        z = ext_term
        for idx, w, off in links:
            z += w * a * (theta[idx] + off - b)
        q = _sigmoid(z)
        common = q * (1.0 - q) * a
        dq = [common * w for _, w, _ in links]
    else:
        q_kcs = [0.0] * m
        log_q = ext_term
        for i in range(m):
            idx, w, off = links[i]
            q_c = _sigmoid(a * (theta[idx] + off - b))
            q_kcs[i] = q_c
            log_q += w * log(q_c if q_c > EPS else EPS)
        q = exp(log_q)
        qa = q * a
        dq = [qa * links[i][1] * (1.0 - q_kcs[i]) for i in range(m)]
    p = g + one_m_gs * q
    if p < EPS:
        p = EPS
    elif p > 1.0 - EPS:
        p = 1.0 - EPS
    dp = [one_m_gs * v for v in dq]
    return p, dq, dp


def _parse_graph(slice_data):
    graph = slice_data.get("concept_graph")
    nodes_meta = {}
    if graph:
        for node in graph.get("nodes", ()):
            kc_id = node["kc_id"]
            kli = node.get("kli_profile", DEFAULT_KLI)
            if kli not in KLI_PROFILES:
                kli = DEFAULT_KLI
            nodes_meta[kc_id] = {
                "kli_profile": kli,
                "study_stage": node.get("study_stage"),
                "target_level": node.get("target_level"),
            }

    raw_prereq_in = defaultdict(list)
    fire_parents = defaultdict(list)
    confusion_neighbors = defaultdict(list)
    all_dag_nodes = set(nodes_meta.keys())
    dag_edges = []

    if graph:
        for edge in graph.get("edges", ()):
            u = edge["from_kc_id"]
            v = edge["to_kc_id"]
            kind = edge["kind"]
            weight = _clamp(float(edge["weight"]), 0.0, 1.0)
            verified = bool(edge.get("verified", False))
            ref = edge["ref"]
            all_dag_nodes.add(u)
            all_dag_nodes.add(v)
            if kind in ("confuses_with", "contrasts_with"):
                if u != v and weight > 0.0:
                    eff_w = weight if verified else 0.5 * weight
                    confusion_neighbors[u].append((v, eff_w))
                    confusion_neighbors[v].append((u, eff_w))
            elif kind in ("prereq_of", "subskill_of"):
                eff_w = weight if verified else 0.5 * weight
                dag_edges.append((u, v, kind, eff_w, verified, ref))
                raw_prereq_in[v].append((u, eff_w, kind, verified, ref))
                if kind == "prereq_of" and verified and eff_w > 0.0 and u != v:
                    fire_parents[v].append((u, eff_w, ref))

    prereq_in = defaultdict(list)
    for v, edges in raw_prereq_in.items():
        w_sum = fsum(e[1] for e in edges)
        scale = 1.0 / w_sum if w_sum > 1.0 else 1.0
        for u, eff_w, kind, verified, ref in edges:
            prereq_in[v].append((u, eff_w * scale, kind, verified, ref))

    adj = defaultdict(list)
    self_loop_nodes = set()
    for u, v, _, _, _, _ in dag_edges:
        if u == v:
            self_loop_nodes.add(u)
        adj[u].append(v)

    # Iterative Tarjan SCC to isolate ONLY true cycle nodes (len(scc) > 1 or self-loop),
    # keeping downstream acyclic nodes free to use their own direct evidence.
    index_counter = 0
    indices = {}
    lowlink = {}
    on_stack = set()
    tarjan_stack = []
    cyclic_nodes = set(self_loop_nodes)
    for start in sorted(all_dag_nodes):
        if start in indices:
            continue
        call_stack = [(start, iter(sorted(adj.get(start, ()))))]
        indices[start] = lowlink[start] = index_counter
        index_counter += 1
        tarjan_stack.append(start)
        on_stack.add(start)
        while call_stack:
            v, it = call_stack[-1]
            try:
                w = next(it)
            except StopIteration:
                call_stack.pop()
                if lowlink[v] == indices[v]:
                    scc = []
                    while True:
                        node = tarjan_stack.pop()
                        on_stack.remove(node)
                        scc.append(node)
                        if node == v:
                            break
                    if len(scc) > 1:
                        cyclic_nodes.update(scc)
                if call_stack:
                    parent = call_stack[-1][0]
                    if lowlink[v] < lowlink[parent]:
                        lowlink[parent] = lowlink[v]
                continue
            if w not in indices:
                indices[w] = lowlink[w] = index_counter
                index_counter += 1
                tarjan_stack.append(w)
                on_stack.add(w)
                call_stack.append((w, iter(sorted(adj.get(w, ())))))
            elif w in on_stack:
                if indices[w] < lowlink[v]:
                    lowlink[v] = indices[w]

    # Kahn topological sort over the acyclic subgraph (excluding true cyclic_nodes).
    acyclic_nodes = all_dag_nodes - cyclic_nodes
    indegree = {kc: 0 for kc in acyclic_nodes}
    acyclic_adj = defaultdict(list)
    for u, v, _, _, _, _ in dag_edges:
        if u in acyclic_nodes and v in acyclic_nodes:
            acyclic_adj[u].append(v)
            indegree[v] += 1

    queue = deque(sorted(kc for kc, deg in indegree.items() if deg == 0))
    topo_order = []
    while queue:
        u = queue.popleft()
        topo_order.append(u)
        next_ready = []
        for v in sorted(acyclic_adj.get(u, ())):
            indegree[v] -= 1
            if indegree[v] == 0:
                next_ready.append(v)
        if next_ready:
            queue = deque(sorted(list(queue) + next_ready))

    cyclic_edge_refs = sorted({
        ref["id"] for u, v, _, _, _, ref in dag_edges if u in cyclic_nodes or v in cyclic_nodes
    })
    return {
        "nodes_meta": nodes_meta,
        "prereq_in": prereq_in,
        "fire_parents": fire_parents,
        "confusion_neighbors": confusion_neighbors,
        "topo_order": topo_order,
        "cyclic_nodes": cyclic_nodes,
        "cyclic_edge_refs": cyclic_edge_refs,
    }


def _extract_observations(slice_data, now_days, default_irt, ts_cache):
    omissions = slice_data.get("omissions") or ()
    has_omissions = bool(omissions)
    independent_obs = []
    assisted_by_kc = defaultdict(list)
    unmapped_multi_kc = []
    qualitative_by_kc = defaultdict(list)
    high_conf_errors_by_kc = defaultdict(set)
    anomalies_by_stage = defaultdict(set)
    axis_events_seen = defaultdict(list)
    all_event_kcs = set()
    seen_identities = {}

    for event in slice_data["events"]:
        at_days = _ts_to_days(event["occurred_at"], ts_cache)
        if at_days > now_days:
            continue
        if has_omissions and omission_matches(event, omissions):
            continue
        if "exam_pacing" in event or "exam_pacing_item" in event:
            continue
        help_level = event["help_level"]
        is_independent = help_level == "independent"
        novelty = event["item_novelty"]
        axes = (event.get("representation"), event.get("context"), event.get("method"))
        fact_ref = _extract_fact_ref(event)
        ev_ref = (event["ref"], event["rev"])
        source_key = event_source_key(event)
        item_id = event.get("item_id")
        item_model = _clamp_item_model(event.get("item_model"), default_irt)
        confidence = event.get("confidence")

        criteria = event.get("criteria")
        has_any_criterion_links = False
        linked_criteria = []
        if isinstance(criteria, list):
            for idx, criterion in enumerate(criteria):
                if not isinstance(criterion, dict):
                    continue
                links = criterion.get("kc_links")
                if not isinstance(links, list) or not links:
                    continue
                # Canonically sort kc_links by (kc_id, role, source) so link permutation
                # never breaks deduplication or produces order-dependent results.
                sorted_raw = sorted(
                    (
                        (lnk["kc_id"], lnk.get("role", ""), lnk.get("source", ""), float(lnk["weight"]))
                        for lnk in links
                        if isinstance(lnk, dict) and isinstance(lnk.get("kc_id"), str)
                        and type(lnk.get("weight")) in (int, float)
                    ),
                    key=lambda item: (item[0], item[1], item[2]),
                )
                if not sorted_raw:
                    continue
                has_any_criterion_links = True
                merged_pos = {}
                all_linked_kcs = []
                for kc_id, _, _, w in sorted_raw:
                    if kc_id not in all_linked_kcs:
                        all_linked_kcs.append(kc_id)
                    if w > 0.0:
                        merged_pos[kc_id] = merged_pos.get(kc_id, 0.0) + w
                if merged_pos:
                    valid_links = [(kc_id, merged_pos[kc_id]) for kc_id in sorted(merged_pos)]
                    linked_criteria.append((idx, criterion, valid_links))
                else:
                    # Explicit zero-weight criterion mapping: record axis presence as non-observed
                    # and NEVER fall back to whole-event concept_ids!
                    for kc_id in all_linked_kcs:
                        all_event_kcs.add(kc_id)
                        axis_events_seen[(kc_id, *axes, novelty)].append((at_days, ev_ref, False))

        if has_any_criterion_links:
            for idx, criterion, valid_links in linked_criteria:
                cid = criterion.get("criterion_id") or f"criterion-{idx}"
                w_sum = fsum(w for _, w in valid_links)
                norm_links = tuple((kc, round(w / w_sum, 12)) for kc, w in valid_links)
                outcome = criterion.get("outcome")
                maximum = criterion.get("maximum")
                earned = criterion.get("earned")
                error_stage = criterion.get("error_stage")
                interaction = criterion.get("interaction") or "conjunctive"
                for kc, _ in norm_links:
                    all_event_kcs.add(kc)
                    axis_events_seen[(kc, *axes, novelty)].append((at_days, ev_ref, is_independent))
                if maximum is None or outcome not in ("correct", "incorrect", "partial"):
                    for kc, _ in norm_links:
                        qualitative_by_kc[kc].append(fact_ref)
                    continue
                score_norm = criterion.get("score_norm")
                has_pos_max = type(maximum) in (int, float) and float(maximum) > 0.0
                has_explicit_full = (
                    (score_norm is not None and float(score_norm) >= 1.0 - 1e-9)
                    or (has_pos_max and type(earned) in (int, float) and float(earned) >= float(maximum) - 1e-9)
                )
                fire_eligible_score = (not has_pos_max) or has_explicit_full
                if score_norm is not None:
                    y = _clamp(float(score_norm), 0.0, 1.0)
                elif has_pos_max and type(earned) in (int, float):
                    y = _clamp(float(earned) / float(maximum), 0.0, 1.0)
                else:
                    y = 1.0 if outcome == "correct" else (0.5 if outcome == "partial" else 0.0)
                if outcome == "incorrect" and confidence is not None and confidence >= 0.8:
                    anomalies_by_stage[error_stage].add(ev_ref)
                    for kc, _ in norm_links:
                        high_conf_errors_by_kc[kc].add(ev_ref)
                identity = (source_key, cid, norm_links, axes, novelty)
                sig = (at_days, y, float(score_norm) if score_norm is not None else None,
                       fire_eligible_score, outcome, help_level, error_stage, item_model, interaction)
                if identity in seen_identities:
                    if seen_identities[identity] != sig:
                        raise ValueError("conflicting observations of one source in one dimension")
                    continue
                seen_identities[identity] = sig
                item_key = item_id if isinstance(item_id, str) and item_id else f"crit:{cid}"
                obs = {
                    "at_days": at_days,
                    "source_key": source_key,
                    "criterion_id": cid,
                    "item_key": item_key,
                    "kc_links": norm_links,
                    "is_comp": interaction == "compensatory",
                    "y": y,
                    "score_norm": float(score_norm) if score_norm is not None else None,
                    "fire_eligible_score": fire_eligible_score,
                    "outcome": outcome,
                    "novelty": novelty,
                    "axes": axes,
                    "error_stage": error_stage,
                    "item_model": item_model,
                    "fact_ref": fact_ref,
                    "ev_ref": ev_ref,
                    "help_level": help_level,
                    "confidence": confidence,
                    "attribution_mode": "criterion",
                }
                if is_independent:
                    independent_obs.append(obs)
                else:
                    for kc, _ in norm_links:
                        assisted_by_kc[kc].append(obs)
            continue

        # Fallback path: no criterion kc_links present
        concepts = sorted(set(event["concept_ids"]))
        for kc in concepts:
            all_event_kcs.add(kc)
            axis_events_seen[(kc, *axes, novelty)].append((at_days, ev_ref, is_independent))
        outcome = event["outcome"]
        error_stage = event.get("error_stage")
        if outcome == "incorrect" and confidence is not None and confidence >= 0.8:
            anomalies_by_stage[error_stage].add(ev_ref)
            for kc in concepts:
                high_conf_errors_by_kc[kc].add(ev_ref)
        if outcome not in ("correct", "incorrect", "partial") or not concepts:
            continue
        score_norm = event.get("score_norm")
        if score_norm is not None:
            y = _clamp(float(score_norm), 0.0, 1.0)
        else:
            y = 1.0 if outcome == "correct" else (0.5 if outcome == "partial" else 0.0)
        if len(concepts) == 1 and event.get("attribution_status") != "unknown":
            kc = concepts[0]
            identity = (source_key, "single_kc_fallback", ((kc, 1.0),), axes, novelty)
            sig = (at_days, y, float(score_norm) if score_norm is not None else None,
                   outcome, help_level, error_stage, item_model, "conjunctive")
            if identity in seen_identities:
                if seen_identities[identity] != sig:
                    raise ValueError("conflicting observations of one source in one dimension")
                continue
            seen_identities[identity] = sig
            item_key = item_id if isinstance(item_id, str) and item_id else f"kc:{kc}:{novelty}"
            obs = {
                "at_days": at_days,
                "source_key": source_key,
                "criterion_id": "single_kc_fallback",
                "item_key": item_key,
                "kc_links": ((kc, 1.0),),
                "is_comp": False,
                "y": y,
                "score_norm": float(score_norm) if score_norm is not None else None,
                "outcome": outcome,
                "novelty": novelty,
                "axes": axes,
                "error_stage": error_stage,
                "item_model": item_model,
                "fact_ref": fact_ref,
                "ev_ref": ev_ref,
                "help_level": help_level,
                "confidence": confidence,
                "attribution_mode": "single_kc_fallback",
            }
            if is_independent:
                independent_obs.append(obs)
            else:
                assisted_by_kc[kc].append(obs)
        elif len(concepts) > 1:
            unmapped_multi_kc.append({
                "at_days": at_days,
                "kc_ids": tuple(concepts),
                "y": y,
                "outcome": outcome,
                "fact_ref": fact_ref,
                "ev_ref": ev_ref,
                "is_independent": is_independent,
            })

    independent_obs.sort(key=lambda o: (
        o["at_days"], o["source_key"], o["criterion_id"],
        tuple(a or "" for a in o["axes"]), o["novelty"],
    ))
    return {
        "independent_obs": independent_obs,
        "assisted_by_kc": assisted_by_kc,
        "unmapped_multi_kc": unmapped_multi_kc,
        "qualitative_by_kc": qualitative_by_kc,
        "high_conf_errors_by_kc": high_conf_errors_by_kc,
        "anomalies_by_stage": anomalies_by_stage,
        "axis_events_seen": axis_events_seen,
        "all_event_kcs": all_event_kcs,
    }


def _confidence_weight(obs):
    conf = obs.get("confidence")
    if conf is not None and conf <= 0.35 and obs["y"] >= 0.5:
        return 0.35
    return 1.0


def _stability_step(s_cur, dt, r_pre, y, w_eff, err_loss, w_link, alpha_space):
    if y >= 0.5:
        if dt is None or dt <= 0.0:
            return s_cur, 0.0
        damp = (s_cur / BASE_STABILITY_DAYS) ** (-0.20)
        if dt >= 0.25:
            inc = (1.0 - r_pre) * damp * w_eff * y * w_link
            mult = 1.0 + alpha_space * inc
            return min(MAX_STABILITY_DAYS, s_cur * mult), inc / mult
        # FSRS-6 smooth short-term consolidation for same-day reviews (0 < dt < 0.25d)
        short_mult = exp(0.08 * ((dt / 0.25) ** 0.5) * damp * w_eff * y * w_link)
        return min(MAX_STABILITY_DAYS, s_cur * short_mult), 0.0
    return max(MIN_STABILITY_DAYS, s_cur * (1.0 - 0.30 * (1.0 - y) * err_loss * w_link)), 0.0


def _fit_empirical_bayes_params(valid_obs, kli_by_kc, kli_profiles):
    """Fast tiered Empirical Bayes MAP using integer-indexed analytic Newton steps."""
    n_eff = len(valid_obs)
    if n_eff == 0:
        return {
            "fit_status": "unknown",
            "effective_evidence": 0.0,
            "log_kappa": 0.0,
            "alpha_space": ALPHA_SPACE,
            "delta_slip": 0.0,
            "per_kc_log_s": {},
            "per_item_delta_b": {},
            "regularization_strength": 10.0,
            "parameter_bounds": {
                "log_kappa": [0.0, 0.0],
                "alpha_space": [ALPHA_SPACE, ALPHA_SPACE],
                "delta_slip": [0.0, 0.0],
                "theta": [-6.0, 6.0],
            },
        }
    if n_eff < 30:
        return {
            "fit_status": "prior_locked",
            "effective_evidence": float(n_eff),
            "log_kappa": 0.0,
            "alpha_space": ALPHA_SPACE,
            "delta_slip": 0.0,
            "per_kc_log_s": {},
            "per_item_delta_b": {},
            "regularization_strength": 10.0,
            "parameter_bounds": {
                "log_kappa": [0.0, 0.0],
                "alpha_space": [ALPHA_SPACE, ALPHA_SPACE],
                "delta_slip": [0.0, 0.0],
                "theta": [-6.0, 6.0],
            },
        }

    fit_status = "individualized_map" if n_eff >= 500 else "regularized_map"
    reg_strength = 0.5 if fit_status == "individualized_map" else 2.0

    # Pre-index KCs & pack observations into compact flat tuples for < 2 ms execution.
    kc_list = sorted({kc for obs in valid_obs for kc, _ in obs["kc_links"]})
    kc_to_idx = {kc: i for i, kc in enumerate(kc_list)}
    n_kcs = len(kc_list)
    kc_mu = [kli_profiles[kli_by_kc[kc]]["mu"] for kc in kc_list]
    kc_kappa = [kli_profiles[kli_by_kc[kc]]["kappa"] for kc in kc_list]
    kc_gamma = [kli_profiles[kli_by_kc[kc]]["gamma"] for kc in kc_list]
    kc_psi = [kli_profiles[kli_by_kc[kc]]["psi"] for kc in kc_list]

    packed = []
    for obs in valid_obs:
        a, b, g, s = obs["item_model"]
        links_i = tuple((kc_to_idx[kc], w) for kc, w in obs["kc_links"])
        packed.append((
            obs["at_days"], obs["y"], NOVELTY[obs["novelty"]] * _confidence_weight(obs), a, b, g, s, obs["is_comp"], obs["item_key"], links_i
        ))

    log_k = 0.0
    alpha_s = ALPHA_SPACE
    delta_slip = 0.0
    reg_slip = reg_strength * 25.0
    is_indiv = fit_status == "individualized_map"
    kc_records = None
    item_records = None

    # Analytic gradient + diagonal damped Newton over (log_kappa, alpha_space, delta_slip).
    max_iters = 4
    for it in range(max_iters):
        exp_lk = exp(log_k)
        stab = [BASE_STABILITY_DAYS] * n_kcs
        last_t = [-1e18] * n_kcs
        theta = list(kc_mu)
        counts = [0.0] * n_kcs
        ds_dalpha = [0.0] * n_kcs
        gk = -reg_strength * log_k
        hk = reg_strength
        ga = -reg_strength * (alpha_s - ALPHA_SPACE)
        ha = reg_strength
        gs = -reg_slip * delta_slip
        hs = reg_slip
        collect = is_indiv and it == max_iters - 1
        if collect:
            kc_records = [[] for _ in range(n_kcs)]
            item_records = defaultdict(list)

        for at_d, y, w_nov, a, b, g, s, is_comp, item_key, links_i in packed:
            s_eff = _effective_slip(g, s, delta_slip)
            one_m_gs = 1.0 - g - s_eff
            log_q = 0.0
            z_comp = 0.0
            sum_dq_lk = 0.0
            sum_dq_al = 0.0
            r_pres = []
            dts = []
            single_link = len(links_i) == 1
            for ci, w in links_i:
                prev = last_t[ci]
                sc = stab[ci]
                if prev < -1e17:
                    dt = 0.0
                    dt_raw = None
                    r_pre = 1.0
                    u_ratio = 0.0
                else:
                    dt = at_d - prev
                    if dt < 0.0:
                        dt = 0.0
                    dt_raw = dt
                    denom = sc * kc_kappa[ci] * exp_lk
                    if denom < EPS:
                        denom = EPS
                    u = dt / denom
                    r_pre = (1.0 + u) ** (-kc_gamma[ci])
                    u_ratio = u / (1.0 + u)
                r_pres.append(r_pre)
                dts.append(dt_raw)
                th_c = theta[ci]
                th_eff = th_c + kc_psi[ci] * log(r_pre if r_pre > EPS else EPS)
                if collect and single_link:
                    kc_records[ci].append((dt, sc, th_c, y, w_nov, a, b, g, s_eff))
                    item_records[item_key].append((th_eff, y, w_nov, a, b, g, s_eff))
                if is_comp:
                    z_comp += w * a * (th_eff - b)
                    if u_ratio > 0.0:
                        sens = w * a * kc_psi[ci] * kc_gamma[ci] * u_ratio
                        sum_dq_lk += sens
                        sum_dq_al += sens * ds_dalpha[ci]
                else:
                    q_c = _sigmoid(a * (th_eff - b))
                    log_q += w * log(q_c if q_c > EPS else EPS)
                    if u_ratio > 0.0:
                        sens = w * a * (1.0 - q_c) * kc_psi[ci] * kc_gamma[ci] * u_ratio
                        sum_dq_lk += sens
                        sum_dq_al += sens * ds_dalpha[ci]
            if is_comp:
                q = _sigmoid(z_comp)
                dq_scale = one_m_gs * q * (1.0 - q)
            else:
                q = exp(log_q)
                dq_scale = one_m_gs * q
            p = g + one_m_gs * q
            if p < EPS:
                p = EPS
            elif p > 1.0 - EPS:
                p = 1.0 - EPS
            inv_var = w_nov / (p * (1.0 - p))
            resid = (y - p) * inv_var
            dp_lk = dq_scale * sum_dq_lk
            dp_al = dq_scale * sum_dq_al
            dp_sl = -q
            gk += resid * dp_lk
            hk += inv_var * dp_lk * dp_lk
            ga += resid * dp_al
            ha += inv_var * dp_al * dp_al
            gs += resid * dp_sl
            hs += inv_var * dp_sl * dp_sl

            for idx_pos, (ci, w) in enumerate(links_i):
                s_next, ds_da = _stability_step(stab[ci], dts[idx_pos], r_pres[idx_pos], y, w_nov, 1.0, w, alpha_s)
                stab[ci] = s_next
                if ds_da > 0.0:
                    ds_dalpha[ci] = min(8.0, ds_dalpha[ci] + ds_da)
                last_t[ci] = at_d
                counts[ci] += w * w_nov
                lr = 0.45 / (1.0 + 0.25 * counts[ci])
                theta[ci] = _clamp(theta[ci] + lr * w * (y - p), -6.0, 6.0)

        dk = _clamp(gk / hk, -0.35, 0.35)
        da = _clamp(ga / ha, -0.25, 0.25)
        ds = _clamp(gs / hs, -0.08, 0.08)
        log_k = _clamp(log_k + dk, -0.7, 0.7)
        alpha_s = _clamp(alpha_s + da, 0.2, 1.2)
        delta_slip = _clamp(delta_slip + ds, -0.04, 0.25)
        if abs(dk) < 2e-3 and abs(da) < 2e-3 and abs(ds) < 2e-3 and (not is_indiv or collect):
            break

    per_kc_log_s = {}
    per_item_delta_b = {}
    if is_indiv:
        exp_lk = exp(log_k)
        if kc_records is None:
            kc_records = [[] for _ in range(n_kcs)]
            item_records = defaultdict(list)
            stab = [BASE_STABILITY_DAYS] * n_kcs
            last_t = [-1e18] * n_kcs
            theta = list(kc_mu)
            counts = [0.0] * n_kcs
            for at_d, y, w_nov, a, b, g, s, is_comp, item_key, links_i in packed:
                s_eff = _effective_slip(g, s, delta_slip)
                one_m_gs = 1.0 - g - s_eff
                log_q = 0.0
                z_comp = 0.0
                r_pres = []
                dts = []
                for ci, w in links_i:
                    prev = last_t[ci]
                    sc = stab[ci]
                    dt_raw = None if prev < -1e17 else (0.0 if at_d < prev else at_d - prev)
                    dt = 0.0 if dt_raw is None else dt_raw
                    r_pre = 1.0 if dt <= 0.0 else _base_retention(dt, sc, kc_kappa[ci] * exp_lk, kc_gamma[ci])
                    r_pres.append(r_pre)
                    dts.append(dt_raw)
                    th_c = theta[ci]
                    th_eff = th_c + kc_psi[ci] * log(r_pre if r_pre > EPS else EPS)
                    if is_comp:
                        z_comp += w * a * (th_eff - b)
                    else:
                        q_c = _sigmoid(a * (th_eff - b))
                        log_q += w * log(q_c if q_c > EPS else EPS)
                    if len(links_i) == 1:
                        kc_records[ci].append((dt, sc, th_c, y, w_nov, a, b, g, s_eff))
                        item_records[item_key].append((th_eff, y, w_nov, a, b, g, s_eff))
                q = _sigmoid(z_comp) if is_comp else exp(log_q)
                p = _clamp(g + one_m_gs * q, EPS, 1.0 - EPS)
                for idx_pos, (ci, w) in enumerate(links_i):
                    stab[ci], _ = _stability_step(stab[ci], dts[idx_pos], r_pres[idx_pos], y, w_nov, 1.0, w, alpha_s)
                    last_t[ci] = at_d
                    counts[ci] += w * w_nov
                    theta[ci] = _clamp(theta[ci] + (0.45 / (1.0 + 0.25 * counts[ci])) * w * (y - p), -6.0, 6.0)

        # Regularized 1D Newton MAP for high-frequency KC stability offsets delta_log_s_kc in [-0.8, 0.8].
        for ci, recs in enumerate(kc_records):
            if len(recs) < 10:
                continue
            d_ls = 0.0
            k_base = kc_kappa[ci] * exp_lk
            gam = kc_gamma[ci]
            psi = kc_psi[ci]
            for _ in range(3):
                exp_d = exp(d_ls)
                grad = -reg_strength * d_ls
                hess = reg_strength
                for dt, sc, th_c, y, w_nov, a, b, g, s_eff in recs:
                    if dt <= 0.0:
                        continue
                    denom = sc * exp_d * k_base
                    u = dt / (denom if denom > EPS else EPS)
                    r = (1.0 + u) ** (-gam)
                    th_eff = th_c + psi * log(r if r > EPS else EPS)
                    q = _sigmoid(a * (th_eff - b))
                    p = _clamp(g + (1.0 - g - s_eff) * q, EPS, 1.0 - EPS)
                    dp = (1.0 - g - s_eff) * a * q * (1.0 - q) * psi * gam * (u / (1.0 + u))
                    inv_v = w_nov / (p * (1.0 - p))
                    grad += (y - p) * inv_v * dp
                    hess += inv_v * dp * dp
                step = _clamp(grad / hess, -0.4, 0.4)
                d_ls = _clamp(d_ls + step, -0.8, 0.8)
                if abs(step) < 2e-3:
                    break
            per_kc_log_s[kc_list[ci]] = d_ls

        # Regularized 1D Newton MAP for item relative difficulty offsets delta_b_item in [-1.5, 1.5].
        for item_key, recs in sorted(item_records.items()):
            if len(recs) < 3:
                continue
            d_b = 0.0
            for _ in range(3):
                grad = -reg_strength * d_b
                hess = reg_strength
                for th_eff, y, w_nov, a, b, g, s_eff in recs:
                    q = _sigmoid(a * (th_eff - (b + d_b)))
                    p = _clamp(g + (1.0 - g - s_eff) * q, EPS, 1.0 - EPS)
                    dp = -(1.0 - g - s_eff) * a * q * (1.0 - q)
                    inv_v = w_nov / (p * (1.0 - p))
                    grad += (y - p) * inv_v * dp
                    hess += inv_v * dp * dp
                step = _clamp(grad / hess, -0.6, 0.6)
                d_b = _clamp(d_b + step, -1.5, 1.5)
                if abs(step) < 2e-3:
                    break
            per_item_delta_b[item_key] = d_b

    bounds = {
        "log_kappa": [-0.7, 0.7],
        "alpha_space": [0.2, 1.2],
        "delta_slip": [-0.04, 0.25],
        "theta": [-6.0, 6.0],
        "fitted_delta_slip": [round(delta_slip, 6), round(delta_slip, 6)],
    }
    if fit_status == "individualized_map":
        bounds["delta_log_s_kc"] = [-0.8, 0.8]
        bounds["delta_b_item"] = [-1.5, 1.5]
        if per_kc_log_s:
            vals = per_kc_log_s.values()
            bounds["fitted_delta_log_s_kc"] = [round(min(vals), 6), round(max(vals), 6)]
        if per_item_delta_b:
            vals = per_item_delta_b.values()
            bounds["fitted_delta_b_item"] = [round(min(vals), 6), round(max(vals), 6)]

    return {
        "fit_status": fit_status,
        "effective_evidence": float(n_eff),
        "log_kappa": log_k,
        "alpha_space": alpha_s,
        "delta_slip": delta_slip,
        "per_kc_log_s": per_kc_log_s,
        "per_item_delta_b": per_item_delta_b,
        "regularization_strength": reg_strength,
        "parameter_bounds": bounds,
    }


def _compute_stability_dynamics(valid_obs, kli_by_kc, kli_profiles,
                                log_kappa_personal=0.0, alpha_space=ALPHA_SPACE,
                                per_kc_log_s=None):
    per_kc_log_s = per_kc_log_s or {}
    exp_lk = exp(log_kappa_personal)
    stability = {}
    last_indep_days = {}
    interval_days = defaultdict(list)
    fire_gains = defaultdict(list)
    obs_offsets = []

    for obs in valid_obs:
        offsets = {}
        at_days = obs["at_days"]
        w_novelty = NOVELTY[obs["novelty"]] * _confidence_weight(obs)
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0)
        y = obs["y"]
        raw_sn = obs.get("score_norm")
        is_full_correct = (
            obs["outcome"] == "correct"
            and obs.get("fire_eligible_score", True)
            and y >= 1.0 - 1e-9
            and (raw_sn is None or raw_sn >= 1.0 - 1e-9)
        )
        for kc, w in obs["kc_links"]:
            prof = kli_profiles[kli_by_kc[kc]]
            kappa_eff = prof["kappa"] * exp_lk
            s_cur = stability.get(kc, BASE_STABILITY_DAYS * exp(per_kc_log_s.get(kc, 0.0)))
            prev = last_indep_days.get(kc)
            if prev is None:
                dt = None
                r_pre = 1.0
            else:
                dt = at_days - prev
                if dt < 0.0:
                    dt = 0.0
                r_pre = _base_retention(dt, s_cur, kappa_eff, prof["gamma"])
                interval_days[kc].append(dt)
            offsets[kc] = prof["psi"] * log(r_pre if r_pre > EPS else EPS)
            s_before = s_cur
            s_next, _ = _stability_step(s_cur, dt, r_pre, y, w_novelty, err_loss, w, alpha_space)
            stability[kc] = s_next
            last_indep_days[kc] = at_days
            delta_s = s_next - s_before
            # Strict FIRe upper bound: ONLY independent full correct with strictly positive delta_s > 0!
            if is_full_correct and delta_s > 0.0:
                fire_gains[kc].append((delta_s, obs["fact_ref"]))
        obs_offsets.append(offsets)

    return stability, last_indep_days, interval_days, fire_gains, obs_offsets


def _solve_joint_map(active_kcs, active_obs, prior_mean, prior_var):
    """Fast damped Newton-Raphson MAP over connected KC components."""
    adj = defaultdict(set)
    kc_to_obs = defaultdict(list)
    for obs_idx, obs in enumerate(active_obs):
        links = obs["kc_links"]
        for kc, _ in links:
            kc_to_obs[kc].append(obs_idx)
        m = len(links)
        if m > 1:
            for i in range(m):
                ki = links[i][0]
                for j in range(i + 1, m):
                    kj = links[j][0]
                    adj[ki].add(kj)
                    adj[kj].add(ki)

    visited = set()
    components = []
    for kc in active_kcs:
        if kc in visited:
            continue
        if kc not in adj:
            visited.add(kc)
            components.append([kc])
            continue
        comp = []
        queue = deque([kc])
        visited.add(kc)
        while queue:
            cur = queue.popleft()
            comp.append(cur)
            for nb in sorted(adj[cur]):
                if nb not in visited:
                    visited.add(nb)
                    queue.append(nb)
        components.append(sorted(comp))

    theta_hat = {}
    var_hat = {}
    cov_blocks = {}
    truncated_blocks = set()

    for comp in components:
        if len(comp) == 1:
            # Ultra-fast 1D scalar damped Newton (zero matrix allocations).
            kc = comp[0]
            mu0 = prior_mean[kc]
            inv_v0 = 1.0 / prior_var[kc]
            th = mu0
            obs_tuples = [
                (
                    active_obs[oid]["y"],
                    active_obs[oid]["phi"],
                    active_obs[oid]["eff_model"][0],
                    active_obs[oid]["eff_model"][1],
                    active_obs[oid]["eff_model"][2],
                    active_obs[oid]["eff_model"][3],
                    active_obs[oid]["offsets"].get(kc, 0.0),
                )
                for oid in kc_to_obs[kc]
            ]
            for _ in range(8):
                grad = -(th - mu0) * inv_v0
                hess = inv_v0
                for y, phi, a, b, g, s, off in obs_tuples:
                    q = _sigmoid(a * (th + off - b))
                    one_m_gs = 1.0 - g - s
                    p = g + one_m_gs * q
                    if p < EPS:
                        p = EPS
                    elif p > 1.0 - EPS:
                        p = 1.0 - EPS
                    dp = one_m_gs * a * q * (1.0 - q)
                    inv_var = phi / (p * (1.0 - p))
                    grad += (y - p) * inv_var * dp
                    hess += inv_var * dp * dp
                step = grad / (hess if hess > EPS else EPS)
                if step > 1.5:
                    step = 1.5
                elif step < -1.5:
                    step = -1.5
                th = _clamp(th + step, -6.0, 6.0)
                if abs(step) < 1e-5:
                    break
            hess = inv_v0
            for _, phi, a, b, g, s, off in obs_tuples:
                q = _sigmoid(a * (th + off - b))
                one_m_gs = 1.0 - g - s
                p = _clamp(g + one_m_gs * q, EPS, 1.0 - EPS)
                dp = one_m_gs * a * q * (1.0 - q)
                hess += phi * dp * dp / (p * (1.0 - p))
            v_hat = 1.0 / (hess if hess > EPS else EPS)
            theta_hat[kc] = th
            var_hat[kc] = v_hat if v_hat > 1e-4 else 1e-4
            continue

        sub_blocks = [comp[i:i + MAX_JOINT_BLOCK] for i in range(0, len(comp), MAX_JOINT_BLOCK)]
        multi_block = len(sub_blocks) > 1
        if multi_block:
            truncated_blocks.update(comp)
        comp_theta = {kc: prior_mean[kc] for kc in comp}
        sweeps = 3 if multi_block else 1
        for sweep_idx in range(sweeps):
            prev_theta = dict(comp_theta)
            next_comp_theta = {}
            for block in sub_blocks:
                block_set = set(block)
                n = len(block)
                idx_of = {kc: i for i, kc in enumerate(block)}
                mu_b = [prior_mean[kc] for kc in block]
                inv_v_b = [1.0 / prior_var[kc] for kc in block]
                obs_indices = sorted({oid for kc in block for oid in kc_to_obs[kc]})
                block_obs = []
                for oid in obs_indices:
                    obs = active_obs[oid]
                    offsets = obs["offsets"]
                    a, b, g, s = obs["eff_model"]
                    is_comp = obs["is_comp"]
                    in_links = []
                    ext_term = 0.0
                    for kc, w in obs["kc_links"]:
                        off = offsets.get(kc, 0.0)
                        if kc in block_set:
                            in_links.append((idx_of[kc], w, off))
                        elif is_comp:
                            ext_term += w * a * (prev_theta[kc] + off - b)
                        else:
                            q_ext = _sigmoid(a * (prev_theta[kc] + off - b))
                            ext_term += w * log(q_ext if q_ext > EPS else EPS)
                    if in_links:
                        block_obs.append((obs["y"], obs["phi"], a, b, g, s, is_comp, tuple(in_links), ext_term))

                theta = [prev_theta[kc] for kc in block]

                def log_posterior(th_vec):
                    lp = 0.0
                    for i in range(n):
                        diff = th_vec[i] - mu_b[i]
                        lp -= 0.5 * diff * diff * inv_v_b[i]
                    for y, phi, a, b, g, s, is_comp, links_idx, ext_term in block_obs:
                        p, _, _ = _eval_criterion_idx(th_vec, links_idx, a, b, g, s, is_comp, ext_term)
                        lp += phi * (y * log(p) + (1.0 - y) * log(1.0 - p))
                    return lp

                for _ in range(10):
                    grad = [-(theta[i] - mu_b[i]) * inv_v_b[i] for i in range(n)]
                    hess = [[0.0] * n for _ in range(n)]
                    for i in range(n):
                        hess[i][i] = inv_v_b[i]
                    for y, phi, a, b, g, s, is_comp, links_idx, ext_term in block_obs:
                        p, _, dp = _eval_criterion_idx(theta, links_idx, a, b, g, s, is_comp, ext_term)
                        inv_var = phi / (p * (1.0 - p))
                        resid = (y - p) * inv_var
                        m = len(links_idx)
                        for i_pos in range(m):
                            idx_i = links_idx[i_pos][0]
                            dpi = dp[i_pos]
                            grad[idx_i] += resid * dpi
                            row_h = hess[idx_i]
                            gn_dpi = inv_var * dpi
                            for j_pos in range(m):
                                row_h[links_idx[j_pos][0]] += gn_dpi * dp[j_pos]
                    step = _cholesky_solve(hess, grad)
                    max_step = max((abs(v) for v in step), default=0.0)
                    if max_step < 1e-5:
                        break
                    cur_lp = log_posterior(theta)
                    scale = 1.5 / max_step if max_step > 1.5 else 1.0
                    accepted = False
                    for _ in range(8):
                        cand = [_clamp(theta[i] + scale * step[i], -6.0, 6.0) for i in range(n)]
                        if log_posterior(cand) >= cur_lp - 1e-9:
                            theta = cand
                            accepted = True
                            break
                        scale *= 0.5
                    if not accepted:
                        break

                for i, kc in enumerate(block):
                    next_comp_theta[kc] = theta[i]

                if sweep_idx == sweeps - 1:
                    hess = [[0.0] * n for _ in range(n)]
                    for i in range(n):
                        hess[i][i] = inv_v_b[i]
                    for _, phi, a, b, g, s, is_comp, links_idx, ext_term in block_obs:
                        p, _, dp = _eval_criterion_idx(theta, links_idx, a, b, g, s, is_comp, ext_term)
                        inv_var = phi / (p * (1.0 - p))
                        m = len(links_idx)
                        for i_pos in range(m):
                            idx_i = links_idx[i_pos][0]
                            row_h = hess[idx_i]
                            gn_dpi = inv_var * dp[i_pos]
                            for j_pos in range(m):
                                row_h[links_idx[j_pos][0]] += gn_dpi * dp[j_pos]
                    cov = _invert_spd(hess)
                    for i, kc in enumerate(block):
                        theta_hat[kc] = theta[i]
                        var_hat[kc] = cov[i][i] if cov[i][i] > 1e-4 else 1e-4
                    cov_blocks[tuple(block)] = cov
            comp_theta = next_comp_theta

    return theta_hat, var_hat, cov_blocks, truncated_blocks


def _solve_axis_offset(target_kc, theta_hat, axis_obs):
    """1D damped Newton for cross-axis offset delta using exact joint criterion likelihood."""
    prior_prec = 1.0 / (TAU_AXIS * TAU_AXIS)
    base_theta = theta_hat[target_kc]
    packed = []
    for obs in axis_obs:
        a, b, g, s = obs["eff_model"]
        is_comp = obs["is_comp"]
        offsets = obs["offsets"]
        w_target = 0.0
        ext_term = 0.0
        for kc, w in obs["kc_links"]:
            off = offsets.get(kc, 0.0)
            if kc == target_kc:
                w_target += w
            elif is_comp:
                ext_term += w * a * (theta_hat[kc] + off - b)
            else:
                q_ext = _sigmoid(a * (theta_hat[kc] + off - b))
                ext_term += w * log(q_ext if q_ext > EPS else EPS)
        if w_target > 0.0:
            packed.append((obs["y"], obs["phi"], a, b, g, s, is_comp, w_target, obs["axis_offset"], ext_term))

    delta = 0.0
    for _ in range(8):
        grad = -prior_prec * delta
        hess = prior_prec
        for y, phi, a, b, g, s, is_comp, w_t, off_t, ext_term in packed:
            one_m_gs = 1.0 - g - s
            if is_comp:
                q = _sigmoid(ext_term + w_t * a * (base_theta + delta + off_t - b))
                dp = one_m_gs * q * (1.0 - q) * w_t * a
            else:
                q_t = _sigmoid(a * (base_theta + delta + off_t - b))
                q = exp(ext_term + w_t * log(q_t if q_t > EPS else EPS))
                dp = one_m_gs * q * w_t * a * (1.0 - q_t)
            p = _clamp(g + one_m_gs * q, EPS, 1.0 - EPS)
            inv_var = phi / (p * (1.0 - p))
            grad += (y - p) * inv_var * dp
            hess += inv_var * dp * dp
        step = grad / (hess if hess > EPS else EPS)
        delta = _clamp(delta + _clamp(step, -1.0, 1.0), -2.5, 2.5)
        if abs(step) < 1e-5:
            break
    hess = prior_prec
    for _, phi, a, b, g, s, is_comp, w_t, off_t, ext_term in packed:
        one_m_gs = 1.0 - g - s
        if is_comp:
            q = _sigmoid(ext_term + w_t * a * (base_theta + delta + off_t - b))
            dp = one_m_gs * q * (1.0 - q) * w_t * a
        else:
            q_t = _sigmoid(a * (base_theta + delta + off_t - b))
            q = exp(ext_term + w_t * log(q_t if q_t > EPS else EPS))
            dp = one_m_gs * q * w_t * a * (1.0 - q_t)
        p = _clamp(g + one_m_gs * q, EPS, 1.0 - EPS)
        hess += phi * dp * dp / (p * (1.0 - p))
    return delta, 1.0 / (hess if hess > EPS else EPS)


def _compute_crossing_at(now_days, elapsed_days, theta_mean, theta_std, stability, kappa, gamma, psi, interference, a, b, g, s):
    base_elapsed = 0.0 if elapsed_days < 0.0 else elapsed_days

    def pred_at(future_days):
        r = _retention_with_interference(base_elapsed + future_days, stability, kappa, gamma, interference)
        p, _ = _gh_predict(theta_mean + psi * log(r if r > EPS else EPS), theta_std, a, b, g, s)
        return p

    if pred_at(0.0) <= CROSSING:
        return None
    if pred_at(2.0) > CROSSING:
        return None
    lo, hi = 0.0, 2.0
    for _ in range(20):
        mid = 0.5 * (lo + hi)
        if pred_at(mid) > CROSSING:
            lo = mid
        else:
            hi = mid
    return _days_to_iso(now_days + 0.5 * (lo + hi))


def derive(slice_data, prior_bundle_path=_USE_SHIPPED_DEFAULT, expected_prior_version=None):
    """Derive learner/cognition@4 tristate beliefs_v2 and V1-compatible state_vector."""
    ts_cache = {}
    now_days = _ts_to_days(slice_data["as_of_at"], ts_cache)
    if prior_bundle_path is _USE_SHIPPED_DEFAULT:
        loaded_prior = load_shipped_prior_bundle()
    else:
        loaded_prior = load_prior_bundle(prior_bundle_path, expected_prior_version)
    kli_profiles = loaded_prior["kli_profiles"]
    irt_prior = loaded_prior["irt_prior"]
    default_irt = (
        irt_prior["discrimination"]["mean"],
        irt_prior["difficulty"]["mean"],
        irt_prior["guess"]["mean"],
        irt_prior["slip"]["mean"],
    )

    graph = _parse_graph(slice_data)
    extracted = _extract_observations(slice_data, now_days, default_irt, ts_cache)
    cyclic_nodes = graph["cyclic_nodes"]

    all_kcs = sorted(
        set(graph["nodes_meta"].keys())
        | set(graph["topo_order"])
        | cyclic_nodes
        | extracted["all_event_kcs"]
    )
    kli_by_kc = {
        kc: graph["nodes_meta"].get(kc, {}).get("kli_profile", DEFAULT_KLI)
        for kc in all_kcs
    }

    # P1-2: Separate clean acyclic observations from cyclic-contaminated observations.
    # Multi-KC criteria touching ANY cyclic KC MUST NOT strip the cyclic KC and
    # renormalize the remainder into isolated observed evidence!
    clean_indep_obs = []
    joint_diags_by_kc = defaultdict(list)
    cyclic_contaminated_kcs = set()
    for obs in extracted["independent_obs"]:
        links = obs["kc_links"]
        if any(kc in cyclic_nodes for kc, _ in links):
            if len(links) > 1:
                kc_ids_sorted = sorted(kc for kc, _ in links)
                diag = {"kc_ids": kc_ids_sorted, "status": "unlocalized"}
                for kc in kc_ids_sorted:
                    if diag not in joint_diags_by_kc[kc]:
                        joint_diags_by_kc[kc].append(diag)
                    if kc not in cyclic_nodes:
                        cyclic_contaminated_kcs.add(kc)
            continue
        clean_indep_obs.append(obs)

    # P1-4: Tiered Empirical Bayes MAP
    fit = _fit_empirical_bayes_params(clean_indep_obs, kli_by_kc, kli_profiles)
    log_kappa_personal = fit["log_kappa"]
    alpha_space = fit["alpha_space"]
    delta_slip = fit["delta_slip"]
    per_kc_log_s = fit["per_kc_log_s"]
    per_item_delta_b = fit["per_item_delta_b"]

    # Stability & pre-event retention offsets (P1-3 strict FIRe)
    stability, last_indep_days, interval_days, fire_gains, obs_offsets = _compute_stability_dynamics(
        clean_indep_obs,
        kli_by_kc,
        kli_profiles,
        log_kappa_personal=log_kappa_personal,
        alpha_space=alpha_space,
        per_kc_log_s=per_kc_log_s,
    )

    # Enrich clean observations with fitted item difficulty & slip offsets
    active_obs = []
    isolated_kcs = set()
    obs_by_kc = defaultdict(list)
    for obs, offsets in zip(clean_indep_obs, obs_offsets):
        links = obs["kc_links"]
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0) if obs["y"] < 0.5 else 1.0
        phi = NOVELTY[obs["novelty"]] * err_loss * _confidence_weight(obs)
        a, b, g, s = obs["item_model"]
        b_eff = _clamp(b + per_item_delta_b.get(obs["item_key"], 0.0), -6.0, 6.0)
        s_eff = _effective_slip(g, s, delta_slip)
        enriched = {**obs, "offsets": offsets, "phi": phi, "eff_model": (a, b_eff, g, s_eff)}
        active_obs.append(enriched)
        if len(links) == 1:
            isolated_kcs.add(links[0][0])
        for kc, _ in links:
            obs_by_kc[kc].append(enriched)

    active_kcs = sorted(obs_by_kc.keys())
    prior_mean = {kc: kli_profiles[kli_by_kc[kc]]["mu"] for kc in all_kcs}
    prior_var = {kc: kli_profiles[kli_by_kc[kc]]["tau"] ** 2 for kc in all_kcs}

    theta_hat, var_hat, cov_blocks, truncated_blocks = _solve_joint_map(
        active_kcs, active_obs, prior_mean, prior_var
    )

    kc_attributions = defaultdict(list)
    unlocalized_kcs = set(kc for kc in cyclic_contaminated_kcs if kc not in obs_by_kc)
    weak_criterion_by_kc = {}

    kc_cov_info = {}
    for block, cov in cov_blocks.items():
        idx_of = {kc: i for i, kc in enumerate(block)}
        for kc in block:
            kc_cov_info[kc] = (block, idx_of, cov)

    for obs in active_obs:
        links = obs["kc_links"]
        if len(links) == 1:
            kc = links[0][0]
            kc_attributions[kc].append({"criterion_id": obs["criterion_id"], "responsibility": 1.0})
            if obs["y"] < 0.6:
                weak_criterion_by_kc[kc] = (1.0, obs["criterion_id"])
            continue
        offsets = obs["offsets"]
        a, b, g, s = obs["eff_model"]
        th_vec = [theta_hat[kc] for kc, _ in links]
        links_idx = tuple((i, w, offsets.get(kc, 0.0)) for i, (kc, w) in enumerate(links))
        _, dq_list, _ = _eval_criterion_idx(th_vec, links_idx, a, b, g, s, obs["is_comp"])
        raw_sens = {links[i][0]: abs(dq_list[i]) for i in range(len(links))}
        sens_total = fsum(raw_sens.values())
        resps = {kc: (raw_sens[kc] / sens_total if sens_total > EPS else w) for kc, w in links}
        kc_ids_sorted = sorted(kc for kc, _ in links)
        unisolated_members = [kc for kc in kc_ids_sorted if kc not in isolated_kcs]
        max_resp = max(resps.values())
        is_truncated = any(kc in truncated_blocks for kc in kc_ids_sorted)

        cov_ref = None
        first_kc = kc_ids_sorted[0]
        if first_kc in kc_cov_info:
            _, idx_of, cov = kc_cov_info[first_kc]
            if all(kc in idx_of for kc in kc_ids_sorted):
                pairs = [
                    cov[idx_of[kc_ids_sorted[i]]][idx_of[kc_ids_sorted[j]]]
                    for i in range(len(kc_ids_sorted))
                    for j in range(i + 1, len(kc_ids_sorted))
                ]
                if pairs:
                    cov_ref = f"cov:{obs['criterion_id']}:min={min(pairs):.4f}"

        isolated_max_resp = max((resps[kc] for kc in kc_ids_sorted if kc in isolated_kcs), default=0.0)
        is_unlocalized = (
            len(unisolated_members) >= 2
            and isolated_max_resp < 0.55
            and obs["y"] < 0.5
        )
        diag_status = "unlocalized" if is_unlocalized else ("truncated" if is_truncated else "localized")
        diag_entry = {"kc_ids": kc_ids_sorted, "status": diag_status}
        if cov_ref is not None:
            diag_entry["covariance_ref"] = cov_ref
        for kc in kc_ids_sorted:
            if diag_entry not in joint_diags_by_kc[kc]:
                joint_diags_by_kc[kc].append(diag_entry)
            if is_unlocalized and kc in unisolated_members:
                unlocalized_kcs.add(kc)
            else:
                kc_attributions[kc].append({
                    "criterion_id": obs["criterion_id"],
                    "responsibility": round(resps[kc], 6),
                })
                if obs["y"] < 0.6:
                    prev_weak = weak_criterion_by_kc.get(kc)
                    if prev_weak is None or resps[kc] > prev_weak[0]:
                        weak_criterion_by_kc[kc] = (resps[kc], obs["criterion_id"])

    observed_kcs = {kc for kc in active_kcs if kc not in unlocalized_kcs}

    # P1-3: Strict bounded backward FIRe aggregated per (node, origin_kc) by depth layer
    # to guarantee O(MAX_PROPAGATION_DEPTH * |E|) polynomial complexity on dense DAGs.
    fire_cap = MAX_STABILITY_DAYS * 0.25
    fire_credit = defaultdict(float)
    fire_basis_refs = defaultdict(list)
    fire_basis_seen = defaultdict(set)
    fire_sources = defaultdict(lambda: defaultdict(float))
    origin_refs = {}
    layer = defaultdict(float)
    for kc in sorted(observed_kcs):
        gains = fire_gains.get(kc)
        if not gains:
            continue
        total_gain = 0.0
        refs = []
        seen_r = set()
        for gain, ref in gains:
            if gain > 0.0:
                total_gain += gain
                rk = (ref["id"], ref["rev"])
                if rk not in seen_r:
                    seen_r.add(rk)
                    refs.append(ref)
        if total_gain > 0.0:
            layer[(kc, kc)] = total_gain
            origin_refs[kc] = refs

    for _ in range(MAX_PROPAGATION_DEPTH):
        if not layer:
            break
        pending = defaultdict(float)
        for (cur, origin_kc), delta_s in layer.items():
            if delta_s <= 1e-6:
                continue
            for parent, weight, _ in graph["fire_parents"].get(cur, ()):
                if parent in cyclic_nodes:
                    continue
                propagated = GAMMA_FIRE * weight * delta_s
                if propagated > 1e-6:
                    pending[(parent, origin_kc)] += propagated
        next_layer = {}
        for (parent, origin_kc) in sorted(pending):
            propagated = pending[(parent, origin_kc)]
            prev_total = fire_credit[parent]
            if prev_total >= fire_cap:
                continue
            next_total = min(fire_cap, prev_total + propagated)
            applied = next_total - prev_total
            if applied > 1e-6:
                fire_credit[parent] = next_total
                fire_sources[parent][origin_kc] += applied
                for ref in origin_refs.get(origin_kc, ()):
                    rk = (ref["id"], ref["rev"])
                    if rk not in fire_basis_seen[parent]:
                        fire_basis_seen[parent].add(rk)
                        fire_basis_refs[parent].append(ref)
                next_layer[(parent, origin_kc)] = applied
        layer = next_layer

    for kc in sorted(fire_sources):
        for origin_kc, applied in sorted(fire_sources[kc].items()):
            diag = {
                "kc_ids": sorted({kc, origin_kc}),
                "status": "localized",
                "covariance_ref": f"implicit_fire:{origin_kc}:delta_s={applied:.6f}",
            }
            if diag not in joint_diags_by_kc[kc]:
                joint_diags_by_kc[kc].append(diag)

    for kc in observed_kcs:
        if fire_credit[kc] > 0.0:
            stability[kc] = min(MAX_STABILITY_DAYS, stability[kc] + fire_credit[kc])

    exp_lk = exp(log_kappa_personal)
    read_irt = (
        default_irt[0],
        default_irt[1],
        default_irt[2],
        _effective_slip(default_irt[2], default_irt[3], delta_slip),
    )

    base_r_now = {}
    for kc in all_kcs:
        prof = kli_profiles[kli_by_kc[kc]]
        if kc in observed_kcs and kc in last_indep_days:
            dt = now_days - last_indep_days[kc]
            if dt < 0.0:
                dt = 0.0
            base_r_now[kc] = _base_retention(dt, stability[kc], prof["kappa"] * exp_lk, prof["gamma"])
        else:
            base_r_now[kc] = 0.0

    interference_now = {}
    observed_summary = {}
    for kc in sorted(observed_kcs):
        prof = kli_profiles[kli_by_kc[kc]]
        kappa_eff = prof["kappa"] * exp_lk
        dt = now_days - last_indep_days[kc]
        if dt < 0.0:
            dt = 0.0
        interf = fsum(w * (1.0 - base_r_now.get(nb, 0.0)) for nb, w in graph["confusion_neighbors"].get(kc, ()))
        r_c = _retention_with_interference(dt, stability[kc], kappa_eff, prof["gamma"], interf)
        interference_now[kc] = interf
        th_eff = theta_hat[kc] + prof["psi"] * log(r_c if r_c > EPS else EPS)
        std = sqrt(var_hat[kc])
        prob_now, interval_now = _gh_predict(th_eff, std, *read_irt)
        prob_base, _ = _gh_predict(theta_hat[kc], std, *read_irt)
        crossing = _compute_crossing_at(
            now_days, dt, theta_hat[kc], std, stability[kc], kappa_eff, prof["gamma"], prof["psi"], interf, *read_irt
        )
        observed_summary[kc] = {
            "theta": theta_hat[kc],
            "var": var_hat[kc],
            "elapsed_days": dt,
            "r_curve": r_c,
            "probability": prob_now,
            "mastery_prob": prob_base,
            "interval": interval_now,
            "stability_days": stability[kc],
            "crossing_at": crossing,
        }

    # Forward DAG hierarchy prior propagation
    propagated_mean = {}
    propagated_var = {}
    propagated_refs = {}
    for kc in graph["topo_order"]:
        prof = kli_profiles[kli_by_kc[kc]]
        if kc in observed_kcs:
            propagated_mean[kc] = theta_hat[kc]
            propagated_var[kc] = var_hat[kc]
            refs = []
            seen_r = set()
            for obs in obs_by_kc[kc]:
                rk = (obs["fact_ref"]["id"], obs["fact_ref"]["rev"])
                if rk not in seen_r:
                    seen_r.add(rk)
                    refs.append(obs["fact_ref"])
            propagated_refs[kc] = refs
            continue
        parents_with_support = [
            (p, w, ref)
            for p, w, _, _, ref in graph["prereq_in"].get(kc, ())
            if p in propagated_mean
        ]
        if parents_with_support:
            mean_shift = RHO_GRAPH * fsum(w * propagated_mean[p] for p, w, _ in parents_with_support)
            var_add = (RHO_GRAPH ** 2) * fsum((w ** 2) * propagated_var[p] for p, w, _ in parents_with_support)
            propagated_mean[kc] = _clamp(prof["mu"] + mean_shift, -6.0, 6.0)
            propagated_var[kc] = prof["tau"] ** 2 + var_add
            refs = []
            seen_r = set()
            for p, _, edge_ref in parents_with_support:
                ek = (edge_ref["id"], edge_ref["rev"])
                if ek not in seen_r:
                    seen_r.add(ek)
                    refs.append(edge_ref)
                for pref in propagated_refs.get(p, ()):
                    pk = (pref["id"], pref["rev"])
                    if pk not in seen_r:
                        seen_r.add(pk)
                        refs.append(pref)
            propagated_refs[kc] = refs

    unmapped_refs_by_kc = defaultdict(list)
    unmapped_signal_by_kc = defaultdict(list)
    for item in extracted["unmapped_multi_kc"]:
        kc_ids_sorted = list(item["kc_ids"])
        diag_entry = {"kc_ids": kc_ids_sorted, "status": "unlocalized"}
        for kc in kc_ids_sorted:
            if diag_entry not in joint_diags_by_kc[kc]:
                joint_diags_by_kc[kc].append(diag_entry)
            if item["is_independent"]:
                if item["fact_ref"] not in unmapped_refs_by_kc[kc]:
                    unmapped_refs_by_kc[kc].append(item["fact_ref"])
                unmapped_signal_by_kc[kc].append(item["y"])

    belief_by_kc = {}
    param_fit_payload = {
        "fit_status": fit["fit_status"],
        "effective_evidence": round(fit["effective_evidence"], 6),
        "parameter_bounds": fit["parameter_bounds"],
        "regularization_strength": fit["regularization_strength"],
    }

    for kc in all_kcs:
        kli = kli_by_kc[kc]
        meta = graph["nodes_meta"].get(kc, {})
        common = {
            "kc_id": kc,
            "kli_profile": kli,
            "parameter_fit": dict(param_fit_payload),
        }
        if joint_diags_by_kc.get(kc):
            common["joint_diagnostics"] = list(joint_diags_by_kc[kc])

        if kc in cyclic_nodes:
            belief = {
                **common,
                "state": "unknown",
                "reason": "concept-graph-cycle",
                "needed": ["resolve-prerequisite-graph-cycle"],
            }
        elif kc in observed_kcs:
            info = observed_summary[kc]
            ev_refs = []
            seen_r = set()
            for obs in obs_by_kc[kc]:
                rk = (obs["fact_ref"]["id"], obs["fact_ref"]["rev"])
                if rk not in seen_r:
                    seen_r.add(rk)
                    ev_refs.append(obs["fact_ref"])
            belief = {
                **common,
                "state": "observed",
                "probability": round(info["probability"], 6),
                "interval": [round(info["interval"][0], 6), round(info["interval"][1], 6)],
                "stability_days": round(info["stability_days"], 6),
                "r_now": round(info["r_curve"], 6),
                "evidence_refs": ev_refs,
                "attribution": list(kc_attributions[kc]),
            }
        elif kc in unlocalized_kcs:
            belief = {
                **common,
                "state": "unknown",
                "reason": "unlocalized-multi-kc-evidence",
                "needed": ["isolated-single-kc-probe"],
            }
        elif fire_credit[kc] > 0.0 and fire_basis_refs[kc]:
            prof = kli_profiles[kli]
            fire_mean = _clamp(prof["mu"] + min(0.8, 0.45 * log(1.0 + fire_credit[kc])), -6.0, 6.0)
            fire_std = sqrt(prof["tau"] ** 2 + 0.35)
            prob, interval = _gh_predict(fire_mean, fire_std, *read_irt)
            belief = {
                **common,
                "state": "prior_belief",
                "probability": round(prob, 6),
                "interval": [round(interval[0], 6), round(interval[1], 6)],
                "basis_refs": list(fire_basis_refs[kc]),
                "prior_reason": "fire",
            }
        elif kc in propagated_mean:
            prob, interval = _gh_predict(propagated_mean[kc], sqrt(propagated_var[kc]), *read_irt)
            belief = {
                **common,
                "state": "prior_belief",
                "probability": round(prob, 6),
                "interval": [round(interval[0], 6), round(interval[1], 6)],
                "basis_refs": list(propagated_refs[kc]),
                "prior_reason": "graph",
            }
        elif unmapped_refs_by_kc.get(kc):
            prof = kli_profiles[kli]
            avg_y = fsum(unmapped_signal_by_kc[kc]) / len(unmapped_signal_by_kc[kc])
            soft_mean = _clamp(prof["mu"] + 0.35 * (avg_y - 0.5), -6.0, 6.0)
            soft_std = sqrt(prof["tau"] ** 2 + 0.5)
            prob, interval = _gh_predict(soft_mean, soft_std, *read_irt)
            belief = {
                **common,
                "state": "prior_belief",
                "probability": round(prob, 6),
                "interval": [round(interval[0], 6), round(interval[1], 6)],
                "basis_refs": list(unmapped_refs_by_kc[kc]),
                "prior_reason": "hierarchy",
            }
        elif extracted["qualitative_by_kc"].get(kc):
            belief = {
                **common,
                "state": "unknown",
                "reason": "qualitative-criterion-only",
                "needed": ["scored-independent-criterion-evidence"],
            }
        else:
            belief = {
                **common,
                "state": "unknown",
                "reason": "missing-independent-scored-evidence",
                "needed": ["independent-scored-attempt"],
            }

        study_stage = meta.get("study_stage")
        if study_stage in ("not_started", "excluded"):
            local_scale = "blank"
        elif belief["state"] == "observed" and belief["probability"] >= 0.80 and belief["r_now"] >= 0.70:
            local_scale = "collapsed"
        else:
            local_scale = "expanded"

        if extracted["high_conf_errors_by_kc"].get(kc):
            micro_response = "counterexample"
        elif belief["state"] == "observed" and belief["probability"] >= 0.80:
            micro_response = "silent"
        elif extracted["assisted_by_kc"].get(kc) or (
            belief["state"] == "observed" and belief["probability"] < 0.55
        ):
            micro_response = "hint"
        else:
            micro_response = "fast_lane"

        env_policy = {
            "knowledge_form": KNOWLEDGE_FORMS[kli],
            "local_scale": local_scale,
            "micro_response": micro_response,
        }
        if kc in weak_criterion_by_kc:
            env_policy["etude"] = {"criterion_id": weak_criterion_by_kc[kc][1], "seconds": 45}
        belief["env_policy"] = env_policy
        belief_by_kc[kc] = belief

    # Bounded Beam Search KST Frontier
    frontier_candidates = []
    for kc in graph["topo_order"]:
        meta = graph["nodes_meta"].get(kc, {})
        if meta.get("study_stage") == "excluded":
            continue
        belief = belief_by_kc[kc]
        if belief["state"] == "observed" and belief["probability"] >= 0.85:
            continue
        parents = [p for p, _, _, verified, _ in graph["prereq_in"].get(kc, ()) if verified]
        if parents:
            parent_probs = [
                belief_by_kc[p]["probability"]
                if belief_by_kc[p]["state"] in ("observed", "prior_belief")
                else 0.0
                for p in parents
            ]
            if min(parent_probs) < 0.60:
                continue
            readiness = fsum(parent_probs) / len(parent_probs)
        else:
            readiness = 1.0
        cur_p = belief["probability"] if belief["state"] in ("observed", "prior_belief") else 0.5
        score = _clamp(readiness * (1.0 - 0.5 * cur_p), 0.0, 1.0)
        frontier_candidates.append({"kc_id": kc, "score": round(score, 6)})

    frontier_candidates.sort(key=lambda item: (-item["score"], item["kc_id"]))
    frontier_truncated = len(frontier_candidates) > BEAM_WIDTH
    frontier = frontier_candidates[:BEAM_WIDTH]
    if frontier:
        for kc in all_kcs:
            belief_by_kc[kc]["frontier"] = list(frontier)
            if frontier_truncated:
                diags = belief_by_kc[kc].setdefault("joint_diagnostics", [])
                trunc_diag = {"kc_ids": [f["kc_id"] for f in frontier], "status": "truncated"}
                if trunc_diag not in diags:
                    diags.append(trunc_diag)

    beliefs_v2 = [belief_by_kc[kc] for kc in all_kcs]

    # Project V1-compatible state_vector (IRON RULE: ONLY observed -> known,
    # and known.evidence_refs ONLY includes observed direct independent facts!)
    observed_fact_keys = {
        b["kc_id"]: {(r["id"], r["rev"]) for r in b["evidence_refs"]}
        for b in beliefs_v2
        if b["state"] == "observed"
    }
    axis_indep_obs = defaultdict(list)
    kc_axis_counts = defaultdict(int)
    for obs in active_obs:
        for kc, _ in obs["kc_links"]:
            if kc not in observed_kcs:
                continue
            key = (kc, *obs["axes"], obs["novelty"])
            if key not in axis_indep_obs:
                kc_axis_counts[kc] += 1
            axis_indep_obs[key].append({**obs, "axis_offset": obs["offsets"].get(kc, 0.0)})

    state_vector = []
    posterior_for_candidates = {}
    all_axis_keys = sorted(extracted["axis_events_seen"].keys(), key=lambda k: tuple(part or "" for part in k))
    for key in all_axis_keys:
        kc, rep, ctx, method, novelty = key
        belief = belief_by_kc.get(kc)
        axis_obs = axis_indep_obs.get(key)
        if belief is None or belief["state"] != "observed" or not axis_obs:
            raw_events = extracted["axis_events_seen"][key]
            refs = []
            seen_refs = set()
            for _, ev_ref, _ in sorted(raw_events, key=lambda t: (t[0], t[1])):
                if ev_ref not in seen_refs:
                    seen_refs.add(ev_ref)
                    refs.append({"ref": ev_ref[0], "rev": ev_ref[1]})
            reason = (
                belief["reason"]
                if belief is not None and belief["state"] == "unknown"
                else "missing-independent-scored-evidence"
            )
            state_vector.append({
                "concept_id": kc,
                "representation": rep,
                "context": ctx,
                "method": method,
                "item_novelty": novelty,
                "evidence_refs": refs,
                "state": "unknown",
                "uncertainty": unknown(reason),
            })
            continue

        allowed_facts = observed_fact_keys.get(kc, ())
        known_refs = []
        seen_known_refs = set()
        for obs in sorted(axis_obs, key=lambda o: (o["at_days"], o["ev_ref"])):
            fk = (obs["fact_ref"]["id"], obs["fact_ref"]["rev"])
            if fk not in allowed_facts:
                continue
            ev_ref = obs["ev_ref"]
            if ev_ref not in seen_known_refs:
                seen_known_refs.add(ev_ref)
                known_refs.append({"ref": ev_ref[0], "rev": ev_ref[1]})
        base_row = {
            "concept_id": kc,
            "representation": rep,
            "context": ctx,
            "method": method,
            "item_novelty": novelty,
            "evidence_refs": known_refs,
        }

        info = observed_summary[kc]
        prof = kli_profiles[kli_by_kc[kc]]
        kappa_eff = prof["kappa"] * exp_lk
        if kc_axis_counts[kc] > 1:
            delta_axis, var_axis = _solve_axis_offset(kc, theta_hat, axis_obs)
            th_axis = _clamp(info["theta"] + delta_axis, -6.0, 6.0)
            std_axis = sqrt(info["var"] + var_axis * 0.25)
            r_c = info["r_curve"]
            th_eff = th_axis + prof["psi"] * log(r_c if r_c > EPS else EPS)
            p_now, (low, high) = _gh_predict(th_eff, std_axis, *read_irt)
            p_base, _ = _gh_predict(th_axis, std_axis, *read_irt)
            crossing = _compute_crossing_at(
                now_days, info["elapsed_days"], th_axis, std_axis, info["stability_days"], kappa_eff,
                prof["gamma"], prof["psi"], interference_now[kc], *read_irt
            )
        else:
            p_now = info["probability"]
            p_base = info["mastery_prob"]
            low, high = info["interval"]
            crossing = info["crossing_at"]
        eff_ev = fsum(o["phi"] for o in axis_obs)
        last_axis_days = max(o["at_days"] for o in axis_obs)
        row = {
            **base_row,
            "state": "known",
            "mastery_prob": round(p_base, 6),
            "r_now": round(p_now, 6),
            "last_at": _days_to_iso(last_axis_days),
            "interval_days": list(interval_days[kc]),
            "stability_days": round(info["stability_days"], 6),
            "difficulty": round(_clamp(1.0 - p_base, 0.0, 1.0), 6),
            "effective_evidence": round(eff_ev, 6),
            "uncertainty": {"kind": "interval", "low": round(low, 6), "high": round(high, 6)},
        }
        if crossing is not None:
            row["crossing_at"] = crossing
        state_vector.append(row)
        posterior_for_candidates[key] = (p_now, eff_ev)

    ranked = []
    for item in slice_data["candidate_pool"]:
        concepts = sorted(set(item["concept_ids"]))
        if not concepts:
            continue
        gains = []
        any_unknown = False
        for kc in concepts:
            key = (kc, *(item.get(axis) for axis in AXES), item["item_novelty"])
            post = posterior_for_candidates.get(key)
            if post is None:
                any_unknown = True
                p_est = belief_by_kc[kc]["probability"] if kc in belief_by_kc and belief_by_kc[kc]["state"] == "prior_belief" else 0.5
                gains.append(entropy(p_est) * NOVELTY[item["item_novelty"]] * 0.5)
            else:
                p_est, eff_ev = post
                gains.append(entropy(p_est) * NOVELTY[item["item_novelty"]] / (1.0 + eff_ev))
        identifiability = 1.0 / len(concepts) if len(concepts) > 1 and any_unknown else 1.0
        gain = (fsum(gains) / len(gains)) * identifiability
        reason = "probe-unknown" if any_unknown else "reduce-uncertainty"
        ranked.append({
            "ref": item["ref"],
            "est_min": item["est_min"],
            "info_gain": round(max(0.0, gain), 6),
            "reason_code": reason,
        })
    ranked.sort(key=lambda c: (-c["info_gain"], c["est_min"], c["ref"]))

    signals = []
    for stage, sources in sorted(extracted["anomalies_by_stage"].items(), key=lambda pair: pair[0] or ""):
        signal = {
            "type": "high-confidence-error",
            "refs": sorted({ref for ref, _ in sources}),
            "evidence_refs": [{"ref": ref, "rev": rev} for ref, rev in sorted(sources)],
        }
        if stage:
            signal["error_stage"] = stage
        signals.append(signal)
    if cyclic_nodes:
        signals.append({
            "type": "concept-graph-cycle",
            "refs": graph["cyclic_edge_refs"] or sorted(cyclic_nodes),
        })

    has_known = any(row["state"] == "known" for row in state_vector) and bool(observed_kcs)
    uncertainty = (
        state_vector[0]["uncertainty"]
        if len(state_vector) == 1
        else unknown("multiple-dimensions" if state_vector else "missing-independent-scored-evidence")
    )
    result = {
        "method_version": "cognition@4",
        "state": "known" if has_known else "unknown",
        "state_vector": state_vector,
        "uncertainty": uncertainty,
        "ranked_candidates": ranked,
        "anomalies": signals,
        "beliefs_v2": beliefs_v2,
        "prior_bundle": prior_bundle_summary(loaded_prior),
    }
    if len(state_vector) == 1 and state_vector[0]["state"] == "known":
        result["r_now"] = state_vector[0]["r_now"]
        if "crossing_at" in state_vector[0]:
            result["crossing_at"] = state_vector[0]["crossing_at"]
    return result
