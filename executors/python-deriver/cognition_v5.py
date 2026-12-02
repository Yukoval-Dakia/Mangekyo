"""Pure Python stdlib learner/cognition@5 deriver.

Implements the four pillars of the cognition@5 mathematical blueprint while
strictly obeying ADR-0011 (5-30ms pure stdlib deterministic replay, zero
numpy/scipy/torch/network dependencies, tristate honesty, zero assisted
contamination, zero F37 drift):
  A. Orthogonal anchored dual-track power-law forgetting (FSRS-6 w20 anchoring
     + FSRS-7 short/long dual-stability mixture) & physics-faithful transitions
     (difficulty damping, stability saturation, FSRS-6 nonlinear lapse drop).
  B. 4-tier identifiable Empirical Bayes MAP with off-anchor Fisher gating and
     exact 4x4 dense Cholesky damped Newton fitting individual curve shape.
  C. Causal, encompassing-separated, mastery-gated & prematurity-discounted
     FIRe 2.0 implicit review propagation.
  D. SSP-MMC cost-sensitive minimum recommended retention R*_MRR(c) via 12-step
     golden-section search + [0, 365]d crossing horizon + 1D finite-horizon
     exam DP urgency helper.
"""
from collections import defaultdict
from math import exp, fsum, isfinite, log, sqrt

from cognition import AXES, ERROR_LOSS, NOVELTY, entropy, unknown
from cognition_v4 import (
    BEAM_WIDTH,
    EPS,
    KNOWLEDGE_FORMS,
    LAMBDA_INTERFERENCE,
    MAX_STABILITY_DAYS,
    MIN_STABILITY_DAYS,
    RHO_GRAPH,
    _cholesky_solve,
    _clamp,
    _confidence_weight,
    _days_to_iso,
    _effective_slip,
    _eval_criterion_idx,
    _extract_observations,
    _gh_predict,
    _parse_graph,
    _sigmoid,
    _solve_axis_offset,
    _solve_joint_map,
    _ts_to_days,
)
from priors_v4 import KLI_PROFILES, load_prior_bundle, load_shipped_prior_bundle, prior_bundle_summary

_USE_SHIPPED_DEFAULT = object()

# Pillar A defaults (anchored dual-track + FSRS-6 physics transitions)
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

# Pillar B bounds (4-tier identifiable EB MAP + hierarchical learner intercept)
GAMMA_MIN = 0.08
GAMMA_MAX = 0.80
OFF_ANCHOR_LO = 0.45
OFF_ANCHOR_HI = 1.80
DELTA_MU_MIN = -2.8
DELTA_MU_MAX = 2.8

# Pillar C (FIRe 2.0)
FIRE_MAX_DEPTH = 4
FIRE_HOP_DECAY = 0.70
FIRE_MAX_PATH_WEIGHT = 0.75
FIRE_THETA_GATE = -0.50
SUBSKILL_FALLBACK_WEIGHT = 0.35

# Pillar D (SSP-MMC KLI cost ratios in minutes)
KLI_COSTS = {
    "memory_discrimination": (0.25, 0.75),
    "procedural_fluency": (2.50, 6.50),
    "principle_intuition": (3.50, 8.00),
    "open_construction": (6.00, 12.00),
}
CROSSING_HORIZON_DAYS = 365.0


def anchor_factor(gamma):
    g = _clamp(gamma, GAMMA_MIN, GAMMA_MAX)
    return (R_ANCHOR ** (-1.0 / g)) - 1.0


def _df_dgamma(gamma):
    g = _clamp(gamma, GAMMA_MIN, GAMMA_MAX)
    return (log(R_ANCHOR) / (g * g)) * (R_ANCHOR ** (-1.0 / g))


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
    if dt_raw <= 0.0 or dt_raw > 7.0:
        return r_long, r_long, 1.0 if dt_raw <= 0.0 else 0.0
    r_short = short_retention(dt_raw, s_short)
    omega = (OMEGA_MAX * s_short) / max(EPS, s_short + TAU_MIX * s_long)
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
            # First-exposure stability initialization S0(y): solid on independent pass, fragile on failure.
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
    """Build bounded D_max=4 encompassing closure strictly decoupled from prereq_of.

    Only explicit `encompasses` edges (or `encompassing_weight > 0` on edges, or
    conservative `0.35 * weight` fallback on verified `subskill_of`) propagate
    FIRe implicit credit. Plain `prereq_of` defaults to 0.0 (Skycak Law #1).
    """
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
            # Explicit encompassing_weight attached to a prerequisite/subskill edge:
            # child (to_kc_id) encompasses parent (from_kc_id).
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
            # Midpoint average retention over the interval [t, t + dt]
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

    # V[b][d][i] = max expected exam-day retention if we just finished a review on day d (elapsed=0)
    # with stability bin i and b reviews remaining before exam day h.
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

    # Compare reviewing today (d=0, elapsed=elapsed_days) vs best deferred day d_wait in [1..h-1] or never.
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


