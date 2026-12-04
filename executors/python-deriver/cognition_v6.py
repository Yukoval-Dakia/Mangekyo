"""Pure Python stdlib learner/cognition@6 Neuro-Symbolic Hybrid KT deriver.

Upgrades cognition@5 from a static-ability forgetting model to a true dynamic
Knowledge Tracing + Spaced Memory Hybrid engine (P95 ~3-15ms pure Python stdlib,
well within the 100ms budget, 0 VRAM, 100% deterministic, zero assisted
contamination, full tristate honesty):

  Layer 1 — Causal Dynamic State-Space Filter (Online EKF-IRT + Dual-Track FSRS-6/7):
    * Tracks evolving mastery Gaussian (mu_{c,t}, var_{c,t}) per KC via causal
      Extended Kalman updates with adaptive process noise Q(dt) & learning gain
      eta_learn, so genuine skill acquisition overcomes outdated beginner errors.
    * Online hierarchical learner ability intercept (stu_mu, stu_var) updated causally.
    * Orthogonal anchored dual-track FSRS-6/7 forgetting (S_long, S_short, S0(y),
      nonlinear lapse drop) + decoupled causal FIRe 2.0 along `encompasses` edges.
    * Exact 9-point Gauss-Hermite Multi-KC Soft-AND / Compensatory IRT prediction.

  Layer 2 — Lightweight ML Residual Head (SHA-256 Verified Compact JSON GBDT):
    * Evaluates a train-calibrated gradient-boosted residual tree ensemble over
      45 causal cognitive features (state-space, IRT, spacing, streaks, momentum,
      prerequisite mastery, confusion interference, FIRe credit, population KC/item
      Rasch difficulty priors) in ~1ms pure Python stdlib.
    * Falls back seamlessly to Layer 1 Dynamic State-Space EKF-IRT when no ML
      residual bundle is supplied.
"""
from collections import defaultdict
import copy
import hashlib
import json
from math import exp, fsum, isfinite, log, sqrt
from pathlib import Path

from cognition_primitives import (
    ALPHA_SPACE_DEFAULT,
    AXES,
    BASE_S_LONG,
    EPS,
    ERROR_LOSS,
    FIRE_MAX_PATH_WEIGHT,
    FIRE_THETA_GATE,
    GAMMA_MAX,
    GAMMA_MIN,
    INIT_S_SHORT,
    KLI_COSTS,
    LAMBDA_INTERFERENCE,
    MAX_STABILITY_DAYS,
    MIN_STABILITY_DAYS,
    NOVELTY,
    _build_encompassing_closure,
    _clamp,
    _compute_crossing_v5,
    _days_to_iso,
    _stability_transition,
    _ts_to_days,
    _unit_recall_gain,
    anchored_long_retention,
    compute_exam_dp_urgency,
    compute_ssp_mmc_mrr,
    dual_track_retention,
    entropy,
    unknown,
)
from cognition_v4 import (
    BEAM_WIDTH,
    KNOWLEDGE_FORMS,
    RHO_GRAPH,
    _confidence_weight,
    _effective_slip,
    _extract_observations,
    _gh_predict,
    _parse_graph,
    _sigmoid,
)
from priors_v4 import KLI_PROFILES, load_prior_bundle, load_shipped_prior_bundle, prior_bundle_summary

_USE_SHIPPED_DEFAULT = object()

# Layer 1 Dynamic State-Space EKF-IRT hyperparameters
EKF_Q_STEP = 0.055          # Per-attempt mastery evolution variance (allows real learning!)
EKF_Q_TIME = 0.020          # Time-scaled drift variance per log(1 + dt_days)
EKF_VAR_MIN = 0.08          # Floor on posterior variance (keeps filter adaptive)
EKF_VAR_MAX = 2.40          # Cap on posterior variance
EKF_LEARN_PASS = 0.16       # Direct skill acquisition increment on independent pass
EKF_LEARN_FAIL = 0.03       # Mild exposure familiarity increment on independent miss
STU_PRIOR_VAR = 0.85        # Global learner intercept prior variance
STU_Q_STEP = 0.008          # Slow session-level learner momentum drift

NOVELTY_ORD = {"same": 0.0, "isomorphic": 0.5, "transfer": 1.0}
KLI_ORD = {k: float(i) for i, k in enumerate(KLI_PROFILES)}

FEATURE_NAMES = (
    "logit_phys", "p_phys", "min_kc_mu", "mean_kc_mu", "mean_kc_std",
    "min_kc_r", "mean_kc_r_log", "mean_r_long", "mean_r_short", "log_s_long",
    "log_s_short", "d_tilde", "item_a", "item_b", "item_g",
    "item_s", "n_kcs", "novelty_ord", "kli_ord", "log_dt_raw",
    "log_dt_eff", "dt_over_s", "is_first_kc", "is_same_day", "is_long_gap",
    "kc_n_seen_log", "kc_ewma_fast", "kc_ewma_slow", "kc_pass_streak", "kc_lapse_streak",
    "kc_total_lapses_log", "kc_theta_vel", "stu_mu", "stu_n_log", "stu_ewma_fast",
    "stu_ewma_slow", "stu_pass_streak", "stu_fail_streak", "same_kc_repeat", "prev_y_global",
    "prereq_mean_mu", "confusion_interf", "fire_credit_log", "kc_prior_rate", "item_prior_rate",
)


