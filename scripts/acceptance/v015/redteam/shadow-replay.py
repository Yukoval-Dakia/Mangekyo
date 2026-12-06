#!/usr/bin/env python3
import argparse, json, math, random, subprocess, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
DERIVER_DIR = ROOT / "executors" / "python-deriver"
CORPUS_PATH = Path(__file__).resolve().parents[1] / "fixtures" / "redteam-corpus.json"


def compute_metrics(y_true, y_pred, n_bins=10):
    n = len(y_true)
    if n == 0:
        return {"count": 0, "brier": 1.0, "ece": 1.0, "auc": 0.5}
    eps, brier, bins, pos, neg = 1e-7, 0.0, [[] for _ in range(n_bins)], [], []
    for y, p in zip(y_true, y_pred):
        pc, yf = min(1.0 - eps, max(eps, float(p))), min(1.0, max(0.0, float(y)))
        brier += (pc - yf) ** 2
        bins[min(n_bins - 1, int(pc * n_bins))].append((pc, yf))
        (pos if yf >= 0.5 else neg).append(pc)
    ece = sum((len(b) / n) * abs(sum(x for x, _ in b) / len(b) - sum(y for _, y in b) / len(b)) for b in bins if b)
    auc = 0.5
    if pos and neg:
        paired = sorted([(p, 1) for p in pos] + [(p, 0) for p in neg], key=lambda t: t[0])
        rank_sum, i = 0.0, 0
        while i < len(paired):
            j = i
            while j < len(paired) and paired[j][0] == paired[i][0]:
                j += 1
            rank_sum += sum(paired[k][1] for k in range(i, j)) * (0.5 * (i + 1 + j))
            i = j
        auc = (rank_sum - len(pos) * (len(pos) + 1) / 2.0) / (len(pos) * len(neg))
    return {"count": n, "brier": round(brier / n, 6), "ece": round(ece, 6), "auc": round(auc, 6)}


def _conf_slice(ip, nb_at):
    ev = lambda ref, ts, kc: {"ref": ref, "rev": 1, "occurred_at": ts, "concept_ids": [kc], "item_novelty": "same", "help_level": "independent", "outcome": "correct", "claim_ids": []}
    return {"clock_watermark": ip["clock_watermark"], "as_of_at": ip["as_of_at"], "concept_graph": ip["concept_graph"], "events": [ev("e-nb", nb_at, "KN"), ev("e-kt", ip["targetAt"], "KT")], "omissions": [], "constraints": {"budget_min": None, "locks": [], "deadlines": []}, "candidate_pool": []}


