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
    base = {
        "concept_id": cid, "scope_id": scope, "belief_state": state,
        "mastery_prob": None if state == "unknown" else mp,
        "stability_days": None if state == "unknown" else 6.0,
        "retrievability": None if state == "unknown" else 0.8,
        "exam_weight": weight, "est_first_study_hours": hrs, "fire_compression_factor": 1.0,
        "variant_count": 2, "has_minefield_block": True, "unverified_external_notes": 0,
        "stubborn_error_count": 0, "triage_tier": "core", "campaign_enter_days": None,
    }
    base.update(extra)
    return base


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
            {"candidate_id": "mp-hub", "action_kind": "micro_practice", "target_id": "hub",
             "intent_key": "practice:core", "context_bucket": "reentry:gap",
             "cost_minutes": 8, "intrusion_cost": 0.15},
            {"candidate_id": "ce-hub", "action_kind": "counterexample_card", "target_id": "hub",
             "intent_key": "practice:core", "context_bucket": "reentry:gap",
             "cost_minutes": 8, "intrusion_cost": 0.15},
            {"candidate_id": "mb-c1", "action_kind": "minefield_block", "target_id": "child1",
             "intent_key": "practice:c1", "context_bucket": "reentry:gap",
             "cost_minutes": 10, "intrusion_cost": 0.15},
            {"candidate_id": "wait-hub", "action_kind": "wait", "target_id": "hub",
             "intent_key": "wait:core", "context_bucket": "reentry:gap",
             "cost_minutes": 0, "intrusion_cost": 0.0},
        ],
        "bandit_observations": [
            {"action_kind": "minefield_block", "target_id": "child1", "intent_key": "practice:c1",
             "context_bucket": "reentry:gap", "lift_delta": 0.28, "feedback": "accept",
             "cost_minutes": 10, "age_days": 3},
            {"action_kind": "minefield_block", "target_id": "child2", "intent_key": "practice:c2",
             "context_bucket": "reentry:gap", "lift_delta": 0.22, "feedback": "accept",
             "cost_minutes": 10, "age_days": 5},
            {"action_kind": "minefield_block", "target_id": "child1", "intent_key": "practice:c1",
             "context_bucket": "reentry:gap", "lift_delta": 0.25, "feedback": "accept",
             "cost_minutes": 10, "age_days": 2},
        ],
        "tombstones": [],
    }
    data.update(overrides)
    return data


