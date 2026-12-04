"""Phần dùng chung của ML M9 (huấn luyện và holdout đo y hệt nhau). Xem ml/marks-experiment.md."""
import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score

SPLIT_SEED = "dbs-ml-v1"
TRAIN_SHARE = 0.7
BOOTSTRAP_ROUNDS = 2000
BOOTSTRAP_SEED = 20261205
MARKS = (0, 24, 168)
BUDGET = {0: 20.0, 24: 15.0, 168: 20.0}  # cờ / 1.000; mốc 24 và 168 tính gộp dần
IN_SCOPE = ["ATO_DRAIN", "MULE_FANOUT", "VELOCITY_BURST", "BUST_OUT", "ROUND_TRIP"]
HOUR_MS = 3_600_000

HIST = [
    "amount_received", "amount_log", "time_of_day_risk", "time_delta_seconds", "velocity_count_1m",
    "velocity_count_1h", "velocity_sum_amount_1h", "velocity_spike_ratio", "amount_diff",
    "amount_diff_ratio", "unique_recipients_1h", "unique_recipients_24h",
    "unique_senders_to_account_24h", "is_first_time_interaction", "in_out_ratio",
]
GRAPH = ["cycle_length", "parallel_mule_count", "dwell_time_min", "forwarded_amount_match", "receiver_onward_reach_7d"]
V2 = HIST + GRAPH
V3 = V2 + ["as_of_hours"]
THR_V1 = 0.005394810875904343
THR_V2 = 0.10508542398757115


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def share(seed: str, tag: str, customer: str) -> float:
    return int(hashlib.sha256(f"{seed}:{tag}:{customer}".encode()).hexdigest()[:8], 16) / 0x100000000


def read_table(path: Path, hours: int, columns: list[str]) -> pd.DataFrame:
    meta = json.loads(Path(str(path) + ".meta.json").read_text(encoding="utf-8"))
    assert meta["featureVersion"] == 2 and meta["asOfHours"] == hours and meta["featureNames"] == V2, meta
    frame = pd.read_csv(path, usecols=columns, dtype={c: np.float64 for c in columns if c in V2})
    assert len(frame) == meta["rows"]
    return frame


def load(data: Path, seed_dir: str) -> pd.DataFrame:
    """One row per transfer: history, the graph at 24 h and at 168 h, and how long it was observed."""
    base = read_table(
        data / f"{seed_dir}-g24.csv", 24,
        ["tx_id", "from_customer", "scenario", *V2, "rule_v4_flag", "is_laundering"],
    )
    week = read_table(data / f"{seed_dir}-g168.csv", 168, ["tx_id", *GRAPH])
    assert (base["tx_id"].to_numpy() == week["tx_id"].to_numpy()).all(), "row order differs"
    for column in GRAPH:
        base[f"{column}@168"] = week[column].to_numpy()
    del week
    times = pd.read_csv(data / seed_dir / "tune.csv", usecols=["tx_id", "occurred_at"])
    at_ms = pd.to_datetime(times["occurred_at"], utc=True).to_numpy().astype("datetime64[ms]").astype("int64")
    assert 1.5e12 < at_ms.min() and at_ms.max() < 2.5e12, "occurred_at is not in milliseconds"
    position = pd.Series(np.arange(len(times)), index=times["tx_id"].to_numpy())
    order = position.loc[base["tx_id"].to_numpy()].to_numpy()
    base["at_ms"] = at_ms[order]
    end_ms = int(at_ms.max())
    base["observed_hours"] = (end_ms - base["at_ms"].to_numpy()) / HOUR_MS
    base["from_customer"] = base["from_customer"].astype("category")
    base["scenario"] = base["scenario"].astype("category")
    base.drop(columns=["tx_id"], inplace=True)
    base.attrs = {
        "g24Sha256": sha256_file(data / f"{seed_dir}-g24.csv"),
        "g168Sha256": sha256_file(data / f"{seed_dir}-g168.csv"),
        "endMs": end_ms,
    }
    return base


def eligible(frame: pd.DataFrame, hours: int) -> np.ndarray:
    """Right-censoring: a mark exists only when the whole time up to it was observed."""
    return frame["observed_hours"].to_numpy() >= hours


def at_mark(frame: pd.DataFrame, hours: int) -> np.ndarray:
    """The 21 columns as the worker sees them at the mark; at t=0 the graph is not asked (NaN)."""
    x = np.empty((len(frame), len(V3)), dtype=np.float64)
    x[:, : len(HIST)] = frame[HIST].to_numpy(np.float64)
    if hours == 0:
        x[:, len(HIST) : len(V2)] = np.nan
    elif hours == 24:
        x[:, len(HIST) : len(V2)] = frame[GRAPH].to_numpy(np.float64)
    else:
        x[:, len(HIST) : len(V2)] = frame[[f"{c}@168" for c in GRAPH]].to_numpy(np.float64)
    x[:, -1] = float(hours)
    return x


