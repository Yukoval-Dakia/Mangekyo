"""Pure stdlib long-horizon MPC sandbox, risk radius, and hierarchical bandit (faculty/long-horizon-mpc@1)."""
from datetime import datetime, timedelta, timezone
from math import exp, isfinite, sqrt
import random

METHOD_VERSION = "faculty/long-horizon-mpc@1"
_MAX_SAFE_INT = 2**53 - 1
_MIN_CAPACITY_DAYS = 5
_MIN_BANDIT_SAMPLES = 3.0
_MIN_SPACING_DAYS = 10  # first study -> 72h (3d) -> 7d transfer minimum
_DRIFT_PROB_THRESHOLD = 0.65
_GAP_DRIFT_PROB_THRESHOLD = 0.78
_GAP_DRIFT_DAYS = 4
_PPR_ALPHA = 0.85
_PPR_ITERS = 25
_SIM_ROLLOUTS = 128

_SLOTS = ("morning", "afternoon", "evening", "late_night")
_BELIEF_STATES = ("observed", "prior_belief", "unknown")
_TRIAGE_TIERS = ("core", "focus", "capped", "parked")
_EDGE_KINDS = ("prereq_of", "encompasses", "confusable", "related_to", "targets_concept")
_ACTION_KINDS = (
    "micro_practice",
    "counterexample_card",
    "minefield_block",
    "targeted_lesson",
    "deep_inquiry",
    "wait",
)
_FEEDBACK_KINDS = ("accept", "dismiss", "undo", "neutral")
_TOMBSTONE_REASONS = ("dismiss", "undo", "refusal")


def _clamp(value, low, high):
    return low if value < low else high if value > high else value


def _round4(value):
    return round(float(value), 4)


def _is_nonempty_str(value):
    return isinstance(value, str) and len(value.strip()) > 0


def _is_int(value, lo, hi):
    return type(value) is int and lo <= value <= hi


def _is_num(value, lo, hi):
    return type(value) in (int, float) and isfinite(value) and lo <= value <= hi


def _parse_utc(value):
    if not isinstance(value, str) or not value.endswith("Z"):
        raise ValueError("expected UTC timestamp")
    return datetime.fromisoformat(value[:-1] + "+00:00").astimezone(timezone.utc)


def _valid_utc(value):
    try:
        _parse_utc(value)
        return True
    except ValueError:
        return False


def _valid_rolling_load(raw):
    if not isinstance(raw, dict):
        return False
    req = {"days", "inactive_days", "declared_weekly_hours", "compressed"}
    if raw.keys() != req:
        return False
    days = raw["days"]
    if not isinstance(days, list) or len(days) > 60:
        return False
    if not _is_int(raw["inactive_days"], 0, 3650):
        return False
    dwh = raw["declared_weekly_hours"]
    if dwh is not None and not _is_num(dwh, 0.5, 80.0):
        return False
    if type(raw["compressed"]) is not bool:
        return False
    day_req = {
        "day", "active_minutes", "completed_items", "total_items",
        "skipped_items", "help_events", "late_night", "empty_session",
    }
    seen_days = set()
    for row in days:
        if not isinstance(row, dict):
            return False
        extra = row.keys() - day_req
        if not day_req.issubset(row.keys()) or extra - {"time_slot"}:
            return False
        if not _is_nonempty_str(row["day"]) or row["day"] in seen_days:
            return False
        seen_days.add(row["day"])
        if not _is_num(row["active_minutes"], 0.0, 1440.0):
            return False
        if not _is_int(row["total_items"], 0, 10000):
            return False
        if not _is_int(row["completed_items"], 0, row["total_items"]):
            return False
        if not _is_int(row["skipped_items"], 0, row["total_items"]):
            return False
        if row["completed_items"] + row["skipped_items"] > row["total_items"]:
            return False
        if not _is_int(row["help_events"], 0, 10000):
            return False
        if type(row["late_night"]) is not bool or type(row["empty_session"]) is not bool:
            return False
        if "time_slot" in row and row["time_slot"] is not None and row["time_slot"] not in _SLOTS:
            return False
    return True


def _valid_goals(goals):
    if not isinstance(goals, list) or len(goals) > 16:
        return False
    req = {"goal_id", "title", "deadline_at", "target_mastery", "concept_ids", "priority_weight"}
    seen = set()
    for g in goals:
        if not isinstance(g, dict):
            return False
        if not req.issubset(g.keys()) or (g.keys() - req) - {"exam_added_or_tightened"}:
            return False
        if not _is_nonempty_str(g["goal_id"]) or g["goal_id"] in seen or not _is_nonempty_str(g["title"]):
            return False
        seen.add(g["goal_id"])
        if g["deadline_at"] is not None and not _valid_utc(g["deadline_at"]):
            return False
        if not _is_num(g["target_mastery"], 0.05, 1.0) or not _is_num(g["priority_weight"], 0.01, 10.0):
            return False
        cids = g["concept_ids"]
        if not isinstance(cids, list) or len(cids) > 128 or not all(_is_nonempty_str(c) for c in cids):
            return False
        if "exam_added_or_tightened" in g and type(g["exam_added_or_tightened"]) is not bool:
            return False
    return True


