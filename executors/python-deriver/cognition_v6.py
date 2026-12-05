"""Pure Python stdlib learner/cognition@6.1 Dynamic State-Space EKF-IRT + Dual-Track FSRS deriver.

Irreducible 4-scalar per-KC state (mu, var, s_long, s_short) + global learner intercept stu_mu:
  * Causal EKF-IRT with EKF_LEARN_FAIL = 0.0 (misses never raise mastery) and exact rank-1
    Woodbury diagonal variance update for multi-KC observations.
  * Dual-track FSRS-6/7 forgetting with smooth exp(-dt_raw / 3.0) short-track taper (zero 7-day cliff)
    and dual confusion interference: encoding decay I^enc = sum w * exp(-dt_nb / 2.0) and
    active retrieval competitor strength I^ret = sum w * R_long(dt_nb).
  * Decoupled causal FIRe 2.0 along explicit `encompasses` / verified `subskill_of` edges.
  * Honest fit reporting (`prior_locked` for n_eff < 8, `intercept_adapted` for n_eff >= 8).
  * Closed-loop control: per-KC control_state (cramming_risk, O(H) exam_urgency), uncertainty-gated
    env_policy, 9-pt Gauss-Hermite exact MI / est_min ranked_probes, zero-magic-number stopping_signal,
    and restored high-confidence-error / concept-graph-cycle anomalies.
"""
from collections import defaultdict
from math import exp, fsum, isfinite, log, sqrt

from cognition_primitives import (
    ALPHA_SPACE_DEFAULT,
    BASE_S_LONG,
    EPS,
    ERROR_LOSS,
    FIRE_MAX_PATH_WEIGHT,
    FIRE_MIN_DURATION_MS,
    FIRE_SPEED_GATE_MS,
    FIRE_THETA_GATE,
    GH_NODES,
    GH_WEIGHTS,
    INIT_S_SHORT,
    KLI_COSTS,
    KNOWLEDGE_FORMS,
    MAX_STABILITY_DAYS,
    MIN_STABILITY_DAYS,
    NOVELTY,
    REFERENCE_PEEK_FIRE_MULT,
    RHO_GRAPH,
    RT_FLUENCY_REF_MS,
    TAU_ENC_DAYS,
    TAU_PROBE_SQ,
    _build_encompassing_closure,
    _build_reverse_encompassing_closure,
    _clamp,
    _clamp_item_model,
    _confidence_weight,
    _days_to_iso,
    _extract_observations,
    _gh_predict,
    _parse_graph,
    _sigmoid,
    _stability_transition,
    _ts_to_days,
    _unit_recall_gain,
    anchored_long_retention,
    compute_crossing,
    compute_exam_targeted_mrr,
    compute_exam_urgency_fast,
    compute_ssp_mmc_mrr,
    dual_track_retention,
    entropy,
    resolve_fsrs6_w20,
    unknown,
)
from priors_v4 import KLI_PROFILES, load_prior_bundle, load_shipped_prior_bundle, prior_bundle_summary

_USE_SHIPPED_DEFAULT = object()

# Layer 1 Dynamic State-Space EKF-IRT hyperparameters
EKF_Q_STEP = 0.055          # Per-attempt mastery evolution variance
EKF_Q_TIME = 0.020          # Time-scaled drift variance per log(1 + dt_days)
EKF_VAR_MIN = 0.08          # Floor on posterior variance
EKF_VAR_MAX = 2.40          # Cap on posterior variance
EKF_LEARN_PASS = 0.16       # Direct skill acquisition increment on independent pass
EKF_LEARN_FAIL = 0.0        # Independent miss NEVER gets positive mastery drift
STU_PRIOR_VAR = 0.85        # Global learner intercept prior variance
STU_Q_STEP = 0.008          # Slow session-level learner momentum drift


