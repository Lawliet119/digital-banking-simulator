# Thí nghiệm một model cho hai mốc (ML M8). Thiết kế và tiêu chí GO đăng ký trước ở
# ml/one-model-experiment.md; script này chỉ làm đúng điều đã ghi ở đó.
#
# Đầu vào (biến môi trường):
#   DBS_M8_MAIN    bảng 20 đặc trưng mốc 24 giờ của hạt giống dbs-ml-v1 (export-features --ml-graph --as-of-hours 24)
#   DBS_M8_OTHER   bảng tương tự của hạt giống dbs-ml-v2 (chỉ đo, không huấn luyện)
#   DBS_M8_MODELS  thư mục chứa lgbm-v1-20261202.json và lgbm-v2-20261203.json (backend/src/modules/risk/ml/models)
#   DBS_M8_OUT     thư mục ghi model.json, metrics.json, golden.csv
# Không đọc holdout nào.
import hashlib
import json
import os
import platform
from datetime import date
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score

MAIN_FILE = Path(os.environ["DBS_M8_MAIN"])
OTHER_FILE = Path(os.environ["DBS_M8_OTHER"])
MODELS_DIR = Path(os.environ["DBS_M8_MODELS"])
OUT_DIR = Path(os.environ["DBS_M8_OUT"])
OUT_DIR.mkdir(parents=True, exist_ok=True)

SPLIT_SEED = "dbs-ml-v1"
RANDOM_SEED = 20261204
TRAIN_SHARE = 0.7
BOOTSTRAP_ROUNDS = 2000
BUDGET_T0 = 20.0  # cổng của v1 (ADR-19)
BUDGET_T24 = 15.0  # cách chọn ngưỡng của v2 (tune-threshold-m7.py)
MAX_MODEL_BYTES = 2_000_000
MODEL_ID = "lgbm-v3-" + date.today().strftime("%Y%m%d")
IN_SCOPE = ["ATO_DRAIN", "MULE_FANOUT", "VELOCITY_BURST", "BUST_OUT", "ROUND_TRIP"]

HIST = [
    "amount_received", "amount_log", "time_of_day_risk", "time_delta_seconds", "velocity_count_1m",
    "velocity_count_1h", "velocity_sum_amount_1h", "velocity_spike_ratio", "amount_diff",
    "amount_diff_ratio", "unique_recipients_1h", "unique_recipients_24h",
    "unique_senders_to_account_24h", "is_first_time_interaction", "in_out_ratio",
]
GRAPH = ["cycle_length", "parallel_mule_count", "dwell_time_min", "forwarded_amount_match", "receiver_onward_reach_7d"]
V2 = HIST + GRAPH
V3 = V2 + ["as_of_hours"]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def share(seed: str, tag: str, customer: str) -> float:
    return int(hashlib.sha256(f"{seed}:{tag}:{customer}".encode()).hexdigest()[:8], 16) / 0x100000000


def load(path: Path) -> pd.DataFrame:
    meta = json.loads(Path(str(path) + ".meta.json").read_text(encoding="utf-8"))
    assert meta["featureVersion"] == 2 and meta["asOfHours"] == 24, meta
    assert meta["featureNames"] == V2, "feature contract changed"
    frame = pd.read_csv(
        path,
        usecols=["from_customer", "scenario", *V2, "rule_v4_flag", "is_laundering"],
        dtype={"from_customer": "category", "scenario": "category", **{c: np.float64 for c in V2}},
    )
    assert len(frame) == meta["rows"]
    frame.attrs["meta"] = meta
    frame.attrs["fileSha256"] = sha256_file(path)
    return frame


def at_mark(frame: pd.DataFrame, hours: int) -> pd.DataFrame:
    """The rows as the worker would see them at the mark: at t=0 the graph is not asked (NaN)."""
    out = frame.copy()
    if hours == 0:
        out[GRAPH] = np.nan
    out["as_of_hours"] = float(hours)
    return out


