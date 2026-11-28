#!/usr/bin/env python3
"""Unified CLI for Mangekyo Track GPU-Lab (offline calibration, A100 baselines, §7.3 export).

Modes:
  --mode smoke : Zero downloads, 100% pure Python stdlib (< 10s), runs synthetic cohort ->
                 leak-free forward splits -> prior calibration -> fixed-grid sweep ->
                 stratified Shadow PK -> §7.3 JSON export -> stdlib verification + self-checks.
  --mode full  : Google Colab A100 (TF32 + bfloat16 autocast) training of DKT/AKT/FSRS-5
                 on public/synthetic datasets + full grid sweep + Shadow PK + §7.3 export.
"""
from __future__ import annotations

import argparse
import copy
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

# Ensure sibling modules resolve cleanly regardless of caller CWD.
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from baselines_torch import TORCH_AVAILABLE, _prepare_sequences, run_offline_baselines
from calibrate_priors import (
    calibrate_population_priors,
    run_hyperparam_grid_search,
    run_stratified_shadow_pk,
)
from dataset_splits import (
    DATASET_MANIFEST,
    LeakageViolationError,
    assert_no_temporal_or_student_leakage,
    build_forward_splits,
    combine_forward_splits,
    load_public_dataset_records,
    normalize_public_dataset_rows,
    normalize_public_row,
)
from export_prior_bundle import (
    PriorBundleValidationError,
    build_prior_bundle,
    compute_prior_bundle_content_hash,
    export_prior_bundle,
    verify_prior_bundle_stdlib,
)
from synthetic_students import generate_synthetic_cohort


def _write_json(path: Path, data: Any) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, sort_keys=True, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return path


