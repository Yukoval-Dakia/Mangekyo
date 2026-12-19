"""MAN-673. Synthetic replay of the reported two-day schedule and multi-concept load."""
import json
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from cognition_primitives import (
    EKF_DEFAULTS, EKF_PATH, _canonical_prior_hash, load_ekf_parameters, load_shipped_prior_bundle,
)
from cognition_v6 import EKF_LEARN_FAIL, derive


def trajectory(k, n, **extra):
    ids = [f"kc-{i}" for i in range(k)]
    links = [{"kc_id": kc, "weight": 1 / k} for kc in ids]
    events = []
    for i in range(n):
        at = (datetime(2026, 1, 1) + timedelta(days=2 * i)).isoformat() + "Z"
        events.append({
            "ref": f"answer-{i}", "rev": 1, "occurred_at": at, "concept_ids": ids,
            "item_novelty": "isomorphic", "help_level": "independent", "outcome": "correct",
            "criteria": [{"criterion_id": "question_fallback", "kc_links": links, "maximum": 1, "outcome": "correct"}],
            **extra,
        })
        result = derive({"as_of_at": at, "events": events, "candidate_pool": []})
        yield result["beliefs_v2"]


class SteadyReplay(unittest.TestCase):
    def test_shadow_replay_miss_has_no_learning_drift(self):
        self.assertEqual(EKF_LEARN_FAIL, 0.0)
        belief = next(trajectory(1, 1, outcome="incorrect", criteria=[]))[0]
        self.assertLess(belief["control_state"]["mu_dot"], 0)

    def test_guessed_pass_cannot_raise_mean(self):
        for extra in ({"confidence": 0}, {"confidence": 0.35}, {"claim_ids": ["rebuttal:lucky_guess:r"]}):
            for beliefs in trajectory(1, 12, **extra):
                self.assertEqual(beliefs[0]["control_state"]["mu_dot"], 0)
        self.assertGreater(next(trajectory(1, 1, confidence=0.36))[0]["control_state"]["mu_dot"], 0)

    def test_repeated_stem_does_not_train_irt_before_half_a_day(self):
        events = []
        for i, minute in enumerate([0, 1, 2, 3, 4, 724]):
            at = (datetime(2026, 1, 1) + timedelta(minutes=minute)).isoformat() + "Z"
            events.append({
                "ref": str(i), "rev": 1, "occurred_at": at, "concept_ids": ["k"],
                "item_novelty": "same" if i else "isomorphic", "help_level": "independent", "outcome": "correct",
            })
            result = derive({"as_of_at": at, "events": events, "candidate_pool": []})
            state = result["beliefs_v2"][0]["control_state"]
            if not i:
                initial = state["var"]
            elif i < 5:
                self.assertEqual(state["var"], initial)
                self.assertEqual(state["mu_dot"], 0)
            else:
                self.assertLess(state["var"], initial)

    def test_equal_responsibilities_conserve_first_item_precision(self):
        tau = load_shipped_prior_bundle()["kli_profiles"]["procedural_fluency"]["tau"]

        def gained(k):
            return sum(1 / b["control_state"]["var"] - 1 / tau ** 2 for b in next(trajectory(k, 1)))

        self.assertAlmostEqual(gained(1), gained(3), places=5)

    def test_guesses_and_peeks_give_less_evidence(self):
        def latest(**extra):
            return list(trajectory(1, 5, **extra))[-1][0]

        independent = latest()
        for weak in (latest(confidence=0.2), latest(method="reference_peek")):
            self.assertLess(weak["probability"], independent["probability"])
            self.assertGreater(weak["interval"][1] - weak["interval"][0], 0.50)

    def test_versioned_parameters_fail_closed_as_one_unit(self):
        bundle = json.loads(EKF_PATH.read_text())
        self.assertEqual(bundle["provenance"]["content_hash"], _canonical_prior_hash(bundle))
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "bundle.json"
            self.assertEqual(load_ekf_parameters(path), EKF_DEFAULTS)
            path.write_text("{")
            self.assertEqual(load_ekf_parameters(path), EKF_DEFAULTS)
            params = bundle["parameters"]
            params["q_step"] = 0.08
            path.write_text(json.dumps(bundle))
            self.assertEqual(load_ekf_parameters(path), EKF_DEFAULTS)
            for version, changes, expected in (
                ("ekf-v7", {}, params), ("unknown", {}, EKF_DEFAULTS),
                ("ekf-v7", {**params, "var_min": -1}, EKF_DEFAULTS),
                ("ekf-v7", {key: value for key, value in params.items() if key != "q_time"}, EKF_DEFAULTS),
            ):
                data = {**bundle, "version": version, "parameters": changes or params}
                data["provenance"]["content_hash"] = _canonical_prior_hash(data)
                path.write_text(json.dumps(data))
                self.assertEqual(load_ekf_parameters(path), expected)

    def test_spaced_independent_recall_contracts_each_posterior(self):
        for k in (1, 3):
            previous = [float("inf")] * k
            for n, beliefs in enumerate(trajectory(k, 30), 1):
                self.assertEqual(len(beliefs), k)
                for i, belief in enumerate(beliefs):
                    var = belief["control_state"]["var"]
                    self.assertLessEqual(var, previous[i], (k, n))
                    previous[i] = var
                    lo, hi = belief["interval"]
                    self.assertLessEqual(lo, belief["probability"])
                    self.assertLessEqual(belief["probability"], hi)
                    if n == 1:
                        self.assertGreater(hi - lo, 0.50)
                    if n >= 5 * k:
                        self.assertLessEqual(hi - lo, 0.50)
                        self.assertGreaterEqual(belief["r_now"], 0.72)