# ---------------------------------------------------------------- frozen v1, v2 (same rows)
def flatten(tree):
    cols = {k: [] for k in ("feature", "thres", "left", "right", "value", "default_left")}

    def add(node):
        index = len(cols["feature"])
        for column in cols.values():
            column.append(0)
        if "split_feature" not in node:
            cols["feature"][index] = -1
            cols["value"][index] = node["leaf_value"]
            return index
        cols["feature"][index] = node["split_feature"]
        cols["thres"][index] = node["threshold"]
        cols["default_left"][index] = bool(node.get("default_left", True))
        cols["left"][index] = add(node["left_child"])
        cols["right"][index] = add(node["right_child"])
        return index

    add(tree)
    return tuple(np.array(cols[k]) for k in ("feature", "thres", "left", "right", "value", "default_left"))


def frozen_prob(dump: dict, x: np.ndarray) -> np.ndarray:
    total = np.zeros(len(x))
    for info in dump["tree_info"]:
        feature, thres, left, right, value, default_left = flatten(info["tree_structure"])
        node = np.zeros(len(x), dtype=np.int64)
        active = feature[node] >= 0
        while active.any():
            idx = np.flatnonzero(active)
            v = x[idx, feature[node[idx]]]
            go_left = np.where(np.isnan(v), default_left[node[idx]], v <= thres[node[idx]])
            node[idx] = np.where(go_left, left[node[idx]], right[node[idx]])
            active = feature[node] >= 0
        total += value[node]
    return 1.0 / (1.0 + np.exp(-total))


# ---------------------------------------------------------------- thresholds and measures
def threshold_for_budget(prob: np.ndarray, already: np.ndarray, budget_per_1000: float) -> float:
    """Lowest threshold such that `already` or the model stays at or under the budget."""
    allowed = int(np.floor(budget_per_1000 / 1000.0 * len(prob))) - int(already.sum())
    assert allowed > 0, "earlier flags already use the whole budget"
    ascending = np.sort(prob[~already])
    if allowed >= len(ascending):
        return float(ascending[0])
    return float(np.nextafter(ascending[len(ascending) - allowed - 1], np.inf))


def recall(flagged, mask):
    total = int(mask.sum())
    return float((flagged & mask).sum() / total) if total else float("nan")


def summary(frame: pd.DataFrame, flagged: np.ndarray, prob: np.ndarray | None = None) -> dict:
    label = frame["is_laundering"].to_numpy() == 1
    scenario = frame["scenario"].astype(str).to_numpy()
    in_scope = np.isin(scenario, IN_SCOPE) & label
    flags = int(flagged.sum())
    out = {
        "rows": len(frame),
        "flags": flags,
        "flagsPer1000": 1000.0 * flags / len(frame),
        "recall": recall(flagged, label),
        "recallInScope": recall(flagged, in_scope),
        "precision": float((flagged & label).sum() / flags) if flags else float("nan"),
        "perScenarioRecall": {n: recall(flagged, (scenario == n) & label) for n in sorted(set(scenario[label]))},
        "hardNegativesFlagged": {
            n: int((flagged & (scenario == n)).sum()) for n in sorted(s for s in set(scenario) if s.startswith("HN_"))
        },
        "hnFamilyLoopRows": int((scenario == "HN_FAMILY_LOOP").sum()),
    }
    if prob is not None:
        out["prAuc"] = float(average_precision_score(label, prob))
    return out


def bootstrap_gain(frame: pd.DataFrame, flagged: np.ndarray) -> dict:
    label = frame["is_laundering"].to_numpy() == 1
    rule = frame["rule_v4_flag"].to_numpy() == 1
    _, index = np.unique(frame["from_customer"].cat.codes.to_numpy(), return_inverse=True)
    k = int(index.max()) + 1
    fraud = np.bincount(index[label], minlength=k)
    by_rule = np.bincount(index[label & rule], minlength=k)
    by_flag = np.bincount(index[label & flagged], minlength=k)
    rng = np.random.default_rng(BOOTSTRAP_SEED)
    gains = np.empty(BOOTSTRAP_ROUNDS)
    for i in range(BOOTSTRAP_ROUNDS):
        w = np.bincount(rng.integers(0, k, k), minlength=k)
        gains[i] = ((w * by_flag).sum() - (w * by_rule).sum()) / (w * fraud).sum()
    low, high = np.percentile(gains, [2.5, 97.5])
    return {"point": float((by_flag.sum() - by_rule.sum()) / fraud.sum()), "ci95": [float(low), float(high)]}


