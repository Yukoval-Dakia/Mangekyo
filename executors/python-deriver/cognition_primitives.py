"""Shared stdlib-only primitives and prior loader for learner/cognition@6 and @6.1."""
import calendar
import copy
import hashlib
import json
import re
from collections import defaultdict, deque
from datetime import datetime, timezone
from math import exp, fsum, isfinite, log, log2, sqrt
from pathlib import Path

BUILTIN_SAFE_PRIOR_VERSION = "kli-population-v1-builtin"
SHIPPED_PRIOR_BUNDLE_VERSION = "kli-population-v1"
APPROVED_PRIOR_BUNDLE_PATH = Path(__file__).resolve().parent / "priors" / "kli-population-v1.json"
EKF_PATH = APPROVED_PRIOR_BUNDLE_PATH.with_name("ekf-v7.json")
EKF_DEFAULTS = {
    "q_step": 0.055, "q_time": 0.020, "var_min": 0.08, "var_max": 2.40,
    "learn_pass": 0.16, "stu_prior_var": 0.85, "stu_q_step": 0.008,
}
KLI_PROFILES = ("memory_discrimination", "procedural_fluency", "principle_intuition", "open_construction")
_CALIBRATION_STATUSES = ("review_required", "calibrated", "approved")
DEFAULT_KLI_PROFILES = {
    "memory_discrimination": {"mu": -0.10, "tau": 1.10, "kappa": 0.70, "gamma": 0.45, "psi": 1.40},
    "procedural_fluency": {"mu": 0.00, "tau": 1.00, "kappa": 1.00, "gamma": 0.28, "psi": 1.20},
    "principle_intuition": {"mu": 0.10, "tau": 1.05, "kappa": 1.80, "gamma": 0.14, "psi": 1.00},
    "open_construction": {"mu": 0.00, "tau": 1.15, "kappa": 1.30, "gamma": 0.20, "psi": 1.05},
}
DEFAULT_IRT_PRIOR = {
    "discrimination": {"mean": 1.15, "interval": [0.60, 2.00]},
    "difficulty": {"mean": 0.00, "interval": [-2.00, 2.00]},
    "guess": {"mean": 0.05, "interval": [0.00, 0.25]},
    "slip": {"mean": 0.05, "interval": [0.00, 0.20]},
}

DAY_SECONDS = 86_400
CROSSING = 0.60
NOVELTY = {"same": 0.4, "isomorphic": 0.8, "transfer": 1.0}
ERROR_LOSS = {"reading": 0.75, "modeling": 1.0, "strategy": 1.0, "execution": 0.5, "expression": 0.4}

EPS = 1e-9
LAMBDA_INTERFERENCE = 0.85
TAU_ENC_DAYS = 2.0
TAU_PROBE_SQ = 0.65
MIN_STABILITY_DAYS = 0.5
MAX_STABILITY_DAYS = 365.0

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

R_ANCHOR = 0.90
SHORT_GAMMA = 0.50
SHORT_FACTOR = 19.0 / 81.0
OMEGA_MAX = 0.35
TAU_MIX = 0.25
BASE_S_LONG = 2.5
S0_FAIL = 0.45
S0_PASS = 3.20
INIT_S_SHORT = 0.12
MIN_S_SHORT = 0.005
MAX_S_SHORT = 1.5
BETA_S = 0.18
BETA_R = 1.05
ALPHA_SPACE_DEFAULT = 2.20
ETA_1 = 0.55
ETA_2 = 0.20
ETA_3 = 0.15
ETA_CON = 0.12
LAPSE_CF = 1.60
LAPSE_DF = 0.25
LAPSE_NU = 0.26
LAPSE_RHO = 1.40

GAMMA_MIN = 0.08
GAMMA_MAX = 0.80
CMRR_MAX_RETENTION = 0.95

# FSRS-6 discipline-specific power-law decay exponent w_20:
# Declarative recall (思政/语文古诗文/词汇) decays faster in the tail than
# procedural fluency (物理/数学/算法) and conceptual principles.
DISCIPLINE_W20 = {
    "memory_discrimination": 0.45,
    "procedural_fluency": 0.24,
    "open_construction": 0.18,
    "principle_intuition": 0.14,
}
DEFAULT_KLI = "procedural_fluency"
RHO_GRAPH = 0.55
KNOWLEDGE_FORMS = {
    "memory_discrimination": "contrast_card",
    "procedural_fluency": "faded_micro_drill",
    "principle_intuition": "plain_intuition_with_live_diagram",
    "open_construction": "rubric_draft_bench",
}

FIRE_MAX_DEPTH = 4
FIRE_HOP_DECAY = 0.70
FIRE_MAX_PATH_WEIGHT = 0.75
FIRE_THETA_GATE = -0.50
SUBSKILL_FALLBACK_WEIGHT = 0.35
# Speed-gated blocking thresholds (ms) per KLI profile: excessively slow or too-fast passes block downward FIRe credit
FIRE_MIN_DURATION_MS = 500.0
FIRE_SPEED_GATE_MS = {
    "memory_discrimination": 9_000.0,
    "procedural_fluency": 90_000.0,
    "principle_intuition": 120_000.0,
    "open_construction": 180_000.0,
}
RT_FLUENCY_REF_MS = 2_400.0
REFERENCE_PEEK_SLONG_MULT = 0.45
REFERENCE_PEEK_FIRE_MULT = 0.35
SAME_DAY_SLONG_CAP_MULT = 1.08

KLI_COSTS = {
    "memory_discrimination": (0.25, 0.75),
    "procedural_fluency": (2.50, 6.50),
    "principle_intuition": (3.50, 8.00),
    "open_construction": (6.00, 12.00),
}
CROSSING_HORIZON_DAYS = 365.0

