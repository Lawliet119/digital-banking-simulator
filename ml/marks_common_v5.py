"""Lượt 5 của ML M10: như marks_common_v4 nhưng thêm cột reciprocal_transfers_30d (28 cột, featureVersion 5).
Đăng ký trước ở ml/marks-experiment-v4.md. Dùng lại bộ đo của marks_common (v1, v2 đóng băng, bootstrap)."""
import json
from pathlib import Path

import numpy as np
import pandas as pd

from marks_common import (
    GRAPH, HIST, HOUR_MS, IN_SCOPE, MARKS, V2, V3, bootstrap_gain, eligible, frozen_prob, recall, sha256_file,
    share, summary, THR_V1, THR_V2,
)

RULE = ["tx_count_10m", "new_recipients_1h", "amount_to_median_30d", "account_age_hours", "amount_to_balance",
        "seconds_since_reverse", "reciprocal_transfers_30d"]
V4 = V3 + RULE
SPLIT_SEED = "dbs-ml-v1"
# Cờ / 1.000, tính gộp dần chỉ theo model (đăng ký trước). Mốc 168 dùng chung ngưỡng mốc 24.
BUDGET = {0: 12.0, 24: 15.0}
HIGH_BUDGET_PER_1000 = 5.0  # ước lượng; ngưỡng HIGH chốt theo mốc 24 trên validation
GATE_FLAGS_PER_1000 = 20.0


def read_table(path: Path, hours: int, columns: list[str]) -> pd.DataFrame:
    meta = json.loads(Path(str(path) + ".meta.json").read_text(encoding="utf-8"))
    assert meta["featureVersion"] == 5 and meta["asOfHours"] == hours and meta["featureNames"] == V2 + RULE, meta
    numeric = {c: np.float64 for c in columns if c in V2 + RULE}
    frame = pd.read_csv(path, usecols=columns, dtype=numeric)  # "NaN" is read as NaN
    assert len(frame) == meta["rows"]
    return frame


def load(table_dir: Path, tune_dir: Path, seed_dir: str) -> pd.DataFrame:
    """One row per transfer: history, rule columns, the graph at 24 h and 168 h, and how long it was observed."""
    base = read_table(
        table_dir / f"{seed_dir}-g24.csv", 24,
        ["tx_id", "from_customer", "scenario", *V2, *RULE, "rule_v4_flag", "is_laundering"],
    )
    week = read_table(table_dir / f"{seed_dir}-g168.csv", 168, ["tx_id", *GRAPH, *RULE])
    assert (base["tx_id"].to_numpy() == week["tx_id"].to_numpy()).all(), "row order differs"
    for column in RULE:  # the rule columns are facts at t = 0: identical at every mark
        both = base[column].to_numpy()
        other = week[column].to_numpy()
        assert np.array_equal(both, other, equal_nan=True), f"{column} differs between marks"
    for column in GRAPH:
        base[f"{column}@168"] = week[column].to_numpy()
    del week
    times = pd.read_csv(tune_dir / seed_dir / "tune.csv", usecols=["tx_id", "occurred_at"])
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
        "g24Sha256": sha256_file(table_dir / f"{seed_dir}-g24.csv"),
        "g168Sha256": sha256_file(table_dir / f"{seed_dir}-g168.csv"),
        "endMs": end_ms,
    }
    return base


def at_mark(frame: pd.DataFrame, hours: int) -> np.ndarray:
    """The 27 columns as the worker sees them at the mark; at t=0 the graph is not asked (NaN)."""
    x = np.empty((len(frame), len(V4)), dtype=np.float64)
    x[:, : len(HIST)] = frame[HIST].to_numpy(np.float64)
    g = slice(len(HIST), len(V2))
    if hours == 0:
        x[:, g] = np.nan
    elif hours == 24:
        x[:, g] = frame[GRAPH].to_numpy(np.float64)
    else:
        x[:, g] = frame[[f"{c}@168" for c in GRAPH]].to_numpy(np.float64)
    x[:, len(V2)] = float(hours)
    x[:, len(V3):] = frame[RULE].to_numpy(np.float64)
    return x


def threshold_for_budget(prob: np.ndarray, already: np.ndarray, budget_per_1000: float) -> float:
    """Lowest threshold such that `already` or the model stays at or under the budget (rows of `prob`)."""
    allowed = int(np.floor(budget_per_1000 / 1000.0 * len(prob))) - int(already.sum())
    assert allowed > 0, "earlier flags already use the whole budget"
    ascending = np.sort(prob[~already])
    if allowed >= len(ascending):
        return float(ascending[0])
    return float(np.nextafter(ascending[len(ascending) - allowed - 1], np.inf))


def high_threshold(prob24: np.ndarray, budget_per_1000: float) -> float:
    """Lowest probability such that at most `budget_per_1000` of the rows reach it."""
    allowed = int(np.floor(budget_per_1000 / 1000.0 * len(prob24)))
    ascending = np.sort(prob24)
    return float(np.nextafter(ascending[len(ascending) - allowed - 1], np.inf))


def _logit(p):
    p = np.clip(np.asarray(p, dtype=np.float64), 1e-9, 1.0 - 1e-9)
    return np.log(p / (1.0 - p))


def to_score(prob: np.ndarray, open_thr: float, high_thr: float) -> np.ndarray:
    """0-100, monotone, piecewise linear in logit(p): 1e-9 -> 0, open threshold -> 50, HIGH threshold -> 80,
    1 - 1e-9 -> 100 (run 2 of ml/marks-experiment-v4.md; run 1 interpolated in p and flattened 50-79)."""
    assert 0 < open_thr < high_thr < 1, (open_thr, high_thr)
    x = [float(_logit(1e-9)), float(_logit(open_thr)), float(_logit(high_thr)), float(_logit(1.0 - 1e-9))]
    return np.interp(_logit(prob), x, [0.0, 50.0, 80.0, 100.0])