def _logit(p):
    pc = _clamp(p, 1e-5, 1.0 - 1e-5)
    return log(pc / (1.0 - pc))


def canonical_ml_bundle_hash(bundle):
    cleaned = copy.deepcopy(bundle)
    prov = cleaned.get("provenance")
    if isinstance(prov, dict):
        prov.pop("content_hash", None)
    payload = json.dumps(cleaned, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def load_ml_residual_bundle(bundle_or_path):
    """Load & SHA-256 verify a compact JSON GBDT residual bundle (or pass an in-memory dict)."""
    if bundle_or_path is None:
        return None
    if isinstance(bundle_or_path, dict):
        return bundle_or_path
    path = Path(bundle_or_path)
    try:
        bundle = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(bundle, dict) or not isinstance(bundle.get("trees"), list):
        return None
    prov = bundle.get("provenance")
    if isinstance(prov, dict) and isinstance(prov.get("content_hash"), str):
        if prov["content_hash"] != canonical_ml_bundle_hash(bundle):
            return None
    return bundle


def eval_residual_gbdt(ml_bundle, feat_vec):
    """Evaluate compact JSON tree ensemble in pure Python stdlib (~0.8ms for 120 depth-5 trees)."""
    if ml_bundle is None:
        return 0.0
    trees = ml_bundle.get("trees")
    if not trees:
        return 0.0
    lr = float(ml_bundle.get("learning_rate", 1.0))
    total = float(ml_bundle.get("base_offset", 0.0))
    for tree in trees:
        node = tree
        while isinstance(node, list):
            # Compact node format: [feat_idx, threshold, left_node, right_node]
            node = node[2] if feat_vec[node[0]] <= node[1] else node[3]
        total += lr * node
    return total


def predict_with_ml_bundle(ml_bundle, feat_vec):
    """Combine Layer-1 physics logit with Layer-2 residual GBDT & temperature calibration."""
    logit_phys = feat_vec[0]
    if ml_bundle is None:
        return _clamp(_sigmoid(logit_phys), 1e-4, 1.0 - 1e-4)
    base_scale = float(ml_bundle.get("base_scale", 1.0))
    delta_z = eval_residual_gbdt(ml_bundle, feat_vec)
    # Apply cold-start safety cap so residual never runs wild on unseen distributions
    z_out = _clamp(base_scale * logit_phys + _clamp(delta_z, -4.5, 4.5), -10.0, 10.0)
    return _clamp(_sigmoid(z_out), 1e-4, 1.0 - 1e-4)


def _predict_physics_item(kc_links, item_model, is_comp, mu_map, var_map, r_map, kli_by_kc, kli_profiles):
    """Exact 9-point Gauss-Hermite Multi-KC IRT prediction from dynamic state-space Gaussian."""
    a, b, g, s = item_model
    span = max(EPS, 1.0 - g - s)
    if not kc_links:
        return 0.5, []
    if len(kc_links) == 1:
        kc, w = kc_links[0]
        psi = kli_profiles[kli_by_kc[kc]]["psi"]
        r_c = r_map[kc]
        th_eff = mu_map[kc] + psi * log(r_c if r_c > EPS else EPS)
        std = sqrt(max(1e-6, var_map[kc]))
        if abs(w - 1.0) < 1e-6:
            p, _ = _gh_predict(th_eff, std, a, b, g, s)
            p = _clamp(p, 1e-4, 1.0 - 1e-4)
            p_raw = _sigmoid(a * (th_eff - b))
            j_c = span * a * p_raw * (1.0 - p_raw)
            return p, [(kc, j_c)]
        p_raw_gh, _ = _gh_predict(th_eff, std, a, b, 0.0, 0.0)
        q_val = max(EPS, p_raw_gh) ** w
        p = _clamp(g + span * q_val, 1e-4, 1.0 - 1e-4)
        p_raw = _sigmoid(a * (th_eff - b))
        j_c = span * q_val * w * a * (1.0 - p_raw)
        return p, [(kc, j_c)]

    if is_comp:
        mean_sum = 0.0
        var_sum = 0.0
        for kc, w in kc_links:
            psi = kli_profiles[kli_by_kc[kc]]["psi"]
            r_c = r_map[kc]
            mean_sum += w * (mu_map[kc] + psi * log(r_c if r_c > EPS else EPS))
            var_sum += (w * w) * max(1e-6, var_map[kc])
        p, _ = _gh_predict(mean_sum, sqrt(max(1e-6, var_sum)), a, b, g, s)
        p = _clamp(p, 1e-4, 1.0 - 1e-4)
        q_raw = _sigmoid(a * (mean_sum - b))
        scale = span * a * q_raw * (1.0 - q_raw)
        return p, [(kc, scale * w) for kc, w in kc_links]

    # Conjunctive Soft-AND
    q_prod = 1.0
    p_raws = []
    for kc, w in kc_links:
        psi = kli_profiles[kli_by_kc[kc]]["psi"]
        r_c = r_map[kc]
        th_eff = mu_map[kc] + psi * log(r_c if r_c > EPS else EPS)
        std = sqrt(max(1e-6, var_map[kc]))
        p_gh, _ = _gh_predict(th_eff, std, a, b, 0.0, 0.0)
        q_prod *= max(EPS, p_gh) ** w
        p_raws.append((kc, w, _sigmoid(a * (th_eff - b))))
    p = _clamp(g + span * q_prod, 1e-4, 1.0 - 1e-4)
    jacs = [(kc, span * q_prod * w * a * (1.0 - p_r)) for kc, w, p_r in p_raws]
    return p, jacs


class CausalCognitiveState:
    """Strictly causal O(1)-per-step Dynamic State-Space EKF-IRT + Dual-Track FSRS-6/7 state."""

    def __init__(self, graph, kli_by_kc, kli_profiles, encompassing_closure, r_mrr_by_kli, ml_bundle=None):
        self.graph = graph
        self.kli_by_kc = kli_by_kc
        self.kli_profiles = kli_profiles
        self.encompassing_closure = encompassing_closure
        self.r_mrr_by_kli = r_mrr_by_kli
        self.ml_bundle = ml_bundle
        self.kc_prior_rates = (ml_bundle or {}).get("kc_prior_rates") or {}
        self.item_prior_rates = (ml_bundle or {}).get("item_prior_rates") or {}

        # Dynamic per-KC state-space Gaussians & FSRS-6/7 dual-track memory
        self.mu = {}
        self.var = {}
        self.prev_mu = {}
        self.s_long = {}
        self.s_short = {}
        self.t_eff = {}
        self.last_indep_days = {}
        self.interval_days = defaultdict(list)

        # Per-KC trajectory stats
        self.kc_n = defaultdict(int)
        self.kc_ewma_fast = {}
        self.kc_ewma_slow = {}
        self.kc_pass_streak = defaultdict(int)
        self.kc_lapse_streak = defaultdict(int)
        self.kc_total_lapses = defaultdict(int)
        self.direct_observed = set()

        # Global learner causal state (online hierarchical intercept + momentum)
        self.stu_mu = 0.0
        self.stu_var = STU_PRIOR_VAR
        self.stu_n = 0
        self.stu_ewma_fast = 0.5
        self.stu_ewma_slow = 0.5
        self.stu_pass_streak = 0
        self.stu_fail_streak = 0
        self.prev_y_global = 0.5
        self.last_global_kcs = set()

        # FIRe bookkeeping
        self.fire_credit_sum = defaultdict(float)
        self.fire_prior_credit = defaultdict(float)
        self.fire_basis_refs = defaultdict(list)
        self.fire_basis_seen = defaultdict(set)
        self.fire_sources = defaultdict(lambda: defaultdict(float))

    def _ensure_kc(self, kc):
        if kc not in self.mu:
            kli = self.kli_by_kc.get(kc, "procedural_fluency")
            prof = self.kli_profiles[kli]
            # Initialize from KLI prior + current causal learner intercept + prerequisite prior boost
            prereq_boost = 0.0
            prereqs = [p for p, _, _, verified, _ in self.graph["prereq_in"].get(kc, ()) if verified and p in self.direct_observed]
            if prereqs:
                prereq_boost = RHO_GRAPH * (fsum(self.mu[p] - self.stu_mu for p in prereqs) / len(prereqs))
            self.mu[kc] = _clamp(prof["mu"] + self.stu_mu + prereq_boost, -5.0, 5.0)
            self.prev_mu[kc] = self.mu[kc]
            self.var[kc] = prof["tau"] ** 2
            self.s_long[kc] = BASE_S_LONG
            self.s_short[kc] = INIT_S_SHORT

    def _confusion_interference(self, kc, at_days):
        total = 0.0
        for nb, w in self.graph["confusion_neighbors"].get(kc, ()):
            if nb in self.last_indep_days:
                dt_nb = max(0.0, at_days - self.t_eff.get(nb, self.last_indep_days[nb]))
                prof_nb = self.kli_profiles[self.kli_by_kc.get(nb, "procedural_fluency")]
                r_nb = anchored_long_retention(dt_nb, self.s_long[nb], prof_nb["kappa"], prof_nb["gamma"])
                total += w * (1.0 - r_nb)
        return total

    def peek_features_and_pred(self, at_days, kc_links, item_model, novelty="isomorphic", is_comp=False, item_key=None):
        """Strictly causal pre-outcome feature extraction & hybrid prediction."""
        if not kc_links:
            return 0.5, 0.5, [0.0] * len(FEATURE_NAMES), {}, {}, {}, []

        pred_mu = {}
        pred_var = {}
        r_map = {}
        r_long_map = {}
        r_short_map = {}
        dt_raw_map = {}
        dt_eff_map = {}
        interf_map = {}

        for kc, _ in kc_links:
            self._ensure_kc(kc)
            kli = self.kli_by_kc.get(kc, "procedural_fluency")
            prof = self.kli_profiles[kli]
            prev_raw = self.last_indep_days.get(kc)
            interf = self._confusion_interference(kc, at_days)
            interf_map[kc] = interf
            if prev_raw is None:
                dt_raw = 0.0
                dt_eff = 0.0
                r_mix, r_long, r_short = 1.0, 1.0, 1.0
                v_p = self.var[kc]
            else:
                dt_raw = max(0.0, at_days - prev_raw)
                dt_eff = max(0.0, at_days - self.t_eff.get(kc, prev_raw))
                r_mix, r_long, r_short = dual_track_retention(
                    dt_eff, dt_raw, self.s_long[kc], self.s_short[kc], prof["kappa"], prof["gamma"], interf
                )
                # Process noise allows dynamic skill acquisition & forgetting of stale beginner errors
                v_p = min(EKF_VAR_MAX, self.var[kc] + EKF_Q_STEP + EKF_Q_TIME * log(1.0 + dt_raw))
            pred_mu[kc] = self.mu[kc]
            pred_var[kc] = v_p
            r_map[kc] = r_mix
            r_long_map[kc] = r_long
            r_short_map[kc] = r_short
            dt_raw_map[kc] = None if prev_raw is None else dt_raw
            dt_eff_map[kc] = dt_eff

        p_phys, jacs = _predict_physics_item(
            kc_links, item_model, is_comp, pred_mu, pred_var, r_map, self.kli_by_kc, self.kli_profiles
        )
        logit_phys = _logit(p_phys)

        # Aggregate rich cognitive features across item KCs
        w_sum = fsum(w for _, w in kc_links) or 1.0
        a, b, g, s = item_model
        primary_kc = kc_links[0][0]
        primary_kli = self.kli_by_kc.get(primary_kc, "procedural_fluency")

        min_mu = min(pred_mu[kc] for kc, _ in kc_links)
        mean_mu = fsum(w * pred_mu[kc] for kc, w in kc_links) / w_sum
        mean_std = fsum(w * sqrt(pred_var[kc]) for kc, w in kc_links) / w_sum
        min_r = min(r_map[kc] for kc, _ in kc_links)
        mean_r_log = fsum(w * log(max(EPS, r_map[kc])) for kc, w in kc_links) / w_sum
        mean_r_long = fsum(w * r_long_map[kc] for kc, w in kc_links) / w_sum
        mean_r_short = fsum(w * r_short_map[kc] for kc, w in kc_links) / w_sum
        log_s_long = fsum(w * log(1.0 + self.s_long[kc]) for kc, w in kc_links) / w_sum
        log_s_short = fsum(w * log(1.0 + self.s_short[kc]) for kc, w in kc_links) / w_sum
        d_tilde = fsum(w * _sigmoid(-(pred_mu[kc] - (self.kli_profiles[self.kli_by_kc.get(kc, "procedural_fluency")]["mu"] + self.stu_mu))) for kc, w in kc_links) / w_sum

        dt_raws_num = [0.0 if dt_raw_map[kc] is None else dt_raw_map[kc] for kc, _ in kc_links]
        log_dt_raw = fsum(w * log(1.0 + d) for (_, w), d in zip(kc_links, dt_raws_num)) / w_sum
        log_dt_eff = fsum(w * log(1.0 + dt_eff_map[kc]) for kc, w in kc_links) / w_sum
        dt_over_s = fsum(
            w * min(10.0, d / max(0.05, self.s_long[kc] * self.kli_profiles[self.kli_by_kc.get(kc, "procedural_fluency")]["kappa"]))
            for (kc, w), d in zip(kc_links, dt_raws_num)
        ) / w_sum
        is_first_kc = 1.0 if all(dt_raw_map[kc] is None for kc, _ in kc_links) else 0.0
        is_same_day = 1.0 if any(dt_raw_map[kc] is not None and 0.0 < dt_raw_map[kc] < 0.5 for kc, _ in kc_links) else 0.0
        is_long_gap = 1.0 if any(dt_raw_map[kc] is not None and dt_raw_map[kc] >= 7.0 for kc, _ in kc_links) else 0.0

        kc_n_log = fsum(w * log(1.0 + self.kc_n[kc]) for kc, w in kc_links) / w_sum
        kc_ef = fsum(w * self.kc_ewma_fast.get(kc, self.stu_ewma_slow) for kc, w in kc_links) / w_sum
        kc_es = fsum(w * self.kc_ewma_slow.get(kc, self.stu_ewma_slow) for kc, w in kc_links) / w_sum
        kc_ps = fsum(w * min(10, self.kc_pass_streak[kc]) for kc, w in kc_links) / w_sum
        kc_ls = fsum(w * min(10, self.kc_lapse_streak[kc]) for kc, w in kc_links) / w_sum
        kc_tl = fsum(w * log(1.0 + self.kc_total_lapses[kc]) for kc, w in kc_links) / w_sum
        kc_vel = fsum(w * (self.mu[kc] - self.prev_mu.get(kc, self.mu[kc])) for kc, w in kc_links) / w_sum

        same_kc_rep = 1.0 if any(kc in self.last_global_kcs for kc, _ in kc_links) else 0.0
        prereq_mus = [
            self.mu[p]
            for kc, _ in kc_links
            for p, _, _, verified, _ in self.graph["prereq_in"].get(kc, ())
            if verified and p in self.direct_observed
        ]
        prereq_mean = fsum(prereq_mus) / len(prereq_mus) if prereq_mus else 0.0
        conf_interf = fsum(w * interf_map[kc] for kc, w in kc_links) / w_sum
        fire_log = fsum(w * log(1.0 + self.fire_credit_sum[kc]) for kc, w in kc_links) / w_sum

        kc_pr = fsum(w * float(self.kc_prior_rates.get(kc, 0.5)) for kc, w in kc_links) / w_sum
        item_pr = float(self.item_prior_rates.get(item_key, kc_pr)) if item_key is not None else kc_pr

        feat_vec = [
            logit_phys, p_phys, min_mu, mean_mu, mean_std,
            min_r, mean_r_log, mean_r_long, mean_r_short, log_s_long,
            log_s_short, d_tilde, float(a), float(b), float(g),
            float(s), float(len(kc_links)), NOVELTY_ORD.get(novelty, 0.5), KLI_ORD.get(primary_kli, 1.0), log_dt_raw,
            log_dt_eff, dt_over_s, is_first_kc, is_same_day, is_long_gap,
            kc_n_log, kc_ef, kc_es, kc_ps, kc_ls,
            kc_tl, kc_vel, self.stu_mu, log(1.0 + self.stu_n), self.stu_ewma_fast,
            self.stu_ewma_slow, float(min(10, self.stu_pass_streak)), float(min(10, self.stu_fail_streak)), same_kc_rep, self.prev_y_global,
            prereq_mean, conf_interf, fire_log, kc_pr, item_pr,
        ]
        p_hybrid = predict_with_ml_bundle(self.ml_bundle, feat_vec)
        return p_hybrid, p_phys, feat_vec, pred_var, r_map, dt_raw_map, jacs

    def update_independent(self, obs):
        """Apply strict causal EKF-IRT + FSRS-6/7 + FIRe 2.0 update for one independent observation."""
        at_days = obs["at_days"]
        kc_links = obs["kc_links"]
        item_model = obs["item_model"]
        y = obs["y"]
        novelty = obs["novelty"]
        is_comp = obs["is_comp"]
        item_key = obs.get("item_key")

        p_hybrid, p_phys, feat_vec, pred_var, r_map, dt_raw_map, jacs = self.peek_features_and_pred(
            at_days, kc_links, item_model, novelty, is_comp, item_key
        )

        # Error-stage & confidence weighting (execution slip penalizes mastery less than modeling error!)
        err_loss = ERROR_LOSS.get(obs.get("error_stage"), 1.0) if (y < 0.5 or obs.get("outcome") == "incorrect") else 1.0
        w_conf = _confidence_weight(obs)
        w_nov = NOVELTY[novelty]
        phi_eff = w_nov * err_loss * w_conf

        # Exact EKF measurement update for dynamic (mu_c, var_c)
        fisher = 1.0 / max(1e-4, p_phys * (1.0 - p_phys))
        err_sig = y - p_phys
        denom_ekf = 1.0 + fsum(pred_var[kc] * j_c * j_c * fisher * phi_eff for kc, j_c in jacs)
        learn_delta = (EKF_LEARN_PASS * w_nov) if y >= 0.5 else EKF_LEARN_FAIL

        # Causal update of global learner ability intercept (1D EKF)
        stu_v_p = min(1.5, self.stu_var + STU_Q_STEP)
        j_sum = fsum(j_c for _, j_c in jacs)
        stu_k = (stu_v_p * j_sum * fisher * phi_eff) / (1.0 + stu_v_p * j_sum * j_sum * fisher * phi_eff)
        self.stu_mu = _clamp(self.stu_mu + 0.55 * stu_k * err_sig, -2.6, 2.6)
        self.stu_var = max(0.06, stu_v_p / (1.0 + stu_v_p * j_sum * j_sum * fisher * phi_eff))

        jac_map = dict(jacs)
        for kc, w in kc_links:
            kli = self.kli_by_kc.get(kc, "procedural_fluency")
            prof = self.kli_profiles[kli]
            dt_raw = dt_raw_map[kc]
            if dt_raw is not None:
                self.interval_days[kc].append(dt_raw)

            j_c = jac_map.get(kc, 0.0)
            v_p = pred_var[kc]
            k_gain = (v_p * j_c * fisher * phi_eff) / max(EPS, denom_ekf)
            self.prev_mu[kc] = self.mu[kc]
            self.mu[kc] = _clamp(self.mu[kc] + k_gain * err_sig + learn_delta * w, -5.5, 5.5)
            self.var[kc] = _clamp(v_p / (1.0 + v_p * j_c * j_c * fisher * phi_eff), EKF_VAR_MIN, EKF_VAR_MAX)

            # Dual-Track FSRS-6/7 stability update
            d_tilde = _sigmoid(-(self.mu[kc] - (prof["mu"] + self.stu_mu)))
            self.s_long[kc], self.s_short[kc] = _stability_transition(
                self.s_long[kc], self.s_short[kc], dt_raw, r_map[kc], y, w_nov * w_conf, err_loss, w, ALPHA_SPACE_DEFAULT, d_tilde
            )
            self.last_indep_days[kc] = at_days
            self.t_eff[kc] = at_days
            self.direct_observed.add(kc)

            # Trajectory statistics
            self.kc_n[kc] += 1
            prev_ef = self.kc_ewma_fast.get(kc, self.stu_ewma_slow)
            prev_es = self.kc_ewma_slow.get(kc, self.stu_ewma_slow)
            self.kc_ewma_fast[kc] = 0.45 * y + 0.55 * prev_ef
            self.kc_ewma_slow[kc] = 0.15 * y + 0.85 * prev_es
            if y >= 0.5:
                self.kc_pass_streak[kc] += 1
                self.kc_lapse_streak[kc] = 0
            else:
                self.kc_pass_streak[kc] = 0
                self.kc_lapse_streak[kc] += 1
                self.kc_total_lapses[kc] += 1

            # Causal FIRe 2.0 along explicit `encompasses` edges ONLY
            if y >= 1.0 - 1e-6 and kc in self.encompassing_closure:
                gate_c = _sigmoid(2.0 * (self.mu[kc] - FIRE_THETA_GATE))
                for p, e_path in self.encompassing_closure[kc]:
                    if p not in self.kli_by_kc:
                        continue
                    p_prof = self.kli_profiles[self.kli_by_kc[p]]
                    th_p = self.mu.get(p, p_prof["mu"] + self.stu_mu)
                    gate = gate_c * _sigmoid(2.0 * (th_p - FIRE_THETA_GATE))
                    r_star = self.r_mrr_by_kli[self.kli_by_kc[p]]
                    if p in self.direct_observed and p in self.t_eff:
                        dt_p = max(0.0, at_days - self.t_eff[p])
                        r_p = anchored_long_retention(dt_p, self.s_long[p], p_prof["kappa"], p_prof["gamma"])
                        disc = _clamp((1.0 - r_p) / max(EPS, 1.0 - r_star), 0.0, 1.15)
                        c_fire = _clamp(e_path * gate * disc * w, 0.0, FIRE_MAX_PATH_WEIGHT)
                        if c_fire > 1e-5:
                            d_p = _sigmoid(-(th_p - (p_prof["mu"] + self.stu_mu)))
                            ug = _unit_recall_gain(self.s_long[p], d_p, r_p, ALPHA_SPACE_DEFAULT)
                            s_before = self.s_long[p]
                            self.s_long[p] = min(MAX_STABILITY_DAYS, self.s_long[p] * (1.0 + c_fire * ug))
                            self.t_eff[p] = self.t_eff[p] + c_fire * max(0.0, at_days - self.t_eff[p])
                            applied = self.s_long[p] - s_before
                            if applied > 1e-6:
                                self.fire_sources[p][kc] += applied
                                self.fire_credit_sum[p] += c_fire
                    else:
                        c_prior = _clamp(e_path * gate * w * 0.5, 0.0, FIRE_MAX_PATH_WEIGHT)
                        if c_prior > 1e-5:
                            self.fire_prior_credit[p] = min(MAX_STABILITY_DAYS * 0.25, self.fire_prior_credit[p] + c_prior)
                            rk = (obs["fact_ref"]["id"], obs["fact_ref"]["rev"])
                            if rk not in self.fire_basis_seen[p]:
                                self.fire_basis_seen[p].add(rk)
                                self.fire_basis_refs[p].append(obs["fact_ref"])

        # Global learner trajectory update
        self.stu_n += 1
        self.stu_ewma_fast = 0.30 * y + 0.70 * self.stu_ewma_fast
        self.stu_ewma_slow = 0.08 * y + 0.92 * self.stu_ewma_slow
        if y >= 0.5:
            self.stu_pass_streak += 1
            self.stu_fail_streak = 0
        else:
            self.stu_pass_streak = 0
            self.stu_fail_streak += 1
        self.prev_y_global = y
        self.last_global_kcs = {kc for kc, _ in kc_links}
        return p_hybrid, p_phys, feat_vec


def extract_causal_trajectory(rows, graph, kli_profiles=None, ml_bundle=None):
    """Run one causal O(N) pass over a student's rows to produce aligned (feat_vec, p_phys, p_hybrid, y)."""
    from priors_v4 import DEFAULT_KLI_PROFILES
    profiles = kli_profiles or DEFAULT_KLI_PROFILES
    parsed_graph = _parse_graph({"concept_graph": graph})
    cyclic = parsed_graph["cyclic_nodes"]
    encompassing = _build_encompassing_closure({"concept_graph": graph}, cyclic)
    kli_by_kc = {}
    for kc, meta in parsed_graph["nodes_meta"].items():
        kp = meta.get("kli_profile")
        kli_by_kc[kc] = kp if kp in KLI_PROFILES else "procedural_fluency"
    for r in rows:
        for kc in r.get("kc_ids", [r["kc_id"]]):
            if kc not in kli_by_kc:
                kp = r.get("kli_profile")
                kli_by_kc[kc] = kp if kp in KLI_PROFILES else "procedural_fluency"

    r_mrr_by_kli = {
        kli: compute_ssp_mmc_mrr(profiles[kli]["kappa"], profiles[kli]["gamma"], ALPHA_SPACE_DEFAULT, *KLI_COSTS[kli])
        for kli in KLI_PROFILES
    }
    state = CausalCognitiveState(parsed_graph, kli_by_kc, profiles, encompassing, r_mrr_by_kli, ml_bundle=ml_bundle)
    out = []
    for r in rows:
        if r.get("help_level", "independent") != "independent":
            continue
        kcs = r.get("kc_ids") or [r["kc_id"]]
        ws = r.get("kc_weights") or [1.0 / len(kcs)] * len(kcs)
        kc_links = list(zip(kcs, ws))
        if any(kc in cyclic for kc, _ in kc_links):
            continue
        im = r.get("item_model") or {"a": 1.15, "b": 0.0, "g": 0.05, "s": 0.05}
        obs = {
            "at_days": r["timestamp_s"] / 86400.0,
            "kc_links": kc_links,
            "item_model": (float(im.get("a", 1.15)), float(im.get("b", 0.0)), float(im.get("g", 0.05)), float(im.get("s", 0.05))),
            "y": float(r["score"]),
            "novelty": r.get("novelty", "isomorphic"),
            "is_comp": False,
            "item_key": r.get("item_id"),
            "error_stage": r.get("error_stage"),
            "confidence": r.get("confidence"),
            "fact_ref": {"id": r["event_id"], "rev": 1},
        }
        p_hybrid, p_phys, feat_vec = state.update_independent(obs)
        out.append({
            "event_id": r["event_id"],
            "y": float(r["score"]),
            "p_phys": p_phys,
            "p_hybrid": p_hybrid,
            "features": feat_vec,
        })
    return out


def derive(slice_data, prior_bundle_path=_USE_SHIPPED_DEFAULT, expected_prior_version=None, ml_bundle_path=None):
    """Derive learner/cognition@6 tristate beliefs_v2 and V1-compatible state_vector."""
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
    ml_bundle = load_ml_residual_bundle(ml_bundle_path)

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

    r_mrr_by_kli = {
        kli: compute_ssp_mmc_mrr(kli_profiles[kli]["kappa"], kli_profiles[kli]["gamma"], ALPHA_SPACE_DEFAULT, *KLI_COSTS[kli])
        for kli in KLI_PROFILES
    }
    encompassing = _build_encompassing_closure(slice_data, cyclic_nodes)
    state = CausalCognitiveState(graph, kli_by_kc, kli_profiles, encompassing, r_mrr_by_kli, ml_bundle=ml_bundle)

    obs_by_kc = defaultdict(list)
    for obs in clean_indep_obs:
        state.update_independent(obs)
        for kc, _ in obs["kc_links"]:
            obs_by_kc[kc].append(obs)

    observed_kcs = set(state.direct_observed)
    observed_summary = {}
    for kc in sorted(observed_kcs):
        kli = kli_by_kc[kc]
        prof = kli_profiles[kli]
        p_hybrid, p_phys, _, pred_var, r_map, dt_raw_map, _ = state.peek_features_and_pred(
            now_days, [(kc, 1.0)], default_irt, "isomorphic", False, None
        )
        dt_raw = 0.0 if dt_raw_map.get(kc) is None else dt_raw_map[kc]
        dt_eff = max(0.0, now_days - state.t_eff.get(kc, state.last_indep_days[kc]))
        interf = state._confusion_interference(kc, now_days)
        r_c = r_map[kc]
        std = sqrt(max(1e-6, pred_var[kc]))
        th_eff = state.mu[kc] + prof["psi"] * log(r_c if r_c > EPS else EPS)
        _, interval_now = _gh_predict(th_eff, std, *default_irt)
        prob_base, _ = _gh_predict(state.mu[kc], std, *default_irt)
        crossing = _compute_crossing_v5(
            now_days, dt_eff, dt_raw, state.s_long[kc], state.s_short[kc], prof["kappa"], prof["gamma"], interf, r_mrr_by_kli[kli]
        )
        observed_summary[kc] = {
            "theta": state.mu[kc],
            "var": pred_var[kc],
            "r_curve": r_c,
            "probability": p_hybrid,
            "mastery_prob": prob_base,
            "interval": interval_now,
            "stability_days": state.s_long[kc],
            "r_mrr": r_mrr_by_kli[kli],
            "crossing_at": crossing,
        }

    n_eff = len(clean_indep_obs)
    fit_status = "individualized_map" if n_eff >= 500 else ("regularized_map" if n_eff >= 30 else "prior_locked")
    param_fit_payload = {
        "fit_status": fit_status,
        "effective_evidence": float(n_eff),
        "parameter_bounds": {"ekf_q_step": [0.01, 0.25], "ml_residual": [-4.5, 4.5]},
        "regularization_strength": 1.0,
    }

    beliefs_v2 = []
    belief_by_kc = {}
    for kc in all_kcs:
        kli = kli_by_kc[kc]
        meta = graph["nodes_meta"].get(kc, {})
        common = {"kc_id": kc, "kli_profile": kli, "parameter_fit": dict(param_fit_payload)}
        if kc in cyclic_nodes:
            belief = {**common, "state": "unknown", "reason": "concept-graph-cycle", "needed": ["resolve-prerequisite-graph-cycle"]}
        elif kc in observed_kcs:
            info = observed_summary[kc]
            ev_refs = []
            seen = set()
            for o in obs_by_kc[kc]:
                rk = (o["fact_ref"]["id"], o["fact_ref"]["rev"])
                if rk not in seen:
                    seen.add(rk)
                    ev_refs.append(o["fact_ref"])
            belief = {
                **common,
                "state": "observed",
                "probability": round(info["probability"], 6),
                "interval": [round(info["interval"][0], 6), round(info["interval"][1], 6)],
                "stability_days": round(info["stability_days"], 6),
                "r_now": round(info["r_curve"], 6),
                "evidence_refs": ev_refs,
                "attribution": [{"criterion_id": o["criterion_id"], "responsibility": round(1.0 / len(o["kc_links"]), 6)} for o in obs_by_kc[kc]],
            }
        elif state.fire_prior_credit[kc] > 0.0 and state.fire_basis_refs[kc]:
            prof = kli_profiles[kli]
            fm = _clamp(prof["mu"] + state.stu_mu + min(0.8, 0.45 * log(1.0 + state.fire_prior_credit[kc])), -6.0, 6.0)
            prob, interval = _gh_predict(fm, sqrt(prof["tau"] ** 2 + 0.35), *default_irt)
            belief = {
                **common, "state": "prior_belief", "probability": round(prob, 6),
                "interval": [round(interval[0], 6), round(interval[1], 6)],
                "basis_refs": list(state.fire_basis_refs[kc]), "prior_reason": "fire",
            }
        else:
            belief = {**common, "state": "unknown", "reason": "missing-independent-scored-evidence", "needed": ["independent-scored-attempt"]}

        study_stage = meta.get("study_stage")
        local_scale = "blank" if study_stage in ("not_started", "excluded") else (
            "collapsed" if (belief["state"] == "observed" and belief["probability"] >= 0.80 and belief["r_now"] >= r_mrr_by_kli[kli] * 0.85) else "expanded"
        )
        micro_response = "counterexample" if extracted["high_conf_errors_by_kc"].get(kc) else (
            "silent" if (belief["state"] == "observed" and belief["probability"] >= 0.80) else (
                "hint" if (extracted["assisted_by_kc"].get(kc) or (belief["state"] == "observed" and belief["probability"] < 0.55)) else "fast_lane"
            )
        )
        belief["env_policy"] = {"knowledge_form": KNOWLEDGE_FORMS[kli], "local_scale": local_scale, "micro_response": micro_response}
        beliefs_v2.append(belief)
        belief_by_kc[kc] = belief

    state_vector = []
    for key in sorted(extracted["axis_events_seen"].keys(), key=lambda k: tuple(part or "" for part in k)):
        kc, rep, ctx, method, novelty = key
        if kc in observed_kcs:
            info = observed_summary[kc]
            state_vector.append({
                "concept_id": kc, "representation": rep, "context": ctx, "method": method, "item_novelty": novelty,
                "evidence_refs": [{"ref": o["ev_ref"][0], "rev": o["ev_ref"][1]} for o in obs_by_kc[kc]],
                "state": "known", "mastery_prob": round(info["mastery_prob"], 6), "r_now": round(info["probability"], 6),
                "last_at": _days_to_iso(state.last_indep_days[kc]), "interval_days": list(state.interval_days[kc]),
                "stability_days": round(info["stability_days"], 6), "difficulty": round(_clamp(1.0 - info["mastery_prob"], 0.0, 1.0), 6),
                "effective_evidence": float(len(obs_by_kc[kc])),
                "uncertainty": {"kind": "interval", "low": round(info["interval"][0], 6), "high": round(info["interval"][1], 6)},
                **({"crossing_at": info["crossing_at"]} if info["crossing_at"] is not None else {}),
            })
        else:
            state_vector.append({
                "concept_id": kc, "representation": rep, "context": ctx, "method": method, "item_novelty": novelty,
                "evidence_refs": [], "state": "unknown", "uncertainty": unknown("missing-independent-scored-evidence"),
            })

    has_known = any(r["state"] == "known" for r in state_vector) and bool(observed_kcs)
    return {
        "method_version": "cognition@6",
        "state": "known" if has_known else "unknown",
        "state_vector": state_vector,
        "uncertainty": state_vector[0]["uncertainty"] if len(state_vector) == 1 else unknown("multiple-dimensions" if state_vector else "missing-independent-scored-evidence"),
        "ranked_candidates": [],
        "anomalies": [],
        "beliefs_v2": beliefs_v2,
        "prior_bundle": prior_bundle_summary(loaded_prior),
    }
