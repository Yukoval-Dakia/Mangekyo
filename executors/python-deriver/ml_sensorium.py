"""Pure Python stdlib 0-Token ML sensorium (MAN-680 Wave D1).

Implements S1 (BOCPD + EWMA-CUSUM changepoint & false-mastery detection),
S2 (prediction-residual PMI + lightweight NMF unlinked co-error clustering),
and S3 (cosine-gravity orphan textbook radar, cross-source tension, merge hints).
"""

from collections import defaultdict
import math
from operator import mul

from schema_validation import _is_utc_timestamp

METHOD_VERSION = "faculty/ml-sensorium@1"
MIN_S1_SERIES = 6
MIN_S2_BASKETS = 4
MIN_S2_ENTITY_BASKETS = 2
RESIDUAL_FLOOR = 0.05
BOCPD_HAZARD = 1.0 / 12.0
BOCPD_LOG_H = math.log(BOCPD_HAZARD)
BOCPD_LOG_1MH = math.log(1.0 - BOCPD_HAZARD)
BOCPD_MAX_WINDOW = 40
BOCPD_BEAM_WIDTH = 6
LOG_TWO_PI = math.log(2.0 * math.pi)
_NUM_TYPES = (int, float)

_ENTITY_KINDS = frozenset({"concept", "method", "archetype", "misconception", "question"})
_POLARITIES = frozenset({"affirm", "deny"})
_TOP_KEYS = frozenset({
    "as_of", "events", "entities", "graph_edges",
    "orphan_pages", "recent_mistakes", "source_fragments", "config",
})
_REQ_TOP_KEYS = _TOP_KEYS - {"config"}
_EVENT_KEYS = frozenset({
    "event_id", "fact_id", "fact_rev", "access_epoch", "occurred_at",
    "concept_ids", "item_type", "session_key", "correctness",
    "independence", "latency_residual", "load", "p_hat",
})
_REQ_EVENT_KEYS = frozenset({
    "event_id", "fact_id", "fact_rev", "access_epoch", "occurred_at",
    "concept_ids", "correctness", "independence", "latency_residual", "load",
})
_ENTITY_KEYS = frozenset({
    "entity_id", "kind", "chapter_id", "subject_id", "embedding_model", "vector",
})
_REQ_ENTITY_KEYS = frozenset({"entity_id", "kind"})
_EDGE_KEYS = frozenset({"from_id", "to_id", "relation"})
_ORPHAN_KEYS = frozenset({"page_id", "updated_at", "concept_ids", "embedding_model", "vector"})
_MISTAKE_KEYS = frozenset({
    "event_id", "occurred_at", "severity", "concept_ids", "embedding_model", "vector",
})
_FRAGMENT_KEYS = frozenset({
    "item_id", "source_id", "concept_ids", "embedding_model", "vector", "polarity", "disputed",
})
_REQ_FRAGMENT_KEYS = frozenset({"item_id", "source_id", "concept_ids", "embedding_model", "vector"})
_CONFIG_KEYS = frozenset({
    "top_k_orphans", "z_threshold", "conflict_cosine_ceiling", "merge_cosine_floor",
})


def _is_num(value, low, high):
    return type(value) in _NUM_TYPES and math.isfinite(value) and low <= value <= high


def _is_nonempty_str(value):
    return isinstance(value, str) and len(value.strip()) > 0


def _is_str_list(value, max_len=256):
    return isinstance(value, list) and len(value) <= max_len and all(isinstance(x, str) and x.strip() for x in value)


def _is_vector(value):
    if not isinstance(value, list) or not (1 <= len(value) <= 4096):
        return False
    isfinite = math.isfinite
    nonzero = False
    for v in value:
        if type(v) not in _NUM_TYPES or not isfinite(v):
            return False
        if v != 0:
            nonzero = True
    return nonzero


