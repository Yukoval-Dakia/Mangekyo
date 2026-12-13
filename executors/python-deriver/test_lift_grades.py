"""Regression cases for graded evidence and asymmetric stop-loss."""
import unittest

from intervention_lift import derive2


def ref(number):
    return {"id": str(number).zfill(26), "rev": 1, "accessEpoch": "0"}


def day(number):
    return f"2026-01-{number:02d}T00:00:00.000Z"


def cohort(count=3, pairs=0):
    return {
        "playbookId": ref(100)["id"], "version": 1, "strategyId": "bounds",
        "polarity": "effective", "asOf": day(30),
        "episodes": [
            {
                "exposure": ref(i), "exposedAt": day(i), "feedback": "used", "coExposureCount": 1,
                "attempts": [{"submission": ref(i + 10), "occurredAt": day(i + 1), "score": 1, "pPrior": .75}],
            } for i in range(1, count + 1)
        ],
        "pairs": [
            {
                "intervention": ref(30 + 3*i), "deliveredAt": day(2),
                "baseline": {"submission": ref(31 + 3*i), "occurredAt": day(1), "score": 0, "independent": True},
                "posttest": {"submission": ref(32 + 3*i), "occurredAt": day(5), "score": 1,
                             "independent": True, "novelty": "transfer"},
            } for i in range(pairs)
        ],
    }


def verdict(data):
    return derive2(data)["value"]["summary"]["verdict"]


class InterventionLift(unittest.TestCase):
    def test_early_evidence_stays_provisional(self):
        for count in (3, 8):
            self.assertEqual(verdict(cohort(count)), "provisional_effective")
        self.assertEqual(verdict(cohort(2)), "inconclusive")
        self.assertEqual(verdict(dict(cohort(), polarity="anti_pattern")), "inconclusive")
        self.assertEqual(verdict(dict(cohort(), asOf="2026-05-01T00:00:00.000Z")), "stale_review")

    def test_days_attribution_and_effect_are_separate_gates(self):
        for key in ("days", "dilution", "weak"):
            data = cohort()
            for ep in data["episodes"]:
                if key == "days":
                    ep["attempts"][0]["occurredAt"] = day(4)
                elif key == "dilution":
                    ep["coExposureCount"] = 2
                else:
                    ep["attempts"][0]["pPrior"] = .9
            self.assertEqual(verdict(data), "inconclusive", key)

    def test_stop_loss_overrides_both_lanes(self):
        for signal in ("negative", "streak", "resistance"):
            data = cohort(8, 8)
            if signal == "negative":
                data["episodes"][0]["feedback"] = "negative"
            elif signal == "streak":
                for ep in data["episodes"][-2:]:
                    ep["attempts"][0]["score"] = 0
            else:
                for ep in data["episodes"][-2:]:
                    ep["resistanceCount"] = 1
            self.assertEqual(verdict(data), "demoted")
            self.assertEqual(verdict(dict(data, polarity="anti_pattern")), "anti_verified")

    def test_shared_submission_is_one_witness(self):
        data = cohort(1, 8)
        after = data["pairs"][0]["posttest"]
        data["episodes"][0]["attempts"][0].update(submission=after["submission"], occurredAt=after["occurredAt"])
        result = derive2(data)["value"]
        self.assertEqual(result["summary"]["verdict"], "verified")
        self.assertEqual(result["verificationRefs"].count(after["submission"]), 1)

    def test_verification_needs_eight_eligible_pairs(self):
        self.assertEqual(verdict(cohort(0, 7)), "inconclusive")
        self.assertEqual(verdict(cohort(0, 8)), "verified")
        self.assertEqual(verdict(cohort(8, 8)), "verified")
        self.assertEqual(verdict(cohort(3, 7)), "provisional_effective")
        data = cohort(0, 8)
        data["pairs"][0]["posttest"] = None
        self.assertEqual(verdict(data), "inconclusive")
