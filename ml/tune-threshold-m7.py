# %% [markdown]
# # Siết ngưỡng đóng băng của model 20 đặc trưng (ML M7)
#
# Không huấn luyện lại: giữ nguyên cây của `lgbm-v2-20261203`, chỉ chọn lại **ngưỡng** trên phần
# validation (chia theo khách bằng đúng công thức của `isTrainCustomer`, hạt giống `dbs-ml-v1`),
# sao cho cờ gộp (luật v4 hoặc model) nằm trong khoảng 14–16 trên 1.000 giao dịch.
# Holdout mới KHÔNG được dùng ở đây; nó chỉ chạy một lần ở `holdout-m7.py` sau khi ngưỡng đã đóng băng.
#
# Biến môi trường: DBS_ML_V2_MODEL, DBS_ML_V2_VALIDATION_FEATURES, DBS_ML_SPLIT_SEED (mặc định dbs-ml-v1),
# DBS_ML_TARGET_LOW (mặc định 14), DBS_ML_TARGET_HIGH (mặc định 16).

# %%
import hashlib
import json
import os
from pathlib import Path

import numpy as np
import pandas as pd

MODEL_FILE = Path(os.environ["DBS_ML_V2_MODEL"])
FEATURES_FILE = Path(os.environ["DBS_ML_V2_VALIDATION_FEATURES"])
SEED = os.environ.get("DBS_ML_SPLIT_SEED", "dbs-ml-v1")
TARGET_LOW = float(os.environ.get("DBS_ML_TARGET_LOW", "14"))
TARGET_HIGH = float(os.environ.get("DBS_ML_TARGET_HIGH", "16"))
TRAIN_SHARE = 0.7
IN_SCOPE = ["ATO_DRAIN", "MULE_FANOUT", "VELOCITY_BURST", "BUST_OUT", "ROUND_TRIP"]

dump = json.loads(MODEL_FILE.read_text(encoding="utf-8"))
names = dump["meta"]["featureNames"]
assert len(names) == 20


def is_train(customer: str) -> bool:
    digest = hashlib.sha256(f"{SEED}:split:{customer}".encode()).hexdigest()
    return int(digest[:8], 16) / 0x100000000 < TRAIN_SHARE


def flatten(tree):
    feature, thres, left, right, value = [], [], [], [], []

    def add(node):
        index = len(feature)
        feature.append(-1)
        thres.append(0.0)
        left.append(-1)
        right.append(-1)
        value.append(0.0)
        if "split_feature" not in node:
            value[index] = node["leaf_value"]
            return index
        l_idx = add(node["left_child"])
        r_idx = add(node["right_child"])
        feature[index] = node["split_feature"]
        thres[index] = node["threshold"]
        left[index] = l_idx
        right[index] = r_idx
        return index

    add(tree)
    return (np.array(feature), np.array(thres), np.array(left), np.array(right), np.array(value))


def raw_scores(trees, x):
    total = np.zeros(len(x))
    for feature, thres, left, right, value in trees:
        node = np.zeros(len(x), dtype=np.int64)
        active = feature[node] >= 0
        while active.any():
            idx = np.flatnonzero(active)
            go_left = x[idx, feature[node[idx]]] <= thres[node[idx]]
            node[idx] = np.where(go_left, left[node[idx]], right[node[idx]])
            active = feature[node] >= 0
        total += value[node]
    return total


def sigmoid(raw):
    return 1.0 / (1.0 + np.exp(-raw))


# %%
frame = pd.read_csv(FEATURES_FILE, usecols=["from_customer", "scenario", *names, "rule_v4_flag", "is_laundering"])
customers = frame["from_customer"].astype(str)
part = customers.map({c: is_train(c) for c in customers.unique()})
valid = frame[~part.to_numpy()].reset_index(drop=True)
print("validation rows", len(valid), "of", len(frame))

trees = [flatten(t["tree_structure"]) for t in dump["tree_info"]]
prob = sigmoid(raw_scores(trees, valid[names].to_numpy(dtype=np.float64)))
label = valid["is_laundering"].to_numpy() == 1
rule = valid["rule_v4_flag"].to_numpy() == 1
scenario = valid["scenario"].astype(str).to_numpy()
in_scope = np.isin(scenario, IN_SCOPE) & label
n = len(valid)
print("rules alone flags/1000:", round(1000 * rule.sum() / n, 3))


def recall(flagged, mask):
    return float((flagged & mask).sum() / mask.sum())


def at(threshold):
    combined = rule | (prob >= threshold)
    flags = int(combined.sum())
    hn = {
        name: int((combined & (scenario == name)).sum())
        for name in sorted(s for s in set(scenario) if s.startswith("HN_"))
    }
    return {
        "threshold": float(threshold),
        "flagsPer1000": 1000.0 * flags / n,
        "recall": recall(combined, label),
        "recallInScope": recall(combined, in_scope),
        "precision": float((combined & label).sum() / flags),
        "hardNegatives": hn,
    }


# %%
# The lowest threshold whose combined flag rate is still inside the target band: flags only grow
# as the threshold falls, so the band is crossed once.
candidates = np.unique(np.concatenate([prob[~rule], [0.0]]))
candidates = np.sort(candidates)[::-1]  # high to low
lo, hi = 0, len(candidates) - 1
# binary search for the smallest threshold with flagsPer1000 <= TARGET_HIGH
best = None
while lo <= hi:
    mid = (lo + hi) // 2
    t = float(candidates[mid])
    rate = 1000.0 * (rule | (prob >= t)).sum() / n
    if rate <= TARGET_HIGH:
        best = t
        lo = mid + 1
    else:
        hi = mid - 1
assert best is not None, "no threshold reaches the band"
# Use the geometric middle between this score and the next higher one so the cut is not on a sample.
above = candidates[candidates > best]
threshold = float(best) if len(above) == 0 else float(np.sqrt(best * above.min())) if best > 0 else float(best)
result = at(threshold)
print(json.dumps(result, indent=2))
for probe in (0.006686610204244068, 0.01, 0.02, 0.05, 0.1, 0.3, 0.5):
    r = at(probe)
    print(f"{probe:.6f} -> flags/1000 {r['flagsPer1000']:.2f} recall {r['recall']:.4f} precision {r['precision']:.4f}")
assert TARGET_LOW <= result["flagsPer1000"] <= TARGET_HIGH, "chosen threshold is outside the target band"
out = Path(os.environ.get("DBS_ML_TUNE_OUT", "threshold-m7.json"))
out.write_text(json.dumps(result, indent=2), encoding="utf-8")
print("wrote", out)