def run_self_checks(bundle_path: Path, split: dict[str, Any], shadow_pk: dict[str, Any]) -> dict[str, Any]:
    """Deterministic negative & invariant self-checks (no test_*.py files needed)."""
    # 1. Leakage guard MUST reject student overlap between train and test.
    bad_student_split = copy.deepcopy(split)
    bad_student_split["test"].append(copy.deepcopy(bad_student_split["train"][0]))
    student_leak_caught = False
    try:
        assert_no_temporal_or_student_leakage(bad_student_split)
    except LeakageViolationError:
        student_leak_caught = True
    if not student_leak_caught:
        raise AssertionError("Leakage guard failed to reject student overlap.")

    # 2. Leakage guard MUST reject backward timestamps inside a student sequence.
    bad_time_split = copy.deepcopy(split)
    if len(bad_time_split["train"]) >= 2:
        first_sid = bad_time_split["train"][0]["student_id"]
        for row in bad_time_split["train"][1:]:
            if row["student_id"] == first_sid:
                row["timestamp_s"] = float(bad_time_split["train"][0]["timestamp_s"]) - 10.0
                break
        time_leak_caught = False
        try:
            assert_no_temporal_or_student_leakage(bad_time_split)
        except LeakageViolationError:
            time_leak_caught = True
        if not time_leak_caught:
            raise AssertionError("Leakage guard failed to reject backward timestamp.")

    # 3. Prior bundle verifier MUST preserve content_hash when review_status becomes "approved",
    #    and MUST reject tampered parameter values.
    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    orig_hash = bundle["provenance"]["content_hash"]
    approved = copy.deepcopy(bundle)
    approved["provenance"]["review_status"] = "approved"
    if compute_prior_bundle_content_hash(approved) != orig_hash:
        raise AssertionError("review_status transition broke content_hash invariance.")

    tampered = copy.deepcopy(bundle)
    tampered["kli_profiles"]["memory_discrimination"]["gamma"] = 0.999999
    tamper_caught = False
    with tempfile.TemporaryDirectory() as tmpdir:
        tampered_path = Path(tmpdir) / "tampered.json"
        tampered_path.write_text(json.dumps(tampered, sort_keys=True, indent=2), encoding="utf-8")
        try:
            verify_prior_bundle_stdlib(tampered_path)
        except PriorBundleValidationError:
            tamper_caught = True
    if not tamper_caught:
        raise AssertionError("Prior bundle verifier failed to reject tampered parameter.")

    # 4. All 4 Shadow PK hard safety gates must equal 0.
    if not shadow_pk["all_hard_gates_zero"]:
        raise AssertionError(f"Shadow PK hard safety gate failure: {shadow_pk['hard_gates']}")

    # 5. Public-dataset raw schema mapping: real outcome parsing, missing-outcome rejection,
    #    and hint-derived help_level when help_level is omitted.
    fsrs_fail = normalize_public_row("fsrs_anki", {"user_id": "u1", "card_id": "c1", "review_time_ms": 1_000_000, "delta_t": 2.0, "rating": 1}, 0)
    ednet_fail = normalize_public_row("ednet_kt1_kt3", {"user_id": "u1", "question_id": "q1", "timestamp": 1_700_000_000_000, "user_answer": "a", "correct_answer": "b"}, 1)
    alg_hint = normalize_public_row("algebra_2005_2006", {"Anon Student Id": "a1", "Problem Name": "P1", "Step Name": "S1", "Correct First Attempt": 0, "Hints": 2}, 2)
    assist_hint = normalize_public_row("assistments_2009_2017", {"user_id": "s1", "problem_id": "p1", "correct": 1, "hint_count": 3}, 3)
    assist_bot = normalize_public_row("assistments_2009_2017", {"user_id": "s1", "problem_id": "p2", "correct": 1, "bottom_hint": 1}, 4)
    missing_out = normalize_public_row("fsrs_anki", {"user_id": "u1", "card_id": "c2", "review_time_ms": 2_000_000}, 5)
    if (
        fsrs_fail is None or fsrs_fail["outcome"] != "incorrect"
        or ednet_fail is None or ednet_fail["outcome"] != "incorrect"
        or alg_hint is None or alg_hint["outcome"] != "incorrect" or alg_hint["help_level"] != "hinted"
        or assist_hint is None or assist_hint["help_level"] != "hinted"
        or assist_bot is None or assist_bot["help_level"] != "solution_seen"
        or missing_out is not None
    ):
        raise AssertionError("Public dataset normalization self-check failed.")

    # 6. Sliding-window sequence preparation MUST cover 100% of independent witnessed test events (no 256-step drop).
    indep_test_eids = [
        str(ev["event_id"])
        for ev in split["test"]
        if ev.get("help_level") == "independent" and bool(ev.get("has_witness", True))
    ]
    all_rows = split["train"] + split["valid"] + split["test"]
    kc_to_idx = {kc: i for i, kc in enumerate(sorted({str(k) for r in all_rows for k in r["kc_ids"]}))}
    item_to_idx = {it: i for i, it in enumerate(sorted({str(r["item_id"]) for r in all_rows}))}
    test_seqs = _prepare_sequences(split["test"], kc_to_idx, item_to_idx, max_seq_len=256)
    scored_seq_eids = [
        eid
        for seq in test_seqs
        for eid, keep in zip(seq["event_ids"], seq["eval_mask"])
        if keep
    ]
    if len(scored_seq_eids) != len(indep_test_eids) or set(scored_seq_eids) != set(indep_test_eids):
        raise AssertionError(
            f"Baseline sliding-window coverage mismatch: {len(scored_seq_eids)} != {len(indep_test_eids)}"
        )
    # 6b. AKT 1-based target_kcs_1based MUST match next step's prev_kcs (and never hit padding_idx=0).
    for seq in test_seqs:
        t1 = seq["target_kcs_1based"]
        pk = seq["prev_kcs"]
        if any(x <= 0 for x in t1):
            raise AssertionError("AKT target_kcs_1based hit padding_idx=0.")
        for j in range(len(t1) - 1):
            if pk[j + 1] != t1[j]:
                raise AssertionError(f"AKT KC embedding index mismatch: prev_kcs[{j + 1}]={pk[j + 1]} != target_kcs_1based[{j}]={t1[j]}")

    # 7. Batch public normalization: unsorted timestamps stay real & sorted before delta_t,
    #    and ASSISTments multi-skill rows collapse into one Multi-KC event.
    unsorted_and_multiskill = normalize_public_dataset_rows(
        "assistments_2009_2017",
        [
            {"user_id": "u_ord", "order_id": 20, "problem_id": "p2", "skill_id": "sk_c", "timestamp_s": 200.0, "correct": 1},
            {"user_id": "u_ord", "order_id": 10, "problem_id": "p1", "skill_id": "sk_a", "timestamp_s": 100.0, "correct": 0},
            {"user_id": "u_ord", "order_id": 10, "problem_id": "p1", "skill_id": "sk_b", "timestamp_s": 100.0, "correct": 0, "hint_count": 1},
        ],
    )
    if (
        len(unsorted_and_multiskill) != 2
        or unsorted_and_multiskill[0]["timestamp_s"] != 100.0
        or unsorted_and_multiskill[1]["timestamp_s"] != 200.0
        or unsorted_and_multiskill[0]["delta_t_days"] != 0.0
        or abs(unsorted_and_multiskill[1]["delta_t_days"] - round(100.0 / 86_400.0, 6)) > 1e-9
        or unsorted_and_multiskill[0]["kc_ids"] != ["sk_a", "sk_b"]
        or unsorted_and_multiskill[0]["help_level"] != "hinted"
    ):
        raise AssertionError(f"Unsorted / multi-skill normalization self-check failed: {unsorted_and_multiskill}")

    # 8. combine_forward_splits MUST preserve constituent student partitions without migration.
    ext_rows = [
        normalize_public_row("assistments_2009_2017", {"user_id": f"ext_{i}", "problem_id": f"p{j}", "timestamp_s": 1000.0 + j * 60.0, "correct": j % 2}, i * 10 + j)
        for i in range(6)
        for j in range(3)
    ]
    ext_split = build_forward_splits([r for r in ext_rows if r is not None], seed=int(split["seed"]), dataset_id="assistments_2009_2017")
    merged_check = combine_forward_splits([split, ext_split], seed=int(split["seed"]))
    for part in ("train", "valid", "test"):
        orig_s = {str(r["student_id"]) for r in split[part]}
        merged_s = {str(r["student_id"]) for r in merged_check[part]}
        if not orig_s.issubset(merged_s):
            raise AssertionError(f"combine_forward_splits migrated students out of '{part}'.")

    return {
        "student_leak_caught": True,
        "temporal_leak_caught": True,
        "review_status_hash_invariant": True,
        "tamper_caught": True,
        "hard_gates_all_zero": True,
        "public_dataset_mapping_verified": True,
        "unsorted_and_multiskill_collapse_verified": True,
        "baseline_full_event_coverage_verified": True,
        "akt_kc_index_aligned": True,
        "combined_split_partition_preserved": True,
    }


