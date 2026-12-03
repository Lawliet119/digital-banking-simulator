# %% [markdown]
# # Holdout, một lần (ML M6)
#
# Notebook này **không huấn luyện gì**. Nó nạp model và ngưỡng đã đóng băng ở M3 (`model.json`), kiểm hash,
# chấm điểm bảng đặc trưng của holdout và đo đúng những gì M3 đo trên validation. Không có tham số nào để
# chỉnh sau khi xem số: ngưỡng lấy từ `meta.threshold` của model, đã chọn trên tập train.
#
# Holdout được chạy **đúng một lần**. Ô cuối ghi một file khóa (`holdout-result.lock`); chạy lần hai sẽ dừng
# ngay từ ô đầu, để không ai chạy lại cho tới khi số đẹp hơn.

# %%
import hashlib
import json
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score

# Local run: both folders are outside the repository (the holdout never is inside a Git checkout).
MODEL_FILE = Path(os.environ["DBS_ML_MODEL"])  # backend/src/modules/risk/ml/models/lgbm-v1-20261202.json
FEATURES_FILE = Path(os.environ["DBS_ML_HOLDOUT_FEATURES"])  # holdout-features.csv (+ .meta.json beside it)
OUT_DIR = Path(os.environ["DBS_ML_OUT_DIR"])
LOCK = OUT_DIR / "holdout-result.lock"

# Frozen in M3. These are checked, never recomputed.
FROZEN_MODEL_SHA256 = "d25654cb64d12b482fcbc10bac38fae7ccab47fc11c58b71af52efc6b109b264"
FROZEN_THRESHOLD = 0.005394810875904343
FROZEN_MODEL_ID = "lgbm-v1-20261202"
FROZEN_HOLDOUT_INPUT_SHA256 = "c962f6abf64bc40afb41f5046a62dd70904fd4d95097885883f2fc861c33bc50"
BOOTSTRAP_ROUNDS = 2000
RANDOM_SEED = 20261202
FLAGS_PER_1000_BUDGET = 20.0

OUT_DIR.mkdir(parents=True, exist_ok=True)
if LOCK.exists():
    sys.exit(f"The holdout was already run ({LOCK}). It runs once; the result is in {OUT_DIR}.")

# %%
IN_SCOPE_SCENARIOS = ["ATO_DRAIN", "MULE_FANOUT", "VELOCITY_BURST", "BUST_OUT", "ROUND_TRIP"]
ML_FEATURE_VERSION = 1
ML_FEATURE_NAMES = [
    "amount_received",
    "amount_log",
    "time_of_day_risk",
    "time_delta_seconds",
    "velocity_count_1m",
    "velocity_count_1h",
    "velocity_sum_amount_1h",
    "velocity_spike_ratio",
    "amount_diff",
    "amount_diff_ratio",
    "unique_recipients_1h",
    "unique_recipients_24h",
    "unique_senders_to_account_24h",
    "is_first_time_interaction",
    "in_out_ratio",
]
EXPECTED_COLUMNS = ["tx_id", "from_customer", "scenario", *ML_FEATURE_NAMES, "rule_v4_score", "rule_v4_flag", "is_laundering"]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 24), b""):
            digest.update(block)
    return digest.hexdigest()


model_hash = sha256_file(MODEL_FILE)
assert model_hash == FROZEN_MODEL_SHA256, f"the model is not the frozen one: {model_hash}"
dump = json.loads(MODEL_FILE.read_text())
meta = dump["meta"]
assert meta["modelId"] == FROZEN_MODEL_ID
assert meta["threshold"] == FROZEN_THRESHOLD, "the threshold in the model file is not the frozen one"
assert meta["featureNames"] == ML_FEATURE_NAMES and dump["feature_names"] == ML_FEATURE_NAMES

features_meta = json.loads(Path(str(FEATURES_FILE) + ".meta.json").read_text())
assert features_meta["featureVersion"] == ML_FEATURE_VERSION
assert features_meta["featureNames"] == ML_FEATURE_NAMES
assert features_meta["inputSha256"] == FROZEN_HOLDOUT_INPUT_SHA256, "not the holdout of the manifest"
assert features_meta["ruleConfigVersion"] == 2 and features_meta["ruleMediumThreshold"] == 40
print("frozen model", FROZEN_MODEL_ID, model_hash[:16], "| threshold", FROZEN_THRESHOLD)

