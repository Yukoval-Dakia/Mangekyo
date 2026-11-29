"""Public dataset manifest and leak-free student-level forward splitting for Track GPU-Lab.

Pure Python standard library implementation (no numpy/pandas/torch required in smoke mode).
Aligns with docs/design/dynamic-learning-environment-and-cognition-algorithm.md §7.1.
"""
from __future__ import annotations

import csv
import hashlib
import json
import math
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

KLI_PROFILES: tuple[str, ...] = (
    "memory_discrimination",
    "procedural_fluency",
    "principle_intuition",
    "open_construction",
)

CANONICAL_EVENT_FIELDS: tuple[str, ...] = (
    "event_id",
    "student_id",
    "item_id",
    "kc_ids",
    "kc_weights",
    "kli_profile",
    "timestamp_s",
    "sequence_order",
    "delta_t_days",
    "outcome",
    "score_norm",
    "help_level",
    "item_novelty",
    "interaction",
    "has_witness",
    "study_stage",
    "dataset_id",
)

# EdNet KT3 non-response interaction types that must be filtered before outcome resolution.
EDNET_NON_RESPONSE_ACTIONS: frozenset[str] = frozenset({
    "enter",
    "quit",
    "explain",
    "pause",
    "play",
    "play_video",
    "pause_video",
    "play_audio",
    "pause_audio",
    "erase_choice",
    "undo_erase_choice",
    "pay",
    "refund",
    "enroll_coupon",
})

EDNET_RESPONSE_ACTIONS: frozenset[str] = frozenset({
    "respond",
    "submit",
    "answer",
})

_HELP_SEVERITY: dict[str, int] = {
    "independent": 0,
    "hinted": 1,
    "solution_seen": 2,
}


class LeakageViolationError(ValueError):
    """Raised when a split violates student-disjointness, temporal ordering, or hash integrity."""


DATASET_MANIFEST: dict[str, dict[str, Any]] = {
    "fsrs_anki": {
        "id": "fsrs_anki",
        "display_name": "FSRS / Anki-Revlogs-10k (Open Spaced Repetition)",
        "license": (
            "Custom Non-Commercial Research License "
            "(open-spaced-repetition/anki-revlogs-10k; non-commercial research use only, "
            "requires explicit legal review before any commercial use)"
        ),
        "commercial_ok": False,
        "license_review_required": True,
        "citation": "Ye et al., Open Spaced Repetition / FSRS-Anki-20k & Anki-Revlogs-10k, HuggingFace/GitHub",
        "source_url": "https://huggingface.co/datasets/open-spaced-repetition/anki-revlogs-10k",
        "primary_kli_profiles": ["memory_discrimination"],
        "field_map": {
            "student_id": "user_id (required; never inferred from card_id)",
            "item_id": "card_id (namespaced as fsrs_anki:<card_id>)",
            "sequence_order": "review_th (integer ordinal)",
            "timestamp_s": "review_time_ms / 1000 or cumulative monotonic reconstruction from delta_t/elapsed_days",
            "delta_t_days": "delta_t / elapsed_days (-1 on first card review -> 0.0)",
            "outcome": "rating >= 2 -> correct else incorrect (raw rating preserved as fsrs_rating)",
            "help_level": "independent (flashcard recall)",
        },
        "dedup_rule": "Deduplicate by (user_id, card_id, review_th) or (user_id, card_id, review_time_ms); drop corrupt delta_t < -1.",
    },
    "duolingo_hlr": {
        "id": "duolingo_hlr",
        "display_name": "Duolingo Spaced Repetition / Half-Life Regression (13M Traces)",
        "license": (
            "CC-BY-4.0 / Harvard Dataverse Research Terms "
            "(Settles & Meeder, ACL 2016; verify attribution and redistribution terms before commercial use)"
        ),
        "commercial_ok": False,
        "license_review_required": True,
        "citation": "Settles & Meeder, A Trainable Spaced Repetition Model for Language Learning, ACL 2016 (Harvard Dataverse)",
        "source_url": "https://dataverse.harvard.edu/dataset.xhtml?persistentId=doi:10.7910/DVN/N8XJME",
        "primary_kli_profiles": ["memory_discrimination"],
        "field_map": {
            "student_id": "user_id",
            "item_id": "lexeme_id (namespaced as duolingo_hlr:<lexeme_id>)",
            "kc_ids": "lexeme_id / lexeme_string (vocabulary KC)",
            "timestamp_s": "timestamp (epoch seconds)",
            "delta_t_days": "delta / 86400 (seconds since previous session for lexeme)",
            "outcome": "p_recall >= 0.5 -> correct else incorrect (or session_correct / session_seen)",
            "help_level": "independent (spaced-repetition recall)",
        },
        "dedup_rule": "Deduplicate by (user_id, lexeme_id, timestamp); drop invalid p_recall or negative delta.",
    },
    "ednet_kt1_kt3": {
        "id": "ednet_kt1_kt3",
        "display_name": "EdNet KT1 / KT3 (Santa TOEIC Interactions)",
        "license": "CC-BY-NC-4.0 (research / non-commercial only; requires separate clearance for commercial use)",
        "commercial_ok": False,
        "license_review_required": True,
        "citation": "Choi et al., EdNet: A Large-Scale Hierarchical Dataset in Education, AIED 2020",
        "source_url": "https://github.com/riiid/ednet",
        "primary_kli_profiles": ["memory_discrimination", "procedural_fluency", "principle_intuition"],
        "field_map": {
            "student_id": "user_id",
            "item_id": "question_id (joined with questions.csv for correct_answer & tags)",
            "kc_ids": "tags from questions.csv or row (semicolon-separated)",
            "timestamp_s": "timestamp / 1000",
            "outcome": "user_answer == correct_answer (after filtering KT3 non-response actions)",
            "help_level": "KT3 explanation/lecture events -> hinted/solution_seen; KT1 -> independent",
        },
        "dedup_rule": "Filter KT3 non-response actions (enter/explain/pause/erase_choice); deduplicate by (user_id, solving_id, question_id).",
    },
    "assistments_2009_2017": {
        "id": "assistments_2009_2017",
        "display_name": "ASSISTments 2009 Skill-Builder & 2017 Longitudinal",
        "license": "ASSISTments Research Data Use Agreement (verify redistribution terms)",
        "commercial_ok": False,
        "license_review_required": True,
        "citation": "Feng, Heffernan & Koedinger (2009); Patikorn et al. (2018) ASSISTments Longitudinal",
        "source_url": "https://sites.google.com/site/assistmentsdata/",
        "primary_kli_profiles": ["procedural_fluency", "principle_intuition"],
        "field_map": {
            "student_id": "user_id",
            "item_id": "problem_id",
            "kc_ids": "skill_id / list_skills",
            "sequence_order": "order_id (integer ordinal)",
            "timestamp_s": "start_time / order_id monotonic index",
            "outcome": "correct (first attempt)",
            "help_level": "bottom_hint >= 1 -> solution_seen; hint_count > 0 -> hinted; else independent",
        },
        "dedup_rule": "Collapse multi-skill row expansion by (user_id, order_id, problem_id) into kc_ids list.",
    },
    "algebra_2005_2006": {
        "id": "algebra_2005_2006",
        "display_name": "KDD Cup 2010 Algebra I 2005–2006 (PSLC DataShop)",
        "license": "PSLC DataShop / KDD Cup 2010 Research License (registration required)",
        "commercial_ok": False,
        "license_review_required": True,
        "citation": "Stamper et al., Algebra I 2005–2006 Challenge Dataset, KDD Cup 2010 Educational Data Mining",
        "source_url": "https://pslcdatashop.web.cmu.edu/KDDCup/",
        "primary_kli_profiles": ["procedural_fluency", "principle_intuition", "open_construction"],
        "field_map": {
            "student_id": "Anon Student Id",
            "item_id": "Problem Name + Step Name",
            "kc_ids": "KC(Default) split by ~~",
            "timestamp_s": "Step Start Time",
            "outcome": "Correct First Attempt",
            "help_level": "Hints > 0 -> hinted else independent",
        },
        "dedup_rule": "Deduplicate/collapse by (Anon Student Id, Problem Hierarchy, Problem Name, Step Name, Step Start Time).",
    },
    "synthetic_kli_mc": {
        "id": "synthetic_kli_mc",
        "display_name": "Mangekyo Deterministic KLI Monte Carlo Synthetic Cohort",
        "license": "internal-synthetic",
        "commercial_ok": True,
        "license_review_required": False,
        "citation": "Mangekyo Track GPU-Lab deterministic generator (research/gpu-lab/synthetic_students.py)",
        "source_url": "local://research/gpu-lab/synthetic_students.py",
        "primary_kli_profiles": list(KLI_PROFILES),
        "field_map": {field: field for field in CANONICAL_EVENT_FIELDS},
        "dedup_rule": "Unique deterministic event_id per generated interaction.",
    },
}


