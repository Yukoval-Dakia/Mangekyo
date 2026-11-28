"""Public dataset manifest and leak-free student-level forward splitting for Track GPU-Lab.

Pure Python standard library implementation (no numpy/pandas/torch required in smoke mode).
Aligns with docs/design/dynamic-learning-environment-and-cognition-algorithm.md §7.1.
"""
from __future__ import annotations

import hashlib
import json
from collections import defaultdict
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

    default_kli = DATASET_MANIFEST[dataset_id]["primary_kli_profiles"][0]
    records: list[dict[str, Any]] = []
    last_ts: dict[str, float] = {}
    for idx, row in enumerate(df.to_dict(orient="records")):
        sid = str(row.get("student_id") or row.get("user_id") or row.get("Anon Student Id") or f"s{idx}")
        iid = str(row.get("item_id") or row.get("question_id") or row.get("card_id") or row.get("problem_id") or f"i{idx}")
        ts = float(row.get("timestamp_s") or (float(row.get("timestamp", idx * 60_000)) / 1000.0))
        prev = last_ts.get(sid)
        if prev is not None and ts < prev:
            ts = prev
        dt_raw = row.get("delta_t_days")
        delta_t = max(0.0, float(dt_raw)) if dt_raw is not None else (0.0 if prev is None else max(0.0, (ts - prev) / 86_400.0))
        last_ts[sid] = ts
        raw_kcs = row.get("kc_ids") or row.get("skill_id") or row.get("tags") or f"{dataset_id}:kc0"
        if isinstance(raw_kcs, str):
            kc_list = [part.strip() for part in raw_kcs.replace("~~", ";").split(";") if part.strip()]
        elif isinstance(raw_kcs, (list, tuple)):
            kc_list = [str(x) for x in raw_kcs if str(x).strip()]
        else:
            kc_list = [str(raw_kcs)]
        if not kc_list:
            kc_list = [f"{dataset_id}:kc0"]
        w = round(1.0 / len(kc_list), 6)
        weights = [w for _ in kc_list]
        weights[-1] = round(1.0 - sum(weights[:-1]), 6)
        raw_out = row.get("outcome", row.get("correct", 1))
        if isinstance(raw_out, str):
            outcome = raw_out if raw_out in ("correct", "incorrect", "partial") else ("correct" if raw_out == "1" else "incorrect")
        else:
            outcome = "correct" if float(raw_out) >= 0.5 else "incorrect"
        score_norm = float(row.get("score_norm", 1.0 if outcome == "correct" else (0.5 if outcome == "partial" else 0.0)))
        help_raw = str(row.get("help_level", "independent"))
        if help_raw not in ("independent", "hinted", "solution_seen"):
            hints = float(row.get("hint_count", row.get("Hints", 0)) or 0)
            help_raw = "hinted" if hints > 0 else "independent"
        kli = str(row.get("kli_profile", default_kli))
        if kli not in KLI_PROFILES:
            kli = default_kli
        records.append({
            "event_id": str(row.get("event_id") or f"{dataset_id}:{sid}:{idx}"),
            "student_id": sid,
            "item_id": iid,
            "kc_ids": kc_list,
            "kc_weights": weights,
            "kli_profile": kli,
            "timestamp_s": ts,
            "delta_t_days": delta_t,
            "outcome": outcome,
            "score_norm": min(1.0, max(0.0, score_norm)),
            "help_level": help_raw,
            "item_novelty": str(row.get("item_novelty", "isomorphic")),
            "interaction": str(row.get("interaction", "conjunctive")),
            "has_witness": bool(row.get("has_witness", True)),
            "study_stage": str(row.get("study_stage", "current")),
            "dataset_id": dataset_id,
        })
    return records