def check_worker_and_bugfixes(corpus, mode):
    derivers = json.loads((DERIVER_DIR / "schema.json").read_text(encoding="utf-8")).get("x-derivers", {})
    v6_deriver = "learner/cognition@6.1" if (mode == "live" or "learner/cognition@6.1" in derivers) else "learner/cognition@6"
    baseline_deriver = "learner/cognition@6" if "learner/cognition@6" in derivers else v6_deriver
    probe, ip = corpus["shadow"]["ipcProbe"], corpus["shadow"]["interferenceProbe"]
    base, t0 = probe["baseSlice"], datetime(2026, 10, 1, tzinfo=timezone.utc)
    assisted = {**base, "events": base["events"] + [probe["assistedEvent"]]}
    n35 = {**base, "as_of_at": "2026-10-15T00:00:00Z", "events": [{**base["events"][0], "ref": f"n35-{i}", "occurred_at": (t0 + timedelta(hours=i * 6)).strftime("%Y-%m-%dT%H:%M:%SZ")} for i in range(35)]}
    reqs = [
        {"id": "v6_base", "deriver": baseline_deriver, "input": base}, {"id": "v6", "deriver": v6_deriver, "input": base},
        {"id": "v6_ast", "deriver": v6_deriver, "input": assisted}, {"id": "v6_n35", "deriver": v6_deriver, "input": n35},
        {"id": "v6_chi", "deriver": v6_deriver, "input": _conf_slice(ip, ip["highNbAt"])}, {"id": "v6_clo", "deriver": v6_deriver, "input": _conf_slice(ip, ip["lowNbAt"])},
    ]
    proc = subprocess.run([sys.executable, "-I", "-B", "-S", "-X", "utf8", str(DERIVER_DIR / "worker.py")], input="\n".join(json.dumps(r) for r in reqs) + "\n", text=True, capture_output=True, check=True)
    by_id = {o["id"]: o for o in (json.loads(line) for line in proc.stdout.strip().splitlines()) if isinstance(o, dict) and "id" in o}
    keys = ("v6_base", "v6", "v6_ast", "v6_n35", "v6_chi", "v6_clo")
    if not all(isinstance(by_id.get(k, {}).get("value"), dict) and isinstance(by_id[k]["value"].get("value"), dict) for k in keys):
        return {"ipc_ok": False, "deriver_used": v6_deriver, "assisted_delta": 1.0, "fit_status_n35": None, "bugfixes": {}, "baseline_bugs_present": ["ipc_error"], "ipc_errors": {k: by_id.get(k, {}).get("error", "missing") for k in keys if "value" not in by_id.get(k, {})}}
    v6_val, ast_val, n35_val = by_id["v6"]["value"]["value"], by_id["v6_ast"]["value"]["value"], by_id["v6_n35"]["value"]["value"]
    chi_b, clo_b = ({b["kc_id"]: b for b in by_id[k]["value"]["value"]["beliefs_v2"]} for k in ("v6_chi", "v6_clo"))
    b_probs = {b["kc_id"]: b.get("probability", 0.5) for b in v6_val["beliefs_v2"] if "probability" in b}
    a_probs = {b["kc_id"]: b.get("probability", 0.5) for b in ast_val["beliefs_v2"] if "probability" in b}
    assisted_delta = round(max((abs(a_probs.get(k, 0.0) - p) for k, p in b_probs.items()), default=0.0), 9)
    b_rnow = {b["kc_id"]: b.get("r_now") for b in v6_val["beliefs_v2"] if "r_now" in b}
    sv_diffs = [abs(sv["r_now"] - b_rnow[sv["concept_id"]]) for sv in v6_val["state_vector"] if sv["concept_id"] in b_rnow and "r_now" in sv]
    if str(DERIVER_DIR) not in sys.path:
        sys.path.insert(0, str(DERIVER_DIR))
    import cognition_v6  # noqa: E402
    v6_src, fit_status = Path(cognition_v6.__file__).read_text(encoding="utf-8"), n35_val["beliefs_v2"][0]["parameter_fit"]["fit_status"]
    kt_hi, kt_lo = chi_b["KT"]["r_now"], clo_b["KT"]["r_now"]
    bugfixes = {
        "ekf_learn_fail_zero": getattr(cognition_v6, "EKF_LEARN_FAIL", None) == 0.0,
        "rank1_woodbury": ("denom_ekf" in v6_src and "self.var[kc]" in v6_src and "v_p / (1.0 + v_p * j_c * j_c" not in v6_src),
        "fit_status_no_reg_map": fit_status != "regularized_map",
        "unified_r_now": bool(sv_diffs) and max(sv_diffs) <= 1e-6,
        "control_state_present": "control_state" in v6_val,
        "stopping_signal_present": "stopping_signal" in v6_val,
        "interference_sign_ok": kt_hi < kt_lo,
    }
    return {"ipc_ok": True, "deriver_used": v6_deriver, "assisted_delta": assisted_delta, "fit_status_n35": fit_status, "interference_probe": {"r_nb_high": chi_b["KN"]["r_now"], "r_nb_low": clo_b["KN"]["r_now"], "kt_r_high_nb": kt_hi, "kt_r_low_nb": kt_lo}, "bugfixes": bugfixes, "baseline_bugs_present": [k for k, ok in bugfixes.items() if not ok]}


def _empirical_baseline_prob(events, target):
    ind = [ev for ev in events if target in ev.get("concept_ids", ()) and ev.get("help_level") == "independent"]
    if not ind:
        return 0.5
    wins = sum(1 for ev in ind if ev.get("outcome") == "correct")
    return (wins + 1.0) / (len(ind) + 2.0)


