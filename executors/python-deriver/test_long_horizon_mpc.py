"""Pure stdlib unit tests for faculty/long-horizon-mpc@1 (MAN-681 Wave D2)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import long_horizon_mpc as mpc
import worker


def _day(day, mins=60, comp=8, total=10, skip=1, help_ev=0, late=False, slot="evening"):
    return {
        "day": day, "active_minutes": mins, "completed_items": comp, "total_items": total,
        "skipped_items": skip, "help_events": help_ev, "late_night": late,
        "empty_session": False, "time_slot": slot,
    }


def _concept(cid, scope="s1", state="observed", mp=0.45, weight=2.0, hrs=3.0, **extra):
    obs = state != "unknown"
    return {
        "concept_id": cid, "scope_id": scope, "belief_state": state,
        "mastery_prob": mp if obs else None, "stability_days": 6.0 if obs else None,
        "retrievability": 0.8 if obs else None, "exam_weight": weight, "est_first_study_hours": hrs,
        "fire_compression_factor": 1.0, "variant_count": 2, "has_minefield_block": True,
        "unverified_external_notes": 0, "stubborn_error_count": 0, "triage_tier": "core",
        "campaign_enter_days": None, **extra,
    }


def _cand(cid, kind, target, intent, mins=8, intr=0.15, ctx="reentry:gap"):
    return {"candidate_id": cid, "action_kind": kind, "target_id": target, "intent_key": intent,
            "context_bucket": ctx, "cost_minutes": mins, "intrusion_cost": intr}


def _obs(kind, target, intent, fb, delta=None, mins=10, age=0.5, ctx="reentry:gap"):
    return {"action_kind": kind, "target_id": target, "intent_key": intent, "context_bucket": ctx,
            "lift_delta": delta, "feedback": fb, "cost_minutes": mins, "age_days": age}


def _tomb(key, kind, target, intent, reason):
    return {"tombstone_key": key, "action_kind": kind, "target_id": target, "intent_key": intent, "reason": reason}


def _base_payload(**overrides):
    data = {
        "as_of": "2026-05-10T12:00:00.000Z", "seed": 20260510, "horizon_weeks": 4,
        "rolling_load": {
            "days": [
                _day("2026-05-01", 60, 9, 10, 0, 0, False, "morning"),
                _day("2026-05-02", 65, 9, 10, 0, 0, False, "morning"),
                _day("2026-05-03", 95, 7, 10, 2, 2, True, "late_night"),
                _day("2026-05-04", 100, 6, 10, 3, 2, True, "late_night"),
                _day("2026-05-05", 90, 5, 10, 3, 3, True, "late_night"),
                _day("2026-05-06", 55, 8, 10, 1, 0, False, "evening"),
            ],
            "inactive_days": 4, "declared_weekly_hours": 10.0, "compressed": False,
        },
        "goals": [{
            "goal_id": "g1", "title": "Linear Algebra Midterm",
            "deadline_at": "2026-05-24T23:59:59.000Z", "target_mastery": 0.85,
            "concept_ids": ["hub", "child1", "child2", "leaf"], "priority_weight": 2.0,
        }],
        "concepts": [
            _concept("hub", "core-scope", "observed", 0.42, 3.0, 5.0, stubborn_error_count=3),
            _concept("child1", "core-scope", "observed", 0.50, 2.0, 4.0, campaign_enter_days=9,
                     variant_count=0, has_minefield_block=False, unverified_external_notes=2),
            _concept("child2", "core-scope", "observed", 0.55, 2.0, 3.5),
            _concept("leaf", "periph-scope", "observed", 0.42, 1.0, 6.0, campaign_enter_days=14,
                     variant_count=1, has_minefield_block=False),
        ],
        "edges": [
            {"from_id": "hub", "to_id": "child1", "kind": "prereq_of", "weight": 0.9},
            {"from_id": "hub", "to_id": "child2", "kind": "prereq_of", "weight": 0.9},
        ],
        "bandit_candidates": [
            _cand("mp-hub", "micro_practice", "hub", "practice:core"),
            _cand("ce-hub", "counterexample_card", "hub", "practice:core"),
            _cand("mb-c1", "minefield_block", "child1", "practice:c1", 10),
            _cand("wait-hub", "wait", "hub", "wait:core", 0, 0.0),
        ],
        "bandit_observations": [
            _obs("minefield_block", "child1", "practice:c1", "accept", 0.28, 10, 3),
            _obs("minefield_block", "child2", "practice:c2", "accept", 0.22, 10, 5),
            _obs("minefield_block", "child1", "practice:c1", "accept", 0.25, 10, 2),
        ],
        "tombstones": [],
    }
    return {**data, **overrides}


class LongHorizonMpcTests(unittest.TestCase):
    def test_cold_start_honest_unknown_and_wide_intervals(self):
        out = mpc.derive(_base_payload(
            rolling_load={"days": [_day("2026-05-09", 25, 3, 5, 0, 0)],
                          "inactive_days": 1, "declared_weekly_hours": None, "compressed": False},
            concepts=[_concept("c0", "s0", "unknown", None, 1.0, 2.0)],
            goals=[{"goal_id": "g0", "title": "New Goal", "deadline_at": None,
                    "target_mastery": 0.8, "concept_ids": ["c0"], "priority_weight": 1.0}],
            edges=[], bandit_observations=[],
            bandit_candidates=[_cand("mp-c0", "micro_practice", "c0", "p:s0", 8, 0.15, "default")],
        ))
        self.assertFalse(out["mutates_three_state_beliefs"])
        self.assertEqual((out["capacity"]["status"], out["capacity"]["reason"]), ("unknown", "insufficient_history"))
        wk1 = out["capacity"]["weekly_hours"][0]
        self.assertGreater(wk1["high"] - wk1["low"], 4.0)
        self.assertEqual((out["trajectories"][0]["status"], out["trajectories"][0]["p_on_track"]), ("unknown", None))
        arm = out["bandit"]["arms"][0]
        self.assertEqual((out["bandit"]["status"], arm["status"]), ("unknown", "unknown"))
        self.assertGreater(arm["lift_interval"][1] - arm["lift_interval"][0], 0.5)

    def test_l1_l2_l3_s4_s5_and_deterministic_seed(self):
        out1 = mpc.derive(_base_payload())
        self.assertEqual(out1, mpc.derive(_base_payload()))
        cap, traj = out1["capacity"], out1["trajectories"][0]
        self.assertEqual(cap["status"], "observed")
        self.assertLess(cap["fatigue_decay_curve"][-1], cap["fatigue_decay_curve"][0])
        self.assertLess(cap["weekly_hours"][0]["ramp_factor"], 1.0)
        self.assertEqual((traj["status"], traj["drift_detected"], traj["spacing_span_days"]), ("observed", True, 10))
        self.assertIn("probability_below_threshold", traj["drift_reasons"])
        self.assertIsNotNone(traj["latest_safe_start_at"])
        self.assertTrue(any(t["scope_id"] == "periph-scope" and t["hours_freed"] > 0
                            for t in traj["tradeoff_sensitivity"]))
        radar = out1["prep_radar"]
        prep_by_id = {p["concept_id"]: p for p in radar["prep_candidates"]}
        self.assertTrue({"graph_island", "missing_variants", "missing_minefield"} <= set(prep_by_id["leaf"]["gaps"]))
        self.assertEqual(prep_by_id["child1"]["delivery_mode"], "contextual_ready")
        self.assertIn("unverified_external_notes", prep_by_id["child1"]["gaps"])
        self.assertEqual((radar["wait_transfer_probes"][0]["concept_id"],
                          radar["wait_transfer_probes"][0]["probe_delays_days"]), ("hub", [7, 14]))
        by_id = {r["concept_id"]: r for r in out1["risk_ranking"]}
        self.assertGreater(by_id["hub"]["ppr_radius"], by_id["leaf"]["ppr_radius"])
        self.assertEqual((by_id["hub"]["role"], by_id["leaf"]["role"], out1["risk_ranking"][0]["concept_id"]),
                         ("bottleneck_hub", "peripheral_detail", "hub"))

    def test_dismiss_and_undo_cool_and_prevent_reskin_repush(self):
        out = mpc.derive(_base_payload(
            bandit_observations=[
                _obs("micro_practice", "hub", "practice:core", "dismiss", None, 8),
                _obs("minefield_block", "child1", "practice:c1", "undo", None, 10),
            ],
            tombstones=[
                _tomb("dismiss:hub:practice:core", "*", "hub", "practice:core", "dismiss"),
                _tomb("undo:child1:practice:c1", "*", "child1", "practice:c1", "undo"),
            ],
        ))
        arms = {a["candidate_id"]: a for a in out["bandit"]["arms"]}
        for cid in ("mp-hub", "ce-hub", "mb-c1"):
            self.assertTrue(arms[cid]["suppressed_by_tombstone"] and arms[cid]["cooled"])
            self.assertLess(arms[cid]["posterior_lift_mean"], 0.0)
        self.assertEqual((out["bandit"]["selected_candidate_id"], out["bandit"]["cooled_tombstone_count"]),
                         ("wait-hub", 3))

    def test_worker_dispatch_and_invalid_input_rejection(self):
        ok_resp = worker.handle({"id": "req-1", "deriver": mpc.METHOD_VERSION, "input": _base_payload()})
        self.assertEqual(ok_resp["value"]["value"]["method_version"], mpc.METHOD_VERSION)
        bad = _base_payload()
        bad["concepts"][0].update(belief_state="unknown", mastery_prob=0.5)
        self.assertEqual(worker.handle({"id": "req-2", "deriver": mpc.METHOD_VERSION, "input": bad})["error"],
                         "invalid long-horizon mpc input")

    def test_c3_unknown_capacity_keeps_l2_trajectory_honest_unknown(self):
        out = mpc.derive(_base_payload(rolling_load={
            "days": [_day("2026-05-08", 40, 8, 10, 0, 0), _day("2026-05-09", 45, 9, 10, 0, 0)],
            "inactive_days": 1, "declared_weekly_hours": 12.0, "compressed": False,
        }))
        traj = out["trajectories"][0]
        self.assertEqual((out["capacity"]["status"], traj["status"], traj["p_on_track"],
                          traj["p_on_track_interval"], traj["drift_detected"]),
                         ("unknown", "unknown", None, [0.15, 0.85], False))

    def test_c4_input_validation_dedup_and_deadline_overflow(self):
        for mut in (
            lambda p: p["rolling_load"].update(days=[_day("2026-05-01"), _day("2026-05-01")]),
            lambda p: p["rolling_load"].update(days=[_day("2026-05-01", 30, 8, 10, 4, 0)]),
            lambda p: p["concepts"][0].update(belief_state="observed", mastery_prob=None),
        ):
            case = _base_payload()
            mut(case)
            self.assertFalse(mpc.is_long_horizon_input(case))
        clean, duped = _base_payload(), _base_payload()
        clean["goals"][0]["concept_ids"] = ["hub", "child1"]
        duped["goals"][0]["concept_ids"] = ["hub", "hub", "child1", "hub"]
        self.assertEqual(mpc.derive(clean)["trajectories"][0]["required_effective_hours"],
                         mpc.derive(duped)["trajectories"][0]["required_effective_hours"])
        extreme = _base_payload(as_of="0001-01-02T00:00:00.000Z")
        extreme["goals"][0]["deadline_at"] = "0001-01-05T00:00:00.000Z"
        self.assertIsNone(mpc.derive(extreme)["trajectories"][0]["latest_safe_start_at"])

    def test_c5_wait_negative_feedback_does_not_tombstone_non_wait_actions(self):
        out = mpc.derive(_base_payload(
            bandit_observations=[_obs("wait", "hub", "practice:core", "dismiss", None, 0)],
            tombstones=[_tomb("dismiss:hub:wait", "wait", "hub", "practice:core", "dismiss")],
        ))
        arms = {a["candidate_id"]: a for a in out["bandit"]["arms"]}
        self.assertFalse(arms["mp-hub"]["suppressed_by_tombstone"] or arms["ce-hub"]["suppressed_by_tombstone"])


if __name__ == "__main__":
    unittest.main()