_TS_RE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z\Z")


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


def parse_ref_key(ref):
    """Split a composite submission-item reference into (base_id, item_id)."""
    if isinstance(ref, str):
        if ref.startswith('["'):
            try:
                parsed = json.loads(ref)
            except ValueError:
                parsed = None
            if (isinstance(parsed, list) and len(parsed) >= 2
                    and all(isinstance(part, str) for part in parsed[:2])):
                return parsed[0], parsed[1]
        base, sep, item = ref.partition("#")
        if sep:
            return base, item
    return ref, None


def event_source_key(event):
    """Canonical `(fact_id, fact_rev, item_id)` source identity for dedup and grouping."""
    base, item = parse_ref_key(event["ref"])
    fact_ref = event.get("fact_ref")
    fact_id = fact_ref["id"] if isinstance(fact_ref, dict) and isinstance(fact_ref.get("id"), str) else base
    fact_rev = (
        fact_ref["rev"]
        if isinstance(fact_ref, dict) and type(fact_ref.get("rev")) is int
        else event["rev"]
    )
    explicit_item = event.get("item_id")
    item_id = explicit_item if isinstance(explicit_item, str) and explicit_item else (item or "")
    return (fact_id, fact_rev, item_id)


def omission_matches(event, omissions):
    """Canonical omission shielding (P0-1)."""
    base, item = parse_ref_key(event["ref"])
    explicit_item = event.get("item_id")
    effective_item = explicit_item if isinstance(explicit_item, str) and explicit_item else item
    candidates = []
    fact_ref = event.get("fact_ref")
    if isinstance(fact_ref, dict) and isinstance(fact_ref.get("id"), str):
        candidates.append((fact_ref["id"], fact_ref.get("rev"), effective_item))
    candidates.append((base, event["rev"], effective_item))
    if item is not None:
        candidates.append((event["ref"], event["rev"], None))
    for omission in omissions:
        ref = omission["ref"]
        want_item = omission.get("item_id")
        for candidate_id, candidate_rev, candidate_item in candidates:
            if candidate_id == ref["id"] and candidate_rev == ref["rev"]:
                if want_item is None or candidate_item == want_item:
                    return True
    return False


def unknown(reason):
    needed = "select-target-dimension" if reason == "multiple-dimensions" else "independent-scored-attempt-in-target-dimension"
    return {"kind": "unknown", "reason": reason, "needed": needed}


def entropy(p):
    if p <= 0 or p >= 1:
        return 0.0
    return -p * log2(p) - (1 - p) * log2(1 - p)


def anchor_factor(gamma):
    g = _clamp(gamma, GAMMA_MIN, GAMMA_MAX)
    return (R_ANCHOR ** (-1.0 / g)) - 1.0


def anchored_long_retention(dt_days, s_long, kappa_eff, gamma, interference=0.0):
    if dt_days <= 0.0:
        return 1.0
    g = _clamp(gamma, GAMMA_MIN, GAMMA_MAX)
    denom = max(EPS, s_long * kappa_eff)
    x = (dt_days * exp(LAMBDA_INTERFERENCE * max(0.0, interference))) / denom
    u = anchor_factor(g) * x
    return _clamp((1.0 + u) ** (-g), EPS, 1.0)


def short_retention(dt_raw_days, s_short):
    if dt_raw_days <= 0.0:
        return 1.0
    u = SHORT_FACTOR * dt_raw_days / max(MIN_S_SHORT, s_short)
    return _clamp((1.0 + u) ** (-SHORT_GAMMA), EPS, 1.0)


def dual_track_retention(dt_eff, dt_raw, s_long, s_short, kappa_eff, gamma, interference=0.0):
    r_long = anchored_long_retention(dt_eff, s_long, kappa_eff, gamma, interference)
    if dt_raw <= 0.0:
        return r_long, r_long, 1.0
    r_short = short_retention(dt_raw, s_short)
    omega = ((OMEGA_MAX * s_short) / max(EPS, s_short + TAU_MIX * s_long)) * exp(-dt_raw / 3.0)
    r_mix = _clamp((1.0 - omega) * r_long + omega * r_short, EPS, 1.0)
    return r_mix, r_long, r_short


def _unit_recall_gain(s_long, d_tilde, r_pre, alpha_space):
    return alpha_space * (1.5 - d_tilde) * (max(MIN_STABILITY_DAYS, s_long) ** (-BETA_S)) * (
        exp(BETA_R * max(0.0, 1.0 - r_pre)) - 1.0
    )


def _lapse_stability(s_long, d_tilde, r_pre):
    return (
        LAPSE_CF * ((0.5 + d_tilde) ** (-LAPSE_DF))
        * (((max(MIN_STABILITY_DAYS, s_long) + 1.0) ** LAPSE_NU) - 1.0)
        * exp(LAPSE_RHO * max(0.0, 1.0 - r_pre))
    )


def resolve_fsrs6_w20(kli, prof_gamma=None):
    """Resolve FSRS-6 discipline-specific power-law decay exponent w_20 in [GAMMA_MIN, GAMMA_MAX]."""
    base = DISCIPLINE_W20.get(kli, DISCIPLINE_W20[DEFAULT_KLI])
    if prof_gamma is None or not isfinite(prof_gamma):
        return _clamp(base, GAMMA_MIN, GAMMA_MAX)
    return _clamp(0.65 * base + 0.35 * float(prof_gamma), GAMMA_MIN, GAMMA_MAX)


