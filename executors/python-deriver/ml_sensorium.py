"""Pure Python stdlib 0-Token ML sensorium (MAN-680 Wave D1).

Implements S1 (BOCPD + EWMA-CUSUM changepoint & false-mastery detection),
S2 (prediction-residual PMI + lightweight NMF unlinked co-error clustering),
and S3 (cosine-gravity orphan textbook radar, cross-source tension, merge hints).
"""

from collections import defaultdict
import heapq
from itertools import repeat
import math
from operator import mul

from schema_validation import _is_utc_timestamp

METHOD_VERSION = "faculty/ml-sensorium@1"
MIN_S1_SERIES = 6
MIN_S2_BASKETS = 4
MIN_S2_ENTITY_BASKETS = 2
MIN_Z_THRESHOLD = 3.0
RESIDUAL_FLOOR = 0.05
BOCPD_HAZARD = 1.0 / 12.0
BOCPD_LOG_H = math.log(BOCPD_HAZARD)
BOCPD_LOG_1MH = math.log(1.0 - BOCPD_HAZARD)
BOCPD_MAX_WINDOW = 40
BOCPD_BEAM_WIDTH = 6
S3_PHASE_MAX_OPS = 600_000
S3_PHASE_MAX_PAIRS = 4_096
_NUM_TYPES = (int, float)
_BOCPD_INV_K = tuple(1.0 / (1.0 + n) for n in range(BOCPD_MAX_WINDOW + 2))
_BOCPD_LOG_VL = tuple(math.log(1.0 + 1.0 / (1.0 + n)) for n in range(BOCPD_MAX_WINDOW + 2))
_BOCPD_INV_VL = tuple(1.0 / (1.0 + 1.0 / (1.0 + n)) for n in range(BOCPD_MAX_WINDOW + 2))
_BOCPD_LOG_VD = tuple(math.log(0.16 * (1.0 + 1.0 / (1.0 + n))) for n in range(BOCPD_MAX_WINDOW + 2))
_BOCPD_INV_VD = tuple(1.0 / (0.16 * (1.0 + 1.0 / (1.0 + n))) for n in range(BOCPD_MAX_WINDOW + 2))
_BOCPD_PRIOR_CONST = 2.0 * math.log(0.5) - 0.225 * math.log(2.0) - 0.175 * math.log(0.32)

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
    "top_k_orphans", "z_threshold", "conflict_cosine_ceiling",
    "merge_cosine_floor", "graph_edges_truncated",
})


def _is_num(value, low, high):
    return type(value) in _NUM_TYPES and math.isfinite(value) and low <= value <= high


def _is_nonempty_str(value):
    return isinstance(value, str) and len(value) > 0 and not value.isspace()


def _is_str_list(value, max_len=256):
    return (
        isinstance(value, list)
        and len(value) <= max_len
        and all(isinstance(x, str) and len(x) > 0 and not x.isspace() for x in value)
    )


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
            not isinstance(eid, str) or not eid or eid.isspace()
            or not isinstance(fid, str) or not fid or fid.isspace()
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
            if not isinstance(cid, str) or not cid or cid.isspace():
                return False
        itype = ev.get("item_type")
        if itype is not None and (not isinstance(itype, str) or not itype or itype.isspace()):
            return False
        skey = ev.get("session_key")
        if skey is not None and (not isinstance(skey, str) or not skey or skey.isspace()):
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
        if "z_threshold" in cfg and not _is_num(cfg["z_threshold"], MIN_Z_THRESHOLD, 10.0):
            return False
        if "conflict_cosine_ceiling" in cfg and not _is_num(cfg["conflict_cosine_ceiling"], 0.1, 0.9):
            return False
        if "merge_cosine_floor" in cfg and not _is_num(cfg["merge_cosine_floor"], 0.7, 0.99):
            return False
        if "graph_edges_truncated" in cfg and type(cfg["graph_edges_truncated"]) is not bool:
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
    frac = 0.0
    if len(ts) > 20 and ts[19] == ".":
        fstr = ts[20:-1]
        frac = int(fstr) / (10 ** len(fstr))
    a = (14 - mo) // 12
    yy = y + 4800 - a
    mm = mo + 12 * a - 3
    jdn = d + (153 * mm + 2) // 5 + 365 * yy + yy // 4 - yy // 100 + yy // 400 - 32045
    return jdn + (h * 3600 + mi * 60 + s + frac) / 86400.0