# ---------------------------------------------------------------- frozen models (v1, v2)
def flatten(tree):
    feature, thres, left, right, value, default_left = [], [], [], [], [], []

    def add(node):
        index = len(feature)
        for column in (feature, thres, left, right, value, default_left):
            column.append(0)
        if "split_feature" not in node:
            feature[index] = -1
            value[index] = node["leaf_value"]
            return index
        feature[index] = node["split_feature"]
        thres[index] = node["threshold"]
        default_left[index] = bool(node.get("default_left", True))
        left[index] = add(node["left_child"])
        right[index] = add(node["right_child"])
        return index

    add(tree)
    return tuple(np.array(c) for c in (feature, thres, left, right, value, default_left))


def frozen_prob(dump: dict, x: np.ndarray) -> np.ndarray:
    total = np.zeros(len(x))
    for info in dump["tree_info"]:
        feature, thres, left, right, value, default_left = flatten(info["tree_structure"])
        node = np.zeros(len(x), dtype=np.int64)
        active = feature[node] >= 0
        while active.any():
            idx = np.flatnonzero(active)
            f = feature[node[idx]]
            v = x[idx, f]
            go_left = np.where(np.isnan(v), default_left[node[idx]], v <= thres[node[idx]])
            node[idx] = np.where(go_left, left[node[idx]], right[node[idx]])
            active = feature[node] >= 0
        total += value[node]
    return 1.0 / (1.0 + np.exp(-total))


# ---------------------------------------------------------------- thresholds and measures
def threshold_for_budget(prob: np.ndarray, rule: np.ndarray, budget_per_1000: float) -> float:
    """Lowest threshold whose combined (rules or model) flag rate stays at or under the budget."""
    allowed = int(np.floor(budget_per_1000 / 1000.0 * len(prob))) - int(rule.sum())
    assert allowed > 0, "the rules alone already use the whole budget"
    ascending = np.sort(prob[~rule])
    if allowed >= len(ascending):
        return float(ascending[0])
    return float(np.nextafter(ascending[len(ascending) - allowed - 1], np.inf))


def recall(flagged, mask):
    total = int(mask.sum())
    return float((flagged & mask).sum() / total) if total else float("nan")


def evaluate(frame: pd.DataFrame, prob: np.ndarray, threshold: float) -> dict:
    label = frame["is_laundering"].to_numpy() == 1
    scenario = frame["scenario"].astype(str).to_numpy()
    rule = frame["rule_v4_flag"].to_numpy() == 1
    combined = rule | (prob >= threshold)
    in_scope = np.isin(scenario, IN_SCOPE) & label
    n = len(frame)

    def block(flagged):
        flags = int(flagged.sum())
        return {
            "flags": flags,
            "flagsPer1000": 1000.0 * flags / n,
            "recall": recall(flagged, label),
            "recallInScope": recall(flagged, in_scope),
            "precision": float((flagged & label).sum() / flags) if flags else float("nan"),
        }

    return {
        "rows": n,
        "threshold": threshold,
        "prAuc": float(average_precision_score(label, prob)),
        "rulesV4": block(rule),
        "combined": block(combined),
        "perScenarioRecallCombined": {
            name: recall(combined, (scenario == name) & label) for name in sorted(set(scenario[label]))
        },
        "hardNegativesFlaggedCombined": {
            name: int((combined & (scenario == name)).sum())
            for name in sorted(s for s in set(scenario) if s.startswith("HN_"))
        },
        "hnFamilyLoopRows": int((scenario == "HN_FAMILY_LOOP").sum()),
    }


def bootstrap_gain(frame: pd.DataFrame, prob: np.ndarray, threshold: float) -> dict:
    """Combined minus rules recall, 95% interval, resampling customers with replacement."""
    label = frame["is_laundering"].to_numpy() == 1
    rule = frame["rule_v4_flag"].to_numpy() == 1
    combined = rule | (prob >= threshold)
    codes = frame["from_customer"].cat.codes.to_numpy()
    _, index = np.unique(codes, return_inverse=True)
    k = int(index.max()) + 1
    fraud = np.bincount(index[label], minlength=k)
    by_rule = np.bincount(index[label & rule], minlength=k)
    by_comb = np.bincount(index[label & combined], minlength=k)
    rng = np.random.default_rng(RANDOM_SEED)
    gains = np.empty(BOOTSTRAP_ROUNDS)
    for i in range(BOOTSTRAP_ROUNDS):
        weight = np.bincount(rng.integers(0, k, k), minlength=k)
        total = (weight * fraud).sum()
        gains[i] = ((weight * by_comb).sum() - (weight * by_rule).sum()) / total
    point = (by_comb.sum() - by_rule.sum()) / fraud.sum()
    low, high = np.percentile(gains, [2.5, 97.5])
    return {"point": float(point), "ci95": [float(low), float(high)]}