def is_sensorium_input(value):
    if not isinstance(value, dict):
        return False
    keys = value.keys()
    if not (_REQ_TOP_KEYS <= keys <= _TOP_KEYS):
        return False
    ts_cache = {}
    if not _is_utc_timestamp(value["as_of"], ts_cache):
        return False
    events = value["events"]
    if not isinstance(events, list) or len(events) > 50_000:
        return False
    isfinite = math.isfinite
    num_types = _NUM_TYPES
    req_ev = _REQ_EVENT_KEYS
    all_ev = _EVENT_KEYS
    for ev in events:
        if not isinstance(ev, dict):
            return False
        ek = ev.keys()
        if not (req_ev <= ek <= all_ev):
            return False
        eid = ev["event_id"]
        fid = ev["fact_id"]
        frev = ev["fact_rev"]
        epoch = ev["access_epoch"]
        cids = ev["concept_ids"]
        corr = ev["correctness"]
        ind = ev["independence"]
        lat = ev["latency_residual"]
        load = ev["load"]
        if (
            not isinstance(eid, str) or not eid.strip()
            or not isinstance(fid, str) or not fid.strip()
            or type(frev) is not int or frev < 1
            or not isinstance(epoch, str) or not epoch or not epoch.isdigit()
            or (len(epoch) > 1 and epoch[0] == "0")
            or not _is_utc_timestamp(ev["occurred_at"], ts_cache)
            or not isinstance(cids, list) or len(cids) > 64
            or type(corr) not in num_types or not isfinite(corr) or not (0.0 <= corr <= 1.0)
            or type(ind) not in num_types or not isfinite(ind) or not (0.0 <= ind <= 1.0)
            or type(lat) not in num_types or not isfinite(lat) or not (-10.0 <= lat <= 10.0)
            or type(load) not in num_types or not isfinite(load) or not (0.0 <= load <= 1.0)
        ):
            return False
        for cid in cids:
            if not isinstance(cid, str) or not cid.strip():
                return False
        itype = ev.get("item_type")
        if itype is not None and (not isinstance(itype, str) or not itype.strip()):
            return False
        skey = ev.get("session_key")
        if skey is not None and (not isinstance(skey, str) or not skey.strip()):
            return False
        phat = ev.get("p_hat")
        if phat is not None and (type(phat) not in num_types or not isfinite(phat) or not (0.0 <= phat <= 1.0)):
            return False

    entities = value["entities"]
    if not isinstance(entities, list) or len(entities) > 4096:
        return False
    for ent in entities:
        if not isinstance(ent, dict) or not (_REQ_ENTITY_KEYS <= ent.keys() <= _ENTITY_KEYS):
            return False
        if not _is_nonempty_str(ent["entity_id"]) or ent["kind"] not in _ENTITY_KINDS:
            return False
        for opt_str in ("chapter_id", "subject_id", "embedding_model"):
            if opt_str in ent and ent[opt_str] is not None and not _is_nonempty_str(ent[opt_str]):
                return False
        if "vector" in ent and ent["vector"] is not None and not _is_vector(ent["vector"]):
            return False

    edges = value["graph_edges"]
    if not isinstance(edges, list) or len(edges) > 20_000:
        return False
    for edge in edges:
        if not isinstance(edge, dict) or edge.keys() != _EDGE_KEYS:
            return False
        if not (_is_nonempty_str(edge["from_id"]) and _is_nonempty_str(edge["to_id"])
                and _is_nonempty_str(edge["relation"])):
            return False

    orphans = value["orphan_pages"]
    if not isinstance(orphans, list) or len(orphans) > 2048:
        return False
    for page in orphans:
        if not isinstance(page, dict) or page.keys() != _ORPHAN_KEYS:
            return False
        if not (
            _is_nonempty_str(page["page_id"])
            and _is_utc_timestamp(page["updated_at"], ts_cache)
            and _is_str_list(page["concept_ids"], 64)
            and _is_nonempty_str(page["embedding_model"])
            and _is_vector(page["vector"])
        ):
            return False

    mistakes = value["recent_mistakes"]
    if not isinstance(mistakes, list) or len(mistakes) > 4096:
        return False
    for item in mistakes:
        if not isinstance(item, dict) or item.keys() != _MISTAKE_KEYS:
            return False
        if not (
            _is_nonempty_str(item["event_id"])
            and _is_utc_timestamp(item["occurred_at"], ts_cache)
            and _is_num(item["severity"], 0.0, 1.0) and item["severity"] > 0.0
            and _is_str_list(item["concept_ids"], 64)
            and _is_nonempty_str(item["embedding_model"])
            and _is_vector(item["vector"])
        ):
            return False

    fragments = value["source_fragments"]
    if not isinstance(fragments, list) or len(fragments) > 2048:
        return False
    for frag in fragments:
        if not isinstance(frag, dict) or not (_REQ_FRAGMENT_KEYS <= frag.keys() <= _FRAGMENT_KEYS):
            return False
        if not (
            _is_nonempty_str(frag["item_id"])
            and _is_nonempty_str(frag["source_id"])
            and _is_str_list(frag["concept_ids"], 64)
            and _is_nonempty_str(frag["embedding_model"])
            and _is_vector(frag["vector"])
        ):
            return False
        if "polarity" in frag and frag["polarity"] is not None and frag["polarity"] not in _POLARITIES:
            return False
        if "disputed" in frag and type(frag["disputed"]) is not bool:
            return False

    if "config" in value:
        cfg = value["config"]
        if not isinstance(cfg, dict) or not (cfg.keys() <= _CONFIG_KEYS):
            return False
        if "top_k_orphans" in cfg and (type(cfg["top_k_orphans"]) is not int or not (1 <= cfg["top_k_orphans"] <= 32)):
            return False
        if "z_threshold" in cfg and not _is_num(cfg["z_threshold"], 2.0, 10.0):
            return False
        if "conflict_cosine_ceiling" in cfg and not _is_num(cfg["conflict_cosine_ceiling"], 0.1, 0.9):
            return False
        if "merge_cosine_floor" in cfg and not _is_num(cfg["merge_cosine_floor"], 0.7, 0.99):
            return False
    return True


def _clamp(x, low, high):
    return low if x < low else (high if x > high else x)


def _round6(x):
    return round(float(x), 6)