def _normalize(vec):
    norm_sq = sum(map(mul, vec, vec))
    if norm_sq <= 0.0 or not math.isfinite(norm_sq):
        return None
    inv = 1.0 / math.sqrt(norm_sq)
    return list(map(mul, vec, repeat(inv)))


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
        lat_pen = 0.0 if lat <= 0.0 else (1.0 if lat >= 3.0 else lat * 0.3333333333333333)
        z_init += 0.58 * c + 0.24 * ind - 0.12 * lat_pen - 0.06 * load
    slow = z_init * 0.3333333333333333
    neg_c = 0.0
    pos_c = 0.0
    peak_idx = 0
    best_stat = 0.0
    idx = 3
    for _, _, c, ind, lat, load in series[3:]:
        lat_pen = 0.0 if lat <= 0.0 else (1.0 if lat >= 3.0 else lat * 0.3333333333333333)
        z = 0.58 * c + 0.24 * ind - 0.12 * lat_pen - 0.06 * load
        diff = z - slow
        neg_c += -diff - 0.10
        if neg_c < 0.0:
            neg_c = 0.0
        elif neg_c > best_stat:
            best_stat = neg_c
            peak_idx = idx
        pos_c += diff - 0.10
        if pos_c < 0.0:
            pos_c = 0.0
        elif pos_c > best_stat:
            best_stat = pos_c
            peak_idx = idx
        slow = 0.85 * slow + 0.15 * z
        idx += 1
    return best_stat, peak_idx


def _run_bocpd_window(window):
    # Pruned Adams & MacKay (2007) BOCPD with precomputed Gaussian tables & log-space normalization.
    exp = math.exp
    log = math.log
    log_h = BOCPD_LOG_H
    log_1mh = BOCPD_LOG_1MH
    inv_k = _BOCPD_INV_K
    log_vl = _BOCPD_LOG_VL
    inv_vl = _BOCPD_INV_VL
    log_vd = _BOCPD_LOG_VD
    inv_vd = _BOCPD_INV_VD
    prior_const = _BOCPD_PRIOR_CONST
    # Tuple layout: (lw, r, ac, bc, ai, bi, nl, sl, nd, sd) with lw first for C-level sort().
    hyps = [(0.0, 0, 1.5, 1.5, 1.5, 1.5, 0, 0.0, 0, 0.0)]
    cp_mass = {}
    for t, row in enumerate(window):
        _, _, c, ind, lat, load = row
        d_load = load - 0.5
        cp_log = log_h + prior_const - 0.1125 * (lat * lat) - 0.546875 * (d_load * d_load)
        max_log = cp_log
        grown = []
        grown_append = grown.append
        omc = 1.0 - c
        omi = 1.0 - ind
        for lw, r, ac, bc, ai, bi, nl, sl, nd, sd in hyps:
            inv_c = 1.0 / (ac + bc)
            inv_i = 1.0 / (ai + bi)
            if c == 1.0:
                lp = log(ac * inv_c)
            elif c == 0.0:
                lp = log(bc * inv_c)
            else:
                lp = c * log(ac * inv_c) + omc * log(bc * inv_c)
            if ind == 1.0:
                lp += log(ai * inv_i)
            elif ind == 0.0:
                lp += log(bi * inv_i)
            else:
                lp += ind * log(ai * inv_i) + omi * log(bi * inv_i)
            dl = lat - sl * inv_k[nl]
            lp -= 0.225 * (log_vl[nl] + (dl * dl) * inv_vl[nl])
            dd = load - (0.5 + sd) * inv_k[nd]
            lp -= 0.175 * (log_vd[nd] + (dd * dd) * inv_vd[nd])
            nlw = lw + log_1mh + lp
            if nlw > max_log:
                max_log = nlw
            grown_append((nlw, r + 1, ac + c, bc + omc, ai + ind, bi + omi, nl + 1, sl + lat, nd + 1, sd + load))
        grown_append((cp_log, 1, 1.5 + c, 1.5 + omc, 1.5 + ind, 1.5 + omi, 1, lat, 1, load))
        probs = [exp(h[0] - max_log) for h in grown]
        total = sum(probs)
        inv_total = 1.0 / total if total > 0.0 else 0.0
        norm_shift = max_log + (log(total) if total > 0.0 else 0.0)
        next_hyps = []
        next_append = next_hyps.append
        longest = None
        longest_r = -1
        for idx, h in enumerate(grown):
            prob = probs[idx] * inv_total
            r = h[1]
            if 2 <= r <= 5:
                start = t - r + 1
                if start >= 3 and prob > cp_mass.get(start, 0.0):
                    cp_mass[start] = prob
            if prob > 1e-5 or r == 1:
                nlw = h[0] - norm_shift
                if nlw < -690.7755:
                    nlw = -690.7755
                nh = (nlw, r, h[2], h[3], h[4], h[5], h[6], h[7], h[8], h[9])
                next_append(nh)
                if r > longest_r:
                    longest_r = r
                    longest = nh
        if len(next_hyps) > BOCPD_BEAM_WIDTH:
            fresh = next_hyps[-1]
            next_hyps.sort(reverse=True)
            kept = next_hyps[:BOCPD_BEAM_WIDTH - 2]
            seen_r = {item[1] for item in kept}
            for extra in (longest, fresh):
                if extra is not None and extra[1] not in seen_r:
                    kept.append(extra)
                    seen_r.add(extra[1])
            hyps = kept
        else:
            hyps = next_hyps
    if not cp_mass:
        return None, 0.0
    best_idx = max(cp_mass.items(), key=lambda pair: (pair[1], -pair[0]))
    return best_idx[0], best_idx[1]


