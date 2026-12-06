# Holdout một lần cho ML M10 (BL-462): model một đầu điểm `lgbm-v5-20261205-s20261206`, mốc t=0, 24 giờ, 168 giờ.
# Đăng ký trước: ml/marks-experiment-v4.md, mục "Holdout dbs-ml-v5: đăng ký chạy (BL-462)".
#
# Không huấn luyện, không chọn ngưỡng. Chấm model và ngưỡng ĐÃ TRIỂN KHAI (file JSON trong backend, ngưỡng lượt 3 một
# T cho cả ba mốc, HIGH theo mốc 24) trên holdout sinh bằng hạt giống `dbs-ml-v5`, đo đúng như trên validation
# (marks_common_v5.measure, gates), ghi kết quả rồi ghi file khóa trong CÙNG lần chạy. Chạy lần hai dừng ngay từ đầu.
# Từ chối mọi bộ dữ liệu đã dùng: holdout M6, M7, M9 (`dbs-ml-v4`), và tune của v1, v2, x1..x6.
#
# Biến môi trường:
#   DBS_M10_HOLDOUT   thư mục có h5/tune.csv (bản sao holdout.csv của split.mjs), h5-g24.csv, h5-g168.csv
#                     (export-features --ml-graph --as-of-hours 24 | 168 --rule-columns --reciprocal-column)
#   DBS_M9_MODELS     thư mục có hai mốc so sánh đóng băng lgbm-v1-20261202.json, lgbm-v2-20261203.json (gỡ khỏi backend ở
#                     da2f2f58; lấy bằng git show da2f2f58^:backend/src/modules/risk/ml/models/<id>.json)
#   DBS_M10_DEPLOYED  file JSON đang triển khai backend/src/modules/risk/ml/models/lgbm-v5-20261205-s20261206.json
#   DBS_M10_MODEL     file .txt LightGBM của model đã chọn
#   DBS_M10_OUT       thư mục ghi kết quả và file khóa
import hashlib
import json
import os
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np

from marks_common import MARKS, HIST, V2, sha256_file
from marks_common_v5 import gates, load, measure, report, to_score

MODEL_ID = "lgbm-v5-20261205-s20261206"
MODEL_TEXT_SHA256 = "220d441930d10989eff96bbea09aebdbc8ba14c15f24f7690c92cf1ac606a001"
TREES = 211
THRESHOLD = 0.0031014794324192227
HIGH = 0.9999798270803327

HOLDOUT = Path(os.environ["DBS_M10_HOLDOUT"])
MODELS_DIR = Path(os.environ["DBS_M9_MODELS"])
MODEL = Path(os.environ["DBS_M10_MODEL"])
DEPLOYED = Path(os.environ["DBS_M10_DEPLOYED"])
OUT_DIR = Path(os.environ["DBS_M10_OUT"])
LOCK = OUT_DIR / "holdout-m10-result.lock"

USED = {
    "c962f6abf64bc40afb41f5046a62dd70904fd4d95097885883f2fc861c33bc50": "holdout M6 (dbs-ml-v3, 15 cột)",
    "2ac314770f803c83c5f7415e4485b19ffdd69ec6d6a9feb57ad2c00e051f1c52": "holdout M7 (dbs-ml-v3, 20 cột)",
    "6165cd50e8b5487e635fc7d29bc5bb54f89f94ac775a354e661b68309046ceea": "holdout M9 (dbs-ml-v4)",
    "8998888ba15c2c2b2f72752f914bf5ed7ca2cd2f590604c274c66eae07158312": "tune dbs-ml-v1",
    "c6c8ad363b1cc7a0dae16fbbb253a9e6dcf2d35bf9f8e4e84bd360e542ecd501": "tune dbs-ml-v2",
    "903824b4fb1471d6fe246623415626f5d84d3014fcd1a64159f21957f17a2cd9": "tune dbs-ml-x1",
    "4d6acbc7b4eb4b20f52dd53c396ed6053dd0b9031df768b1f701e2b3fd9e6a89": "tune dbs-ml-x2",
    "e3976dd865b383dbd54b719a9a70553e53581deee1f70def4f43fa0440062a73": "tune dbs-ml-x3",
    "1f266ca3ace9e4f0ddd3f046eb7a7b6953f535f890b25b47620fcd5762b4628a": "tune dbs-ml-x4",
    "48e4ff7f73dfa9223c91dbe6d650ac97878e53c0b5c1acdae02caa83eab74761": "tune dbs-ml-x5",
    "5443c811c9d4d42542abb18ccc45716e2ec3aac7e4c45c784c1d3dc0fa83b62b": "tune dbs-ml-x6",
}

