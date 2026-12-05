"""Deterministic reconciliation of prospectively paired teaching interventions."""
from datetime import datetime, timezone
from math import isfinite, log, sqrt
import re

METHOD_VERSION = "intervention-lift@1"
_MIN_ELIGIBLE = 8  # Smallest cohort whose bounded interval can exclude zero.
_MAX_SAFE_INTEGER = 2**53 - 1
_DAY_MS = 86_400_000
_ID = re.compile(r"[0-9A-HJKMNP-TV-Z]{26}")
_EPOCH = re.compile(r"0|[1-9][0-9]*")
_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
_JS_SPACE = " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_IDENTITY = ("playbookId", "version", "strategyId")
_PLAN = ("plannedBaselineItem", "plannedPosttestItem", "comparisonKey")


def _object(value, keys):
    return isinstance(value, dict) and value.keys() == set(keys)


def _integer(value):
    return type(value) in (float, int) and 1 <= value <= _MAX_SAFE_INTEGER and int(value) == value


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _instant(value):
    if not _matches(_TIME, value):
        raise ValueError("expected canonical UTC timestamp")
    at = datetime.fromisoformat(value[:-1] + "+00:00")
    elapsed = at - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return elapsed.days * _DAY_MS + elapsed.seconds * 1000 + elapsed.microseconds // 1000


def _ref(value):
    return (_object(value, ("id", "rev", "accessEpoch")) and _matches(_ID, value["id"])
            and _integer(value["rev"]) and _matches(_EPOCH, value["accessEpoch"]))


def _assessment(value):
    if value is None:
        return True
    if not _object(value, ("item", "comparisonKey", "submission", "occurredAt", "novelty", "independence", "score")):
        return False
    _instant(value["occurredAt"])
    score = value["score"]
    return (isinstance(value["item"], str) and isinstance(value["comparisonKey"], str)
            and _ref(value["submission"])
            and value["novelty"] in ("same", "isomorphic", "transfer", "unknown")
            and value["independence"] in ("independent", "assisted", "unknown")
            and (score is None or (type(score) in (float, int) and 0 <= score <= 1 and isfinite(score))))


def is_lift_input(value):
    if not _object(value, (*_IDENTITY, "asOf", "interventions")):
        return False
    if (not _matches(_ID, value["playbookId"]) or not _integer(value["version"])
            or not isinstance(value["strategyId"], str) or not value["strategyId"].strip(_JS_SPACE)
            or not isinstance(value["interventions"], list)):
        return False
    try:
        _instant(value["asOf"])
        for pair in value["interventions"]:
            if (not _object(pair, (*_IDENTITY, *_PLAN, "intervention", "deliveredAt", "baseline", "posttest"))
                    or not _integer(pair["version"]) or any(pair[key] != value[key] for key in _IDENTITY)
                    or not all(isinstance(pair[key], str) for key in _PLAN)
                    or not _ref(pair["intervention"]) or not _assessment(pair["baseline"])
                    or not _assessment(pair["posttest"])):
                return False
            _instant(pair["deliveredAt"])
    except ValueError:
        return False
    return True


def _eligible(assessment, item, comparison):
    return (assessment is not None and assessment["item"] == item
            and assessment["comparisonKey"] == comparison
            and assessment["independence"] == "independent" and assessment["score"] is not None)