# %% [markdown]
# ## Duyệt cây (cùng cách `tree-model.ts` làm)
#
# Cộng giá trị lá của mọi cây rồi sigmoid. Không dùng LightGBM ở bước này: đó là cách worker chấm điểm, nên số
# đo ở đây là số của đúng bộ duyệt cây sẽ chạy thật. Bộ duyệt cây TypeScript đã khớp LightGBM tới 1e-16
# trên 1.000 dòng của M3 (`tree-model.spec.ts`).

# %%
def flatten(tree):
    feature, threshold, left, right, value = [], [], [], [], []

    def add(node):
        index = len(feature)
        feature.append(-1); threshold.append(0.0); left.append(-1); right.append(-1); value.append(0.0)
        if "split_feature" not in node:
            value[index] = node["leaf_value"]
            return index
        assert node["decision_type"] == "<=" and node["missing_type"] == "None"
        l = add(node["left_child"])
        r = add(node["right_child"])
        feature[index] = node["split_feature"]; threshold[index] = node["threshold"]
        left[index] = l; right[index] = r
        return index

    add(tree)
    return (np.array(feature), np.array(threshold), np.array(left), np.array(right), np.array(value))


def raw_scores(trees, x: np.ndarray) -> np.ndarray:
    total = np.zeros(len(x))
    for feature, threshold, left, right, value in trees:
        node = np.zeros(len(x), dtype=np.int64)
        active = feature[node] >= 0
        while active.any():
            idx = np.flatnonzero(active)
            go_left = x[idx, feature[node[idx]]] <= threshold[node[idx]]
            node[idx] = np.where(go_left, left[node[idx]], right[node[idx]])
            active = feature[node] >= 0
        total += value[node]
    return total


def sigmoid(raw: np.ndarray) -> np.ndarray:
    out = np.empty_like(raw)
    pos = raw >= 0
    out[pos] = 1.0 / (1.0 + np.exp(-raw[pos]))
    e = np.exp(raw[~pos])
    out[~pos] = e / (1.0 + e)
    return out


trees = [flatten(t["tree_structure"]) for t in dump["tree_info"]]
print("trees", len(trees))

# %%
frame = pd.read_csv(FEATURES_FILE)
assert list(frame.columns) == EXPECTED_COLUMNS
assert len(frame) == features_meta["rows"]
frame["from_customer"] = frame["from_customer"].astype("category")
x = frame[ML_FEATURE_NAMES].to_numpy(dtype=np.float64)
assert np.isfinite(x).all()
probability = sigmoid(raw_scores(trees, x))
print(f"{len(frame):,} rows scored")

# %% [markdown]
# ## Đo (cùng hàm với validation ở M3)

# %%
def recall(flagged, mask):
    total = int(mask.sum())
    return float((flagged & mask).sum() / total) if total else float("nan")


def evaluate(frame, prob, threshold):
    label = frame["is_laundering"].to_numpy() == 1
    scenario = frame["scenario"].astype(str).to_numpy()
    rule = frame["rule_v4_flag"].to_numpy() == 1
    model = prob >= threshold
    combined = rule | model
    in_scope = np.isin(scenario, IN_SCOPE_SCENARIOS) & label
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

    per_scenario = {}
    for name in sorted(set(scenario[label])):
        mask = (scenario == name) & label
        per_scenario[name] = {
            "rows": int(mask.sum()),
            "recallRules": recall(rule, mask),
            "recallModelAlone": recall(model, mask),
            "recallCombined": recall(combined, mask),
        }
    hard_negatives = {}
    for name in sorted(s for s in set(scenario) if s.startswith("HN_")):
        mask = scenario == name
        hard_negatives[name] = {
            "rows": int(mask.sum()),
            "flaggedByRules": int((rule & mask).sum()),
            "flaggedCombined": int((combined & mask).sum()),
        }
    return {
        "rows": n,
        "laundering": int(label.sum()),
        "launderingInScope": int(in_scope.sum()),
        "threshold": threshold,
        "prAuc": float(average_precision_score(label, prob)),
        "rulesV4": block(rule),
        "modelAlone": block(model),
        "combined": block(combined),
        "perScenario": per_scenario,
        "hardNegatives": hard_negatives,
    }


