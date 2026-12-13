import unittest

from cognition_v6 import derive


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
