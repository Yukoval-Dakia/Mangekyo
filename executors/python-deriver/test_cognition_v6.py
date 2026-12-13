import unittest

from cognition_v6 import derive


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
