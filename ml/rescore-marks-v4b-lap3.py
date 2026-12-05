# Lượt 3 của ML M10 (ml/marks-experiment-v4.md, mục "Lượt 3"): giữ nguyên model lượt 4 (lgbm-v4b), chọn MỘT ngưỡng T cho
# ngưỡng thỏa ba ràng buộc đã đăng ký, đo lại trên validation và bộ kiểm khái quát.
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
FROZEN = os.environ.get("DBS_M10_FROZEN", "lgbm-v4b-20261205")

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


import math

p0 = predict(valid, 0)
e24 = eligible(valid, 24)
v24 = valid[e24].reset_index(drop=True)
p0_24 = p0[e24]
p24 = predict(v24, 24)
scenario = v24["scenario"].astype(str).to_numpy()
hn_loop = scenario == "HN_FAMILY_LOOP"
v2_for_ceiling = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
rule = v24["rule_v4_flag"].to_numpy() == 1
from marks_common import frozen_prob, THR_V2
v2_hn = int((((rule | (frozen_prob(v2_for_ceiling, v24[V2].to_numpy(np.float64)) >= THR_V2))) & hn_loop).sum())
hn_ceiling = math.ceil(1.1 * v2_hn)
print("v2 HN_FAMILY_LOOP on validation", v2_hn, "ceiling", hn_ceiling)

start, floor_ = 0.01204744858145992, 1e-4  # registered grid start (lap 3), not the new model t0 threshold
grid = np.exp(np.linspace(math.log(start), math.log(floor_), 400))
found = None
rows = []
for T in grid:  # from the highest threshold down: the first that fails ends the search
    n_flag = int(((p0_24 >= T) | (p24 >= T)).sum())
    per1000 = 1000.0 * n_flag / len(v24)
    t0_per1000 = 1000.0 * float((p0 >= T).sum()) / len(valid)
    hn = int((((p0_24 >= T) | (p24 >= T)) & hn_loop).sum())
    ok = per1000 <= 15.0 and hn <= hn_ceiling and t0_per1000 <= 20.0
    rows.append((float(T), per1000, hn, t0_per1000, ok))
    if ok:
        found = float(T)
    else:
        break
print("search rows (T, flags/1000, HN_FAMILY_LOOP, t0/1000, ok):")
for r in rows[:: max(1, len(rows) // 12)] + [rows[-1]]:
    print("  %.6f  %.2f  %d  %.2f  %s" % r)
assert found is not None, "no T satisfies the registered constraints: stop and report"
T = found
thr = {0: T, 24: T, 168: T}
high = high_threshold(predict(v24, 24), HIGH_BUDGET_PER_1000)
print("lap 3 threshold", T, "(lap 2a:", lap1["thresholds"]["0"], ") high", high)

v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2
results = {"validation": measure(valid, predict, thr, high, v1, v2), "otherSeed": measure(other, predict, thr, high, v1, v2)}
for block in results.values():
    block["gates"] = gates(block)
report(results)

score = to_score(np.array([0.0, 1e-6, T, high, 1 - 1e-6, 1.0]), T, high)
print("score at p = 0, 1e-6, open, high, 1-1e-6, 1:", np.round(score, 2).tolist())
out = {"modelId": FROZEN, "lap": "3", "preRegistration": "ml/marks-experiment-v4.md",
       "modelTextSha256": lap1["modelTextSha256"], "thresholds": {str(h): thr[h] for h in MARKS},
       "highThreshold": high, "scoreMap": "logit-piecewise: 1e-9->0, open->50, high->80, 1-1e-9->100",
       "searchLastRows": rows[-3:], "v2HardNegativeLoopOnValidation": v2_hn, "hardNegativeLoopCeiling": hn_ceiling, "results": results}
(OUT_DIR / f"metrics-{FROZEN}-lap3.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
