from intervention_lift import derive2


def ref(n):
    return {"id": str(n).zfill(26), "rev": 1, "accessEpoch": "0"}


def test_negative_confirmation_and_independent_refutation_have_opposite_verdicts():
    payload = {
        "playbookId": ref(100)["id"], "version": 1, "strategyId": "boundaries",
        "polarity": "anti_pattern", "asOf": "2026-01-20T00:00:00.000Z",
        "episodes": [{
            "exposure": ref(1), "exposedAt": "2026-01-02T00:00:00.000Z",
            "feedback": "negative", "coExposureCount": 1, "attempts": [],
        }],
        "pairs": [],
    }
    confirmed = derive2(payload)["value"]
    assert confirmed["summary"]["verdict"] == "anti_verified"
    assert confirmed["verificationRefs"] == [ref(1)]
    payload["episodes"] = []
    payload["pairs"] = [
        {
            "intervention": ref(3 * i), "deliveredAt": "2026-01-02T00:00:00.000Z",
            "baseline": {"submission": ref(3 * i + 1), "occurredAt": "2026-01-01T00:00:00.000Z",
                         "score": 0, "independent": True},
            "posttest": {"submission": ref(3 * i + 2), "occurredAt": "2026-01-05T00:00:00.000Z",
                         "score": 1, "independent": True, "novelty": "transfer"},
        }
        for i in range(10, 18)
    ]
    assert derive2(payload)["value"]["summary"]["verdict"] == "demoted"
    payload["polarity"] = "effective"
    assert derive2(payload)["value"]["summary"]["verdict"] == "verified"


def test_natural_residual_alone_stays_observational():
    payload = {
        "playbookId": ref(100)["id"], "version": 1, "strategyId": "boundaries",
        "polarity": "effective", "asOf": "2026-01-20T00:00:00.000Z", "pairs": [],
        "episodes": [
            {
                "exposure": ref(i), "exposedAt": "2026-01-02T00:00:00.000Z",
                "feedback": "used", "coExposureCount": 1,
                "attempts": [{"submission": ref(i + 10), "occurredAt": f"2026-01-0{i}T00:00:00.000Z",
                              "score": 1, "pPrior": 0}],
            }
            for i in range(3, 8)
        ],
    }
    summary = derive2(payload)["value"]["summary"]
    assert summary["muHat"] > 0.12
    assert summary["verdict"] == "provisional_effective"
