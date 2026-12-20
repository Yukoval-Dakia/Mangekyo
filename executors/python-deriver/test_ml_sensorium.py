"""Unit, ablation, protocol, budget, and 10k-event P95 latency tests for ml_sensorium."""

import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ml_sensorium
import worker


def _payload(as_of="2026-10-29T00:00:00.000Z", **kw):
    base = {k: [] for k in ("events", "entities", "graph_edges", "orphan_pages", "recent_mistakes", "source_fragments")}
    return {"as_of": as_of, **base, **kw}


def _ev(idx, cid, corr, ind, lat=0.0, load=0.3, p_hat=None, sess=None, item_type="numeric", ts=None):
    day, hr = 1 + (idx // 24) % 28, idx % 24
    return {
        "event_id": f"ev-{idx}-{cid}", "fact_id": f"fact-{idx}", "fact_rev": 1, "access_epoch": "1",
        "occurred_at": ts or f"2026-10-{day:02d}T{hr:02d}:00:00.000Z", "concept_ids": [cid],
        "item_type": item_type, "session_key": sess or f"s-{idx}",
        "correctness": corr, "independence": ind, "latency_residual": lat, "load": load, "p_hat": p_hat,
    }


def _orphan(pid, day, cids, vec, model="stem-4"):
    return {"page_id": pid, "updated_at": f"2026-10-{day:02d}T00:00:00.000Z", "concept_ids": cids,
            "embedding_model": model, "vector": vec}


def _mistake(eid, ts, cids, vec, sev=1.0, model="stem-4"):
    return {"event_id": eid, "occurred_at": ts, "severity": sev, "concept_ids": cids,
            "embedding_model": model, "vector": vec}


def _frag(iid, sid, cids, vec, pol=None, model="stem-4"):
    row = {"item_id": iid, "source_id": sid, "concept_ids": cids, "embedding_model": model, "vector": vec}
    return row if pol is None else {**row, "polarity": pol}


def _ent(eid, **kw):
    return {"entity_id": eid, "kind": "concept", **kw}


def test_s1_false_mastery_degradation_and_cold_start():
    s1_cold = ml_sensorium.derive(_payload(events=[_ev(i, "c1", 1.0, 1.0) for i in range(3)]))["s1_changepoint"]
    assert s1_cold["status"] == "unknown" and s1_cold["changepoints"] == []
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
    payload = _payload(events=events)
    assert ml_sensorium.is_sensorium_input(payload)
    s1 = ml_sensorium.derive(payload)["s1_changepoint"]
    assert s1["status"] == "observed"
    by_target = {cp["target_id"]: cp for cp in s1["changepoints"] if cp["target_kind"] == "concept"}
    assert set(by_target) == {"c-fm", "c-deg"}
    assert by_target["c-fm"]["kind"] == "false_mastery" and by_target["c-fm"]["changepoint_prob"] >= 0.7
    assert by_target["c-deg"]["kind"] == "degradation"
    assert (by_target["c-deg"]["pre_independence"], by_target["c-deg"]["post_independence"]) == (1.0, 1.0)
    valid_ids = {e["event_id"] for e in events}
    assert by_target["c-fm"]["evidence_event_ids"] and set(by_target["c-fm"]["evidence_event_ids"]) <= valid_ids


def test_s2_unlinked_coerror_truncation_and_z_floor():
    assert not ml_sensorium.is_sensorium_input(_payload(config={"z_threshold": 2.5}))
    cold = ml_sensorium.derive(_payload(events=[_ev(i, "c1", 0.0, 1.0, p_hat=0.8) for i in range(2)]))["s2_coerror"]
    assert cold["status"] == "insufficient_data" and cold["clusters"] == []

    events, idx = [], 0
    for b in range(30):
        cids = ("c-phys", "c-math", "c-link-a", "c-link-b") if b < 6 else (f"c-bg-{b % 5}",)
        for cid in cids:
            events.append(_ev(idx, cid, 0.0, 1.0, p_hat=0.9 if b < 6 else 0.85, sess=f"basket-{b}"))
            idx += 1

    entities = [
        _ent("c-phys", chapter_id="ch-p1", subject_id="physics"),
        _ent("c-math", chapter_id="ch-m3", subject_id="math"),
        _ent("c-link-a", chapter_id="ch-a", subject_id="physics"),
        _ent("c-link-b", chapter_id="ch-b", subject_id="math"),
    ]
    edges = [{"from_id": "c-link-a", "to_id": "c-link-b", "relation": "prereq_of"}]
    s2 = ml_sensorium.derive(_payload(events=events, entities=entities, graph_edges=edges))["s2_coerror"]
    assert s2["status"] == "observed" and s2["truncated"] is False
    assert any(
        {"c-phys", "c-math"} <= set(cl["entity_ids"]) and cl["z_score"] > 3.0
        and cl["cross_chapter"] and cl["cross_subject"] and cl["pmi_score"] > 0.0 and cl["nmf_cohesion"] > 0.0
        for cl in s2["clusters"]
    )
    assert not any(set(cl["entity_ids"]) == {"c-link-a", "c-link-b"} for cl in s2["clusters"])

    # C4: truncated graph edges must conservatively suppress unconfirmed S2 pairs.
    trunc = ml_sensorium.derive(
        _payload(events=events, entities=entities, graph_edges=edges, config={"graph_edges_truncated": True})
    )["s2_coerror"]
    assert trunc["status"] == "insufficient_data" and trunc["truncated"] is True and trunc["clusters"] == []


def test_s3_gravity_conflicts_merges_as_of_cutoff_and_dense_budget():
    assert ml_sensorium.derive(_payload())["s3_vector_radar"]["status"] == "unknown"

    relevant_ids = {"p-rel-0", "p-rel-1", "p-rel-2"}
    orphans = [
        _orphan("p-rel-0", 1, ["c0"], [0.99, 0.1, 0.0, 0.0]),
        _orphan("p-rel-1", 2, ["c0"], [0.95, 0.3, 0.0, 0.0]),
        _orphan("p-rel-2", 3, ["c0"], [0.92, 0.38, 0.0, 0.0]),
        # C5: future orphan page (> as_of) must be excluded even with identical vector.
        _orphan("p-future", 30, ["c0"], [1.0, 0.05, 0.0, 0.0]),
        *[_orphan(f"p-new-{i}", 15 + i, ["c9"], [0.0, 0.0, 0.9, 0.4 + 0.01 * i]) for i in range(9)],
    ]
    mistakes = [
        _mistake("m-1", "2026-10-28T10:00:00.000Z", ["c0"], [1.0, 0.05, 0.0, 0.0]),
        # C5: future mistake (> as_of) must be excluded, never clamped to age=0.
        _mistake("m-future", "2026-10-30T10:00:00.000Z", ["c9"], [0.0, 0.0, 0.9, 0.45]),
    ]
    fragments = [
        _frag("f-a", "src-1", ["c0"], [1.0, 0.0, 0.0, 0.0], "affirm"),
        _frag("f-b", "src-2", ["c0"], [0.95, 0.2, 0.0, 0.0], "deny"),
        _frag("f-c", "src-3", ["c0"], [0.1, 0.99, 0.0, 0.0]),
    ]
    entities = [
        _ent("c-dup-1", embedding_model="stem-4", vector=[0.9, 0.43, 0.0, 0.0]),
        _ent("c-dup-2", embedding_model="stem-4", vector=[0.91, 0.41, 0.0, 0.0]),
        _ent("c-other", embedding_model="other-4", vector=[0.9, 0.43, 0.0, 0.0]),
    ]
    events = [_ev(0, "c0", 1.0, 1.0), _ev(1, "c0", 0.0, 1.0, ts="2026-10-30T12:00:00.000Z")]
    res = ml_sensorium.derive(_payload(
        events=events, orphan_pages=orphans, recent_mistakes=mistakes,
        source_fragments=fragments, entities=entities, config={"top_k_orphans": 3},
    ))
    s3 = res["s3_vector_radar"]
    assert res["event_count"] == 1 and s3["status"] == "observed" and s3["truncated"] is False
    gravity_top3 = [h["page_id"] for h in s3["orphan_gravity"][:3]]
    assert set(gravity_top3) == relevant_ids and "p-future" not in gravity_top3
    assert all("m-future" not in h["matched_mistake_ids"] for h in s3["orphan_gravity"])
    for kind, pair in (("polarity_conflict", {"f-a", "f-b"}), ("cross_source_divergence", {"f-a", "f-c"})):
        assert any(p["tension_kind"] == kind and {p["left_id"], p["right_id"]} == pair for p in s3["conflict_pairs"])
    assert len(s3["merge_candidates"]) == 1
    assert {s3["merge_candidates"][0]["left_id"], s3["merge_candidates"][0]["right_id"]} == {"c-dup-1", "c-dup-2"}

    # C3/C4: truncated edges must disable orphan_gravity and unconfirmed merge candidates.
    edge_trunc = ml_sensorium.derive(_payload(
        orphan_pages=orphans, recent_mistakes=mistakes, source_fragments=fragments,
        entities=entities, config={"graph_edges_truncated": True},
    ))["s3_vector_radar"]
    assert edge_trunc["truncated"] is True and edge_trunc["orphan_gravity"] == []
    assert edge_trunc["merge_candidates"] == [] and len(edge_trunc["conflict_pairs"]) >= 1
    orphan_trunc = ml_sensorium.derive(_payload(
        orphan_pages=orphans, recent_mistakes=mistakes, config={"graph_edges_truncated": True},
    ))["s3_vector_radar"]
    assert orphan_trunc["status"] == "unknown" and orphan_trunc["reason"] == "graph_edges_truncated"
    assert orphan_trunc["truncated"] is True and orphan_trunc["orphan_gravity"] == []

    # C3: dense high-dim vectors hit deterministic work budget quickly and emit truncated=True.
    vec = [1.0 if k % 3 == 0 else 0.2 for k in range(1024)]
    dense = _payload(
        entities=[_ent(f"e{i:03d}", embedding_model="m1024", vector=vec) for i in range(160)],
        orphan_pages=[_orphan(f"p{i:03d}", 28, ["c0"], vec, "m1024") for i in range(160)],
        recent_mistakes=[_mistake(f"m{i:03d}", "2026-10-28T00:00:00.000Z", ["c0"], vec, 1.0, "m1024")
                         for i in range(160)],
        source_fragments=[_frag(f"f{i:03d}", f"s{i:03d}", ["c0", "c1"], vec,
                                "affirm" if i % 2 == 0 else "deny", "m1024") for i in range(160)],
    )
    t0 = time.perf_counter()
    dense_s3 = ml_sensorium.derive(dense)["s3_vector_radar"]
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert dense_s3["truncated"] is True and len(dense_s3["orphan_gravity"]) <= 5
    assert len(dense_s3["conflict_pairs"]) <= 12 and len(dense_s3["merge_candidates"]) <= 12
    assert elapsed_ms < 500.0, f"dense S3 budget exceeded 500ms: {elapsed_ms:.2f}ms"


def test_worker_dispatch_and_10k_events_p95_latency():
    assert worker.handle({"id": "r-bad", "deriver": "faculty/ml-sensorium@1", "input": {"bad": True}})["error"] == (
        "invalid ml-sensorium input"
    )
    events = []
    for i in range(10_000):
        c_idx, sec, seq = i % 50, i * 60, i // 50
        day, hr, mi = 1 + (sec // 86400) % 28, (sec // 3600) % 24, (sec // 60) % 60
        fm_pre = c_idx == 0 and seq < 194
        corr = 1.0 if fm_pre else (0.0 if c_idx == 0 else (1.0 if i % 7 else 0.0))
        events.append(_ev(
            i, f"c{c_idx:02d}", corr, 0.0 if fm_pre else 1.0,
            lat=0.1 if fm_pre else (2.0 if c_idx == 0 else 0.0), load=0.4, p_hat=0.85,
            sess=f"s-{seq}", ts=f"2026-10-{day:02d}T{hr:02d}:{mi:02d}:00.000Z",
        ))
    orphans = [_orphan(f"p{i}", 1 + (i % 28), [f"c{i:02d}"],
                       [1.0 if k == (i % 16) else 0.05 for k in range(16)], "stem-16") for i in range(40)]
    mistakes = [_mistake(f"e{i}", "2026-10-28T12:00:00.000Z", ["c00"],
                         [1.0 if k == 0 else 0.05 for k in range(16)], 0.9, "stem-16") for i in range(10)]
    payload = _payload(events=events, orphan_pages=orphans, recent_mistakes=mistakes)
    resp = worker.handle({"id": "r-10k", "deriver": "faculty/ml-sensorium@1", "input": payload})
    assert resp["value"]["value"]["event_count"] == 10_000
    assert resp["value"]["value"]["s1_changepoint"]["changepoints"][0]["target_id"] == "c00"

    wall_samples, cpu_samples = [], []
    for _ in range(20):
        w0, c0 = time.perf_counter(), time.process_time()
        ml_sensorium.derive(payload)
        wall_samples.append((time.perf_counter() - w0) * 1000.0)
        cpu_samples.append((time.process_time() - c0) * 1000.0)
    p95_idx = math.ceil(0.95 * len(wall_samples)) - 1
    cpu_p95, wall_p95 = sorted(cpu_samples)[p95_idx], sorted(wall_samples)[p95_idx]
    assert cpu_p95 < 50.0, f"10k events CPU nearest-rank P95 {cpu_p95:.2f}ms exceeded 50ms budget"
    assert wall_p95 < 250.0, f"10k events wall nearest-rank P95 {wall_p95:.2f}ms exceeded jitter-safe cap"


if __name__ == "__main__":
    for fn in (
        test_s1_false_mastery_degradation_and_cold_start,
        test_s2_unlinked_coerror_truncation_and_z_floor,
        test_s3_gravity_conflicts_merges_as_of_cutoff_and_dense_budget,
        test_worker_dispatch_and_10k_events_p95_latency,
    ):
        fn()
    print("test_ml_sensorium: ALL PASSED")
