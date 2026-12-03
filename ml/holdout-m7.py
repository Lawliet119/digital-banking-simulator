# %% [markdown]
# # Holdout một lần cho model 20 đặc trưng (ML M7 — holdout mới)
#
# Script này **không huấn luyện gì** và **không bao giờ dùng lại holdout đã khóa ở M6**.
# Nó yêu cầu một bộ holdout sinh bằng hạt giống mới (`split.mjs --seed dbs-ml-v3 ... --structured`),
# xuất 20 đặc trưng ở mốc 24 giờ (`npm run export-features -- --ml-graph --as-of-hours 24`),
# rồi chấm điểm đúng một lần bằng model v2 đã đóng băng từ `ml/train-m7.ipynb`.
#
# Ô cuối ghi file khóa `holdout-m7-result.lock`; chạy lần hai sẽ dừng ngay từ đầu.

# %%
import hashlib
import json
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score

MODEL_FILE = Path(os.environ["DBS_ML_V2_MODEL"])
FEATURES_FILE = Path(os.environ["DBS_ML_V2_HOLDOUT_FEATURES"])
OUT_DIR = Path(os.environ["DBS_ML_V2_OUT_DIR"])
EXPECTED_MODEL_SHA256 = os.environ["DBS_ML_V2_MODEL_SHA256"].strip().lower()
EXPECTED_HOLDOUT_INPUT_SHA256 = os.environ["DBS_ML_V2_HOLDOUT_INPUT_SHA256"].strip().lower()
LOCK = OUT_DIR / "holdout-m7-result.lock"

# M6 holdout input SHA-256 (frozen forever — must NEVER be reused for M7).
FORBIDDEN_M6_HOLDOUT_SHA256 = "c962f6abf64bc40afb41f5046a62dd70904fd4d95097885883f2fc861c33bc50"

BOOTSTRAP_ROUNDS = 2000
RANDOM_SEED = 20261203
FLAGS_PER_1000_BUDGET = 20.0

OUT_DIR.mkdir(parents=True, exist_ok=True)
if LOCK.exists():
    sys.exit(f"The M7 holdout was already run ({LOCK}). It runs once; the result is in {OUT_DIR}.")

if EXPECTED_HOLDOUT_INPUT_SHA256 == FORBIDDEN_M6_HOLDOUT_SHA256:
    sys.exit("Refusing to reuse the locked M6 holdout. Generate a fresh holdout with a new seed.")

# %%
IN_SCOPE_SCENARIOS = ["ATO_DRAIN", "MULE_FANOUT", "VELOCITY_BURST", "BUST_OUT", "ROUND_TRIP"]
ML_V2_FEATURE_VERSION = 2
ML_V2_FEATURE_NAMES = [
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
    "cycle_length",
    "parallel_mule_count",
    "dwell_time_min",
    "forwarded_amount_match",
    "receiver_onward_reach_7d",
]
EXPECTED_COLUMNS = [
    "tx_id",
    "from_customer",
    "scenario",
    *ML_V2_FEATURE_NAMES,
    "rule_v4_score",
    "rule_v4_flag",
    "is_laundering",
]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 24), b""):
            digest.update(block)
    return digest.hexdigest()


model_hash = sha256_file(MODEL_FILE)
assert model_hash == EXPECTED_MODEL_SHA256, f"model hash mismatch: {model_hash}"
dump = json.loads(MODEL_FILE.read_text(encoding="utf-8"))
meta = dump["meta"]
assert meta["featureVersion"] == ML_V2_FEATURE_VERSION, f"expected featureVersion 2, got {meta['featureVersion']}"
assert meta["featureNames"] == ML_V2_FEATURE_NAMES and dump["feature_names"] == ML_V2_FEATURE_NAMES
threshold = float(meta["threshold"])
assert 0.0 < threshold < 1.0

features_meta = json.loads(Path(str(FEATURES_FILE) + ".meta.json").read_text(encoding="utf-8"))
assert features_meta["featureVersion"] == ML_V2_FEATURE_VERSION
assert features_meta["featureNames"] == ML_V2_FEATURE_NAMES
assert features_meta["asOfHours"] == 24, f"expected 24h mark, got {features_meta.get('asOfHours')}"
assert features_meta["inputSha256"] == EXPECTED_HOLDOUT_INPUT_SHA256
assert features_meta["inputSha256"] != FORBIDDEN_M6_HOLDOUT_SHA256
assert features_meta["ruleConfigVersion"] == 2 and features_meta["ruleMediumThreshold"] == 40
print("frozen v2 model", meta["modelId"], model_hash[:16], "| threshold", threshold)


