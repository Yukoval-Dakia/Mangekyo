import json
import re
import sys
from math import isfinite
from pathlib import Path

SCHEMA = json.loads(Path(__file__).with_name("schema.json").read_text(encoding="utf-8"))
DEFINITIONS = SCHEMA["$defs"]
DERIVERS = SCHEMA["x-derivers"]

_TS_RE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z\Z")
_CLOCK_RE = re.compile(r"^(?:0|[1-9][0-9]*)\Z")
_REGEX_CACHE = {}
_DAYS_IN_MONTH = (0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
_MAX_REV = 9007199254740991

_NOVELTY = frozenset(("same", "isomorphic", "transfer"))
_ERROR_STAGE = frozenset(("reading", "modeling", "strategy", "execution", "expression"))
_OUTCOME = frozenset(("correct", "incorrect", "partial", "unknown"))
_ITEM_HELP = frozenset(("independent", "hinted", "hint_l1", "hint_l2", "solution_seen"))
_ATTR_STATUS = frozenset(("criterion", "single_kc_fallback", "question_fallback", "unknown"))
_INTERACTION = frozenset(("conjunctive", "compensatory"))
_KC_ROLE = frozenset(("target", "prerequisite"))
_KC_SOURCE = frozenset(("authored", "verified_edge", "question_fallback"))
_ITEM_MODEL_SOURCE = frozenset(("calibrated", "population_prior"))
_KLI_PROFILES = frozenset(("memory_discrimination", "procedural_fluency", "principle_intuition", "open_construction"))
_STUDY_STAGE = frozenset(("learned", "current", "not_started", "excluded"))
_TARGET_LEVEL = frozenset(("school", "exam", "selective", "olympiad"))
_EDGE_KIND = frozenset(("prereq_of", "confuses_with", "subskill_of"))
_AUTH_MODE = frozenset(("pinned", "following", "asof"))

_SLICE_KEYS = frozenset(("schema_version", "clock_watermark", "as_of_at", "authorization", "concept_graph", "events", "omissions", "constraints", "candidate_pool"))
_EVENT_KEYS = frozenset(("ref", "rev", "occurred_at", "concept_ids", "item_novelty", "help_level", "outcome", "score_norm", "effective_duration_ms", "confidence", "error_stage", "fact_ref", "item_id", "criteria", "attribution_status", "item_model", "exam_pacing_item", "exam_pacing", "claim_ids", "representation", "context", "method"))
_CRITERION_KEYS = frozenset(("criterion_id", "input_refs", "earned", "maximum", "outcome", "score_norm", "interaction", "kc_links", "evaluator", "error_stage"))
_KC_LINK_KEYS = frozenset(("kc_id", "weight", "role", "source"))
_INPUT_REF_KEYS = frozenset(("slot_id", "path"))
_EVALUATOR_KEYS = frozenset(("id", "version"))
_FACT_REF_KEYS = frozenset(("id", "rev"))
_ITEM_MODEL_KEYS = frozenset(("discrimination", "difficulty", "guess", "slip", "source"))
_NODE_KEYS = frozenset(("kc_id", "kli_profile", "study_stage", "target_level"))
_EDGE_KEYS = frozenset(("from_kc_id", "to_kc_id", "kind", "weight", "verified", "ref"))
_AUTH_KEYS = frozenset(("purpose", "recipient_id", "inputs"))
_AUTH_INPUT_KEYS = frozenset(("ref", "access_epoch", "mode", "sticky"))
_OMISSION_KEYS = frozenset(("ref", "item_id", "reason"))
_CONSTRAINTS_KEYS = frozenset(("budget_min", "locks", "deadlines"))
_DEADLINE_KEYS = frozenset(("ref", "at"))
_CANDIDATE_KEYS = frozenset(("ref", "concept_ids", "item_novelty", "est_min", "item_id", "item_model", "criteria", "representation", "context", "method"))
_EXAM_PACING_KEYS = frozenset(("paper_key", "scale_key", "score"))


def _is_utc_timestamp(value):
    if not isinstance(value, str):
        return False
    m = _TS_RE.match(value)
    if m is None:
        return False
    y = int(m.group(1))
    if y == 0:
        return False
    mo = int(m.group(2))
    if mo < 1 or mo > 12:
        return False
    d = int(m.group(3))
    max_d = 29 if (mo == 2 and (y % 4 == 0 and (y % 100 != 0 or y % 400 == 0))) else _DAYS_IN_MONTH[mo]
    if d < 1 or d > max_d:
        return False
    return int(m.group(4)) <= 23 and int(m.group(5)) <= 59 and int(m.group(6)) <= 59


def _is_text(v):
    return isinstance(v, str) and len(v) > 0


def _is_num(v):
    return type(v) in (int, float) and isfinite(v)


def _is_prob(v):
    return type(v) in (int, float) and isfinite(v) and 0 <= v <= 1


def _is_nonneg(v):
    return type(v) in (int, float) and isfinite(v) and v >= 0


def _is_rev(v):
    if type(v) is int:
        return 1 <= v <= _MAX_REV
    return type(v) is float and isfinite(v) and v.is_integer() and 1 <= v <= _MAX_REV


def _is_refs(v):
    if not isinstance(v, list):
        return False
    for item in v:
        if not isinstance(item, str) or not item:
            return False
    return True


def _is_fact_ref(v):
    return (
        isinstance(v, dict)
        and len(v) == 2
        and "id" in v
        and "rev" in v
        and _is_text(v["id"])
        and _is_rev(v["rev"])
    )


def _is_item_model(v):
    if not isinstance(v, dict) or len(v) != 5:
        return False
    for k in v:
        if k not in _ITEM_MODEL_KEYS:
            return False
    disc = v["discrimination"]
    diff = v["difficulty"]
    g = v["guess"]
    s = v["slip"]
    return (
        _is_num(disc) and 0.25 <= disc <= 4
        and _is_num(diff) and -6 <= diff <= 6
        and _is_num(g) and 0 <= g <= 0.4
        and _is_num(s) and 0 <= s <= 0.4
        and v["source"] in _ITEM_MODEL_SOURCE
    )


def _is_kc_link(v):
    if not isinstance(v, dict) or len(v) != 4:
        return False
    for k in v:
        if k not in _KC_LINK_KEYS:
            return False
    return (
        _is_text(v["kc_id"])
        and _is_prob(v["weight"])
        and v["role"] in _KC_ROLE
        and v["source"] in _KC_SOURCE
    )


def _is_criterion(v):
    if not isinstance(v, dict):
        return False
    for k in v:
        if k not in _CRITERION_KEYS:
            return False
    if not ("criterion_id" in v and "input_refs" in v and "earned" in v and "maximum" in v
            and "outcome" in v and "kc_links" in v and "evaluator" in v):
        return False
    if not _is_text(v["criterion_id"]) or v["outcome"] not in _OUTCOME:
        return False
    earned = v["earned"]
    maximum = v["maximum"]
    if earned is not None and not _is_num(earned):
        return False
    if maximum is not None and not _is_num(maximum):
        return False
    irefs = v["input_refs"]
    if not isinstance(irefs, list):
        return False
    for ir in irefs:
        if not (isinstance(ir, dict) and len(ir) == 2 and "slot_id" in ir and "path" in ir
                and _is_text(ir["slot_id"]) and isinstance(ir["path"], str)):
            return False
    links = v["kc_links"]
    if not isinstance(links, list):
        return False
    for lnk in links:
        if not _is_kc_link(lnk):
            return False
    ev = v["evaluator"]
    if not (isinstance(ev, dict) and len(ev) == 2 and "id" in ev and "version" in ev
            and _is_text(ev["id"]) and _is_text(ev["version"])):
        return False
    if "score_norm" in v and not _is_prob(v["score_norm"]):
        return False
    if "interaction" in v and v["interaction"] not in _INTERACTION:
        return False
    if "error_stage" in v and v["error_stage"] not in _ERROR_STAGE:
        return False
    return True


def _is_event(v, ts_cache):
    if not isinstance(v, dict):
        return False
    for k in v:
        if k not in _EVENT_KEYS:
            return False
    if not ("ref" in v and "rev" in v and "occurred_at" in v and "concept_ids" in v
            and "item_novelty" in v and "help_level" in v and "outcome" in v and "claim_ids" in v):
        return False
    if not (_is_text(v["ref"]) and _is_rev(v["rev"])):
        return False
    occ = v["occurred_at"]
    ok_ts = ts_cache.get(occ)
    if ok_ts is None:
        ok_ts = _is_utc_timestamp(occ)
        ts_cache[occ] = ok_ts
    if not ok_ts:
        return False
    cids = v["concept_ids"]
    clids = v["claim_ids"]
    if not (_is_refs(cids) and _is_refs(clids)):
        return False
    if v["item_novelty"] not in _NOVELTY or v["outcome"] not in _OUTCOME:
        return False
    hl = v["help_level"]
    if not _is_text(hl):
        return False
    has_ep = "exam_pacing" in v
    has_epi = "exam_pacing_item" in v
    if hl in _ITEM_HELP:
        if has_epi:
            return False
    elif hl == "unknown":
        if v["outcome"] != "unknown" or len(cids) != 0 or has_ep == has_epi:
            return False
        if has_epi and ("score_norm" in v or len(clids) != 0):
            return False
    else:
        return False
    if "score_norm" in v and not _is_prob(v["score_norm"]):
        return False
    if "effective_duration_ms" in v and not _is_nonneg(v["effective_duration_ms"]):
        return False
    if "confidence" in v and not _is_prob(v["confidence"]):
        return False
    if "error_stage" in v and v["error_stage"] not in _ERROR_STAGE:
        return False
    if "fact_ref" in v and not _is_fact_ref(v["fact_ref"]):
        return False
    if "item_id" in v and not _is_text(v["item_id"]):
        return False
    if "attribution_status" in v and v["attribution_status"] not in _ATTR_STATUS:
        return False
    if "item_model" in v and not _is_item_model(v["item_model"]):
        return False
    if "representation" in v and not _is_text(v["representation"]):
        return False
    if "context" in v and not _is_text(v["context"]):
        return False
    if "method" in v and not _is_text(v["method"]):
        return False
    if "criteria" in v:
        crits = v["criteria"]
        if not isinstance(crits, list):
            return False
        for c in crits:
            if not _is_criterion(c):
                return False
    if has_ep:
        ep = v["exam_pacing"]
        if not isinstance(ep, dict):
            return False
        for k in ep:
            if k not in _EXAM_PACING_KEYS:
                return False
        if "paper_key" in ep and not _is_text(ep["paper_key"]):
            return False
        if "scale_key" in ep and not _is_text(ep["scale_key"]):
            return False
        if "score" in ep and not _matches(DEFINITIONS["examScore"], ep["score"]):
            return False
    if has_epi and not _matches(DEFINITIONS["itemPacing"], v["exam_pacing_item"]):
        return False
    return True


def _matches(schema, value):
    if "$ref" in schema:
        name = schema["$ref"].removeprefix("#/$defs/")
        return _matches(DEFINITIONS[name], value)
    if "const" in schema:
        return value is schema["const"]
    if "not" in schema and _matches(schema["not"], value):
        return False
    if "anyOf" in schema:
        if not any(_matches(branch, value) for branch in schema["anyOf"]):
            return False
        if "type" not in schema:
            return True
    if "enum" in schema:
        return value in schema["enum"]

    kind = schema["type"]
    if kind == "object":
        if not isinstance(value, dict):
            return False
        properties = schema.get("properties", {})
        for key in schema.get("required", ()):
            if key not in value:
                return False
        allow_extra = schema.get("additionalProperties", True)
        for key, field in value.items():
            if key in properties:
                if not _matches(properties[key], field):
                    return False
            elif not allow_extra:
                return False
        if schema is DEFINITIONS["examScore"] and value["earned"] > value["maximum"]:
            return False
        if schema is DEFINITIONS["itemPacing"] and value["position"] > value["item_count"]:
            return False
        return True
    if kind == "array":
        if not isinstance(value, list):
            return False
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            return False
        item_schema = schema["items"]
        for item in value:
            if not _matches(item_schema, item):
                return False
        return True
    if kind == "null":
        return value is None
    if kind == "boolean":
        return type(value) is bool
    if kind == "string":
        if not isinstance(value, str) or len(value) < schema.get("minLength", 0):
            return False
        pat = schema.get("pattern")
        if pat is not None:
            compiled = _REGEX_CACHE.get(pat)
            if compiled is None:
                compiled = re.compile(pat)
                _REGEX_CACHE[pat] = compiled
            if compiled.search(value) is None:
                return False
        if schema.get("format") == "date-time" and not _is_utc_timestamp(value):
            return False
        return True
    if kind in ("number", "integer"):
        if type(value) not in (int, float) or not isfinite(value):
            return False
        if kind == "integer" and int(value) != value:
            return False
        if "minimum" in schema and value < schema["minimum"]:
            return False
        if "maximum" in schema and value > schema["maximum"]:
            return False
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            return False
        return True
    return False


def is_evidence_slice(value):
    if not isinstance(value, dict):
        return False
    for k in value:
        if k not in _SLICE_KEYS:
            return False
    if not ("clock_watermark" in value and "as_of_at" in value and "events" in value
            and "constraints" in value and "candidate_pool" in value):
        return False
    cw = value["clock_watermark"]
    if not isinstance(cw, str) or _CLOCK_RE.match(cw) is None:
        return False
    if not _is_utc_timestamp(value["as_of_at"]):
        return False
    sv = value.get("schema_version")
    if "schema_version" in value and sv != "v2":
        return False
    if "authorization" in value:
        auth = value["authorization"]
        if not isinstance(auth, dict) or len(auth) != 3:
            return False
        for k in auth:
            if k not in _AUTH_KEYS:
                return False
        if not (_is_refs(auth["purpose"]) and _is_text(auth["recipient_id"]) and isinstance(auth["inputs"], list)):
            return False
        for inp in auth["inputs"]:
            if not isinstance(inp, dict) or len(inp) != 4:
                return False
            for k in inp:
                if k not in _AUTH_INPUT_KEYS:
                    return False
            ae = inp["access_epoch"]
            if not (_is_fact_ref(inp["ref"]) and isinstance(ae, str) and _CLOCK_RE.match(ae) is not None
                    and inp["mode"] in _AUTH_MODE and type(inp["sticky"]) is bool):
                return False
    if "concept_graph" in value:
        cg = value["concept_graph"]
        if not (isinstance(cg, dict) and len(cg) == 2 and "nodes" in cg and "edges" in cg
                and isinstance(cg["nodes"], list) and isinstance(cg["edges"], list)):
            return False
        for nd in cg["nodes"]:
            if not isinstance(nd, dict):
                return False
            for k in nd:
                if k not in _NODE_KEYS:
                    return False
            if not ("kc_id" in nd and "kli_profile" in nd and _is_text(nd["kc_id"]) and nd["kli_profile"] in _KLI_PROFILES):
                return False
            if "study_stage" in nd and nd["study_stage"] not in _STUDY_STAGE:
                return False
            if "target_level" in nd and nd["target_level"] not in _TARGET_LEVEL:
                return False
        for ed in cg["edges"]:
            if not isinstance(ed, dict) or len(ed) != 6:
                return False
            for k in ed:
                if k not in _EDGE_KEYS:
                    return False
            if not (_is_text(ed["from_kc_id"]) and _is_text(ed["to_kc_id"]) and ed["kind"] in _EDGE_KIND
                    and _is_prob(ed["weight"]) and type(ed["verified"]) is bool and _is_fact_ref(ed["ref"])):
                return False
    if "omissions" in value:
        oms = value["omissions"]
        if not isinstance(oms, list):
            return False
        for om in oms:
            if not isinstance(om, dict):
                return False
            for k in om:
                if k not in _OMISSION_KEYS:
                    return False
            if not ("ref" in om and "reason" in om and _is_fact_ref(om["ref"]) and _is_text(om["reason"])):
                return False
            if "item_id" in om and not _is_text(om["item_id"]):
                return False
    cons = value["constraints"]
    if not isinstance(cons, dict) or len(cons) != 3:
        return False
    for k in cons:
        if k not in _CONSTRAINTS_KEYS:
            return False
    bmin = cons["budget_min"]
    if (bmin is not None and not _is_nonneg(bmin)) or not _is_refs(cons["locks"]) or not isinstance(cons["deadlines"], list):
        return False
    for dl in cons["deadlines"]:
        if not (isinstance(dl, dict) and len(dl) == 2 and "ref" in dl and "at" in dl
                and _is_text(dl["ref"]) and _is_utc_timestamp(dl["at"])):
            return False
    pool = value["candidate_pool"]
    if not isinstance(pool, list):
        return False
    for cand in pool:
        if not isinstance(cand, dict):
            return False
        for k in cand:
            if k not in _CANDIDATE_KEYS:
                return False
        if not ("ref" in cand and "concept_ids" in cand and "item_novelty" in cand and "est_min" in cand):
            return False
        est = cand["est_min"]
        if not (_is_text(cand["ref"]) and _is_refs(cand["concept_ids"]) and cand["item_novelty"] in _NOVELTY
                and _is_num(est) and est > 0):
            return False
        if "item_id" in cand and not _is_text(cand["item_id"]):
            return False
        if "item_model" in cand and not _is_item_model(cand["item_model"]):
            return False
        if "criteria" in cand:
            if not isinstance(cand["criteria"], list) or not all(_is_kc_link(l) for l in cand["criteria"]):
                return False
        if "representation" in cand and not _is_text(cand["representation"]):
            return False
        if "context" in cand and not _is_text(cand["context"]):
            return False
        if "method" in cand and not _is_text(cand["method"]):
            return False
    events = value["events"]
    if not isinstance(events, list):
        return False
    is_v2 = sv == "v2"
    if is_v2 and "authorization" not in value:
        return False
    ts_cache = {}
    for ev in events:
        if not _is_event(ev, ts_cache):
            return False
        if is_v2 and ("fact_ref" not in ev or "attribution_status" not in ev):
            return False
    return True


def is_information_gain_result(value):
    return _matches(DEFINITIONS["informationGainResult"], value)


def _valid_parameter_bounds(bounds):
    if not isinstance(bounds, dict):
        return False
    for pair in bounds.values():
        if not isinstance(pair, list) or len(pair) != 2:
            return False
        low, high = pair
        if type(low) not in (int, float) or type(high) not in (int, float):
            return False
        if not isfinite(low) or not isfinite(high) or low > high:
            return False
    return True


def _valid_cognition_v4_semantics(value):
    beliefs = value.get("beliefs_v2")
    if not isinstance(beliefs, list) or "prior_bundle" not in value:
        return False
    state_by_kc = {}
    observed_count = 0
    for belief in beliefs:
        kc_id = belief["kc_id"]
        if kc_id in state_by_kc:
            return False
        state = belief["state"]
        state_by_kc[kc_id] = state
        pfit = belief.get("parameter_fit")
        if pfit is not None and not _valid_parameter_bounds(pfit.get("parameter_bounds")):
            return False
        if state in ("observed", "prior_belief"):
            interval = belief["interval"]
            if len(interval) != 2:
                return False
            low, high = interval
            prob = belief["probability"]
            if low > prob + 1e-9 or prob > high + 1e-9:
                return False
        if state == "observed":
            observed_count += 1
    known_rows = 0
    for row in value["state_vector"]:
        if row["state"] == "known":
            if state_by_kc.get(row["concept_id"]) != "observed":
                return False
            if row["uncertainty"]["low"] > row["uncertainty"]["high"]:
                return False
            known_rows += 1
    if value["state"] == "known" and (observed_count == 0 or known_rows == 0):
        return False
    if value["state"] == "unknown" and known_rows > 0:
        return False
    return True


def is_cognition_result(value):
    if not _matches(DEFINITIONS["output"], value):
        return False
    if value.get("method_version") == "cognition@4":
        return _valid_cognition_v4_semantics(value)
    return True