def derive(input, method_version=METHOD_VERSION):
    if method_version != METHOD_VERSION or not is_lift_input(input):
        raise ValueError("invalid intervention-lift@1 input or method")
    as_of = _instant(input["asOf"])
    interventions, submissions = set(), set()
    refs = []
    total = 0.0
    eligible = unresolved = pending = 0
    for pair in input["interventions"]:
        start = _instant(pair["deliveredAt"])
        if start > as_of:
            continue
        intervention = pair["intervention"]
        if intervention["id"] in interventions or intervention["id"] in submissions:
            raise ValueError("duplicate intervention")
        interventions.add(intervention["id"])
        if as_of < start + 14 * _DAY_MS:
            pending += 1
            continue
        refs.append(intervention)
        before, after = pair["baseline"], pair["posttest"]
        pre, post, comparison = (pair[key] for key in _PLAN)
        if (not all(field.strip(_JS_SPACE) for field in (pre, post, comparison)) or pre == post
                or not _eligible(before, pre, comparison) or not _eligible(after, post, comparison)
                or after["novelty"] not in ("isomorphic", "transfer") or _instant(before["occurredAt"]) >= start
                or not start + 3 * _DAY_MS <= _instant(after["occurredAt"]) <= start + 14 * _DAY_MS):
            unresolved += 1
            continue
        for assessment in (before, after):
            ref = assessment["submission"]
            if ref["id"] in submissions or ref["id"] in interventions:
                raise ValueError("duplicate independent submission")
            submissions.add(ref["id"])
            refs.append(ref)
        eligible += 1
        total += after["score"] - before["score"]
    if eligible < _MIN_ELIGIBLE:
        return {"kind": "unknown", "reason": f"已满 14 天的可比独立前后测不足（{eligible}/{_MIN_ELIGIBLE}）。"}

    # Missing or contaminated pairs remain in the denominator. Bound each
    # missing difference by [-1,1] and use the original two-sided 95% interval.
    closed = eligible + unresolved
    radius = sqrt(2 * log(40) / closed)
    low = max(-1, (total - unresolved) / closed - radius)
    high = min(1, (total + unresolved) / closed + radius)
    verdict = "positive" if low > 0 else "negative" if high < 0 else "inconclusive"
    return {"kind": "value", "value": {
        **{key: input[key] for key in _IDENTITY}, "verdict": verdict, "interval": [low, high],
        "pairedMean": total / eligible, "eligible": eligible, "unresolved": unresolved, "pending": pending,
        "verificationRefs": refs,
    }}


# ---------------------------------------------------------------------------
# intervention-lift@2 — cognitive-residue empirical-Bayes engine.
#
# Lane 1 consumes memory_utilization(feedback='used') exposures followed by
# natural independent attempts within 1-21 days. Confounding is removed by the
# cognitive residue r = y - p_prior where p_prior is the cognition@6.1 expected
# accuracy for exactly that attempt context; multiple playbooks sharing one
# exposure dilute attribution by 1/sqrt(m). Lane 2 keeps the explicit frozen
# 3-14 day independent-pair task contract with the >= 8 eligible floor and
# pessimistic missing bounds. Normal-Normal shrinkage (kappa0 = 2.0, episode
# variance 0.09) with 45-day half-life x 0.92 serial decay drives both lanes.
# Asymmetric stop-loss: explicit negative feedback is immediately decisive,
# two consecutive residues <= -0.15 or two resistance events demote. Evidence
# older than 60 days without refresh degrades gently to stale_review. There is
# no weekly reset anywhere in this engine.

LIFT2_METHOD_VERSION = "intervention-lift@2"

_KAPPA0 = 2.0
_EPISODE_VAR = 0.09
_HALF_LIFE_MS = 45 * _DAY_MS
_SERIAL_DECAY = 0.92
_PROMOTE_MU = 0.12
_PROMOTE_PROB = 0.85
_MIN_PAIRS = 8
_NEG_STOP = -0.15
_STALE_MS = 60 * _DAY_MS
_NATURAL_MIN_MS = 1 * _DAY_MS
_NATURAL_MAX_MS = 21 * _DAY_MS
_EXPLICIT_MIN_MS = 3 * _DAY_MS
_EXPLICIT_MAX_MS = 14 * _DAY_MS

_LIFT2_IDENTITY = ("playbookId", "version", "strategyId", "polarity")


def _probability(value):
    return type(value) in (float, int) and isfinite(value) and 0 <= value <= 1


def _witness(value):
    return _ref(value)


def _attempt(value):
    if not _object(value, ("submission", "occurredAt", "score", "pPrior")):
        return False
    _instant(value["occurredAt"])
    return (_witness(value["submission"]) and _probability(value["score"])
            and _probability(value["pPrior"]))


