"""Unit, ablation, protocol, budget, and 10k-event P95 latency tests for ml_sensorium."""

import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ml_sensorium
import worker


def _base_payload(as_of="2026-10-29T00:00:00.000Z", **overrides):
    data = {
        "as_of": as_of,
        "events": [],
        "entities": [],
        "graph_edges": [],
        "orphan_pages": [],
        "recent_mistakes": [],
        "source_fragments": [],
    }
    data.update(overrides)
    return data


def _ev(idx, cid, corr, ind, lat=0.0, load=0.3, p_hat=None, sess=None, item_type="numeric", ts=None):
    day = 1 + (idx // 24) % 28
    hr = idx % 24
    return {
        "event_id": f"ev-{idx}-{cid}",
        "fact_id": f"fact-{idx}",
        "fact_rev": 1,
        "access_epoch": "1",
        "occurred_at": ts or f"2026-10-{day:02d}T{hr:02d}:00:00.000Z",
        "concept_ids": [cid],
        "item_type": item_type,
        "session_key": sess or f"s-{idx}",
        "correctness": corr,
        "independence": ind,
        "latency_residual": lat,
        "load": load,
        "p_hat": p_hat,
    }


def test_s1_false_mastery_degradation_and_cold_start():
    cold = ml_sensorium.derive(_base_payload(events=[_ev(i, "c1", 1.0, 1.0) for i in range(3)]))
    s1_cold = cold["s1_changepoint"]
    assert s1_cold["status"] == "unknown"
    assert s1_cold["changepoints"] == []
    lo, hi = s1_cold["uncertainty_interval"]
    assert hi - lo >= 0.4

    # C1: assisted-to-independent drop => false_mastery; pure independent drop (pre_i=1, post_i=1) => degradation.
    events = (
        [_ev(i, "c-fm", 1.0, 0.0, lat=0.1, load=0.3) for i in range(6)]
        + [_ev(6 + i, "c-fm", 0.0, 1.0, lat=1.9, load=0.7) for i in range(5)]
        + [_ev(i, "c-deg", 1.0, 1.0, lat=0.0, load=0.3) for i in range(6)]
        + [_ev(6 + i, "c-deg", 0.0, 1.0, lat=1.5, load=0.5) for i in range(5)]
        + [_ev(20 + i, "c-ok", 1.0, 1.0, lat=0.0, load=0.3) for i in range(10)]
    )
    payload = _base_payload(events=events)
    assert ml_sensorium.is_sensorium_input(payload)
    res = ml_sensorium.derive(payload)
    s1 = res["s1_changepoint"]
    assert s1["status"] == "observed"
    by_target = {cp["target_id"]: cp for cp in s1["changepoints"] if cp["target_kind"] == "concept"}
    assert set(by_target) == {"c-fm", "c-deg"}
    assert by_target["c-fm"]["kind"] == "false_mastery"
    assert by_target["c-fm"]["changepoint_prob"] >= 0.7
    assert by_target["c-deg"]["kind"] == "degradation"
    assert by_target["c-deg"]["pre_independence"] == 1.0 and by_target["c-deg"]["post_independence"] == 1.0
    valid_ids = {e["event_id"] for e in events}
    assert by_target["c-fm"]["evidence_event_ids"] and set(by_target["c-fm"]["evidence_event_ids"]) <= valid_ids


def test_s2_unlinked_coerror_truncation_and_z_floor():
    assert not ml_sensorium.is_sensorium_input(_base_payload(config={"z_threshold": 2.5}))
    cold = ml_sensorium.derive(_base_payload(events=[_ev(i, "c1", 0.0, 1.0, p_hat=0.8) for i in range(2)]))
    assert cold["s2_coerror"]["status"] == "insufficient_data"
    assert cold["s2_coerror"]["clusters"] == []

    events = []
    idx = 0
    for b in range(30):
        sess = f"basket-{b}"
        if b < 6:
            events.append(_ev(idx, "c-phys", 0.0, 1.0, p_hat=0.9, sess=sess))
            events.append(_ev(idx + 1, "c-math", 0.0, 1.0, p_hat=0.9, sess=sess))
            events.append(_ev(idx + 2, "c-link-a", 0.0, 1.0, p_hat=0.9, sess=sess))
            events.append(_ev(idx + 3, "c-link-b", 0.0, 1.0, p_hat=0.9, sess=sess))
            idx += 4
        else:
            events.append(_ev(idx, f"c-bg-{b % 5}", 0.0, 1.0, p_hat=0.85, sess=sess))
            idx += 1

    entities = [
        {"entity_id": "c-phys", "kind": "concept", "chapter_id": "ch-p1", "subject_id": "physics"},
        {"entity_id": "c-math", "kind": "concept", "chapter_id": "ch-m3", "subject_id": "math"},
        {"entity_id": "c-link-a", "kind": "concept", "chapter_id": "ch-a", "subject_id": "physics"},
        {"entity_id": "c-link-b", "kind": "concept", "chapter_id": "ch-b", "subject_id": "math"},
    ]
    edges = [{"from_id": "c-link-a", "to_id": "c-link-b", "relation": "prereq_of"}]
    res = ml_sensorium.derive(_base_payload(events=events, entities=entities, graph_edges=edges))
    s2 = res["s2_coerror"]
    assert s2["status"] == "observed" and s2["truncated"] is False
    assert any(
        set(["c-phys", "c-math"]) <= set(cl["entity_ids"])
        and cl["z_score"] > 3.0 and cl["cross_chapter"] and cl["cross_subject"]
        and cl["pmi_score"] > 0.0 and cl["nmf_cohesion"] > 0.0
        for cl in s2["clusters"]
    )
    assert not any(set(["c-link-a", "c-link-b"]) == set(cl["entity_ids"]) for cl in s2["clusters"])

    # C4: truncated graph edges must conservatively suppress unconfirmed S2 pairs.
    trunc_res = ml_sensorium.derive(_base_payload(
        events=events, entities=entities, graph_edges=edges,
        config={"graph_edges_truncated": True},
    ))
    assert trunc_res["s2_coerror"]["status"] == "insufficient_data"
    assert trunc_res["s2_coerror"]["truncated"] is True
    assert trunc_res["s2_coerror"]["clusters"] == []


def test_s3_gravity_conflicts_merges_as_of_cutoff_and_dense_budget():
    empty = ml_sensorium.derive(_base_payload())
    assert empty["s3_vector_radar"]["status"] == "unknown"

    relevant_ids = {"p-rel-0", "p-rel-1", "p-rel-2"}
    orphans = [
        {"page_id": "p-rel-0", "updated_at": "2026-10-01T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [0.99, 0.1, 0.0, 0.0]},
        {"page_id": "p-rel-1", "updated_at": "2026-10-02T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [0.95, 0.3, 0.0, 0.0]},
        {"page_id": "p-rel-2", "updated_at": "2026-10-03T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [0.92, 0.38, 0.0, 0.0]},
        # C5: future orphan page (> as_of) must be excluded even with identical vector.
        {"page_id": "p-future", "updated_at": "2026-10-30T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [1.0, 0.05, 0.0, 0.0]},
    ] + [
        {"page_id": f"p-new-{i}", "updated_at": f"2026-10-{15 + i:02d}T00:00:00.000Z", "concept_ids": ["c9"],
         "embedding_model": "stem-4", "vector": [0.0, 0.0, 0.9, 0.4 + 0.01 * i]}
        for i in range(9)
    ]
    mistakes = [
        {"event_id": "m-1", "occurred_at": "2026-10-28T10:00:00.000Z", "severity": 1.0,
         "concept_ids": ["c0"], "embedding_model": "stem-4", "vector": [1.0, 0.05, 0.0, 0.0]},
        # C5: future mistake (> as_of) must be excluded, never clamped to age=0.
        {"event_id": "m-future", "occurred_at": "2026-10-30T10:00:00.000Z", "severity": 1.0,
         "concept_ids": ["c9"], "embedding_model": "stem-4", "vector": [0.0, 0.0, 0.9, 0.45]},
    ]
    fragments = [
        {"item_id": "f-a", "source_id": "src-1", "concept_ids": ["c0"], "embedding_model": "stem-4",
         "vector": [1.0, 0.0, 0.0, 0.0], "polarity": "affirm"},
        {"item_id": "f-b", "source_id": "src-2", "concept_ids": ["c0"], "embedding_model": "stem-4",
         "vector": [0.95, 0.2, 0.0, 0.0], "polarity": "deny"},
        {"item_id": "f-c", "source_id": "src-3", "concept_ids": ["c0"], "embedding_model": "stem-4",
         "vector": [0.1, 0.99, 0.0, 0.0]},
    ]
    entities = [
        {"entity_id": "c-dup-1", "kind": "concept", "embedding_model": "stem-4", "vector": [0.9, 0.43, 0.0, 0.0]},
        {"entity_id": "c-dup-2", "kind": "concept", "embedding_model": "stem-4", "vector": [0.91, 0.41, 0.0, 0.0]},
        {"entity_id": "c-other", "kind": "concept", "embedding_model": "other-4", "vector": [0.9, 0.43, 0.0, 0.0]},
    ]
    events = [_ev(0, "c0", 1.0, 1.0), _ev(1, "c0", 0.0, 1.0, ts="2026-10-30T12:00:00.000Z")]
    res = ml_sensorium.derive(_base_payload(
        events=events, orphan_pages=orphans, recent_mistakes=mistakes,
        source_fragments=fragments, entities=entities, config={"top_k_orphans": 3},
    ))
    assert res["event_count"] == 1
    s3 = res["s3_vector_radar"]
    assert s3["status"] == "observed" and s3["truncated"] is False
    gravity_top3 = [h["page_id"] for h in s3["orphan_gravity"][:3]]
    assert set(gravity_top3) == relevant_ids and "p-future" not in gravity_top3
    assert all("m-future" not in h["matched_mistake_ids"] for h in s3["orphan_gravity"])
    assert any(p["tension_kind"] == "polarity_conflict" and {p["left_id"], p["right_id"]} == {"f-a", "f-b"}
               for p in s3["conflict_pairs"])
    assert any(p["tension_kind"] == "cross_source_divergence" and {p["left_id"], p["right_id"]} == {"f-a", "f-c"}
               for p in s3["conflict_pairs"])
    assert len(s3["merge_candidates"]) == 1
    assert {s3["merge_candidates"][0]["left_id"], s3["merge_candidates"][0]["right_id"]} == {"c-dup-1", "c-dup-2"}

    # C3/C4: truncated edges must disable orphan_gravity and unconfirmed merge candidates.
    edge_trunc = ml_sensorium.derive(_base_payload(
        orphan_pages=orphans, recent_mistakes=mistakes, source_fragments=fragments,
        entities=entities, config={"graph_edges_truncated": True},
    ))
    assert edge_trunc["s3_vector_radar"]["truncated"] is True
    assert edge_trunc["s3_vector_radar"]["orphan_gravity"] == []
    assert edge_trunc["s3_vector_radar"]["merge_candidates"] == []
    assert len(edge_trunc["s3_vector_radar"]["conflict_pairs"]) >= 1
    orphan_only_trunc = ml_sensorium.derive(_base_payload(
        orphan_pages=orphans, recent_mistakes=mistakes, config={"graph_edges_truncated": True},
    ))
    assert orphan_only_trunc["s3_vector_radar"]["status"] == "unknown"
    assert orphan_only_trunc["s3_vector_radar"]["reason"] == "graph_edges_truncated"
    assert orphan_only_trunc["s3_vector_radar"]["truncated"] is True
    assert orphan_only_trunc["s3_vector_radar"]["orphan_gravity"] == []

    # C3: dense high-dim vectors hit deterministic work budget quickly and emit truncated=True.
    vec = [1.0 if k % 3 == 0 else 0.2 for k in range(1024)]
    dense = _base_payload(
        entities=[
            {"entity_id": f"e{i:03d}", "kind": "concept", "embedding_model": "m1024", "vector": vec}
            for i in range(160)
        ],
        orphan_pages=[
            {"page_id": f"p{i:03d}", "updated_at": "2026-10-28T00:00:00.000Z", "concept_ids": ["c0"],
             "embedding_model": "m1024", "vector": vec}
            for i in range(160)
        ],
        recent_mistakes=[
            {"event_id": f"m{i:03d}", "occurred_at": "2026-10-28T00:00:00.000Z", "severity": 1.0,
             "concept_ids": ["c0"], "embedding_model": "m1024", "vector": vec}
            for i in range(160)
        ],
        source_fragments=[
            {"item_id": f"f{i:03d}", "source_id": f"s{i:03d}", "concept_ids": ["c0", "c1"],
             "embedding_model": "m1024", "vector": vec, "polarity": "affirm" if i % 2 == 0 else "deny"}
            for i in range(160)
        ],
    )
    t0 = time.perf_counter()
    dense_res = ml_sensorium.derive(dense)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert dense_res["s3_vector_radar"]["truncated"] is True
    assert len(dense_res["s3_vector_radar"]["orphan_gravity"]) <= 5
    assert len(dense_res["s3_vector_radar"]["conflict_pairs"]) <= 12
    assert len(dense_res["s3_vector_radar"]["merge_candidates"]) <= 12
    assert elapsed_ms < 500.0, f"dense S3 budget exceeded 500ms: {elapsed_ms:.2f}ms"


def test_worker_dispatch_and_10k_events_p95_latency():
    bad = worker.handle({"id": "r-bad", "deriver": "faculty/ml-sensorium@1", "input": {"bad": True}})
    assert bad["error"] == "invalid ml-sensorium input"

    events = []
    for i in range(10_000):
        c_idx = i % 50
        sec = i * 60
        day = 1 + (sec // 86400) % 28
        hr = (sec // 3600) % 24
        mi = (sec // 60) % 60
        seq = i // 50
        corr = 1.0 if (c_idx == 0 and seq < 194) else (0.0 if c_idx == 0 else (1.0 if i % 7 else 0.0))
        ind = 0.0 if (c_idx == 0 and seq < 194) else 1.0
        lat = 0.1 if (c_idx == 0 and seq < 194) else (2.0 if c_idx == 0 else 0.0)
        events.append({
            "event_id": f"e{i}", "fact_id": f"f{i}", "fact_rev": 1, "access_epoch": "1",
            "occurred_at": f"2026-10-{day:02d}T{hr:02d}:{mi:02d}:00.000Z",
            "concept_ids": [f"c{c_idx:02d}"], "item_type": "numeric", "session_key": f"s-{seq}",
            "correctness": corr, "independence": ind, "latency_residual": lat, "load": 0.4, "p_hat": 0.85,
        })
    orphans = [
        {"page_id": f"p{i}", "updated_at": f"2026-10-{1 + (i % 28):02d}T00:00:00.000Z",
         "concept_ids": [f"c{i:02d}"], "embedding_model": "stem-16",
         "vector": [1.0 if k == (i % 16) else 0.05 for k in range(16)]}
        for i in range(40)
    ]
    mistakes = [
        {"event_id": f"e{i}", "occurred_at": "2026-10-28T12:00:00.000Z", "severity": 0.9,
         "concept_ids": ["c00"], "embedding_model": "stem-16",
         "vector": [1.0 if k == 0 else 0.05 for k in range(16)]}
        for i in range(10)
    ]
    payload = _base_payload(events=events, orphan_pages=orphans, recent_mistakes=mistakes)
    resp = worker.handle({"id": "r-10k", "deriver": "faculty/ml-sensorium@1", "input": payload})
    assert "value" in resp and resp["value"]["value"]["event_count"] == 10_000
    assert resp["value"]["value"]["s1_changepoint"]["changepoints"][0]["target_id"] == "c00"

    wall_samples = []
    cpu_samples = []
    for _ in range(20):
        w0 = time.perf_counter()
        c0 = time.process_time()
        ml_sensorium.derive(payload)
        wall_samples.append((time.perf_counter() - w0) * 1000.0)
        cpu_samples.append((time.process_time() - c0) * 1000.0)
    wall_samples.sort()
    cpu_samples.sort()
    p95_idx = math.ceil(0.95 * len(wall_samples)) - 1
    cpu_p95 = cpu_samples[p95_idx]
    wall_p95 = wall_samples[p95_idx]
    assert cpu_p95 < 50.0, f"10k events CPU nearest-rank P95 {cpu_p95:.2f}ms exceeded 50ms budget"
    assert wall_p95 < 250.0, f"10k events wall nearest-rank P95 {wall_p95:.2f}ms exceeded jitter-safe cap"


if __name__ == "__main__":
    test_s1_false_mastery_degradation_and_cold_start()
    test_s2_unlinked_coerror_truncation_and_z_floor()
    test_s3_gravity_conflicts_merges_as_of_cutoff_and_dense_budget()
    test_worker_dispatch_and_10k_events_p95_latency()
    print("test_ml_sensorium: ALL PASSED")