def _fit_empirical_bayes_v5(valid_obs, kli_by_kc, kli_profiles):
    """4-tier identifiable EB MAP with exact 5x5 dense Cholesky damped Newton
    fitting (log_kappa, delta_gamma, alpha_space, delta_slip, delta_mu).
    """
    n_eff = len(valid_obs)
    default_bounds = {
        "log_kappa": [-0.9, 1.1],
        "delta_gamma": [-0.55, 0.55],
        "alpha_space": [0.35, 7.5],
        "delta_slip": [-0.08, 0.08],
        "delta_mu": [DELTA_MU_MIN, DELTA_MU_MAX],
    }
    if n_eff < 8:
        return {
            "fit_status": "prior_locked",
            "tier": 0,
            "effective_evidence": float(n_eff),
            "off_anchor_count": 0,
            "regularization_strength": 0.0,
            "parameter_bounds": default_bounds,
            "log_kappa": 0.0,
            "delta_gamma": 0.0,
            "delta_gamma_kli": {},
            "alpha_space": ALPHA_SPACE_DEFAULT,
            "delta_slip": 0.0,
            "delta_mu": 0.0,
            "kc_log_s": {},
            "item_delta_b": {},
        }

    kc_list = sorted({kc for obs in valid_obs for kc, _ in obs["kc_links"]})
    kc_to_idx = {kc: i for i, kc in enumerate(kc_list)}
    n_kc = len(kc_list)
    kc_mu = [kli_profiles[kli_by_kc[kc]]["mu"] for kc in kc_list]
    kc_kappa = [kli_profiles[kli_by_kc[kc]]["kappa"] for kc in kc_list]
    kc_gamma_base = [_clamp(kli_profiles[kli_by_kc[kc]]["gamma"], GAMMA_MIN, GAMMA_MAX) for kc in kc_list]
    kc_psi = [kli_profiles[kli_by_kc[kc]]["psi"] for kc in kc_list]
    kc_kli = [kli_by_kc[kc] for kc in kc_list]

    packed = []
    for obs in valid_obs:
        a, b, g, s = obs["item_model"]
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0) if obs["y"] < 0.5 else 1.0
        w_eff = NOVELTY[obs["novelty"]] * _confidence_weight(obs)
        links_i = tuple((kc_to_idx[kc], w) for kc, w in obs["kc_links"])
        packed.append((obs["at_days"], obs["y"], w_eff, err_loss, a, b, g, s, obs["is_comp"], obs["item_key"], links_i))

    # Tier 0.5 (8 <= n_eff < 30): keep fit_status="prior_locked" for forgetting params,
    # but fit the 1D regularized hierarchical learner intercept delta_mu to eliminate
    # cold-start calibration bias on strong/weak learners & flashcard decks.
    if n_eff < 30:
        lam_mu_early = 2.2
        d_mu = 0.0
        for _ in range(5):
            g_mu = lam_mu_early * d_mu
            h_mu = lam_mu_early
            s_l = [BASE_S_LONG] * n_kc
            s_s = [INIT_S_SHORT] * n_kc
            th = [m + d_mu for m in kc_mu]
            last_t = [-1e18] * n_kc
            for at_d, y, w_eff, err_loss, a, b, g, s, is_comp, _, links_i in packed:
                span = max(EPS, 1.0 - g - s)
                r_pres = []
                dts = []
                q_val = 1.0 if not is_comp else 0.0
                d_dmu = 0.0
                for ci, w in links_i:
                    prev = last_t[ci]
                    dt_raw = None if prev < -1e17 else max(0.0, at_d - prev)
                    dt = 0.0 if dt_raw is None else dt_raw
                    r_mix, _, _ = dual_track_retention(dt, dt, s_l[ci], s_s[ci], kc_kappa[ci], kc_gamma_base[ci])
                    r_pres.append(r_mix)
                    dts.append(dt_raw)
                    th_eff = th[ci] + kc_psi[ci] * log(r_mix)
                    p_c = _sigmoid(a * (th_eff - b))
                    if not is_comp:
                        q_val *= (p_c ** w) if p_c > EPS else EPS
                        d_dmu += w * a * (1.0 - p_c)
                    else:
                        q_val += w * th_eff
                        d_dmu += w
                if not is_comp:
                    q_prob = _clamp(q_val, EPS, 1.0 - EPS)
                    dq_dmu = q_val * d_dmu
                else:
                    q_prob = _sigmoid(a * (q_val - b))
                    dq_dmu = a * q_prob * (1.0 - q_prob) * d_dmu
                p_hat = _clamp(g + span * q_prob, EPS, 1.0 - EPS)
                j_mu = span * dq_dmu
                g_mu += ((p_hat - y) / (p_hat * (1.0 - p_hat))) * j_mu
                h_mu += (j_mu * j_mu) / (p_hat * (1.0 - p_hat))
                err_sig = y - p_hat
                for idx_pos, (ci, w) in enumerate(links_i):
                    d_tilde = _sigmoid(-(th[ci] - (kc_mu[ci] + d_mu)))
                    s_l[ci], s_s[ci] = _stability_transition(
                        s_l[ci], s_s[ci], dts[idx_pos], r_pres[idx_pos], y, w_eff, err_loss, w, ALPHA_SPACE_DEFAULT, d_tilde
                    )
                    th[ci] = _clamp(th[ci] + 0.25 * w * err_sig, -5.0, 5.0)
                    last_t[ci] = at_d
            step = -g_mu / max(EPS, h_mu)
            d_mu = _clamp(d_mu + step, DELTA_MU_MIN, DELTA_MU_MAX)
            if abs(step) < 1e-4:
                break
        return {
            "fit_status": "prior_locked",
            "tier": 0,
            "effective_evidence": float(n_eff),
            "off_anchor_count": 0,
            "regularization_strength": lam_mu_early,
            "parameter_bounds": default_bounds,
            "log_kappa": 0.0,
            "delta_gamma": 0.0,
            "delta_gamma_kli": {},
            "alpha_space": ALPHA_SPACE_DEFAULT,
            "delta_slip": 0.0,
            "delta_mu": d_mu,
            "kc_log_s": {},
            "item_delta_b": {},
        }

    # First pass at prior to measure off-anchor Fisher information N_off_anchor
    s_l_probe = [BASE_S_LONG] * n_kc
    s_s_probe = [INIT_S_SHORT] * n_kc
    th_probe = list(kc_mu)
    last_t_probe = [-1e18] * n_kc
    off_anchor = 0
    off_anchor_by_kli = defaultdict(int)
    for at_d, y, w_eff, err_loss, a, b, g, s, is_comp, _, links_i in packed:
        for ci, w in links_i:
            prev = last_t_probe[ci]
            dt_raw = None if prev < -1e17 else max(0.0, at_d - prev)
            if dt_raw is not None and dt_raw > 0.0:
                x_ratio = dt_raw / max(EPS, s_l_probe[ci] * kc_kappa[ci])
                if x_ratio < OFF_ANCHOR_LO or x_ratio > OFF_ANCHOR_HI:
                    off_anchor += 1
                    off_anchor_by_kli[kc_kli[ci]] += 1
            r_pre, _, _ = dual_track_retention(
                0.0 if dt_raw is None else dt_raw,
                0.0 if dt_raw is None else dt_raw,
                s_l_probe[ci],
                s_s_probe[ci],
                kc_kappa[ci],
                kc_gamma_base[ci],
            )
            d_tilde = _sigmoid(-(th_probe[ci] - kc_mu[ci]))
            s_l_probe[ci], s_s_probe[ci] = _stability_transition(
                s_l_probe[ci], s_s_probe[ci], dt_raw, r_pre, y, w_eff, err_loss, w, ALPHA_SPACE_DEFAULT, d_tilde
            )
            th_probe[ci] = _clamp(th_probe[ci] + 0.20 * w * (y - 0.5), -5.0, 5.0)
            last_t_probe[ci] = at_d

    unlock_shape = (n_eff >= 60 and off_anchor >= 20)
    is_tier3 = n_eff >= 500
    tier = 3 if is_tier3 else (2 if unlock_shape else 1)
    fit_status = "individualized_map" if is_tier3 else "regularized_map"
    lam_k = 1.5 if n_eff >= 150 else 2.0
    lam_g = (6.0 if (n_eff >= 150 and off_anchor >= 40) else 12.0) if unlock_shape else 1e6
    lam_a = 1.0 if n_eff >= 150 else 1.5
    lam_s = 35.0 if n_eff >= 150 else 50.0
    lam_mu = 1.4

    log_k = 0.0
    d_gamma = 0.0
    alpha_sp = ALPHA_SPACE_DEFAULT
    d_slip = 0.0
    d_mu = 0.0

    def eval_obj_grad_hess(lk, dg, asp, ds, dmu):
        exp_lk = exp(lk)
        exp_dg = exp(dg)
        gammas = [_clamp(gb * exp_dg, GAMMA_MIN, GAMMA_MAX) for gb in kc_gamma_base]
        facs = [anchor_factor(gm) for gm in gammas]
        df_dgs = [_df_dgamma(gm) for gm in gammas]

        s_l = [BASE_S_LONG] * n_kc
        s_s = [INIT_S_SHORT] * n_kc
        th = [m + dmu for m in kc_mu]
        last_t = [-1e18] * n_kc
        ds_da = [0.0] * n_kc

        nll = (
            0.5 * lam_k * lk * lk
            + (0.5 * lam_g * dg * dg if unlock_shape else 0.0)
            + 0.5 * lam_a * ((asp - ALPHA_SPACE_DEFAULT) ** 2)
            + 0.5 * lam_s * ds * ds
            + 0.5 * lam_mu * dmu * dmu
        )
        grad = [
            lam_k * lk,
            (lam_g * dg if unlock_shape else 0.0),
            lam_a * (asp - ALPHA_SPACE_DEFAULT),
            lam_s * ds,
            lam_mu * dmu,
        ]
        hess = [
            [lam_k, 0.0, 0.0, 0.0, 0.0],
            [0.0, lam_g, 0.0, 0.0, 0.0],
            [0.0, 0.0, lam_a, 0.0, 0.0],
            [0.0, 0.0, 0.0, lam_s, 0.0],
            [0.0, 0.0, 0.0, 0.0, lam_mu],
        ]

        for at_d, y, w_eff, err_loss, a, b, g, s, is_comp, _, links_i in packed:
            s_eff = _effective_slip(g, s, ds)
            span = max(EPS, 1.0 - g - s_eff)
            r_pres = []
            dts = []
            q_val = 1.0 if not is_comp else 0.0
            d_lk = 0.0
            d_dg = 0.0
            d_as = 0.0
            d_dmu = 0.0
            for ci, w in links_i:
                prev = last_t[ci]
                dt_raw = None if prev < -1e17 else max(0.0, at_d - prev)
                dt = 0.0 if dt_raw is None else dt_raw
                gm = gammas[ci]
                r_mix, r_long, _ = dual_track_retention(dt, dt, s_l[ci], s_s[ci], kc_kappa[ci] * exp_lk, gm)
                r_pres.append(r_mix)
                dts.append(dt_raw)

                th_eff = th[ci] + kc_psi[ci] * log(r_mix)
                z = a * (th_eff - b)
                p_c = _sigmoid(z)
                if not is_comp:
                    q_c = (p_c ** w) if p_c > EPS else EPS
                    q_val *= q_c
                    d_dmu += w * a * (1.0 - p_c)
                    if dt > 0.0:
                        denom = max(EPS, s_l[ci] * kc_kappa[ci] * exp_lk)
                        x = dt / denom
                        u = facs[ci] * x
                        u_ratio = u / (1.0 + u)
                        w_long = (1.0 - (OMEGA_MAX * s_s[ci]) / max(EPS, s_s[ci] + TAU_MIX * s_l[ci])) if dt <= 7.0 else 1.0
                        share = (w_long * r_long) / max(EPS, r_mix)
                        dlnr_dlk = share * gm * u_ratio
                        dlnr_ddg = share * (-gm * log(1.0 + u) - (gm * gm * x / (1.0 + u)) * df_dgs[ci])
                        dlnr_das = share * gm * u_ratio * ds_da[ci]
                        coeff = w * a * (1.0 - p_c) * kc_psi[ci]
                        d_lk += coeff * dlnr_dlk
                        d_dg += coeff * dlnr_ddg
                        d_as += coeff * dlnr_das
                else:
                    q_val += w * th_eff
                    d_dmu += w
                    if dt > 0.0:
                        denom = max(EPS, s_l[ci] * kc_kappa[ci] * exp_lk)
                        x = dt / denom
                        u = facs[ci] * x
                        u_ratio = u / (1.0 + u)
                        w_long = (1.0 - (OMEGA_MAX * s_s[ci]) / max(EPS, s_s[ci] + TAU_MIX * s_l[ci])) if dt <= 7.0 else 1.0
                        share = (w_long * r_long) / max(EPS, r_mix)
                        dlnr_dlk = share * gm * u_ratio
                        dlnr_ddg = share * (-gm * log(1.0 + u) - (gm * gm * x / (1.0 + u)) * df_dgs[ci])
                        dlnr_das = share * gm * u_ratio * ds_da[ci]
                        coeff = w * kc_psi[ci]
                        d_lk += coeff * dlnr_dlk
                        d_dg += coeff * dlnr_ddg
                        d_as += coeff * dlnr_das

            if not is_comp:
                dq_dlk = q_val * d_lk
                dq_ddg = q_val * d_dg
                dq_das = q_val * d_as
                dq_dmu = q_val * d_dmu
                q_prob = _clamp(q_val, EPS, 1.0 - EPS)
            else:
                q_prob = _sigmoid(a * (q_val - b))
                scale_c = a * q_prob * (1.0 - q_prob)
                dq_dlk = scale_c * d_lk
                dq_ddg = scale_c * d_dg
                dq_das = scale_c * d_as
                dq_dmu = scale_c * d_dmu

            p_hat = _clamp(g + span * q_prob, EPS, 1.0 - EPS)
            nll -= y * log(p_hat) + (1.0 - y) * log(1.0 - p_hat)
            dp_d = (p_hat - y) / (p_hat * (1.0 - p_hat))
            fisher = 1.0 / (p_hat * (1.0 - p_hat))
            j_vec = (
                span * dq_dlk,
                (span * dq_ddg if unlock_shape else 0.0),
                span * dq_das,
                -q_prob,
                span * dq_dmu,
            )
            for r in range(5):
                grad[r] += dp_d * j_vec[r]
                jr = j_vec[r]
                if jr != 0.0:
                    for c_idx in range(5):
                        hess[r][c_idx] += fisher * jr * j_vec[c_idx]

            # Causal state update for next event
            err_sig = y - p_hat
            for idx_pos, (ci, w) in enumerate(links_i):
                dt_raw = dts[idx_pos]
                r_pre = r_pres[idx_pos]
                d_tilde = _sigmoid(-(th[ci] - (kc_mu[ci] + dmu)))
                s_before = s_l[ci]
                s_l[ci], s_s[ci] = _stability_transition(
                    s_l[ci], s_s[ci], dt_raw, r_pre, y, w_eff, err_loss, w, asp, d_tilde
                )
                if dt_raw is not None and dt_raw >= 0.5 and y >= 0.5:
                    unit = _unit_recall_gain(s_before, d_tilde, r_pre, 1.0) * w_eff * y * w
                    mult = 1.0 + asp * unit
                    ds_da[ci] = min(2.0, ds_da[ci] + unit / max(EPS, mult))
                th[ci] = _clamp(th[ci] + 0.25 * w * err_sig, -5.0, 5.0)
                last_t[ci] = at_d
        return nll, grad, hess

    cur_nll, cur_grad, cur_hess = eval_obj_grad_hess(log_k, d_gamma, alpha_sp, d_slip, d_mu)
    for _ in range(5):
        step_vec = _cholesky_solve(cur_hess, [-g for g in cur_grad])
        if step_vec is None:
            break
        if not unlock_shape:
            step_vec[1] = 0.0
        norm_step = sqrt(fsum(v * v for v in step_vec))
        if norm_step < 1e-5:
            break
        accepted = False
        scale = 1.0
        for _ in range(4):
            cand_lk = _clamp(log_k + scale * step_vec[0], -0.9, 1.1)
            cand_dg = _clamp(d_gamma + scale * step_vec[1], -0.55, 0.55) if unlock_shape else 0.0
            cand_as = _clamp(alpha_sp + scale * step_vec[2], 0.35, 7.5)
            cand_ds = _clamp(d_slip + scale * step_vec[3], -0.08, 0.08)
            cand_dm = _clamp(d_mu + scale * step_vec[4], DELTA_MU_MIN, DELTA_MU_MAX)
            cand_nll, cand_grad, cand_hess = eval_obj_grad_hess(cand_lk, cand_dg, cand_as, cand_ds, cand_dm)
            if isfinite(cand_nll) and cand_nll <= cur_nll + 1e-9:
                log_k, d_gamma, alpha_sp, d_slip, d_mu = cand_lk, cand_dg, cand_as, cand_ds, cand_dm
                cur_nll, cur_grad, cur_hess = cand_nll, cand_grad, cand_hess
                accepted = True
                break
            scale *= 0.5
        if not accepted:
            break

    # Tier 3: per-KLI shape refinement, per-KC log-stability, per-item difficulty
    delta_gamma_kli = {}
    kc_log_s = {}
    item_delta_b = {}
    if is_tier3:
        by_kc_res = defaultdict(list)
        by_item_res = defaultdict(list)
        exp_lk = exp(log_k)
        exp_dg = exp(d_gamma)
        s_l = [BASE_S_LONG] * n_kc
        s_s = [INIT_S_SHORT] * n_kc
        th = [m + d_mu for m in kc_mu]
        last_t = [-1e18] * n_kc
        kli_grad = defaultdict(float)
        kli_hess = defaultdict(float)
        for at_d, y, w_eff, err_loss, a, b, g, s, is_comp, item_key, links_i in packed:
            s_eff = _effective_slip(g, s, d_slip)
            span = max(EPS, 1.0 - g - s_eff)
            dts = []
            r_pres = []
            q_val = 1.0 if not is_comp else 0.0
            for ci, w in links_i:
                prev = last_t[ci]
                dt_raw = None if prev < -1e17 else max(0.0, at_d - prev)
                dt = 0.0 if dt_raw is None else dt_raw
                gm = _clamp(kc_gamma_base[ci] * exp_dg, GAMMA_MIN, GAMMA_MAX)
                r_mix, _, _ = dual_track_retention(dt, dt, s_l[ci], s_s[ci], kc_kappa[ci] * exp_lk, gm)
                dts.append(dt_raw)
                r_pres.append(r_mix)
                th_eff = th[ci] + kc_psi[ci] * log(r_mix)
                p_c = _sigmoid(a * (th_eff - b))
                q_val = (q_val * (p_c ** w)) if not is_comp else (q_val + w * th_eff)
            q_prob = _clamp(q_val, EPS, 1.0 - EPS) if not is_comp else _sigmoid(a * (q_val - b))
            p_hat = _clamp(g + span * q_prob, EPS, 1.0 - EPS)
            res = y - p_hat
            by_item_res[item_key].append(res)
            for idx_pos, (ci, w) in enumerate(links_i):
                dt_raw = dts[idx_pos]
                r_pre = r_pres[idx_pos]
                if dt_raw is not None and dt_raw > 0.0:
                    by_kc_res[kc_list[ci]].append(res)
                    kli_name = kc_kli[ci]
                    if off_anchor_by_kli[kli_name] >= 30:
                        gm = _clamp(kc_gamma_base[ci] * exp_dg, GAMMA_MIN, GAMMA_MAX)
                        x = dt_raw / max(EPS, s_l[ci] * kc_kappa[ci] * exp_lk)
                        u = anchor_factor(gm) * x
                        dlnr_ddg = -gm * log(1.0 + u) - (gm * gm * x / (1.0 + u)) * _df_dgamma(gm)
                        j_val = w * a * kc_psi[ci] * dlnr_ddg * span * q_prob * (1.0 - q_prob)
                        kli_grad[kli_name] += (p_hat - y) / (p_hat * (1.0 - p_hat)) * j_val
                        kli_hess[kli_name] += (j_val * j_val) / (p_hat * (1.0 - p_hat))
                d_tilde = _sigmoid(-(th[ci] - (kc_mu[ci] + d_mu)))
                s_l[ci], s_s[ci] = _stability_transition(
                    s_l[ci], s_s[ci], dt_raw, r_pre, y, w_eff, err_loss, w, alpha_sp, d_tilde
                )
                th[ci] = _clamp(th[ci] + 0.25 * w * res, -5.0, 5.0)
                last_t[ci] = at_d
        for kli_name in KLI_PROFILES:
            if off_anchor_by_kli[kli_name] >= 30 and kli_hess[kli_name] > 0.0:
                delta_gamma_kli[kli_name] = _clamp(-kli_grad[kli_name] / (kli_hess[kli_name] + 8.0), -0.35, 0.35)
        for kc, rs in by_kc_res.items():
            if len(rs) >= 10:
                kc_log_s[kc] = _clamp(fsum(rs) / (len(rs) + 0.5), -0.5, 0.5)
        for ik, rs in by_item_res.items():
            if len(rs) >= 3:
                item_delta_b[ik] = _clamp(-fsum(rs) / (len(rs) + 0.5), -1.0, 1.0)

    return {
        "fit_status": fit_status,
        "tier": tier,
        "effective_evidence": float(n_eff),
        "off_anchor_count": int(off_anchor),
        "regularization_strength": lam_k,
        "parameter_bounds": default_bounds,
        "log_kappa": log_k,
        "delta_gamma": d_gamma,
        "delta_gamma_kli": delta_gamma_kli,
        "alpha_space": alpha_sp,
        "delta_slip": d_slip,
        "delta_mu": d_mu,
        "kc_log_s": kc_log_s,
        "item_delta_b": item_delta_b,
    }


