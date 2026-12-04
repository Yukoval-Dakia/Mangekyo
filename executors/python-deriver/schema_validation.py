import json
import re
from math import isfinite
from pathlib import Path

SCHEMA = json.loads(Path(__file__).with_name("schema.json").read_text(encoding="utf-8"))
DEFINITIONS = SCHEMA["$defs"]
DERIVERS = SCHEMA["x-derivers"]

_TS_RE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z\Z")
_REGEX_CACHE = {}
_DAYS_IN_MONTH = (0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


def _is_utc_timestamp(value, ts_cache=None):
    if not isinstance(value, str):
        return False
    if ts_cache is not None:
        cached = ts_cache.get(value)
        if cached is not None:
            return cached
    m = _TS_RE.match(value)
    ok = False
    if m is not None:
        y = int(m.group(1))
        mo = int(m.group(2))
        d = int(m.group(3))
        if y != 0 and 1 <= mo <= 12:
            max_d = 29 if (mo == 2 and (y % 4 == 0 and (y % 100 != 0 or y % 400 == 0))) else _DAYS_IN_MONTH[mo]
            ok = 1 <= d <= max_d and int(m.group(4)) <= 23 and int(m.group(5)) <= 59 and int(m.group(6)) <= 59
    if ts_cache is not None:
        ts_cache[value] = ok
    return ok


def _matches(schema, value, ts_cache=None):
    if "$ref" in schema:
        name = schema["$ref"].removeprefix("#/$defs/")
        return _matches(DEFINITIONS[name], value, ts_cache)
    if "const" in schema:
        expected = schema["const"]
        return type(value) is type(expected) and value == expected
    if "not" in schema and _matches(schema["not"], value, ts_cache):
        return False
    if "anyOf" in schema:
        if not any(_matches(branch, value, ts_cache) for branch in schema["anyOf"]):
            return False
        if "type" not in schema:
            return True
    if "enum" in schema:
        return isinstance(value, str) and value in schema["enum"]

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
                if not _matches(properties[key], field, ts_cache):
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
        item_schema = schema.get("items")
        if item_schema is None:
            return len(value) == 0
        for item in value:
            if not _matches(item_schema, item, ts_cache):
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
        if schema.get("format") == "date-time" and not _is_utc_timestamp(value, ts_cache):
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
    if not _matches(DEFINITIONS["input"], value, {}):
        return False
    if value.get("schema_version") != "v2":
        return True
    if "authorization" not in value:
        return False
    return all("fact_ref" in ev and "attribution_status" in ev for ev in value["events"])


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
    return _matches(DEFINITIONS["output"], value, {}) and _valid_cognition_v4_semantics(value)