def _window_has_shift_candidate(window):
    # Exact zero-false-negative pre-screen matching _analyze_s1_series classification thresholds.
    n = len(window)
    pc = [0.0] * (n + 1)
    pi = [0.0] * (n + 1)
    sc = 0.0
    si = 0.0
    for idx, row in enumerate(window, 1):
        sc += row[2]
        si += row[3]
        pc[idx] = sc
        pi[idx] = si
    for tau in range(3, n - 1):
        pre_lo = tau - 8 if tau > 8 else 0
        post_hi = tau + 8 if tau + 8 < n else n
        pre_len = tau - pre_lo
        post_len = post_hi - tau
        pre_c = (pc[tau] - pc[pre_lo]) / pre_len
        post_c = (pc[post_hi] - pc[tau]) / post_len
        dc = pre_c - post_c
        if dc >= 0.10 or dc <= -0.25:
            return True
        if pre_c >= 0.72:
            pre_i = (pi[tau] - pi[pre_lo]) / pre_len
            post_i = (pi[post_hi] - pi[tau]) / post_len
            if pre_i - post_i >= 0.25:
                return True
    return False


def _analyze_s1_series(target_kind, target_id, series):
    series.sort()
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
    has_tail_shift = _window_has_shift_candidate(window)
    if not has_tail_shift and cusum_stat < 1.1:
        return None
    rel_idx, cp_prob = _run_bocpd_window(window) if has_tail_shift else (None, 0.0)
    best_tau = offset + rel_idx if rel_idx is not None else None
    if total > BOCPD_MAX_WINDOW and cusum_stat >= 1.1 and peak_idx < offset + 3:
        win_start = max(0, peak_idx - 20)
        win_end = min(total, peak_idx + 20)
        if win_end - win_start >= MIN_S1_SERIES:
            alt_win = series[win_start:win_end]
            if _window_has_shift_candidate(alt_win):
                alt_rel, alt_prob = _run_bocpd_window(alt_win)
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
    assisted_strain = pre_c >= 0.72 and pre_i <= 0.60 and l_rise >= 1.0 and c_drop >= 0.10
    sudden_plateau_drop = pre_c >= 0.80 and post_c <= 0.45 and post_i >= 0.70
    if assisted_collapse or assisted_strain:
        kind = "false_mastery"
    elif sudden_plateau_drop or c_drop >= 0.22 or (pre_c >= 0.72 and i_drop >= 0.25):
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
    by_concept = {}
    by_item_type = {}
    get_c = by_concept.get
    get_t = by_item_type.get
    for ev in events:
        row = (
            ev["occurred_at"], ev["event_id"], ev["correctness"] * 1.0,
            ev["independence"] * 1.0, ev["latency_residual"] * 1.0, ev["load"] * 1.0,
        )
        for cid in ev["concept_ids"]:
            bucket = get_c(cid)
            if bucket is None:
                by_concept[cid] = [row]
            else:
                bucket.append(row)
        itype = ev.get("item_type")
        if itype:
            bucket = get_t(itype)
            if bucket is None:
                by_item_type[itype] = [row]
            else:
                bucket.append(row)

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
        h_cols = [[h_mat[m][j] for m in range(rank)] for j in range(n_cols)]
        for k in range(rank):
            hk = h_mat[k]
            wk = w_cols[k]
            wtw_k = wt_w[k]
            for j in range(n_cols):
                num = sum(map(mul, wk, v_cols[j]))
                den = eps + sum(map(mul, wtw_k, h_cols[j]))
                val = hk[j] * (num / den)
                hk[j] = val
                h_cols[j][k] = val
        h_ht = [[sum(map(mul, h_mat[a], h_mat[b])) for b in range(rank)] for a in range(rank)]
        for i in range(n_rows):
            vi = matrix[i]
            wi = [w_cols[k][i] for k in range(rank)]
            for k in range(rank):
                num = sum(map(mul, vi, h_mat[k]))
                den = eps + sum(map(mul, wi, h_ht[k]))
                w_cols[k][i] = wi[k] * (num / den)
    return w_cols, h_mat