def _compute_causal_dynamics_and_fire(
    valid_obs,
    kli_by_kc,
    kli_profiles,
    encompassing_closure,
    r_mrr_by_kli,
    log_kappa_personal,
    delta_gamma,
    delta_gamma_kli,
    alpha_space,
    per_kc_log_s,
    delta_mu=0.0,
):
    """Strict causal forward replay of dual-track stability + FIRe 2.0 implicit reviews."""
    exp_lk = exp(log_kappa_personal)
    s_long = {}
    s_short = {}
    t_eff = {}
    last_indep_days = {}
    online_theta = {}
    interval_days = defaultdict(list)
    obs_offsets = []
    fire_prior_credit = defaultdict(float)
    fire_basis_refs = defaultdict(list)
    fire_basis_seen = defaultdict(set)
    fire_sources = defaultdict(lambda: defaultdict(float))
    direct_observed = set()

    def kc_gamma(kc):
        kli = kli_by_kc[kc]
        base = kli_profiles[kli]["gamma"]
        return _clamp(base * exp(delta_gamma + delta_gamma_kli.get(kli, 0.0)), GAMMA_MIN, GAMMA_MAX)

    def kc_kappa(kc):
        return kli_profiles[kli_by_kc[kc]]["kappa"] * exp_lk * exp(per_kc_log_s.get(kc, 0.0))

    for obs in valid_obs:
        at_days = obs["at_days"]
        y = obs["y"]
        w_eff = NOVELTY[obs["novelty"]] * _confidence_weight(obs)
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0) if y < 0.5 else 1.0
        offsets = {}

        for kc, w in obs["kc_links"]:
            prof = kli_profiles[kli_by_kc[kc]]
            s_l = s_long.get(kc, BASE_S_LONG)
            s_s = s_short.get(kc, INIT_S_SHORT)
            prev_raw = last_indep_days.get(kc)
            prev_eff = t_eff.get(kc, prev_raw)
            if prev_raw is None:
                dt_raw = None
                dt_eff = 0.0
                r_pre = 1.0
            else:
                dt_raw = max(0.0, at_days - prev_raw)
                dt_eff = max(0.0, at_days - prev_eff) if prev_eff is not None else dt_raw
                r_pre, _, _ = dual_track_retention(dt_eff, dt_raw, s_l, s_s, kc_kappa(kc), kc_gamma(kc))
                interval_days[kc].append(dt_raw)
            offsets[kc] = prof["psi"] * log(r_pre if r_pre > EPS else EPS)

            base_mu = prof["mu"] + delta_mu
            th_c = online_theta.get(kc, base_mu)
            d_tilde = _sigmoid(-(th_c - base_mu))
            s_l_next, s_s_next = _stability_transition(
                s_l, s_s, dt_raw, r_pre, y, w_eff, err_loss, w, alpha_space, d_tilde
            )
            s_long[kc] = s_l_next
            s_short[kc] = s_s_next
            last_indep_days[kc] = at_days
            t_eff[kc] = at_days
            online_theta[kc] = _clamp(th_c + 0.25 * w * (y - 0.5), -5.0, 5.0)
            direct_observed.add(kc)

            # Causal FIRe 2.0 propagation on independent full-success attempts
            if y >= 1.0 - 1e-6 and kc in encompassing_closure:
                gate_c = _sigmoid(2.0 * (online_theta[kc] - FIRE_THETA_GATE))
                for p, e_path in encompassing_closure[kc]:
                    if p not in kli_by_kc:
                        continue
                    p_prof = kli_profiles[kli_by_kc[p]]
                    p_base_mu = p_prof["mu"] + delta_mu
                    th_p = online_theta.get(p, p_base_mu)
                    gate = gate_c * _sigmoid(2.0 * (th_p - FIRE_THETA_GATE))
                    r_star = r_mrr_by_kli[kli_by_kc[p]]
                    if p in direct_observed and p in t_eff:
                        dt_p = max(0.0, at_days - t_eff[p])
                        r_p = anchored_long_retention(dt_p, s_long[p], kc_kappa(p), kc_gamma(p))
                        disc = _clamp((1.0 - r_p) / max(EPS, 1.0 - r_star), 0.0, 1.15)
                        c_fire = _clamp(e_path * gate * disc * w, 0.0, FIRE_MAX_PATH_WEIGHT)
                        if c_fire > 1e-5:
                            d_p = _sigmoid(-(th_p - p_base_mu))
                            unit_gain = _unit_recall_gain(s_long[p], d_p, r_p, alpha_space)
                            s_p_before = s_long[p]
                            s_long[p] = min(MAX_STABILITY_DAYS, s_long[p] * (1.0 + c_fire * unit_gain))
                            t_eff[p] = t_eff[p] + c_fire * max(0.0, at_days - t_eff[p])
                            applied = s_long[p] - s_p_before
                            if applied > 1e-6:
                                fire_sources[p][kc] += applied
                    else:
                        # Never directly observed: NEVER promote to observed! Accumulate prior_belief credit only.
                        c_prior = _clamp(e_path * gate * w * 0.5, 0.0, FIRE_MAX_PATH_WEIGHT)
                        if c_prior > 1e-5:
                            fire_prior_credit[p] = min(MAX_STABILITY_DAYS * 0.25, fire_prior_credit[p] + c_prior)
                            rk = (obs["fact_ref"]["id"], obs["fact_ref"]["rev"])
                            if rk not in fire_basis_seen[p]:
                                fire_basis_seen[p].add(rk)
                                fire_basis_refs[p].append(obs["fact_ref"])
        obs_offsets.append(offsets)

    return (
        s_long,
        s_short,
        t_eff,
        last_indep_days,
        interval_days,
        obs_offsets,
        fire_prior_credit,
        fire_basis_refs,
        fire_sources,
    )