def compute_exam_targeted_mrr(r_mrr_base, exam_horizon_days, max_retention=CMRR_MAX_RETENTION):
    """Exam-Targeted CMRR: smoothly lifts target retention as exam nears with hard ceiling <= 0.95."""
    cap = _clamp(float(max_retention), 0.72, CMRR_MAX_RETENTION)
    base = _clamp(float(r_mrr_base), 0.72, cap)
    if exam_horizon_days is None or not isfinite(exam_horizon_days) or exam_horizon_days <= 0.0:
        return round(base, 6)
    lift = 0.09 * exp(-float(exam_horizon_days) / 14.0)
    return round(min(cap, base + lift), 6)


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


def _extract_fact_ref(event):
    fact_ref = event.get("fact_ref")
    if isinstance(fact_ref, dict) and isinstance(fact_ref.get("id"), str) and type(fact_ref.get("rev")) is int:
        return {"id": fact_ref["id"], "rev": fact_ref["rev"]}
    base, _ = parse_ref_key(event["ref"])
    return {"id": base, "rev": event["rev"]}


def _confidence_weight(obs):
    conf = obs.get("confidence")
    if conf is not None and conf <= 0.35 and obs["y"] >= 0.5:
        return 0.35
    return 1.0


def _parse_graph(slice_data):
    graph = slice_data.get("concept_graph") or {}
    nodes_meta = {}
    for node in graph.get("nodes", ()):
        kli = node.get("kli_profile", DEFAULT_KLI)
        nodes_meta[node["kc_id"]] = {
            "kli_profile": kli if kli in KLI_PROFILES else DEFAULT_KLI,
            "study_stage": node.get("study_stage"),
            "target_level": node.get("target_level"),
        }

    raw_prereq_in, confusion_neighbors = defaultdict(list), defaultdict(list)
    all_dag_nodes = set(nodes_meta.keys())
    dag_edges = []
    for edge in graph.get("edges", ()):
        u, v, kind = edge["from_kc_id"], edge["to_kc_id"], edge["kind"]
        weight, verified, ref = _clamp(float(edge["weight"]), 0.0, 1.0), bool(edge.get("verified", False)), edge["ref"]
        all_dag_nodes.update((u, v))
        eff_w = weight if verified else 0.5 * weight
        if kind in ("confuses_with", "contrasts_with"):
            if u != v and weight > 0.0:
                confusion_neighbors[u].append((v, eff_w))
                confusion_neighbors[v].append((u, eff_w))
        elif kind in ("prereq_of", "subskill_of"):
            dag_edges.append((u, v, kind, eff_w, verified, ref))
            raw_prereq_in[v].append((u, eff_w, kind, verified, ref))
        elif kind == "encompasses":
            # Reverse orientation (v -> u) aligns higher->prereq encompasses with prereq->higher DAG order.
            dag_edges.append((v, u, kind, eff_w, verified, ref))

    prereq_in = defaultdict(list)
    for v, edges in raw_prereq_in.items():
        w_sum = fsum(e[1] for e in edges)
        scale = 1.0 / w_sum if w_sum > 1.0 else 1.0
        prereq_in[v] = [(u, eff_w * scale, kind, verified, ref) for u, eff_w, kind, verified, ref in edges]

    adj, cyclic_nodes = defaultdict(list), set()
    for u, v, _, _, _, _ in dag_edges:
        if u == v:
            cyclic_nodes.add(u)
        adj[u].append(v)

    index_counter, indices, lowlink, on_stack, tarjan_stack = 0, {}, {}, set(), []

    def enter(node, call_stack):
        nonlocal index_counter
        indices[node] = lowlink[node] = index_counter
        index_counter += 1
        tarjan_stack.append(node)
        on_stack.add(node)
        call_stack.append((node, iter(sorted(adj.get(node, ())))))

    for start in sorted(all_dag_nodes):
        if start in indices:
            continue
        call_stack = []
        enter(start, call_stack)
        while call_stack:
            v, it = call_stack[-1]
            w = next(it, None)
            if w is None:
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
                    lowlink[parent] = min(lowlink[parent], lowlink[v])
            elif w not in indices:
                enter(w, call_stack)
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], indices[w])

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

    cyclic_edge_refs = sorted({ref["id"] for u, v, _, _, _, ref in dag_edges if u in cyclic_nodes or v in cyclic_nodes})
    return {
        "nodes_meta": nodes_meta, "prereq_in": prereq_in, "confusion_neighbors": confusion_neighbors,
        "topo_order": topo_order, "cyclic_nodes": cyclic_nodes, "cyclic_edge_refs": cyclic_edge_refs,
    }


