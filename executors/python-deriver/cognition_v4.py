"""learner/cognition@4: Pure Python stdlib unified cognition, graph prior, and KLI power-law engine.

Implements:
- Criterion-first multi-KC attribution (Soft-AND conjunctive / compensatory + g/s separation + Quasi-Binomial partial credit)
- Gradient-sensitivity responsibility allocation + Laplace covariance & unlocalized multi-KC diagnostics
- Kahn DAG cycle detection + forward prerequisite hierarchy prior + cross-axis partial pooling
- Bounded backward FIRe implicit stability renewal (strictly non-observed for untested prerequisites)
- Bounded Beam Search KST frontier
- Unified single-source KLI power-law forgetting + confusion interference (exact R_c(0) == 1.0)
- Strict independent vs assisted separation (zero assisted contamination)
- Tiered Empirical Bayes MAP (N < 30 prior_locked, 30 <= N < 500 regularized_map, N >= 500 individualized_map)
- Strict tristate beliefs_v2 (observed / prior_belief / unknown) and V1 state_vector projection invariant
"""
from collections import defaultdict, deque
from datetime import timedelta
from math import exp, fsum, isfinite, log, sqrt

from cognition import (
    AXES,
    CROSSING,
    DAY_SECONDS,
    ERROR_LOSS,
    NOVELTY,
    entropy,
    event_source_key,
    instant,
    iso,
    omission_matches,
    parse_ref_key,
    unknown,
)
from priors_v4 import KLI_PROFILES, load_prior_bundle, prior_bundle_summary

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

# 9-point Gauss-Hermite nodes x_m = sqrt(2)*t_m and weights w_m = tilde_w_m / sqrt(pi)
# for E[f(mu + sigma * Z)], Z ~ N(0, 1).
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


def _clamp(value, low, high):
    return low if value < low else (high if value > high else value)


def _sigmoid(x):
    if x >= 0:
        z = exp(-min(x, 60.0))
        return 1.0 / (1.0 + z)
    z = exp(max(x, -60.0))
    return z / (1.0 + z)


def _item_response(theta, a, b, g, s):
    return g + (1.0 - g - s) * _sigmoid(a * (theta - b))


def _gh_predict(mean, std, a, b, g, s):
    std = max(0.0, std)
    prob = fsum(w * _item_response(mean + std * z, a, b, g, s) for z, w in zip(GH_NODES, GH_WEIGHTS))
    prob = _clamp(prob, 0.0, 1.0)
    low = _clamp(_item_response(mean - 1.96 * std, a, b, g, s), 0.0, 1.0)
    high = _clamp(_item_response(mean + 1.96 * std, a, b, g, s), 0.0, 1.0)
    low = min(low, prob)
    high = max(high, prob)
    return prob, (low, high)


def _clamp_item_model(raw, irt_prior):
    if isinstance(raw, dict):
        a = _clamp(float(raw.get("discrimination", irt_prior["discrimination"]["mean"])), 0.25, 4.0)
        b = _clamp(float(raw.get("difficulty", irt_prior["difficulty"]["mean"])), -6.0, 6.0)
        g = _clamp(float(raw.get("guess", irt_prior["guess"]["mean"])), 0.0, 0.4)
        s = _clamp(float(raw.get("slip", irt_prior["slip"]["mean"])), 0.0, 0.4)
    else:
        a = irt_prior["discrimination"]["mean"]
        b = irt_prior["difficulty"]["mean"]
        g = irt_prior["guess"]["mean"]
        s = irt_prior["slip"]["mean"]
    if g + s > 0.8:
        scale = 0.8 / (g + s)
        g *= scale
        s *= scale
    return (a, b, g, s)


def _base_retention(dt_days, stability, kappa, gamma):
    if dt_days <= 0.0:
        return 1.0
    denom = max(EPS, stability * kappa)
    return (1.0 + dt_days / denom) ** (-gamma)


def _retention_with_interference(dt_days, stability, kappa, gamma, interference):
    if dt_days <= 0.0:
        return 1.0
    denom = max(EPS, stability * kappa)
    effective_dt = dt_days * exp(_clamp(LAMBDA_INTERFERENCE * max(0.0, interference), 0.0, 20.0))
    return (1.0 + effective_dt / denom) ** (-gamma)


def _cholesky_solve(matrix, rhs):
    """Deterministic Cholesky linear solve A x = b for small SPD matrices."""
    n = len(matrix)
    L = [[0.0] * n for _ in range(n)]
    for i in range(n):
        for j in range(i + 1):
            total = fsum(L[i][k] * L[j][k] for k in range(j))
            if i == j:
                diag = matrix[i][i] - total
                if diag <= 1e-12:
                    diag = 1e-12
                L[i][j] = sqrt(diag)
            else:
                L[i][j] = (matrix[i][j] - total) / L[j][j]
    y = [0.0] * n
    for i in range(n):
        y[i] = (rhs[i] - fsum(L[i][k] * y[k] for k in range(i))) / L[i][i]
    x = [0.0] * n
    for i in range(n - 1, -1, -1):
        x[i] = (y[i] - fsum(L[k][i] * x[k] for k in range(i + 1, n))) / L[i][i]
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


