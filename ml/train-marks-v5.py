# Một đầu điểm: model duy nhất chấm ở t=0, 24 giờ, 168 giờ, luật là đặc trưng (ML M10). Tiêu chí đăng ký
# trước ở ml/marks-experiment-v4.md; script này chỉ làm đúng điều đã ghi ở đó. Không đọc holdout nào.
#
# Biến môi trường:
#   DBS_M10_TABLES  thư mục có {v1,v2}-g24.csv, {v1,v2}-g168.csv (export-features --ml-graph --rule-columns)
#   DBS_M9_DATA     thư mục có v1/tune.csv, v2/tune.csv (lấy thời điểm giao dịch)
#   DBS_M9_MODELS   thư mục chứa lgbm-v1-20261202.json và lgbm-v2-20261203.json (so sánh, đóng băng)
#   DBS_M10_OUT     thư mục ghi model và metrics
import json
import os
import platform
from datetime import date
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

TABLES = Path(os.environ["DBS_M10_TABLES"])
TUNE = Path(os.environ["DBS_M9_DATA"])
TUNE_EXTRA = Path(os.environ.get("DBS_M10_EXTRA_TUNE", "F:/dbs-ml-d/gen"))
MODELS_DIR = Path(os.environ["DBS_M9_MODELS"])
OUT_DIR = Path(os.environ["DBS_M10_OUT"])
OUT_DIR.mkdir(parents=True, exist_ok=True)

from marks_common import MARKS, TRAIN_SHARE, eligible, sha256_file, share, HIST, V2
from marks_common_v5 import (
    BUDGET, HIGH_BUDGET_PER_1000, SPLIT_SEED, RULE, V4, at_mark, gates, high_threshold, load, measure, report,
    threshold_for_budget, to_score,
)

RANDOM_SEED = int(os.environ.get("DBS_M10_SEED", "20261205"))  # lap 5b: other LightGBM seeds
MAX_MODEL_BYTES = 4_000_000
MODEL_ID = "lgbm-v5-" + date.today().strftime("%Y%m%d")
if RANDOM_SEED != 20261205:
    MODEL_ID += f"-s{RANDOM_SEED}"
EXTRA = [x for x in os.environ.get("DBS_M10_EXTRA", "").split(",") if x]  # lap 4: training-only seeds, e.g. x1,x2

main = load(TABLES, TUNE, "v1")
other = load(TABLES, TUNE, "v2")
MAIN_ATTRS, OTHER_ATTRS = dict(main.attrs), dict(other.attrs)
assert eligible(main, 168).mean() > 0.8, "right-censoring removed too much: check the time unit"
print("main", len(main), "other", len(other), "eligible 24/168:", int(eligible(main, 24).sum()), int(eligible(main, 168).sum()))

cats = main["from_customer"].cat.categories
is_train = np.array([share(SPLIT_SEED, "split", c) < TRAIN_SHARE for c in cats])[main["from_customer"].cat.codes.to_numpy()]
train = main[is_train].reset_index(drop=True)
valid = main[~is_train].reset_index(drop=True)
del main
t_cats = train["from_customer"].cat.categories
is_es = np.array([share(SPLIT_SEED, "es", c) < 0.2 for c in t_cats])[train["from_customer"].cat.codes.to_numpy()]
core, es = train[~is_es].reset_index(drop=True), train[is_es].reset_index(drop=True)
del train
for name in EXTRA:  # lap 4 (ml/marks-experiment-v4.md): every row of an extra seed is training data, never validation
    extra = load(TABLES, TUNE_EXTRA, name)
    extra["from_customer"] = extra["from_customer"].astype(str)
    core["from_customer"] = core["from_customer"].astype(str)
    assert not (set(extra["from_customer"]) & (set(core["from_customer"]) | set(other["from_customer"].astype(str)))), name
    core = pd.concat([core, extra], ignore_index=True)
    print("extra seed", name, "rows", len(extra), "ROUND_TRIP customers", extra.loc[extra.scenario == "ROUND_TRIP", "from_customer"].nunique())
    del extra
core["scenario"] = core["scenario"].astype(str)
rt_train = core.loc[core.scenario == "ROUND_TRIP", "from_customer"].nunique()
hn_train = core.loc[core.scenario == "HN_FAMILY_LOOP", "from_customer"].nunique()
print("training customers: ROUND_TRIP", rt_train, "HN_FAMILY_LOOP", hn_train)