def _detect_s2(events, entities_by_id, linked_pairs, z_threshold, graph_edges_truncated=False):
    z_floor = max(MIN_Z_THRESHOLD, float(z_threshold))
    baskets = {}
    basket_events = {}
    get_b = baskets.get
    for ev in events:
        corr = ev["correctness"]
        if corr >= 0.95:
            continue
        p_hat = ev.get("p_hat")
        if p_hat is None:
            continue
        residual = p_hat - corr
        if residual <= RESIDUAL_FLOOR:
            continue
        bkey = ev.get("session_key") or ev["occurred_at"][:10]
        bmap = get_b(bkey)
        if bmap is None:
            bmap = {}
            emap = {}
            baskets[bkey] = bmap
            basket_events[bkey] = emap
        else:
            emap = basket_events[bkey]
        eid = ev["event_id"]
        capped = 1.0 if residual > 1.0 else residual * 1.0
        for cid in ev["concept_ids"]:
            prev = bmap.get(cid, 0.0)
            if capped > prev:
                bmap[cid] = capped
                emap[cid] = eid

    n_baskets = len(baskets)
    if graph_edges_truncated:
        return {
            "status": "insufficient_data",
            "reason": "graph_edges_truncated",
            "truncated": True,
            "basket_count": n_baskets,
            "clusters": [],
        }
    if n_baskets < MIN_S2_BASKETS:
        return {
            "status": "insufficient_data",
            "reason": "insufficient_residual_cooccurrence",
            "truncated": False,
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
            "truncated": False,
            "basket_count": n_baskets,
            "clusters": [],
        }
    s2_truncated = False
    if len(active) > 48:
        active.sort(key=lambda cid: (-entity_weight[cid], cid))
        active = active[:48]
        s2_truncated = True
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
            s2_truncated = True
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
        if z > z_floor and pmi > 0.0:
            sig_pairs[key] = (pmi, z, pair_baskets[key])

    if not sig_pairs:
        return {
            "status": "observed",
            "truncated": s2_truncated,
            "basket_count": n_baskets,
            "clusters": [],
        }

    ent_max_z = defaultdict(float)
    for (u, v), (_, z, _) in sig_pairs.items():
        if z > ent_max_z[u]:
            ent_max_z[u] = z
        if z > ent_max_z[v]:
            ent_max_z[v] = z
    if len(ent_max_z) > 24:
        s2_truncated = True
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
        s2_truncated = True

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

    if len(clusters) > 16:
        s2_truncated = True
    clusters.sort(key=lambda cl: (-cl["z_score"], -cl["pmi_score"], cl["cluster_id"]))
    return {
        "status": "observed",
        "truncated": s2_truncated,
        "basket_count": n_baskets,
        "clusters": clusters[:16],
    }