def _criterion_eval(theta_map, obs):
    """Evaluate criterion probability p_j and per-KC derivatives dq_j / dtheta_c."""
    a, b, g, s = obs["item_model"]
    links = obs["kc_links"]
    offsets = obs["offsets"]
    interaction = obs["interaction"]
    if interaction == "compensatory":
        z = fsum(w * a * (theta_map[kc] + offsets[kc] - b) for kc, w in links)
        q = _sigmoid(z)
        dq = {kc: q * (1.0 - q) * w * a for kc, w in links}
    else:
        q_kcs = {}
        log_q = 0.0
        for kc, w in links:
            q_c = _sigmoid(a * (theta_map[kc] + offsets[kc] - b))
            q_kcs[kc] = q_c
            log_q += w * log(max(q_c, EPS))
        q = exp(log_q)
        dq = {kc: q * w * a * (1.0 - q_kcs[kc]) for kc, w in links}
    p = _clamp(g + (1.0 - g - s) * q, EPS, 1.0 - EPS)
    dp = {kc: (1.0 - g - s) * dq[kc] for kc, _ in links}
    return p, dq, dp


def _parse_graph(slice_data):
    graph = slice_data.get("concept_graph") or {}
    nodes_meta = {}
    for node in graph.get("nodes", []):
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
    raw_prereq_out = defaultdict(list)
    fire_parents = defaultdict(list)
    confusion_neighbors = defaultdict(list)
    all_dag_nodes = set(nodes_meta.keys())
    dag_edges = []

    for edge in graph.get("edges", []):
        u = edge["from_kc_id"]
        v = edge["to_kc_id"]
        kind = edge["kind"]
        weight = _clamp(float(edge["weight"]), 0.0, 1.0)
        verified = bool(edge.get("verified", False))
        ref = edge["ref"]
        all_dag_nodes.add(u)
        all_dag_nodes.add(v)
        if kind == "confuses_with":
            if u != v and weight > 0.0:
                eff_w = weight if verified else 0.5 * weight
                confusion_neighbors[u].append((v, eff_w))
                confusion_neighbors[v].append((u, eff_w))
        elif kind in ("prereq_of", "subskill_of"):
            eff_w = weight if verified else 0.5 * weight
            dag_edges.append((u, v, kind, eff_w, verified, ref))
            raw_prereq_in[v].append((u, eff_w, kind, verified, ref))
            raw_prereq_out[u].append((v, eff_w, kind, verified, ref))
            if kind == "prereq_of" and verified and eff_w > 0.0 and u != v:
                fire_parents[v].append((u, eff_w, ref))

    # Normalize incoming structural weights so sum <= 1 per target node
    prereq_in = defaultdict(list)
    prereq_out = defaultdict(list)
    for v, edges in raw_prereq_in.items():
        w_sum = fsum(e[1] for e in edges)
        scale = 1.0 / w_sum if w_sum > 1.0 else 1.0
        for u, eff_w, kind, verified, ref in edges:
            norm_w = eff_w * scale
            prereq_in[v].append((u, norm_w, kind, verified, ref))
            prereq_out[u].append((v, norm_w, kind, verified, ref))

    # Kahn topological sort with deterministic kc_id ordering
    indegree = {kc: 0 for kc in all_dag_nodes}
    adj = defaultdict(list)
    self_loop_nodes = set()
    for u, v, _, _, _, _ in dag_edges:
        if u == v:
            self_loop_nodes.add(u)
        adj[u].append(v)
        indegree[v] = indegree.get(v, 0) + 1

    queue = deque(sorted(kc for kc, deg in indegree.items() if deg == 0 and kc not in self_loop_nodes))
    topo_order = []
    while queue:
        u = queue.popleft()
        topo_order.append(u)
        next_ready = []
        for v in sorted(adj.get(u, ())):
            indegree[v] -= 1
            if indegree[v] == 0 and v not in self_loop_nodes:
                next_ready.append(v)
        if next_ready:
            merged = sorted(list(queue) + next_ready)
            queue = deque(merged)

    cyclic_nodes = set(all_dag_nodes) - set(topo_order)
    cyclic_edge_refs = sorted({
        ref["id"] for u, v, _, _, _, ref in dag_edges if u in cyclic_nodes or v in cyclic_nodes
    })
    return {
        "nodes_meta": nodes_meta,
        "prereq_in": prereq_in,
        "prereq_out": prereq_out,
        "fire_parents": fire_parents,
        "confusion_neighbors": confusion_neighbors,
        "topo_order": topo_order,
        "cyclic_nodes": cyclic_nodes,
        "cyclic_edge_refs": cyclic_edge_refs,
    }