def _extract_observations(slice_data, now_days, default_irt, ts_cache):
    omissions = slice_data.get("omissions") or ()
    has_omissions = bool(omissions)
    independent_obs, seen_identities = [], {}
    assisted_by_kc, axis_events_seen = defaultdict(list), defaultdict(list)
    shadow_warmup_kcs = set()
    high_conf_errors_by_kc, anomalies_by_stage = defaultdict(set), defaultdict(set)
    lucky_guess_refs, all_event_kcs, rebuttal_events = set(), set(), []
    rebuttal_kinds_valid = ("lucky_guess", "execution_slip", "feel_shaky", "feel_solid_verify")

    def extract_rebuttal_entries(claim_ids):
        found = []
        for cid in claim_ids:
            if isinstance(cid, str) and cid.startswith("rebuttal:"):
                parts = cid.split(":", 3)
                if len(parts) >= 2 and parts[1] in rebuttal_kinds_valid:
                    target_kc = parts[3] if len(parts) >= 4 and parts[3] else None
                    entry = (parts[1], target_kc)
                    if entry not in found:
                        found.append(entry)
        return found

    def resolve_rebuttals_for_kcs(entries, kcs):
        kc_set = set(kcs)
        matched_kinds = []
        guess_all, slip_all = False, False
        guess_kcs, slip_kcs = set(), set()
        for kind, target_kc in entries:
            if target_kc is not None and target_kc not in kc_set:
                continue
            if kind not in matched_kinds:
                matched_kinds.append(kind)
            if kind == "lucky_guess":
                if target_kc is None:
                    guess_all = True
                else:
                    guess_kcs.add(target_kc)
            elif kind == "execution_slip":
                if target_kc is None:
                    slip_all = True
                else:
                    slip_kcs.add(target_kc)
        return (
            matched_kinds,
            None if guess_all else frozenset(guess_kcs),
            None if slip_all else frozenset(slip_kcs),
            guess_all or bool(guess_kcs),
            slip_all or bool(slip_kcs),
        )

    def record_anomalies(outcome, confidence, error_stage, is_independent, kcs, ev_ref, reb_kinds=(), slip_kcs=None):
        if outcome == "incorrect" and confidence is not None and confidence >= 0.8:
            unrebutted = [] if ("execution_slip" in reb_kinds and slip_kcs is None) else [
                kc for kc in kcs if slip_kcs is None or kc not in slip_kcs
            ]
            if unrebutted:
                anomalies_by_stage[error_stage].add(ev_ref)
                for kc in unrebutted:
                    high_conf_errors_by_kc[kc].add(ev_ref)
        if is_independent and outcome == "correct" and (
            (confidence is not None and 0.0 <= confidence <= 0.35) or "lucky_guess" in reb_kinds
        ):
            lucky_guess_refs.add(ev_ref)

    def mark_seen(kcs, axes, novelty, at_days, ev_ref, is_indep):
        for kc in kcs:
            all_event_kcs.add(kc)
            axis_events_seen[(kc, *axes, novelty)].append((at_days, ev_ref, is_indep))

    def push_obs(identity, sig, obs, is_independent):
        if identity in seen_identities:
            if seen_identities[identity] != sig:
                raise ValueError("conflicting observations of one source in one dimension")
            return
        seen_identities[identity] = sig
        if is_independent:
            independent_obs.append(obs)
        else:
            for kc, _ in obs["kc_links"]:
                assisted_by_kc[kc].append(obs)

    for event in slice_data["events"]:
        at_days = _ts_to_days(event["occurred_at"], ts_cache)
        if at_days > now_days or (has_omissions and omission_matches(event, omissions)):
            continue
        if "exam_pacing" in event or "exam_pacing_item" in event:
            continue
        if event.get("method") == "shadow_self_assessment":
            # Self-assessments have zero mastery weight. A reported difficulty can ask for a hint.
            if event["help_level"] == "hinted":
                all_event_kcs.update(event["concept_ids"])
                if event["outcome"] == "incorrect":
                    shadow_warmup_kcs.update(event["concept_ids"])
            continue
        help_level, novelty = event["help_level"], event["item_novelty"]
        is_independent = help_level == "independent"
        axes = (event.get("representation"), event.get("context"), event.get("method"))
        fact_ref, ev_ref, source_key = _extract_fact_ref(event), (event["ref"], event["rev"]), event_source_key(event)
        item_id, confidence = event.get("item_id"), event.get("confidence")
        item_model = _clamp_item_model(event.get("item_model"), default_irt)
        raw_dur = event.get("effective_duration_ms")
        eff_dur_ms = float(raw_dur) if _is_finite_num(raw_dur) and raw_dur >= 0.0 else None
        claim_ids = event.get("claim_ids") or ()
        reb_entries = extract_rebuttal_entries(claim_ids)
        if reb_entries and event.get("outcome") == "unknown" and not event.get("criteria"):
            concepts_reb = sorted(set(event.get("concept_ids") or ()))
            if concepts_reb:
                all_event_kcs.update(concepts_reb)
                for rk, target_kc in reb_entries:
                    scoped = [target_kc] if target_kc in concepts_reb else ([] if target_kc is not None else concepts_reb)
                    if scoped:
                        rebuttal_events.append((at_days, ev_ref, rk, scoped))
            continue
        is_ref_peek = bool(is_independent and (event.get("method") == "reference_peek" or "signal:reference_peek" in claim_ids))
        base_obs = {
            "at_days": at_days, "source_key": source_key, "novelty": novelty, "axes": axes,
            "item_model": item_model, "fact_ref": fact_ref, "ev_ref": ev_ref, "help_level": help_level,
            "confidence": confidence, "effective_duration_ms": eff_dur_ms, "reference_peek": is_ref_peek,
        }

        criteria = event.get("criteria")
        has_any_criterion_links, linked_criteria = False, []
        if isinstance(criteria, list):
            for idx, criterion in enumerate(criteria):
                links = criterion.get("kc_links") if isinstance(criterion, dict) else None
                if not isinstance(links, list) or not links:
                    continue
                sorted_raw = sorted(
                    ((lnk["kc_id"], lnk.get("role", ""), lnk.get("source", ""), float(lnk["weight"]))
                     for lnk in links
                     if isinstance(lnk, dict) and isinstance(lnk.get("kc_id"), str) and type(lnk.get("weight")) in (int, float)),
                    key=lambda item: (item[0], item[1], item[2]),
                )
                if not sorted_raw:
                    continue
                has_any_criterion_links = True
                merged_pos, all_linked_kcs = {}, []
                for kc_id, _, _, w in sorted_raw:
                    if kc_id not in all_linked_kcs:
                        all_linked_kcs.append(kc_id)
                    if w > 0.0:
                        merged_pos[kc_id] = merged_pos.get(kc_id, 0.0) + w
                if merged_pos:
                    linked_criteria.append((idx, criterion, [(kc_id, merged_pos[kc_id]) for kc_id in sorted(merged_pos)]))
                else:
                    mark_seen(all_linked_kcs, axes, novelty, at_days, ev_ref, False)

        if has_any_criterion_links:
            for idx, criterion, valid_links in linked_criteria:
                cid = criterion.get("criterion_id") or f"criterion-{idx}"
                w_sum = fsum(w for _, w in valid_links)
                norm_links = tuple((kc, round(w / w_sum, 12)) for kc, w in valid_links)
                kcs = [kc for kc, _ in norm_links]
                outcome, maximum, earned = criterion.get("outcome"), criterion.get("maximum"), criterion.get("earned")
                error_stage, interaction = criterion.get("error_stage"), criterion.get("interaction") or "conjunctive"
                mark_seen(kcs, axes, novelty, at_days, ev_ref, is_independent)
                if maximum is None or outcome not in ("correct", "incorrect", "partial"):
                    continue
                score_norm = criterion.get("score_norm")
                sn = float(score_norm) if score_norm is not None else None
                has_pos_max = type(maximum) in (int, float) and float(maximum) > 0.0
                has_explicit_full = (
                    (sn is not None and sn >= 1.0 - 1e-9)
                    or (has_pos_max and type(earned) in (int, float) and float(earned) >= float(maximum) - 1e-9)
                )
                fire_eligible_score = (not has_pos_max) or has_explicit_full
                if sn is not None:
                    y = _clamp(sn, 0.0, 1.0)
                elif has_pos_max and type(earned) in (int, float):
                    y = _clamp(float(earned) / float(maximum), 0.0, 1.0)
                else:
                    y = 1.0 if outcome == "correct" else (0.5 if outcome == "partial" else 0.0)
                crit_rebs, guess_kcs, slip_kcs, has_guess, has_slip = resolve_rebuttals_for_kcs(reb_entries, kcs)
                record_anomalies(outcome, confidence, error_stage, is_independent, kcs, ev_ref, crit_rebs, slip_kcs)
                push_obs(
                    (source_key, cid, norm_links, axes, novelty),
                    (at_days, y, sn, fire_eligible_score, outcome, help_level, error_stage, item_model, interaction),
                    {
                        **base_obs, "criterion_id": cid, "kc_links": norm_links, "is_comp": interaction == "compensatory",
                        "item_key": item_id if isinstance(item_id, str) and item_id else f"crit:{cid}",
                        "y": y, "score_norm": sn, "fire_eligible_score": fire_eligible_score,
                        "outcome": outcome, "error_stage": error_stage, "attribution_mode": "criterion",
                        "rebuttal_lucky_guess": has_guess, "rebuttal_execution_slip": has_slip,
                        "rebuttal_lucky_guess_kcs": guess_kcs, "rebuttal_execution_slip_kcs": slip_kcs,
                    },
                    is_independent,
                )
            continue

        concepts = sorted(set(event["concept_ids"]))
        mark_seen(concepts, axes, novelty, at_days, ev_ref, is_independent)
        outcome, error_stage = event["outcome"], event.get("error_stage")
        kc_rebs, guess_kcs, slip_kcs, has_guess, has_slip = resolve_rebuttals_for_kcs(reb_entries, concepts)
        record_anomalies(outcome, confidence, error_stage, is_independent, concepts, ev_ref, kc_rebs, slip_kcs)
        if outcome not in ("correct", "incorrect", "partial") or len(concepts) != 1 or event.get("attribution_status") == "unknown":
            continue
        score_norm = event.get("score_norm")
        sn = float(score_norm) if score_norm is not None else None
        y = _clamp(sn, 0.0, 1.0) if sn is not None else (1.0 if outcome == "correct" else (0.5 if outcome == "partial" else 0.0))
        kc = concepts[0]
        push_obs(
            (source_key, "single_kc_fallback", ((kc, 1.0),), axes, novelty),
            (at_days, y, sn, outcome, help_level, error_stage, item_model, "conjunctive"),
            {
                **base_obs, "criterion_id": "single_kc_fallback", "kc_links": ((kc, 1.0),), "is_comp": False,
                "item_key": item_id if isinstance(item_id, str) and item_id else f"kc:{kc}:{novelty}",
                "y": y, "score_norm": sn, "outcome": outcome, "error_stage": error_stage,
                "attribution_mode": "single_kc_fallback",
                "rebuttal_lucky_guess": has_guess, "rebuttal_execution_slip": has_slip,
                "rebuttal_lucky_guess_kcs": guess_kcs, "rebuttal_execution_slip_kcs": slip_kcs,
            },
            is_independent,
        )

    independent_obs.sort(key=lambda o: (
        o["at_days"], o["source_key"], o["criterion_id"], tuple(a or "" for a in o["axes"]), o["novelty"],
    ))
    rebuttal_events.sort(key=lambda r: (r[0], r[1], r[2]))
    return {
        "independent_obs": independent_obs, "assisted_by_kc": assisted_by_kc,
        "high_conf_errors_by_kc": high_conf_errors_by_kc, "lucky_guess_refs": lucky_guess_refs,
        "anomalies_by_stage": anomalies_by_stage, "axis_events_seen": axis_events_seen, "all_event_kcs": all_event_kcs,
        "rebuttal_events": rebuttal_events,
        "shadow_warmup_kcs": shadow_warmup_kcs,
    }