def _episode(value):
    if not _object(value, ("exposure", "exposedAt", "feedback", "coExposureCount", "attempts")) \
            and not _object(value, ("exposure", "exposedAt", "feedback", "coExposureCount", "resistanceCount", "attempts")):
        return False
    if not _witness(value["exposure"]) or value["feedback"] not in ("used", "negative"):
        return False
    if not _integer(value["coExposureCount"]) or value["coExposureCount"] < 1 or value["coExposureCount"] > 16:
        return False
    if "resistanceCount" in value and (not _integer(value["resistanceCount"] - 1) or value["resistanceCount"] < 0 or value["resistanceCount"] > 64):
        return False
    try:
        _instant(value["exposedAt"])
    except ValueError:
        return False
    if not isinstance(value["attempts"], list) or len(value["attempts"]) > 64:
        return False
    try:
        return all(_attempt(item) for item in value["attempts"])
    except ValueError:
        return False


def _arm(value):
    if value is None:
        return True
    keys = ("submission", "occurredAt", "score", "independent")
    novelty_keys = keys + ("novelty",)
    if not (_object(value, keys) or _object(value, novelty_keys)):
        return False
    try:
        _instant(value["occurredAt"])
    except ValueError:
        return False
    score = value["score"]
    return (_witness(value["submission"]) and isinstance(value["independent"], bool)
            and (score is None or _probability(score))
            and ("novelty" not in value or value["novelty"] in ("same", "isomorphic", "transfer")))


def _pair(value):
    if not _object(value, ("intervention", "deliveredAt", "baseline", "posttest")):
        return False
    try:
        _instant(value["deliveredAt"])
    except ValueError:
        return False
    return _witness(value["intervention"]) and _arm(value["baseline"]) and _arm(value["posttest"])


def is_lift2_input(value):
    if not _object(value, (*_LIFT2_IDENTITY, "asOf", "episodes", "pairs")):
        return False
    if (not _matches(_ID, value["playbookId"]) or not _integer(value["version"])
            or not isinstance(value["strategyId"], str) or not value["strategyId"].strip(_JS_SPACE)
            or value["polarity"] not in ("effective", "anti_pattern")
            or not isinstance(value["episodes"], list) or not isinstance(value["pairs"], list)
            or len(value["episodes"]) > 512 or len(value["pairs"]) > 512):
        return False
    try:
        _instant(value["asOf"])
    except ValueError:
        return False
    return all(_episode(item) for item in value["episodes"]) and all(_pair(item) for item in value["pairs"])


def _normal_cdf(x):
    from math import erf
    return 0.5 * (1.0 + erf(x / sqrt(2.0)))


def _decay_weight(occurred_ms, ref_ms, order_index, total_count):
    age = max(0.0, ref_ms - occurred_ms)
    time_weight = 2.0 ** (-age / _HALF_LIFE_MS)
    serial = _SERIAL_DECAY ** (total_count - 1 - order_index)
    return time_weight * serial


def _posterior(weighted):
    # `weighted` rows are (decayed_weight, residue, attribution_weight). The
    # effective sample size counts attribution (dilution) only — serial/time
    # decay already shrinks the mean, and letting it shrink n_eff as well
    # would make the n_eff >= 3 floor unreachable no matter how fresh and
    # consistent the evidence is.
    if not weighted:
        return 0.0, 0.0, 0.5, 0.0
    weights = [w for w, _r, _a in weighted]
    attribution = [a for _w, _r, a in weighted]
    # Unnormalized attribution mass: an episode fully owned counts 1, one
    # shared with m playbooks counts 1/sqrt(m). Normalizing (Kish) would
    # cancel uniform dilution and make shared exposures free evidence.
    n_eff = sum(attribution)
    total_w = sum(weights)
    r_bar = sum(w * r for w, r, _a in weighted) / total_w if total_w > 0 else 0.0
    mu_hat = (_KAPPA0 * 0.0 + total_w * r_bar) / (_KAPPA0 + total_w)
    var = _EPISODE_VAR / (_KAPPA0 + total_w)
    sd = sqrt(var)
    prob = 1.0 - _normal_cdf((0.0 - mu_hat) / sd) if sd > 0 else (1.0 if mu_hat > 0 else 0.0)
    return mu_hat, n_eff, prob, total_w