def _parse_days(ts):
    y = int(ts[0:4])
    mo = int(ts[5:7])
    d = int(ts[8:10])
    h = int(ts[11:13])
    mi = int(ts[14:16])
    s = int(ts[17:19])
    a = (14 - mo) // 12
    yy = y + 4800 - a
    mm = mo + 12 * a - 3
    jdn = d + (153 * mm + 2) // 5 + 365 * yy + yy // 4 - yy // 100 + yy // 400 - 32045
    return jdn + (h * 3600 + mi * 60 + s) / 86400.0


def _normalize(vec):
    norm_sq = sum(map(mul, vec, vec))
    if norm_sq <= 0.0 or not math.isfinite(norm_sq):
        return None
    inv = 1.0 / math.sqrt(norm_sq)
    return [v * inv for v in vec]


def _interval(prob, n):
    half = min(0.5, 1.15 / math.sqrt(max(1, n) + 2.0))
    low = _clamp(prob - half, 0.0, 1.0)
    high = _clamp(prob + half, 0.0, 1.0)
    if low > prob:
        low = prob
    if high < prob:
        high = prob
    return [_round6(low), _round6(high)]


def _ewma_cusum_scan(series):
    # O(T) two-sided EWMA-CUSUM initialized on the first 3 baseline points.
    z_init = 0.0
    for idx in range(3):
        _, _, c, ind, lat, load = series[idx]
        lat_pen = 0.0 if lat <= 0.0 else (1.0 if lat >= 3.0 else lat / 3.0)
        z_init += 0.58 * c + 0.24 * ind - 0.12 * lat_pen - 0.06 * load
    slow = z_init / 3.0
    neg_c = 0.0
    pos_c = 0.0
    peak_idx = 0
    best_stat = 0.0
    for idx in range(3, len(series)):
        _, _, c, ind, lat, load = series[idx]
        lat_pen = 0.0 if lat <= 0.0 else (1.0 if lat >= 3.0 else lat / 3.0)
        z = 0.58 * c + 0.24 * ind - 0.12 * lat_pen - 0.06 * load
        diff = z - slow
        neg_c = neg_c + (-diff - 0.10)
        if neg_c < 0.0:
            neg_c = 0.0
        elif neg_c > best_stat:
            best_stat = neg_c
            peak_idx = idx
        pos_c = pos_c + (diff - 0.10)
        if pos_c < 0.0:
            pos_c = 0.0
        elif pos_c > best_stat:
            best_stat = pos_c
            peak_idx = idx
        slow = 0.85 * slow + 0.15 * z
    return best_stat, peak_idx


def _run_bocpd_window(window):
    # Pruned Adams & MacKay (2007) BOCPD with inlined conjugate channel log-likelihoods.
    exp = math.exp
    log = math.log
    log_h = BOCPD_LOG_H
    log_1mh = BOCPD_LOG_1MH
    log_2pi = LOG_TWO_PI
    log_half = log(0.5)
    log_2 = log(2.0)
    log_032 = log(0.32)
    hyps = [(0, 0.0, 1.5, 1.5, 1.5, 1.5, 0, 0.0, 0, 0.0)]
    cp_mass = {}
    for t, row in enumerate(window):
        _, _, c, ind, lat, load = row
        # Exact fresh-prior predictive log-likelihood (a_c=b_c=a_i=b_i=1.5 => p=0.5).
        prior_lp = (
            log_half + log_half
            - 0.225 * (log_2pi + log_2 + (lat * lat) * 0.5)
            - 0.175 * (log_2pi + log_032 + ((load - 0.5) ** 2) / 0.32)
        )
        cp_log = log_h + prior_lp
        max_log = cp_log
        grown = []
        omc = 1.0 - c
        omi = 1.0 - ind
        for r, lw, ac, bc, ai, bi, nl, sl, nd, sd in hyps:
            pc = ac / (ac + bc)
            pi = ai / (ai + bi)
            lp = (
                (c * log(pc) if c > 0.0 else 0.0) + (omc * log(1.0 - pc) if omc > 0.0 else 0.0)
                + (ind * log(pi) if ind > 0.0 else 0.0) + (omi * log(1.0 - pi) if omi > 0.0 else 0.0)
            )
            kl = 1.0 + nl
            vl = 1.0 + 1.0 / kl
            dl = lat - sl / kl
            lp -= 0.225 * (log_2pi + log(vl) + (dl * dl) / vl)
            kd = 1.0 + nd
            vd = 0.16 * (1.0 + 1.0 / kd)
            dd = load - (0.5 + sd) / kd
            lp -= 0.175 * (log_2pi + log(vd) + (dd * dd) / vd)
            nlw = lw + log_1mh + lp
            if nlw > max_log:
                max_log = nlw
            grown.append((r + 1, nlw, ac + c, bc + omc, ai + ind, bi + omi, nl + 1, sl + lat, nd + 1, sd + load))
        grown.append((1, cp_log, 1.5 + c, 1.5 + omc, 1.5 + ind, 1.5 + omi, 1, lat, 1, load))
        probs = [exp(h[1] - max_log) for h in grown]
        total = sum(probs)
        inv_total = 1.0 / total if total > 0.0 else 0.0
        next_hyps = []
        for idx, h in enumerate(grown):
            prob = probs[idx] * inv_total
            r = h[0]
            if 2 <= r <= 5:
                start = t - r + 1
                if start >= 3 and prob > cp_mass.get(start, 0.0):
                    cp_mass[start] = prob
            if prob > 1e-5 or r == 1:
                next_hyps.append((r, log(prob if prob > 1e-300 else 1e-300), h[2], h[3], h[4], h[5],
                                  h[6], h[7], h[8], h[9]))
        if len(next_hyps) > BOCPD_BEAM_WIDTH:
            longest = max(next_hyps, key=lambda item: item[0])
            fresh = next_hyps[-1]
            next_hyps.sort(key=lambda item: item[1], reverse=True)
            kept = next_hyps[:BOCPD_BEAM_WIDTH - 2]
            seen_r = {item[0] for item in kept}
            for extra in (longest, fresh):
                if extra[0] not in seen_r:
                    kept.append(extra)
                    seen_r.add(extra[0])
            hyps = kept
        else:
            hyps = next_hyps
    if not cp_mass:
        return None, 0.0
    best_idx = max(cp_mass.items(), key=lambda pair: (pair[1], -pair[0]))
    return best_idx[0], best_idx[1]


