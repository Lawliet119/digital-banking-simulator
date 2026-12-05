# Lượt 2a của ML M10 (ml/marks-experiment-v4.md, mục "Lượt 2"): giữ nguyên model đã huấn luyện ở lượt 1,
# chọn MỘT ngưỡng cho cả ba mốc (ngân sách 12 / 1.000 ở t=0), đo lại trên validation và bộ kiểm khái quát.
# Không đọc holdout nào.
#   DBS_M10_TABLES, DBS_M9_DATA, DBS_M9_MODELS, DBS_M10_OUT: như train-marks-v4.py
import json
import os
from pathlib import Path

import lightgbm as lgb
import numpy as np

TABLES = Path(os.environ["DBS_M10_TABLES"])
TUNE = Path(os.environ["DBS_M9_DATA"])
MODELS_DIR = Path(os.environ["DBS_M9_MODELS"])
OUT_DIR = Path(os.environ["DBS_M10_OUT"])
FROZEN = "lgbm-v4-20261205"

from marks_common import MARKS, TRAIN_SHARE, eligible, sha256_file, share, HIST, V2
from marks_common_v4 import (
    BUDGET, HIGH_BUDGET_PER_1000, SPLIT_SEED, at_mark, gates, high_threshold, load, measure, report,
    threshold_for_budget, to_score,
)

lap1 = json.loads((OUT_DIR / f"metrics-{FROZEN}.json").read_text(encoding="utf-8"))
text_path = OUT_DIR / f"{FROZEN}.txt"
assert sha256_file(text_path) == lap1["modelTextSha256"], "the frozen model changed: this run is void"
booster = lgb.Booster(model_file=str(text_path))
trees = lap1["trees"]

main = load(TABLES, TUNE, "v1")
other = load(TABLES, TUNE, "v2")
cats = main["from_customer"].cat.categories
is_train = np.array([share(SPLIT_SEED, "split", c) < TRAIN_SHARE for c in cats])[main["from_customer"].cat.codes.to_numpy()]
valid = main[~is_train].reset_index(drop=True)
del main


def predict(frame, hours):
    return booster.predict(at_mark(frame, hours), num_iteration=trees)


p0 = predict(valid, 0)
t = threshold_for_budget(p0, np.zeros(len(valid), dtype=bool), BUDGET[0])
thr = {0: t, 24: t, 168: t}
e24 = eligible(valid, 24)
high = high_threshold(predict(valid[e24], 24), HIGH_BUDGET_PER_1000)
print("one threshold", t, "high", high, "lap1 t0", lap1["thresholds"]["0"])
assert abs(t - lap1["thresholds"]["0"]) < 1e-15, "t=0 threshold must equal lap 1 (same model, same budget)"

v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2
results = {"validation": measure(valid, predict, thr, high, v1, v2), "otherSeed": measure(other, predict, thr, high, v1, v2)}
for block in results.values():
    block["gates"] = gates(block)
report(results)

score = to_score(np.array([0.0, 1e-6, t, high, 1 - 1e-6, 1.0]), t, high)
print("score at p = 0, 1e-6, open, high, 1-1e-6, 1:", np.round(score, 2).tolist())
out = {"modelId": FROZEN, "lap": "2a", "preRegistration": "ml/marks-experiment-v4.md",
       "modelTextSha256": lap1["modelTextSha256"], "thresholds": {str(h): thr[h] for h in MARKS},
       "highThreshold": high, "scoreMap": "logit-piecewise: 1e-9->0, open->50, high->80, 1-1e-9->100",
       "results": results}
(OUT_DIR / f"metrics-{FROZEN}-lap2a.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
