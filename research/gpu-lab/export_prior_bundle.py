"""Deterministic §7.3 versioned JSON prior bundle exporter & pure-stdlib verifier.

STRICTLY PURE PYTHON STDLIB (zero torch/numpy/scipy/network dependencies).
Canonical content_hash rule (byte-exact alignment with Wave B-1):
  Copy the bundle dict, delete ONLY `"content_hash"` and `"review_status"` from
  `provenance` (preserving `"created_at"`, `"dataset_manifest_hash"`, `"sweep_report_hash"`,
  and every other field), serialize with
  `json.dumps(cleaned, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")`,
  compute SHA-256 hex digest, and prefix with `"sha256:"`.
  Changing `provenance.review_status` from `"pending"` to `"approved"` during human
  review therefore preserves the checksum cleanly.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any

from dataset_splits import KLI_PROFILES

PRIOR_BUNDLE_VERSION = "kli-population-v1"
DECIMAL_PLACES = 6
SHA256_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
ALLOWED_REVIEW_STATUSES = ("pending", "approved", "rejected")
ALLOWED_CALIBRATION_STATUSES = ("review_required", "calibrated", "unknown")

KLI_PARAM_BOUNDS: dict[str, tuple[float, float, bool]] = {
    # (min_val, max_val, strict_lower)
    "mu": (-6.0, 6.0, False),
    "tau": (0.0, 5.0, True),
    "kappa": (0.0, 50.0, True),
    "gamma": (0.0, 3.0, True),
    "psi": (0.0, 5.0, True),
}

IRT_PARAM_BOUNDS: dict[str, tuple[float, float]] = {
    "discrimination": (0.25, 4.0),
    "difficulty": (-6.0, 6.0),
    "guess": (0.0, 0.4),
    "slip": (0.0, 0.4),
}


class PriorBundleValidationError(ValueError):
    """Raised when a §7.3 prior bundle fails schema, parameter-bound, or checksum verification."""


def compute_file_sha256(path: str | Path) -> str:
    """Compute canonical `sha256:<64hex>` digest of raw UTF-8 file bytes."""
    file_path = Path(path)
    if not file_path.is_file():
        raise PriorBundleValidationError(f"Provenance source file not found: {file_path}")
    return "sha256:" + hashlib.sha256(file_path.read_bytes()).hexdigest()


def compute_canonical_sha256(obj: Any) -> str:
    """Compute deterministic `sha256:<64hex>` over normalized canonical JSON."""
    normalized = normalize_value(obj)
    payload = json.dumps(
        normalized,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def normalize_value(value: Any) -> Any:
    """Recursively round floats to fixed 6-decimal precision and sort dict keys deterministically."""
    if isinstance(value, bool) or value is None or isinstance(value, (int, str)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise PriorBundleValidationError(f"Non-finite float value is forbidden in prior bundle: {value}")
        rounded = round(value, DECIMAL_PLACES)
        return 0.0 if rounded == 0.0 else rounded
    if isinstance(value, (list, tuple)):
        return [normalize_value(item) for item in value]
    if isinstance(value, dict):
        return {str(k): normalize_value(v) for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))}
    raise PriorBundleValidationError(f"Unsupported value type in prior bundle: {type(value).__name__}")


def compute_prior_bundle_content_hash(bundle: dict[str, Any]) -> str:
    """Compute Wave B-1 aligned canonical SHA-256 content_hash (excluding ONLY content_hash & review_status)."""
    cleaned = copy.deepcopy(bundle)
    prov = cleaned.get("provenance")
    if isinstance(prov, dict):
        prov.pop("content_hash", None)
        prov.pop("review_status", None)
    payload = json.dumps(
        cleaned,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def build_prior_bundle(
    *,
    generator: dict[str, Any],
    datasets: list[dict[str, Any]],
    kli_profiles: dict[str, dict[str, float]],
    irt_prior: dict[str, dict[str, Any]],
    calibration_metrics: dict[str, float],
    confidence_bounds: dict[str, Any],
    shadow_summary: dict[str, Any],
    dataset_manifest_hash: str,
    sweep_report_hash: str,
    created_at: str = "2026-11-28T00:00:00Z",
    calibration_status: str = "review_required",
    review_status: str = "pending",
) -> dict[str, Any]:
    """Assemble and checksum a deterministic §7.3 prior bundle bound to notebook, manifest, and sweep digests."""
    ordered_datasets = sorted(
        [
            {
                "id": str(ds["id"]),
                "license": str(ds["license"]),
                "split_hash": str(ds["split_hash"]),
                "counts": {
                    "train": int(ds["counts"]["train"]),
                    "valid": int(ds["counts"]["valid"]),
                    "test": int(ds["counts"]["test"]),
                },
            }
            for ds in datasets
        ],
        key=lambda item: item["id"],
    )

    ordered_kli = {
        kli: {
            p: float(kli_profiles[kli][p])
            for p in ("mu", "tau", "kappa", "gamma", "psi")
        }
        for kli in KLI_PROFILES
    }

    ordered_irt = {
        key: {
            "mean": float(irt_prior[key]["mean"]),
            "interval": [float(irt_prior[key]["interval"][0]), float(irt_prior[key]["interval"][1])],
        }
        for key in ("discrimination", "difficulty", "guess", "slip")
    }

    gen_payload: dict[str, Any] = {
        "notebook": str(generator["notebook"]),
        "notebook_hash": str(generator["notebook_hash"]),
        "runtime": str(generator["runtime"]),
        "seed": int(generator["seed"]),
    }

    bundle: dict[str, Any] = normalize_value({
        "prior_bundle_version": PRIOR_BUNDLE_VERSION,
        "generator": gen_payload,
        "datasets": ordered_datasets,
        "kli_profiles": ordered_kli,
        "irt_prior": ordered_irt,
        "calibration": {
            "status": str(calibration_status),
            "metrics": {
                "brier": float(calibration_metrics["brier"]),
                "logloss": float(calibration_metrics["logloss"]),
                "ece": float(calibration_metrics["ece"]),
            },
            "confidence_bounds": confidence_bounds,
            "shadow_summary": shadow_summary,
        },
        "provenance": {
            "created_at": str(created_at),
            "dataset_manifest_hash": str(dataset_manifest_hash),
            "review_status": str(review_status),
            "sweep_report_hash": str(sweep_report_hash),
        },
    })
    bundle["provenance"]["content_hash"] = compute_prior_bundle_content_hash(bundle)
    bundle = normalize_value(bundle)
    return bundle


def export_prior_bundle(bundle: dict[str, Any], output_path: str | Path) -> Path:
    """Write canonical UTF-8 JSON prior bundle with fixed key ordering and verify immediately."""
    target = Path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(bundle, sort_keys=True, indent=2, ensure_ascii=False) + "\n"
    target.write_text(text, encoding="utf-8")
    verify_prior_bundle_stdlib(target)
    return target


def _assert_finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise PriorBundleValidationError(f"{label} must be a finite number; got {value!r}")
    return float(value)


def _assert_sha256(value: Any, label: str) -> str:
    if not isinstance(value, str) or not SHA256_RE.match(value):
        raise PriorBundleValidationError(f"{label} must match sha256:<64hex>; got {value!r}")
    return value


def verify_prior_bundle_stdlib(path: str | Path) -> dict[str, Any]:
    """Pure Python stdlib verifier (zero torch/numpy/scipy/network) for §7.3 & §7.4 compliance."""
    bundle_path = Path(path)
    if not bundle_path.is_file():
        raise PriorBundleValidationError(f"Prior bundle file not found: {bundle_path}")

    raw_bytes = bundle_path.read_bytes()
    try:
        bundle = json.loads(raw_bytes.decode("utf-8"))
    except Exception as exc:
        raise PriorBundleValidationError(f"Invalid UTF-8 JSON in {bundle_path}: {exc}") from exc

    if not isinstance(bundle, dict):
        raise PriorBundleValidationError("Prior bundle root must be a JSON object.")

    required_top = (
        "prior_bundle_version",
        "generator",
        "datasets",
        "kli_profiles",
        "irt_prior",
        "calibration",
        "provenance",
    )
    for key in required_top:
        if key not in bundle:
            raise PriorBundleValidationError(f"Missing required top-level field '{key}'.")

    if bundle["prior_bundle_version"] != PRIOR_BUNDLE_VERSION:
        raise PriorBundleValidationError(
            f"Unsupported prior_bundle_version: {bundle['prior_bundle_version']!r} (expected {PRIOR_BUNDLE_VERSION!r})."
        )

    gen = bundle["generator"]
    if not isinstance(gen, dict) or not isinstance(gen.get("notebook"), str) or not gen["notebook"].strip():
        raise PriorBundleValidationError("generator.notebook must be a non-empty string.")
    _assert_sha256(gen.get("notebook_hash"), "generator.notebook_hash")
    if not isinstance(gen.get("runtime"), str) or not gen["runtime"].strip():
        raise PriorBundleValidationError("generator.runtime must be a non-empty string.")
    if isinstance(gen.get("seed"), bool) or not isinstance(gen.get("seed"), int):
        raise PriorBundleValidationError("generator.seed must be an integer.")

    datasets = bundle["datasets"]
    if not isinstance(datasets, list) or not datasets:
        raise PriorBundleValidationError("datasets must be a non-empty list.")
    ds_ids: list[str] = []
    for idx, ds in enumerate(datasets):
        if not isinstance(ds, dict):
            raise PriorBundleValidationError(f"datasets[{idx}] must be an object.")
        for field in ("id", "license", "split_hash", "counts"):
            if field not in ds:
                raise PriorBundleValidationError(f"datasets[{idx}] missing field '{field}'.")
        if not isinstance(ds["id"], str) or not ds["id"].strip():
            raise PriorBundleValidationError(f"datasets[{idx}].id must be a non-empty string.")
        if not isinstance(ds["license"], str) or not ds["license"].strip():
            raise PriorBundleValidationError(f"datasets[{idx}].license must be a non-empty string.")
        _assert_sha256(ds["split_hash"], f"datasets[{idx}].split_hash")
        counts = ds["counts"]
        if not isinstance(counts, dict):
            raise PriorBundleValidationError(f"datasets[{idx}].counts must be an object.")
        for part in ("train", "valid", "test"):
            c = counts.get(part)
            if isinstance(c, bool) or not isinstance(c, int) or c < 0:
                raise PriorBundleValidationError(f"datasets[{idx}].counts.{part} must be a non-negative integer.")
        ds_ids.append(ds["id"])
    if ds_ids != sorted(ds_ids) or len(set(ds_ids)) != len(ds_ids):
        raise PriorBundleValidationError("datasets must be sorted by unique 'id'.")

    kli_profiles = bundle["kli_profiles"]
    if not isinstance(kli_profiles, dict) or set(kli_profiles.keys()) != set(KLI_PROFILES):
        raise PriorBundleValidationError(f"kli_profiles must contain exact keys {KLI_PROFILES}.")
    for kli in KLI_PROFILES:
        row = kli_profiles[kli]
        if not isinstance(row, dict) or set(row.keys()) != set(KLI_PARAM_BOUNDS.keys()):
            raise PriorBundleValidationError(f"kli_profiles.{kli} must contain exact keys {tuple(KLI_PARAM_BOUNDS)}.")
        for p_name, (lo, hi, strict_lo) in KLI_PARAM_BOUNDS.items():
            val = _assert_finite_number(row[p_name], f"kli_profiles.{kli}.{p_name}")
            if (strict_lo and val <= lo) or (not strict_lo and val < lo) or val > hi:
                raise PriorBundleValidationError(f"kli_profiles.{kli}.{p_name}={val} out of bounds [{lo}, {hi}].")

    irt = bundle["irt_prior"]
    if not isinstance(irt, dict) or set(irt.keys()) != set(IRT_PARAM_BOUNDS.keys()):
        raise PriorBundleValidationError(f"irt_prior must contain exact keys {tuple(IRT_PARAM_BOUNDS)}.")
    for p_name, (lo, hi) in IRT_PARAM_BOUNDS.items():
        entry = irt[p_name]
        if not isinstance(entry, dict) or set(entry.keys()) != {"mean", "interval"}:
            raise PriorBundleValidationError(f"irt_prior.{p_name} must contain exact keys ('mean', 'interval').")
        mean_v = _assert_finite_number(entry["mean"], f"irt_prior.{p_name}.mean")
        interval = entry["interval"]
        if not isinstance(interval, list) or len(interval) != 2:
            raise PriorBundleValidationError(f"irt_prior.{p_name}.interval must be a [low, high] list.")
        iv_lo = _assert_finite_number(interval[0], f"irt_prior.{p_name}.interval[0]")
        iv_hi = _assert_finite_number(interval[1], f"irt_prior.{p_name}.interval[1]")
        if not (lo <= iv_lo <= mean_v <= iv_hi <= hi):
            raise PriorBundleValidationError(
                f"irt_prior.{p_name} violates ordering/bounds: {lo} <= {iv_lo} <= {mean_v} <= {iv_hi} <= {hi}."
            )
    if irt["guess"]["mean"] + irt["slip"]["mean"] > 0.8 + 1e-9:
        raise PriorBundleValidationError("irt_prior.guess.mean + irt_prior.slip.mean must be <= 0.8.")

    cal = bundle["calibration"]
    if not isinstance(cal, dict):
        raise PriorBundleValidationError("calibration must be an object.")
    if cal.get("status") not in ALLOWED_CALIBRATION_STATUSES:
        raise PriorBundleValidationError(f"Invalid calibration.status: {cal.get('status')!r}")
    metrics = cal.get("metrics")
    if not isinstance(metrics, dict):
        raise PriorBundleValidationError("calibration.metrics must be an object.")
    for m_name in ("brier", "logloss", "ece"):
        m_val = _assert_finite_number(metrics.get(m_name), f"calibration.metrics.{m_name}")
        if m_val < 0.0:
            raise PriorBundleValidationError(f"calibration.metrics.{m_name} must be >= 0.")
    if not isinstance(cal.get("confidence_bounds"), dict) or not isinstance(cal.get("shadow_summary"), dict):
        raise PriorBundleValidationError("calibration.confidence_bounds and shadow_summary must be objects.")

    prov = bundle["provenance"]
    if not isinstance(prov, dict):
        raise PriorBundleValidationError("provenance must be an object.")
    if prov.get("review_status") not in ALLOWED_REVIEW_STATUSES:
        raise PriorBundleValidationError(f"Invalid provenance.review_status: {prov.get('review_status')!r}")
    if not isinstance(prov.get("created_at"), str) or not prov["created_at"].strip():
        raise PriorBundleValidationError("provenance.created_at must be a non-empty ISO string.")
    _assert_sha256(prov.get("dataset_manifest_hash"), "provenance.dataset_manifest_hash")
    _assert_sha256(prov.get("sweep_report_hash"), "provenance.sweep_report_hash")
    recorded_hash = _assert_sha256(prov.get("content_hash"), "provenance.content_hash")

    recomputed_hash = compute_prior_bundle_content_hash(bundle)
    if recorded_hash != recomputed_hash:
        raise PriorBundleValidationError(
            f"provenance.content_hash mismatch: recorded={recorded_hash} != recomputed={recomputed_hash}"
        )

    # Confirm Wave B-1 review_status transition invariance ("pending" -> "approved" keeps hash identical).
    approved_copy = copy.deepcopy(bundle)
    approved_copy["provenance"]["review_status"] = "approved"
    if compute_prior_bundle_content_hash(approved_copy) != recorded_hash:
        raise PriorBundleValidationError("content_hash failed review_status invariance check.")

    return {
        "valid": True,
        "path": str(bundle_path),
        "prior_bundle_version": bundle["prior_bundle_version"],
        "content_hash": recorded_hash,
        "notebook_hash": gen["notebook_hash"],
        "dataset_manifest_hash": prov["dataset_manifest_hash"],
        "sweep_report_hash": prov["sweep_report_hash"],
        "review_status": prov["review_status"],
        "dataset_count": len(datasets),
        "zero_heavy_dependencies": True,
    }
