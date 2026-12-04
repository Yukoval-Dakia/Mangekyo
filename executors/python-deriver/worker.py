#!/usr/bin/env python3
import json
import sys
from pathlib import Path

# The host starts Python in isolated mode. Load only sibling worker modules.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from schema_validation import DERIVERS, is_cognition_result, is_evidence_slice


def handle(request):
    if not isinstance(request, dict) or not isinstance(request.get("id"), str):
        return {"id": None, "error": "invalid request"}
    request_id = request["id"]
    deriver = request.get("deriver")
    version = DERIVERS.get(deriver) if isinstance(deriver, str) else None
    extra_keys = request.keys() - {"id", "deriver", "input"}
    prior_bundle_mode = request.get("priorBundle") if "priorBundle" in extra_keys else None
    if version is None or not {"id", "deriver", "input"}.issubset(request.keys()) or (extra_keys and extra_keys != {"priorBundle"}):
        return {"id": request_id, "error": "invalid request"}
    if prior_bundle_mode is not None and (prior_bundle_mode not in ("shipped", "builtin") or version not in ("cognition@4", "cognition@6", "cognition@6.1")):
        return {"id": request_id, "error": "invalid request"}

    evidence = request["input"]
    try:
        if version == "intervention-lift@1":
            from intervention_lift import derive
            return {"id": request_id, "value": derive(evidence, method_version=version)}
        if version == "plan/exam-pacing@1":
            import exam_pacing
            if not exam_pacing.is_pacing_input(evidence):
                return {"id": request_id, "error": "invalid exam pacing input"}
            result = exam_pacing.derive(evidence, method_version=version)
            if not exam_pacing.is_pacing_result(result, evidence):
                return {"id": request_id, "error": "invalid exam pacing output"}
            return {"id": request_id, "value": {"kind": "value", "value": result}}
        if version == "plan/exam-pacing@2":
            import exam_pacing
            if not exam_pacing.is_time_value_input(evidence):
                return {"id": request_id, "error": "invalid exam time-value input"}
            return {"id": request_id, "value": {"kind": "value", "value": exam_pacing.derive_time_value(evidence)}}
        if not is_evidence_slice(evidence):
            return {"id": request_id, "error": "invalid CanonicalEvidenceSlice@v1"}
        if version in ("cognition@4", "cognition@6", "cognition@6.1"):
            if version in ("cognition@6", "cognition@6.1"):
                import cognition_v6
                if prior_bundle_mode == "builtin":
                    result = cognition_v6.derive(evidence, prior_bundle_path=None, method_version=version)
                else:
                    result = cognition_v6.derive(evidence, method_version=version)
            else:
                import cognition_v4
                if prior_bundle_mode == "builtin":
                    result = cognition_v4.derive(evidence, prior_bundle_path=None)
                else:
                    result = cognition_v4.derive(evidence)
            if not is_cognition_result(result) or result["method_version"] != version:
                return {"id": request_id, "error": "invalid cognition output"}
            return {"id": request_id, "value": {"kind": "value", "value": result}}
        return {"id": request_id, "error": "unsupported deriver"}
    except Exception:
        return {"id": request_id, "error": "deriver computation failed"}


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
