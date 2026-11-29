#!/usr/bin/env python3
"""Unified CLI for Mangekyo Track GPU-Lab (offline calibration, A100 baselines, §7.3 export).

Modes:
  --mode smoke : Zero downloads, 100% pure Python stdlib (< 10s), runs synthetic cohort ->
                 leak-free forward splits -> per-dataset prior calibration -> fixed-grid sweep ->
                 stratified Shadow PK (real production cognition@3) -> §7.3 JSON export ->
                 stdlib verification + comprehensive negative/invariant self-checks.
  --mode full  : Google Colab A100 (TF32 + bfloat16 autocast) training of DKT/AKT/FSRS-5 DSR
                 on public/synthetic datasets + hierarchical prior calibration + full grid sweep +
                 Shadow PK + §7.3 export. Fails non-zero and refuses to export a prior bundle if
                 all deep baselines are skipped (unless --allow-skipped-baselines is passed).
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

from baselines_torch import (
    FSRS5_OFFLINE_REFERENCE_ONLY,
    TORCH_AVAILABLE,
    _prepare_fsrs5_kc_sequences,
    _prepare_sequences,
    fsrs5_dsr_predict_sequence,
    run_offline_baselines,
)
from calibrate_priors import (
    DEFAULT_IRT_PRIOR,
    _fit_irt_from_events,
    calibrate_hierarchical_priors,
    run_hyperparam_grid_search,
    run_stratified_shadow_pk,
)
from dataset_splits import (
    DATASET_MANIFEST,
    LeakageViolationError,
    assert_no_temporal_or_student_leakage,
    build_forward_splits,
    combine_forward_splits,
    compute_dataset_manifest_hash,
    compute_split_hash,
    load_ednet_questions_map,
    load_public_dataset_records,
    normalize_public_dataset_rows,
    normalize_public_row,
)
from export_prior_bundle import (
    PriorBundleValidationError,
    build_prior_bundle,
    compute_file_sha256,
    compute_prior_bundle_content_hash,
    export_prior_bundle,
    verify_prior_bundle_stdlib,
)
from synthetic_students import generate_synthetic_cohort


def _write_json(path: Path, data: Any) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, sort_keys=True, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return path


def _sanitize_baselines_for_report(baselines: dict[str, Any]) -> dict[str, Any]:
    """Keep full metadata, hashes, metrics & counts in baselines_report.json without bloating JSON with huge raw maps."""
    cleaned = copy.deepcopy(baselines)
    for model_entry in cleaned.get("models", {}).values():
        preds = model_entry.get("predictions_by_event")
        if isinstance(preds, dict) and len(preds) > 5_000:
            model_entry["predictions_by_event_omitted_count"] = len(preds)
            model_entry["predictions_by_event"] = {}
    return cleaned


def run_self_checks(
    bundle_path: Path,
    split: dict[str, Any],
    priors: dict[str, Any],
    grid: dict[str, Any],
    shadow_pk: dict[str, Any],
) -> dict[str, Any]:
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
    #    bind notebook/manifest/sweep digests, and reject tampered parameter values.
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

    # 4. All 4 Shadow PK hard safety gates must equal 0 and real production cognition@3 must be connected.
    if not shadow_pk["all_hard_gates_zero"]:
        raise AssertionError(f"Shadow PK hard safety gate failure: {shadow_pk['hard_gates']}")
    v3_src = shadow_pk.get("engine_sources", {}).get("cognition_v3", "")
    if not v3_src.startswith("executors/python-deriver/cognition.py"):
        raise AssertionError(f"Expected real production cognition@3 engine source; got {v3_src!r}")

    # 5. P1-1: EdNet KT3 non-response filtering + questions.csv join, real Anki revlogs & license,
    #    ASSISTments/Algebra hints, missing outcome rejection, and P1-5 boolean has_witness parsing.
    if DATASET_MANIFEST["fsrs_anki"]["commercial_ok"] is not False or not DATASET_MANIFEST["fsrs_anki"]["license_review_required"]:
        raise AssertionError("fsrs_anki license metadata must be non-commercial and license_review_required=True.")
    if DATASET_MANIFEST["duolingo_hlr"]["commercial_ok"] is not False or not DATASET_MANIFEST["duolingo_hlr"]["license_review_required"]:
        raise AssertionError("duolingo_hlr license metadata must be non-commercial and license_review_required=True.")
    duo_rows = normalize_public_dataset_rows(
        "duolingo_hlr",
        [
            {"user_id": "u_duo", "lexeme_id": "lex_1", "timestamp": 1_700_000_000, "delta": 86_400, "p_recall": 1.0},
            {"user_id": "u_duo", "lexeme_id": "lex_1", "timestamp": 1_700_172_800, "delta": 172_800, "p_recall": 0.0},
        ],
    )
    if (
        len(duo_rows) != 2
        or duo_rows[0]["student_id"] != "duolingo_hlr:u_duo"
        or duo_rows[0]["kc_ids"] != ["duolingo_hlr:lexeme:lex_1"]
        or duo_rows[0]["outcome"] != "correct"
        or duo_rows[1]["outcome"] != "incorrect"
        or abs(duo_rows[1]["delta_t_days"] - 2.0) > 1e-6
    ):
        raise AssertionError(f"Duolingo HLR self-check failed: {duo_rows}")

    with tempfile.TemporaryDirectory() as tmpdir:
        q_csv = Path(tmpdir) / "questions.csv"
        q_csv.write_text("question_id,correct_answer,tags,part\nq10,b,1;2,5\nq11,c,3,5\n", encoding="utf-8")
        q_map = load_ednet_questions_map(q_csv)
        ednet_rows = normalize_public_dataset_rows(
            "ednet_kt1_kt3",
            [
                {"user_id": "u1", "question_id": "q10", "timestamp": 1_700_000_000_000, "action_type": "enter"},
                {"user_id": "u1", "question_id": "q10", "timestamp": 1_700_000_005_000, "action_type": "erase_choice"},
                {"user_id": "u1", "question_id": "q10", "timestamp": 1_700_000_010_000, "action_type": "respond", "user_answer": "a"},
                {"user_id": "u1", "question_id": "q10", "timestamp": 1_700_000_020_000, "action_type": "explain"},
                {"user_id": "u1", "question_id": "q11", "timestamp": 1_700_000_030_000, "action_type": "respond", "user_answer": "c"},
            ],
            ednet_questions=q_map,
        )
    if (
        len(ednet_rows) != 2
        or ednet_rows[0]["outcome"] != "incorrect"
        or ednet_rows[1]["outcome"] != "correct"
        or ednet_rows[0]["kc_ids"] != ["ednet_kt1_kt3:1", "ednet_kt1_kt3:2"]
        or ednet_rows[0]["item_id"] != "ednet_kt1_kt3:q10"
    ):
        raise AssertionError(f"EdNet KT3 + questions.csv self-check failed: {ednet_rows}")

    # Anki real schema without wall-clock timestamps (review_th + delta_t + rating) & missing user_id rejection.
    anki_rows = normalize_public_dataset_rows(
        "fsrs_anki",
        [
            {"user_id": "u_anki", "card_id": "c1", "review_th": 2, "delta_t": 5.0, "rating": 3},
            {"user_id": "u_anki", "card_id": "c1", "review_th": 1, "delta_t": -1.0, "rating": 1},
            {"user_id": "u_anki", "card_id": "c2", "review_th": 3, "delta_t": 0.0, "rating": 2},
        ],
    )
    if (
        len(anki_rows) != 3
        or {r["student_id"] for r in anki_rows} != {"fsrs_anki:u_anki"}
        or [r["sequence_order"] for r in anki_rows] != [1, 2, 3]
        or anki_rows[0]["outcome"] != "incorrect"
        or anki_rows[1]["outcome"] != "correct"
        or anki_rows[1]["delta_t_days"] != 5.0
        or anki_rows[1]["timestamp_s"] < 5.0 * 86_400.0
    ):
        raise AssertionError(f"Anki real revlogs self-check failed: {anki_rows}")

    missing_uid_caught = False
    try:
        normalize_public_row("fsrs_anki", {"card_id": "c1", "review_th": 1, "delta_t": 0.0, "rating": 3}, 0)
    except ValueError:
        missing_uid_caught = True
    if not missing_uid_caught:
        raise AssertionError("Anki normalizer failed to reject missing user_id.")

    # Hint derivation, missing-outcome rejection, and strict boolean has_witness parsing.
    alg_hint = normalize_public_row("algebra_2005_2006", {"Anon Student Id": "a1", "Problem Name": "P1", "Step Name": "S1", "Correct First Attempt": 0, "Hints": 2}, 0)
    assist_hint = normalize_public_row("assistments_2009_2017", {"user_id": "s1", "problem_id": "p1", "correct": 1, "hint_count": 3, "has_witness": "false"}, 1)
    assist_bot = normalize_public_row("assistments_2009_2017", {"user_id": "s1", "problem_id": "p2", "correct": 1, "bottom_hint": 1, "has_witness": "0"}, 2)
    assist_no = normalize_public_row("assistments_2009_2017", {"user_id": "s1", "problem_id": "p3", "correct": 1, "has_witness": "no"}, 3)
    assist_empty = normalize_public_row("assistments_2009_2017", {"user_id": "s1", "problem_id": "p4", "correct": 1, "has_witness": ""}, 4)
    missing_out = normalize_public_row("fsrs_anki", {"user_id": "u1", "card_id": "c2", "review_time_ms": 2_000_000}, 5)
    if (
        alg_hint is None or alg_hint["outcome"] != "incorrect" or alg_hint["help_level"] != "hinted"
        or assist_hint is None or assist_hint["help_level"] != "hinted" or assist_hint["has_witness"] is not False
        or assist_bot is None or assist_bot["help_level"] != "solution_seen" or assist_bot["has_witness"] is not False
        or assist_no is None or assist_no["has_witness"] is not False
        or assist_empty is None or assist_empty["has_witness"] is not False
        or missing_out is not None
    ):
        raise AssertionError("Public dataset hint/witness/missing-outcome self-check failed.")

    # Cross-dataset item/KC namespace isolation & per-KC delta_t_days (A@d0, B@d9, A@d10 -> [0, 0, 10]).
    ed_ns = normalize_public_row("ednet_kt1_kt3", {"user_id": "u1", "question_id": "1", "tags": "1", "user_answer": "a", "correct_answer": "a", "timestamp": 1_700_000_000_000}, 0)
    as_ns = normalize_public_row("assistments_2009_2017", {"user_id": "u1", "problem_id": "1", "skill_id": "1", "correct": 1, "timestamp_s": 100.0}, 0)
    if ed_ns is None or as_ns is None or ed_ns["item_id"] == as_ns["item_id"] or ed_ns["kc_ids"] == as_ns["kc_ids"]:
        raise AssertionError("Cross-dataset item_id/kc_ids namespace isolation failed.")

    kc_dt_rows = normalize_public_dataset_rows(
        "assistments_2009_2017",
        [
            {"user_id": "u_dt", "order_id": 1, "problem_id": "p1", "skill_id": "A", "timestamp_s": 0.0, "correct": 1},
            {"user_id": "u_dt", "order_id": 2, "problem_id": "p2", "skill_id": "B", "timestamp_s": 9.0 * 86_400.0, "correct": 1},
            {"user_id": "u_dt", "order_id": 3, "problem_id": "p3", "skill_id": "A", "timestamp_s": 10.0 * 86_400.0, "correct": 1},
        ],
    )
    if [r["delta_t_days"] for r in kc_dt_rows] != [0.0, 0.0, 10.0]:
        raise AssertionError(f"Per-KC delta_t_days self-check failed: {[r['delta_t_days'] for r in kc_dt_rows]}")

    # 6. P1-2: Equal-timestamp events with order_id 0..11 MUST keep numeric order [0..11] (not [0,1,10,11,2,...]).
    equal_ts_raw = [
        {"user_id": "u_eq", "order_id": k, "problem_id": f"p{k}", "skill_id": "sk1", "timestamp_s": 5000.0, "correct": k % 2}
        for k in reversed(range(12))
    ]
    equal_ts_norm = normalize_public_dataset_rows("assistments_2009_2017", equal_ts_raw)
    if [r["sequence_order"] for r in equal_ts_norm] != list(range(12)):
        raise AssertionError(f"Equal-timestamp integer order failed: {[r['sequence_order'] for r in equal_ts_norm]}")
    # Also verify through build_forward_splits + _prepare_sequences.
    eq_multi = list(equal_ts_norm)
    for extra_u in ("u_eq2", "u_eq3"):
        eq_multi.extend(
            normalize_public_dataset_rows(
                "assistments_2009_2017",
                [{"user_id": extra_u, "order_id": 0, "problem_id": "p0", "skill_id": "sk1", "timestamp_s": 5000.0, "correct": 1}],
            )
        )
    eq_split = build_forward_splits(eq_multi, seed=int(split["seed"]), dataset_id="assistments_2009_2017")
    u_eq_part = [r for part in ("train", "valid", "test") for r in eq_split[part] if r["student_id"] == "assistments_2009_2017:u_eq"]
    if [r["sequence_order"] for r in u_eq_part] != list(range(12)):
        raise AssertionError(f"Equal-timestamp order broken in build_forward_splits: {[r['sequence_order'] for r in u_eq_part]}")
    eq_seqs = _prepare_sequences(u_eq_part, {"assistments_2009_2017:sk1": 0}, {f"assistments_2009_2017:p{k}": k for k in range(12)})
    expected_eids = [f"assistments_2009_2017:u_eq:{k:08d}" for k in range(12)]
    if eq_seqs[0]["event_ids"] != expected_eids:
        raise AssertionError(f"Equal-timestamp order broken in _prepare_sequences: {eq_seqs[0]['event_ids']}")

    # Unsorted timestamps + ASSISTments multi-skill row collapse.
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
        or unsorted_and_multiskill[0]["kc_ids"] != ["assistments_2009_2017:sk_a", "assistments_2009_2017:sk_b"]
        or unsorted_and_multiskill[0]["help_level"] != "hinted"
    ):
        raise AssertionError(f"Unsorted / multi-skill normalization self-check failed: {unsorted_and_multiskill}")

    # 7. P1-3: Single learner repeating misses MUST NOT hijack IRT difficulty; hierarchical calibration
    #    must independently calibrate each constituent dataset before aggregating.
    single_stu_events = [
        {
            "event_id": f"solo_{i}",
            "student_id": "only_one_learner",
            "item_id": f"item_{i % 3}",
            "kc_ids": ["kc0"],
            "kc_weights": [1.0],
            "kli_profile": "procedural_fluency",
            "timestamp_s": float(i * 100),
            "delta_t_days": 0.0,
            "outcome": "incorrect",
            "score_norm": 0.0,
            "help_level": "independent",
            "has_witness": True,
        }
        for i in range(15)
    ]
    solo_irt, solo_eligible = _fit_irt_from_events(single_stu_events, min_students_per_item=5)
    if solo_eligible != 0 or solo_irt["difficulty"]["mean"] != DEFAULT_IRT_PRIOR["difficulty"]["mean"]:
        raise AssertionError(f"Single-learner IRT guard failed: eligible={solo_eligible}, irt={solo_irt}")
    if "per_dataset" not in priors or not priors["per_dataset"]:
        raise AssertionError("Hierarchical calibration missing per_dataset independent summaries.")

    # 8. P1-4: FSRS-5 DSR MUST be order-sensitive on identical cumulative pass/fail counts & support same-day updates.
    if not FSRS5_OFFLINE_REFERENCE_ONLY:
        raise AssertionError("FSRS-5 must remain strictly OFFLINE_REFERENCE_ONLY.")
    p_recover = fsrs5_dsr_predict_sequence([(0.0, 1), (1.0, 1), (1.0, 3), (1.0, 3), (5.0, 3)])[-1]
    p_lapse = fsrs5_dsr_predict_sequence([(0.0, 3), (1.0, 3), (1.0, 1), (1.0, 1), (5.0, 3)])[-1]
    if not (p_recover > p_lapse + 0.05):
        raise AssertionError(f"FSRS-5 DSR failed order-sensitivity check: p_recover={p_recover}, p_lapse={p_lapse}")
    p_no_sameday = fsrs5_dsr_predict_sequence([(0.0, 3), (5.0, 3)])[-1]
    p_with_sameday = fsrs5_dsr_predict_sequence([(0.0, 3), (0.0, 3), (5.0, 3)])[-1]
    if abs(p_with_sameday - p_no_sameday) < 1e-4:
        raise AssertionError(f"FSRS-5 DSR same-day update had no effect: {p_no_sameday} vs {p_with_sameday}")

    # 9. Sliding-window coverage (100% of independent witnessed test events) & AKT 1-based KC alignment & FSRS-5 chain coverage.
    indep_test_eids = [
        str(ev["event_id"])
        for ev in split["test"]
        if ev.get("help_level") == "independent" and bool(ev.get("has_witness", True))
    ]
    all_rows = split["train"] + split["valid"] + split["test"]
    kc_to_idx = {kc: i for i, kc in enumerate(sorted({str(k) for r in all_rows for k in r["kc_ids"]}))}
    item_to_idx = {it: i for i, it in enumerate(sorted({str(r["item_id"]) for r in all_rows}))}
    test_seqs = _prepare_sequences(split["test"], kc_to_idx, item_to_idx, max_seq_len=256)
    scored_seq_eids = [eid for seq in test_seqs for eid, keep in zip(seq["event_ids"], seq["eval_mask"]) if keep]
    if len(scored_seq_eids) != len(indep_test_eids) or set(scored_seq_eids) != set(indep_test_eids):
        raise AssertionError(f"Baseline sliding-window coverage mismatch: {len(scored_seq_eids)} != {len(indep_test_eids)}")
    for seq in test_seqs:
        t1 = seq["target_kcs_1based"]
        pk = seq["prev_kcs"]
        if any(x <= 0 for x in t1):
            raise AssertionError("AKT target_kcs_1based hit padding_idx=0.")
        for j in range(len(t1) - 1):
            if pk[j + 1] != t1[j]:
                raise AssertionError(f"AKT KC index mismatch: prev_kcs[{j + 1}]={pk[j + 1]} != target_kcs_1based[{j}]={t1[j]}")
    fsrs_chains = _prepare_fsrs5_kc_sequences(split["test"])
    fsrs_eids = [eid for ch in fsrs_chains for eid in ch["event_ids"]]
    if len(fsrs_eids) != len(indep_test_eids) or set(fsrs_eids) != set(indep_test_eids):
        raise AssertionError(f"FSRS-5 chain coverage mismatch: {len(fsrs_eids)} != {len(indep_test_eids)}")

    # 10. P1-6: Changing a validation label MUST change split_hash and grid input_hash.
    flipped_split = copy.deepcopy(split)
    v0 = flipped_split["valid"][0]
    v0["outcome"] = "incorrect" if v0["outcome"] == "correct" else "correct"
    v0["score_norm"] = 0.0 if v0["outcome"] == "incorrect" else 1.0
    flipped_hash = compute_split_hash(
        flipped_split["train"],
        flipped_split["valid"],
        flipped_split["test"],
        seed=int(flipped_split["seed"]),
        strategy=str(flipped_split["strategy"]),
    )
    if flipped_hash == split["split_hash"]:
        raise AssertionError("Mutating a validation label failed to change split_hash.")
    flipped_split["split_hash"] = flipped_hash
    flipped_grid = run_hyperparam_grid_search(flipped_split, priors, None, mode="smoke", seed=int(split["seed"]))
    if flipped_grid["all_points"][0]["input_hash"] == grid["all_points"][0]["input_hash"]:
        raise AssertionError("Mutating a validation label failed to change grid input_hash.")

    # 11. combine_forward_splits preserves constituent student partitions AND hierarchical calibration fits 2 datasets independently.
    ext_rows = normalize_public_dataset_rows(
        "assistments_2009_2017",
        [
            {"user_id": f"ext_{i}", "order_id": j, "problem_id": f"p{j}", "skill_id": "sk_ext", "timestamp_s": 1000.0 + j * 60.0, "correct": (i + j) % 2}
            for i in range(6)
            for j in range(3)
        ],
    )
    ext_split = build_forward_splits(ext_rows, seed=int(split["seed"]), dataset_id="assistments_2009_2017")
    merged_check = combine_forward_splits([split, ext_split], seed=int(split["seed"]))
    for part in ("train", "valid", "test"):
        orig_s = {str(r["student_id"]) for r in split[part]}
        merged_s = {str(r["student_id"]) for r in merged_check[part]}
        if not orig_s.issubset(merged_s):
            raise AssertionError(f"combine_forward_splits migrated students out of '{part}'.")
    hier_two = calibrate_hierarchical_priors([split, ext_split], seed=int(split["seed"]), bootstrap_rounds=4)
    if set(hier_two["per_dataset"].keys()) != {str(split["dataset_id"]), "assistments_2009_2017"}:
        raise AssertionError(f"Hierarchical two-dataset calibration failed: {list(hier_two['per_dataset'].keys())}")

    # 12. P1-5: Anchor-intersection Shadow PK pairing check (subset of predictions computes exact intersection).
    subset_eids = sorted(indep_test_eids)[: max(1, len(indep_test_eids) // 2)]
    mock_baselines = {
        "models": {
            "DKT": {
                "status": "completed",
                "predictions_by_event": {eid: 0.65 for eid in subset_eids},
                "metrics": {"brier": 0.25, "wall_ms": 1.0, "peak_vram_mb": 0.0, "estimated_a100_usd": 0.0},
            }
        }
    }
    pk_subset = run_stratified_shadow_pk(split, priors, None, grid["best_point"]["params"], baseline_reports=mock_baselines)
    dkt_gap = pk_subset["offline_benchmark_tradeoffs"]["DKT"]
    if dkt_gap["paired_anchor_count"] != len(subset_eids) or dkt_gap["exact_anchor_match"] is not False or dkt_gap["brier_gap_vs_v4"] is None or dkt_gap["logloss_gap_vs_v4"] is None:
        raise AssertionError(f"Anchor-intersection Shadow PK check failed: {dkt_gap}")

    return {
        "student_leak_caught": True,
        "temporal_leak_caught": True,
        "review_status_hash_invariant": True,
        "tamper_caught": True,
        "hard_gates_all_zero": True,
        "real_cognition_v3_connected": True,
        "ednet_kt3_and_anki_verified": True,
        "boolean_witness_and_hints_verified": True,
        "equal_timestamp_integer_order_verified": True,
        "unsorted_and_multiskill_collapse_verified": True,
        "single_learner_irt_guard_verified": True,
        "hierarchical_per_dataset_calibration_verified": True,
        "fsrs5_dsr_order_and_sameday_verified": True,
        "baseline_full_event_coverage_verified": True,
        "akt_kc_index_aligned": True,
        "label_mutation_changes_input_hash": True,
        "anchor_intersection_pairing_verified": True,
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
    allow_skipped_baselines: bool = False,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    selected_datasets = datasets or ["synthetic_kli_mc"]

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

    # Preserve every constituent dataset's exact train/valid/test partitions.
    combined_split = combine_forward_splits(
        constituent_splits,
        seed=seed,
        dataset_id="combined_track_gpu_lab",
    )

    # §7.1: Independently calibrate every constituent dataset first, then hierarchically aggregate.
    priors = calibrate_hierarchical_priors(
        constituent_splits,
        seed=seed,
        bootstrap_rounds=16 if mode == "smoke" else 48,
        min_students_per_item=5,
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

    # P1-5 hard guard: in --mode full, refuse to export a prior bundle if NO deep baseline
    # completed (all skipped due to missing torch OR all failed due to OOM/runtime error)
    # unless the operator explicitly opted into --allow-skipped-baselines.
    baseline_models = baselines.get("models", {})
    any_baseline_completed = any(
        entry.get("status") == "completed" and int(entry.get("evaluated_count", 0)) > 0
        for entry in baseline_models.values()
    )
    all_baselines_skipped = bool(baseline_models) and all(entry.get("status") == "skipped" for entry in baseline_models.values())
    if mode == "full" and not any_baseline_completed and not (allow_skipped_baselines and all_baselines_skipped):
        statuses = {name: entry.get("status") for name, entry in sorted(baseline_models.items())}
        raise RuntimeError(
            f"No deep offline baseline (DKT/AKT/FSRS-5) completed in --mode full (statuses={statuses}). "
            "Refusing to export prior_bundle.v1.json; fix runtime/GPU errors or install requirements-colab.txt "
            "(or pass --allow-skipped-baselines explicitly when baselines are skipped)."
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

    notebook_path = SCRIPT_DIR / "colab_a100_cognition_lab.ipynb"
    notebook_hash = compute_file_sha256(notebook_path)
    dataset_manifest_hash = compute_dataset_manifest_hash([ds["id"] for ds in dataset_entries])
    sweep_report_hash = str(grid["sweep_report_hash"])

    shadow_summary = {
        "best_params": grid["best_point"]["params"],
        "stable_intervals": grid["stable_intervals"],
        "grid_combinations": grid["total_combinations"],
        "grid_failed_count": grid["failed_count"],
        "engine_sources": shadow_pk["engine_sources"],
        "aggregation_method": priors["aggregation_method"],
        "low_coverage_profiles": priors.get("low_coverage_profiles", []),
        "inter_dataset_conflict_profiles": priors.get("inter_dataset_conflict_profiles", []),
        "irt_eligible_item_count": priors.get("irt_eligible_item_count", 0),
        "overall_v4_brier": shadow_pk["overall"]["cognition_v4"]["brier"],
        "overall_v3_brier": shadow_pk["overall"]["cognition_v3"]["brier"],
        "brier_improvement": shadow_pk["overall"]["brier_improvement"],
        "ece_improvement": shadow_pk["overall"]["ece_improvement"],
        "interval_coverage_90": shadow_pk["overall"]["cognition_v4"]["interval_coverage_90"],
        "hard_gates": shadow_pk["hard_gates"],
        "all_hard_gates_zero": shadow_pk["all_hard_gates_zero"],
    }

    cal_status = (
        "unknown"
        if (
            priors.get("inter_dataset_conflict_profiles")
            or len(priors.get("low_coverage_profiles", ())) >= 4
        )
        else "review_required"
    )

    bundle = build_prior_bundle(
        generator={
            "notebook": "research/gpu-lab/colab_a100_cognition_lab.ipynb",
            "notebook_hash": notebook_hash,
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
        dataset_manifest_hash=dataset_manifest_hash,
        sweep_report_hash=sweep_report_hash,
        created_at=created_at,
        calibration_status=cal_status,
        review_status="pending",
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    bundle_path = export_prior_bundle(bundle, out_dir / "prior_bundle.v1.json")
    verification = verify_prior_bundle_stdlib(bundle_path)
    self_checks = run_self_checks(bundle_path, combined_split, priors, grid, shadow_pk)

    _write_json(out_dir / "grid_search_report.json", grid)
    _write_json(out_dir / "shadow_pk_report.json", shadow_pk)
    _write_json(out_dir / "baselines_report.json", _sanitize_baselines_for_report(baselines))
    _write_json(out_dir / "per_dataset_calibration.json", priors["per_dataset"])

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    summary = {
        "mode": mode,
        "seed": seed,
        "torch_available": TORCH_AVAILABLE,
        "elapsed_ms": elapsed_ms,
        "datasets": dataset_entries,
        "skipped_public_datasets": skipped_public_datasets,
        "engine_sources": shadow_pk["engine_sources"],
        "aggregation_method": priors["aggregation_method"],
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
    parser.add_argument(
        "--allow-skipped-baselines",
        action="store_true",
        help="Allow --mode full to export a prior bundle even if all deep baselines were skipped.",
    )
    args = parser.parse_args(argv)

    dataset_list = [part.strip() for part in args.datasets.split(",") if part.strip()]
    try:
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
            allow_skipped_baselines=args.allow_skipped_baselines,
        )
    except RuntimeError as exc:
        print(json.dumps({"error": str(exc), "mode": args.mode}, ensure_ascii=False), file=sys.stderr)
        return 2

    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