def _predict_physics_item(kc_links, item_model, is_comp, mu_map, var_map, r_map, kli_by_kc, kli_profiles):
    """Exact 9-point Gauss-Hermite Multi-KC IRT prediction from dynamic state-space Gaussian."""
    a, b, g, s = item_model
    span = max(EPS, 1.0 - g - s)
    if not kc_links:
        return 0.5, []
    if len(kc_links) == 1:
        kc, w = kc_links[0]
        psi = kli_profiles[kli_by_kc.get(kc, "procedural_fluency")]["psi"]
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
            psi = kli_profiles[kli_by_kc.get(kc, "procedural_fluency")]["psi"]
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
        psi = kli_profiles[kli_by_kc.get(kc, "procedural_fluency")]["psi"]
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

    def __init__(self, graph, kli_by_kc, kli_profiles, encompassing_closure, reverse_encompassing, r_mrr_by_kli):
        self.graph = graph
        self.kli_by_kc = kli_by_kc
        self.kli_profiles = kli_profiles
        self.encompassing_closure = encompassing_closure
        self.reverse_encompassing = reverse_encompassing
        self.r_mrr_by_kli = r_mrr_by_kli

        # Irreducible 4 per-KC scalars + lightweight observables
        self.mu = {}
        self.var = {}
        self.s_long = {}
        self.s_short = {}
        self.prev_mu = {}
        self.t_eff = {}
        self.last_indep_days = {}
        self.interval_days = defaultdict(list)
        self.max_interval_days = defaultdict(float)
        self.kc_n = defaultdict(int)
        self.kc_ewma_fast = {}
        self.error_stage_counts = defaultdict(lambda: defaultdict(int))
        self.direct_observed = set()
        self.same_day_passes = defaultdict(int)
        self.s_long_day_start = {}
        self.lapse_streak = defaultdict(int)
        self.active_hc_error_kcs = set()
        self.hc_clear_streak = defaultdict(int)

        # Global learner causal intercept
        self.stu_mu = 0.0
        self.stu_var = STU_PRIOR_VAR

        # FIRe prior credit for unobserved encompassed prerequisites
        self.fire_prior_credit = defaultdict(float)
        self.fire_basis_refs = defaultdict(list)
        self.fire_basis_seen = defaultdict(set)

    def _prior_init(self, kc):
        kli = self.kli_by_kc.get(kc, "procedural_fluency")
        prof = self.kli_profiles[kli]
        prereq_boost = 0.0
        prereqs = [p for p, _, _, verified, _ in self.graph["prereq_in"].get(kc, ()) if verified and p in self.direct_observed]
        if prereqs:
            prereq_boost = RHO_GRAPH * (fsum(self.mu[p] - self.stu_mu for p in prereqs) / len(prereqs))
        mu0 = _clamp(prof["mu"] + self.stu_mu + prereq_boost, -5.0, 5.0)
        return mu0, prof["tau"] ** 2, BASE_S_LONG, INIT_S_SHORT

    def _ensure_kc(self, kc):
        if kc not in self.mu:
            mu0, var0, s_l0, s_s0 = self._prior_init(kc)
            self.mu[kc] = mu0
            self.prev_mu[kc] = mu0
            self.var[kc] = var0
            self.s_long[kc] = s_l0
            self.s_short[kc] = s_s0

    def _confusion_interference_dual(self, kc, at_days):
        """Return (i_enc, i_ret, conf_terms):
        - i_enc = sum w_cj * exp(-dt_nb / 2.0): transient encoding interference (forgetting acceleration)
        - i_ret = sum w_cj * R_long_j(dt_nb): active retrieval competitor strength
        - conf_terms = [(w, dt_nb), ...] for decaying-interference crossing bisection
        """
        i_enc = 0.0
        i_ret = 0.0
        conf_terms = []
        for nb, w in self.graph["confusion_neighbors"].get(kc, ()):
            if nb in self.last_indep_days:
                dt_nb = max(0.0, at_days - self.t_eff.get(nb, self.last_indep_days[nb]))
                prof_nb = self.kli_profiles[self.kli_by_kc.get(nb, "procedural_fluency")]
                r_nb = anchored_long_retention(dt_nb, self.s_long[nb], prof_nb["kappa"], prof_nb["gamma"])
                i_enc += w * exp(-dt_nb / TAU_ENC_DAYS)
                i_ret += w * r_nb
                conf_terms.append((w, dt_nb))
        return i_enc, i_ret, conf_terms

    def dominant_error_stage(self, kc):
        counts = self.error_stage_counts.get(kc)
        if not counts:
            return None
        return min(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0]

    def predict_item(self, at_days, kc_links, item_model, is_comp=False, mutate=True):
        """Strictly causal pre-outcome physics prediction from 9-pt Gauss-Hermite EKF-IRT."""
        if not kc_links:
            return 0.5, {}, {}, {}, {}, {}, {}, {}, {}, []

        pred_mu = {}
        pred_var = {}
        r_map = {}
        r_long_map = {}
        r_short_map = {}
        i_enc_map = {}
        i_ret_map = {}
        conf_terms_map = {}
        dt_raw_map = {}

        for kc, _ in kc_links:
            if mutate:
                self._ensure_kc(kc)
                mu_c, var_c, s_l, s_s = self.mu[kc], self.var[kc], self.s_long[kc], self.s_short[kc]
            elif kc in self.mu:
                mu_c, var_c, s_l, s_s = self.mu[kc], self.var[kc], self.s_long[kc], self.s_short[kc]
            else:
                mu_c, var_c, s_l, s_s = self._prior_init(kc)

            kli = self.kli_by_kc.get(kc, "procedural_fluency")
            prof = self.kli_profiles[kli]
            prev_raw = self.last_indep_days.get(kc)
            i_enc, i_ret, conf_terms = self._confusion_interference_dual(kc, at_days)
            i_enc_map[kc] = i_enc
            i_ret_map[kc] = i_ret
            conf_terms_map[kc] = conf_terms
            if prev_raw is None:
                dt_raw = 0.0
                r_mix, r_long, r_short = 1.0, 1.0, 1.0
                v_p = var_c
            else:
                dt_raw = max(0.0, at_days - prev_raw)
                dt_eff = max(0.0, at_days - self.t_eff.get(kc, prev_raw))
                r_mix, r_long, r_short = dual_track_retention(
                    dt_eff, dt_raw, s_l, s_s, prof["kappa"], prof["gamma"], i_enc
                )
                v_p = min(EKF_VAR_MAX, var_c + EKF_Q_STEP + EKF_Q_TIME * log(1.0 + dt_raw))
            pred_mu[kc] = mu_c
            pred_var[kc] = v_p
            r_map[kc] = r_mix
            r_long_map[kc] = r_long
            r_short_map[kc] = r_short
            dt_raw_map[kc] = None if prev_raw is None else dt_raw

        p_phys, jacs = _predict_physics_item(
            kc_links, item_model, is_comp, pred_mu, pred_var, r_map, self.kli_by_kc, self.kli_profiles
        )
        return p_phys, pred_var, r_map, r_long_map, r_short_map, i_enc_map, i_ret_map, conf_terms_map, dt_raw_map, jacs

    def update_independent(self, obs):
        """Apply strict causal EKF-IRT + FSRS-6/7 + FIRe 2.0 update for one independent observation."""
        at_days = obs["at_days"]
        kc_links = obs["kc_links"]
        item_model = obs["item_model"]
        y = obs["y"]
        novelty = obs["novelty"]
        is_comp = obs["is_comp"]

        p_phys, pred_var, r_map, _, _, _, _, _, dt_raw_map, jacs = self.predict_item(
            at_days, kc_links, item_model, is_comp, mutate=True
        )

        is_miss = y < 0.5 or obs.get("outcome") == "incorrect"
        is_ref_peek = bool(obs.get("reference_peek"))
        eff_dur_ms = obs.get("effective_duration_ms")
        err_stage = obs.get("error_stage")
        err_loss = ERROR_LOSS.get(err_stage, 1.0) if is_miss else 1.0
        w_conf = _confidence_weight(obs)
        w_nov = NOVELTY[novelty]
        phi_eff = w_nov * err_loss * w_conf

        # Exact rank-1 Woodbury EKF measurement update for dynamic (mu_c, var_c)
        fisher = 1.0 / max(1e-4, p_phys * (1.0 - p_phys))
        err_sig = y - p_phys
        denom_ekf = 1.0 + fsum(pred_var[kc] * j_c * j_c * fisher * phi_eff for kc, j_c in jacs)
        learn_delta = (EKF_LEARN_PASS * w_nov) if y >= 0.5 else EKF_LEARN_FAIL
        if is_ref_peek and y >= 0.5:
            learn_delta *= 0.45

        # Causal 1D EKF update of global learner ability intercept
        stu_v_p = min(1.5, self.stu_var + STU_Q_STEP)
        j_sum = fsum(j_c for _, j_c in jacs)
        stu_denom = 1.0 + stu_v_p * j_sum * j_sum * fisher * phi_eff
        stu_k = (stu_v_p * j_sum * fisher * phi_eff) / stu_denom
        self.stu_mu = _clamp(self.stu_mu + 0.55 * stu_k * err_sig, -2.6, 2.6)
        self.stu_var = max(0.06, stu_v_p / stu_denom)

        jac_map = dict(jacs)
        conf = obs.get("confidence")
        for kc, w in kc_links:
            kli = self.kli_by_kc.get(kc, "procedural_fluency")
            prof = self.kli_profiles[kli]
            dt_raw = dt_raw_map[kc]
            if dt_raw is not None:
                self.interval_days[kc].append(dt_raw)
                if dt_raw > self.max_interval_days[kc]:
                    self.max_interval_days[kc] = dt_raw

            j_c = jac_map.get(kc, 0.0)
            v_p = pred_var[kc]
            info_c = v_p * j_c * j_c * fisher * phi_eff
            k_gain = (v_p * j_c * fisher * phi_eff) / max(EPS, denom_ekf)
            self.prev_mu[kc] = self.mu[kc]
            ekf_step = (k_gain * max(0.0, err_sig)) if (is_ref_peek and y >= 0.5) else (k_gain * err_sig)
            self.mu[kc] = _clamp(self.mu[kc] + ekf_step + learn_delta * w, -5.5, 5.5)
            self.var[kc] = _clamp(v_p * (1.0 - info_c / max(EPS, denom_ekf)), EKF_VAR_MIN, EKF_VAR_MAX)

            # Continuous ln(RT) fluency modulation for declarative memory_discrimination passes
            # Too-fast (<500ms) or lucky-guess (confidence <= 0.35) passes NEVER get an ln(RT) fluency bonus
            is_too_fast = eff_dur_ms is not None and eff_dur_ms < FIRE_MIN_DURATION_MS
            is_lucky_guess = y >= 0.5 and conf is not None and 0.0 <= conf <= 0.35
            rt_mult = 1.0
            if y >= 0.5 and kli == "memory_discrimination" and eff_dur_ms is not None and eff_dur_ms > 0.0:
                if is_too_fast or is_lucky_guess:
                    rt_mult = 0.65
                else:
                    ln_rt_ratio = log(eff_dur_ms / RT_FLUENCY_REF_MS)
                    rt_mult = _clamp(exp(-0.22 * ln_rt_ratio), 0.55, 1.35)

            # Same-day guard bookkeeping: reset anchor whenever cross-day (>= 0.5d) or first obs
            if dt_raw is None or dt_raw >= 0.5:
                self.same_day_passes[kc] = 0
                self.s_long_day_start[kc] = self.s_long[kc]
            day_start_s = self.s_long_day_start.get(kc, self.s_long[kc])

            # Dual-Track FSRS-6/7 stability update with same-day guard & reference_peek attenuation
            d_tilde = _sigmoid(-(self.mu[kc] - (prof["mu"] + self.stu_mu)))
            self.s_long[kc], self.s_short[kc] = _stability_transition(
                self.s_long[kc], self.s_short[kc], dt_raw, r_map[kc], y,
                w_nov * w_conf * rt_mult, err_loss, w, ALPHA_SPACE_DEFAULT, d_tilde,
                same_day_passes=self.same_day_passes[kc],
                s_long_day_start=day_start_s,
                reference_peek=is_ref_peek,
            )
            if dt_raw is not None and dt_raw < 0.5 and y >= 0.5:
                self.same_day_passes[kc] += 1
            elif dt_raw is None:
                self.s_long_day_start[kc] = self.s_long[kc]

            self.last_indep_days[kc] = at_days
            self.t_eff[kc] = at_days
            self.direct_observed.add(kc)

            # Lightweight per-KC observables & causal misconception / lapse tracking
            self.kc_n[kc] += 1
            prev_ef = self.kc_ewma_fast.get(kc, 0.5)
            self.kc_ewma_fast[kc] = 0.45 * y + 0.55 * prev_ef
            if is_miss:
                self.lapse_streak[kc] += 1
                self.hc_clear_streak[kc] = 0
                if err_stage:
                    self.error_stage_counts[kc][err_stage] += 1
                if conf is not None and conf >= 0.8:
                    self.active_hc_error_kcs.add(kc)
            else:
                self.lapse_streak[kc] = 0
                if kc in self.active_hc_error_kcs:
                    self.hc_clear_streak[kc] += 1
                    if self.hc_clear_streak[kc] >= 2:
                        self.active_hc_error_kcs.discard(kc)

            # Bidirectional Asymmetric FIRe (1): Upward Failure Penetration along reverse encompassing closure
            if is_miss and kc in self.reverse_encompassing:
                for higher_kc, e_path in self.reverse_encompassing[kc]:
                    if higher_kc not in self.direct_observed:
                        continue
                    pen = _clamp(e_path * (1.0 - y) * err_loss * w, 0.0, 0.75)
                    if pen > 1e-5:
                        self.var[higher_kc] = _clamp(self.var[higher_kc] + 0.45 * pen, EKF_VAR_MIN, EKF_VAR_MAX)
                        self.s_long[higher_kc] = max(MIN_STABILITY_DAYS, self.s_long[higher_kc] * (1.0 - 0.35 * pen))

            # Bidirectional Asymmetric FIRe (2): Downward Credit with Speed-Gated, Too-Fast, & Lucky-Guess Blocking
            speed_gate_ms = FIRE_SPEED_GATE_MS.get(kli, 90_000.0)
            speed_blocked = eff_dur_ms is not None and (eff_dur_ms > speed_gate_ms or is_too_fast)
            if (
                y >= 1.0 - 1e-6
                and obs.get("fire_eligible_score", True)
                and not speed_blocked
                and not is_lucky_guess
                and kc in self.encompassing_closure
            ):
                gate_c = _sigmoid(2.0 * (self.mu[kc] - FIRE_THETA_GATE))
                peek_fire_mult = REFERENCE_PEEK_FIRE_MULT if is_ref_peek else 1.0
                for p, e_path in self.encompassing_closure[kc]:
                    if p not in self.kli_by_kc:
                        continue
                    # Speed-gated & misconception blocking: never clear a weak or misconception-laden prereq
                    if p in self.active_hc_error_kcs or self.lapse_streak.get(p, 0) >= 2:
                        continue
                    _, i_ret_p, _ = self._confusion_interference_dual(p, at_days)
                    if i_ret_p >= 0.40:
                        continue
                    p_prof = self.kli_profiles[self.kli_by_kc[p]]
                    th_p = self.mu.get(p, p_prof["mu"] + self.stu_mu)
                    if p in self.direct_observed and th_p < FIRE_THETA_GATE:
                        continue
                    gate = gate_c * _sigmoid(2.0 * (th_p - FIRE_THETA_GATE))
                    r_star = self.r_mrr_by_kli[self.kli_by_kc[p]]
                    if p in self.direct_observed and p in self.t_eff:
                        dt_p = max(0.0, at_days - self.t_eff[p])
                        r_p = anchored_long_retention(dt_p, self.s_long[p], p_prof["kappa"], p_prof["gamma"])
                        disc = _clamp((1.0 - r_p) / max(EPS, 1.0 - r_star), 0.0, 1.15)
                        c_fire = _clamp(e_path * gate * disc * w * peek_fire_mult, 0.0, FIRE_MAX_PATH_WEIGHT)
                        if c_fire > 1e-5:
                            d_p = _sigmoid(-(th_p - (p_prof["mu"] + self.stu_mu)))
                            ug = _unit_recall_gain(self.s_long[p], d_p, r_p, ALPHA_SPACE_DEFAULT)
                            self.s_long[p] = min(MAX_STABILITY_DAYS, self.s_long[p] * (1.0 + c_fire * ug))
                            self.t_eff[p] = self.t_eff[p] + c_fire * max(0.0, at_days - self.t_eff[p])
                    else:
                        c_prior = _clamp(e_path * gate * w * 0.5 * peek_fire_mult, 0.0, FIRE_MAX_PATH_WEIGHT)
                        if c_prior > 1e-5:
                            self.fire_prior_credit[p] = min(MAX_STABILITY_DAYS * 0.25, self.fire_prior_credit[p] + c_prior)
                            rk = (obs["fact_ref"]["id"], obs["fact_ref"]["rev"])
                            if rk not in self.fire_basis_seen[p]:
                                self.fire_basis_seen[p].add(rk)
                                self.fire_basis_refs[p].append(obs["fact_ref"])
        return p_phys