def _stability_transition(
    s_long, s_short, dt_raw, r_pre, y, w_eff, err_loss, w_link, alpha_space, d_tilde,
    same_day_passes=0, s_long_day_start=None, reference_peek=False,
):
    """Physics-faithful dual-track transition with FSRS-6 same-day guard and reference_peek attenuation."""
    peek_mult = REFERENCE_PEEK_SLONG_MULT if (reference_peek and y >= 0.5) else 1.0
    if dt_raw is None or dt_raw < 0.5:
        u = 2.0 * y - 1.0
        s_short_next = _clamp(
            s_short * exp(ETA_1 * (u + ETA_2) * (max(MIN_S_SHORT, s_short) ** (-ETA_3))),
            MIN_S_SHORT,
            MAX_S_SHORT,
        )
        if dt_raw is None:
            s0_target = _clamp(S0_FAIL + (S0_PASS - S0_FAIL) * y * w_eff * (0.75 if reference_peek else 1.0), MIN_STABILITY_DAYS, 12.0)
            s_long_next = _clamp((1.0 - w_link) * s_long + w_link * s0_target, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS)
            return s_long_next, s_short_next
        if y >= 0.5:
            # FSRS-6 same-day stability guard: prevent evening cramming/corrections from inflating s_long.
            damp_same_day = 1.0 / (1.0 + max(0, int(same_day_passes)))
            inc = ETA_CON * 0.45 * damp_same_day * peek_mult * y * w_eff * w_link * (max(MIN_STABILITY_DAYS, s_long) ** (-BETA_S))
            cand = min(MAX_STABILITY_DAYS, s_long * (1.0 + inc))
            if s_long_day_start is not None and s_long_day_start > 0.0:
                cand = min(cand, s_long_day_start * SAME_DAY_SLONG_CAP_MULT)
            return max(s_long, cand), s_short_next
        return max(MIN_STABILITY_DAYS, s_long * (1.0 - 0.15 * (1.0 - y) * err_loss * w_link)), s_short_next

    if y >= 0.5:
        delta = _unit_recall_gain(s_long, d_tilde, r_pre, alpha_space) * w_eff * y * w_link * peek_mult
        s_long_next = min(MAX_STABILITY_DAYS, s_long * (1.0 + max(0.0, delta)))
        s_short_next = min(MAX_S_SHORT, max(s_short, 0.25))
        return s_long_next, s_short_next

    s_lapse = _lapse_stability(s_long, d_tilde, r_pre)
    lam_drop = _clamp((1.0 - y) * err_loss * w_link, 0.0, 1.0)
    blended = (1.0 - lam_drop) * s_long + lam_drop * min(s_long, s_lapse)
    return _clamp(blended, MIN_STABILITY_DAYS, s_long), _clamp(0.05 + 0.15 * y, MIN_S_SHORT, 0.25)