def _valid_concepts(concepts):
    if not isinstance(concepts, list) or len(concepts) > 256:
        return False
    req = {
        "concept_id", "scope_id", "belief_state", "mastery_prob", "stability_days",
        "retrievability", "exam_weight", "est_first_study_hours", "fire_compression_factor",
        "variant_count", "has_minefield_block", "unverified_external_notes",
        "stubborn_error_count", "triage_tier", "campaign_enter_days",
    }
    seen = set()
    for c in concepts:
        if not isinstance(c, dict) or c.keys() != req:
            return False
        cid = c["concept_id"]
        if not _is_nonempty_str(cid) or cid in seen or not _is_nonempty_str(c["scope_id"]):
            return False
        seen.add(cid)
        state = c["belief_state"]
        if state not in _BELIEF_STATES:
            return False
        mp = c["mastery_prob"]
        if state == "unknown" and mp is not None:
            return False
        if state != "unknown" and mp is None:
            return False
        if mp is not None and not _is_num(mp, 0.0, 1.0):
            return False
        if c["stability_days"] is not None and not _is_num(c["stability_days"], 0.1, 3650.0):
            return False
        if c["retrievability"] is not None and not _is_num(c["retrievability"], 0.0, 1.0):
            return False
        if not _is_num(c["exam_weight"], 0.0, 10.0):
            return False
        if not _is_num(c["est_first_study_hours"], 0.1, 40.0):
            return False
        if not _is_num(c["fire_compression_factor"], 0.25, 1.0):
            return False
        if not _is_int(c["variant_count"], 0, 10000) or type(c["has_minefield_block"]) is not bool:
            return False
        if not _is_int(c["unverified_external_notes"], 0, 10000):
            return False
        if not _is_int(c["stubborn_error_count"], 0, 10000):
            return False
        if c["triage_tier"] not in _TRIAGE_TIERS:
            return False
        enter = c["campaign_enter_days"]
        if enter is not None and not _is_int(enter, 0, 90):
            return False
    return True


def _valid_edges(edges):
    if not isinstance(edges, list) or len(edges) > 1024:
        return False
    req = {"from_id", "to_id", "kind", "weight"}
    for e in edges:
        if not isinstance(e, dict) or e.keys() != req:
            return False
        if not _is_nonempty_str(e["from_id"]) or not _is_nonempty_str(e["to_id"]):
            return False
        if e["kind"] not in _EDGE_KINDS or not _is_num(e["weight"], 0.01, 1.0):
            return False
    return True


def _valid_bandit_inputs(candidates, observations, tombstones):
    if not isinstance(candidates, list) or len(candidates) > 32:
        return False
    if not isinstance(observations, list) or len(observations) > 256:
        return False
    if not isinstance(tombstones, list) or len(tombstones) > 256:
        return False
    c_req = {
        "candidate_id", "action_kind", "target_id", "intent_key",
        "context_bucket", "cost_minutes", "intrusion_cost",
    }
    seen = set()
    for c in candidates:
        if not isinstance(c, dict) or c.keys() != c_req:
            return False
        cid = c["candidate_id"]
        if not _is_nonempty_str(cid) or cid in seen or c["action_kind"] not in _ACTION_KINDS:
            return False
        seen.add(cid)
        if not all(_is_nonempty_str(c[k]) for k in ("target_id", "intent_key", "context_bucket")):
            return False
        if not _is_num(c["cost_minutes"], 0.0, 180.0) or not _is_num(c["intrusion_cost"], 0.0, 1.0):
            return False
    o_req = {
        "action_kind", "target_id", "intent_key", "context_bucket",
        "lift_delta", "feedback", "cost_minutes", "age_days",
    }
    for o in observations:
        if not isinstance(o, dict) or o.keys() != o_req:
            return False
        if o["action_kind"] not in _ACTION_KINDS or o["feedback"] not in _FEEDBACK_KINDS:
            return False
        if not all(_is_nonempty_str(o[k]) for k in ("target_id", "intent_key", "context_bucket")):
            return False
        if o["lift_delta"] is not None and not _is_num(o["lift_delta"], -1.0, 1.0):
            return False
        if not _is_num(o["cost_minutes"], 0.0, 180.0) or not _is_num(o["age_days"], 0.0, 3650.0):
            return False
    t_req = {"tombstone_key", "action_kind", "target_id", "intent_key", "reason"}
    for t in tombstones:
        if not isinstance(t, dict) or t.keys() != t_req:
            return False
        if t["action_kind"] not in (*_ACTION_KINDS, "*") or t["reason"] not in _TOMBSTONE_REASONS:
            return False
        if not all(_is_nonempty_str(t[k]) for k in ("tombstone_key", "target_id", "intent_key")):
            return False
    return True