def _compute_ranked_probes(slice_data, state, observed_summary, kli_by_kc, kli_profiles, default_irt, now_days):
    """Rank candidate pool by 3-lane lexicographic priority + exact 9-pt GH MI / est_min."""
    probes = []
    for item in slice_data["candidate_pool"]:
        concepts = sorted(set(item["concept_ids"]))
        if not concepts:
            continue
        t_i = max(0.25, float(item["est_min"]))
        item_model = _clamp_item_model(item.get("item_model"), default_irt)
        a, b, g, s = item_model
        w_nov = NOVELTY.get(item.get("item_novelty"), 0.8)

        if len(concepts) == 1:
            kc = concepts[0]
            kli = kli_by_kc.get(kc, "procedural_fluency")
            prof = kli_profiles[kli]
            if kc in observed_summary:
                info = observed_summary[kc]
                mu_c, var_c, r_c = info["theta"], info["var"], info["r_curve"]
            else:
                mu_c, var_c, _, _ = state._prior_init(kc)
                r_c = 1.0
            th_eff = mu_c + prof["psi"] * log(r_c if r_c > EPS else EPS)
            std_c = sqrt(max(1e-6, var_c))
            p_nodes = [
                _clamp(g + (1.0 - g - s) * _sigmoid(a * (th_eff + std_c * GH_NODES[m] - b)), EPS, 1.0 - EPS)
                for m in range(9)
            ]
            p_bar = _clamp(fsum(GH_WEIGHTS[m] * p_nodes[m] for m in range(9)), EPS, 1.0 - EPS)
            mi_bits = max(0.0, entropy(p_bar) - fsum(GH_WEIGHTS[m] * entropy(p_nodes[m]) for m in range(9)))
        else:
            raw_crit = item.get("criteria")
            if isinstance(raw_crit, list) and raw_crit:
                links_map = {}
                for link in raw_crit:
                    kc_id = link.get("kc_id")
                    if kc_id in concepts:
                        links_map[kc_id] = max(links_map.get(kc_id, 0.0), float(link.get("weight", 1.0)))
                w_tot = fsum(links_map.values()) or 1.0
                kc_links = [(kc, links_map.get(kc, 0.0) / w_tot) for kc in concepts if links_map.get(kc, 0.0) > 0.0]
                if not kc_links:
                    kc_links = [(kc, 1.0 / len(concepts)) for kc in concepts]
            else:
                kc_links = [(kc, 1.0 / len(concepts)) for kc in concepts]
            p_phys, pred_var, _, _, _, _, _, _, _, jacs = state.predict_item(
                now_days, kc_links, item_model, is_comp=False, mutate=False
            )
            fisher = 1.0 / max(1e-4, p_phys * (1.0 - p_phys))
            denom = 1.0 + fsum(pred_var[kc] * j_c * j_c * fisher * w_nov for kc, j_c in jacs)
            mi_bits = max(0.0, log(max(1.0, denom)) / (2.0 * log(2.0)))

        mi_per_min = mi_bits / t_i
        is_due_urgent = any(
            kc in observed_summary and (
                observed_summary[kc]["r_long"] < observed_summary[kc]["r_mrr"]
                or observed_summary[kc]["exam_urgency"] > 0.0
            )
            for kc in concepts
        )
        any_unknown = any(kc not in observed_summary for kc in concepts)
        is_high_unc = any_unknown or any(observed_summary[kc]["var"] > TAU_PROBE_SQ for kc in concepts)

        if is_due_urgent:
            lane, lane_rank, reason_code = "due_urgent", 0, "due-or-exam-urgent"
        elif is_high_unc:
            lane, lane_rank = "high_uncertainty", 1
            reason_code = "probe-unknown" if any_unknown else "reduce-uncertainty"
        else:
            lane, lane_rank, reason_code = "fire_maintenance", 2, "fire-maintenance"

        probes.append((
            lane_rank, -mi_per_min, t_i, item["ref"],
            {
                "ref": item["ref"],
                "concept_ids": concepts,
                "mi_bits": round(mi_bits, 6),
                "mi_per_min": round(mi_per_min, 6),
                "est_min": t_i,
                "lane": lane,
                "reason_code": reason_code,
            },
        ))

    probes.sort(key=lambda row: (row[0], row[1], row[2], row[3]))
    ranked_probes = [row[4] for row in probes]
    ranked_candidates = [
        {
            "ref": p["ref"],
            "est_min": p["est_min"],
            "info_gain": p["mi_per_min"],
            "reason_code": p["reason_code"],
        }
        for p in ranked_probes
    ]
    return ranked_probes, ranked_candidates