def _heap_push_top_k(heap, k, item):
    if len(heap) < k:
        heapq.heappush(heap, item)
    elif item > heap[0]:
        heapq.heapreplace(heap, item)


def _detect_s3(
    as_of_days, orphan_pages, recent_mistakes, source_fragments,
    entities, linked_pairs, cfg, graph_edges_truncated=False,
):
    top_k = cfg.get("top_k_orphans", 5)
    conflict_ceiling = float(cfg.get("conflict_cosine_ceiling", 0.65))
    merge_floor = float(cfg.get("merge_cosine_floor", 0.88))
    s3_truncated = bool(graph_edges_truncated)
    has_vectors = False

    # Phase 1: Orphan gravity is disabled when graph_edges_truncated=True because non-linkage is unverified.
    orphan_hits = []
    if not graph_edges_truncated:
        mistakes_by_md = defaultdict(list)
        if len(recent_mistakes) > 256:
            s3_truncated = True
        for item in recent_mistakes[:256]:
            m_days = _parse_days(item["occurred_at"])
            if m_days > as_of_days:
                continue
            vec = _normalize(item["vector"])
            if vec is None:
                continue
            has_vectors = True
            age_days = as_of_days - m_days
            weight = float(item["severity"]) * math.exp(-age_days / 14.0)
            mistakes_by_md[(item["embedding_model"], len(vec))].append((item["event_id"], vec, weight))

        if len(orphan_pages) > 256:
            s3_truncated = True
        eligible_orphans = []
        for page in orphan_pages[:256]:
            if _parse_days(page["updated_at"]) > as_of_days:
                continue
            pvec = _normalize(page["vector"])
            if pvec is None:
                continue
            has_vectors = True
            eligible_orphans.append(
                (page["page_id"], page["updated_at"], page["embedding_model"], len(pvec), pvec)
            )
        eligible_orphans.sort(key=lambda row: row[0])

        orphan_heap = []
        phase_pairs = 0
        phase_ops = 0
        budget_hit = False
        for p_idx, (page_id, updated_at, pmodel, pdim, pvec) in enumerate(eligible_orphans):
            group_mistakes = mistakes_by_md.get((pmodel, pdim))
            if not group_mistakes:
                continue
            pull_heap = []
            for m_idx, (eid, mvec, weight) in enumerate(group_mistakes):
                if phase_pairs >= S3_PHASE_MAX_PAIRS or phase_ops + pdim > S3_PHASE_MAX_OPS:
                    s3_truncated = True
                    budget_hit = True
                    break
                phase_pairs += 1
                phase_ops += pdim
                cos = _clamp(sum(map(mul, pvec, mvec)), 0.0, 1.0)
                if cos > 0.0:
                    _heap_push_top_k(pull_heap, 3, (cos * weight, cos, -m_idx, eid))
            if pull_heap:
                top_pulls = sorted(pull_heap, key=lambda row: (-row[0], -row[1], row[3]))
                max_cos = max(row[1] for row in top_pulls)
                max_pull = top_pulls[0][0]
                mean_pull = sum(row[0] for row in top_pulls) / len(top_pulls)
                gravity = _clamp(0.6 * max_pull + 0.4 * mean_pull, 0.0, 1.0)
                hit = {
                    "page_id": page_id,
                    "gravity_score": _round6(gravity),
                    "max_cosine": _round6(max_cos),
                    "matched_mistake_ids": [row[3] for row in top_pulls],
                    "updated_at": updated_at,
                }
                _heap_push_top_k(orphan_heap, top_k, (hit["gravity_score"], hit["max_cosine"], -p_idx, hit))
            if budget_hit:
                break
        orphan_hits = [row[3] for row in sorted(orphan_heap, key=lambda row: (-row[0], -row[1], -row[2]))]

    # Phase 2: Cross-source conflict pairs pre-grouped by (model, dim) with pair caching & work budget.
    if len(source_fragments) > 256:
        s3_truncated = True
    frags_by_md_concept = defaultdict(lambda: defaultdict(list))
    for frag in source_fragments[:256]:
        fvec = _normalize(frag["vector"])
        if fvec is None:
            continue
        has_vectors = True
        entry = (
            frag["item_id"], frag["source_id"], fvec,
            frag.get("polarity"), bool(frag.get("disputed", False)),
        )
        by_concept = frags_by_md_concept[(frag["embedding_model"], len(fvec))]
        for cid in frag["concept_ids"]:
            by_concept[cid].append(entry)

    conflict_map = {}
    phase_pairs = 0
    phase_ops = 0
    budget_hit = False
    for (_model, fdim), by_concept in sorted(frags_by_md_concept.items()):
        pair_cache = {}
        for cid, raw_entries in sorted(by_concept.items()):
            if len(raw_entries) < 2:
                continue
            if len(raw_entries) > 32:
                s3_truncated = True
            entries = raw_entries[:32]
            m = len(entries)
            for i in range(m):
                a_id, a_src, a_vec, a_pol, a_disp = entries[i]
                for j in range(i + 1, m):
                    b_id, b_src, b_vec, b_pol, b_disp = entries[j]
                    if a_id == b_id or a_src == b_src:
                        continue
                    left, right = (entries[i], entries[j]) if a_id < b_id else (entries[j], entries[i])
                    pkey = (left[0], right[0])
                    cached = pair_cache.get(pkey)
                    if cached is None:
                        if phase_pairs >= S3_PHASE_MAX_PAIRS or phase_ops + fdim > S3_PHASE_MAX_OPS:
                            s3_truncated = True
                            budget_hit = True
                            break
                        phase_pairs += 1
                        phase_ops += fdim
                        cos = _clamp(sum(map(mul, a_vec, b_vec)), -1.0, 1.0)
                        opposite = a_pol is not None and b_pol is not None and a_pol != b_pol
                        if opposite and cos >= 0.55:
                            cached = ("polarity_conflict", _round6(cos), _round6(_clamp(0.5 + 0.5 * cos, 0.0, 1.0)))
                        elif cos < conflict_ceiling or a_disp or b_disp:
                            div = _clamp((conflict_ceiling - cos) / max(0.2, conflict_ceiling), 0.0, 1.0)
                            ten = _clamp(max(div, 0.55 if (a_disp or b_disp) else 0.0), 0.0, 1.0)
                            cached = ("cross_source_divergence", _round6(cos), _round6(ten))
                        else:
                            cached = False
                        pair_cache[pkey] = cached
                    if not cached:
                        continue
                    kind, rcos, rtension = cached
                    existing = conflict_map.get(pkey)
                    if existing is None:
                        conflict_map[pkey] = {
                            "left_id": left[0],
                            "right_id": right[0],
                            "left_source_id": left[1],
                            "right_source_id": right[1],
                            "shared_concept_ids": [cid],
                            "cosine": rcos,
                            "tension_score": rtension,
                            "tension_kind": kind,
                        }
                    elif cid not in existing["shared_concept_ids"]:
                        existing["shared_concept_ids"].append(cid)
                if budget_hit:
                    break
            if budget_hit:
                break
        if budget_hit:
            break

    conflict_pairs = heapq.nsmallest(
        12,
        conflict_map.values(),
        key=lambda p: (-p["tension_score"], p["left_id"], p["right_id"]),
    )
    for pair in conflict_pairs:
        pair["shared_concept_ids"].sort()

    # Phase 3: Merge candidates pre-grouped by (kind, model, dim) with work budget & bounded heap.
    if len(entities) > 256:
        s3_truncated = True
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

    merge_heap = []
    phase_pairs = 0
    phase_ops = 0
    budget_hit = False
    seq_no = 0
    for (kind, _model, edim), items in sorted(by_kind_entities.items()):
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
                pkey = (u_id, v_id) if u_id < v_id else (v_id, u_id)
                is_linked = pkey in linked_pairs
                if graph_edges_truncated and not is_linked:
                    continue
                if phase_pairs >= S3_PHASE_MAX_PAIRS or phase_ops + edim > S3_PHASE_MAX_OPS:
                    s3_truncated = True
                    budget_hit = True
                    break
                phase_pairs += 1
                phase_ops += edim
                cos = _clamp(sum(map(mul, u_vec, v_vec)), -1.0, 1.0)
                if cos >= merge_floor:
                    rcos = _round6(cos)
                    cand = {
                        "left_id": pkey[0],
                        "right_id": pkey[1],
                        "kind": kind,
                        "cosine": rcos,
                        "already_linked": is_linked,
                    }
                    seq_no += 1
                    _heap_push_top_k(merge_heap, 12, (rcos, -seq_no, cand))
            if budget_hit:
                break
        if budget_hit:
            break
    merge_candidates = [
        row[2] for row in sorted(merge_heap, key=lambda r: (-r[0], r[2]["left_id"], r[2]["right_id"]))
    ]

    if not has_vectors:
        reason = "graph_edges_truncated" if (graph_edges_truncated and orphan_pages) else "missing_embeddings"
        return {
            "status": "unknown",
            "reason": reason,
            "truncated": s3_truncated,
            "orphan_gravity": [],
            "conflict_pairs": [],
            "merge_candidates": [],
        }
    return {
        "status": "observed",
        "truncated": s3_truncated,
        "orphan_gravity": orphan_hits,
        "conflict_pairs": conflict_pairs,
        "merge_candidates": merge_candidates,
    }