def is_long_horizon_input(value):
    if not isinstance(value, dict):
        return False
    req = {
        "as_of", "seed", "horizon_weeks", "rolling_load", "goals",
        "concepts", "edges", "bandit_candidates", "bandit_observations", "tombstones",
    }
    if value.keys() != req:
        return False
    if not _valid_utc(value["as_of"]) or not _is_int(value["seed"], 0, _MAX_SAFE_INT):
        return False
    if not _is_int(value["horizon_weeks"], 1, 12):
        return False
    return (
        _valid_rolling_load(value["rolling_load"])
        and _valid_goals(value["goals"])
        and _valid_concepts(value["concepts"])
        and _valid_edges(value["edges"])
        and _valid_bandit_inputs(
            value["bandit_candidates"], value["bandit_observations"], value["tombstones"]
        )
    )


def _day_effective_yield(row):
    total = row["total_items"]
    comp_rate = (row["completed_items"] / total) if total > 0 else 0.70
    skip_rate = (row["skipped_items"] / total) if total > 0 else 0.0
    friction = min(0.45, 0.25 * skip_rate + 0.05 * row["help_events"])
    late_pen = 0.20 if row["late_night"] else 0.0
    empty_pen = 0.35 if row["empty_session"] else 0.0
    return _clamp(0.45 + 0.55 * comp_rate - friction - late_pen - empty_pen, 0.25, 1.0)