def _analyze_s1_series(target_kind, target_id, series):
    series.sort(key=lambda item: (item[0], item[1]))
    total = len(series)
    if total < MIN_S1_SERIES:
        return None
    cusum_stat, peak_idx = _ewma_cusum_scan(series)
    if total <= BOCPD_MAX_WINDOW:
        offset = 0
        window = series
    else:
        offset = total - BOCPD_MAX_WINDOW
        window = series[offset:]
    # Fast skip if tail window has zero variation across all 4 channels and no earlier CUSUM spike.
    c0, i0, l0, d0 = window[0][2], window[0][3], window[0][4], window[0][5]
    tail_flat = all(
        abs(r[2] - c0) < 1e-6 and abs(r[3] - i0) < 1e-6
        and abs(r[4] - l0) < 0.25 and abs(r[5] - d0) < 0.15
        for r in window
    )
    if tail_flat and cusum_stat < 1.0:
        return None
    rel_idx, cp_prob = (None, 0.0) if tail_flat else _run_bocpd_window(window)
    best_tau = offset + rel_idx if rel_idx is not None else None
    if total > BOCPD_MAX_WINDOW and cusum_stat >= 1.1 and peak_idx < offset + 3:
        win_start = max(0, peak_idx - 20)
        win_end = min(total, peak_idx + 20)
        if win_end - win_start >= MIN_S1_SERIES:
            alt_rel, alt_prob = _run_bocpd_window(series[win_start:win_end])
            if alt_rel is not None and alt_prob > cp_prob:
                cp_prob = alt_prob
                best_tau = win_start + alt_rel
    if best_tau is None or best_tau < 3 or total - best_tau < 2:
        return None
    pre = series[max(0, best_tau - 8):best_tau]
    post = series[best_tau:min(total, best_tau + 8)]
    pre_c = sum(x[2] for x in pre) / len(pre)
    post_c = sum(x[2] for x in post) / len(post)
    pre_i = sum(x[3] for x in pre) / len(pre)
    post_i = sum(x[3] for x in post) / len(post)
    pre_l = sum(x[4] for x in pre) / len(pre)
    post_l = sum(x[4] for x in post) / len(post)

    c_drop = pre_c - post_c
    i_drop = pre_i - post_i
    l_rise = post_l - pre_l
    assisted_collapse = pre_c >= 0.72 and pre_i <= 0.60 and post_i >= 0.72 and c_drop >= 0.25
    strain_collapse = pre_c >= 0.72 and (i_drop >= 0.25 or (l_rise >= 1.0 and c_drop >= 0.10))
    sudden_plateau_drop = pre_c >= 0.80 and post_c <= 0.45 and post_i >= 0.70
    if assisted_collapse or strain_collapse or sudden_plateau_drop:
        kind = "false_mastery"
    elif c_drop >= 0.22:
        kind = "degradation"
    elif post_c - pre_c >= 0.25 and post_i >= pre_i - 0.10:
        kind = "recovery"
    else:
        return None
    if cp_prob < 0.50 and not (cp_prob >= 0.35 and cusum_stat >= 1.2):
        return None
    ev_slice = series[max(0, best_tau - 2):min(total, best_tau + 4)]
    ev_ids = []
    seen = set()
    for row in ev_slice:
        eid = row[1]
        if eid not in seen:
            seen.add(eid)
            ev_ids.append(eid)
    return {
        "target_kind": target_kind,
        "target_id": target_id,
        "kind": kind,
        "changepoint_prob": _round6(cp_prob),
        "uncertainty_interval": _interval(cp_prob, len(pre) + len(post)),
        "cusum_stat": _round6(cusum_stat),
        "pre_correctness": _round6(pre_c),
        "post_correctness": _round6(post_c),
        "pre_independence": _round6(pre_i),
        "post_independence": _round6(post_i),
        "pre_latency_residual": _round6(pre_l),
        "post_latency_residual": _round6(post_l),
        "sample_count": total,
        "evidence_event_ids": ev_ids,
    }