def _compute_crossing_v5(
    now_days,
    dt_eff,
    dt_raw,
    s_long,
    s_short,
    kappa_eff,
    gamma,
    interference,
    r_target,
):
    """Find future timestamp when retention crosses SSP-MMC R*_target over [0, 365] days."""
    def r_at(delta):
        r_mix, _, _ = dual_track_retention(dt_eff + delta, dt_raw + delta, s_long, s_short, kappa_eff, gamma, interference)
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


def _derive_impl(slice_data, prior_bundle_path=_USE_SHIPPED_DEFAULT, expected_prior_version=None):
    """Internal implementation returning (CognitionResult, posterior_dict)."""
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
    cyclic_nodes = graph["cyclic_nodes"]
    extracted = _extract_observations(slice_data, now_days, default_irt, ts_cache)

    all_kcs_set = set(graph["nodes_meta"].keys()) | set(graph["topo_order"]) | set(cyclic_nodes) | set(extracted["all_event_kcs"])
    for item in slice_data["candidate_pool"]:
        for kc in item["concept_ids"]:
            all_kcs_set.add(kc)
    all_kcs = sorted(all_kcs_set)

    kli_by_kc = {}
    for kc in all_kcs:
        meta_kli = graph["nodes_meta"].get(kc, {}).get("kli_profile")
        kli_by_kc[kc] = meta_kli if meta_kli in KLI_PROFILES else "procedural_fluency"

    clean_indep_obs = [
        obs for obs in extracted["independent_obs"]
        if not any(kc in cyclic_nodes for kc, _ in obs["kc_links"])
    ]
    clean_indep_obs.sort(key=lambda o: (o["at_days"], o["ev_ref"]))

    # Pillar B: 4-tier identifiable EB MAP + hierarchical learner ability intercept
    fit = _fit_empirical_bayes_v5(clean_indep_obs, kli_by_kc, kli_profiles)
    log_kappa_personal = fit["log_kappa"]
    delta_gamma = fit["delta_gamma"]
    delta_gamma_kli = fit["delta_gamma_kli"]
    alpha_space = fit["alpha_space"]
    delta_slip = fit["delta_slip"]
    delta_mu = fit["delta_mu"]
    per_kc_log_s = fit["kc_log_s"]
    per_item_delta_b = fit["item_delta_b"]
    exp_lk = exp(log_kappa_personal)

    # Pillar D: SSP-MMC R*_MRR per KLI profile
    r_mrr_by_kli = {}
    for kli in KLI_PROFILES:
        prof = kli_profiles[kli]
        gm = _clamp(prof["gamma"] * exp(delta_gamma + delta_gamma_kli.get(kli, 0.0)), GAMMA_MIN, GAMMA_MAX)
        c_rec, c_lap = KLI_COSTS[kli]
        r_mrr_by_kli[kli] = compute_ssp_mmc_mrr(prof["kappa"] * exp_lk, gm, alpha_space, c_rec, c_lap)

    # Pillar C: Decoupled encompassing closure + causal dual-track stability + FIRe 2.0
    encompassing_closure = _build_encompassing_closure(slice_data, cyclic_nodes)
    (
        s_long,
        s_short,
        t_eff,
        last_indep_days,
        interval_days,
        obs_offsets,
        fire_prior_credit,
        fire_basis_refs,
        fire_sources,
    ) = _compute_causal_dynamics_and_fire(
        clean_indep_obs,
        kli_by_kc,
        kli_profiles,
        encompassing_closure,
        r_mrr_by_kli,
        log_kappa_personal,
        delta_gamma,
        delta_gamma_kli,
        alpha_space,
        per_kc_log_s,
        delta_mu,
    )

    active_obs = []
    for obs, offsets in zip(clean_indep_obs, obs_offsets):
        links = obs["kc_links"]
        err_loss = ERROR_LOSS.get(obs["error_stage"], 1.0) if obs["y"] < 0.5 else 1.0
        phi = NOVELTY[obs["novelty"]] * err_loss * _confidence_weight(obs)
        a, b, g, s = obs["item_model"]
        b_eff = _clamp(b + per_item_delta_b.get(obs["item_key"], 0.0), -6.0, 6.0)
        s_eff = _effective_slip(g, s, delta_slip)
        active_obs.append({
            **obs,
            "phi": phi,
            "offsets": offsets,
            "eff_model": (a, b_eff, g, s_eff),
        })

    active_kcs = sorted({kc for obs in active_obs for kc, _ in obs["kc_links"]})
    prior_mean = {kc: _clamp(kli_profiles[kli_by_kc[kc]]["mu"] + delta_mu, -5.5, 5.5) for kc in active_kcs}
    prior_var = {kc: kli_profiles[kli_by_kc[kc]]["tau"] ** 2 for kc in active_kcs}
    theta_hat, var_hat, cov_blocks, truncated_kcs = _solve_joint_map(active_kcs, active_obs, prior_mean, prior_var)

    isolated_kcs = {obs["kc_links"][0][0] for obs in active_obs if len(obs["kc_links"]) == 1}
    obs_by_kc = defaultdict(list)
    for obs in active_obs:
        for kc, _ in obs["kc_links"]:
            obs_by_kc[kc].append(obs)

    kc_attributions = defaultdict(list)
    joint_diags_by_kc = defaultdict(list)
    unlocalized_kcs = set()
    weak_criterion_by_kc = {}

    for obs in active_obs:
        links = obs["kc_links"]
        if len(links) == 1:
            kc = links[0][0]
            kc_attributions[kc].append({"criterion_id": obs["criterion_id"], "responsibility": 1.0})
            if obs["y"] < 0.6:
                prev_weak = weak_criterion_by_kc.get(kc)
                if prev_weak is None or 1.0 > prev_weak[0]:
                    weak_criterion_by_kc[kc] = (1.0, obs["criterion_id"])
            continue
        a, b, g, s = obs["eff_model"]
        offsets = obs["offsets"]
        th_vec = [theta_hat[kc] for kc, _ in links]
        links_idx = tuple((i, w, offsets.get(kc, 0.0)) for i, (kc, w) in enumerate(links))
        _, dq_list, _ = _eval_criterion_idx(th_vec, links_idx, a, b, g, s, obs["is_comp"])
        raw_sens = {links[i][0]: abs(dq_list[i]) for i in range(len(links))}
        sens_total = fsum(raw_sens.values())
        resps = {kc: (raw_sens[kc] / sens_total if sens_total > EPS else w) for kc, w in links}
        kc_ids_sorted = sorted(kc for kc, _ in links)
        unisolated_members = [kc for kc in kc_ids_sorted if kc not in isolated_kcs]
        is_truncated = any(kc in truncated_kcs for kc in kc_ids_sorted)

        cov_ref = None
        for blk_kcs, cov in cov_blocks.items():
            if all(kc in blk_kcs for kc in kc_ids_sorted):
                idx_map = {kc: i for i, kc in enumerate(blk_kcs)}
                pairs = [
                    cov[idx_map[kc_ids_sorted[i]]][idx_map[kc_ids_sorted[j]]]
                    for i in range(len(kc_ids_sorted))
                    for j in range(i + 1, len(kc_ids_sorted))
                ]
                if pairs:
                    cov_ref = f"cov:{obs['criterion_id']}:min={min(pairs):.4f}"

        isolated_max_resp = max((resps[kc] for kc in kc_ids_sorted if kc in isolated_kcs), default=0.0)
        is_unlocalized = len(unisolated_members) >= 2 and isolated_max_resp < 0.55 and obs["y"] < 0.5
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

    for kc in sorted(fire_sources):
        for origin_kc, applied in sorted(fire_sources[kc].items()):
            diag = {
                "kc_ids": sorted({kc, origin_kc}),
                "status": "localized",
                "covariance_ref": f"implicit_fire_v5:{origin_kc}:delta_s={applied:.6f}",
            }
            if diag not in joint_diags_by_kc[kc]:
                joint_diags_by_kc[kc].append(diag)

    read_irt = (
        default_irt[0],
        default_irt[1],
        default_irt[2],
        _effective_slip(default_irt[2], default_irt[3], delta_slip),
    )

    def kc_gamma_now(kc):
        kli = kli_by_kc[kc]
        return _clamp(kli_profiles[kli]["gamma"] * exp(delta_gamma + delta_gamma_kli.get(kli, 0.0)), GAMMA_MIN, GAMMA_MAX)

    def kc_kappa_now(kc):
        return kli_profiles[kli_by_kc[kc]]["kappa"] * exp_lk * exp(per_kc_log_s.get(kc, 0.0))

    base_r_now = {}
    for kc in all_kcs:
        if kc in observed_kcs and kc in last_indep_days:
            dt_eff_now = max(0.0, now_days - t_eff.get(kc, last_indep_days[kc]))
            base_r_now[kc] = anchored_long_retention(dt_eff_now, s_long[kc], kc_kappa_now(kc), kc_gamma_now(kc))
        else:
            base_r_now[kc] = 0.0

    interference_now = {}
    observed_summary = {}
    for kc in sorted(observed_kcs):
        kli = kli_by_kc[kc]
        prof = kli_profiles[kli]
        kappa_eff = kc_kappa_now(kc)
        gamma_eff = kc_gamma_now(kc)
        dt_raw = max(0.0, now_days - last_indep_days[kc])
        dt_eff = max(0.0, now_days - t_eff.get(kc, last_indep_days[kc]))
        interf = fsum(w * (1.0 - base_r_now.get(nb, 0.0)) for nb, w in graph["confusion_neighbors"].get(kc, ()))
        r_c, _, _ = dual_track_retention(dt_eff, dt_raw, s_long[kc], s_short[kc], kappa_eff, gamma_eff, interf)
        interference_now[kc] = interf
        th_eff = theta_hat[kc] + prof["psi"] * log(r_c if r_c > EPS else EPS)
        std = sqrt(var_hat[kc])
        prob_now, interval_now = _gh_predict(th_eff, std, *read_irt)
        prob_base, _ = _gh_predict(theta_hat[kc], std, *read_irt)
        crossing = _compute_crossing_v5(
            now_days, dt_eff, dt_raw, s_long[kc], s_short[kc], kappa_eff, gamma_eff, interf, r_mrr_by_kli[kli]
        )
        observed_summary[kc] = {
            "theta": theta_hat[kc],
            "var": var_hat[kc],
            "elapsed_days": dt_eff,
            "elapsed_raw": dt_raw,
            "r_curve": r_c,
            "probability": prob_now,
            "mastery_prob": prob_base,
            "interval": interval_now,
            "stability_days": s_long[kc],
            "s_short_days": s_short[kc],
            "gamma_eff": gamma_eff,
            "r_mrr": r_mrr_by_kli[kli],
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
            (p, w, ref) for p, w, _, _, ref in graph["prereq_in"].get(kc, ()) if p in propagated_mean
        ]
        if parents_with_support:
            mean_shift = RHO_GRAPH * fsum(w * (propagated_mean[p] - delta_mu) for p, w, _ in parents_with_support)
            var_add = (RHO_GRAPH ** 2) * fsum((w ** 2) * propagated_var[p] for p, w, _ in parents_with_support)
            propagated_mean[kc] = _clamp(prof["mu"] + delta_mu + mean_shift, -6.0, 6.0)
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
        common = {"kc_id": kc, "kli_profile": kli, "parameter_fit": dict(param_fit_payload)}
        if joint_diags_by_kc.get(kc):
            common["joint_diagnostics"] = list(joint_diags_by_kc[kc])

        if kc in cyclic_nodes:
            belief = {**common, "state": "unknown", "reason": "concept-graph-cycle", "needed": ["resolve-prerequisite-graph-cycle"]}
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
            belief = {**common, "state": "unknown", "reason": "unlocalized-multi-kc-evidence", "needed": ["isolated-single-kc-probe"]}
        elif fire_prior_credit[kc] > 0.0 and fire_basis_refs[kc]:
            prof = kli_profiles[kli]
            fire_mean = _clamp(prof["mu"] + delta_mu + min(0.8, 0.45 * log(1.0 + fire_prior_credit[kc])), -6.0, 6.0)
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
            soft_mean = _clamp(prof["mu"] + delta_mu + 0.35 * (avg_y - 0.5), -6.0, 6.0)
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
            belief = {**common, "state": "unknown", "reason": "qualitative-criterion-only", "needed": ["scored-independent-criterion-evidence"]}
        else:
            belief = {**common, "state": "unknown", "reason": "missing-independent-scored-evidence", "needed": ["independent-scored-attempt"]}

        study_stage = meta.get("study_stage")
        if study_stage in ("not_started", "excluded"):
            local_scale = "blank"
        elif belief["state"] == "observed" and belief["probability"] >= 0.80 and belief["r_now"] >= r_mrr_by_kli[kli] * 0.85:
            local_scale = "collapsed"
        else:
            local_scale = "expanded"

        if extracted["high_conf_errors_by_kc"].get(kc):
            micro_response = "counterexample"
        elif belief["state"] == "observed" and belief["probability"] >= 0.80:
            micro_response = "silent"
        elif extracted["assisted_by_kc"].get(kc) or (belief["state"] == "observed" and belief["probability"] < 0.55):
            micro_response = "hint"
        else:
            micro_response = "fast_lane"

        env_policy = {"knowledge_form": KNOWLEDGE_FORMS[kli], "local_scale": local_scale, "micro_response": micro_response}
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
                belief_by_kc[p]["probability"] if belief_by_kc[p]["state"] in ("observed", "prior_belief") else 0.0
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
            reason = belief["reason"] if belief is not None and belief["state"] == "unknown" else "missing-independent-scored-evidence"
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
        info = observed_summary[kc]
        prof = kli_profiles[kli_by_kc[kc]]
        if kc_axis_counts[kc] > 1:
            delta_axis, var_axis = _solve_axis_offset(kc, theta_hat, axis_obs)
            th_axis = _clamp(info["theta"] + delta_axis, -6.0, 6.0)
            std_axis = sqrt(info["var"] + var_axis * 0.25)
            th_eff = th_axis + prof["psi"] * log(info["r_curve"] if info["r_curve"] > EPS else EPS)
            p_now, (low, high) = _gh_predict(th_eff, std_axis, *read_irt)
            p_base, _ = _gh_predict(th_axis, std_axis, *read_irt)
        else:
            p_now = info["probability"]
            p_base = info["mastery_prob"]
            low, high = info["interval"]
        eff_ev = fsum(o["phi"] for o in axis_obs)
        last_axis_days = max(o["at_days"] for o in axis_obs)
        row = {
            "concept_id": kc,
            "representation": rep,
            "context": ctx,
            "method": method,
            "item_novelty": novelty,
            "evidence_refs": known_refs,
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
        if info["crossing_at"] is not None:
            row["crossing_at"] = info["crossing_at"]
        state_vector.append(row)
        posterior_for_candidates[key] = (p_now, eff_ev)

    # Candidate ranking with FIRe Knockout compression bonus
    ranked = []
    for item in slice_data["candidate_pool"]:
        concepts = sorted(set(item["concept_ids"]))
        if not concepts:
            continue
        gains = []
        any_unknown = False
        knockout_bonus = 0.0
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
            for sub_p, e_w in encompassing_closure.get(kc, ()):
                sub_info = observed_summary.get(sub_p)
                if sub_info is not None:
                    deficit = max(0.0, sub_info["r_mrr"] - sub_info["r_curve"])
                    knockout_bonus += 0.35 * e_w * deficit
        identifiability = 1.0 / len(concepts) if len(concepts) > 1 and any_unknown else 1.0
        gain = ((fsum(gains) / len(gains)) * identifiability + knockout_bonus)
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
        signals.append({"type": "concept-graph-cycle", "refs": graph["cyclic_edge_refs"] or sorted(cyclic_nodes)})

    has_known = any(row["state"] == "known" for row in state_vector) and bool(observed_kcs)
    uncertainty = (
        state_vector[0]["uncertainty"]
        if len(state_vector) == 1
        else unknown("multiple-dimensions" if state_vector else "missing-independent-scored-evidence")
    )
    result = {
        "method_version": "cognition@5",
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

    posterior = {
        "observed_summary": observed_summary,
        "propagated_mean": propagated_mean,
        "propagated_var": propagated_var,
        "fire_prior_credit": dict(fire_prior_credit),
        "kli_by_kc": kli_by_kc,
        "kli_profiles": kli_profiles,
        "fit": fit,
        "delta_mu": delta_mu,
        "delta_slip": delta_slip,
        "per_item_delta_b": per_item_delta_b,
        "r_mrr_by_kli": r_mrr_by_kli,
    }
    return result, posterior


def derive(slice_data, prior_bundle_path=_USE_SHIPPED_DEFAULT, expected_prior_version=None):
    """Derive learner/cognition@5 tristate beliefs_v2 and V1-compatible state_vector."""
    result, _ = _derive_impl(slice_data, prior_bundle_path, expected_prior_version)
    return result


def derive_with_posterior(slice_data, prior_bundle_path=_USE_SHIPPED_DEFAULT, expected_prior_version=None):
    """Derive learner/cognition@5 result along with its exact latent posterior for item prediction."""
    return _derive_impl(slice_data, prior_bundle_path, expected_prior_version)


def predict_item_probability(posterior, item_model, kc_links, item_key=None, is_comp=False):
    """Exact Gauss-Hermite predictive probability for a target item from cognition@5 posterior."""
    a = float(item_model.get("a", 1.15))
    b = float(item_model.get("b", 0.0))
    g = float(item_model.get("g", 0.05))
    s = float(item_model.get("s", 0.05))
    if item_key is not None:
        b = _clamp(b + posterior["per_item_delta_b"].get(item_key, 0.0), -6.0, 6.0)
    s_eff = _effective_slip(g, s, posterior["delta_slip"])
    span = max(EPS, 1.0 - g - s_eff)

    obs_sum = posterior["observed_summary"]
    prop_m = posterior["propagated_mean"]
    prop_v = posterior["propagated_var"]
    fire_c = posterior["fire_prior_credit"]
    kli_by_kc = posterior["kli_by_kc"]
    kli_profiles = posterior["kli_profiles"]
    delta_mu = posterior["delta_mu"]

    kc_dists = []
    for kc, w in kc_links:
        kli = kli_by_kc.get(kc, "procedural_fluency")
        prof = kli_profiles[kli]
        if kc in obs_sum:
            info = obs_sum[kc]
            r_c = info["r_curve"]
            th_eff = info["theta"] + prof["psi"] * log(r_c if r_c > EPS else EPS)
            var = info["var"]
        elif fire_c.get(kc, 0.0) > 0.0:
            th_eff = _clamp(prof["mu"] + delta_mu + min(0.8, 0.45 * log(1.0 + fire_c[kc])), -6.0, 6.0)
            var = prof["tau"] ** 2 + 0.35
        elif kc in prop_m:
            th_eff = prop_m[kc]
            var = prop_v[kc]
        else:
            th_eff = _clamp(prof["mu"] + 0.5 * delta_mu, -5.5, 5.5)
            var = prof["tau"] ** 2 + 0.25
        kc_dists.append((th_eff, sqrt(max(1e-6, var)), float(w)))

    if not kc_dists:
        return 0.5
    if len(kc_dists) == 1:
        th_eff, std, w = kc_dists[0]
        if abs(w - 1.0) < 1e-6:
            p, _ = _gh_predict(th_eff, std, a, b, g, s_eff)
            return _clamp(p, 1e-4, 1.0 - 1e-4)
        p_raw, _ = _gh_predict(th_eff, std, a, b, 0.0, 0.0)
        return _clamp(g + span * (max(EPS, p_raw) ** w), 1e-4, 1.0 - 1e-4)
    if is_comp:
        mean_sum = fsum(w * m for m, _, w in kc_dists)
        std_sum = sqrt(fsum((w * sd) ** 2 for _, sd, w in kc_dists))
        p, _ = _gh_predict(mean_sum, std_sum, a, b, g, s_eff)
        return _clamp(p, 1e-4, 1.0 - 1e-4)

    q_prod = 1.0
    for th_eff, std, w in kc_dists:
        p_raw, _ = _gh_predict(th_eff, std, a, b, 0.0, 0.0)
        q_prod *= max(EPS, p_raw) ** w
    return _clamp(g + span * q_prod, 1e-4, 1.0 - 1e-4)
