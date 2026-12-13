import unittest

from cognition_v6 import derive
from cognition_primitives import _extract_observations


class InteractiveCheckTest(unittest.TestCase):
    def test_hinted_check_never_trains_independent_stability(self):
        check = {
            "ref": "check", "rev": 1, "occurred_at": "2026-12-07T08:05:00Z", "concept_ids": ["kc"],
            "method": "interactive_check", "help_level": "hinted", "item_novelty": "same",
            "attribution_status": "single_kc_fallback", "outcome": "correct",
        }
        obs = _extract_observations({"events": [check]}, float("inf"), (1.0, 0.0, 0.1, 0.1), {})
        self.assertEqual(len(obs["assisted_by_kc"]["kc"]), 1)
        self.assertEqual(obs["independent_obs"], [])
        prior = {**check, "ref": "prior", "occurred_at": "2026-12-06T08:00:00Z", "help_level": "independent", "method": "recall"}

        def stability(events):
            result = derive({"as_of_at": "2026-12-07T08:10:00Z", "events": events, "candidate_pool": []})
            return result["beliefs_v2"][0]["control_state"]["s_long"]

        self.assertGreater(stability([prior]), 0)
        self.assertEqual(stability([prior, check]), stability([prior]))


class ShadowSelfAssessmentTest(unittest.TestCase):
    def test_self_assessment_has_zero_mastery_weight(self):
        assessments = [{
            "ref": f"shadow-{minute}", "rev": 1, "occurred_at": f"2026-12-07T08:{minute:02d}:00Z",
            "concept_ids": ["pronunciation"], "help_level": "hinted", "item_novelty": "same",
            "outcome": "correct", "method": "shadow_self_assessment",
        } for minute in range(3)]
        independent = [{
            **assessment, "ref": f"answer-{minute}", "help_level": "independent", "method": "recall",
        } for minute, assessment in enumerate(assessments)]
        scope = {"as_of_at": "2026-12-07T08:10:00Z", "candidate_pool": []}

        shadow_only = derive({**scope, "events": assessments})["beliefs_v2"][0]
        self.assertEqual(shadow_only["state"], "unknown")
        self.assertEqual(shadow_only["parameter_fit"]["effective_evidence"], 0.0)
        independent_only = derive({**scope, "events": independent})["beliefs_v2"][0]
        self.assertEqual(independent_only["state"], "observed")
        self.assertGreater(independent_only["parameter_fit"]["effective_evidence"], 0.0)
        combined = derive({**scope, "events": [*independent, *assessments]})["beliefs_v2"][0]
        self.assertEqual(combined, independent_only)

        difficulty = [{**assessments[0], "outcome": "incorrect"}]
        uncertain = derive({**scope, "events": difficulty})["beliefs_v2"][0]
        self.assertEqual(uncertain["state"], "unknown")
        self.assertEqual(uncertain["env_policy"]["micro_response"], "hint")


class FatigueStoppingSignalTest(unittest.TestCase):
    def stopping_signal(self, *answers):
        events = [
            {
                "ref": f"answer-{minute}",
                "rev": 1,
                "occurred_at": f"2026-12-07T08:{minute:02d}:00Z",
                "concept_ids": ["mechanics"],
                "help_level": "independent",
                "item_novelty": "transfer",
                "outcome": outcome,
                "effective_duration_ms": duration,
            }
            for minute, (outcome, duration) in enumerate(answers)
        ]
        return derive({
            "as_of_at": "2026-12-07T08:10:00Z",
            "events": events,
            "candidate_pool": [],
        })["stopping_signal"]

    def test_three_fast_errors_set_rush(self):
        signal = self.stopping_signal(*[("incorrect", 1200)] * 3)
        self.assertTrue(signal["stop_recommended"])
        self.assertEqual(signal["reason"], "fatigue_early_stop")
        self.assertEqual(signal["fatigue_kind"], "rush")

    def test_later_answers_at_least_1_8_times_slower_with_two_errors_set_slow(self):
        signal = self.stopping_signal(
            ("correct", 2000), ("correct", 3000), ("incorrect", 4000), ("incorrect", 5000),
        )
        self.assertTrue(signal["stop_recommended"])
        self.assertEqual(signal["reason"], "fatigue_early_stop")
        self.assertEqual(signal["fatigue_kind"], "slow")

    def test_three_fast_errors_take_precedence_over_slow(self):
        signal = self.stopping_signal(
            *[("correct", 500)] * 3,
            *[("incorrect", 1000)] * 3,
        )
        self.assertEqual(signal["fatigue_kind"], "rush")

    def test_normal_answers_have_no_fatigue_kind(self):
        signal = self.stopping_signal(
            ("correct", 2000), ("correct", 3000), ("incorrect", 4000), ("correct", 5000),
        )
        self.assertNotEqual(signal["reason"], "fatigue_early_stop")
        self.assertIsNone(signal["fatigue_kind"])


class ColdStartTest(unittest.TestCase):
    def replay(self, days, outcome="correct", novelty="same", as_of=None, version="cognition@6.1"):
        events = [{
            "ref": f"answer-{i}", "rev": 1, "occurred_at": f"2026-12-{day:02d}T08:{i:02d}:00Z",
            "concept_ids": ["mechanics"], "help_level": "independent",
            "item_novelty": novelty, "outcome": outcome,
        } for i, day in enumerate(days)]
        result = derive({
            "as_of_at": f"2026-12-{as_of or days[-1]:02d}T08:10:00Z", "events": events, "candidate_pool": [],
        }, method_version=version)
        self.assertEqual(result["prior_bundle"]["status"], "verified_file")
        belief = result["beliefs_v2"][0]
        self.assertEqual(belief["state"], "observed")
        self.assertLessEqual(belief["interval"][0], belief["probability"])
        self.assertLessEqual(belief["probability"], belief["interval"][1])
        return belief

    def test_two_misses_lower_probability_and_upper_bound(self):
        for novelty in ("same", "isomorphic", "transfer"):
            with self.subTest(novelty=novelty):
                first = self.replay([1], "incorrect", novelty)
                second = self.replay([1, 2], "incorrect", novelty)
                self.assertLess(second["probability"], first["probability"])
                self.assertLess(second["probability"], 0.5)
                self.assertLess(second["interval"][1], first["interval"][1])
                self.assertLess(second["interval"][1], 0.90)

    def test_spaced_recall_grows_stability_without_granting_transfer_or_cramming_credit(self):
        days = [1, 3, 6, 10, 15]
        curve = [self.replay(days[:n])["stability_days"] for n in range(1, 6)]
        self.assertTrue(all(a < b for a, b in zip(curve, curve[1:])))
        self.assertGreater(curve[-1], 1.6 * curve[0])
        self.assertLess(self.replay([1] * 5)["stability_days"], 1.2 * curve[0])
        self.assertLess(curve[-1], self.replay(days, novelty="isomorphic")["stability_days"])
        last = self.replay(days)
        paused = self.replay(days, as_of=31)
        self.assertLess(paused["r_now"], last["r_now"])
        self.assertLess(paused["probability"], last["probability"])
        self.assertGreater(paused["interval"][1] - paused["interval"][0], 0.50)