def measure(frame: pd.DataFrame, predict, thr: dict, high: float, v1: dict, v2: dict) -> dict:
    rule = frame["rule_v4_flag"].to_numpy() == 1
    # mark 0, every transfer. Only the model flags; the rule column is a reference.
    p0 = predict(frame, 0)
    m0 = p0 >= thr[0]
    p_v1 = frozen_prob(v1, frame[HIST].to_numpy(np.float64))
    flag_v1 = rule | (p_v1 >= THR_V1)
    t0 = {
        "oneScore": {**summary(frame, m0, p0), "recallGain": bootstrap_gain(frame, m0),
                     "highPer1000": 1000.0 * float((p0 >= high).sum()) / len(frame)},
        "rules": summary(frame, rule),
        "v1": summary(frame, flag_v1, p_v1),
    }
    # mark 24, transfers observed for 24 h: flags of mark 0 or 24
    k24 = eligible(frame, 24)
    f24, r24, m0_24 = frame[k24], rule[k24], m0[k24]
    p24 = predict(f24, 24)
    m24 = p24 >= thr[24]
    p_v2 = frozen_prob(v2, f24[V2].to_numpy(np.float64))
    t24 = {
        "oneScore": {**summary(f24, m0_24 | m24, p24), "highPer1000": 1000.0 * float((p24 >= high).sum()) / len(f24)},
        "v2": summary(f24, r24 | (p_v2 >= THR_V2), p_v2),
    }
    # mark 168, transfers observed for 7 days: cumulative over the marks
    k168 = eligible(frame, 168)
    f168, r168, a0 = frame[k168], rule[k168], m0[k168]
    a24 = predict(f168, 24) >= thr[24]
    a168 = predict(f168, 168) >= thr[168]
    label = f168["is_laundering"].to_numpy() == 1
    t168 = {
        "afterMark24": summary(f168, a0 | a24),
        "afterMark168": summary(f168, a0 | a24 | a168),
        "v2AtMark24": summary(f168, r168 | (frozen_prob(v2, f168[V2].to_numpy(np.float64)) >= THR_V2)),
        "newFlagsAtMark168": int((a168 & ~(a0 | a24)).sum()),
        "fraudCaughtOnlyAtMark168": int((a168 & ~(a0 | a24) & label).sum()),
    }
    return {"t0": t0, "t24": t24, "t168": t168}


def gates(block: dict) -> dict:
    t0 = block["t0"]["oneScore"]
    g0 = bool(
        t0["flagsPer1000"] <= GATE_FLAGS_PER_1000
        and t0["recallGain"]["ci95"][0] >= 0
        and t0["recallInScope"] >= block["t0"]["rules"]["recallInScope"]
    )
    one, ref = block["t24"]["oneScore"], block["t24"]["v2"]
    loop_ceiling = int(np.ceil(1.1 * ref["hardNegativesFlagged"].get("HN_FAMILY_LOOP", 0)))
    g24 = bool(
        one["recall"] >= ref["recall"] - 0.005
        and one["precision"] >= ref["precision"] - 0.05
        and one["hardNegativesFlagged"].get("HN_FAMILY_LOOP", 0) <= loop_ceiling
    )
    a24, a168 = block["t168"]["afterMark24"], block["t168"]["afterMark168"]
    g168 = bool(a168["flagsPer1000"] <= GATE_FLAGS_PER_1000 and a168["recall"] >= a24["recall"])
    return {"G0": g0, "G24": g24, "G168": g168, "go": bool(g0 and g24 and g168)}


def report(results: dict) -> None:
    for name, block in results.items():
        t0, t24, t168 = block["t0"], block["t24"], block["t168"]
        o0, o24 = t0["oneScore"], t24["oneScore"]
        print(f"== {name}")
        print("  t0   one %.2f/1000 rec %.4f inScope %.4f prec %.4f HN %s HIGH %.2f/1000 gain %+.4f %s | rules %.2f rec %.4f inScope %.4f" % (
            o0["flagsPer1000"], o0["recall"], o0["recallInScope"], o0["precision"], o0["hardNegativesFlagged"].get("HN_FAMILY_LOOP"),
            o0["highPer1000"], o0["recallGain"]["point"], [round(v, 4) for v in o0["recallGain"]["ci95"]],
            t0["rules"]["flagsPer1000"], t0["rules"]["recall"], t0["rules"]["recallInScope"]))
        print("  t24  one %.2f/1000 rec %.4f prec %.4f HN %s | v2 %.2f rec %.4f prec %.4f HN %s" % (
            o24["flagsPer1000"], o24["recall"], o24["precision"], o24["hardNegativesFlagged"].get("HN_FAMILY_LOOP"),
            t24["v2"]["flagsPer1000"], t24["v2"]["recall"], t24["v2"]["precision"], t24["v2"]["hardNegativesFlagged"].get("HN_FAMILY_LOOP")))
        print("  t168 after24 %.2f/1000 rec %.4f | after168 %.2f/1000 rec %.4f prec %.4f | new %d, fraud only here %d" % (
            t168["afterMark24"]["flagsPer1000"], t168["afterMark24"]["recall"], t168["afterMark168"]["flagsPer1000"],
            t168["afterMark168"]["recall"], t168["afterMark168"]["precision"],
            t168["newFlagsAtMark168"], t168["fraudCaughtOnlyAtMark168"]))
        print("  gates", block["gates"])