def measure(frame: pd.DataFrame, predict, thr: dict, v1: dict, v2: dict) -> dict:
    rule = frame["rule_v4_flag"].to_numpy() == 1
    # mark 0, every transfer
    p0 = predict(frame, 0)
    p_v1 = frozen_prob(v1, frame[HIST].to_numpy(np.float64))
    flag0 = rule | (p0 >= thr[0])
    flag_v1 = rule | (p_v1 >= THR_V1)
    t0 = {
        "oneModel": {**summary(frame, flag0, p0), "recallGain": bootstrap_gain(frame, flag0)},
        "v1": {**summary(frame, flag_v1, p_v1), "recallGain": bootstrap_gain(frame, flag_v1)},
        "rules": summary(frame, rule),
    }
    # mark 24, transfers observed for 24 h
    f24 = frame[eligible(frame, 24)]
    r24 = rule[eligible(frame, 24)]
    p24 = predict(f24, 24)
    p_v2 = frozen_prob(v2, f24[V2].to_numpy(np.float64))
    t24 = {
        "oneModel": summary(f24, r24 | (p24 >= thr[24]), p24),
        "v2": summary(f24, r24 | (p_v2 >= THR_V2), p_v2),
    }
    # mark 168, transfers observed for 7 days: cumulative over the marks
    k168 = eligible(frame, 168)
    f168 = frame[k168]
    r168 = rule[k168]
    m24 = predict(f168, 24) >= thr[24]
    m168 = predict(f168, 168) >= thr[168]
    label = f168["is_laundering"].to_numpy() == 1
    t168 = {
        "afterMark24": summary(f168, r168 | m24),
        "afterMark168": summary(f168, r168 | m24 | m168),
        "v2AtMark24": summary(f168, r168 | (frozen_prob(v2, f168[V2].to_numpy(np.float64)) >= THR_V2)),
        "newFlagsAtMark168": int((m168 & ~(r168 | m24)).sum()),
        "fraudCaughtOnlyAtMark168": int((m168 & ~(r168 | m24) & label).sum()),
    }
    return {"t0": t0, "t24": t24, "t168": t168}


def gates(block: dict) -> dict:
    one, ref = block["t24"]["oneModel"], block["t24"]["v2"]
    g24 = (
        one["recall"] >= ref["recall"] - 0.005
        and one["precision"] >= ref["precision"] - 0.05
        and one["hardNegativesFlagged"].get("HN_FAMILY_LOOP", 0)
        <= int(np.ceil(1.10 * ref["hardNegativesFlagged"].get("HN_FAMILY_LOOP", 0)))
    )
    a24, a168 = block["t168"]["afterMark24"], block["t168"]["afterMark168"]
    g168 = a168["flagsPer1000"] <= BUDGET[168] and a168["recall"] >= a24["recall"]
    t0 = block["t0"]["oneModel"]
    t0_may_flag = (
        t0["flagsPer1000"] <= BUDGET[0]
        and t0["recallGain"]["point"] >= 0.10
        and t0["recallGain"]["ci95"][0] > 0
        and t0["recallInScope"] >= block["t0"]["rules"]["recallInScope"]
    )
    return {"G24": bool(g24), "G168": bool(g168), "go": bool(g24 and g168), "t0MayOpenFlags": bool(t0_may_flag)}



def report(results: dict) -> None:
    for name, block in results.items():
        t0, t24, t168 = block["t0"], block["t24"], block["t168"]
        print(f"== {name}")
        print("  t0   one %.2f/1000 rec %.4f prec %.4f HN %s | v1 %.2f rec %.4f prec %.4f HN %s" % (
            t0["oneModel"]["flagsPer1000"], t0["oneModel"]["recall"], t0["oneModel"]["precision"], t0["oneModel"]["hardNegativesFlagged"].get("HN_FAMILY_LOOP"),
            t0["v1"]["flagsPer1000"], t0["v1"]["recall"], t0["v1"]["precision"], t0["v1"]["hardNegativesFlagged"].get("HN_FAMILY_LOOP")))
        print("  t24  one %.2f/1000 rec %.4f prec %.4f HN %s | v2 %.2f rec %.4f prec %.4f HN %s" % (
            t24["oneModel"]["flagsPer1000"], t24["oneModel"]["recall"], t24["oneModel"]["precision"], t24["oneModel"]["hardNegativesFlagged"].get("HN_FAMILY_LOOP"),
            t24["v2"]["flagsPer1000"], t24["v2"]["recall"], t24["v2"]["precision"], t24["v2"]["hardNegativesFlagged"].get("HN_FAMILY_LOOP")))
        print("  t168 after24 %.2f/1000 rec %.4f | after168 %.2f/1000 rec %.4f prec %.4f HN %s | new %d, fraud only here %d" % (
            t168["afterMark24"]["flagsPer1000"], t168["afterMark24"]["recall"], t168["afterMark168"]["flagsPer1000"],
            t168["afterMark168"]["recall"], t168["afterMark168"]["precision"], t168["afterMark168"]["hardNegativesFlagged"].get("HN_FAMILY_LOOP"),
            t168["newFlagsAtMark168"], t168["fraudCaughtOnlyAtMark168"]))
        print("  gates", block["gates"])
