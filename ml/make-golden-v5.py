"""Chấm ~300 dòng bằng LightGBM thật cho model v5 (28 cột, một đầu điểm) và ghi fixture golden cho bộ duyệt cây TS.
Có thêm cột `score` = điểm 0-100 tính bằng marks_common_v5.to_score (đúng hàm đã đo).
Chạy: python make-golden-v5.py <model.txt> <model.json> <out.csv>
"""
import hashlib
import json
import sys

import lightgbm as lgb
import numpy as np

sys.path.insert(0, "C:/Users/ADMIN/orca/workspaces/digital-banking-simulator/m10-one-score/ml")
from marks_common_v5 import to_score  # noqa: E402

txt, dump_path, out = sys.argv[1:4]
dump = json.load(open(dump_path, encoding="utf8"))
names = dump["meta"]["featureNames"]
sha = hashlib.sha256(open(txt, "rb").read()).hexdigest()
assert sha == dump["meta"]["trainedTextSha256"], sha
assert lgb.__version__.startswith("4.7"), lgb.__version__
assert len(names) == 28 and names[-1] == "reciprocal_transfers_30d" and names[20] == "as_of_hours"
T = dump["meta"]["thresholds"]["24"]
H = dump["meta"]["highThreshold"]

GRAPH = range(15, 20)
RULE = range(21, 28)
# cột chấp nhận NaN trong model (missing_type NaN) ngoài 5 cột đồ thị
NAN_RULE = {names.index(c) for c in ("amount_to_median_30d", "seconds_since_reverse")}

cuts = {i: set() for i in range(28)}


def walk(n):
    if "split_feature" not in n:
        return
    cuts[n["split_feature"]].add(float(n["threshold"]))
    walk(n["left_child"])
    walk(n["right_child"])


for t in dump["tree_info"]:
    walk(t["tree_structure"])

rng = np.random.default_rng(20261206)
booster = lgb.Booster(model_file=txt)
NONNEG = {names.index(c) for c in ("amount_received", "amount_log", "velocity_count_1m", "velocity_count_1h",
          "velocity_sum_amount_1h", "unique_recipients_1h", "unique_recipients_24h", "unique_senders_to_account_24h",
          "tx_count_10m", "new_recipients_1h", "account_age_hours", "reciprocal_transfers_30d", "amount_to_median_30d",
          "amount_to_balance", "seconds_since_reverse")}
rows = []
for k in range(300):
    mark = [0, 24, 168][k % 3]
    row = np.zeros(28)
    for i in range(28):
        if i == 20:
            continue
        c = sorted(cuts[i])
        if c and rng.random() < 0.75:
            v = c[rng.integers(len(c))]
            row[i] = 0.0 if abs(v) < 1e-30 else v + rng.choice([0.0, -1e-9, 1e-9, -0.5, 0.5])
        elif c:
            row[i] = rng.uniform(min(c) - 1, max(c) + 1)
        else:
            row[i] = rng.uniform(0, 100)
    for i in NONNEG:
        row[i] = abs(row[i])
    row[13] = float(rng.integers(0, 2))
    for i in (names.index("tx_count_10m"), names.index("new_recipients_1h"), names.index("reciprocal_transfers_30d")):
        row[i] = float(int(round(row[i])))
    row[20] = float(mark)
    if mark == 0:
        for i in GRAPH:
            row[i] = np.nan
    elif k % 7 == 0:
        row[rng.choice(list(GRAPH))] = np.nan
    # giá trị trống thật của cột luật (không có lịch sử 30 ngày, không có lệnh ngược, số dư 0 không xảy ra: cột không nhận NaN)
    if k % 5 == 0:
        row[rng.choice(sorted(NAN_RULE))] = np.nan
    rows.append(row)

# Dòng THẬT có xác suất cao nhất (bảng validation v1, mốc 24): phủ đoạn 80-100 của bản đồ điểm mà dòng ngẫu nhiên không tới.
import pandas as pd  # noqa: E402
real = pd.read_csv("F:/dbs-ml-d/v5/v1-g24.csv", usecols=names[:20] + names[21:] + ["is_laundering"])
real.insert(20, "as_of_hours", 24.0)
real = real[names + ["is_laundering"]]
p_real = booster.predict(real[names].to_numpy(np.float64))
top = np.argsort(-p_real)[:40]
rng2 = np.random.default_rng(7)
mid = rng2.choice(np.where((p_real >= T) & (p_real < H))[0], size=20, replace=False)
for idx in list(top) + list(mid):
    rows.append(real[names].to_numpy(np.float64)[idx])
X = np.array(rows)
prob = booster.predict(X)
raw = booster.predict(X, raw_score=True)
score = to_score(prob, T, H)

with open(out, "w", encoding="utf8", newline="\n") as f:
    f.write(",".join(names) + ",probability,raw_score,score\n")
    for r, p, s, sc in zip(X, prob, raw, score):
        cells = ["nan" if np.isnan(v) else repr(float(v)) for v in r]
        f.write(",".join(cells) + f",{float(p)!r},{float(s)!r},{float(sc)!r}\n")
print("rows", len(X), "nan rows", int(np.isnan(X).any(axis=1).sum()), "p range", prob.min(), prob.max(),
      "score range", score.min(), score.max(), "scores>=50", int((score >= 50).sum()), "scores>=80", int((score >= 80).sum()))