def _detect_s1(events):
    if not events:
        return {
            "status": "unknown",
            "reason": "insufficient_evidence",
            "uncertainty_interval": [0.0, 1.0],
            "analyzed_series": 0,
            "changepoints": [],
        }
    by_concept = defaultdict(list)
    by_item_type = defaultdict(list)
    for ev in events:
        row = (
            ev["occurred_at"], ev["event_id"], float(ev["correctness"]),
            float(ev["independence"]), float(ev["latency_residual"]), float(ev["load"]),
        )
        for cid in ev["concept_ids"]:
            by_concept[cid].append(row)
        itype = ev.get("item_type")
        if itype:
            by_item_type[itype].append(row)

    eligible_concepts = [
        (cid, rows) for cid, rows in by_concept.items() if len(rows) >= MIN_S1_SERIES
    ]
    eligible_types = [
        (itype, rows) for itype, rows in by_item_type.items() if len(rows) >= MIN_S1_SERIES
    ]
    if not eligible_concepts and not eligible_types:
        max_len = max(
            (len(r) for r in by_concept.values()),
            default=max((len(r) for r in by_item_type.values()), default=0),
        )
        half = min(0.5, 1.15 / math.sqrt(max_len + 2.0))
        return {
            "status": "unknown",
            "reason": "insufficient_evidence",
            "uncertainty_interval": [_round6(max(0.0, 0.5 - half)), _round6(min(1.0, 0.5 + half))],
            "analyzed_series": 0,
            "changepoints": [],
        }

    if len(eligible_concepts) > 64:
        eligible_concepts.sort(key=lambda pair: (-len(pair[1]), pair[0]))
        eligible_concepts = eligible_concepts[:64]
    if len(eligible_types) > 16:
        eligible_types.sort(key=lambda pair: (-len(pair[1]), pair[0]))
        eligible_types = eligible_types[:16]

    changepoints = []
    min_n = 10**9
    for cid, rows in eligible_concepts:
        if len(rows) < min_n:
            min_n = len(rows)
        hit = _analyze_s1_series("concept", cid, rows)
        if hit is not None:
            changepoints.append(hit)
    for itype, rows in eligible_types:
        if len(rows) < min_n:
            min_n = len(rows)
        hit = _analyze_s1_series("item_type", itype, rows)
        if hit is not None:
            changepoints.append(hit)

    changepoints.sort(key=lambda cp: (-cp["changepoint_prob"], -cp["cusum_stat"], cp["target_id"]))
    changepoints = changepoints[:24]
    top_prob = changepoints[0]["changepoint_prob"] if changepoints else 0.0
    return {
        "status": "observed",
        "uncertainty_interval": _interval(top_prob, min_n if min_n < 10**9 else len(events)),
        "analyzed_series": len(eligible_concepts) + len(eligible_types),
        "changepoints": changepoints,
    }


def _nmf_factorize(matrix, rank, iters=12):
    # Deterministic pure-Python multiplicative-update NMF using C-level map(mul) dot products.
    n_rows = len(matrix)
    n_cols = len(matrix[0]) if n_rows else 0
    if n_rows == 0 or n_cols == 0 or rank <= 0:
        return [], []
    v_cols = [[matrix[i][j] for i in range(n_rows)] for j in range(n_cols)]
    col_norms = [sum(col) for col in v_cols]
    seed_cols = sorted(range(n_cols), key=lambda j: (-col_norms[j], j))
    h_mat = [
        [0.15 + (0.75 if j == seed_cols[k % n_cols] else 0.05 / (1 + ((j + k) % n_cols)))
         for j in range(n_cols)]
        for k in range(rank)
    ]
    w_cols = []
    row_sums = [sum(row) + 0.1 for row in matrix]
    for k in range(rank):
        sc = seed_cols[k % n_cols]
        w_cols.append([0.1 + 0.3 * (matrix[i][sc] / row_sums[i]) for i in range(n_rows)])

    eps = 1e-9
    for _ in range(iters):
        wt_w = [[sum(map(mul, w_cols[a], w_cols[b])) for b in range(rank)] for a in range(rank)]
        for k in range(rank):
            hk = h_mat[k]
            wk = w_cols[k]
            wtw_k = wt_w[k]
            for j in range(n_cols):
                num = sum(map(mul, wk, v_cols[j]))
                den = eps + sum(wtw_k[m] * h_mat[m][j] for m in range(rank))
                hk[j] *= num / den
        h_ht = [[sum(map(mul, h_mat[a], h_mat[b])) for b in range(rank)] for a in range(rank)]
        for i in range(n_rows):
            vi = matrix[i]
            wi = [w_cols[k][i] for k in range(rank)]
            for k in range(rank):
                num = sum(map(mul, vi, h_mat[k]))
                den = eps + sum(map(mul, wi, h_ht[k]))
                w_cols[k][i] = wi[k] * (num / den)
    return w_cols, h_mat