def _is_not_after_as_of(ts, as_of_sec, as_of_days):
    prefix = ts[:19]
    if prefix < as_of_sec:
        return True
    if prefix > as_of_sec:
        return False
    return _parse_days(ts) <= as_of_days


def derive(payload, method_version=METHOD_VERSION):
    cfg = payload.get("config") or {}
    as_of = payload["as_of"]
    as_of_len = len(as_of)
    as_of_sec = as_of[:19]
    as_of_days = _parse_days(as_of)
    raw_events = payload["events"]
    events = [
        ev for ev in raw_events
        if (ev["occurred_at"] <= as_of if len(ev["occurred_at"]) == as_of_len
            else _is_not_after_as_of(ev["occurred_at"], as_of_sec, as_of_days))
    ]
    entities = payload["entities"]
    entities_by_id = {ent["entity_id"]: ent for ent in entities}
    linked_pairs = set()
    for edge in payload["graph_edges"]:
        u, v = edge["from_id"], edge["to_id"]
        linked_pairs.add((u, v) if u < v else (v, u))
    graph_edges_truncated = bool(cfg.get("graph_edges_truncated", False))
    z_threshold = max(MIN_Z_THRESHOLD, float(cfg.get("z_threshold", MIN_Z_THRESHOLD)))

    s1 = _detect_s1(events)
    s2 = _detect_s2(events, entities_by_id, linked_pairs, z_threshold, graph_edges_truncated)
    s3 = _detect_s3(
        as_of_days,
        payload["orphan_pages"],
        payload["recent_mistakes"],
        payload["source_fragments"],
        entities,
        linked_pairs,
        cfg,
        graph_edges_truncated,
    )
    return {
        "method_version": method_version,
        "as_of": payload["as_of"],
        "event_count": len(events),
        "s1_changepoint": s1,
        "s2_coerror": s2,
        "s3_vector_radar": s3,
    }