def _build_reverse_encompassing_closure(encompassing_closure):
    """Invert encompassing closure: prereq p -> sorted [(higher_kc h, e_path), ...]."""
    rev = defaultdict(dict)
    for higher, children in encompassing_closure.items():
        for prereq, e_path in children:
            prev = rev[prereq].get(higher, 0.0)
            if e_path > prev:
                rev[prereq][higher] = e_path
    return {prereq: sorted(targets.items()) for prereq, targets in rev.items()}


def _build_encompassing_closure(slice_data, cyclic_nodes):
    """Build bounded D_max=4 encompassing closure strictly decoupled from prereq_of."""
    direct = defaultdict(list)
    cg = slice_data.get("concept_graph") or {}
    for edge in cg.get("edges") or ():
        if not isinstance(edge, dict):
            continue
        kind = edge.get("kind")
        u = edge.get("from_kc_id")
        v = edge.get("to_kc_id")
        if not u or not v or u == v or u in cyclic_nodes or v in cyclic_nodes:
            continue
        w = float(edge.get("weight", 1.0))
        verified = bool(edge.get("verified", True))
        ew = edge.get("encompassing_weight")
        if kind == "encompasses":
            eff = float(ew) if isinstance(ew, (int, float)) else (w if verified else 0.5 * w)
            if eff > 0.0:
                direct[u].append((v, _clamp(eff, 0.0, 1.0), edge.get("ref")))
        elif isinstance(ew, (int, float)) and ew > 0.0:
            direct[v].append((u, _clamp(float(ew), 0.0, 1.0), edge.get("ref")))
        elif kind == "subskill_of" and verified:
            eff = _clamp(SUBSKILL_FALLBACK_WEIGHT * w, 0.0, 1.0)
            if eff > 0.0:
                direct[v].append((u, eff, edge.get("ref")))

    closure = {}
    for origin in sorted(direct):
        acc = defaultdict(float)
        frontier = {origin: 1.0}
        for _ in range(FIRE_MAX_DEPTH):
            if not frontier:
                break
            nxt = defaultdict(float)
            for node, pw in frontier.items():
                for child, ew, _ in direct.get(node, ()):
                    if child == origin:
                        continue
                    contrib = pw * FIRE_HOP_DECAY * ew
                    if contrib > 1e-4:
                        acc[child] += contrib
                        nxt[child] += contrib
            frontier = {k: min(FIRE_MAX_PATH_WEIGHT, v) for k, v in nxt.items()}
        if acc:
            closure[origin] = sorted((p, min(FIRE_MAX_PATH_WEIGHT, w)) for p, w in acc.items())
    return closure


