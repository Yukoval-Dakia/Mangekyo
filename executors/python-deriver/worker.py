#!/usr/bin/env python3
import json
import re
import sys
from pathlib import Path

# The host starts Python in isolated mode. Load only sibling worker modules.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from schema_validation import DERIVERS, is_cognition_result, is_evidence_slice

_CONTROL_WS = re.compile(r"[\x00-\x1f\x7f]+")
_EXTRA_DERIVERS = {
    "faculty/ml-sensorium@1": "faculty/ml-sensorium@1",
    "faculty/long-horizon-mpc@1": "faculty/long-horizon-mpc@1",
}


def _safe_error_detail(exc):
    return _CONTROL_WS.sub(" ", str(exc)).strip()[:200]


def handle(request):
    if not isinstance(request, dict) or not isinstance(request.get("id"), str):
        return {"id": None, "error": "invalid request"}
    request_id = request["id"]
    deriver = request.get("deriver")
    version = (
        DERIVERS.get(deriver) or _EXTRA_DERIVERS.get(deriver)
        if isinstance(deriver, str)
        else None
    )
    extra_keys = request.keys() - {"id", "deriver", "input"}
    prior_bundle_mode = request.get("priorBundle") if "priorBundle" in extra_keys else None
    replay = request.get("replay")
    if "replay" in extra_keys and (
        version not in ("cognition@6", "cognition@6.1") or not isinstance(replay, dict)
        or replay.keys() != {"base", "publish"} or not isinstance(replay["base"], str)
        or type(replay["publish"]) is not bool
    ):
        return {"id": request_id, "error": "invalid request"}
    if version is None or "input" not in request or extra_keys - {"priorBundle", "replay"}:
        return {"id": request_id, "error": "invalid request"}
    if prior_bundle_mode is not None and (prior_bundle_mode not in ("shipped", "builtin") or version not in ("cognition@6", "cognition@6.1")):
        return {"id": request_id, "error": "invalid request"}

    evidence = request["input"]
    try:
        if version == "intervention-lift@1":
            from intervention_lift import derive
            return {"id": request_id, "value": derive(evidence, method_version=version)}
        if version == "intervention-lift@2":
            from intervention_lift import derive2, is_lift2_input
            if not is_lift2_input(evidence):
                return {"id": request_id, "error": "invalid intervention-lift@2 input"}
            return {"id": request_id, "value": derive2(evidence, method_version=version)}
        if version == "plan/exam-pacing@1":
            import exam_pacing
            if not exam_pacing.is_pacing_input(evidence):
                return {"id": request_id, "error": "invalid exam pacing input"}
            return {"id": request_id, "value": {"kind": "value", "value": exam_pacing.derive(evidence, method_version=version)}}
        if version == "plan/exam-pacing@2":
            import exam_pacing
            if not exam_pacing.is_time_value_input(evidence):
                return {"id": request_id, "error": "invalid exam time-value input"}
            return {"id": request_id, "value": {"kind": "value", "value": exam_pacing.derive_time_value(evidence)}}
        if version == "faculty/ml-sensorium@1":
            import ml_sensorium
            if not ml_sensorium.is_sensorium_input(evidence):
                return {"id": request_id, "error": "invalid ml-sensorium input"}
            result = ml_sensorium.derive(evidence, method_version=version)
            return {"id": request_id, "value": {"kind": "value", "value": result}}
        if version == "faculty/long-horizon-mpc@1":
            import long_horizon_mpc
            if not long_horizon_mpc.is_long_horizon_input(evidence):
                return {"id": request_id, "error": "invalid long-horizon mpc input"}
            return {
                "id": request_id,
                "value": {"kind": "value", "value": long_horizon_mpc.derive(evidence, method_version=version)},
            }
        if not is_evidence_slice(evidence):
            return {"id": request_id, "error": "invalid CanonicalEvidenceSlice@v1"}
        if version in ("cognition@6", "cognition@6.1"):
            import cognition_v6
            options = {"prior_bundle_path": None} if prior_bundle_mode == "builtin" else {}
            result = cognition_v6.derive(evidence, method_version=version, replay=replay, **options)
            if not is_cognition_result(result) or result["method_version"] != version:
                return {"id": request_id, "error": "invalid cognition output"}
            response = {"id": request_id, "value": {"kind": "value", "value": result}}
            if replay is not None:
                del replay["base"]
                response["replay"] = replay
            return response
        return {"id": request_id, "error": "unsupported deriver"}
    except Exception as exc:
        return {"id": request_id, "error": type(exc).__name__, "detail": _safe_error_detail(exc)}


def main():
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except (ValueError, RecursionError):
            response = {"id": None, "error": "invalid JSON"}
        else:
            response = handle(request)
        sys.stdout.write(json.dumps(response, allow_nan=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