# ---------------------------------------------------------------- data
main = load(MAIN_FILE)
other = load(OTHER_FILE)
print("main", len(main), "other", len(other))

cats = main["from_customer"].cat.categories
part_train = np.array([share(SPLIT_SEED, "split", c) < TRAIN_SHARE for c in cats])[main["from_customer"].cat.codes.to_numpy()]
train = main[part_train].reset_index(drop=True)
valid = main[~part_train].reset_index(drop=True)
t_cats = train["from_customer"].cat.categories
part_es = np.array([share(SPLIT_SEED, "es", c) < 0.2 for c in t_cats])[train["from_customer"].cat.codes.to_numpy()]
core, es = train[~part_es].reset_index(drop=True), train[part_es].reset_index(drop=True)
print("train", len(train), "valid", len(valid), "core", len(core), "es", len(es))

# ---------------------------------------------------------------- train the one model on both marks
core2 = pd.concat([at_mark(core, 0), at_mark(core, 24)], ignore_index=True)
es2 = pd.concat([at_mark(es, 0), at_mark(es, 24)], ignore_index=True)
y_core = core2["is_laundering"].to_numpy()
pos = int(y_core.sum())
params = {
    "objective": "binary",
    "metric": "average_precision",
    "learning_rate": 0.05,
    "num_leaves": 47,
    "min_child_samples": 50,
    "subsample": 0.8,
    "colsample_bytree": 0.8,
    "scale_pos_weight": (len(y_core) - pos) / max(pos, 1),
    "seed": RANDOM_SEED,
    "deterministic": True,
    "force_col_wise": True,
    "verbose": -1,
}
dcore = lgb.Dataset(core2[V3].to_numpy(np.float64), label=y_core, feature_name=V3)
des = lgb.Dataset(es2[V3].to_numpy(np.float64), label=es2["is_laundering"].to_numpy(), feature_name=V3, reference=dcore)
booster = lgb.train(
    params, dcore, num_boost_round=2000, valid_sets=[des],
    callbacks=[lgb.early_stopping(100, verbose=False), lgb.log_evaluation(100)],
)
trees = booster.best_iteration
while len(json.dumps(booster.dump_model(num_iteration=trees)).encode()) > MAX_MODEL_BYTES:
    trees -= 5
print("trees", booster.best_iteration, "kept", trees)
del core2, es2, dcore, des


def predict(frame: pd.DataFrame, hours: int) -> np.ndarray:
    return booster.predict(at_mark(frame, hours)[V3].to_numpy(np.float64), num_iteration=trees)


# ---------------------------------------------------------------- thresholds, as pre-registered
train_rule = train["rule_v4_flag"].to_numpy() == 1
thr_t0 = threshold_for_budget(predict(train, 0), train_rule, BUDGET_T0)
valid_rule = valid["rule_v4_flag"].to_numpy() == 1
p_valid_t24 = predict(valid, 24)
thr_t24 = threshold_for_budget(p_valid_t24, valid_rule, BUDGET_T24)
print("thresholds t0", thr_t0, "t24", thr_t24)

# ---------------------------------------------------------------- frozen baselines on the same rows
v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2
THR_V1 = 0.005394810875904343
THR_V2 = 0.10508542398757115


def measure(frame: pd.DataFrame, p_t0: np.ndarray, p_t24: np.ndarray) -> dict:
    p_v1 = frozen_prob(v1, frame[HIST].to_numpy(np.float64))
    p_v2 = frozen_prob(v2, frame[V2].to_numpy(np.float64))
    return {
        "t0": {
            "oneModel": {**evaluate(frame, p_t0, thr_t0), "recallGain": bootstrap_gain(frame, p_t0, thr_t0)},
            "v1": {**evaluate(frame, p_v1, THR_V1), "recallGain": bootstrap_gain(frame, p_v1, THR_V1)},
        },
        "t24": {
            "oneModel": evaluate(frame, p_t24, thr_t24),
            "v2": evaluate(frame, p_v2, THR_V2),
        },
    }