def compute_ssp_mmc_mrr(kappa_eff, gamma, alpha_space, c_recall, c_lapse, d_tilde=0.5, horizon=180.0):
    """12-step golden-section search for SSP-MMC minimum recommended retention R*_MRR."""
    g = _clamp(gamma, GAMMA_MIN, GAMMA_MAX)
    fac = anchor_factor(g)

    def workload_ratio(r_target):
        s = BASE_S_LONG
        t = 0.0
        total_cost = 0.0
        avg_r_num = 0.0
        steps = 0
        while t < horizon and steps < 60:
            steps += 1
            x_star = ((r_target ** (-1.0 / g)) - 1.0) / max(EPS, fac)
            dt = _clamp(s * kappa_eff * x_star, 0.25, horizon - t)
            r_mid = anchored_long_retention(0.5 * dt, s, kappa_eff, g)
            avg_r_num += dt * r_mid
            t += dt
            if t < horizon - 1e-6:
                total_cost += r_target * c_recall + (1.0 - r_target) * c_lapse
                s_recall = min(MAX_STABILITY_DAYS, s * (1.0 + _unit_recall_gain(s, d_tilde, r_target, alpha_space)))
                s_lapse = min(s, _lapse_stability(s, d_tilde, r_target))
                s = _clamp(r_target * s_recall + (1.0 - r_target) * s_lapse, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS)
        avg_r = max(EPS, avg_r_num / max(EPS, t))
        return (total_cost + c_recall) / avg_r

    lo, hi = 0.72, 0.94
    phi = (sqrt(5.0) - 1.0) * 0.5
    c = hi - phi * (hi - lo)
    d = lo + phi * (hi - lo)
    fc, fd = workload_ratio(c), workload_ratio(d)
    for _ in range(12):
        if fc < fd:
            hi, d, fd = d, c, fc
            c = hi - phi * (hi - lo)
            fc = workload_ratio(c)
        else:
            lo, c, fc = c, d, fd
            d = lo + phi * (hi - lo)
            fd = workload_ratio(d)
    return round(0.5 * (lo + hi), 6)


def _is_finite_num(value):
    return type(value) in (int, float) and isfinite(value)


def _builtin_prior_bundle(fallback_reason=None):
    out = {
        "version": BUILTIN_SAFE_PRIOR_VERSION,
        "status": "builtin_safe" if fallback_reason is None else "fallback_builtin_safe",
        "kli_profiles": copy.deepcopy(DEFAULT_KLI_PROFILES),
        "irt_prior": copy.deepcopy(DEFAULT_IRT_PRIOR),
    }
    if fallback_reason is not None:
        out["fallback_reason"] = fallback_reason
    return out


