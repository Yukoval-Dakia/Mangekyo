"""Shared stdlib-only primitives for learner/cognition@4, @6, and @6.1."""
import calendar
import json
import re
from collections import defaultdict
from datetime import datetime, timezone
from math import exp, fsum, log, log2, sqrt

DAY_SECONDS = 86_400
CROSSING = 0.60
NOVELTY = {"same": 0.4, "isomorphic": 0.8, "transfer": 1.0}
ERROR_LOSS = {"reading": 0.75, "modeling": 1.0, "strategy": 1.0, "execution": 0.5, "expression": 0.4}
AXES = ("representation", "context", "method")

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

FIRE_MAX_DEPTH = 4
FIRE_HOP_DECAY = 0.70
FIRE_MAX_PATH_WEIGHT = 0.75
FIRE_THETA_GATE = -0.50
SUBSKILL_FALLBACK_WEIGHT = 0.35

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


def _stability_transition(s_long, s_short, dt_raw, r_pre, y, w_eff, err_loss, w_link, alpha_space, d_tilde):
    """Physics-faithful dual-track transition (same-day / cross-day recall / FSRS-6 lapse)."""
    if dt_raw is None or dt_raw < 0.5:
        u = 2.0 * y - 1.0
        s_short_next = _clamp(
            s_short * exp(ETA_1 * (u + ETA_2) * (max(MIN_S_SHORT, s_short) ** (-ETA_3))),
            MIN_S_SHORT,
            MAX_S_SHORT,
        )
        if dt_raw is None:
            s0_target = _clamp(S0_FAIL + (S0_PASS - S0_FAIL) * y * w_eff, MIN_STABILITY_DAYS, 12.0)
            s_long_next = _clamp((1.0 - w_link) * s_long + w_link * s0_target, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS)
            return s_long_next, s_short_next
        if y >= 0.5:
            inc = ETA_CON * y * w_eff * w_link * (max(MIN_STABILITY_DAYS, s_long) ** (-BETA_S))
            return min(MAX_STABILITY_DAYS, s_long * (1.0 + inc)), s_short_next
        return max(MIN_STABILITY_DAYS, s_long * (1.0 - 0.15 * (1.0 - y) * err_loss * w_link)), s_short_next

    if y >= 0.5:
        delta = _unit_recall_gain(s_long, d_tilde, r_pre, alpha_space) * w_eff * y * w_link
        s_long_next = min(MAX_STABILITY_DAYS, s_long * (1.0 + max(0.0, delta)))
        s_short_next = min(MAX_S_SHORT, max(s_short, 0.25))
        return s_long_next, s_short_next

    s_lapse = (
        LAPSE_CF
        * ((0.5 + d_tilde) ** (-LAPSE_DF))
        * (((max(MIN_STABILITY_DAYS, s_long) + 1.0) ** LAPSE_NU) - 1.0)
        * exp(LAPSE_RHO * max(0.0, 1.0 - r_pre))
    )
    lam_drop = _clamp((1.0 - y) * err_loss * w_link, 0.0, 1.0)
    blended = (1.0 - lam_drop) * s_long + lam_drop * min(s_long, s_lapse)
    s_long_next = _clamp(blended, MIN_STABILITY_DAYS, s_long)
    s_short_next = _clamp(0.05 + 0.15 * y, MIN_S_SHORT, 0.25)
    return s_long_next, s_short_next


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
                s_lapse = min(
                    s,
                    LAPSE_CF * ((0.5 + d_tilde) ** (-LAPSE_DF)) * (((s + 1.0) ** LAPSE_NU) - 1.0)
                    * exp(LAPSE_RHO * (1.0 - r_target)),
                )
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


