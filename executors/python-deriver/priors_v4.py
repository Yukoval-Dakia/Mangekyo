"""Versioned read-only prior bundle loader for learner/cognition@4.

100% pure Python stdlib. Never accesses the network, never calibrates on the
fly, and deterministically falls back to the built-in safe population prior on
any missing, malformed, unapproved, hash-mismatched, or out-of-bounds bundle.
"""
import copy
import hashlib
import json
from math import isfinite
from pathlib import Path

BUILTIN_SAFE_PRIOR_VERSION = "kli-population-v1-builtin"
SHIPPED_PRIOR_BUNDLE_VERSION = "kli-population-v1"
APPROVED_PRIOR_BUNDLE_PATH = Path(__file__).resolve().parent / "priors" / "kli-population-v1.json"
KLI_PROFILES = (
    "memory_discrimination",
    "procedural_fluency",
    "principle_intuition",
    "open_construction",
)
ALLOWED_CALIBRATION_STATUSES = ("review_required", "calibrated", "approved")

DEFAULT_KLI_PROFILES = {
    "memory_discrimination": {
        "mu": -0.10,
        "tau": 1.10,
        "kappa": 0.70,
        "gamma": 0.45,
        "psi": 1.40,
    },
    "procedural_fluency": {
        "mu": 0.00,
        "tau": 1.00,
        "kappa": 1.00,
        "gamma": 0.28,
        "psi": 1.20,
    },
    "principle_intuition": {
        "mu": 0.10,
        "tau": 1.05,
        "kappa": 1.80,
        "gamma": 0.14,
        "psi": 1.00,
    },
    "open_construction": {
        "mu": 0.00,
        "tau": 1.15,
        "kappa": 1.30,
        "gamma": 0.20,
        "psi": 1.05,
    },
}

DEFAULT_IRT_PRIOR = {
    "discrimination": {"mean": 1.15, "interval": [0.60, 2.00]},
    "difficulty": {"mean": 0.00, "interval": [-2.00, 2.00]},
    "guess": {"mean": 0.05, "interval": [0.00, 0.25]},
    "slip": {"mean": 0.05, "interval": [0.00, 0.20]},
}


def _is_finite_number(value):
    return type(value) in (int, float) and isfinite(value)