class LongHorizonMpcTests(unittest.TestCase):
    def test_cold_start_honest_unknown_and_wide_intervals(self):
        payload = _base_payload(
            rolling_load={
                "days": [_day("2026-05-09", 25, 3, 5, 0, 0)],
                "inactive_days": 1, "declared_weekly_hours": None, "compressed": False,
            },
            concepts=[_concept("c0", "s0", "unknown", None, 1.0, 2.0)],
            goals=[{
                "goal_id": "g0", "title": "New Goal", "deadline_at": None,
                "target_mastery": 0.8, "concept_ids": ["c0"], "priority_weight": 1.0,
            }],
            edges=[],
            bandit_observations=[],
            bandit_candidates=[
                {"candidate_id": "mp-c0", "action_kind": "micro_practice", "target_id": "c0",
                 "intent_key": "p:s0", "context_bucket": "default", "cost_minutes": 8, "intrusion_cost": 0.15},
            ],
        )
        out = mpc.derive(payload)
        self.assertFalse(out["mutates_three_state_beliefs"])
        self.assertEqual(out["capacity"]["status"], "unknown")
        self.assertEqual(out["capacity"]["reason"], "insufficient_history")
        wk1 = out["capacity"]["weekly_hours"][0]
        self.assertGreater(wk1["high"] - wk1["low"], 4.0)
        self.assertEqual(out["trajectories"][0]["status"], "unknown")
        self.assertIsNone(out["trajectories"][0]["p_on_track"])
        self.assertEqual(out["bandit"]["status"], "unknown")
        arm = out["bandit"]["arms"][0]
        self.assertEqual(arm["status"], "unknown")
        self.assertGreater(arm["lift_interval"][1] - arm["lift_interval"][0], 0.5)

    def test_l1_l2_l3_s4_s5_and_deterministic_seed(self):
        payload = _base_payload()
        out1 = mpc.derive(payload)
        out2 = mpc.derive(payload)
        self.assertEqual(out1, out2)
        # L1 fatigue decay monotonically decreases; 4-day gap sets week 1 ramp < 1.0
        cap = out1["capacity"]
        self.assertEqual(cap["status"], "observed")
        self.assertLess(cap["fatigue_decay_curve"][-1], cap["fatigue_decay_curve"][0])
        self.assertLess(cap["weekly_hours"][0]["ramp_factor"], 1.0)
        # L2 detects substantial drift with spacing-aware safe start and trade-off sensitivity
        traj = out1["trajectories"][0]
        self.assertEqual(traj["status"], "observed")
        self.assertTrue(traj["drift_detected"])
        self.assertIn("probability_below_threshold", traj["drift_reasons"])
        self.assertEqual(traj["spacing_span_days"], 10)
        self.assertIsNotNone(traj["latest_safe_start_at"])
        self.assertTrue(any(t["scope_id"] == "periph-scope" and t["hours_freed"] > 0
                            for t in traj["tradeoff_sensitivity"]))
        # L3 detects gaps in 7-21d window + stubborn error 7d/14d WAIT probe
        radar = out1["prep_radar"]
        leaf_prep = next(p for p in radar["prep_candidates"] if p["concept_id"] == "leaf")
        self.assertIn("graph_island", leaf_prep["gaps"])
        self.assertIn("missing_variants", leaf_prep["gaps"])
        self.assertIn("missing_minefield", leaf_prep["gaps"])
        c1_prep = next(p for p in radar["prep_candidates"] if p["concept_id"] == "child1")
        self.assertEqual(c1_prep["delivery_mode"], "contextual_ready")
        self.assertIn("unverified_external_notes", c1_prep["gaps"])
        self.assertEqual(radar["wait_transfer_probes"][0]["concept_id"], "hub")
        self.assertEqual(radar["wait_transfer_probes"][0]["probe_delays_days"], [7, 14])
        # S4 hub outranks leaf with higher PPR radius
        by_id = {r["concept_id"]: r for r in out1["risk_ranking"]}
        self.assertGreater(by_id["hub"]["ppr_radius"], by_id["leaf"]["ppr_radius"])
        self.assertEqual(by_id["hub"]["role"], "bottleneck_hub")
        self.assertEqual(by_id["leaf"]["role"], "peripheral_detail")
        self.assertEqual(out1["risk_ranking"][0]["concept_id"], "hub")

    def test_dismiss_and_undo_cool_and_prevent_reskin_repush(self):
        payload = _base_payload(
            bandit_observations=[
                {"action_kind": "micro_practice", "target_id": "hub", "intent_key": "practice:core",
                 "context_bucket": "reentry:gap", "lift_delta": None, "feedback": "dismiss",
                 "cost_minutes": 8, "age_days": 0.5},
                {"action_kind": "minefield_block", "target_id": "child1", "intent_key": "practice:c1",
                 "context_bucket": "reentry:gap", "lift_delta": None, "feedback": "undo",
                 "cost_minutes": 10, "age_days": 0.5},
            ],
            tombstones=[
                {"tombstone_key": "dismiss:hub:practice:core", "action_kind": "*",
                 "target_id": "hub", "intent_key": "practice:core", "reason": "dismiss"},
                {"tombstone_key": "undo:child1:practice:c1", "action_kind": "*",
                 "target_id": "child1", "intent_key": "practice:c1", "reason": "undo"},
            ],
        )
        out = mpc.derive(payload)
        arms = {a["candidate_id"]: a for a in out["bandit"]["arms"]}
        # Dismissed & undone targets cool across re-skinned action variants; wait remains eligible
        for cid in ("mp-hub", "ce-hub", "mb-c1"):
            self.assertTrue(arms[cid]["suppressed_by_tombstone"])
            self.assertTrue(arms[cid]["cooled"])
            self.assertLess(arms[cid]["posterior_lift_mean"], 0.0)
        self.assertEqual(out["bandit"]["selected_candidate_id"], "wait-hub")
        self.assertEqual(out["bandit"]["cooled_tombstone_count"], 3)

    def test_worker_dispatch_and_invalid_input_rejection(self):
        ok_resp = worker.handle({
            "id": "req-1", "deriver": mpc.METHOD_VERSION, "input": _base_payload(),
        })
        self.assertIn("value", ok_resp)
        self.assertEqual(ok_resp["value"]["value"]["method_version"], mpc.METHOD_VERSION)
        bad = _base_payload()
        bad["concepts"][0]["belief_state"] = "unknown"
        bad["concepts"][0]["mastery_prob"] = 0.5  # invalid: unknown must have null mastery_prob
        bad_resp = worker.handle({"id": "req-2", "deriver": mpc.METHOD_VERSION, "input": bad})
        self.assertEqual(bad_resp["error"], "invalid long-horizon mpc input")

    def test_c3_unknown_capacity_keeps_l2_trajectory_honest_unknown(self):
        payload = _base_payload(
            rolling_load={
                "days": [_day("2026-05-08", 40, 8, 10, 0, 0), _day("2026-05-09", 45, 9, 10, 0, 0)],
                "inactive_days": 1, "declared_weekly_hours": 12.0, "compressed": False,
            },
        )
        out = mpc.derive(payload)
        self.assertEqual(out["capacity"]["status"], "unknown")
        traj = out["trajectories"][0]
        self.assertEqual(traj["status"], "unknown")
        self.assertIsNone(traj["p_on_track"])
        self.assertEqual(traj["p_on_track_interval"], [0.15, 0.85])
        self.assertFalse(traj["drift_detected"])

    def test_c4_input_validation_dedup_and_deadline_overflow(self):
        dup_day = _base_payload()
        dup_day["rolling_load"]["days"] = [_day("2026-05-01"), _day("2026-05-01")]
        self.assertFalse(mpc.is_long_horizon_input(dup_day))

        bad_counts = _base_payload()
        bad_counts["rolling_load"]["days"] = [_day("2026-05-01", 30, 8, 10, 4, 0)]
        self.assertFalse(mpc.is_long_horizon_input(bad_counts))

        null_obs = _base_payload()
        null_obs["concepts"][0]["belief_state"] = "observed"
        null_obs["concepts"][0]["mastery_prob"] = None
        self.assertFalse(mpc.is_long_horizon_input(null_obs))

        clean = _base_payload()
        clean["goals"][0]["concept_ids"] = ["hub", "child1"]
        duped = _base_payload()
        duped["goals"][0]["concept_ids"] = ["hub", "hub", "child1", "hub"]
        self.assertEqual(
            mpc.derive(clean)["trajectories"][0]["required_effective_hours"],
            mpc.derive(duped)["trajectories"][0]["required_effective_hours"],
        )

        extreme = _base_payload(as_of="0001-01-02T00:00:00.000Z")
        extreme["goals"][0]["deadline_at"] = "0001-01-05T00:00:00.000Z"
        self.assertIsNone(mpc.derive(extreme)["trajectories"][0]["latest_safe_start_at"])

    def test_c5_wait_negative_feedback_does_not_tombstone_non_wait_actions(self):
        payload = _base_payload(
            bandit_observations=[
                {"action_kind": "wait", "target_id": "hub", "intent_key": "practice:core",
                 "context_bucket": "reentry:gap", "lift_delta": None, "feedback": "dismiss",
                 "cost_minutes": 0, "age_days": 0.5},
            ],
            tombstones=[
                {"tombstone_key": "dismiss:hub:wait", "action_kind": "wait",
                 "target_id": "hub", "intent_key": "practice:core", "reason": "dismiss"},
            ],
        )
        out = mpc.derive(payload)
        arms = {a["candidate_id"]: a for a in out["bandit"]["arms"]}
        self.assertFalse(arms["mp-hub"]["suppressed_by_tombstone"])
        self.assertFalse(arms["ce-hub"]["suppressed_by_tombstone"])


if __name__ == "__main__":
    unittest.main()
