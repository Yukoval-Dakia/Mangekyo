"""Unit, ablation, protocol, and 10k-event P95 latency tests for ml_sensorium."""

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


def _ev(idx, cid, corr, ind, lat=0.0, load=0.3, p_hat=None, sess=None, item_type="numeric"):
    day = 1 + (idx // 24) % 28
    hr = idx % 24
    return {
        "event_id": f"ev-{idx}-{cid}",
        "fact_id": f"fact-{idx}",
        "fact_rev": 1,
        "access_epoch": "1",
        "occurred_at": f"2026-10-{day:02d}T{hr:02d}:00:00.000Z",
        "concept_ids": [cid],
        "item_type": item_type,
        "session_key": sess or f"s-{idx}",
        "correctness": corr,
        "independence": ind,
        "latency_residual": lat,
        "load": load,
        "p_hat": p_hat,
    }


def test_s1_false_mastery_steady_and_cold_start():
    cold = ml_sensorium.derive(_base_payload(events=[_ev(i, "c1", 1.0, 1.0) for i in range(3)]))
    s1_cold = cold["s1_changepoint"]
    assert s1_cold["status"] == "unknown"
    assert s1_cold["changepoints"] == []
    lo, hi = s1_cold["uncertainty_interval"]
    assert hi - lo >= 0.4

    events = (
        [_ev(i, "c-fm", 1.0, 0.0, lat=0.1, load=0.3) for i in range(6)]
        + [_ev(6 + i, "c-fm", 0.0, 1.0, lat=1.9, load=0.7) for i in range(5)]
        + [_ev(20 + i, "c-ok", 1.0, 1.0, lat=0.0, load=0.3) for i in range(10)]
    )
    payload = _base_payload(events=events)
    assert ml_sensorium.is_sensorium_input(payload)
    res = ml_sensorium.derive(payload)
    s1 = res["s1_changepoint"]
    assert s1["status"] == "observed"
    concept_hits = [cp for cp in s1["changepoints"] if cp["target_kind"] == "concept"]
    assert len(concept_hits) == 1
    hit = concept_hits[0]
    assert hit["target_id"] == "c-fm"
    assert hit["kind"] == "false_mastery"
    assert hit["changepoint_prob"] >= 0.7
    valid_ids = {e["event_id"] for e in events}
    assert hit["evidence_event_ids"] and set(hit["evidence_event_ids"]) <= valid_ids


def test_s2_unlinked_cross_subject_coerror_and_insufficient_data():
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
    assert s2["status"] == "observed"
    assert any(
        set(["c-phys", "c-math"]) <= set(cl["entity_ids"])
        and cl["z_score"] > 3.0 and cl["cross_chapter"] and cl["cross_subject"]
        and cl["pmi_score"] > 0.0 and cl["nmf_cohesion"] > 0.0
        for cl in s2["clusters"]
    )
    assert not any(set(["c-link-a", "c-link-b"]) == set(cl["entity_ids"]) for cl in s2["clusters"])


def test_s3_orphan_gravity_outperforms_recency_plus_conflicts_and_merges():
    empty = ml_sensorium.derive(_base_payload())
    assert empty["s3_vector_radar"]["status"] == "unknown"

    # 3 relevant older orphan pages vs 9 irrelevant newer orphan pages.
    relevant_ids = {"p-rel-0", "p-rel-1", "p-rel-2"}
    orphans = [
        {"page_id": "p-rel-0", "updated_at": "2026-10-01T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [0.99, 0.1, 0.0, 0.0]},
        {"page_id": "p-rel-1", "updated_at": "2026-10-02T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [0.95, 0.3, 0.0, 0.0]},
        {"page_id": "p-rel-2", "updated_at": "2026-10-03T00:00:00.000Z", "concept_ids": ["c0"],
         "embedding_model": "stem-4", "vector": [0.92, 0.38, 0.0, 0.0]},
    ] + [
        {"page_id": f"p-new-{i}", "updated_at": f"2026-10-{15 + i:02d}T00:00:00.000Z", "concept_ids": ["c9"],
         "embedding_model": "stem-4", "vector": [0.0, 0.0, 0.9, 0.4 + 0.01 * i]}
        for i in range(9)
    ]
    mistakes = [
        {"event_id": "m-1", "occurred_at": "2026-10-28T10:00:00.000Z", "severity": 1.0,
         "concept_ids": ["c0"], "embedding_model": "stem-4", "vector": [1.0, 0.05, 0.0, 0.0]},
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
    res = ml_sensorium.derive(_base_payload(
        orphan_pages=orphans, recent_mistakes=mistakes, source_fragments=fragments,
        entities=entities, config={"top_k_orphans": 3},
    ))
    s3 = res["s3_vector_radar"]
    assert s3["status"] == "observed"
    recency_top3 = [p["page_id"] for p in sorted(orphans, key=lambda p: p["updated_at"], reverse=True)[:3]]
    gravity_top3 = [h["page_id"] for h in s3["orphan_gravity"][:3]]
    recency_hits = sum(1 for pid in recency_top3 if pid in relevant_ids)
    gravity_hits = sum(1 for pid in gravity_top3 if pid in relevant_ids)
    assert recency_hits == 0 and gravity_hits == 3
    assert any(p["tension_kind"] == "polarity_conflict" and {p["left_id"], p["right_id"]} == {"f-a", "f-b"}
               for p in s3["conflict_pairs"])
    assert any(p["tension_kind"] == "cross_source_divergence" and {p["left_id"], p["right_id"]} == {"f-a", "f-c"}
               for p in s3["conflict_pairs"])
    assert len(s3["merge_candidates"]) == 1
    assert {s3["merge_candidates"][0]["left_id"], s3["merge_candidates"][0]["right_id"]} == {"c-dup-1", "c-dup-2"}


def test_worker_dispatch_and_10k_events_p95_under_50ms():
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

    samples = []
    for _ in range(15):
        t0 = time.perf_counter()
        ml_sensorium.derive(payload)
        samples.append((time.perf_counter() - t0) * 1000.0)
    samples.sort()
    p95 = samples[int(0.95 * (len(samples) - 1))]
    assert p95 < 50.0, f"10k events P95 {p95:.2f}ms exceeded 50ms budget"


if __name__ == "__main__":
    test_s1_false_mastery_steady_and_cold_start()
    test_s2_unlinked_cross_subject_coerror_and_insufficient_data()
    test_s3_orphan_gravity_outperforms_recency_plus_conflicts_and_merges()
    test_worker_dispatch_and_10k_events_p95_under_50ms()
    print("test_ml_sensorium: ALL PASSED")