def _derive_l1_capacity(rolling_load, horizon_weeks):
    days = sorted(rolling_load["days"], key=lambda r: r["day"])
    inactive_days = rolling_load["inactive_days"]
    declared = rolling_load["declared_weekly_hours"]
    compressed = rolling_load["compressed"]

    active_rows = [r for r in days if r["active_minutes"] > 0 or r["total_items"] > 0]
    observed_days = len(active_rows)

    slot_stats = {s: [] for s in _SLOTS}
    yields = []
    eff_mins = []
    raw_mins = []
    for row in active_rows:
        y = _day_effective_yield(row)
        em = row["active_minutes"] * y
        yields.append(y)
        eff_mins.append(em)
        raw_mins.append(row["active_minutes"])
        slot = row.get("time_slot") or ("late_night" if row["late_night"] else "evening")
        slot_stats[slot].append((y, row["active_minutes"]))

    slot_bandwidth = []
    for slot in _SLOTS:
        entries = slot_stats[slot]
        if len(entries) >= 2:
            mean_y = sum(e[0] for e in entries) / len(entries)
            mean_m = sum(e[1] for e in entries) / len(entries)
            slot_bandwidth.append({
                "slot": slot,
                "status": "observed",
                "sample_days": len(entries),
                "effective_yield": _round4(mean_y),
                "mean_minutes": _round4(mean_m),
            })
        else:
            slot_bandwidth.append({
                "slot": slot,
                "status": "unknown",
                "sample_days": len(entries),
                "effective_yield": None,
                "mean_minutes": None,
            })

    prior_lambda = 0.085
    if observed_days < _MIN_CAPACITY_DAYS:
        curve = [_round4(exp(-prior_lambda * d)) for d in range(7)]
        base_low = 0.35 * declared if declared is not None else 2.0
        base_high = 1.15 * declared if declared is not None else 10.0
        base_med = 0.70 * declared if declared is not None else 5.5
        weekly = []
        for w in range(1, horizon_weeks + 1):
            ramp = 0.65 if (inactive_days >= 4 and w == 1) else 0.85 if (inactive_days >= 4 and w == 2) else 1.0
            spread = 1.0 + 0.06 * (w - 1)
            lo = max(0.5, base_low * ramp / spread)
            med = max(lo, base_med * ramp)
            hi = max(med + 0.5, base_high * ramp * spread)
            weekly.append({
                "week_index": w,
                "low": _round4(lo),
                "median": _round4(med),
                "high": _round4(hi),
                "ramp_factor": _round4(ramp),
            })
        return {
            "status": "unknown",
            "reason": "insufficient_history",
            "observed_active_days": observed_days,
            "fatigue_decay_lambda": _round4(prior_lambda),
            "fatigue_decay_curve": curve,
            "slot_bandwidth": slot_bandwidth,
            "weekly_hours": weekly,
        }

    sorted_raw = sorted(raw_mins)
    med_raw = sorted_raw[len(sorted_raw) // 2]
    high_thresh = max(45.0, 1.25 * med_raw)
    fresh_y, streak_y = [], []
    streak = 0
    for row, y in zip(active_rows, yields):
        is_high = row["active_minutes"] >= high_thresh or row["late_night"]
        if streak >= 2:
            streak_y.append(y)
        else:
            fresh_y.append(y)
        streak = (streak + 1) if is_high else 0

    if fresh_y and streak_y:
        f_mean = max(0.25, sum(fresh_y) / len(fresh_y))
        s_mean = sum(streak_y) / len(streak_y)
        emp_drop = _clamp((f_mean - s_mean) / f_mean, 0.01, 0.55)
        emp_lambda = emp_drop / 2.0
        w_emp = len(streak_y) / (len(streak_y) + 6.0)
        decay_lambda = _clamp(w_emp * emp_lambda + (1.0 - w_emp) * prior_lambda, 0.02, 0.35)
    else:
        decay_lambda = prior_lambda

    curve = [_round4(exp(-decay_lambda * d)) for d in range(7)]
    span_days = max(observed_days, len(days), 7)
    active_freq = _clamp(observed_days / span_days, 0.2, 1.0)
    mean_eff_min = sum(eff_mins) / observed_days
    var_eff = sum((x - mean_eff_min) ** 2 for x in eff_mins) / max(1, observed_days - 1)
    se_eff_min = sqrt(var_eff / observed_days)

    fatigue_mult = curve[min(streak, 6)] * (0.82 if compressed else 1.0)
    base_weekly = (mean_eff_min * 7.0 * active_freq / 60.0) * fatigue_mult
    if declared is not None:
        base_weekly = min(base_weekly, declared * 1.05)
    se_weekly = max(0.35, (se_eff_min * 7.0 * active_freq / 60.0) * 1.645)

    weekly = []
    for w in range(1, horizon_weeks + 1):
        ramp = 0.65 if (inactive_days >= 4 and w == 1) else 0.85 if (inactive_days >= 4 and w == 2) else 1.0
        widen = 1.0 + 0.08 * (w - 1)
        med = max(0.5, base_weekly * ramp)
        lo = max(0.3, med - se_weekly * widen)
        hi = max(med + 0.25, med + se_weekly * widen)
        weekly.append({
            "week_index": w,
            "low": _round4(lo),
            "median": _round4(med),
            "high": _round4(hi),
            "ramp_factor": _round4(ramp),
        })
    return {
        "status": "observed",
        "reason": "sufficient_history",
        "observed_active_days": observed_days,
        "fatigue_decay_lambda": _round4(decay_lambda),
        "fatigue_decay_curve": curve,
        "slot_bandwidth": slot_bandwidth,
        "weekly_hours": weekly,
    }


def _fsrs_retention(r_now, stability_days, delta_days):
    if delta_days <= 0.0:
        return _clamp(r_now, 0.0, 1.0)
    s = max(0.5, stability_days)
    decay = (1.0 + delta_days / (9.0 * s)) ** -1.0
    return _clamp(r_now * decay, 0.02, 1.0)


def _concept_required_hours(concept, target_mastery, days_until):
    base = concept["est_first_study_hours"] * concept["fire_compression_factor"]
    state = concept["belief_state"]
    if state == "unknown" or concept["mastery_prob"] is None:
        return base * 1.65  # first study + 72h consolidation + 7-14d transfer
    r_now = concept["retrievability"] if concept["retrievability"] is not None else 0.85
    stab = concept["stability_days"] if concept["stability_days"] is not None else 7.0
    r_proj = _fsrs_retention(r_now, stab, days_until)
    eff_m = concept["mastery_prob"] * r_proj
    gap = max(0.0, target_mastery - eff_m)
    if gap <= 0.02:
        return base * 0.15  # light transfer check
    scale = 1.15 if state == "prior_belief" else 1.0
    return base * _clamp(gap / max(0.15, target_mastery), 0.15, 1.5) * 1.35 * scale


def _wilson_interval(successes, trials):
    if trials <= 0:
        return (0.15, 0.85)
    z = 1.645
    phat = successes / trials
    denom = 1.0 + (z * z) / trials
    center = (phat + (z * z) / (2.0 * trials)) / denom
    half = (z * sqrt((phat * (1.0 - phat) + (z * z) / (4.0 * trials)) / trials)) / denom
    return (_round4(_clamp(center - half, 0.0, 1.0)), _round4(_clamp(center + half, 0.0, 1.0)))


def _simulate_goal_prob(required_hours, weekly_hours, weeks_avail, rng, fatigue_curve):
    if required_hours <= 0.05:
        return 0.99, (0.94, 1.0)
    whole_weeks = int(weeks_avail)
    frac_week = max(0.0, weeks_avail - whole_weeks)
    successes = 0
    fatigue_tail = fatigue_curve[min(3, len(fatigue_curve) - 1)]
    for _ in range(_SIM_ROLLOUTS):
        total_cap = 0.0
        for idx in range(whole_weeks + (1 if frac_week > 0.01 else 0)):
            w_slot = weekly_hours[min(idx, len(weekly_hours) - 1)]
            scale = frac_week if (idx == whole_weeks and frac_week > 0.01) else 1.0
            sample = rng.triangular(w_slot["low"], w_slot["high"], w_slot["median"])
            # Mild stochastic perturbation from sustained multi-week fatigue
            noise = rng.gauss(1.0, 0.07)
            eff = max(0.1, sample * scale * _clamp(noise, 0.65, 1.25))
            if idx >= 3:
                eff *= 0.5 + 0.5 * fatigue_tail
            total_cap += eff
        if total_cap >= required_hours:
            successes += 1
    prob = successes / _SIM_ROLLOUTS
    return _round4(prob), _wilson_interval(successes, _SIM_ROLLOUTS)


def _derive_l2_trajectories(as_of_dt, goals, concepts_by_id, capacity, inactive_days, rng):
    weekly_hours = capacity["weekly_hours"]
    fatigue_curve = capacity["fatigue_decay_curve"]
    trajectories = []
    for goal in goals:
        cids = list(dict.fromkeys(cid for cid in goal["concept_ids"] if cid in concepts_by_id))
        target_m = goal["target_mastery"]
        deadline_dt = _parse_utc(goal["deadline_at"]) if goal["deadline_at"] else None
        days_until = max(1.0, (deadline_dt - as_of_dt).total_seconds() / 86400.0) if deadline_dt else 28.0
        weeks_avail = max(0.25, days_until / 7.0)

        active_concepts = [
            concepts_by_id[cid] for cid in cids
            if concepts_by_id[cid]["triage_tier"] not in ("capped", "parked")
        ]
        observed_count = sum(1 for c in active_concepts if c["belief_state"] == "observed")

        req_by_concept = [
            (c, _concept_required_hours(c, target_m, days_until))
            for c in active_concepts
        ]
        req_total = sum(h for _, h in req_by_concept)

        whole = int(weeks_avail)
        frac = max(0.0, weeks_avail - whole)
        avail_med = 0.0
        avail_low = 0.0
        for idx in range(whole + (1 if frac > 0.01 else 0)):
            w_slot = weekly_hours[min(idx, len(weekly_hours) - 1)]
            scale = frac if (idx == whole and frac > 0.01) else 1.0
            avail_med += w_slot["median"] * scale
            avail_low += w_slot["low"] * scale
        shortfall = max(0.0, req_total - avail_med)

        # Latest safe start date includes first_study -> 72h -> 7d transfer spacing span
        conservative_daily = max(0.25, (weekly_hours[0]["low"] if weekly_hours else 1.5) / 7.0)
        study_days_needed = min(3650, int((req_total / conservative_daily) + 0.999))
        if deadline_dt is not None:
            try:
                safe_dt = deadline_dt - timedelta(days=study_days_needed + _MIN_SPACING_DAYS)
                latest_safe_start = safe_dt.date().isoformat()
            except OverflowError:
                latest_safe_start = None
        else:
            latest_safe_start = None

        crit = sorted(req_by_concept, key=lambda pair: (-pair[1], pair[0]["concept_id"]))
        critical_ids = [c["concept_id"] for c, _ in crit[:5]]

        cold_unknown = (
            not active_concepts
            or capacity["status"] == "unknown"
            or (observed_count == 0 and deadline_dt is None)
        )
        if cold_unknown:
            trajectories.append({
                "goal_id": goal["goal_id"],
                "status": "unknown",
                "p_on_track": None,
                "p_on_track_interval": [0.15, 0.85],
                "required_effective_hours": _round4(req_total),
                "available_effective_hours_median": _round4(avail_med),
                "capacity_shortfall_hours": _round4(shortfall),
                "spacing_span_days": _MIN_SPACING_DAYS,
                "latest_safe_start_at": latest_safe_start,
                "critical_path_concept_ids": critical_ids,
                "tradeoff_sensitivity": [],
                "drift_detected": False,
                "drift_reasons": [],
            })
            continue

        prob, (ci_lo, ci_hi) = _simulate_goal_prob(req_total, weekly_hours, weeks_avail, rng, fatigue_curve)

        # Capacity-squeeze trade-off sensitivity per non-focus scope
        scope_hours = {}
        scope_tiers = {}
        for c, hrs in req_by_concept:
            sid = c["scope_id"]
            scope_hours[sid] = scope_hours.get(sid, 0.0) + hrs
            scope_tiers[sid] = c["triage_tier"]
        tradeoffs = []
        for sid in sorted(scope_hours):
            if scope_tiers[sid] == "focus":
                continue
            freed = scope_hours[sid]
            alt_rng = random.Random(rng.randrange(0, 2**31))
            alt_prob, _ = _simulate_goal_prob(
                max(0.0, req_total - freed), weekly_hours, weeks_avail, alt_rng, fatigue_curve
            )
            tradeoffs.append({
                "scope_id": sid,
                "hours_freed": _round4(freed),
                "delta_p_on_track": _round4(max(0.0, alt_prob - prob)),
                "current_tier": scope_tiers[sid],
            })
        tradeoffs.sort(key=lambda t: (-t["delta_p_on_track"], -t["hours_freed"], t["scope_id"]))

        drift_reasons = []
        if prob < _DRIFT_PROB_THRESHOLD:
            drift_reasons.append("probability_below_threshold")
        if inactive_days >= _GAP_DRIFT_DAYS and prob < _GAP_DRIFT_PROB_THRESHOLD:
            drift_reasons.append("multi_day_gap")
        if goal.get("exam_added_or_tightened") is True and shortfall > 1.0:
            drift_reasons.append("deadline_tightened")

        trajectories.append({
            "goal_id": goal["goal_id"],
            "status": "observed",
            "p_on_track": prob,
            "p_on_track_interval": [ci_lo, ci_hi],
            "required_effective_hours": _round4(req_total),
            "available_effective_hours_median": _round4(avail_med),
            "capacity_shortfall_hours": _round4(shortfall),
            "spacing_span_days": _MIN_SPACING_DAYS,
            "latest_safe_start_at": latest_safe_start,
            "critical_path_concept_ids": critical_ids,
            "tradeoff_sensitivity": tradeoffs[:6],
            "drift_detected": len(drift_reasons) > 0,
            "drift_reasons": drift_reasons,
        })
    return trajectories


def _derive_l3_prep_radar(concepts, edges):
    degree = {c["concept_id"]: 0 for c in concepts}
    for e in edges:
        if e["from_id"] in degree:
            degree[e["from_id"]] += 1
        if e["to_id"] in degree:
            degree[e["to_id"]] += 1

    prep_candidates = []
    wait_probes = []
    for c in concepts:
        cid = c["concept_id"]
        if c["triage_tier"] in ("capped", "parked"):
            continue
        enter = c["campaign_enter_days"]
        if enter is not None and 7 <= enter <= 21:
            gaps = []
            if degree.get(cid, 0) == 0:
                gaps.append("graph_island")
            if c["variant_count"] < 2:
                gaps.append("missing_variants")
            if not c["has_minefield_block"]:
                gaps.append("missing_minefield")
            if c["unverified_external_notes"] > 0:
                gaps.append("unverified_external_notes")
            if gaps:
                urgency = (22 - enter) / 15.0
                prio = _round4(len(gaps) * 0.45 + urgency * 0.6 + c["exam_weight"] * 0.25)
                mode = "contextual_ready" if enter <= 10 else "prepared"
                prep_candidates.append({
                    "concept_id": cid,
                    "scope_id": c["scope_id"],
                    "enter_in_days": enter,
                    "gaps": gaps,
                    "autonomy_color": "green",
                    "delivery_mode": mode,
                    "priority_score": prio,
                })
        if c["stubborn_error_count"] >= 2:
            wait_probes.append({
                "concept_id": cid,
                "scope_id": c["scope_id"],
                "stubborn_error_count": c["stubborn_error_count"],
                "probe_delays_days": [7, 14],
                "inquiry_kind": "investigate_repeatedly_failing_concept",
                "dedup_key": f"wait-transfer:{cid}",
                "action": "wait",
            })

    prep_candidates.sort(key=lambda x: (-x["priority_score"], x["enter_in_days"], x["concept_id"]))
    wait_probes.sort(key=lambda x: (-x["stubborn_error_count"], x["concept_id"]))
    return {
        "window_days": [7, 21],
        "prep_candidates": prep_candidates[:24],
        "wait_transfer_probes": wait_probes[:16],
    }


def _derive_s4_risk_radius(as_of_dt, goals, concepts, edges):
    cids = [c["concept_id"] for c in concepts]
    cid_set = set(cids)
    # Build downstream adjacency: failure in u impacts downstream v
    downstream = {cid: {} for cid in cids}
    for e in edges:
        u, v, k, w = e["from_id"], e["to_id"], e["kind"], float(e["weight"])
        if u not in cid_set or v not in cid_set or u == v:
            continue
        if k == "prereq_of":
            downstream[u][v] = downstream[u].get(v, 0.0) + w
        elif k == "encompasses":
            downstream[v][u] = downstream[v].get(u, 0.0) + w
        elif k in ("confusable", "related_to"):
            downstream[u][v] = downstream[u].get(v, 0.0) + 0.5 * w
            downstream[v][u] = downstream[v].get(u, 0.0) + 0.5 * w

    # Downstream PPR-style influence reach: r(u) = 1 + damp * sum_v eff_w(u,v) * r(v)
    # Spectral scaling on high-degree / cyclic graphs guarantees convergence in [1.0, 12.0].
    damp = 0.45 * _PPR_ALPHA / 0.85
    reach = {cid: 1.0 for cid in cids}
    for _ in range(_PPR_ITERS):
        nxt = {}
        for u in cids:
            nbrs = downstream[u]
            if not nbrs:
                nxt[u] = 1.0
                continue
            total_w = sum(nbrs.values())
            scale = 1.0 if total_w <= 2.0 else (2.0 / total_w)
            prop = sum(w * scale * reach[v] for v, w in nbrs.items())
            nxt[u] = _clamp(1.0 + damp * prop, 1.0, 12.0)
        reach = nxt

    nearest_days = 14.0
    deadlines = [
        max(1.0, (_parse_utc(g["deadline_at"]) - as_of_dt).total_seconds() / 86400.0)
        for g in goals if g["deadline_at"] is not None
    ]
    if deadlines:
        nearest_days = min(deadlines)

    rows = []
    for c in concepts:
        cid = c["concept_id"]
        state = c["belief_state"]
        if state == "unknown" or c["mastery_prob"] is None:
            err_prob = 0.55
        else:
            r_now = c["retrievability"] if c["retrievability"] is not None else 0.85
            stab = c["stability_days"] if c["stability_days"] is not None else 7.0
            r_proj = _fsrs_retention(r_now, stab, nearest_days)
            eff_m = c["mastery_prob"] * r_proj * (0.90 if state == "prior_belief" else 1.0)
            err_prob = _clamp(1.0 - eff_m, 0.02, 0.98)
        radius = reach[cid]
        risk = radius * err_prob * max(0.1, c["exam_weight"])
        if radius >= 1.55:
            role = "bottleneck_hub"
        elif radius <= 1.05 and c["exam_weight"] <= 1.5:
            role = "peripheral_detail"
        else:
            role = "standard"
        rows.append({
            "concept_id": cid,
            "scope_id": c["scope_id"],
            "belief_state": state,
            "ppr_radius": _round4(radius),
            "target_error_prob": _round4(err_prob),
            "exam_weight": _round4(c["exam_weight"]),
            "risk_score": _round4(risk),
            "role": role,
        })
    rows.sort(key=lambda r: (-r["risk_score"], -r["ppr_radius"], r["concept_id"]))
    return rows


def _obs_reward(obs):
    cost_pen = 0.002 * obs["cost_minutes"]
    fb = obs["feedback"]
    if fb == "undo":
        base = -0.50
    elif fb == "dismiss":
        base = -0.35
    elif obs["lift_delta"] is not None:
        base = float(obs["lift_delta"])
    elif fb == "accept":
        base = 0.08
    else:
        base = 0.0
    if obs["lift_delta"] is not None and fb in ("dismiss", "undo"):
        base = min(base, float(obs["lift_delta"]) - 0.25)
    return _clamp(base - cost_pen, -1.0, 1.0)


def _derive_s5_bandit(candidates, observations, tombstones, rng):
    exact_tomb = set()
    semantic_tomb = set()
    for t in tombstones:
        if t["action_kind"] == "wait":
            continue
        semantic_tomb.add((t["target_id"], t["intent_key"]))
        if t["action_kind"] != "*":
            exact_tomb.add((t["action_kind"], t["target_id"], t["intent_key"]))
    for o in observations:
        if o["feedback"] in ("dismiss", "undo") and o["action_kind"] != "wait":
            exact_tomb.add((o["action_kind"], o["target_id"], o["intent_key"]))
            semantic_tomb.add((o["target_id"], o["intent_key"]))

    # Level 1: action-kind hyper-posterior pooled across contexts
    obs_var = 0.09
    prior_tau2 = 0.25
    kind_stats = {k: [0.0, 0.0] for k in _ACTION_KINDS}  # [sum_w, sum_wr]
    ctx_stats = {}  # (action_kind, context_bucket) -> [sum_w, sum_wr]
    intr_stats = {k: [1.0, 3.0] for k in _ACTION_KINDS}  # Beta(alpha, beta)
    intr_stats["wait"] = [0.2, 8.0]

    for o in observations:
        w = exp(-o["age_days"] / 45.0)
        r = _obs_reward(o)
        k = o["action_kind"]
        kind_stats[k][0] += w
        kind_stats[k][1] += w * r
        key = (k, o["context_bucket"])
        pair = ctx_stats.get(key)
        if pair is None:
            ctx_stats[key] = [w, w * r]
        else:
            pair[0] += w
            pair[1] += w * r
        if o["feedback"] == "dismiss":
            intr_stats[k][0] += 1.5 * w
        elif o["feedback"] == "undo":
            intr_stats[k][0] += 2.0 * w
        elif o["feedback"] == "accept":
            intr_stats[k][1] += 1.0 * w

    level1 = {}
    for k in _ACTION_KINDS:
        sw, swr = kind_stats[k]
        prec0 = 1.0 / prior_tau2
        prec1 = prec0 + sw / obs_var
        mu1 = (swr / obs_var) / prec1
        level1[k] = (mu1, 1.0 / prec1)

    arms = []
    cooled_count = 0
    total_eff_samples = 0.0
    width_sum = 0.0
    for c in candidates:
        k = c["action_kind"]
        bkt = c["context_bucket"]
        mu1, var1 = level1[k]
        sw, swr = ctx_stats.get((k, bkt), (0.0, 0.0))
        prec_prior = 1.0 / max(0.02, var1 + 0.06)
        prec_post = prec_prior + sw / obs_var
        mu_post = (prec_prior * mu1 + swr / obs_var) / prec_post
        var_post = 1.0 / prec_post
        std_post = sqrt(var_post)
        eff_n = sw + 0.35 * kind_stats[k][0]
        total_eff_samples += eff_n

        a_intr, b_intr = intr_stats[k]
        intr_post = a_intr / (a_intr + b_intr)
        intrusion_risk = _clamp(0.5 * intr_post + 0.5 * c["intrusion_cost"], 0.0, 1.0)
        if k == "wait":
            intrusion_risk = min(intrusion_risk, 0.05)

        is_tomb = (
            (k != "wait")
            and (
                (k, c["target_id"], c["intent_key"]) in exact_tomb
                or (c["target_id"], c["intent_key"]) in semantic_tomb
            )
        )
        if is_tomb:
            cooled_count += 1
            mu_post = min(mu_post, -0.35)
            intrusion_risk = max(intrusion_risk, 0.85)

        # Student-t-like predictive sampling via gamma scale draw (pure stdlib)
        df = max(2.0, 2.0 + eff_n)
        gamma_draw = rng.gammavariate(df / 2.0, 2.0 / df)
        scale_std = std_post / sqrt(max(0.15, gamma_draw))
        ts_sample = _clamp(rng.gauss(mu_post, scale_std), -5.0, 5.0)

        ci_lo = _clamp(mu_post - 1.645 * std_post, -1.0, 1.0)
        ci_hi = _clamp(mu_post + 1.645 * std_post, -1.0, 1.0)
        width_sum += ci_hi - ci_lo

        net_util = -999.0 if is_tomb else (ts_sample - 0.45 * intrusion_risk - 0.002 * c["cost_minutes"])
        arm_status = "observed" if eff_n >= _MIN_BANDIT_SAMPLES else "unknown"
        arms.append({
            "candidate_id": c["candidate_id"],
            "action_kind": k,
            "target_id": c["target_id"],
            "intent_key": c["intent_key"],
            "context_bucket": bkt,
            "status": arm_status,
            "effective_samples": _round4(eff_n),
            "posterior_lift_mean": _round4(mu_post),
            "lift_interval": [_round4(ci_lo), _round4(ci_hi)],
            "intrusion_risk": _round4(intrusion_risk),
            "thompson_sample": _round4(ts_sample),
            "net_utility": _round4(net_util),
            "suppressed_by_tombstone": is_tomb,
            "cooled": is_tomb or mu_post < -0.15,
        })

    arms.sort(key=lambda a: (a["suppressed_by_tombstone"], -a["net_utility"], a["candidate_id"]))
    active_arms = [a for a in arms if not a["suppressed_by_tombstone"]]
    selected = active_arms[0]["candidate_id"] if active_arms else None
    mean_width = (width_sum / len(arms)) if arms else 1.0
    adaptive_explore = _round4(_clamp(mean_width * 0.5, 0.02, 0.95))
    overall_status = "observed" if total_eff_samples >= _MIN_BANDIT_SAMPLES else "unknown"
    return {
        "status": overall_status,
        "adaptive_exploration_rate": adaptive_explore,
        "cooled_tombstone_count": cooled_count,
        "arms": arms,
        "selected_candidate_id": selected,
    }


def derive(payload, method_version=METHOD_VERSION):
    if method_version != METHOD_VERSION or not is_long_horizon_input(payload):
        raise ValueError("invalid faculty/long-horizon-mpc@1 input")
    as_of_dt = _parse_utc(payload["as_of"])
    rng = random.Random(payload["seed"])
    concepts = payload["concepts"]
    concepts_by_id = {c["concept_id"]: c for c in concepts}

    capacity = _derive_l1_capacity(payload["rolling_load"], payload["horizon_weeks"])
    trajectories = _derive_l2_trajectories(
        as_of_dt, payload["goals"], concepts_by_id, capacity, payload["rolling_load"]["inactive_days"], rng
    )
    prep_radar = _derive_l3_prep_radar(concepts, payload["edges"])
    risk_ranking = _derive_s4_risk_radius(as_of_dt, payload["goals"], concepts, payload["edges"])
    bandit = _derive_s5_bandit(
        payload["bandit_candidates"], payload["bandit_observations"], payload["tombstones"], rng
    )
    return {
        "method_version": METHOD_VERSION,
        "as_of": payload["as_of"],
        "seed": payload["seed"],
        "mutates_three_state_beliefs": False,
        "capacity": capacity,
        "trajectories": trajectories,
        "prep_radar": prep_radar,
        "risk_ranking": risk_ranking,
        "bandit": bandit,
    }