def stacked(frame: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    xs, ys = [], []
    for hours in MARKS:
        keep = eligible(frame, hours)
        xs.append(at_mark(frame[keep], hours))
        ys.append(frame["is_laundering"].to_numpy()[keep])
    return np.vstack(xs).astype(np.float32), np.concatenate(ys)  # float32: LightGBM bins the values anyway; halves the RAM


x_core, y_core = stacked(core)
x_es, y_es = stacked(es)
print("training rows", len(y_core), "early-stop rows", len(y_es))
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
dcore = lgb.Dataset(x_core, label=y_core, feature_name=V4)
des = lgb.Dataset(x_es, label=y_es, feature_name=V4, reference=dcore)
booster = lgb.train(params, dcore, num_boost_round=2000, valid_sets=[des],
                    callbacks=[lgb.early_stopping(100, verbose=False), lgb.log_evaluation(100)])
trees = booster.best_iteration
while len(json.dumps(booster.dump_model(num_iteration=trees)).encode()) > MAX_MODEL_BYTES:
    trees -= 5
print("trees", booster.best_iteration, "kept", trees)
del x_core, y_core, x_es, y_es, dcore, des, core, es


def predict(frame: pd.DataFrame, hours: int) -> np.ndarray:
    return booster.predict(at_mark(frame, hours), num_iteration=trees)


# ---------------------------------------------------------------- thresholds on validation, in mark order, model only
p0_valid = predict(valid, 0)
thr = {0: threshold_for_budget(p0_valid, np.zeros(len(valid), dtype=bool), BUDGET[0])}
e24 = eligible(valid, 24)
p24_valid = predict(valid[e24], 24)
thr[24] = threshold_for_budget(p24_valid, p0_valid[e24] >= thr[0], BUDGET[24])
thr[168] = thr[24]  # as M9b: one threshold for the marks that open flags after t = 0
high = high_threshold(p24_valid, HIGH_BUDGET_PER_1000)
print("thresholds", thr, "high", high)

v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2

results = {
    "validation": measure(valid, predict, thr, high, v1, v2),
    "otherSeed": measure(other, predict, thr, high, v1, v2),
}
for block in results.values():
    block["gates"] = gates(block)
report(results)

# The 0-100 score map, frozen with the model: open threshold -> 50, HIGH threshold -> 80, 1.0 -> 100.
score_map = {str(h): [[0.0, 0.0], [thr[h], 50.0], [high, 80.0], [1.0, 100.0]] for h in MARKS}
dump = booster.dump_model(num_iteration=trees)
dump["meta"] = {
    "modelId": MODEL_ID,
    "featureNames": V4,
    "featureVersion": 5,
    "marks": list(MARKS),
    "thresholds": {str(h): thr[h] for h in MARKS},
    "highThreshold": high,
    "graphAtMark0": "missing (NaN)",
    "ruleColumns": RULE,
    "seed": RANDOM_SEED,
    "lightgbmVersion": lgb.__version__,
}
model_path = OUT_DIR / f"{MODEL_ID}.json"
model_path.write_text(json.dumps(dump), encoding="utf-8")
text_path = OUT_DIR / f"{MODEL_ID}.txt"
booster.save_model(str(text_path), num_iteration=trees)
(OUT_DIR / f"{MODEL_ID}.thresholds.json").write_text(
    json.dumps({"open": {str(h): thr[h] for h in MARKS}, "high": high}), encoding="utf-8")
gain = dict(zip(V4, booster.feature_importance("gain", iteration=trees).tolist()))
metrics = {
    "modelId": MODEL_ID,
    "preRegistration": "ml/marks-experiment-v4.md",
    "modelSha256": sha256_file(model_path),
    "modelBytes": model_path.stat().st_size,
    "modelTextSha256": sha256_file(text_path),
    "trees": trees,
    "bestIteration": booster.best_iteration,
    "thresholds": {str(h): thr[h] for h in MARKS},
    "highThreshold": high,
    "scoreMap": score_map,
    "budgetsPer1000": {"0": BUDGET[0], "24": BUDGET[24], "168": "shares the 24 h threshold",
                       "high": HIGH_BUDGET_PER_1000},
    "data": {"validationRows": len(valid), "otherSeedRows": len(other), "main": MAIN_ATTRS, "otherSeed": OTHER_ATTRS},
    "hyperparameters": params,
    "results": results,
    "featureImportanceGain": gain,
    "ruleColumnsGainShare": sum(gain[c] for c in RULE) / sum(gain.values()),
    "environment": {"python": platform.python_version(), "lightgbm": lgb.__version__, "machine": "local"},
}
(OUT_DIR / f"metrics-{MODEL_ID}.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")
print("wrote", model_path, metrics["modelBytes"], "bytes")