def bootstrap(frame, prob, threshold):
    label = frame["is_laundering"].to_numpy() == 1
    scenario = frame["scenario"].astype(str).to_numpy()
    rule = frame["rule_v4_flag"].to_numpy() == 1
    combined = rule | (prob >= threshold)
    in_scope = np.isin(scenario, IN_SCOPE_SCENARIOS) & label
    _, customer_index = np.unique(frame["from_customer"].cat.codes.to_numpy(), return_inverse=True)
    customers = int(customer_index.max()) + 1

    def per_customer(mask):
        return np.bincount(customer_index[mask], minlength=customers).astype(np.int64)

    c = {
        "fraud": per_customer(label), "fraud_rule": per_customer(label & rule), "fraud_comb": per_customer(label & combined),
        "scope": per_customer(in_scope), "scope_rule": per_customer(in_scope & rule), "scope_comb": per_customer(in_scope & combined),
    }
    rng = np.random.default_rng(RANDOM_SEED)
    total_diff = np.empty(BOOTSTRAP_ROUNDS)
    scope_diff = np.empty(BOOTSTRAP_ROUNDS)
    for b in range(BOOTSTRAP_ROUNDS):
        pick = rng.integers(0, customers, size=customers)
        fraud, scope = c["fraud"][pick].sum(), c["scope"][pick].sum()
        total_diff[b] = (c["fraud_comb"][pick].sum() - c["fraud_rule"][pick].sum()) / fraud if fraud else np.nan
        scope_diff[b] = (c["scope_comb"][pick].sum() - c["scope_rule"][pick].sum()) / scope if scope else np.nan

    def summary(values, point):
        low, high = np.nanpercentile(values, [2.5, 97.5])
        return {"difference": point, "ci95Low": float(low), "ci95High": float(high)}

    return {
        "customers": customers, "rounds": BOOTSTRAP_ROUNDS,
        "recallTotal": summary(total_diff, recall(combined, label) - recall(rule, label)),
        "recallInScope": summary(scope_diff, recall(combined, in_scope) - recall(rule, in_scope)),
    }


result = evaluate(frame, probability, FROZEN_THRESHOLD)
result["bootstrap"] = bootstrap(frame, probability, FROZEN_THRESHOLD)

# %% [markdown]
# ## Ghi kết quả và khóa
#
# Phán quyết đo bằng ba tiêu chí của cổng (mục 2 của kế hoạch). Ô này viết kết quả rồi tạo file khóa.

# %%
combined, rules = result["combined"], result["rulesV4"]
boot = result["bootstrap"]
gate = {
    "recallTotalAtLeast10pointsAndCiAboveZero": bool(
        boot["recallTotal"]["difference"] >= 0.10 and boot["recallTotal"]["ci95Low"] > 0.0
    ),
    "recallInScopeNotBelowRules": bool(combined["recallInScope"] >= rules["recallInScope"]),
    "flagsPer1000AtMost20": bool(combined["flagsPer1000"] <= FLAGS_PER_1000_BUDGET),
}
gate["allMeasuredHerePass"] = all(gate.values())

output = {
    "modelId": FROZEN_MODEL_ID,
    "modelSha256": model_hash,
    "threshold": FROZEN_THRESHOLD,
    "holdoutInputSha256": FROZEN_HOLDOUT_INPUT_SHA256,
    "holdoutFeaturesSha256": sha256_file(FEATURES_FILE),
    "result": result,
    "gate": gate,
}
(OUT_DIR / "holdout-metrics.json").write_text(json.dumps(output, indent=2))
LOCK.write_text("The holdout was run once with the frozen model and threshold. Do not run it again.\n")

print(f"holdout: {result['rows']:,} rows, {result['laundering']:,} laundering, {boot['customers']:,} customers")
for label, block in [("rules v4", rules), ("model alone", result["modelAlone"]), ("rules + model", combined)]:
    print(f"{label:14s} recall {block['recall']:.4f}  in scope {block['recallInScope']:.4f}  precision {block['precision']:.4f}  flags/1000 {block['flagsPer1000']:.2f}")
print("recall difference, total   :", boot["recallTotal"])
print("recall difference, in scope:", boot["recallInScope"])
print("gate:", gate)