OUT_DIR.mkdir(parents=True, exist_ok=True)
if LOCK.exists():
    sys.exit(f"The M10 holdout was already run ({LOCK}). It runs once; the result is in {OUT_DIR}.")

input_sha = sha256_file(HOLDOUT / "h5" / "tune.csv")
if input_sha in USED:
    sys.exit(f"Refusing a dataset already used: {USED[input_sha]}.")
for name in ("h5-g24.csv", "h5-g168.csv"):
    meta = json.loads((HOLDOUT / f"{name}.meta.json").read_text(encoding="utf-8"))
    assert meta["inputSha256"] == input_sha, f"{name} was not exported from h5/tune.csv"

if sha256_file(MODEL) != MODEL_TEXT_SHA256:
    sys.exit("The model text is not the frozen model.")
assert DEPLOYED.name == f"{MODEL_ID}.json"
deployed = json.loads(DEPLOYED.read_text(encoding="utf-8"))["meta"]
assert deployed["trainedTextSha256"] == MODEL_TEXT_SHA256, "the deployed JSON is not this model"
assert {int(k): float(v) for k, v in deployed["thresholds"].items()} == {h: THRESHOLD for h in MARKS}, "thresholds changed"
assert float(deployed["highThreshold"]) == HIGH, "HIGH threshold changed"
booster = lgb.Booster(model_file=str(MODEL))
thr = {h: THRESHOLD for h in MARKS}

v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2

from marks_common_v5 import at_mark


def predict(frame, hours):
    return booster.predict(at_mark(frame, hours), num_iteration=TREES)


frame = load(HOLDOUT, HOLDOUT, "h5")
attrs = dict(frame.attrs)
block = measure(frame, predict, thr, HIGH, v1, v2)
block["gates"] = gates(block)
results = {"holdout": block}
report(results)

score0 = to_score(predict(frame, 0), THRESHOLD, HIGH)
out = {
    "modelId": MODEL_ID,
    "modelTextSha256": MODEL_TEXT_SHA256,
    "trees": TREES,
    "thresholds": {str(h): THRESHOLD for h in MARKS},
    "highThreshold": HIGH,
    "preRegistration": "ml/marks-experiment-v4.md#holdout-dbs-ml-v5-đăng-ký-chạy-bl-462",
    "scriptSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    "referenceSha256": {n: sha256_file(MODELS_DIR / f"{n}.json") for n in ("lgbm-v1-20261202", "lgbm-v2-20261203")},
    "holdoutSeed": "dbs-ml-v5",
    "holdoutInputSha256": input_sha,
    "tables": attrs,
    "rows": int(len(frame)),
    "scoreAtMark0": {"atLeast50": int((score0 >= 50).sum()), "atLeast80": int((score0 >= 80).sum())},
    "results": results,
}
(OUT_DIR / "holdout-m10.json").write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
LOCK.write_text(json.dumps({"inputSha256": input_sha, "modelTextSha256": MODEL_TEXT_SHA256}) + "\n", encoding="utf-8")
print("written", OUT_DIR / "holdout-m10.json", "and", LOCK)