def compute_dataset_manifest_hash(dataset_ids: Iterable[str] | None = None) -> str:
    """Compute canonical SHA-256 digest of DATASET_MANIFEST entries (all or selected dataset IDs)."""
    if dataset_ids is None:
        subset = {k: DATASET_MANIFEST[k] for k in sorted(DATASET_MANIFEST)}
    else:
        subset = {k: DATASET_MANIFEST[k] for k in sorted(set(dataset_ids)) if k in DATASET_MANIFEST}
    payload = json.dumps(subset, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(payload).hexdigest()


def event_sort_key(event: dict[str, Any]) -> tuple[float, int, str]:
    """Canonical within-student event ordering key: (timestamp_s, integer sequence_order, event_id)."""
    ts = float(event["timestamp_s"])
    seq = event.get("sequence_order")
    if seq is None:
        seq = event.get("seq_index", 0)
    try:
        seq_int = int(seq)
    except (TypeError, ValueError):
        seq_int = 0
    return (ts, seq_int, str(event["event_id"]))


def _student_rank_key(seed: int, student_id: str) -> str:
    return hashlib.sha256(f"{seed}:{student_id}".encode("utf-8")).hexdigest()


def compute_split_hash(
    train: list[dict[str, Any]],
    valid: list[dict[str, Any]],
    test: list[dict[str, Any]],
    *,
    seed: int,
    strategy: str,
) -> str:
    """Compute canonical SHA-256 hash over complete split content (labels, features, timestamps, ordering)."""
    def _digest_rows(rows: list[dict[str, Any]]) -> list[list[Any]]:
        return [
            [
                str(r["student_id"]),
                str(r["event_id"]),
                round(float(r["timestamp_s"]), 6),
                int(r.get("sequence_order", r.get("seq_index", 0))),
                round(float(r.get("delta_t_days", 0.0)), 6),
                str(r.get("item_id", "")),
                [str(k) for k in r.get("kc_ids", ())],
                [round(float(w), 6) for w in r.get("kc_weights", ())],
                str(r.get("kli_profile", "")),
                str(r.get("outcome", "")),
                round(float(r.get("score_norm", 1.0 if r.get("outcome") == "correct" else 0.0)), 6),
                r.get("fsrs_rating"),
                str(r.get("help_level", "independent")),
                str(r.get("item_novelty", "isomorphic")),
                str(r.get("interaction", "conjunctive")),
                bool(r.get("has_witness", True)),
                str(r.get("study_stage", "current")),
                str(r.get("dataset_id", "")),
            ]
            for r in rows
        ]

    payload = {
        "strategy": strategy,
        "seed": int(seed),
        "train": _digest_rows(train),
        "valid": _digest_rows(valid),
        "test": _digest_rows(test),
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def build_forward_splits(
    events: Iterable[dict[str, Any]],
    *,
    train_ratio: float = 0.70,
    valid_ratio: float = 0.15,
    seed: int = 20261128,
    strategy: str = "student_disjoint_forward",
    dataset_id: str = "synthetic_kli_mc",
) -> dict[str, Any]:
    """Build deterministic student-disjoint, temporally monotonic train/valid/test splits.

    Every student belongs to strictly one partition (zero cross-split student leakage).
    Within each student, events are ordered strictly by `(timestamp_s, sequence_order, event_id)`
    so equal-timestamp events preserve integer order rather than lexicographic string order.
    """
    if not (0.0 < train_ratio < 1.0 and 0.0 < valid_ratio < 1.0 and train_ratio + valid_ratio < 1.0):
        raise ValueError("train_ratio and valid_ratio must lie in (0, 1) with sum < 1.")

    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen_event_ids: set[str] = set()
    for row_idx, raw in enumerate(events):
        event_id = str(raw["event_id"])
        if event_id in seen_event_ids:
            raise LeakageViolationError(f"Duplicate event_id detected before split: {event_id}")
        seen_event_ids.add(event_id)
        item = dict(raw)
        if item.get("sequence_order") is None:
            item["sequence_order"] = _parse_sequence_order(item, row_idx)
        by_student[str(item["student_id"])].append(item)

    students = sorted(by_student.keys(), key=lambda sid: (_student_rank_key(seed, sid), sid))
    n_students = len(students)
    if n_students < 3:
        raise ValueError(f"At least 3 distinct students are required for train/valid/test split; got {n_students}.")

    n_train = max(1, int(round(n_students * train_ratio)))
    n_valid = max(1, int(round(n_students * valid_ratio)))
    if n_train + n_valid >= n_students:
        n_train = max(1, n_students - 2)
        n_valid = 1

    train_students = students[:n_train]
    valid_students = students[n_train : n_train + n_valid]
    test_students = students[n_train + n_valid :]

    def _flatten(student_ids: list[str]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for sid in sorted(student_ids):
            seq = sorted(by_student[sid], key=event_sort_key)
            prev_pair: tuple[float, int] | None = None
            for idx, ev in enumerate(seq):
                ts = float(ev["timestamp_s"])
                seq_ord = int(ev["sequence_order"])
                if prev_pair is not None and (ts, seq_ord) < prev_pair:
                    raise LeakageViolationError(
                        f"Non-monotonic (timestamp_s, sequence_order) for student {sid}: {(ts, seq_ord)} < {prev_pair}"
                    )
                ev["seq_index"] = idx
                ev["dataset_id"] = str(ev.get("dataset_id", dataset_id))
                out.append(ev)
                prev_pair = (ts, seq_ord)
        return out

    train = _flatten(train_students)
    valid = _flatten(valid_students)
    test = _flatten(test_students)

    split_hash = compute_split_hash(train, valid, test, seed=seed, strategy=strategy)
    result = {
        "dataset_id": dataset_id,
        "strategy": strategy,
        "seed": int(seed),
        "split_hash": split_hash,
        "counts": {"train": len(train), "valid": len(valid), "test": len(test)},
        "student_counts": {
            "train": len(train_students),
            "valid": len(valid_students),
            "test": len(test_students),
        },
        "train": train,
        "valid": valid,
        "test": test,
    }
    assert_no_temporal_or_student_leakage(result)
    return result


def assert_no_temporal_or_student_leakage(split: dict[str, Any]) -> None:
    """Strictly verify zero student overlap, zero event duplication, monotonic (timestamp, sequence_order), and hash integrity."""
    partitions = ("train", "valid", "test")
    student_sets: dict[str, set[str]] = {}
    event_sets: dict[str, set[str]] = {}

    for name in partitions:
        rows = split.get(name)
        if not isinstance(rows, list):
            raise LeakageViolationError(f"Split partition '{name}' must be a list.")
        s_set: set[str] = set()
        e_set: set[str] = set()
        last_order_by_student: dict[str, tuple[float, int]] = {}
        for row in rows:
            sid = str(row["student_id"])
            eid = str(row["event_id"])
            ts = float(row["timestamp_s"])
            seq_ord = int(row.get("sequence_order", row.get("seq_index", 0)))
            dt = float(row.get("delta_t_days", 0.0))
            if dt < 0.0:
                raise LeakageViolationError(f"Negative delta_t_days ({dt}) in partition '{name}' event '{eid}'.")
            if eid in e_set:
                raise LeakageViolationError(f"Duplicate event_id '{eid}' inside partition '{name}'.")
            prev = last_order_by_student.get(sid)
            if prev is not None and (ts, seq_ord) < prev:
                raise LeakageViolationError(
                    f"Temporal/sequence regression detected in '{name}' for student '{sid}': {(ts, seq_ord)} < {prev}."
                )
            last_order_by_student[sid] = (ts, seq_ord)
            s_set.add(sid)
            e_set.add(eid)
        student_sets[name] = s_set
        event_sets[name] = e_set

    for left, right in (("train", "valid"), ("train", "test"), ("valid", "test")):
        overlap_s = student_sets[left] & student_sets[right]
        if overlap_s:
            sample = sorted(overlap_s)[:3]
            raise LeakageViolationError(
                f"Student leakage between '{left}' and '{right}': {len(overlap_s)} shared students (e.g. {sample})."
            )
        overlap_e = event_sets[left] & event_sets[right]
        if overlap_e:
            sample = sorted(overlap_e)[:3]
            raise LeakageViolationError(
                f"Event leakage between '{left}' and '{right}': {len(overlap_e)} shared events (e.g. {sample})."
            )

    expected_counts = {name: len(split[name]) for name in partitions}
    if split.get("counts") != expected_counts:
        raise LeakageViolationError(f"Split counts mismatch: {split.get('counts')} != {expected_counts}")

    expected_hash = compute_split_hash(
        split["train"],
        split["valid"],
        split["test"],
        seed=int(split["seed"]),
        strategy=str(split["strategy"]),
    )
    if split.get("split_hash") != expected_hash:
        raise LeakageViolationError(f"Split hash mismatch: {split.get('split_hash')} != {expected_hash}")


def combine_forward_splits(
    splits: list[dict[str, Any]],
    *,
    seed: int = 20261128,
    dataset_id: str = "combined_track_gpu_lab",
) -> dict[str, Any]:
    """Combine per-dataset forward splits WITHOUT moving any student across train/valid/test partitions."""
    if not splits:
        raise ValueError("combine_forward_splits requires at least one split.")
    if len(splits) == 1:
        return splits[0]

    train: list[dict[str, Any]] = []
    valid: list[dict[str, Any]] = []
    test: list[dict[str, Any]] = []
    for sp in splits:
        assert_no_temporal_or_student_leakage(sp)
        train.extend(sp["train"])
        valid.extend(sp["valid"])
        test.extend(sp["test"])

    sort_key = lambda r: (str(r["student_id"]), *event_sort_key(r))
    train.sort(key=sort_key)
    valid.sort(key=sort_key)
    test.sort(key=sort_key)

    strategy = "combined_preserved_student_forward_v1"
    split_hash = compute_split_hash(train, valid, test, seed=seed, strategy=strategy)
    result = {
        "dataset_id": dataset_id,
        "strategy": strategy,
        "seed": int(seed),
        "split_hash": split_hash,
        "counts": {"train": len(train), "valid": len(valid), "test": len(test)},
        "student_counts": {
            "train": len({str(r["student_id"]) for r in train}),
            "valid": len({str(r["student_id"]) for r in valid}),
            "test": len({str(r["student_id"]) for r in test}),
        },
        "constituent_split_hashes": {str(sp["dataset_id"]): str(sp["split_hash"]) for sp in splits},
        "train": train,
        "valid": valid,
        "test": test,
    }
    assert_no_temporal_or_student_leakage(result)
    return result


def _is_missing(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, float) and math.isnan(value):
        return True
    if isinstance(value, str) and not value.strip():
        return True
    return False


def _first_present(row: dict[str, Any], keys: tuple[str, ...]) -> Any:
    for key in keys:
        if key in row and not _is_missing(row[key]):
            return row[key]
    return None


def _parse_float(value: Any) -> float | None:
    if _is_missing(value) or isinstance(value, bool):
        return None
    try:
        out = float(value)
        return out if math.isfinite(out) else None
    except (TypeError, ValueError):
        return None


def _parse_int(value: Any) -> int | None:
    num = _parse_float(value)
    if num is None:
        return None
    return int(round(num))


def _parse_witness_flag(row: dict[str, Any]) -> bool:
    """Strictly parse `has_witness`; string 'false'/'0'/'no'/'' MUST resolve to False."""
    if "has_witness" not in row:
        return True
    val = row["has_witness"]
    if val is None or (isinstance(val, float) and math.isnan(val)):
        return True
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return float(val) != 0.0
    if isinstance(val, str):
        norm = val.strip().lower()
        if norm in ("", "false", "0", "no", "n", "f", "off", "none", "null"):
            return False
        if norm in ("true", "1", "yes", "y", "t", "on"):
            return True
        return False
    return False


def _parse_explicit_timestamp_s(row: dict[str, Any]) -> float | None:
    ts_s = _parse_float(_first_present(row, ("timestamp_s",)))
    if ts_s is not None:
        return ts_s
    review_ms = _parse_float(_first_present(row, ("review_time_ms",)))
    if review_ms is not None:
        return review_ms / 1000.0
    raw_ts = _first_present(row, ("timestamp", "start_time", "Step Start Time"))
    num_ts = _parse_float(raw_ts)
    if num_ts is not None:
        # Millisecond timestamps (e.g. EdNet) exceed 1e11.
        return num_ts / 1000.0 if abs(num_ts) >= 1e11 else num_ts
    if isinstance(raw_ts, str):
        text = raw_ts.strip().replace("Z", "+00:00")
        try:
            return datetime.fromisoformat(text).timestamp()
        except ValueError:
            pass
    return None


def _parse_sequence_order(row: dict[str, Any], idx: int) -> int:
    for key in ("sequence_order", "order_id", "review_th", "seq_index"):
        val = _parse_int(_first_present(row, (key,)))
        if val is not None:
            return val
    return int(idx)


def _namespace_id(dataset_id: str, raw_value: str) -> str:
    prefix = f"{dataset_id}:"
    return raw_value if raw_value.startswith(prefix) else f"{prefix}{raw_value}"


def load_ednet_questions_map(questions_path: str | Path) -> dict[str, dict[str, str]]:
    """Pure-stdlib loader for EdNet `questions.csv` (`question_id -> {correct_answer, tags, part}`)."""
    path = Path(questions_path)
    if not path.is_file():
        raise FileNotFoundError(f"EdNet questions metadata file not found: {path}")
    mapping: dict[str, dict[str, str]] = {}
    with path.open("r", encoding="utf-8", newline="") as fh:
        reader = csv.DictReader(fh)
        for row in reader:
            qid = (row.get("question_id") or "").strip()
            if not qid:
                continue
            entry = {
                "correct_answer": (row.get("correct_answer") or "").strip(),
                "tags": (row.get("tags") or "").strip(),
                "part": (row.get("part") or "").strip(),
            }
            mapping[qid] = entry
            if qid.lower().startswith("q") and qid[1:].isdigit():
                mapping[qid[1:]] = entry
    return mapping


def _resolve_outcome(
    dataset_id: str,
    row: dict[str, Any],
    *,
    ednet_meta: dict[str, str] | None = None,
) -> tuple[str, float, int | None] | None:
    """Resolve canonical (outcome, score_norm, fsrs_rating) using dataset-specific rules; never synthesize 'correct'."""
    raw_outcome = _first_present(row, ("outcome",))
    if raw_outcome is not None:
        if isinstance(raw_outcome, str):
            norm = raw_outcome.strip().lower()
            if norm in ("correct", "incorrect", "partial"):
                default_score = 1.0 if norm == "correct" else (0.5 if norm == "partial" else 0.0)
                score = _parse_float(row.get("score_norm"))
                rating = _parse_int(_first_present(row, ("fsrs_rating", "rating")))
                return norm, min(1.0, max(0.0, default_score if score is None else score)), rating
            num = _parse_float(norm)
            if num is not None:
                outcome = "correct" if num >= 0.5 else "incorrect"
                return outcome, min(1.0, max(0.0, num)), _parse_int(_first_present(row, ("fsrs_rating", "rating")))
            return None
        num = _parse_float(raw_outcome)
        if num is not None:
            outcome = "correct" if num >= 0.5 else "incorrect"
            return outcome, min(1.0, max(0.0, num)), _parse_int(_first_present(row, ("fsrs_rating", "rating")))
        return None

    if dataset_id == "fsrs_anki":
        rating = _parse_int(_first_present(row, ("rating", "fsrs_rating")))
        if rating is not None and 1 <= rating <= 4:
            outcome = "correct" if rating >= 2 else "incorrect"
            return outcome, (1.0 if outcome == "correct" else 0.0), rating
        return None

    if dataset_id == "duolingo_hlr":
        p_recall = _parse_float(_first_present(row, ("p_recall",)))
        if p_recall is not None and 0.0 <= p_recall <= 1.0:
            outcome = "correct" if p_recall >= 0.5 else "incorrect"
            return outcome, min(1.0, max(0.0, p_recall)), None
        sess_corr = _parse_float(_first_present(row, ("session_correct",)))
        sess_seen = _parse_float(_first_present(row, ("session_seen",)))
        if sess_corr is not None and sess_seen is not None and sess_seen > 0.0 and 0.0 <= sess_corr <= sess_seen:
            ratio = sess_corr / sess_seen
            outcome = "correct" if ratio >= 0.5 else "incorrect"
            return outcome, min(1.0, max(0.0, ratio)), None
        return None

    if dataset_id == "ednet_kt1_kt3":
        user_ans = _first_present(row, ("user_answer",))
        corr_ans = _first_present(row, ("correct_answer",))
        if corr_ans is None and ednet_meta is not None and ednet_meta.get("correct_answer"):
            corr_ans = ednet_meta["correct_answer"]
        if user_ans is not None and corr_ans is not None:
            matched = str(user_ans).strip().lower() == str(corr_ans).strip().lower()
            return ("correct", 1.0, None) if matched else ("incorrect", 0.0, None)

    if dataset_id == "algebra_2005_2006":
        cfa = _parse_float(_first_present(row, ("Correct First Attempt", "correct_first_attempt", "correct")))
        if cfa is not None:
            outcome = "correct" if cfa >= 0.5 else "incorrect"
            return outcome, (1.0 if outcome == "correct" else 0.0), None

    # ASSISTments or pre-normalized binary 'correct' column across datasets.
    corr = _parse_float(_first_present(row, ("correct", "Correct First Attempt")))
    if corr is not None:
        outcome = "correct" if corr >= 0.5 else "incorrect"
        score = _parse_float(row.get("score_norm"))
        return outcome, min(1.0, max(0.0, (1.0 if outcome == "correct" else 0.0) if score is None else score)), None

    return None


def _resolve_help_level(dataset_id: str, row: dict[str, Any]) -> str:
    """Resolve help_level from explicit field first, then dataset-specific hint/explanation columns."""
    raw_help = _first_present(row, ("help_level",))
    if raw_help is not None:
        norm = str(raw_help).strip().lower()
        if norm in ("independent", "hinted", "solution_seen"):
            return norm

    bottom_hint = _parse_float(_first_present(row, ("bottom_hint", "Bottom Hint")))
    if bottom_hint is not None and bottom_hint >= 1.0:
        return "solution_seen"

    hints = _parse_float(_first_present(row, ("hint_count", "Hints", "hints")))
    if hints is not None and hints > 0.0:
        return "hinted"

    if dataset_id == "ednet_kt1_kt3":
        used_exp = _first_present(row, ("used_explanation", "saw_solution"))
        if used_exp is not None and str(used_exp).strip().lower() in ("true", "1", "yes"):
            return "solution_seen"
        action = _first_present(row, ("source", "event_type"))
        if action is not None:
            low = str(action).strip().lower()
            if any(tok in low for tok in ("explanation", "solution", "answer_key")):
                return "solution_seen"
            if any(tok in low for tok in ("lecture", "hint")):
                return "hinted"

    return "independent"


def _recompute_uniform_weights(kc_list: list[str]) -> list[float]:
    w = round(1.0 / len(kc_list), 6)
    weights = [w for _ in kc_list]
    weights[-1] = round(1.0 - sum(weights[:-1]), 6)
    return weights


def _is_ednet_non_response_row(row: dict[str, Any]) -> bool:
    action = _first_present(row, ("action_type", "event_type"))
    if action is None:
        return False
    norm = str(action).strip().lower()
    if norm in EDNET_NON_RESPONSE_ACTIONS:
        return True
    if norm not in EDNET_RESPONSE_ACTIONS and _first_present(row, ("user_answer", "outcome", "correct")) is None:
        return True
    return False


def normalize_public_row(
    dataset_id: str,
    row: dict[str, Any],
    idx: int,
    *,
    prev_ts: float | None = None,
    ednet_questions: dict[str, dict[str, str]] | None = None,
    default_student_id: str | None = None,
) -> dict[str, Any] | None:
    """Normalize one raw public-dataset row into the canonical schema, or return None if invalid/excluded.

    - Filters EdNet KT3 non-response actions before outcome resolution and joins `questions.csv`.
    - Requires real `user_id`/`student_id` (or explicit `default_student_id`); never fabricates fake
      students per row or treats `card_id` as a student.
    - Namespaces `student_id`, `item_id`, and every KC in `kc_ids` by `dataset_id`.
    - Preserves integer `sequence_order` and real timestamps without clamping.
    """
    if dataset_id not in DATASET_MANIFEST:
        raise KeyError(f"Unknown dataset_id '{dataset_id}'. Expected one of {sorted(DATASET_MANIFEST)}.")

    if dataset_id == "ednet_kt1_kt3" and _is_ednet_non_response_row(row):
        return None

    # Resolve EdNet question metadata (correct_answer + tags) when available.
    ednet_meta: dict[str, str] | None = None
    raw_iid_probe = _first_present(row, ("item_id", "question_id", "card_id", "lexeme_id", "problem_id"))
    if dataset_id == "ednet_kt1_kt3" and ednet_questions and raw_iid_probe is not None:
        qid_str = str(raw_iid_probe).strip()
        ednet_meta = ednet_questions.get(qid_str) or ednet_questions.get(qid_str.removeprefix(f"{dataset_id}:"))

    resolved_outcome = _resolve_outcome(dataset_id, row, ednet_meta=ednet_meta)
    if resolved_outcome is None:
        return None
    outcome, score_norm, fsrs_rating = resolved_outcome

    # Parse delta_t / elapsed_days; in anki-revlogs-10k, delta_t == -1 marks a card's first review.
    dt_raw = _parse_float(_first_present(row, ("delta_t_days", "delta_t", "elapsed_days")))
    if dt_raw is None and dataset_id == "duolingo_hlr":
        delta_s = _parse_float(_first_present(row, ("delta",)))
        if delta_s is not None:
            if delta_s < 0.0:
                return None
            dt_raw = delta_s / 86_400.0
    if dt_raw is not None:
        if dataset_id == "fsrs_anki" and dt_raw == -1.0:
            dt_raw = 0.0
        elif dt_raw < 0.0:
            return None

    raw_sid = _first_present(row, ("student_id", "user_id", "Anon Student Id"))
    if raw_sid is None:
        if default_student_id is not None and str(default_student_id).strip():
            raw_sid = str(default_student_id).strip()
        else:
            raise ValueError(
                f"Missing required student identifier ('student_id'/'user_id'/'Anon Student Id') "
                f"in dataset '{dataset_id}' row {idx}; pass default_student_id explicitly for single-user shards."
            )
    sid_core = str(raw_sid).strip()
    sid = _namespace_id(dataset_id, sid_core)

    if raw_iid_probe is not None:
        iid_core = str(raw_iid_probe).strip()
    else:
        prob = _first_present(row, ("Problem Name",))
        step = _first_present(row, ("Step Name",))
        iid_core = f"{prob}::{step}" if (prob is not None or step is not None) else f"i{idx}"
    iid = _namespace_id(dataset_id, iid_core)

    seq_order = _parse_sequence_order(row, idx)
    explicit_ts = _parse_explicit_timestamp_s(row)
    if explicit_ts is not None:
        ts = explicit_ts
    elif dataset_id == "fsrs_anki":
        # Standalone fallback when called outside batch reconstruction: anchor at 0.0 + delta_t.
        ts = (prev_ts if prev_ts is not None else 0.0) + ((dt_raw or 0.0) * 86_400.0)
    else:
        order_val = _parse_float(_first_present(row, ("order_id",)))
        ts = order_val if order_val is not None else float(seq_order)

    delta_t = dt_raw if dt_raw is not None else (0.0 if prev_ts is None else max(0.0, (ts - prev_ts) / 86_400.0))

    raw_kcs = _first_present(row, ("kc_ids", "KC(Default)", "list_skills", "skill_id", "tags"))
    if raw_kcs is None and ednet_meta is not None and ednet_meta.get("tags"):
        raw_kcs = ednet_meta["tags"]
    if raw_kcs is None:
        if dataset_id == "fsrs_anki":
            kc_list = [_namespace_id(dataset_id, f"card:{iid_core}")]
        elif dataset_id == "duolingo_hlr":
            kc_list = [_namespace_id(dataset_id, f"lexeme:{iid_core}")]
        else:
            kc_list = [_namespace_id(dataset_id, "kc0")]
    elif isinstance(raw_kcs, str):
        parts = [part.strip() for part in raw_kcs.replace("~~", ";").replace(",", ";").split(";") if part.strip()]
        kc_list = [_namespace_id(dataset_id, part) for part in parts]
    elif isinstance(raw_kcs, (list, tuple)):
        kc_list = [_namespace_id(dataset_id, str(x).strip()) for x in raw_kcs if not _is_missing(x)]
    else:
        kc_list = [_namespace_id(dataset_id, str(raw_kcs).strip())]
    if not kc_list:
        kc_list = [_namespace_id(dataset_id, "kc0")]
    kc_list = list(dict.fromkeys(kc_list))
    weights = _recompute_uniform_weights(kc_list)

    default_kli = DATASET_MANIFEST[dataset_id]["primary_kli_profiles"][0]
    raw_kli = _first_present(row, ("kli_profile",))
    kli = str(raw_kli) if (raw_kli is not None and str(raw_kli) in KLI_PROFILES) else default_kli

    raw_eid = _first_present(row, ("event_id",))
    eid = _namespace_id(dataset_id, str(raw_eid).strip()) if raw_eid is not None else f"{dataset_id}:{sid_core}:{seq_order:08d}"

    record: dict[str, Any] = {
        "event_id": eid,
        "student_id": sid,
        "item_id": iid,
        "kc_ids": kc_list,
        "kc_weights": weights,
        "kli_profile": kli,
        "timestamp_s": ts,
        "sequence_order": seq_order,
        "delta_t_days": round(max(0.0, delta_t), 6),
        "outcome": outcome,
        "score_norm": score_norm,
        "help_level": _resolve_help_level(dataset_id, row),
        "item_novelty": str(_first_present(row, ("item_novelty",)) or "isomorphic"),
        "interaction": str(_first_present(row, ("interaction",)) or "conjunctive"),
        "has_witness": _parse_witness_flag(row),
        "study_stage": str(_first_present(row, ("study_stage",)) or "current"),
        "dataset_id": dataset_id,
    }
    if fsrs_rating is not None:
        record["fsrs_rating"] = fsrs_rating
    return record


def _dedup_key_for_row(
    dataset_id: str,
    raw_row: dict[str, Any],
    norm: dict[str, Any],
    *,
    has_explicit_ts: bool,
) -> tuple[Any, ...] | None:
    """Build manifest-aligned deduplication / multi-skill collapse key."""
    sid = norm["student_id"]
    iid = norm["item_id"]
    ts_key = round(float(norm["timestamp_s"]), 6)

    if dataset_id == "assistments_2009_2017":
        order_id = _first_present(raw_row, ("order_id",))
        if order_id is not None:
            return (sid, "order", str(order_id), iid)
        if _first_present(raw_row, ("event_id",)) is None and has_explicit_ts:
            return (sid, "ts_item", ts_key, iid)
        return None

    if dataset_id == "fsrs_anki":
        review_th = _parse_int(_first_present(raw_row, ("review_th",)))
        if review_th is not None:
            return (sid, iid, "review_th", review_th)
        if has_explicit_ts:
            return (sid, iid, "ts", ts_key)
        return None

    if dataset_id == "duolingo_hlr":
        if has_explicit_ts:
            return (sid, iid, "ts", ts_key)
        return None

    if dataset_id == "ednet_kt1_kt3":
        solving_id = _first_present(raw_row, ("solving_id",))
        if solving_id is not None:
            return (sid, str(solving_id), iid)
        return None

    if dataset_id == "algebra_2005_2006":
        hier = _first_present(raw_row, ("Problem Hierarchy",))
        prob = _first_present(raw_row, ("Problem Name",))
        step = _first_present(raw_row, ("Step Name",))
        if hier is not None or prob is not None or step is not None:
            return (sid, str(hier or ""), iid, ts_key)
        return None

    return None


def normalize_public_dataset_rows(
    dataset_id: str,
    raw_rows: Iterable[dict[str, Any]],
    *,
    ednet_questions: dict[str, dict[str, str]] | None = None,
    default_student_id: str | None = None,
) -> list[dict[str, Any]]:
    """Pure-stdlib batch normalizer: dedup/collapse, sort per student by (ts, seq), then compute per-KC delta_t_days."""
    if dataset_id not in DATASET_MANIFEST:
        raise KeyError(f"Unknown dataset_id '{dataset_id}'. Expected one of {sorted(DATASET_MANIFEST)}.")

    # Stage 1: parse rows preserving raw timestamps & integer sequence_order, apply manifest dedup/collapse.
    collapsed: list[dict[str, Any]] = []
    by_dedup_key: dict[tuple[Any, ...], dict[str, Any]] = {}
    dropped = 0

    for idx, row in enumerate(raw_rows):
        norm = normalize_public_row(
            dataset_id,
            row,
            idx,
            ednet_questions=ednet_questions,
            default_student_id=default_student_id,
        )
        if norm is None:
            dropped += 1
            continue
        has_explicit_dt = (
            _parse_float(_first_present(row, ("delta_t_days", "delta_t", "elapsed_days"))) is not None
            or (dataset_id == "duolingo_hlr" and _parse_float(_first_present(row, ("delta",))) is not None)
        )
        has_explicit_ts = _parse_explicit_timestamp_s(row) is not None
        has_explicit_eid = _first_present(row, ("event_id",)) is not None
        dkey = _dedup_key_for_row(dataset_id, row, norm, has_explicit_ts=has_explicit_ts)

        if dkey is not None and dkey in by_dedup_key:
            existing = by_dedup_key[dkey]
            if dataset_id in ("assistments_2009_2017", "algebra_2005_2006"):
                merged_kcs = list(dict.fromkeys(existing["record"]["kc_ids"] + norm["kc_ids"]))
                existing["record"]["kc_ids"] = merged_kcs
                existing["record"]["kc_weights"] = _recompute_uniform_weights(merged_kcs)
                if _HELP_SEVERITY[norm["help_level"]] > _HELP_SEVERITY[existing["record"]["help_level"]]:
                    existing["record"]["help_level"] = norm["help_level"]
                if has_explicit_ts and existing["has_explicit_ts"]:
                    existing["record"]["timestamp_s"] = min(existing["record"]["timestamp_s"], norm["timestamp_s"])
            elif (norm["timestamp_s"], norm["sequence_order"]) < (
                existing["record"]["timestamp_s"],
                existing["record"]["sequence_order"],
            ):
                # For fsrs_anki / ednet_kt1_kt3, manifest retains the earliest valid submission even on unsorted input.
                existing["record"] = norm
                existing["orig_idx"] = idx
                existing["has_explicit_dt"] = has_explicit_dt
                existing["has_explicit_ts"] = has_explicit_ts
                existing["has_explicit_eid"] = has_explicit_eid
            continue

        entry = {
            "record": norm,
            "orig_idx": idx,
            "has_explicit_dt": has_explicit_dt,
            "has_explicit_ts": has_explicit_ts,
            "has_explicit_eid": has_explicit_eid,
        }
        collapsed.append(entry)
        if dkey is not None:
            by_dedup_key[dkey] = entry

    if not collapsed:
        raise ValueError(
            f"Dataset '{dataset_id}' produced 0 valid records after outcome/schema filtering (dropped={dropped})."
        )

    # Stage 2: sort per student strictly ascending by real (timestamp_s, sequence_order, orig_idx),
    # reconstruct Anki cumulative timeline when wall-clock timestamps are absent, and derive per-KC delta_t_days.
    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for entry in collapsed:
        by_student[entry["record"]["student_id"]].append(entry)

    records: list[dict[str, Any]] = []
    for sid in sorted(by_student):
        stu_entries = by_student[sid]
        if dataset_id == "fsrs_anki" and not any(e["has_explicit_ts"] for e in stu_entries):
            # Upstream anki-revlogs-10k shards omit wall-clock review_time_ms and order by integer review_th.
            stu_entries.sort(key=lambda e: (int(e["record"]["sequence_order"]), int(e["orig_idx"])))
            last_card_ts: dict[str, float] = {}
            global_ts = 0.0
            for entry in stu_entries:
                rec = entry["record"]
                card = rec["item_id"]
                dt_days = float(rec["delta_t_days"])
                if card in last_card_ts:
                    ts_cand = last_card_ts[card] + dt_days * 86_400.0
                    ts_now = max(global_ts, ts_cand)
                else:
                    ts_now = global_ts
                rec["timestamp_s"] = round(ts_now, 6)
                last_card_ts[card] = ts_now
                global_ts = ts_now
        else:
            stu_entries.sort(
                key=lambda e: (
                    float(e["record"]["timestamp_s"]),
                    int(e["record"]["sequence_order"]),
                    int(e["orig_idx"]),
                )
            )

        last_indep_ts_by_kc: dict[str, float] = {}
        sid_core = sid[len(dataset_id) + 1 :] if sid.startswith(f"{dataset_id}:") else sid
        for chrono_idx, entry in enumerate(stu_entries):
            rec = entry["record"]
            ts = float(rec["timestamp_s"])
            primary_kc = rec["kc_ids"][0]
            if not entry["has_explicit_dt"]:
                prev_kc_ts = last_indep_ts_by_kc.get(primary_kc)
                rec["delta_t_days"] = 0.0 if prev_kc_ts is None else round(max(0.0, (ts - prev_kc_ts) / 86_400.0), 6)
            if not entry["has_explicit_eid"]:
                rec["event_id"] = f"{dataset_id}:{sid_core}:{chrono_idx:08d}"
            if rec["has_witness"] and rec["help_level"] == "independent":
                for kc in rec["kc_ids"]:
                    last_indep_ts_by_kc[kc] = ts
            records.append(rec)

    return records


def _infer_shard_student_id(path: Path) -> str | None:
    match = re.search(r"user_id=([^/]+)", str(path))
    if match:
        return match.group(1)
    return None


def load_public_dataset_records(
    dataset_id: str,
    data_dir: str | Path,
    *,
    max_rows: int = 200_000,
    questions_path: str | Path | None = None,
    default_student_id: str | None = None,
) -> list[dict[str, Any]]:
    """Load and normalize a pre-downloaded public dataset from CSV/Parquet in Colab full mode.

    Expects pre-normalized or standard raw files placed under `<data_dir>/<dataset_id>.parquet`
    or `<data_dir>/<dataset_id>.csv`. For `ednet_kt1_kt3`, automatically discovers `questions.csv`
    under `<data_dir>` (or explicit `questions_path`) to join `correct_answer` and `tags`.
    """
    if dataset_id not in DATASET_MANIFEST:
        raise KeyError(f"Unknown dataset_id '{dataset_id}'. Expected one of {sorted(DATASET_MANIFEST)}.")
    base = Path(data_dir)
    parquet_path = base / f"{dataset_id}.parquet"
    csv_path = base / f"{dataset_id}.csv"
    if not parquet_path.exists() and not csv_path.exists():
        raise FileNotFoundError(
            f"Dataset '{dataset_id}' not found under {base} (expected {parquet_path.name} or {csv_path.name})."
        )

    ednet_questions: dict[str, dict[str, str]] | None = None
    if dataset_id == "ednet_kt1_kt3":
        q_candidates = (
            [Path(questions_path)]
            if questions_path is not None
            else [base / "questions.csv", base / "ednet_questions.csv", base / "contents" / "questions.csv"]
        )
        for cand in q_candidates:
            if cand.is_file():
                ednet_questions = load_ednet_questions_map(cand)
                break

    source_path = parquet_path if parquet_path.exists() else csv_path
    inferred_sid = default_student_id or _infer_shard_student_id(source_path)

    if source_path.suffix.lower() == ".csv":
        # Pure-stdlib CSV reader works even without pandas installed.
        raw_rows: list[dict[str, Any]] = []
        with source_path.open("r", encoding="utf-8", newline="") as fh:
            for idx, row in enumerate(csv.DictReader(fh)):
                if idx >= max_rows:
                    break
                raw_rows.append(dict(row))
        return normalize_public_dataset_rows(
            dataset_id,
            raw_rows,
            ednet_questions=ednet_questions,
            default_student_id=inferred_sid,
        )

    try:
        import pandas as pd  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError("Loading Parquet public datasets requires pandas/pyarrow (install requirements-colab.txt).") from exc

    df = pd.read_parquet(parquet_path)
    if len(df) > max_rows:
        df = df.iloc[:max_rows].copy()

    return normalize_public_dataset_rows(
        dataset_id,
        df.to_dict(orient="records"),
        ednet_questions=ednet_questions,
        default_student_id=inferred_sid,
    )
