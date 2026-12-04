# Holdout một lần cho ML M9 (một model, mốc t=0, 24 giờ, 168 giờ). Thiết kế: ml/marks-experiment.md.
#
# Không huấn luyện gì. Chấm model và ba ngưỡng đã đóng băng bởi ml/train-marks.py trên holdout sinh
# bằng hạt giống mới `dbs-ml-v4`, đo đúng như trên validation (marks_common.measure), rồi ghi file khóa.
# Chạy lần hai dừng ngay từ đầu. Từ chối holdout đã dùng ở M6 và M7.
#
# Biến môi trường:
#   DBS_M9_HOLDOUT   thư mục có h/tune.csv (bản sao holdout.csv của split.mjs, đổi tên để dùng chung loader),
#                    h-g24.csv và h-g168.csv (export-features --ml-graph --as-of-hours 24 | 168)
#   DBS_M9_MODELS    thư mục chứa lgbm-v1-20261202.json và lgbm-v2-20261203.json
#   DBS_M9_MODEL     file .txt của model M9 (LightGBM), DBS_M9_MODEL_SHA256 hash của nó
#   DBS_M9_THRESHOLDS file ngưỡng .thresholds.json
#   DBS_M9_OUT       thư mục ghi kết quả và file khóa
import json
import os
import sys
from pathlib import Path

import lightgbm as lgb

from marks_common import HIST, MARKS, V2, at_mark, gates, load, measure, report, sha256_file

HOLDOUT = Path(os.environ["DBS_M9_HOLDOUT"])
MODELS_DIR = Path(os.environ["DBS_M9_MODELS"])
MODEL = Path(os.environ["DBS_M9_MODEL"])
EXPECTED_MODEL_SHA256 = os.environ["DBS_M9_MODEL_SHA256"].strip().lower()
THRESHOLDS = Path(os.environ["DBS_M9_THRESHOLDS"])
OUT_DIR = Path(os.environ["DBS_M9_OUT"])
LOCK = OUT_DIR / "holdout-m9-result.lock"

FORBIDDEN = {
    "c962f6abf64bc40afb41f5046a62dd70904fd4d95097885883f2fc861c33bc50": "M6 (dbs-ml-v3, 15 cột)",
    "2ac314770f803c83c5f7415e4485b19ffdd69ec6d6a9feb57ad2c00e051f1c52": "M7 (dbs-ml-v3, 20 cột)",
}

OUT_DIR.mkdir(parents=True, exist_ok=True)
if LOCK.exists():
    sys.exit(f"The M9 holdout was already run ({LOCK}). It runs once; the result is in {OUT_DIR}.")

for name in ("h-g24.csv", "h-g168.csv"):
    meta = json.loads((HOLDOUT / f"{name}.meta.json").read_text(encoding="utf-8"))
    if meta["inputSha256"] in FORBIDDEN:
        sys.exit(f"Refusing the holdout already used by {FORBIDDEN[meta['inputSha256']]}.")
input_sha = json.loads((HOLDOUT / "h-g24.csv.meta.json").read_text(encoding="utf-8"))["inputSha256"]
assert input_sha == json.loads((HOLDOUT / "h-g168.csv.meta.json").read_text(encoding="utf-8"))["inputSha256"]
assert sha256_file(HOLDOUT / "h" / "tune.csv") == input_sha, "tune.csv is not the file both tables came from"

model_sha = sha256_file(MODEL)
if model_sha != EXPECTED_MODEL_SHA256:
    sys.exit(f"Model hash {model_sha} is not the frozen model {EXPECTED_MODEL_SHA256}.")
booster = lgb.Booster(model_file=str(MODEL))
thr = {int(k): float(v) for k, v in json.loads(THRESHOLDS.read_text(encoding="utf-8")).items()}
assert sorted(thr) == list(MARKS)

v1 = json.loads((MODELS_DIR / "lgbm-v1-20261202.json").read_text(encoding="utf-8"))
v2 = json.loads((MODELS_DIR / "lgbm-v2-20261203.json").read_text(encoding="utf-8"))
assert v1["meta"]["featureNames"] == HIST and v2["meta"]["featureNames"] == V2

frame = load(HOLDOUT, "h")
attrs = dict(frame.attrs)


def predict(part, hours):
    return booster.predict(at_mark(part, hours))


results = {"holdout": measure(frame, predict, thr, v1, v2)}
results["holdout"]["gates"] = gates(results["holdout"])
report(results)

out = {
    "preRegistration": "ml/marks-experiment.md",
    "modelTextSha256": model_sha,
    "thresholds": {str(h): thr[h] for h in MARKS},
    "holdoutInputSha256": input_sha,
    "holdoutTables": attrs,
    "rows": len(frame),
    "results": results,
}
(OUT_DIR / "holdout-m9.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
LOCK.write_text("The M9 holdout was run once with the frozen model and thresholds. Do not run it again.\n", encoding="utf-8")
print("locked", LOCK)