def compute_exam_dp_urgency(horizon_days, s_long, kappa_eff, gamma, alpha_space=ALPHA_SPACE_DEFAULT, d_tilde=0.5, budget=3, elapsed_days=1.0):
    """Exact 1D Finite-Horizon Exam DP: net exam-day retention gain of reviewing today vs deferring."""
    h = int(_clamp(round(horizon_days), 1, 60))
    b_max = int(_clamp(budget, 1, 3))
    k_bins = 24
    log_lo = log(MIN_STABILITY_DAYS)
    log_hi = log(MAX_STABILITY_DAYS)
    step = (log_hi - log_lo) / (k_bins - 1)
    s_grid = [exp(log_lo + i * step) for i in range(k_bins)]

    def to_bin(val):
        idx = int(round((log(_clamp(val, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS)) - log_lo) / step))
        return max(0, min(k_bins - 1, idx))

    v_after = [[[0.0] * k_bins for _ in range(h + 1)] for _ in range(b_max + 1)]
    for d in range(h + 1):
        rem = float(h - d)
        for i, s_val in enumerate(s_grid):
            v_after[0][d][i] = anchored_long_retention(rem, s_val, kappa_eff, gamma)

    for b in range(1, b_max + 1):
        for d in range(h, -1, -1):
            rem = float(h - d)
            for i, s_val in enumerate(s_grid):
                best = anchored_long_retention(rem, s_val, kappa_eff, gamma)
                for d_next in range(d + 1, h):
                    dt = float(d_next - d)
                    r_at_next = anchored_long_retention(dt, s_val, kappa_eff, gamma)
                    s_ok = min(MAX_STABILITY_DAYS, s_val * (1.0 + _unit_recall_gain(s_val, d_tilde, r_at_next, alpha_space)))
                    s_bad = min(
                        s_val,
                        LAPSE_CF * ((0.5 + d_tilde) ** (-LAPSE_DF)) * (((s_val + 1.0) ** LAPSE_NU) - 1.0)
                        * exp(LAPSE_RHO * (1.0 - r_at_next)),
                    )
                    ev = r_at_next * v_after[b - 1][d_next][to_bin(s_ok)] + (1.0 - r_at_next) * v_after[b - 1][d_next][to_bin(s_bad)]
                    if ev > best:
                        best = ev
                v_after[b][d][i] = best

    r_today = anchored_long_retention(max(0.0, elapsed_days), s_long, kappa_eff, gamma)
    s_ok0 = min(MAX_STABILITY_DAYS, s_long * (1.0 + _unit_recall_gain(s_long, d_tilde, r_today, alpha_space)))
    s_bad0 = min(
        s_long,
        LAPSE_CF * ((0.5 + d_tilde) ** (-LAPSE_DF)) * (((s_long + 1.0) ** LAPSE_NU) - 1.0)
        * exp(LAPSE_RHO * (1.0 - r_today)),
    )
    v_review_today = r_today * v_after[b_max - 1][0][to_bin(s_ok0)] + (1.0 - r_today) * v_after[b_max - 1][0][to_bin(s_bad0)]

    v_wait = anchored_long_retention(max(0.0, elapsed_days) + float(h), s_long, kappa_eff, gamma)
    for d_wait in range(1, h):
        dt = max(0.0, elapsed_days) + float(d_wait)
        r_w = anchored_long_retention(dt, s_long, kappa_eff, gamma)
        s_ok_w = min(MAX_STABILITY_DAYS, s_long * (1.0 + _unit_recall_gain(s_long, d_tilde, r_w, alpha_space)))
        s_bad_w = min(
            s_long,
            LAPSE_CF * ((0.5 + d_tilde) ** (-LAPSE_DF)) * (((s_long + 1.0) ** LAPSE_NU) - 1.0)
            * exp(LAPSE_RHO * (1.0 - r_w)),
        )
        ev = r_w * v_after[b_max - 1][d_wait][to_bin(s_ok_w)] + (1.0 - r_w) * v_after[b_max - 1][d_wait][to_bin(s_bad_w)]
        if ev > v_wait:
            v_wait = ev
    return round(v_review_today - v_wait, 6)


def compute_exam_urgency_fast(
    horizon_days,
    s_long,
    kappa_eff,
    gamma,
    elapsed_days=1.0,
    alpha_space=ALPHA_SPACE_DEFAULT,
    d_tilde=0.5,
):
    """Fast O(H) exam urgency: expected exam-day retention gain of reviewing today vs best single deferred day."""
    h = int(_clamp(round(horizon_days), 1, 60))
    el = max(0.0, float(elapsed_days))

    def expected_exam_r(wait_days):
        dt_rev = el + float(wait_days)
        rem = float(h - wait_days)
        r_rev = anchored_long_retention(dt_rev, s_long, kappa_eff, gamma)
        s_ok = min(MAX_STABILITY_DAYS, s_long * (1.0 + _unit_recall_gain(s_long, d_tilde, r_rev, alpha_space)))
        s_bad = max(
            MIN_STABILITY_DAYS,
            min(
                s_long,
                LAPSE_CF * ((0.5 + d_tilde) ** (-LAPSE_DF)) * (((max(MIN_STABILITY_DAYS, s_long) + 1.0) ** LAPSE_NU) - 1.0)
                * exp(LAPSE_RHO * (1.0 - r_rev)),
            ),
        )
        return r_rev * anchored_long_retention(rem, s_ok, kappa_eff, gamma) + (
            1.0 - r_rev
        ) * anchored_long_retention(rem, s_bad, kappa_eff, gamma)

    v_today = expected_exam_r(0)
    v_best_defer = anchored_long_retention(el + float(h), s_long, kappa_eff, gamma)
    for d in range(1, h):
        ev = expected_exam_r(d)
        if ev > v_best_defer:
            v_best_defer = ev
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


_compute_crossing_v5 = compute_crossing