def derive2(input, method_version=LIFT2_METHOD_VERSION):
    if method_version != LIFT2_METHOD_VERSION or not is_lift2_input(input):
        raise ValueError("invalid intervention-lift@2 input or method")
    as_of = _instant(input["asOf"])
    polarity = input["polarity"]
    verification = []
    seen_exposures = set()
    seen_submissions = set()

    # ---- stop-loss scan (asymmetric, decisive before promotion logic) ----
    negative_feedback = 0
    latest_direct_feedback = None
    resistance_total = 0
    residue_series = []
    natural_episodes = []
    for episode in sorted(input["episodes"], key=lambda item: item["exposedAt"]):
        exposure = episode["exposure"]
        if exposure["id"] in seen_exposures:
            raise ValueError("duplicate exposure episode")
        seen_exposures.add(exposure["id"])
        exposed_ms = _instant(episode["exposedAt"])
        if exposed_ms > as_of:
            continue
        verification.append(exposure)
        if episode["feedback"] == "negative":
            negative_feedback += 1
        resistance = int(episode.get("resistanceCount", 0))
        resistance_total += resistance
        if episode["feedback"] == "negative" or resistance:
            latest_direct_feedback = exposed_ms
        dilution = 1.0 / sqrt(episode["coExposureCount"])
        residues = []
        for attempt in sorted(episode["attempts"], key=lambda item: item["occurredAt"]):
            occurred_ms = _instant(attempt["occurredAt"])
            gap = occurred_ms - exposed_ms
            if not _NATURAL_MIN_MS <= gap <= _NATURAL_MAX_MS or occurred_ms > as_of:
                continue
            sub = attempt["submission"]
            if sub["id"] in seen_submissions:
                raise ValueError("attempt reused across episodes")
            seen_submissions.add(sub["id"])
            verification.append(sub)
            residue = attempt["score"] - attempt["pPrior"]
            residues.append((occurred_ms, residue))
            residue_series.append((occurred_ms, residue))
        if residues:
            natural_episodes.append((exposed_ms, dilution, residues))

    negative_streak = 0
    max_negative_streak = 0
    for _at, residue in sorted(residue_series):
        negative_streak = negative_streak + 1 if residue <= _NEG_STOP else 0
        max_negative_streak = max(max_negative_streak, negative_streak)

    # ---- lane 1: residue posterior ----
    weighted = []
    ordered = sorted(natural_episodes, key=lambda item: item[0])
    ref_ms = max((at for _ex, _d, rs in ordered for at, _r in rs), default=None)
    episode_index = 0
    for _exposed_ms, dilution, residues in ordered:
        episode_residue = sum(r for _at, r in residues) / len(residues)
        episode_at = max(at for at, _r in residues)
        weight = dilution * _decay_weight(episode_at, ref_ms or episode_at, episode_index, len(ordered))
        weighted.append((weight, episode_residue, dilution))
        episode_index += 1
    mu_residue, n_eff_residue, prob_residue, _tw = _posterior(weighted)
    distinct_days = len({datetime.fromtimestamp(at / 1000, tz=timezone.utc).date()
                         for _ex, _d, rs in ordered for at, _r in rs})

    # ---- lane 2: explicit pairs with pessimistic missing bounds ----
    pair_differences = []
    eligible = 0
    unresolved = 0
    pending = 0
    seen_pair_submissions = set()
    for pair in sorted(input["pairs"], key=lambda item: item["deliveredAt"]):
        intervention = pair["intervention"]
        if intervention["id"] in seen_exposures:
            raise ValueError("intervention duplicated as exposure")
        seen_exposures.add(intervention["id"])
        start = _instant(pair["deliveredAt"])
        if start > as_of:
            continue
        verification.append(intervention)
        if as_of < start + _EXPLICIT_MAX_MS:
            pending += 1
            continue
        before, after = pair["baseline"], pair["posttest"]
        valid = (
            before is not None and after is not None
            and before["independent"] and after["independent"]
            and before["score"] is not None and after["score"] is not None
            and after["novelty"] in ("isomorphic", "transfer")
            and _instant(before["occurredAt"]) < start
            and start + _EXPLICIT_MIN_MS <= _instant(after["occurredAt"]) <= start + _EXPLICIT_MAX_MS
        )
        if valid:
            for arm in (before, after):
                sid = arm["submission"]["id"]
                if sid in seen_pair_submissions:
                    raise ValueError("submission reused across pairs")
                seen_pair_submissions.add(sid)
                verification.append(arm["submission"])
            eligible += 1
            pair_differences.append((_instant(after["occurredAt"]), after["score"] - before["score"]))
        else:
            unresolved += 1
    pair_weighted = []
    for index, (at, diff) in enumerate(sorted(pair_differences)):
        pair_weighted.append((_decay_weight(at, ref_ms or at, index, len(pair_differences)), diff, 1.0))
    mu_pairs, n_eff_pairs, prob_pairs, _twp = _posterior(pair_weighted)
    closed = eligible + unresolved
    conservative_mean = None
    if closed > 0:
        pessimistic_total = sum(diff for _at, diff in pair_differences) - unresolved
        conservative_mean = pessimistic_total / closed
        pair_total_w = sum(w for w, _d, _a in pair_weighted)
        if pair_total_w > 0:
            mu_pairs = (_KAPPA0 * 0.0 + pair_total_w * conservative_mean) / (_KAPPA0 + pair_total_w)
            sd = sqrt(_EPISODE_VAR / (_KAPPA0 + pair_total_w))
            prob_pairs = 1.0 - _normal_cdf((0.0 - mu_pairs) / sd)

    # ---- verdict arbitration ----
    last_evidence = max((at for at in (ref_ms, latest_direct_feedback) if at is not None), default=None)
    pair_latest = max((at for at, _d in pair_differences), default=None)
    if pair_latest is not None and (last_evidence is None or pair_latest > last_evidence):
        last_evidence = pair_latest

    lane2_positive = (eligible >= _MIN_PAIRS and mu_pairs >= _PROMOTE_MU and prob_pairs >= _PROMOTE_PROB)
    stop_loss = negative_feedback > 0 or max_negative_streak >= 2 or resistance_total >= 2

    # Asymmetric arbitration: negative evidence is decisive even against
    # accumulated positive signals. Verdicts are polarity-aware — confirmation
    # of an anti_pattern blacklist is itself an "anti_verified" outcome, while
    # positive residue evidence contradicts it.
    if stop_loss:
        if polarity == "anti_pattern":
            verdict = "anti_verified"
            reason = "抵触与负残差证实该雷区，拉黑结论生效。"
        else:
            verdict = "demoted"
            reason = "显式负反馈或连续负残差触发果断止损。"
    elif last_evidence is not None and as_of - last_evidence > _STALE_MS:
        # 60 days without new effectiveness evidence gates promotion itself:
        # a candidate that sat untouched through the semester must not be
        # promoted on stale measurements, and a verified playbook gently
        # decays into review. Stop-loss above stays decisive even when old
        # because explicit learner rejection does not expire.
        verdict = "stale_review"
        reason = "60 天无新证据，温和降权待复核。"
    elif lane2_positive:
        # Residuals are observational. Only the prospectively frozen comparison
        # can establish that adopting this craft improves the outcome.
        if polarity == "anti_pattern":
            verdict = "demoted"
            reason = "独立前后测显示该做法其实有效，解除雷区标记。"
        else:
            verdict = "verified"
            reason = "独立前后测越过晋升门槛。"
    else:
        verdict = "inconclusive"
        reason = "证据不足以晋升或止损。"

    mu_hat = mu_residue if n_eff_residue >= n_eff_pairs else mu_pairs
    n_eff = max(n_eff_residue, n_eff_pairs)
    prob_positive = prob_residue if n_eff_residue >= n_eff_pairs else prob_pairs

    def _iso(ms):
        return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"

    return {"kind": "value", "value": {
        "playbookId": input["playbookId"],
        "version": input["version"],
        "strategyId": input["strategyId"],
        "polarity": polarity,
        "summary": {
            "verdict": verdict,
            "muHat": mu_hat,
            "probPositive": prob_positive,
            "nEff": n_eff,
            "distinctDays": distinct_days,
            "eligiblePairs": eligible,
            "lastEvidenceAt": _iso(last_evidence) if last_evidence is not None else None,
            "computedAt": input["asOf"],
            "reason": reason,
        },
        "verificationRefs": verification,
    }}