def run_live_replay(corpus):
    if str(DERIVER_DIR) not in sys.path:
        sys.path.insert(0, str(DERIVER_DIR))
    try:
        import cognition_v4  # noqa: E402
    except ImportError:
        cognition_v4 = None
    try:
        import cognition_v6_1 as v6_mod  # noqa: E402
    except ImportError:
        import cognition_v6 as v6_mod  # noqa: E402
    cfg, graph, th = corpus["shadow"]["liveCohortConfig"], corpus["shadow"]["liveGraph"], corpus["thresholds"]["shadow"]
    rng, kcs = random.Random(cfg["seed"]), [n["kc_id"] for n in graph["nodes"]]
    y_true, p_v4, p_v61, base_ts = [], [], [], datetime(2026, 1, 1, tzinfo=timezone.utc)
    for s in range(cfg["nStudents"]):
        theta = {k: rng.gauss(-0.2 + (0.02 * s) % 0.8, 0.7) for k in kcs}
        lr, events, t_s = rng.uniform(0.30, 0.65), [], 0.0
        for step in range(cfg["eventsPerStudent"]):
            t_s += rng.choice([0.1, 0.5, 1.5, 3.5, 7.0])
            at_iso, target, assisted = (base_ts + timedelta(days=t_s)).strftime("%Y-%m-%dT%H:%M:%SZ"), kcs[step % len(kcs)], rng.random() < cfg["assistedRatio"]
            y = 1 if rng.random() < (1.0 / (1.0 + math.exp(-max(-10.0, min(10.0, theta[target]))))) else 0
            if step >= 2 and not assisted:
                sl = {"clock_watermark": str(100 + step), "as_of_at": at_iso, "concept_graph": graph, "events": list(events), "omissions": [], "constraints": {"budget_min": None, "locks": [], "deadlines": []}, "candidate_pool": []}
                r6 = v6_mod.derive(sl)
                y_true.append(y)
                if cognition_v4 is not None:
                    r4 = cognition_v4.derive(sl)
                    p_v4.append(next((b.get("probability", 0.5) for b in r4["beliefs_v2"] if b["kc_id"] == target), 0.5))
                else:
                    p_v4.append(_empirical_baseline_prob(events, target))
                p_v61.append(next((b.get("probability", 0.5) for b in r6["beliefs_v2"] if b["kc_id"] == target), 0.5))
            events.append({"ref": f"s{s}-{step}", "rev": 1, "occurred_at": at_iso, "concept_ids": [target], "item_novelty": "same", "help_level": "hinted" if assisted else "independent", "outcome": "correct" if y else "incorrect", "claim_ids": []})
            if not assisted:
                theta[target] = max(-3.0, min(3.0, theta[target] + (lr if y else -0.15)))
    return compute_metrics(y_true, p_v4, th["nBins"]), compute_metrics(y_true, p_v61, th["nBins"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["dry-run", "live"], default="dry-run")
    ap.add_argument("--corpus", default=str(CORPUS_PATH))
    args = ap.parse_args()
    corpus = json.loads(Path(args.corpus).read_text(encoding="utf-8"))
    th, ipc = corpus["thresholds"]["shadow"], check_worker_and_bugfixes(corpus, args.mode)
    if args.mode == "dry-run":
        rows = corpus["shadow"]["syntheticForecasts"]
        m_v4, m_v61 = compute_metrics([r["y"] for r in rows], [r["p_v4"] for r in rows], th["nBins"]), compute_metrics([r["y"] for r in rows], [r["p_v61"] for r in rows], th["nBins"])
    else:
        m_v4, m_v61 = run_live_replay(corpus)
    metrics_ok = m_v61["auc"] >= th["minAucV61"] and m_v61["auc"] >= m_v4["auc"] + th["minAucDelta"] and m_v61["brier"] <= th["maxBrierV61"] and m_v61["brier"] <= m_v4["brier"] - th["minBrierGain"] and m_v61["ece"] <= th["maxEce"]
    live_ok = args.mode == "dry-run" or (ipc["deriver_used"] == "learner/cognition@6.1" and m_v61["count"] >= th.get("minLivePairs", 2000) and bool(ipc["bugfixes"]) and all(ipc["bugfixes"].values()))
    ok = ipc["ipc_ok"] and ipc["assisted_delta"] <= th["maxAssistedDelta"] and metrics_ok and live_ok
    print(json.dumps({"ok": ok, "gate": "shadow", "mode": args.mode, "metrics_v4": m_v4, "metrics_v61": m_v61, **ipc}))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