def _detect_s2(events, entities_by_id, linked_pairs, z_threshold):
    baskets = defaultdict(dict)
    basket_events = defaultdict(dict)
    for ev in events:
        p_hat = ev.get("p_hat")
        if p_hat is None:
            continue
        residual = float(p_hat) - float(ev["correctness"])
        if residual <= RESIDUAL_FLOOR:
            continue
        bkey = ev.get("session_key") or ev["occurred_at"][:10]
        bmap = baskets[bkey]
        emap = basket_events[bkey]
        eid = ev["event_id"]
        for cid in ev["concept_ids"]:
            prev = bmap.get(cid, 0.0)
            if residual > prev:
                bmap[cid] = 1.0 if residual > 1.0 else residual
                emap[cid] = eid

    n_baskets = len(baskets)
    if n_baskets < MIN_S2_BASKETS:
        return {
            "status": "insufficient_data",
            "reason": "insufficient_residual_cooccurrence",
            "basket_count": n_baskets,
            "clusters": [],
        }

    entity_weight = defaultdict(float)
    entity_baskets = defaultdict(int)
    for bmap in baskets.values():
        for cid, w in bmap.items():
            entity_weight[cid] += w
            entity_baskets[cid] += 1

    active = [cid for cid, cnt in entity_baskets.items() if cnt >= MIN_S2_ENTITY_BASKETS]
    if len(active) < 2:
        return {
            "status": "insufficient_data",
            "reason": "insufficient_residual_cooccurrence",
            "basket_count": n_baskets,
            "clusters": [],
        }
    if len(active) > 48:
        active.sort(key=lambda cid: (-entity_weight[cid], cid))
        active = active[:48]
    active_set = set(active)

    pair_joint = defaultdict(float)
    pair_baskets = defaultdict(int)
    pair_events = defaultdict(list)
    for bkey, bmap in baskets.items():
        items = [(cid, w) for cid, w in bmap.items() if cid in active_set]
        if len(items) < 2:
            continue
        if len(items) > 12:
            items.sort(key=lambda p: (-p[1], p[0]))
            items = items[:12]
        items.sort(key=lambda p: p[0])
        emap = basket_events[bkey]
        m = len(items)
        for i in range(m):
            u, wu = items[i]
            eu = emap[u]
            for j in range(i + 1, m):
                v, wv = items[j]
                key = (u, v)
                if key in linked_pairs:
                    continue
                pair_joint[key] += wu * wv
                pair_baskets[key] += 1
                ev_list = pair_events[key]
                if len(ev_list) < 8:
                    ev_list.append(eu)
                    ev_v = emap[v]
                    if ev_v != eu and len(ev_list) < 8:
                        ev_list.append(ev_v)

    sig_pairs = {}
    inv_baskets = 1.0 / n_baskets
    for key, obs in pair_joint.items():
        if pair_baskets[key] < 2:
            continue
        u, v = key
        pu = entity_weight[u] * inv_baskets
        pv = entity_weight[v] * inv_baskets
        puv = obs * inv_baskets
        denom = pu * pv
        if denom <= 0.0 or puv <= denom:
            continue
        pmi = math.log2(puv / denom)
        expected = n_baskets * denom
        var = n_baskets * denom * (1.0 - denom if denom < 0.999999 else 1e-6)
        z = (obs - expected) / math.sqrt(var + 1e-6)
        if z > z_threshold and pmi > 0.0:
            sig_pairs[key] = (pmi, z, pair_baskets[key])

    if not sig_pairs:
        return {
            "status": "observed",
            "basket_count": n_baskets,
            "clusters": [],
        }

    ent_max_z = defaultdict(float)
    for (u, v), (_, z, _) in sig_pairs.items():
        if z > ent_max_z[u]:
            ent_max_z[u] = z
        if z > ent_max_z[v]:
            ent_max_z[v] = z
    top_sig = sorted(ent_max_z.keys(), key=lambda cid: (-ent_max_z[cid], cid))[:24]
    sig_entities = sorted(top_sig)
    ent_index = {cid: idx for idx, cid in enumerate(sig_entities)}
    rows = []
    for bmap in baskets.values():
        row = [bmap.get(cid, 0.0) for cid in sig_entities]
        if any(row):
            rows.append(row)
    if len(rows) > 48:
        rows.sort(key=sum, reverse=True)
        rows = rows[:48]

    rank = min(5, max(1, len(sig_entities) // 2))
    _, h_mat = _nmf_factorize(rows, rank, iters=12)

    factor_members = defaultdict(list)
    for idx, cid in enumerate(sig_entities):
        best_f = max(range(rank), key=lambda f: h_mat[f][idx]) if h_mat else 0
        factor_members[best_f].append((cid, h_mat[best_f][idx] if h_mat else 1.0))

    assigned = {cid: f for f, members in factor_members.items() for cid, _ in members}
    for (u, v), (_, _z, _) in sorted(sig_pairs.items(), key=lambda item: (-item[1][1], item[0])):
        if u not in ent_index or v not in ent_index:
            continue
        fu, fv = assigned[u], assigned[v]
        if len(factor_members[fu]) == 1 and len(factor_members[fv]) >= 1:
            factor_members[fv].append(factor_members[fu].pop())
            assigned[u] = fv
        elif len(factor_members[fv]) == 1 and len(factor_members[fu]) >= 1:
            factor_members[fu].append(factor_members[fv].pop())
            assigned[v] = fu

    clusters = []
    for f, members in factor_members.items():
        m_ids = sorted({cid for cid, _ in members})
        if len(m_ids) < 2:
            continue
        pair_hits = []
        ev_ids = []
        seen_ev = set()
        for i in range(len(m_ids)):
            for j in range(i + 1, len(m_ids)):
                key = (m_ids[i], m_ids[j])
                if key in sig_pairs:
                    pair_hits.append(sig_pairs[key])
                    for eid in pair_events[key]:
                        if eid not in seen_ev and len(ev_ids) < 8:
                            seen_ev.add(eid)
                            ev_ids.append(eid)
        if not pair_hits:
            continue
        avg_pmi = sum(p[0] for p in pair_hits) / len(pair_hits)
        max_z = max(p[1] for p in pair_hits)
        max_baskets = max(p[2] for p in pair_hits)
        cohesion_vals = []
        for cid in m_ids:
            idx = ent_index[cid]
            total_h = sum(h_mat[k][idx] for k in range(rank)) if h_mat else 1.0
            cohesion_vals.append((h_mat[f][idx] / total_h) if total_h > 0.0 else 1.0)
        nmf_cohesion = _clamp(sum(cohesion_vals) / len(cohesion_vals), 0.0, 1.0)
        chapters = {entities_by_id[c]["chapter_id"] for c in m_ids
                    if c in entities_by_id and entities_by_id[c].get("chapter_id")}
        subjects = {entities_by_id[c]["subject_id"] for c in m_ids
                    if c in entities_by_id and entities_by_id[c].get("subject_id")}
        clusters.append({
            "cluster_id": f"coerr:{m_ids[0]}:{m_ids[-1]}",
            "entity_ids": m_ids,
            "pmi_score": _round6(avg_pmi),
            "z_score": _round6(max_z),
            "nmf_cohesion": _round6(nmf_cohesion),
            "cross_chapter": len(chapters) >= 2,
            "cross_subject": len(subjects) >= 2,
            "basket_count": max_baskets,
            "evidence_event_ids": ev_ids,
        })

    clusters.sort(key=lambda cl: (-cl["z_score"], -cl["pmi_score"], cl["cluster_id"]))
    return {
        "status": "observed",
        "basket_count": n_baskets,
        "clusters": clusters[:16],
    }


def _detect_s3(as_of_days, orphan_pages, recent_mistakes, source_fragments, entities, linked_pairs, cfg):
    top_k = cfg.get("top_k_orphans", 5)
    conflict_ceiling = float(cfg.get("conflict_cosine_ceiling", 0.65))
    merge_floor = float(cfg.get("merge_cosine_floor", 0.88))

    norm_mistakes = []
    for item in recent_mistakes[:256]:
        vec = _normalize(item["vector"])
        if vec is None:
            continue
        age_days = max(0.0, as_of_days - _parse_days(item["occurred_at"]))
        weight = float(item["severity"]) * math.exp(-age_days / 14.0)
        norm_mistakes.append((item["event_id"], item["embedding_model"], len(vec), vec, weight))

    orphan_hits = []
    has_vectors = bool(norm_mistakes)
    for page in orphan_pages[:256]:
        pvec = _normalize(page["vector"])
        if pvec is None:
            continue
        has_vectors = True
        pmodel = page["embedding_model"]
        pdim = len(pvec)
        pulls = []
        for eid, mmodel, mdim, mvec, weight in norm_mistakes:
            if mmodel != pmodel or mdim != pdim:
                continue
            cos = _clamp(sum(map(mul, pvec, mvec)), 0.0, 1.0)
            if cos > 0.0:
                pulls.append((cos * weight, cos, weight, eid))
        if not pulls:
            continue
        pulls.sort(key=lambda row: (-row[0], -row[1], row[3]))
        top_pulls = pulls[:3]
        max_cos = max(row[1] for row in top_pulls)
        max_pull = top_pulls[0][0]
        mean_pull = sum(row[0] for row in top_pulls) / len(top_pulls)
        gravity = _clamp(0.6 * max_pull + 0.4 * mean_pull, 0.0, 1.0)
        orphan_hits.append({
            "page_id": page["page_id"],
            "gravity_score": _round6(gravity),
            "max_cosine": _round6(max_cos),
            "matched_mistake_ids": [row[3] for row in top_pulls],
            "updated_at": page["updated_at"],
        })
    orphan_hits.sort(key=lambda hit: (-hit["gravity_score"], -hit["max_cosine"], hit["page_id"]))
    orphan_hits = orphan_hits[:top_k]

    by_concept_frags = defaultdict(list)
    for frag in source_fragments[:256]:
        fvec = _normalize(frag["vector"])
        if fvec is None:
            continue
        has_vectors = True
        entry = (
            frag["item_id"], frag["source_id"], frag["embedding_model"],
            len(fvec), fvec, frag.get("polarity"), bool(frag.get("disputed", False)),
        )
        for cid in frag["concept_ids"]:
            by_concept_frags[cid].append(entry)

    conflict_map = {}
    for cid, entries in by_concept_frags.items():
        if len(entries) < 2:
            continue
        entries = entries[:32]
        m = len(entries)
        for i in range(m):
            a_id, a_src, a_mod, a_dim, a_vec, a_pol, a_disp = entries[i]
            for j in range(i + 1, m):
                b_id, b_src, b_mod, b_dim, b_vec, b_pol, b_disp = entries[j]
                if a_id == b_id or a_src == b_src or a_mod != b_mod or a_dim != b_dim:
                    continue
                cos = _clamp(sum(map(mul, a_vec, b_vec)), -1.0, 1.0)
                opposite = a_pol is not None and b_pol is not None and a_pol != b_pol
                if opposite and cos >= 0.55:
                    kind = "polarity_conflict"
                    tension = _clamp(0.5 + 0.5 * cos, 0.0, 1.0)
                elif cos < conflict_ceiling or a_disp or b_disp:
                    kind = "cross_source_divergence"
                    div = _clamp((conflict_ceiling - cos) / max(0.2, conflict_ceiling), 0.0, 1.0)
                    tension = _clamp(max(div, 0.55 if (a_disp or b_disp) else 0.0), 0.0, 1.0)
                else:
                    continue
                left, right = (entries[i], entries[j]) if a_id < b_id else (entries[j], entries[i])
                pkey = (left[0], right[0])
                existing = conflict_map.get(pkey)
                if existing is None:
                    conflict_map[pkey] = {
                        "left_id": left[0],
                        "right_id": right[0],
                        "left_source_id": left[1],
                        "right_source_id": right[1],
                        "shared_concept_ids": [cid],
                        "cosine": _round6(cos),
                        "tension_score": _round6(tension),
                        "tension_kind": kind,
                    }
                else:
                    if cid not in existing["shared_concept_ids"]:
                        existing["shared_concept_ids"].append(cid)
                    if tension > existing["tension_score"]:
                        existing["tension_score"] = _round6(tension)
                        existing["tension_kind"] = kind

    conflict_pairs = list(conflict_map.values())
    for pair in conflict_pairs:
        pair["shared_concept_ids"].sort()
    conflict_pairs.sort(key=lambda p: (-p["tension_score"], p["left_id"], p["right_id"]))
    conflict_pairs = conflict_pairs[:12]

    by_kind_entities = defaultdict(list)
    for ent in entities[:256]:
        raw_vec = ent.get("vector")
        model = ent.get("embedding_model")
        if raw_vec is None or not model:
            continue
        evec = _normalize(raw_vec)
        if evec is None:
            continue
        has_vectors = True
        by_kind_entities[(ent["kind"], model, len(evec))].append((ent["entity_id"], evec))

    merge_candidates = []
    for (kind, _model, _dim), items in by_kind_entities.items():
        if len(items) < 2:
            continue
        items.sort(key=lambda row: row[0])
        m = len(items)
        for i in range(m):
            u_id, u_vec = items[i]
            for j in range(i + 1, m):
                v_id, v_vec = items[j]
                if u_id == v_id:
                    continue
                cos = _clamp(sum(map(mul, u_vec, v_vec)), -1.0, 1.0)
                if cos >= merge_floor:
                    pkey = (u_id, v_id) if u_id < v_id else (v_id, u_id)
                    merge_candidates.append({
                        "left_id": pkey[0],
                        "right_id": pkey[1],
                        "kind": kind,
                        "cosine": _round6(cos),
                        "already_linked": pkey in linked_pairs,
                    })
    merge_candidates.sort(key=lambda item: (-item["cosine"], item["left_id"], item["right_id"]))
    merge_candidates = merge_candidates[:12]

    if not has_vectors:
        return {
            "status": "unknown",
            "reason": "missing_embeddings",
            "orphan_gravity": [],
            "conflict_pairs": [],
            "merge_candidates": [],
        }
    return {
        "status": "observed",
        "orphan_gravity": orphan_hits,
        "conflict_pairs": conflict_pairs,
        "merge_candidates": merge_candidates,
    }


def derive(payload, method_version=METHOD_VERSION):
    cfg = payload.get("config") or {}
    events = payload["events"]
    entities = payload["entities"]
    entities_by_id = {ent["entity_id"]: ent for ent in entities}
    linked_pairs = set()
    for edge in payload["graph_edges"]:
        u, v = edge["from_id"], edge["to_id"]
        linked_pairs.add((u, v) if u < v else (v, u))

    s1 = _detect_s1(events)
    s2 = _detect_s2(events, entities_by_id, linked_pairs, float(cfg.get("z_threshold", 3.0)))
    s3 = _detect_s3(
        _parse_days(payload["as_of"]),
        payload["orphan_pages"],
        payload["recent_mistakes"],
        payload["source_fragments"],
        entities,
        linked_pairs,
        cfg,
    )
    return {
        "method_version": method_version,
        "as_of": payload["as_of"],
        "event_count": len(events),
        "s1_changepoint": s1,
        "s2_coerror": s2,
        "s3_vector_radar": s3,
    }