def run_pipeline(
    *,
    mode: str,
    out_dir: Path,
    device: str = "auto",
    dtype: str = "bf16",
    datasets: list[str] | None = None,
    data_dir: Path | None = None,
    seed: int = 20261128,
    epochs: int = 8,
    batch_size: int = 128,
    created_at: str = "2026-11-28T00:00:00Z",
) -> dict[str, Any]:
    t0 = time.perf_counter()
    selected_datasets = datasets or ["synthetic_kli_mc"]

    # Always generate deterministic synthetic cohort for structured graph/KLI/hard-gate verification.
    cohort = generate_synthetic_cohort(seed=seed, mode=mode)
    primary_events = list(cohort["events"])
    dataset_entries: list[dict[str, Any]] = []

    syn_split = build_forward_splits(primary_events, seed=seed, dataset_id="synthetic_kli_mc")
    assert_no_temporal_or_student_leakage(syn_split)
    dataset_entries.append({
        "id": "synthetic_kli_mc",
        "license": DATASET_MANIFEST["synthetic_kli_mc"]["license"],
        "split_hash": syn_split["split_hash"],
        "counts": syn_split["counts"],
    })

    # In full mode, additionally ingest any requested public datasets available in data_dir.
    constituent_splits: list[dict[str, Any]] = [syn_split]
    skipped_public_datasets: list[dict[str, str]] = []

    if mode == "full":
        for ds_id in selected_datasets:
            if ds_id == "synthetic_kli_mc":
                continue
            if data_dir is None:
                skipped_public_datasets.append({"id": ds_id, "reason": "no_data_dir_provided"})
                continue
            try:
                rows = load_public_dataset_records(ds_id, data_dir)
                ds_split = build_forward_splits(rows, seed=seed, dataset_id=ds_id)
                assert_no_temporal_or_student_leakage(ds_split)
                dataset_entries.append({
                    "id": ds_id,
                    "license": DATASET_MANIFEST[ds_id]["license"],
                    "split_hash": ds_split["split_hash"],
                    "counts": ds_split["counts"],
                })
                constituent_splits.append(ds_split)
            except Exception as exc:  # noqa: BLE001
                skipped_public_datasets.append({"id": ds_id, "reason": f"{type(exc).__name__}: {exc}"})

    # Preserve every constituent dataset's exact train/valid/test partitions so exported
    # dataset_entries counts & split_hash match the exact partitions used for calibration & eval.
    combined_split = combine_forward_splits(
        constituent_splits,
        seed=seed,
        dataset_id="combined_track_gpu_lab",
    )

    priors = calibrate_population_priors(
        combined_split,
        seed=seed,
        bootstrap_rounds=16 if mode == "smoke" else 48,
    )
    grid = run_hyperparam_grid_search(
        combined_split,
        priors,
        cohort["graph"],
        mode=mode,
        seed=seed,
    )
    baselines = run_offline_baselines(
        combined_split,
        mode=mode,
        device=device,
        dtype=dtype,
        seed=seed,
        epochs=epochs,
        batch_size=batch_size,
    )
    shadow_pk = run_stratified_shadow_pk(
        combined_split,
        priors,
        cohort["graph"],
        grid["best_point"]["params"],
        unattempted_probes=cohort["unattempted_probes"],
        prior_only_concepts=cohort["prior_only_concepts"],
        baseline_reports=baselines,
    )

    runtime_label = (
        f"python-{sys.version_info.major}.{sys.version_info.minor}-stdlib-smoke"
        if mode == "smoke"
        else f"colab-a100-torch-{baselines['runtime']['device']}-{baselines['runtime']['dtype']}"
    )

    shadow_summary = {
        "best_params": grid["best_point"]["params"],
        "stable_intervals": grid["stable_intervals"],
        "grid_combinations": grid["total_combinations"],
        "grid_failed_count": grid["failed_count"],
        "overall_v4_brier": shadow_pk["overall"]["cognition_v4"]["brier"],
        "overall_v3_brier": shadow_pk["overall"]["cognition_v3"]["brier"],
        "brier_improvement": shadow_pk["overall"]["brier_improvement"],
        "ece_improvement": shadow_pk["overall"]["ece_improvement"],
        "interval_coverage_90": shadow_pk["overall"]["cognition_v4"]["interval_coverage_90"],
        "hard_gates": shadow_pk["hard_gates"],
        "all_hard_gates_zero": shadow_pk["all_hard_gates_zero"],
    }

    bundle = build_prior_bundle(
        generator={
            "notebook": "research/gpu-lab/colab_a100_cognition_lab.ipynb",
            "runtime": runtime_label,
            "seed": seed,
        },
        datasets=dataset_entries,
        kli_profiles=priors["kli_profiles"],
        irt_prior=priors["irt_prior"],
        calibration_metrics={
            "brier": shadow_pk["overall"]["cognition_v4"]["brier"],
            "logloss": shadow_pk["overall"]["cognition_v4"]["logloss"],
            "ece": shadow_pk["overall"]["cognition_v4"]["ece"],
        },
        confidence_bounds=priors["confidence_bounds"],
        shadow_summary=shadow_summary,
        created_at=created_at,
        calibration_status="review_required",
        review_status="pending",
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    bundle_path = export_prior_bundle(bundle, out_dir / "prior_bundle.v1.json")
    verification = verify_prior_bundle_stdlib(bundle_path)
    self_checks = run_self_checks(bundle_path, combined_split, shadow_pk)

    _write_json(out_dir / "grid_search_report.json", grid)
    _write_json(out_dir / "shadow_pk_report.json", shadow_pk)
    _write_json(out_dir / "baselines_report.json", baselines)

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    summary = {
        "mode": mode,
        "seed": seed,
        "torch_available": TORCH_AVAILABLE,
        "elapsed_ms": elapsed_ms,
        "datasets": dataset_entries,
        "skipped_public_datasets": skipped_public_datasets,
        "prior_bundle_path": str(bundle_path),
        "verification": verification,
        "self_checks": self_checks,
        "hard_gates": shadow_pk["hard_gates"],
        "overall": shadow_pk["overall"],
    }
    _write_json(out_dir / "run_summary.json", summary)
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Mangekyo Track GPU-Lab offline calibration & A100 benchmark CLI.")
    parser.add_argument("--mode", choices=("smoke", "full"), default="smoke")
    parser.add_argument("--out", type=Path, required=True, help="Output directory for reports and §7.3 prior bundle.")
    parser.add_argument("--device", choices=("auto", "cuda", "cpu"), default="auto")
    parser.add_argument("--dtype", choices=("bf16", "fp16", "fp32"), default="bf16")
    parser.add_argument(
        "--datasets",
        type=str,
        default="synthetic_kli_mc",
        help="Comma-separated dataset IDs from DATASET_MANIFEST.",
    )
    parser.add_argument("--data-dir", type=Path, default=None, help="Directory holding pre-downloaded public datasets.")
    parser.add_argument("--seed", type=int, default=20261128)
    parser.add_argument("--epochs", type=int, default=8)
    parser.add_argument("--batch-size", type=int, default=128)
    parser.add_argument("--created-at", type=str, default="2026-11-28T00:00:00Z")
    args = parser.parse_args(argv)

    dataset_list = [part.strip() for part in args.datasets.split(",") if part.strip()]
    summary = run_pipeline(
        mode=args.mode,
        out_dir=args.out,
        device=args.device,
        dtype=args.dtype,
        datasets=dataset_list,
        data_dir=args.data_dir,
        seed=args.seed,
        epochs=args.epochs,
        batch_size=args.batch_size,
        created_at=args.created_at,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
