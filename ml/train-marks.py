# Một model chấm lại ở các mốc t=0, 24 giờ, 168 giờ (ML M9). Thiết kế và tiêu chí GO đăng ký trước ở
# ml/marks-experiment.md; script này chỉ làm đúng điều đã ghi ở đó. Không đọc holdout nào.
#
# Biến môi trường:
#   DBS_M9_DATA    thư mục có v1/tune.csv, v2/tune.csv và các bảng {v1,v2}-g24.csv, {v1,v2}-g168.csv
#                  (export-features --ml-graph --as-of-hours 24 | 168, kèm .meta.json)
#   DBS_M9_MODELS  thư mục chứa lgbm-v1-20261202.json và lgbm-v2-20261203.json
#   DBS_M9_OUT     thư mục ghi model.json và metrics.json
import json
import os
import platform
from datetime import date
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

DATA = Path(os.environ["DBS_M9_DATA"])
MODELS_DIR = Path(os.environ["DBS_M9_MODELS"])
OUT_DIR = Path(os.environ["DBS_M9_OUT"])
OUT_DIR.mkdir(parents=True, exist_ok=True)

from marks_common import (
    BUDGET, MARKS, SPLIT_SEED, TRAIN_SHARE, V3, eligible, at_mark, gates, load, measure, report, sha256_file,
    share, threshold_for_budget, HIST, V2,
)

RANDOM_SEED = 20261205
MAX_MODEL_BYTES = 4_000_000
MODEL_ID = "lgbm-v3-" + date.today().strftime("%Y%m%d")

# ---------------------------------------------------------------- data
main = load(DATA, "v1")
other = load(DATA, "v2")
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


def stacked(frame: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    xs, ys = [], []
    for hours in MARKS:
        keep = eligible(frame, hours)
        xs.append(at_mark(frame[keep], hours))
        ys.append(frame["is_laundering"].to_numpy()[keep])
    return np.vstack(xs), np.concatenate(ys)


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
dcore = lgb.Dataset(x_core, label=y_core, feature_name=V3)
des = lgb.Dataset(x_es, label=y_es, feature_name=V3, reference=dcore)
booster = lgb.train(params, dcore, num_boost_round=2000, valid_sets=[des],
                    callbacks=[lgb.early_stopping(100, verbose=False), lgb.log_evaluation(100)])
trees = booster.best_iteration
while len(json.dumps(booster.dump_model(num_iteration=trees)).encode()) > MAX_MODEL_BYTES:
    trees -= 5
print("trees", booster.best_iteration, "kept", trees)
del x_core, y_core, x_es, y_es, dcore, des, core, es


def predict(frame: pd.DataFrame, hours: int) -> np.ndarray:
    return booster.predict(at_mark(frame, hours), num_iteration=trees)


# ---------------------------------------------------------------- thresholds on validation, in mark order
rule_valid = valid["rule_v4_flag"].to_numpy() == 1
thr = {0: threshold_for_budget(predict(valid, 0), rule_valid, BUDGET[0])}
e24 = eligible(valid, 24)
p24_valid = predict(valid[e24], 24)
thr[24] = threshold_for_budget(p24_valid, rule_valid[e24], BUDGET[24])
e168 = eligible(valid, 168)
after24 = rule_valid[e168] | (predict(valid[e168], 24) >= thr[24])
thr[168] = threshold_for_budget(predict(valid[e168], 168), after24, BUDGET[168])
print("thresholds", thr)

v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2


results = {
    "validation": measure(valid, predict, thr, v1, v2),
    "otherSeed": measure(other, predict, thr, v1, v2),
}
for block in results.values():
    block["gates"] = gates(block)
report(results)

dump = booster.dump_model(num_iteration=trees)
dump["meta"] = {
    "modelId": MODEL_ID,
    "featureNames": V3,
    "featureVersion": 3,
    "marks": list(MARKS),
    "thresholds": {str(h): thr[h] for h in MARKS},
    "graphAtMark0": "missing (NaN)",
    "seed": RANDOM_SEED,
    "lightgbmVersion": lgb.__version__,
}
model_path = OUT_DIR / f"{MODEL_ID}.json"
model_path.write_text(json.dumps(dump), encoding="utf-8")
# The LightGBM text model is what the holdout scores with (exact LightGBM semantics, NaN included).
text_path = OUT_DIR / f"{MODEL_ID}.txt"
booster.save_model(str(text_path), num_iteration=trees)
(OUT_DIR / f"{MODEL_ID}.thresholds.json").write_text(json.dumps({str(h): thr[h] for h in MARKS}), encoding="utf-8")
metrics = {
    "modelId": MODEL_ID,
    "preRegistration": "ml/marks-experiment.md",
    "modelSha256": sha256_file(model_path),
    "modelBytes": model_path.stat().st_size,
    "modelTextSha256": sha256_file(text_path),
    "trees": trees,
    "bestIteration": booster.best_iteration,
    "thresholds": {str(h): thr[h] for h in MARKS},
    "budgetsPer1000": {str(h): BUDGET[h] for h in MARKS},
    "data": {"validationRows": len(valid), "otherSeedRows": len(other),
             "main": MAIN_ATTRS, "otherSeed": OTHER_ATTRS},
    "hyperparameters": params,
    "results": results,
    "featureImportanceGain": dict(zip(V3, booster.feature_importance("gain", iteration=trees).tolist())),
    "environment": {"python": platform.python_version(), "lightgbm": lgb.__version__, "machine": "local"},
}
(OUT_DIR / f"metrics-{MODEL_ID}.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")
print("wrote", model_path, metrics["modelBytes"], "bytes")