def _canonical_prior_hash(bundle):
    cleaned = copy.deepcopy(bundle)
    prov = cleaned.get("provenance")
    if isinstance(prov, dict):
        prov.pop("content_hash", None)
        prov.pop("review_status", None)
    raw = json.dumps(cleaned, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def load_ekf_parameters(path=EKF_PATH):
    """Reject the entire set on corruption. Never mix versions or modify the calibrated KLI bundle."""
    try:
        bundle = json.loads(Path(path).read_text(encoding="utf-8"))
        params = bundle["parameters"]
        if (bundle["version"] == "ekf-v7" and isinstance(params, dict) and params.keys() == EKF_DEFAULTS.keys()
                and all(_is_finite_num(v) and 0 < v <= 3 for v in params.values())
                and 0.01 <= params["q_step"] <= 0.25 and params["q_time"] <= 1
                and params["var_min"] < 1 <= params["var_max"] and params["learn_pass"] <= 1
                and _canonical_prior_hash(bundle) == bundle["provenance"]["content_hash"]):
            return params
    except (OSError, ValueError, TypeError, KeyError, RecursionError, OverflowError):
        pass
    return EKF_DEFAULTS.copy()


def _validate_kli_profiles(raw):
    if not isinstance(raw, dict):
        return None
    bounds = (("mu", -6.0, 6.0, True), ("tau", 0.0, 10.0, False), ("kappa", 0.0, 100.0, False),
              ("gamma", 0.0, 5.0, False), ("psi", 0.0, 10.0, False))
    out = {}
    for profile in KLI_PROFILES:
        entry = raw.get(profile)
        if not isinstance(entry, dict):
            return None
        parsed = {}
        for k, lo, hi, inclusive_lo in bounds:
            v = entry.get(k)
            if not _is_finite_num(v) or v > hi or (v < lo if inclusive_lo else v <= lo):
                return None
            parsed[k] = float(v)
        out[profile] = parsed
    return out


def _validate_irt_prior(raw):
    if not isinstance(raw, dict):
        return None
    specs = (("discrimination", 0.25, 4.0), ("difficulty", -6.0, 6.0), ("guess", 0.0, 0.4), ("slip", 0.0, 0.4))
    out = {}
    for name, lo_b, hi_b in specs:
        entry = raw.get(name)
        if not isinstance(entry, dict):
            return None
        mean, iv = entry.get("mean"), entry.get("interval")
        if not _is_finite_num(mean) or not isinstance(iv, list) or len(iv) != 2:
            return None
        lo, hi = iv
        if not (_is_finite_num(lo) and _is_finite_num(hi) and lo_b <= lo <= mean <= hi <= hi_b):
            return None
        out[name] = {"mean": float(mean), "interval": [float(lo), float(hi)]}
    if out["guess"]["mean"] + out["slip"]["mean"] > 0.8 + 1e-12 or out["guess"]["interval"][1] + out["slip"]["interval"][1] > 0.8 + 1e-12:
        return None
    return out


def load_prior_bundle(bundle_path=None, expected_version=None):
    """Read and verify a local versioned prior JSON bundle, or safely fall back."""
    if bundle_path is None:
        return _builtin_prior_bundle()
    try:
        raw_text = Path(bundle_path).read_text(encoding="utf-8")
    except OSError:
        return _builtin_prior_bundle("bundle_missing")
    except UnicodeDecodeError:
        return _builtin_prior_bundle("invalid_encoding")
    try:
        bundle = json.loads(raw_text)
    except ValueError:
        return _builtin_prior_bundle("invalid_json")
    if not isinstance(bundle, dict):
        return _builtin_prior_bundle("invalid_json")
    version, prov, cal = bundle.get("prior_bundle_version"), bundle.get("provenance"), bundle.get("calibration")
    checks = (
        (not isinstance(version, str) or not version, "invalid_version"),
        (expected_version is not None and version != expected_version, "version_mismatch"),
        (not isinstance(prov, dict), "missing_provenance"),
        (isinstance(prov, dict) and prov.get("review_status") != "approved", "review_not_approved"),
        (isinstance(prov, dict) and (not isinstance(prov.get("content_hash"), str) or not prov["content_hash"].startswith("sha256:")), "content_hash_mismatch"),
    )
    for failed, reason in checks:
        if failed:
            return _builtin_prior_bundle(reason)
    computed = _canonical_prior_hash(bundle)
    if prov["content_hash"] != computed:
        return _builtin_prior_bundle("content_hash_mismatch")
    if not isinstance(cal, dict) or cal.get("status") not in _CALIBRATION_STATUSES:
        return _builtin_prior_bundle("invalid_calibration_status")
    kli = _validate_kli_profiles(bundle.get("kli_profiles"))
    if kli is None:
        return _builtin_prior_bundle("invalid_kli_profiles")
    irt = _validate_irt_prior(bundle.get("irt_prior"))
    if irt is None:
        return _builtin_prior_bundle("invalid_irt_prior")
    return {"version": version, "status": "verified_file", "content_hash": computed, "kli_profiles": kli, "irt_prior": irt}


def load_shipped_prior_bundle():
    return load_prior_bundle(APPROVED_PRIOR_BUNDLE_PATH, expected_version=SHIPPED_PRIOR_BUNDLE_VERSION)


def prior_bundle_summary(loaded):
    return {k: loaded[k] for k in ("version", "status", "content_hash", "fallback_reason") if k in loaded}


def compute_exam_urgency_fast(horizon_days, s_long, kappa_eff, gamma, elapsed_days=1.0, alpha_space=ALPHA_SPACE_DEFAULT, d_tilde=0.5):
    """Fast O(H) exam urgency: expected exam-day retention gain of reviewing today vs best single deferred day."""
    h = int(_clamp(round(horizon_days), 1, 60))
    el = max(0.0, float(elapsed_days))

    def expected_exam_r(wait_days):
        rem = float(h - wait_days)
        r_rev = anchored_long_retention(el + float(wait_days), s_long, kappa_eff, gamma)
        s_ok = min(MAX_STABILITY_DAYS, s_long * (1.0 + _unit_recall_gain(s_long, d_tilde, r_rev, alpha_space)))
        s_bad = max(MIN_STABILITY_DAYS, min(s_long, _lapse_stability(s_long, d_tilde, r_rev)))
        return (r_rev * anchored_long_retention(rem, s_ok, kappa_eff, gamma)
                + (1.0 - r_rev) * anchored_long_retention(rem, s_bad, kappa_eff, gamma))

    v_today = expected_exam_r(0)
    v_best_defer = max([anchored_long_retention(el + float(h), s_long, kappa_eff, gamma), *(expected_exam_r(d) for d in range(1, h))])
    return round(v_today - v_best_defer, 6)


def _decaying_interference_eff_delta(delta, i_enc_0):
    """Exact integral int_0^delta exp(LAMBDA_INTERFERENCE * i_enc_0 * exp(-t / TAU_ENC_DAYS)) dt.

    Strictly increasing in delta for all delta >= 0 and i_enc_0 >= 0; matches delta * exp(L * i_enc_0)
    for small delta and saturates transient interference smoothly as delta -> inf.
    """
    if delta <= 0.0:
        return 0.0
    u = LAMBDA_INTERFERENCE * _clamp(i_enc_0, 0.0, 10.0)
    if u <= 1e-12:
        return delta
    extra = 0.0
    term = 1.0
    for k in range(1, 22):
        term *= u / k
        contrib = (term / k) * (1.0 - exp(-k * delta / TAU_ENC_DAYS))
        extra += contrib
        if contrib < 1e-13:
            break
    return delta + TAU_ENC_DAYS * extra


def compute_crossing(
    now_days,
    dt_eff,
    dt_raw,
    s_long,
    s_short,
    kappa_eff,
    gamma,
    interference,
    r_target,
    conf_terms=None,
):
    """Find future timestamp when retention crosses SSP-MMC R*_target over [0, 365] days."""
    if conf_terms is not None:
        i_enc_0 = fsum(w * exp(-max(0.0, dt_nb) / TAU_ENC_DAYS) for w, dt_nb in conf_terms)
    else:
        i_enc_0 = max(0.0, float(interference))
    base_eff_dt = max(0.0, dt_eff) * exp(LAMBDA_INTERFERENCE * _clamp(i_enc_0, 0.0, 10.0))

    def r_at(delta):
        eff_total = base_eff_dt + _decaying_interference_eff_delta(delta, i_enc_0)
        r_mix, _, _ = dual_track_retention(eff_total, dt_raw + delta, s_long, s_short, kappa_eff, gamma, 0.0)
        return r_mix

    if r_at(0.0) <= r_target:
        return _days_to_iso(now_days)
    if r_at(CROSSING_HORIZON_DAYS) > r_target:
        return None
    lo, hi = 0.0, CROSSING_HORIZON_DAYS
    for _ in range(28):
        mid = 0.5 * (lo + hi)
        if r_at(mid) > r_target:
            lo = mid
        else:
            hi = mid
    return _days_to_iso(now_days + 0.5 * (lo + hi))