# %%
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
        assert node["decision_type"] == "<=" and node["missing_type"] == "None"
        l_idx = add(node["left_child"])
        r_idx = add(node["right_child"])
        feature[index] = node["split_feature"]
        thres[index] = node["threshold"]
        left[index] = l_idx
        right[index] = r_idx
        return index

    add(tree)
    return (np.array(feature), np.array(thres), np.array(left), np.array(right), np.array(value))


def raw_scores(trees, x: np.ndarray) -> np.ndarray:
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


def sigmoid(raw: np.ndarray) -> np.ndarray:
    out = np.empty_like(raw)
    pos = raw >= 0
    out[pos] = 1.0 / (1.0 + np.exp(-raw[pos]))
    e = np.exp(raw[~pos])
    out[~pos] = e / (1.0 + e)
    return out


trees = [flatten(t["tree_structure"]) for t in dump["tree_info"]]
frame = pd.read_csv(FEATURES_FILE)
assert list(frame.columns) == EXPECTED_COLUMNS
assert len(frame) == features_meta["rows"]
frame["from_customer"] = frame["from_customer"].astype("category")
x = frame[ML_V2_FEATURE_NAMES].to_numpy(dtype=np.float64)
assert np.isfinite(x).all()
probability = sigmoid(raw_scores(trees, x))


# %%
def recall(flagged, mask):
    total = int(mask.sum())
    return float((flagged & mask).sum() / total) if total else float("nan")


def evaluate(frame, prob, thres):
    label = frame["is_laundering"].to_numpy() == 1
    scenario = frame["scenario"].astype(str).to_numpy()
    rule = frame["rule_v4_flag"].to_numpy() == 1
    model = prob >= thres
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
        "threshold": thres,
        "prAuc": float(average_precision_score(label, prob)),
        "rulesV4": block(rule),
        "modelAlone": block(model),
        "combined": block(combined),
        "perScenario": per_scenario,
        "hardNegatives": hard_negatives,
    }


def bootstrap(frame, prob, thres):
    label = frame["is_laundering"].to_numpy() == 1
    scenario = frame["scenario"].astype(str).to_numpy()
    rule = frame["rule_v4_flag"].to_numpy() == 1
    combined = rule | (prob >= thres)
    in_scope = np.isin(scenario, IN_SCOPE_SCENARIOS) & label
    _, customer_index = np.unique(frame["from_customer"].cat.codes.to_numpy(), return_inverse=True)
    customers = int(customer_index.max()) + 1

    def per_customer(mask):
        return np.bincount(customer_index[mask], minlength=customers).astype(np.int64)

    c = {
        "fraud": per_customer(label),
        "fraud_rule": per_customer(label & rule),
        "fraud_comb": per_customer(label & combined),
        "scope": per_customer(in_scope),
        "scope_rule": per_customer(in_scope & rule),
        "scope_comb": per_customer(in_scope & combined),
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
        "customers": customers,
        "rounds": BOOTSTRAP_ROUNDS,
        "recallTotal": summary(total_diff, recall(combined, label) - recall(rule, label)),
        "recallInScope": summary(scope_diff, recall(combined, in_scope) - recall(rule, in_scope)),
    }


result = evaluate(frame, probability, threshold)
result["bootstrap"] = bootstrap(frame, probability, threshold)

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
    "modelId": meta["modelId"],
    "featureVersion": ML_V2_FEATURE_VERSION,
    "modelSha256": model_hash,
    "threshold": threshold,
    "holdoutInputSha256": EXPECTED_HOLDOUT_INPUT_SHA256,
    "holdoutFeaturesSha256": sha256_file(FEATURES_FILE),
    "result": result,
    "gate": gate,
}
(OUT_DIR / "holdout-m7-metrics.json").write_text(json.dumps(output, indent=2), encoding="utf-8")
LOCK.write_text("The M7 holdout was run once with the frozen v2 model and threshold. Do not run it again.\n", encoding="utf-8")

print("M7 holdout complete | gate:", gate)