def derive(slice_data, prior_bundle_path=_USE_SHIPPED_DEFAULT, expected_prior_version=None, method_version="cognition@6.1"):
    """Derive learner/cognition@6.1 (and @6) tristate beliefs_v2 and V1-compatible state_vector."""
    ts_cache = {}
    now_days = _ts_to_days(slice_data["as_of_at"], ts_cache)
    if prior_bundle_path is _USE_SHIPPED_DEFAULT:
        loaded_prior = load_shipped_prior_bundle()
    else:
        loaded_prior = load_prior_bundle(prior_bundle_path, expected_prior_version)
    raw_kli_profiles = loaded_prior["kli_profiles"]
    # Apply FSRS-6 discipline-specific power-law decay exponent w_20 per KLI profile
    kli_profiles = {
        kli: {**raw_kli_profiles[kli], "gamma": resolve_fsrs6_w20(kli, raw_kli_profiles[kli]["gamma"])}
        for kli in KLI_PROFILES
    }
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

    raw_horizon = (slice_data.get("constraints") or {}).get("exam_horizon_days")
    exam_horizon = (
        float(raw_horizon)
        if type(raw_horizon) in (int, float) and isfinite(raw_horizon) and raw_horizon > 0.0
        else None
    )

    r_mrr_by_kli = {
        kli: compute_exam_targeted_mrr(
            compute_ssp_mmc_mrr(kli_profiles[kli]["kappa"], kli_profiles[kli]["gamma"], ALPHA_SPACE_DEFAULT, *KLI_COSTS[kli]),
            exam_horizon,
        )
        for kli in KLI_PROFILES
    }
    encompassing = _build_encompassing_closure(slice_data, cyclic_nodes)
    reverse_encompassing = _build_reverse_encompassing_closure(encompassing)
    state = CausalCognitiveState(graph, kli_by_kc, kli_profiles, encompassing, reverse_encompassing, r_mrr_by_kli)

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
        p_phys, pred_var, r_map, r_long_map, r_short_map, i_enc_map, i_ret_map, conf_terms_map, dt_raw_map, _ = state.predict_item(
            now_days, [(kc, 1.0)], default_irt, is_comp=False, mutate=False
        )
        dt_raw = 0.0 if dt_raw_map.get(kc) is None else dt_raw_map[kc]
        dt_eff = max(0.0, now_days - state.t_eff.get(kc, state.last_indep_days[kc]))
        r_c = r_map[kc]
        r_long = r_long_map[kc]
        r_short = r_short_map[kc]
        i_enc = i_enc_map[kc]
        i_ret = i_ret_map[kc]
        conf_terms = conf_terms_map[kc]

        std = sqrt(max(1e-6, pred_var[kc]))
        th_eff = state.mu[kc] + prof["psi"] * log(r_c if r_c > EPS else EPS)
        prob_now, interval_now = _gh_predict(th_eff, std, *default_irt)
        prob_now = _clamp(prob_now, 1e-4, 1.0 - 1e-4)
        low_now = min(interval_now[0], prob_now)
        high_now = max(interval_now[1], prob_now)

        crossing = compute_crossing(
            now_days, dt_eff, dt_raw, state.s_long[kc], state.s_short[kc],
            prof["kappa"], prof["gamma"], i_enc, r_mrr_by_kli[kli], conf_terms=conf_terms,
        )
        d_tilde = _sigmoid(-(state.mu[kc] - (prof["mu"] + state.stu_mu)))
        exam_urgency = (
            compute_exam_urgency_fast(
                exam_horizon, state.s_long[kc], prof["kappa"], prof["gamma"],
                elapsed_days=dt_eff, alpha_space=ALPHA_SPACE_DEFAULT, d_tilde=d_tilde,
            )
            if exam_horizon is not None
            else 0.0
        )
        n_indep = int(state.kc_n[kc])
        max_iv = float(state.max_interval_days[kc])
        ewma_fast = float(state.kc_ewma_fast.get(kc, 0.5))
        cramming_risk = bool(n_indep >= 2 and max_iv < 1.0 and state.s_long[kc] < 2.0 and ewma_fast >= 0.75)

        observed_summary[kc] = {
            "theta": state.mu[kc],
            "var": pred_var[kc],
            "r_curve": r_c,
            "r_long": r_long,
            "r_short": r_short,
            "i_enc": i_enc,
            "i_ret": i_ret,
            "probability": prob_now,
            "interval": (low_now, high_now),
            "stability_days": state.s_long[kc],
            "r_mrr": r_mrr_by_kli[kli],
            "crossing_at": crossing,
            "n_indep": n_indep,
            "max_interval_days": max_iv,
            "cramming_risk": cramming_risk,
            "exam_urgency": exam_urgency,
            "dominant_error_stage": state.dominant_error_stage(kc),
        }

    n_eff = len(clean_indep_obs)
    fit_status = "intercept_adapted" if n_eff >= 8 else "prior_locked"
    param_fit_payload = {
        "fit_status": fit_status,
        "effective_evidence": float(n_eff),
        "parameter_bounds": {"ekf_q_step": [0.01, 0.25], "stu_mu": [-2.6, 2.6]},
        "regularization_strength": 1.0,
    }

    beliefs_v2 = []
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
            control_state = {
                "mu": round(info["theta"], 6),
                "var": round(info["var"], 6),
                "sigma2": round(info["var"], 6),
                "mu_dot": round(state.mu[kc] - state.prev_mu.get(kc, state.mu[kc]), 6),
                "s_long": round(state.s_long[kc], 6),
                "s_short": round(state.s_short[kc], 6),
                "r_long": round(info["r_long"], 6),
                "r_short": round(info["r_short"], 6),
                "r_mrr": round(info["r_mrr"], 6),
                "i_enc": round(info["i_enc"], 6),
                "i_ret": round(info["i_ret"], 6),
                "n_indep": info["n_indep"],
                "max_interval_days": round(info["max_interval_days"], 6),
                "cramming_risk": info["cramming_risk"],
                "exam_urgency": round(info["exam_urgency"], 6),
                **({"dominant_error_stage": info["dominant_error_stage"]} if info["dominant_error_stage"] else {}),
                **({"crossing_at": info["crossing_at"]} if info["crossing_at"] is not None else {}),
            }
            belief = {
                **common,
                "state": "observed",
                "probability": round(info["probability"], 6),
                "interval": [round(info["interval"][0], 6), round(info["interval"][1], 6)],
                "stability_days": round(info["stability_days"], 6),
                "r_now": round(info["r_curve"], 6),
                "evidence_refs": ev_refs,
                "attribution": [{"criterion_id": o["criterion_id"], "responsibility": round(1.0 / len(o["kc_links"]), 6)} for o in obs_by_kc[kc]],
                "control_state": control_state,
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

        # Uncertainty-gated env_policy (n_indep >= 2 and var <= 0.65 gate)
        study_stage = meta.get("study_stage")
        is_obs = belief["state"] == "observed"
        info = observed_summary[kc] if is_obs else None
        is_gated = bool(is_obs and info["n_indep"] >= 2 and info["var"] <= TAU_PROBE_SQ)
        has_hc_err = bool(extracted["high_conf_errors_by_kc"].get(kc))
        has_assist = bool(extracted["assisted_by_kc"].get(kc))

        if study_stage in ("not_started", "excluded"):
            local_scale = "blank"
        elif is_gated:
            if belief["probability"] >= 0.80 and info["r_long"] >= info["r_mrr"] * 0.95:
                local_scale = "collapsed"
            elif info["theta"] >= 0.40 and info["r_long"] < info["r_mrr"] * 1.05:
                local_scale = "rethickening"
            else:
                local_scale = "expanded"
        else:
            local_scale = "expanded"

        if has_hc_err:
            micro_response = "counterexample"
        elif is_gated and belief["probability"] >= 0.80:
            micro_response = "silent"
        elif has_assist or (is_gated and belief["probability"] < 0.55):
            micro_response = "hint"
        else:
            micro_response = "fast_lane"

        # 4-Quadrant Non-Drilling env_policy + Dual-Phase Interference
        is_cramming_quadrant = bool(
            is_obs and (info["cramming_risk"] or (info["theta"] < 0.2 and info["r_short"] >= 0.75 and info["r_long"] < info["r_mrr"]))
        )
        # Dual-phase interference: stagger/space during encoding (i_enc >= 0.25 while r_long low); contrast_pair during retrieval (i_ret >= 0.40 & r_long stable)
        retrieval_contrast = bool(is_obs and ((info["i_ret"] >= 0.40 and info["r_long"] >= info["r_mrr"] * 0.80) or (info["i_enc"] >= 0.25 and info["r_long"] >= info["r_mrr"])))
        env_policy = {
            "knowledge_form": KNOWLEDGE_FORMS[kli],
            "local_scale": local_scale,
            "micro_response": micro_response,
            "interleave_mode": "contrast_pair" if retrieval_contrast else "neutral",
        }
        if is_obs:
            if info["r_long"] < info["r_mrr"] and info["theta"] >= 0.2:
                env_policy["explanation_depth"] = "retrieval_cue"
            elif info["i_enc"] >= 0.25 or info["i_ret"] >= 0.4:
                env_policy["explanation_depth"] = "minimal_contrast"
            elif info["theta"] < -0.2 and info["var"] <= TAU_PROBE_SQ:
                env_policy["explanation_depth"] = "full_derivation"

        if not is_gated:
            env_policy["action"] = "neutral_probe"
        elif has_hc_err:
            env_policy["action"] = "counterexample"
        elif belief["probability"] >= 0.80 and info["r_long"] >= info["r_mrr"] * 0.95:
            env_policy["action"] = "silent"
        elif info["r_long"] < info["r_mrr"] and info["theta"] >= 0.2:
            env_policy["action"] = "retrieval_cue"
        elif is_cramming_quadrant or info["i_enc"] >= 0.25 or info["i_ret"] >= 0.4:
            env_policy["action"] = "representation_shift"
            if is_cramming_quadrant:
                env_policy["representation_shift"] = True
        elif info["theta"] < -0.2:
            env_policy["action"] = "micro_etude"
        else:
            env_policy["action"] = "neutral_probe"

        belief["env_policy"] = env_policy
        beliefs_v2.append(belief)

    axis_indep_obs = defaultdict(list)
    kc_axis_counts = defaultdict(int)
    for obs in clean_indep_obs:
        for kc, _ in obs["kc_links"]:
            if kc not in observed_kcs:
                continue
            key = (kc, *obs["axes"], obs["novelty"])
            if key not in axis_indep_obs:
                kc_axis_counts[kc] += 1
            axis_indep_obs[key].append(obs)

    belief_by_kc = {b["kc_id"]: b for b in beliefs_v2}
    state_vector = []
    for key in sorted(extracted["axis_events_seen"].keys(), key=lambda k: tuple(part or "" for part in k)):
        kc, rep, ctx, method, novelty = key
        axis_obs = axis_indep_obs.get(key)
        belief = belief_by_kc.get(kc)
        if kc in observed_kcs and axis_obs:
            info = observed_summary[kc]
            known_refs = []
            seen_known_refs = set()
            for o in sorted(axis_obs, key=lambda item: (item["at_days"], item["ev_ref"])):
                ev_ref = o["ev_ref"]
                if ev_ref not in seen_known_refs:
                    seen_known_refs.add(ev_ref)
                    known_refs.append({"ref": ev_ref[0], "rev": ev_ref[1]})
            eff_ev = fsum(NOVELTY[o["novelty"]] for o in axis_obs)
            last_axis_days = max(o["at_days"] for o in axis_obs)
            p_axis = info["probability"]
            r_axis = info["r_curve"]
            low_axis, high_axis = info["interval"]
            if kc_axis_counts[kc] > 1:
                # Conservative cross-axis partial pooling (tau_axis = 0.45) + axis-specific elapsed decay
                prof = kli_profiles[kli_by_kc[kc]]
                a0, b0, g0, s0 = default_irt
                prec = 1.0 / (0.45 * 0.45)
                grad = 0.0
                hess = prec
                for o in axis_obs:
                    a_o, b_o, g_o, s_o = o["item_model"]
                    sp_o = max(EPS, 1.0 - g_o - s_o)
                    p_raw = _sigmoid(a_o * (info["theta"] - b_o))
                    p_o = _clamp(g_o + sp_o * p_raw, 1e-4, 1.0 - 1e-4)
                    dp = sp_o * a_o * p_raw * (1.0 - p_raw)
                    w_o = NOVELTY[o["novelty"]]
                    grad += w_o * (o["y"] - p_o) * dp / max(1e-4, p_o * (1.0 - p_o))
                    hess += w_o * (dp * dp) / max(1e-4, p_o * (1.0 - p_o))
                delta_axis = _clamp(grad / max(EPS, hess), -2.5, 2.5)
                th_axis = _clamp(info["theta"] + delta_axis, -5.5, 5.5)
                std_axis = sqrt(max(1e-6, info["var"] + (1.0 / max(EPS, hess)) * 0.25))
                dt_axis = max(0.0, now_days - last_axis_days)
                r_axis_curve, _, _ = dual_track_retention(
                    dt_axis, dt_axis, info["stability_days"], state.s_short[kc], prof["kappa"], prof["gamma"], info["i_enc"]
                )
                th_eff_axis = th_axis + prof["psi"] * log(r_axis_curve if r_axis_curve > EPS else EPS)
                p_axis, (low_a, high_a) = _gh_predict(th_eff_axis, std_axis, a0, b0, g0, s0)
                p_axis = _clamp(p_axis, 1e-4, 1.0 - 1e-4)
                r_axis = p_axis
                low_axis = min(low_a, p_axis)
                high_axis = max(high_a, p_axis)
            state_vector.append({
                "concept_id": kc, "representation": rep, "context": ctx, "method": method, "item_novelty": novelty,
                "evidence_refs": known_refs,
                "state": "known",
                "mastery_prob": round(p_axis, 6),
                "r_now": round(r_axis, 6),
                "last_at": _days_to_iso(last_axis_days),
                "interval_days": list(state.interval_days[kc]),
                "stability_days": round(info["stability_days"], 6),
                "difficulty": round(_clamp(1.0 - p_axis, 0.0, 1.0), 6),
                "effective_evidence": round(eff_ev, 6),
                "uncertainty": {"kind": "interval", "low": round(low_axis, 6), "high": round(high_axis, 6)},
                **({"crossing_at": info["crossing_at"]} if info["crossing_at"] is not None else {}),
            })
        else:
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
                "concept_id": kc, "representation": rep, "context": ctx, "method": method, "item_novelty": novelty,
                "evidence_refs": refs, "state": "unknown", "uncertainty": unknown(reason),
            })

    ranked_probes, ranked_candidates = _compute_ranked_probes(
        slice_data, state, observed_summary, kli_by_kc, kli_profiles, default_irt, now_days
    )

    # Zero-magic-number stopping rule over eligible observed KCs
    eligible_observed = [
        kc for kc in all_kcs
        if kc in observed_summary
        and kc not in cyclic_nodes
        and graph["nodes_meta"].get(kc, {}).get("study_stage") not in ("not_started", "excluded")
    ]
    due_count = sum(1 for kc in eligible_observed if observed_summary[kc]["r_long"] < observed_summary[kc]["r_mrr"])
    high_unc_count = sum(
        1 for kc in eligible_observed
        if observed_summary[kc]["var"] > TAU_PROBE_SQ or observed_summary[kc]["n_indep"] < 2
    )
    exam_urgent_count = sum(1 for kc in eligible_observed if observed_summary[kc]["exam_urgency"] > 0.0)
    # Fatigue / rush early-stop detection over recent session observations (<= 30 min)
    recent_session_obs = [o for o in clean_indep_obs if now_days - o["at_days"] <= (30.0 / 1440.0)]
    fatigue_early_stop = False
    if len(recent_session_obs) >= 3:
        tail3 = recent_session_obs[-3:]
        rush_wrong = all(
            o["y"] < 0.5 and o.get("effective_duration_ms") is not None and o["effective_duration_ms"] <= 1_200.0
            for o in tail3
        )
        if rush_wrong:
            fatigue_early_stop = True
        elif len(recent_session_obs) >= 4:
            rt_obs = [o for o in recent_session_obs[-6:] if o.get("effective_duration_ms") is not None and o["effective_duration_ms"] > 0.0]
            if len(rt_obs) >= 4:
                mid = len(rt_obs) // 2
                early_rt = fsum(o["effective_duration_ms"] for o in rt_obs[:mid]) / mid
                late_rt = fsum(o["effective_duration_ms"] for o in rt_obs[mid:]) / (len(rt_obs) - mid)
                late_misses = sum(1 for o in rt_obs[mid:] if o["y"] < 0.5)
                if late_misses >= 2 and early_rt > 0.0 and late_rt >= 1.8 * early_rt:
                    fatigue_early_stop = True

    stop_recommended = bool(eligible_observed and ((due_count == 0 and high_unc_count == 0 and exam_urgent_count == 0) or fatigue_early_stop))
    if not eligible_observed:
        stop_reason = "no_observed_kcs"
    elif fatigue_early_stop:
        stop_reason = "fatigue_early_stop"
    elif stop_recommended:
        stop_reason = "all_clear"
    elif exam_urgent_count > 0:
        stop_reason = "exam_urgent"
    elif due_count > 0:
        stop_reason = "due_for_review"
    else:
        stop_reason = "high_uncertainty"
    stopping_signal = {
        "stop_recommended": stop_recommended,
        "reason": stop_reason,
        "due_count": due_count,
        "high_uncertainty_count": high_unc_count,
        "exam_urgent_count": exam_urgent_count,
    }

    # Unified anomaly detection: high-confidence-error, lucky-guess-check, concept-graph-cycle
    anomalies = []
    for stage, sources in sorted(extracted["anomalies_by_stage"].items(), key=lambda pair: pair[0] or ""):
        sig = {
            "type": "high-confidence-error",
            "refs": sorted({ref for ref, _ in sources}),
            "evidence_refs": [{"ref": ref, "rev": rev} for ref, rev in sorted(sources)],
        }
        if stage:
            sig["error_stage"] = stage
        anomalies.append(sig)
    if extracted["lucky_guess_refs"]:
        lg_sources = sorted(extracted["lucky_guess_refs"])
        anomalies.append({
            "type": "lucky-guess-check",
            "refs": sorted({ref for ref, _ in lg_sources}),
            "evidence_refs": [{"ref": ref, "rev": rev} for ref, rev in lg_sources],
        })
    if cyclic_nodes:
        anomalies.append({
            "type": "concept-graph-cycle",
            "refs": graph["cyclic_edge_refs"] or sorted(cyclic_nodes),
        })

    has_known = any(r["state"] == "known" for r in state_vector) and bool(observed_kcs)
    result = {
        "method_version": method_version,
        "state": "known" if has_known else "unknown",
        "state_vector": state_vector,
        "uncertainty": state_vector[0]["uncertainty"] if len(state_vector) == 1 else unknown("multiple-dimensions" if state_vector else "missing-independent-scored-evidence"),
        "ranked_candidates": ranked_candidates,
        "anomalies": anomalies,
        "beliefs_v2": beliefs_v2,
        "prior_bundle": prior_bundle_summary(loaded_prior),
        "stu_mu": round(state.stu_mu, 6),
        "ranked_probes": ranked_probes,
        "stopping_signal": stopping_signal,
    }
    if len(state_vector) == 1 and state_vector[0]["state"] == "known":
        result["r_now"] = state_vector[0]["r_now"]
        if "crossing_at" in state_vector[0]:
            result["crossing_at"] = state_vector[0]["crossing_at"]
    return result