results = {
    "validation": measure(valid, predict(valid, 0), p_valid_t24),
    "otherSeed": measure(other, predict(other, 0), predict(other, 24)),
}


def gates(block: dict) -> dict:
    t0 = block["t0"]["oneModel"]
    t24, v2b = block["t24"]["oneModel"], block["t24"]["v2"]
    g1 = (
        t0["combined"]["flagsPer1000"] <= BUDGET_T0
        and t0["recallGain"]["point"] >= 0.10
        and t0["recallGain"]["ci95"][0] > 0
        and t0["combined"]["recallInScope"] >= t0["rulesV4"]["recallInScope"]
    )
    g2 = (
        t24["combined"]["recall"] >= v2b["combined"]["recall"] - 0.002
        and t24["combined"]["precision"] >= v2b["combined"]["precision"] - 0.01
    )
    g3 = t24["hardNegativesFlaggedCombined"].get("HN_FAMILY_LOOP", 0) <= v2b["hardNegativesFlaggedCombined"].get("HN_FAMILY_LOOP", 0)
    return {"G1_t0": bool(g1), "G2_t24": bool(g2), "G3_familyLoop": bool(g3), "all": bool(g1 and g2 and g3)}


for name, block in results.items():
    block["gates"] = gates(block)
    t0, t24 = block["t0"], block["t24"]
    print(f"== {name}")
    print("  t0  one  flags/1000 %.2f recall %.4f gain %s" % (t0["oneModel"]["combined"]["flagsPer1000"], t0["oneModel"]["combined"]["recall"], t0["oneModel"]["recallGain"]))
    print("  t0  v1   flags/1000 %.2f recall %.4f gain %s" % (t0["v1"]["combined"]["flagsPer1000"], t0["v1"]["combined"]["recall"], t0["v1"]["recallGain"]))
    print("  t24 one  flags/1000 %.2f recall %.4f precision %.4f HN_FAMILY_LOOP %s" % (t24["oneModel"]["combined"]["flagsPer1000"], t24["oneModel"]["combined"]["recall"], t24["oneModel"]["combined"]["precision"], t24["oneModel"]["hardNegativesFlaggedCombined"].get("HN_FAMILY_LOOP")))
    print("  t24 v2   flags/1000 %.2f recall %.4f precision %.4f HN_FAMILY_LOOP %s" % (t24["v2"]["combined"]["flagsPer1000"], t24["v2"]["combined"]["recall"], t24["v2"]["combined"]["precision"], t24["v2"]["hardNegativesFlaggedCombined"].get("HN_FAMILY_LOOP")))
    print("  gates", block["gates"])

# ---------------------------------------------------------------- outputs
dump = booster.dump_model(num_iteration=trees)
dump["meta"] = {
    "modelId": MODEL_ID,
    "featureNames": V3,
    "featureVersion": 3,
    "thresholds": {"0": thr_t0, "24": thr_t24},
    "graphAtMark0": "missing (NaN)",
    "seed": RANDOM_SEED,
    "lightgbmVersion": lgb.__version__,
    "trainCsvSha256": main.attrs["fileSha256"],
}
model_path = OUT_DIR / f"{MODEL_ID}.json"
model_path.write_text(json.dumps(dump), encoding="utf-8")
metrics = {
    "modelId": MODEL_ID,
    "preRegistration": "ml/one-model-experiment.md",
    "modelSha256": sha256_file(model_path),
    "modelBytes": model_path.stat().st_size,
    "trees": trees,
    "thresholds": {"0": thr_t0, "24": thr_t24},
    "data": {
        "main": {"fileSha256": main.attrs["fileSha256"], "inputSha256": main.attrs["meta"]["inputSha256"], "rows": len(main)},
        "otherSeed": {"fileSha256": other.attrs["fileSha256"], "inputSha256": other.attrs["meta"]["inputSha256"], "rows": len(other)},
        "trainRows": len(train), "validationRows": len(valid),
    },
    "hyperparameters": params,
    "results": results,
    "featureImportanceGain": dict(zip(V3, booster.feature_importance("gain", iteration=trees).tolist())),
    "environment": {"python": platform.python_version(), "lightgbm": lgb.__version__, "machine": "local"},
}
(OUT_DIR / f"metrics-{MODEL_ID}.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")
print("wrote", model_path, metrics["modelBytes"], "bytes")
