"""Public dataset manifest and leak-free student-level forward splitting for Track GPU-Lab.

Pure Python standard library implementation (no numpy/pandas/torch required in smoke mode).
Aligns with docs/design/dynamic-learning-environment-and-cognition-algorithm.md §7.1.
"""
from __future__ import annotations

import hashlib
import json
import math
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


class LeakageViolationError(ValueError):
    """Raised when a split violates student-disjointness, temporal ordering, or hash integrity."""


DATASET_MANIFEST: dict[str, dict[str, Any]] = {
    "fsrs_anki": {
        "id": "fsrs_anki",
        "display_name": "FSRS / Anki-Revlogs-10k (Open Spaced Repetition)",
        "license": "MIT (verify upstream dataset card before commercial redistribution)",
        "commercial_ok": True,
        "citation": "Ye et al., Open Spaced Repetition / FSRS-Anki-20k & Anki-Revlogs-10k, HuggingFace/GitHub",
        "source_url": "https://huggingface.co/datasets/open-spaced-repetition/anki-revlogs-10k",
        "primary_kli_profiles": ["memory_discrimination"],
        "field_map": {
            "student_id": "user_id",
            "item_id": "card_id",
            "timestamp_s": "review_time_ms / 1000",
            "delta_t_days": "delta_t",
            "outcome": "rating >= 2 -> correct else incorrect",
            "help_level": "independent (flashcard recall)",
        },
        "dedup_rule": "Deduplicate by (user_id, card_id, review_time_ms); drop negative delta_t rows.",
    },
    "ednet_kt1_kt3": {
        "id": "ednet_kt1_kt3",
        "display_name": "EdNet KT1 / KT3 (Santa TOEIC Interactions)",
        "license": "CC-BY-NC-4.0 (research / non-commercial only; requires separate clearance for commercial use)",
        "commercial_ok": False,
        "citation": "Choi et al., EdNet: A Large-Scale Hierarchical Dataset in Education, AIED 2020",
        "source_url": "https://github.com/riiid/ednet",
        "primary_kli_profiles": ["memory_discrimination", "procedural_fluency", "principle_intuition"],
        "field_map": {
            "student_id": "user_id",
            "item_id": "question_id",
            "kc_ids": "tags (semicolon-separated)",
            "timestamp_s": "timestamp / 1000",
            "outcome": "user_answer == correct_answer",
            "help_level": "KT3 explanation/lecture events -> hinted/solution_seen; KT1 -> independent",
        },
        "dedup_rule": "Deduplicate by (user_id, solving_id, question_id); retain earliest valid submission.",
    },
    "assistments_2009_2017": {
        "id": "assistments_2009_2017",
        "display_name": "ASSISTments 2009 Skill-Builder & 2017 Longitudinal",
        "license": "ASSISTments Research Data Use Agreement (verify redistribution terms)",
        "commercial_ok": False,
        "citation": "Feng, Heffernan & Koedinger (2009); Patikorn et al. (2018) ASSISTments Longitudinal",
        "source_url": "https://sites.google.com/site/assistmentsdata/",
        "primary_kli_profiles": ["procedural_fluency", "principle_intuition"],
        "field_map": {
            "student_id": "user_id",
            "item_id": "problem_id",
            "kc_ids": "skill_id / list_skills",
            "timestamp_s": "start_time / order_id monotonic index",
            "outcome": "correct (first attempt)",
            "help_level": "hint_count > 0 or bottom_hint == 1 -> hinted/solution_seen else independent",
        },
        "dedup_rule": "Collapse multi-skill row expansion by (user_id, order_id, problem_id) into kc_ids list.",
    },
    "algebra_2005_2006": {
        "id": "algebra_2005_2006",
        "display_name": "KDD Cup 2010 Algebra I 2005–2006 (PSLC DataShop)",
        "license": "PSLC DataShop / KDD Cup 2010 Research License (registration required)",
        "commercial_ok": False,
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
        "dedup_rule": "Deduplicate by (Anon Student Id, Problem Hierarchy, Problem Name, Step Name, Step Start Time).",
    },
    "synthetic_kli_mc": {
        "id": "synthetic_kli_mc",
        "display_name": "Mangekyo Deterministic KLI Monte Carlo Synthetic Cohort",
        "license": "internal-synthetic",
        "commercial_ok": True,
        "citation": "Mangekyo Track GPU-Lab deterministic generator (research/gpu-lab/synthetic_students.py)",
        "source_url": "local://research/gpu-lab/synthetic_students.py",
        "primary_kli_profiles": list(KLI_PROFILES),
        "field_map": {field: field for field in CANONICAL_EVENT_FIELDS},
        "dedup_rule": "Unique deterministic event_id per generated interaction.",
    },
}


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
    """Compute canonical SHA-256 hash over ordered split memberships and timestamps."""
    def _digest_rows(rows: list[dict[str, Any]]) -> list[list[Any]]:
        return [
            [
                str(r["student_id"]),
                str(r["event_id"]),
                round(float(r["timestamp_s"]), 6),
                str(r.get("item_id", "")),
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
    Within each student, events are strictly ordered by (timestamp_s, event_id) so
    online/forward evaluation never peeks at future observations.
    """
    if not (0.0 < train_ratio < 1.0 and 0.0 < valid_ratio < 1.0 and train_ratio + valid_ratio < 1.0):
        raise ValueError("train_ratio and valid_ratio must lie in (0, 1) with sum < 1.")

    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen_event_ids: set[str] = set()
    for raw in events:
        event_id = str(raw["event_id"])
        if event_id in seen_event_ids:
            raise LeakageViolationError(f"Duplicate event_id detected before split: {event_id}")
        seen_event_ids.add(event_id)
        by_student[str(raw["student_id"])].append(dict(raw))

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
            seq = sorted(by_student[sid], key=lambda e: (float(e["timestamp_s"]), str(e["event_id"])))
            prev_t: float | None = None
            for idx, ev in enumerate(seq):
                ts = float(ev["timestamp_s"])
                if prev_t is not None and ts < prev_t:
                    raise LeakageViolationError(f"Non-monotonic timestamp for student {sid}: {ts} < {prev_t}")
                ev["seq_index"] = idx
                ev["dataset_id"] = str(ev.get("dataset_id", dataset_id))
                out.append(ev)
                prev_t = ts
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
    """Strictly verify zero student overlap, zero event duplication, monotonic timestamps, and hash integrity."""
    partitions = ("train", "valid", "test")
    student_sets: dict[str, set[str]] = {}
    event_sets: dict[str, set[str]] = {}

    for name in partitions:
        rows = split.get(name)
        if not isinstance(rows, list):
            raise LeakageViolationError(f"Split partition '{name}' must be a list.")
        s_set: set[str] = set()
        e_set: set[str] = set()
        last_ts_by_student: dict[str, float] = {}
        for row in rows:
            sid = str(row["student_id"])
            eid = str(row["event_id"])
            ts = float(row["timestamp_s"])
            dt = float(row.get("delta_t_days", 0.0))
            if dt < 0.0:
                raise LeakageViolationError(f"Negative delta_t_days ({dt}) in partition '{name}' event '{eid}'.")
            if eid in e_set:
                raise LeakageViolationError(f"Duplicate event_id '{eid}' inside partition '{name}'.")
            prev = last_ts_by_student.get(sid)
            if prev is not None and ts < prev:
                raise LeakageViolationError(
                    f"Temporal regression detected in '{name}' for student '{sid}': {ts} < {prev}."
                )
            last_ts_by_student[sid] = ts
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

    sort_key = lambda r: (str(r["student_id"]), float(r["timestamp_s"]), str(r["event_id"]))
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


def _parse_timestamp_s(row: dict[str, Any], idx: int) -> float:
    ts_s = _parse_float(_first_present(row, ("timestamp_s",)))
    if ts_s is not None:
        return ts_s
    review_ms = _parse_float(_first_present(row, ("review_time_ms",)))
    if review_ms is not None:
        return review_ms / 1000.0
    raw_ts = _first_present(row, ("timestamp", "start_time", "Step Start Time", "order_id"))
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
    return float(idx) * 60.0


def _resolve_outcome(dataset_id: str, row: dict[str, Any]) -> tuple[str, float] | None:
    """Resolve canonical (outcome, score_norm) using dataset-specific rules; never synthesize 'correct'."""
    raw_outcome = _first_present(row, ("outcome",))
    if raw_outcome is not None:
        if isinstance(raw_outcome, str):
            norm = raw_outcome.strip().lower()
            if norm in ("correct", "incorrect", "partial"):
                default_score = 1.0 if norm == "correct" else (0.5 if norm == "partial" else 0.0)
                score = _parse_float(row.get("score_norm"))
                return norm, min(1.0, max(0.0, default_score if score is None else score))
            num = _parse_float(norm)
            if num is not None:
                outcome = "correct" if num >= 0.5 else "incorrect"
                return outcome, min(1.0, max(0.0, num))
            return None
        num = _parse_float(raw_outcome)
        if num is not None:
            outcome = "correct" if num >= 0.5 else "incorrect"
            return outcome, min(1.0, max(0.0, num))
        return None

    if dataset_id == "fsrs_anki":
        rating = _parse_float(_first_present(row, ("rating",)))
        if rating is not None:
            outcome = "correct" if rating >= 2.0 else "incorrect"
            return outcome, 1.0 if outcome == "correct" else 0.0

    if dataset_id == "ednet_kt1_kt3":
        user_ans = _first_present(row, ("user_answer",))
        corr_ans = _first_present(row, ("correct_answer",))
        if user_ans is not None and corr_ans is not None:
            matched = str(user_ans).strip().lower() == str(corr_ans).strip().lower()
            return ("correct", 1.0) if matched else ("incorrect", 0.0)

    if dataset_id == "algebra_2005_2006":
        cfa = _parse_float(_first_present(row, ("Correct First Attempt", "correct_first_attempt", "correct")))
        if cfa is not None:
            outcome = "correct" if cfa >= 0.5 else "incorrect"
            return outcome, 1.0 if outcome == "correct" else 0.0

    # ASSISTments or pre-normalized binary 'correct' column across datasets.
    corr = _parse_float(_first_present(row, ("correct", "Correct First Attempt")))
    if corr is not None:
        outcome = "correct" if corr >= 0.5 else "incorrect"
        score = _parse_float(row.get("score_norm"))
        return outcome, min(1.0, max(0.0, (1.0 if outcome == "correct" else 0.0) if score is None else score))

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
        action = _first_present(row, ("action_type", "source", "event_type"))
        if action is not None:
            low = str(action).strip().lower()
            if any(tok in low for tok in ("explanation", "solution", "answer_key")):
                return "solution_seen"
            if any(tok in low for tok in ("lecture", "hint")):
                return "hinted"

    return "independent"


_HELP_SEVERITY: dict[str, int] = {
    "independent": 0,
    "hinted": 1,
    "solution_seen": 2,
}


def _recompute_uniform_weights(kc_list: list[str]) -> list[float]:
    w = round(1.0 / len(kc_list), 6)
    weights = [w for _ in kc_list]
    weights[-1] = round(1.0 - sum(weights[:-1]), 6)
    return weights


def normalize_public_row(
    dataset_id: str,
    row: dict[str, Any],
    idx: int,
    *,
    prev_ts: float | None = None,
) -> dict[str, Any] | None:
    """Normalize one raw public-dataset row into the canonical schema, or return None if invalid/excluded.

    Never clamps `timestamp_s` backward/forward to `prev_ts`; batch callers should sort per student
    via `normalize_public_dataset_rows` before computing derived `delta_t_days`.
    """
    if dataset_id not in DATASET_MANIFEST:
        raise KeyError(f"Unknown dataset_id '{dataset_id}'. Expected one of {sorted(DATASET_MANIFEST)}.")

    resolved_outcome = _resolve_outcome(dataset_id, row)
    if resolved_outcome is None:
        return None
    outcome, score_norm = resolved_outcome

    dt_raw = _parse_float(_first_present(row, ("delta_t_days", "delta_t")))
    if dt_raw is not None and dt_raw < 0.0:
        # Manifest dedup_rule: drop negative delta_t rows (e.g., FSRS/Anki clock skew).
        return None

    raw_sid = _first_present(row, ("student_id", "user_id", "Anon Student Id"))
    sid_core = str(raw_sid) if raw_sid is not None else f"s{idx}"
    sid = sid_core if sid_core.startswith(f"{dataset_id}:") else f"{dataset_id}:{sid_core}"

    raw_iid = _first_present(row, ("item_id", "question_id", "card_id", "problem_id"))
    if raw_iid is not None:
        iid = str(raw_iid)
    else:
        prob = _first_present(row, ("Problem Name",))
        step = _first_present(row, ("Step Name",))
        iid = f"{prob}::{step}" if (prob is not None or step is not None) else f"i{idx}"

    # Always preserve the raw timestamp without clamping.
    ts = _parse_timestamp_s(row, idx)
    delta_t = dt_raw if dt_raw is not None else (0.0 if prev_ts is None else max(0.0, (ts - prev_ts) / 86_400.0))

    raw_kcs = _first_present(row, ("kc_ids", "KC(Default)", "list_skills", "skill_id", "tags"))
    if raw_kcs is None:
        kc_list = [f"{dataset_id}:kc0"]
    elif isinstance(raw_kcs, str):
        kc_list = [part.strip() for part in raw_kcs.replace("~~", ";").replace(",", ";").split(";") if part.strip()]
    elif isinstance(raw_kcs, (list, tuple)):
        kc_list = [str(x).strip() for x in raw_kcs if not _is_missing(x)]
    else:
        kc_list = [str(raw_kcs)]
    if not kc_list:
        kc_list = [f"{dataset_id}:kc0"]
    kc_list = list(dict.fromkeys(kc_list))
    weights = _recompute_uniform_weights(kc_list)

    default_kli = DATASET_MANIFEST[dataset_id]["primary_kli_profiles"][0]
    raw_kli = _first_present(row, ("kli_profile",))
    kli = str(raw_kli) if (raw_kli is not None and str(raw_kli) in KLI_PROFILES) else default_kli

    raw_eid = _first_present(row, ("event_id",))
    eid = str(raw_eid) if raw_eid is not None else f"{dataset_id}:{sid_core}:{idx}"
    if not eid.startswith(f"{dataset_id}:"):
        eid = f"{dataset_id}:{eid}"

    raw_witness = _first_present(row, ("has_witness",))
    has_witness = True if raw_witness is None else bool(raw_witness)

    return {
        "event_id": eid,
        "student_id": sid,
        "item_id": iid,
        "kc_ids": kc_list,
        "kc_weights": weights,
        "kli_profile": kli,
        "timestamp_s": ts,
        "delta_t_days": delta_t,
        "outcome": outcome,
        "score_norm": score_norm,
        "help_level": _resolve_help_level(dataset_id, row),
        "item_novelty": str(_first_present(row, ("item_novelty",)) or "isomorphic"),
        "interaction": str(_first_present(row, ("interaction",)) or "conjunctive"),
        "has_witness": has_witness,
        "study_stage": str(_first_present(row, ("study_stage",)) or "current"),
        "dataset_id": dataset_id,
    }


def _dedup_key_for_row(dataset_id: str, raw_row: dict[str, Any], norm: dict[str, Any]) -> tuple[Any, ...] | None:
    """Build manifest-aligned deduplication / multi-skill collapse key."""
    sid = norm["student_id"]
    iid = norm["item_id"]
    ts_key = round(float(norm["timestamp_s"]), 6)

    if dataset_id == "assistments_2009_2017":
        order_id = _first_present(raw_row, ("order_id",))
        if order_id is not None:
            return (sid, "order", str(order_id), iid)
        if _first_present(raw_row, ("event_id",)) is None:
            return (sid, "ts_item", ts_key, iid)
        return None

    if dataset_id == "fsrs_anki":
        return (sid, iid, ts_key)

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


def normalize_public_dataset_rows(dataset_id: str, raw_rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pure-stdlib batch normalizer: dedup/collapse multi-skill rows, sort per student, then compute delta_t_days."""
    if dataset_id not in DATASET_MANIFEST:
        raise KeyError(f"Unknown dataset_id '{dataset_id}'. Expected one of {sorted(DATASET_MANIFEST)}.")

    # Stage 1: parse rows preserving raw timestamps, collapse multi-skill rows / deduplicate per manifest.
    collapsed: list[dict[str, Any]] = []
    by_dedup_key: dict[tuple[Any, ...], dict[str, Any]] = {}
    dropped = 0

    for idx, row in enumerate(raw_rows):
        norm = normalize_public_row(dataset_id, row, idx)
        if norm is None:
            dropped += 1
            continue
        has_explicit_dt = _parse_float(_first_present(row, ("delta_t_days", "delta_t"))) is not None
        has_explicit_eid = _first_present(row, ("event_id",)) is not None
        dkey = _dedup_key_for_row(dataset_id, row, norm)

        if dkey is not None and dkey in by_dedup_key:
            existing = by_dedup_key[dkey]
            if dataset_id in ("assistments_2009_2017", "algebra_2005_2006"):
                # Collapse multi-skill row expansion into one Multi-KC event.
                merged_kcs = list(dict.fromkeys(existing["record"]["kc_ids"] + norm["kc_ids"]))
                existing["record"]["kc_ids"] = merged_kcs
                existing["record"]["kc_weights"] = _recompute_uniform_weights(merged_kcs)
                if _HELP_SEVERITY[norm["help_level"]] > _HELP_SEVERITY[existing["record"]["help_level"]]:
                    existing["record"]["help_level"] = norm["help_level"]
                existing["record"]["timestamp_s"] = min(existing["record"]["timestamp_s"], norm["timestamp_s"])
            elif norm["timestamp_s"] < existing["record"]["timestamp_s"]:
                # For fsrs_anki / ednet_kt1_kt3, manifest retains the earliest valid submission even on unsorted input.
                existing["record"] = norm
                existing["orig_idx"] = idx
                existing["has_explicit_dt"] = has_explicit_dt
                existing["has_explicit_eid"] = has_explicit_eid
            continue

        entry = {
            "record": norm,
            "orig_idx": idx,
            "has_explicit_dt": has_explicit_dt,
            "has_explicit_eid": has_explicit_eid,
        }
        collapsed.append(entry)
        if dkey is not None:
            by_dedup_key[dkey] = entry

    if not collapsed:
        raise ValueError(
            f"Dataset '{dataset_id}' produced 0 valid records after outcome/schema filtering (dropped={dropped})."
        )

    # Stage 2: sort per student strictly ascending by real (timestamp_s, orig_idx) BEFORE deriving delta_t_days & event_id.
    by_student: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for entry in collapsed:
        by_student[entry["record"]["student_id"]].append(entry)

    records: list[dict[str, Any]] = []
    for sid in sorted(by_student):
        stu_entries = sorted(by_student[sid], key=lambda e: (float(e["record"]["timestamp_s"]), int(e["orig_idx"])))
        prev_ts: float | None = None
        sid_core = sid[len(dataset_id) + 1 :] if sid.startswith(f"{dataset_id}:") else sid
        for chrono_idx, entry in enumerate(stu_entries):
            rec = entry["record"]
            ts = float(rec["timestamp_s"])
            if not entry["has_explicit_dt"]:
                rec["delta_t_days"] = 0.0 if prev_ts is None else round(max(0.0, (ts - prev_ts) / 86_400.0), 6)
            if not entry["has_explicit_eid"]:
                rec["event_id"] = f"{dataset_id}:{sid_core}:{chrono_idx}"
            prev_ts = ts
            records.append(rec)

    return records


def load_public_dataset_records(dataset_id: str, data_dir: str | Path, *, max_rows: int = 200_000) -> list[dict[str, Any]]:
    """Load and normalize a pre-downloaded public dataset from CSV/Parquet in Colab full mode.

    Expects pre-normalized or standard raw files placed under `<data_dir>/<dataset_id>.parquet`
    or `<data_dir>/<dataset_id>.csv`. Raises FileNotFoundError if not present so Colab notebooks
    can prompt download or fall back cleanly without implicit hidden network calls.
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
    try:
        import pandas as pd  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError("Loading Parquet/CSV public datasets requires pandas/pyarrow (install requirements-colab.txt).") from exc

    df = pd.read_parquet(parquet_path) if parquet_path.exists() else pd.read_csv(csv_path)
    if len(df) > max_rows:
        df = df.iloc[:max_rows].copy()

    return normalize_public_dataset_rows(dataset_id, df.to_dict(orient="records"))