def _extract_observations(slice_data, now, irt_prior):
    omissions = slice_data.get("omissions", [])
    independent_obs = []
    assisted_by_kc = defaultdict(list)
    unmapped_multi_kc = []
    qualitative_by_kc = defaultdict(list)
    high_conf_errors_by_kc = defaultdict(set)
    anomalies_by_stage = defaultdict(set)
    axis_events_seen = defaultdict(list)
    all_event_kcs = set()
    seen_identities = set()

    for event in slice_data["events"]:
        at = instant(event["occurred_at"])
        if at > now or omission_matches(event, omissions):
            continue
        if "exam_pacing" in event or "exam_pacing_item" in event:
            continue
        help_level = event["help_level"]
        is_independent = help_level == "independent"
        novelty = event["item_novelty"]
        axes = tuple(event.get(axis) for axis in AXES)
        fact_ref = _extract_fact_ref(event)
        ev_ref = (event["ref"], event["rev"])
        source_key = event_source_key(event)
        item_model = _clamp_item_model(event.get("item_model"), irt_prior)
        confidence = event.get("confidence")

        criteria = event.get("criteria")
        linked_criteria = []
        if isinstance(criteria, list):
            for idx, criterion in enumerate(criteria):
                if not isinstance(criterion, dict):
                    continue
                links = criterion.get("kc_links")
                if not isinstance(links, list) or not links:
                    continue
                valid_links = [
                    (lnk["kc_id"], float(lnk["weight"]))
                    for lnk in links
                    if isinstance(lnk, dict) and isinstance(lnk.get("kc_id"), str)
                    and type(lnk.get("weight")) in (int, float) and float(lnk["weight"]) > 0.0
                ]
                if not valid_links:
                    continue
                linked_criteria.append((idx, criterion, valid_links))

        if linked_criteria:
            for idx, criterion, valid_links in linked_criteria:
                cid = criterion.get("criterion_id") or f"criterion-{idx}"
                w_sum = fsum(w for _, w in valid_links)
                norm_links = tuple((kc, w / w_sum) for kc, w in valid_links)
                outcome = criterion.get("outcome")
                maximum = criterion.get("maximum")
                earned = criterion.get("earned")
                error_stage = criterion.get("error_stage")
                interaction = criterion.get("interaction") or "conjunctive"
                for kc, _ in norm_links:
                    all_event_kcs.add(kc)
                    axis_events_seen[(kc, *axes, novelty)].append((at, ev_ref, is_independent))
                if maximum is None or outcome not in ("correct", "incorrect", "partial"):
                    for kc, _ in norm_links:
                        qualitative_by_kc[kc].append(fact_ref)
                    continue
                score_norm = criterion.get("score_norm")
                if score_norm is not None:
                    y = _clamp(float(score_norm), 0.0, 1.0)
                elif (type(earned) in (int, float) and type(maximum) in (int, float) and float(maximum) > 0.0):
                    y = _clamp(float(earned) / float(maximum), 0.0, 1.0)
                else:
                    y = 1.0 if outcome == "correct" else (0.5 if outcome == "partial" else 0.0)
                if outcome == "incorrect" and confidence is not None and confidence >= 0.8:
                    anomalies_by_stage[error_stage].add(ev_ref)
                    for kc, _ in norm_links:
                        high_conf_errors_by_kc[kc].add(ev_ref)
                identity = (source_key, cid, norm_links, help_level)
                if identity in seen_identities:
                    continue
                seen_identities.add(identity)
                obs = {
                    "at": at,
                    "source_key": source_key,
                    "criterion_id": cid,
                    "kc_links": norm_links,
                    "interaction": interaction,
                    "y": y,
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

        # Fallback path: no criterion kc_links
        concepts = sorted(set(event["concept_ids"]))
        for kc in concepts:
            all_event_kcs.add(kc)
            axis_events_seen[(kc, *axes, novelty)].append((at, ev_ref, is_independent))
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
            identity = (source_key, "single_kc_fallback", ((kc, 1.0),), help_level)
            if identity in seen_identities:
                continue
            seen_identities.add(identity)
            obs = {
                "at": at,
                "source_key": source_key,
                "criterion_id": "single_kc_fallback",
                "kc_links": ((kc, 1.0),),
                "interaction": "conjunctive",
                "y": y,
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
            # Never duplicate multi-KC unmapped events into observed evidence!
            unmapped_multi_kc.append({
                "at": at,
                "kc_ids": tuple(concepts),
                "y": y,
                "outcome": outcome,
                "fact_ref": fact_ref,
                "ev_ref": ev_ref,
                "is_independent": is_independent,
            })

    independent_obs.sort(key=lambda o: (o["at"], o["source_key"], o["criterion_id"]))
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


def _compute_stability_dynamics(independent_obs, kli_by_kc, kli_profiles, cyclic_nodes,
                                log_kappa_personal=0.0, alpha_space=ALPHA_SPACE,
                                per_kc_log_s=None):
    per_kc_log_s = per_kc_log_s or {}
    stability = {}
    last_indep_at = {}
    interval_days = defaultdict(list)
    fire_gains = defaultdict(list)
    obs_offsets = []

    for obs in independent_obs:
        offsets = {}
        active_links = [(kc, w) for kc, w in obs["kc_links"] if kc not in cyclic_nodes]
        if not active_links:
            obs_offsets.append(offsets)
            continue
        at = obs["at"]
        w_novelty = NOVELTY[obs["novelty"]]
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0)
        y = obs["y"]
        for kc, w in active_links:
            prof = kli_profiles[kli_by_kc[kc]]
            kappa_eff = prof["kappa"] * exp(log_kappa_personal)
            s_cur = stability.get(kc, BASE_STABILITY_DAYS * exp(per_kc_log_s.get(kc, 0.0)))
            prev = last_indep_at.get(kc)
            if prev is None:
                r_pre = 1.0
            else:
                dt = max(0.0, (at - prev).total_seconds() / DAY_SECONDS)
                r_pre = _base_retention(dt, s_cur, kappa_eff, prof["gamma"])
                interval_days[kc].append(dt)
            offsets[kc] = prof["psi"] * log(max(r_pre, EPS))
            s_before = s_cur
            if y >= 0.5:
                s_next = min(MAX_STABILITY_DAYS, s_cur * (1.0 + alpha_space * (1.0 - r_pre) * w_novelty * y * w))
            else:
                s_next = max(MIN_STABILITY_DAYS, s_cur * (1.0 - 0.30 * (1.0 - y) * err_loss * w))
            stability[kc] = s_next
            last_indep_at[kc] = at
            delta_s = s_next - s_before
            if y >= 0.8 and delta_s >= 0.0:
                fire_gains[kc].append((max(delta_s, 0.25 * w_novelty * w), obs["fact_ref"]))
        obs_offsets.append(offsets)

    return stability, last_indep_at, interval_days, fire_gains, obs_offsets


def _fit_empirical_bayes_params(independent_obs, kli_by_kc, kli_profiles, cyclic_nodes):
    """Tiered Empirical Bayes MAP parameter fit (deterministic, forward-split)."""
    valid_obs = [
        obs for obs in independent_obs
        if any(kc not in cyclic_nodes for kc, _ in obs["kc_links"])
    ]
    n_eff = len(valid_obs)
    if n_eff == 0:
        return {
            "fit_status": "unknown",
            "effective_evidence": 0.0,
            "log_kappa": 0.0,
            "alpha_space": ALPHA_SPACE,
            "per_kc_log_s": {},
            "regularization_strength": 10.0,
            "parameter_bounds": {
                "log_kappa": [0.0, 0.0],
                "alpha_space": [ALPHA_SPACE, ALPHA_SPACE],
                "theta": [-6.0, 6.0],
            },
        }
    if n_eff < 30:
        return {
            "fit_status": "prior_locked",
            "effective_evidence": float(n_eff),
            "log_kappa": 0.0,
            "alpha_space": ALPHA_SPACE,
            "per_kc_log_s": {},
            "regularization_strength": 10.0,
            "parameter_bounds": {
                "log_kappa": [0.0, 0.0],
                "alpha_space": [ALPHA_SPACE, ALPHA_SPACE],
                "theta": [-6.0, 6.0],
            },
        }

    fit_status = "individualized_map" if n_eff >= 500 else "regularized_map"
    reg_strength = 0.5 if fit_status == "individualized_map" else 2.0

    def forward_objective(log_k, alpha_s):
        # Forward-split running online log-likelihood + L2 shrinkage to population prior.
        stab = {}
        last_at = {}
        theta_est = {}
        counts = defaultdict(float)
        ll = -0.5 * reg_strength * (log_k * log_k + (alpha_s - ALPHA_SPACE) ** 2)
        for obs in valid_obs:
            links = [(kc, w) for kc, w in obs["kc_links"] if kc not in cyclic_nodes]
            a, b, g, s = obs["item_model"]
            at = obs["at"]
            y = obs["y"]
            w_nov = NOVELTY[obs["novelty"]]
            q_prod = 0.0
            r_pres = {}
            for kc, w in links:
                prof = kli_profiles[kli_by_kc[kc]]
                k_eff = prof["kappa"] * exp(log_k)
                sc = stab.get(kc, BASE_STABILITY_DAYS)
                prev = last_at.get(kc)
                dt = max(0.0, (at - prev).total_seconds() / DAY_SECONDS) if prev is not None else 0.0
                r_pre = _base_retention(dt, sc, k_eff, prof["gamma"])
                r_pres[kc] = r_pre
                th = theta_est.get(kc, prof["mu"]) + prof["psi"] * log(max(r_pre, EPS))
                q_c = _sigmoid(a * (th - b))
                q_prod += w * log(max(q_c, EPS))
            p = _clamp(g + (1.0 - g - s) * exp(q_prod), EPS, 1.0 - EPS)
            ll += w_nov * (y * log(p) + (1.0 - y) * log(1.0 - p))
            for kc, w in links:
                prof = kli_profiles[kli_by_kc[kc]]
                sc = stab.get(kc, BASE_STABILITY_DAYS)
                r_pre = r_pres[kc]
                if y >= 0.5:
                    stab[kc] = min(MAX_STABILITY_DAYS, sc * (1.0 + alpha_s * (1.0 - r_pre) * w_nov * y * w))
                else:
                    stab[kc] = max(MIN_STABILITY_DAYS, sc * (1.0 - 0.30 * (1.0 - y) * w))
                last_at[kc] = at
                counts[kc] += w * w_nov
                lr = 0.45 / (1.0 + 0.25 * counts[kc])
                theta_est[kc] = _clamp(theta_est.get(kc, prof["mu"]) + lr * w * (y - p), -6.0, 6.0)
        return ll

    # Deterministic bounded coordinate search + refinement (fast, zero randomness).
    best_log_k = 0.0
    best_alpha = ALPHA_SPACE
    best_val = forward_objective(best_log_k, best_alpha)
    for step in (0.25, 0.10, 0.04):
        improved = True
        for _ in range(4):
            if not improved:
                break
            improved = False
            for dk, da in ((-step, 0.0), (step, 0.0), (0.0, -step), (0.0, step)):
                cand_k = _clamp(best_log_k + dk, -0.7, 0.7)
                cand_a = _clamp(best_alpha + da, 0.2, 1.2)
                val = forward_objective(cand_k, cand_a)
                if val > best_val + 1e-6:
                    best_val = val
                    best_log_k = cand_k
                    best_alpha = cand_a
                    improved = True

    per_kc_log_s = {}
    if fit_status == "individualized_map":
        kc_success = defaultdict(list)
        for obs in valid_obs:
            for kc, w in obs["kc_links"]:
                if kc not in cyclic_nodes and w >= 0.5:
                    kc_success[kc].append(obs["y"])
        for kc, ys in sorted(kc_success.items()):
            if len(ys) >= 10:
                rate = fsum(ys) / len(ys)
                shrink = len(ys) / (len(ys) + 10.0 * reg_strength)
                per_kc_log_s[kc] = _clamp((rate - 0.65) * 1.2 * shrink, -0.8, 0.8)

    return {
        "fit_status": fit_status,
        "effective_evidence": float(n_eff),
        "log_kappa": best_log_k,
        "alpha_space": best_alpha,
        "per_kc_log_s": per_kc_log_s,
        "regularization_strength": reg_strength,
        "parameter_bounds": {
            "log_kappa": [-0.7, 0.7],
            "alpha_space": [0.2, 1.2],
            "theta": [-6.0, 6.0],
        },
    }


def _solve_joint_map(active_kcs, active_obs, prior_mean, prior_var):
    """Damped Newton-Raphson MAP over connected KC components -> (theta_hat, cov_blocks)."""
    adj = defaultdict(set)
    kc_to_obs = defaultdict(list)
    for obs_idx, obs in enumerate(active_obs):
        kcs = [kc for kc, _ in obs["kc_links"]]
        for kc in kcs:
            kc_to_obs[kc].append(obs_idx)
        for i in range(len(kcs)):
            for j in range(i + 1, len(kcs)):
                adj[kcs[i]].add(kcs[j])
                adj[kcs[j]].add(kcs[i])

    visited = set()
    components = []
    for kc in sorted(active_kcs):
        if kc in visited:
            continue
        comp = []
        queue = deque([kc])
        visited.add(kc)
        while queue:
            cur = queue.popleft()
            comp.append(cur)
            for nb in sorted(adj.get(cur, ())):
                if nb not in visited:
                    visited.add(nb)
                    queue.append(nb)
        components.append(sorted(comp))

    theta_hat = {}
    var_hat = {}
    cov_blocks = {}
    truncated_blocks = set()

    for comp in components:
        # Enforce bounded block size for deterministic polynomial latency
        sub_blocks = [comp[i:i + MAX_JOINT_BLOCK] for i in range(0, len(comp), MAX_JOINT_BLOCK)]
        if len(sub_blocks) > 1:
            truncated_blocks.update(comp)
        for block in sub_blocks:
            block_set = set(block)
            n = len(block)
            idx_of = {kc: i for i, kc in enumerate(block)}
            obs_indices = sorted({oid for kc in block for oid in kc_to_obs[kc]})
            block_obs = []
            for oid in obs_indices:
                obs = active_obs[oid]
                kept = tuple((kc, w) for kc, w in obs["kc_links"] if kc in block_set)
                if kept:
                    w_sum = fsum(w for _, w in kept)
                    norm_kept = tuple((kc, w / w_sum) for kc, w in kept)
                    block_obs.append({**obs, "kc_links": norm_kept})

            theta = {kc: prior_mean[kc] for kc in block}

            def log_posterior(th_map):
                lp = -0.5 * fsum(((th_map[kc] - prior_mean[kc]) ** 2) / prior_var[kc] for kc in block)
                for obs in block_obs:
                    p, _, _ = _criterion_eval(th_map, obs)
                    y = obs["y"]
                    phi = obs["phi"]
                    lp += phi * (y * log(p) + (1.0 - y) * log(1.0 - p))
                return lp

            for _ in range(18):
                grad = [-(theta[kc] - prior_mean[kc]) / prior_var[kc] for kc in block]
                hess = [[0.0] * n for _ in range(n)]
                for i, kc in enumerate(block):
                    hess[i][i] = 1.0 / prior_var[kc]
                for obs in block_obs:
                    p, _, dp = _criterion_eval(theta, obs)
                    y = obs["y"]
                    phi = obs["phi"]
                    inv_var = 1.0 / max(p * (1.0 - p), EPS)
                    resid = phi * (y - p) * inv_var
                    gn_scale = phi * inv_var
                    links = obs["kc_links"]
                    for kc_i, _ in links:
                        i = idx_of[kc_i]
                        dpi = dp[kc_i]
                        grad[i] += resid * dpi
                        for kc_j, _ in links:
                            j = idx_of[kc_j]
                            hess[i][j] += gn_scale * dpi * dp[kc_j]
                step = _cholesky_solve(hess, grad)
                max_step = max((abs(v) for v in step), default=0.0)
                if max_step < 1e-6:
                    break
                cur_lp = log_posterior(theta)
                scale = 1.0
                if max_step > 1.5:
                    scale = 1.5 / max_step
                accepted = False
                for _ in range(10):
                    cand = {kc: _clamp(theta[kc] + scale * step[idx_of[kc]], -6.0, 6.0) for kc in block}
                    if log_posterior(cand) >= cur_lp - 1e-9:
                        theta = cand
                        accepted = True
                        break
                    scale *= 0.5
                if not accepted:
                    break

            # Final Hessian & Laplace covariance at converged MAP
            hess = [[0.0] * n for _ in range(n)]
            for i, kc in enumerate(block):
                hess[i][i] = 1.0 / prior_var[kc]
            for obs in block_obs:
                p, _, dp = _criterion_eval(theta, obs)
                phi = obs["phi"]
                gn_scale = phi / max(p * (1.0 - p), EPS)
                links = obs["kc_links"]
                for kc_i, _ in links:
                    i = idx_of[kc_i]
                    dpi = dp[kc_i]
                    for kc_j, _ in links:
                        j = idx_of[kc_j]
                        hess[i][j] += gn_scale * dpi * dp[kc_j]
            cov = _invert_spd(hess)
            for i, kc in enumerate(block):
                theta_hat[kc] = theta[kc]
                var_hat[kc] = max(1e-4, cov[i][i])
            cov_blocks[tuple(block)] = cov

    return theta_hat, var_hat, cov_blocks, truncated_blocks


def _solve_axis_offset(base_theta, axis_obs):
    """1D damped Newton for regularized cross-axis offset delta ~ N(0, TAU_AXIS^2)."""
    prior_prec = 1.0 / (TAU_AXIS * TAU_AXIS)
    delta = 0.0
    for _ in range(12):
        grad = -prior_prec * delta
        hess = prior_prec
        for obs in axis_obs:
            a, b, g, s = obs["item_model"]
            th_eff = base_theta + delta + obs["axis_offset"]
            q = _sigmoid(a * (th_eff - b))
            p = _clamp(g + (1.0 - g - s) * q, EPS, 1.0 - EPS)
            dp = (1.0 - g - s) * a * q * (1.0 - q)
            inv_var = 1.0 / max(p * (1.0 - p), EPS)
            grad += obs["phi"] * (obs["y"] - p) * inv_var * dp
            hess += obs["phi"] * inv_var * dp * dp
        step = grad / max(hess, EPS)
        delta = _clamp(delta + _clamp(step, -1.0, 1.0), -2.5, 2.5)
        if abs(step) < 1e-6:
            break
    # Final precision
    hess = prior_prec
    for obs in axis_obs:
        a, b, g, s = obs["item_model"]
        th_eff = base_theta + delta + obs["axis_offset"]
        q = _sigmoid(a * (th_eff - b))
        p = _clamp(g + (1.0 - g - s) * q, EPS, 1.0 - EPS)
        dp = (1.0 - g - s) * a * q * (1.0 - q)
        hess += obs["phi"] * (dp * dp) / max(p * (1.0 - p), EPS)
    return delta, 1.0 / max(hess, EPS)


def _compute_crossing_at(now, elapsed_days, theta_mean, theta_std, stability, kappa, gamma, psi, interference, a, b, g, s):
    """Find future timestamp within 2 days when predictive probability crosses CROSSING."""
    base_elapsed = max(0.0, elapsed_days)

    def pred_at(future_days):
        r = _retention_with_interference(base_elapsed + future_days, stability, kappa, gamma, interference)
        p, _ = _gh_predict(theta_mean + psi * log(max(r, EPS)), theta_std, a, b, g, s)
        return p

    if pred_at(0.0) <= CROSSING:
        return None
    if pred_at(2.0) > CROSSING:
        return None
    lo, hi = 0.0, 2.0
    for _ in range(24):
        mid = 0.5 * (lo + hi)
        if pred_at(mid) > CROSSING:
            lo = mid
        else:
            hi = mid
    return iso(now + timedelta(days=0.5 * (lo + hi)))


def derive(slice_data, prior_bundle_path=None, expected_prior_version=None):
    """Derive learner/cognition@4 tristate beliefs_v2 and V1-compatible state_vector."""
    now = instant(slice_data["as_of_at"])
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
    extracted = _extract_observations(slice_data, now, irt_prior)

    all_kcs = sorted(
        set(graph["nodes_meta"].keys())
        | set(graph["topo_order"])
        | graph["cyclic_nodes"]
        | extracted["all_event_kcs"]
    )
    kli_by_kc = {
        kc: graph["nodes_meta"].get(kc, {}).get("kli_profile", DEFAULT_KLI)
        for kc in all_kcs
    }

    # Tiered Empirical Bayes MAP
    fit = _fit_empirical_bayes_params(
        extracted["independent_obs"], kli_by_kc, kli_profiles, graph["cyclic_nodes"]
    )
    log_kappa_personal = fit["log_kappa"]
    alpha_space = fit["alpha_space"]
    per_kc_log_s = fit["per_kc_log_s"]

    # Stability & pre-event retention offsets
    stability, last_indep_at, interval_days, fire_gains, obs_offsets = _compute_stability_dynamics(
        extracted["independent_obs"],
        kli_by_kc,
        kli_profiles,
        graph["cyclic_nodes"],
        log_kappa_personal=log_kappa_personal,
        alpha_space=alpha_space,
        per_kc_log_s=per_kc_log_s,
    )

    # Filter independent observations to non-cyclic KCs and enrich with phi & offsets
    active_obs = []
    isolated_kcs = set()
    obs_by_kc = defaultdict(list)
    for obs, offsets in zip(extracted["independent_obs"], obs_offsets):
        kept = tuple((kc, w) for kc, w in obs["kc_links"] if kc not in graph["cyclic_nodes"])
        if not kept:
            continue
        w_sum = fsum(w for _, w in kept)
        norm_kept = tuple((kc, w / w_sum) for kc, w in kept)
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0) if obs["y"] < 0.5 else 1.0
        phi = NOVELTY[obs["novelty"]] * err_loss
        enriched = {**obs, "kc_links": norm_kept, "offsets": offsets, "phi": phi}
        active_obs.append(enriched)
        if len(norm_kept) == 1:
            isolated_kcs.add(norm_kept[0][0])
        for kc, _ in norm_kept:
            obs_by_kc[kc].append(enriched)

    active_kcs = sorted(obs_by_kc.keys())
    prior_mean = {kc: kli_profiles[kli_by_kc[kc]]["mu"] for kc in all_kcs}
    prior_var = {kc: kli_profiles[kli_by_kc[kc]]["tau"] ** 2 for kc in all_kcs}

    # Solve Joint MAP over active KCs
    theta_hat, var_hat, cov_blocks, truncated_blocks = _solve_joint_map(
        active_kcs, active_obs, prior_mean, prior_var
    )

    # Compute gradient-sensitivity attribution & multi-KC unlocalized diagnostics
    kc_attributions = defaultdict(list)
    joint_diags_by_kc = defaultdict(list)
    unlocalized_kcs = set()
    weak_criterion_by_kc = {}

    # Map KC -> block & covariance for negative-covariance diagnostic lookup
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
        _, dq, _ = _criterion_eval(theta_hat, obs)
        raw_sens = {kc: w * abs(dq[kc]) for kc, w in links}
        sens_total = fsum(raw_sens.values())
        resps = {
            kc: (raw_sens[kc] / sens_total if sens_total > EPS else w)
            for kc, w in links
        }
        kc_ids_sorted = sorted(kc for kc, _ in links)
        unisolated_members = [kc for kc in kc_ids_sorted if kc not in isolated_kcs]
        max_resp = max(resps.values())
        is_truncated = any(kc in truncated_blocks for kc in kc_ids_sorted)

        # Check negative off-diagonal covariance in the Laplace posterior block
        min_off_cov = 0.0
        cov_ref = None
        first_kc = kc_ids_sorted[0]
        if first_kc in kc_cov_info:
            block, idx_of, cov = kc_cov_info[first_kc]
            if all(kc in idx_of for kc in kc_ids_sorted):
                pairs = [
                    cov[idx_of[kc_ids_sorted[i]]][idx_of[kc_ids_sorted[j]]]
                    for i in range(len(kc_ids_sorted))
                    for j in range(i + 1, len(kc_ids_sorted))
                ]
                if pairs:
                    min_off_cov = min(pairs)
                    cov_ref = f"cov:{obs['criterion_id']}:min={min_off_cov:.4f}"

        is_unlocalized = (
            not is_truncated
            and len(unisolated_members) >= 2
            and max_resp < 0.55
            and obs["y"] < 0.5
        )
        diag_status = "truncated" if is_truncated else ("unlocalized" if is_unlocalized else "localized")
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

    # Observed KCs: active non-cyclic KCs that are NOT purely unlocalized
    observed_kcs = {kc for kc in active_kcs if kc not in unlocalized_kcs}

    # Backward FIRe: propagate bounded implicit stability renewal along verified prereq_of edges
    fire_credit = defaultdict(float)
    fire_basis_refs = defaultdict(list)
    for kc in sorted(observed_kcs):
        if kc not in fire_gains:
            continue
        queue = deque([(kc, gain, ref, 0) for gain, ref in fire_gains[kc]])
        while queue:
            cur, delta_s, ref, depth = queue.popleft()
            if depth >= MAX_PROPAGATION_DEPTH:
                continue
            for parent, weight, _ in graph["fire_parents"].get(cur, ()):
                if parent in graph["cyclic_nodes"]:
                    continue
                propagated = min(GAMMA_FIRE * weight * delta_s, GAMMA_FIRE * delta_s)
                if propagated <= 1e-4:
                    continue
                fire_credit[parent] = min(MAX_STABILITY_DAYS * 0.25, fire_credit[parent] + propagated)
                if ref not in fire_basis_refs[parent]:
                    fire_basis_refs[parent].append(ref)
                queue.append((parent, propagated, ref, depth + 1))

    # Apply FIRe implicit stability renewal to already-observed prerequisites (never fabricating observed!)
    for kc in observed_kcs:
        if fire_credit[kc] > 0.0:
            stability[kc] = min(MAX_STABILITY_DAYS, stability[kc] + fire_credit[kc])

    # Compute read-time base retentions R_k^base(now) for all KCs (for confusion interference)
    base_r_now = {}
    for kc in all_kcs:
        prof = kli_profiles[kli_by_kc[kc]]
        kappa_eff = prof["kappa"] * exp(log_kappa_personal)
        if kc in observed_kcs and kc in last_indep_at:
            dt = max(0.0, (now - last_indep_at[kc]).total_seconds() / DAY_SECONDS)
            base_r_now[kc] = _base_retention(dt, stability[kc], kappa_eff, prof["gamma"])
        else:
            base_r_now[kc] = 0.0

    # Read-time interference I_c(now), R_c(now), and observed posterior predictions
    interference_now = {}
    r_curve_now = {}
    observed_summary = {}
    for kc in sorted(observed_kcs):
        prof = kli_profiles[kli_by_kc[kc]]
        kappa_eff = prof["kappa"] * exp(log_kappa_personal)
        dt = max(0.0, (now - last_indep_at[kc]).total_seconds() / DAY_SECONDS)
        interf = fsum(w * (1.0 - base_r_now.get(nb, 0.0)) for nb, w in graph["confusion_neighbors"].get(kc, ()))
        r_c = _retention_with_interference(dt, stability[kc], kappa_eff, prof["gamma"], interf)
        interference_now[kc] = interf
        r_curve_now[kc] = r_c
        th_eff = theta_hat[kc] + prof["psi"] * log(max(r_c, EPS))
        std = sqrt(var_hat[kc])
        prob_now, interval_now = _gh_predict(th_eff, std, *default_irt)
        prob_base, _ = _gh_predict(theta_hat[kc], std, *default_irt)
        crossing = _compute_crossing_at(
            now, dt, theta_hat[kc], std, stability[kc], kappa_eff, prof["gamma"], prof["psi"], interf, *default_irt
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

    # Forward DAG hierarchy prior propagation for unobserved non-cyclic nodes
    propagated_mean = {}
    propagated_var = {}
    propagated_refs = {}
    for kc in graph["topo_order"]:
        prof = kli_profiles[kli_by_kc[kc]]
        if kc in observed_kcs:
            propagated_mean[kc] = theta_hat[kc]
            propagated_var[kc] = var_hat[kc]
            refs = []
            for obs in obs_by_kc[kc]:
                if obs["fact_ref"] not in refs:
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
            for p, _, edge_ref in parents_with_support:
                if edge_ref not in refs:
                    refs.append(edge_ref)
                for pref in propagated_refs.get(p, ()):
                    if pref not in refs:
                        refs.append(pref)
            propagated_refs[kc] = refs

    # Unmapped multi-KC events -> record unlocalized joint diagnostics & weak hierarchy prior refs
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

    # Build preliminary beliefs_v2 (before frontier)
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

        if kc in graph["cyclic_nodes"]:
            belief = {
                **common,
                "state": "unknown",
                "reason": "concept-graph-cycle",
                "needed": ["resolve-prerequisite-graph-cycle"],
            }
        elif kc in observed_kcs:
            info = observed_summary[kc]
            ev_refs = []
            for obs in obs_by_kc[kc]:
                if obs["fact_ref"] not in ev_refs:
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
            prob, interval = _gh_predict(fire_mean, fire_std, *default_irt)
            belief = {
                **common,
                "state": "prior_belief",
                "probability": round(prob, 6),
                "interval": [round(interval[0], 6), round(interval[1], 6)],
                "basis_refs": list(fire_basis_refs[kc]),
                "prior_reason": "fire",
            }
        elif kc in propagated_mean:
            prob, interval = _gh_predict(propagated_mean[kc], sqrt(propagated_var[kc]), *default_irt)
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
            prob, interval = _gh_predict(soft_mean, soft_std, *default_irt)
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
        elif extracted["assisted_by_kc"].get(kc):
            belief = {
                **common,
                "state": "unknown",
                "reason": "missing-independent-scored-evidence",
                "needed": ["independent-scored-attempt"],
            }
        else:
            belief = {
                **common,
                "state": "unknown",
                "reason": "missing-independent-scored-evidence",
                "needed": ["independent-scored-attempt"],
            }

        # Deterministic 4-knob env_policy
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

    # Project V1-compatible state_vector (IRON RULE: ONLY observed -> known!)
    axis_indep_obs = defaultdict(list)
    for obs in active_obs:
        for kc, w in obs["kc_links"]:
            if kc not in observed_kcs:
                continue
            key = (kc, *obs["axes"], obs["novelty"])
            axis_indep_obs[key].append({**obs, "axis_offset": obs["offsets"].get(kc, 0.0)})

    state_vector = []
    posterior_for_candidates = {}
    all_axis_keys = sorted(extracted["axis_events_seen"].keys(), key=lambda k: tuple(part or "" for part in k))
    for key in all_axis_keys:
        kc, rep, ctx, method, novelty = key
        raw_events = extracted["axis_events_seen"][key]
        refs = []
        seen_refs = set()
        for _, ev_ref, _ in sorted(raw_events, key=lambda t: (t[0], t[1])):
            if ev_ref not in seen_refs:
                seen_refs.add(ev_ref)
                refs.append({"ref": ev_ref[0], "rev": ev_ref[1]})
        base_row = {
            "concept_id": kc,
            "representation": rep,
            "context": ctx,
            "method": method,
            "item_novelty": novelty,
            "evidence_refs": refs,
        }
        belief = belief_by_kc.get(kc)
        if belief is None or belief["state"] != "observed" or not axis_indep_obs.get(key):
            reason = (
                belief["reason"]
                if belief is not None and belief["state"] == "unknown"
                else "missing-independent-scored-evidence"
            )
            state_vector.append({
                **base_row,
                "state": "unknown",
                "uncertainty": unknown(reason),
            })
            continue

        info = observed_summary[kc]
        prof = kli_profiles[kli_by_kc[kc]]
        kappa_eff = prof["kappa"] * exp(log_kappa_personal)
        axis_obs = axis_indep_obs[key]
        delta_axis, var_axis = _solve_axis_offset(info["theta"], axis_obs)
        # Only shift by delta_axis when multiple axes exist for this KC; for single-axis KC
        # keep exact KC posterior so state_vector matches beliefs_v2 identically.
        kc_axis_count = sum(1 for k in axis_indep_obs if k[0] == kc)
        if kc_axis_count > 1:
            th_axis = _clamp(info["theta"] + delta_axis, -6.0, 6.0)
            std_axis = sqrt(info["var"] + var_axis * 0.25)
        else:
            th_axis = info["theta"]
            std_axis = sqrt(info["var"])
        r_c = info["r_curve"]
        th_eff = th_axis + prof["psi"] * log(max(r_c, EPS))
        p_now, (low, high) = _gh_predict(th_eff, std_axis, *default_irt)
        p_base, _ = _gh_predict(th_axis, std_axis, *default_irt)
        eff_ev = fsum(o["phi"] for o in axis_obs)
        last_axis_at = max(o["at"] for o in axis_obs)
        row = {
            **base_row,
            "state": "known",
            "mastery_prob": round(p_base, 6),
            "r_now": round(p_now, 6),
            "last_at": iso(last_axis_at),
            "interval_days": list(interval_days[kc]),
            "stability_days": round(info["stability_days"], 6),
            "difficulty": round(_clamp(1.0 - p_base, 0.0, 1.0), 6),
            "effective_evidence": round(eff_ev, 6),
            "uncertainty": {"kind": "interval", "low": round(low, 6), "high": round(high, 6)},
        }
        crossing = _compute_crossing_at(
            now, info["elapsed_days"], th_axis, std_axis, info["stability_days"], kappa_eff, prof["gamma"],
            prof["psi"], interference_now[kc], *default_irt
        )
        if crossing is not None:
            row["crossing_at"] = crossing
        state_vector.append(row)
        posterior_for_candidates[key] = (p_now, eff_ev)

    # Candidate ranking (strictly read-only over frozen posteriors -> F37 zero drift!)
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
        # Penalize unlocalized multi-KC ambiguity relative to single-KC probes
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

    # Anomalies (high-confidence errors + concept-graph cycles)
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
    if graph["cyclic_nodes"]:
        signals.append({
            "type": "concept-graph-cycle",
            "refs": graph["cyclic_edge_refs"] or sorted(graph["cyclic_nodes"]),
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