def canonical_prior_bundle_hash(bundle):
    """Canonical SHA-256 hash matching Track GPU-Lab export specification.

    Deep-copies `bundle`, removes `content_hash` and `review_status` from
    `provenance` (preserving `created_at` and other provenance fields), and
    hashes compact sorted-key UTF-8 JSON.
    """
    cleaned = copy.deepcopy(bundle)
    provenance = cleaned.get("provenance")
    if isinstance(provenance, dict):
        provenance.pop("content_hash", None)
        provenance.pop("review_status", None)
    payload = json.dumps(
        cleaned,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def builtin_safe_prior_bundle(fallback_reason=None):
    result = {
        "version": BUILTIN_SAFE_PRIOR_VERSION,
        "status": "builtin_safe" if fallback_reason is None else "fallback_builtin_safe",
        "kli_profiles": copy.deepcopy(DEFAULT_KLI_PROFILES),
        "irt_prior": copy.deepcopy(DEFAULT_IRT_PRIOR),
    }
    if fallback_reason is not None:
        result["fallback_reason"] = fallback_reason
    return result


def _validate_kli_profiles(raw):
    if not isinstance(raw, dict):
        return None
    validated = {}
    for profile in KLI_PROFILES:
        entry = raw.get(profile)
        if not isinstance(entry, dict):
            return None
        mu = entry.get("mu")
        tau = entry.get("tau")
        kappa = entry.get("kappa")
        gamma = entry.get("gamma")
        psi = entry.get("psi")
        if not all(_is_finite_number(v) for v in (mu, tau, kappa, gamma, psi)):
            return None
        if not (-6.0 <= mu <= 6.0 and 0.0 < tau <= 10.0 and 0.0 < kappa <= 100.0
                and 0.0 < gamma <= 5.0 and 0.0 < psi <= 10.0):
            return None
        validated[profile] = {
            "mu": float(mu),
            "tau": float(tau),
            "kappa": float(kappa),
            "gamma": float(gamma),
            "psi": float(psi),
        }
    return validated


def _validate_irt_param(entry, low_bound, high_bound):
    if not isinstance(entry, dict):
        return None
    mean = entry.get("mean")
    interval = entry.get("interval")
    if not _is_finite_number(mean) or not isinstance(interval, list) or len(interval) != 2:
        return None
    low, high = interval
    if not (_is_finite_number(low) and _is_finite_number(high)):
        return None
    if not (low_bound <= low <= mean <= high <= high_bound):
        return None
    return {"mean": float(mean), "interval": [float(low), float(high)]}


def _validate_irt_prior(raw):
    if not isinstance(raw, dict):
        return None
    disc = _validate_irt_param(raw.get("discrimination"), 0.25, 4.0)
    diff = _validate_irt_param(raw.get("difficulty"), -6.0, 6.0)
    guess = _validate_irt_param(raw.get("guess"), 0.0, 0.4)
    slip = _validate_irt_param(raw.get("slip"), 0.0, 0.4)
    if not (disc and diff and guess and slip):
        return None
    if guess["mean"] + slip["mean"] > 0.8 + 1e-12:
        return None
    if guess["interval"][1] + slip["interval"][1] > 0.8 + 1e-12:
        return None
    return {
        "discrimination": disc,
        "difficulty": diff,
        "guess": guess,
        "slip": slip,
    }


def load_prior_bundle(bundle_path=None, expected_version=None):
    """Read and verify a local versioned prior JSON bundle, or safely fall back."""
    if bundle_path is None:
        return builtin_safe_prior_bundle()
    path = Path(bundle_path)
    try:
        raw_text = path.read_text(encoding="utf-8")
    except OSError:
        return builtin_safe_prior_bundle("bundle_missing")
    except UnicodeDecodeError:
        return builtin_safe_prior_bundle("invalid_encoding")
    try:
        bundle = json.loads(raw_text)
    except ValueError:
        return builtin_safe_prior_bundle("invalid_json")
    if not isinstance(bundle, dict):
        return builtin_safe_prior_bundle("invalid_json")

    version = bundle.get("prior_bundle_version")
    if not isinstance(version, str) or not version:
        return builtin_safe_prior_bundle("invalid_version")
    if expected_version is not None and version != expected_version:
        return builtin_safe_prior_bundle("version_mismatch")

    provenance = bundle.get("provenance")
    if not isinstance(provenance, dict):
        return builtin_safe_prior_bundle("missing_provenance")
    if provenance.get("review_status") != "approved":
        return builtin_safe_prior_bundle("review_not_approved")
    declared_hash = provenance.get("content_hash")
    if not isinstance(declared_hash, str) or not declared_hash.startswith("sha256:"):
        return builtin_safe_prior_bundle("content_hash_mismatch")
    computed_hash = canonical_prior_bundle_hash(bundle)
    if declared_hash != computed_hash:
        return builtin_safe_prior_bundle("content_hash_mismatch")

    calibration = bundle.get("calibration")
    if not isinstance(calibration, dict) or calibration.get("status") not in ALLOWED_CALIBRATION_STATUSES:
        return builtin_safe_prior_bundle("invalid_calibration_status")

    kli_profiles = _validate_kli_profiles(bundle.get("kli_profiles"))
    if kli_profiles is None:
        return builtin_safe_prior_bundle("invalid_kli_profiles")

    irt_prior = _validate_irt_prior(bundle.get("irt_prior"))
    if irt_prior is None:
        return builtin_safe_prior_bundle("invalid_irt_prior")

    return {
        "version": version,
        "status": "verified_file",
        "content_hash": computed_hash,
        "kli_profiles": kli_profiles,
        "irt_prior": irt_prior,
    }


def load_shipped_prior_bundle():
    """Load the repository-shipped approved prior bundle with deterministic safe fallback."""
    return load_prior_bundle(APPROVED_PRIOR_BUNDLE_PATH, expected_version=SHIPPED_PRIOR_BUNDLE_VERSION)


def prior_bundle_summary(loaded):
    summary = {
        "version": loaded["version"],
        "status": loaded["status"],
    }
    if "content_hash" in loaded:
        summary["content_hash"] = loaded["content_hash"]
    if "fallback_reason" in loaded:
        summary["fallback_reason"] = loaded["fallback_reason"]
    return summary
