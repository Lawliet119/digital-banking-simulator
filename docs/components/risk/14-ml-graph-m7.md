# Mô hình ML 20 đặc trưng và chấm điểm trễ mốc 24 giờ (ML M7)

> **Lịch sử, đối chiếu 2026-12-07:** tài liệu này ghi lại một chặng của hành trình chấm điểm gian lận (sáu luật R1–R6, rồi model, rồi đồ thị). Từ [ADR-21](../../adr/0021-one-score.md) chỉ còn một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm; luật R1–R6, chạy bóng và các model cũ đã xóa khỏi mã. Số đo bên dưới giữ nguyên làm hồ sơ; thiết kế hiện hành ở [02-architecture](02-architecture.md).

> **Status:** Implemented (pipeline 20 đặc trưng, hỗ trợ model `featureVersion: 2` trong worker, xuất `--ml-graph`, notebook Colab `ml/train-m7.ipynb` và script `ml/holdout-m7.py`)

> **Cập nhật 2026-12-05 ([ADR-21](../../adr/0021-one-score.md)):** model `lgbm-v1/v2/v3`, khối `ml`/`delayedMl`, chế độ chạy bóng, `MlDelayedShadowScorer` và `--ml` của `export-features` đã bị xóa khỏi mã; chỉ còn một model `lgbm-v5-20261205-s20261206` (28 cột) và một điểm 0–100. Tài liệu này giữ lại làm lịch sử của chặng M7: tên file, bộ luật v4/v5 và số liệu bên dưới mô tả hệ thống lúc đó. Hiện hành: [15-delayed-ml-flags](15-delayed-ml-flags.md).

Chặng M7 nối 5 đặc trưng đồ thị (chặng G0–G5) vào lớp ML để khắc phục giới hạn của model v1 (`lgbm-v1-20261202`, 15 đặc trưng lịch sử — từng báo nhầm 156/156 `HN_FAMILY_LOOP` ở holdout M6, [ADR-19](../../adr/0019-ml-risk-scoring.md)).

## Hợp đồng 20 đặc trưng (`featureVersion: 2`)

Giữ nguyên 15 cột lịch sử (`ML_FEATURE_VERSION = 1`) cho chấm điểm tức thời mốc 0 (`risk_decisions`), đồng thời bổ sung bộ 20 cột (`ML_V2_FEATURE_VERSION = 2`) cho mốc 24 giờ (`delayed_risk_scores`):

- Cột 1–15: `ML_FEATURE_NAMES` (giữ nguyên thứ tự và định nghĩa của M2).
- Cột 16–20 (`ML_GRAPH_FEATURE_NAMES`):
  1. `cycle_length` — Độ dài chu trình dòng tiền quay lại người gửi
  2. `parallel_mule_count` — Số tài khoản trung gian gom tiền song song
  3. `dwell_time_min` — Thời gian tiền lưu tại tài khoản nhận (phút)
  4. `forwarded_amount_match` — Tài khoản nhận chuyển tiếp số tiền tương đương (±1%)
  5. `receiver_onward_reach_7d` — Số tài khoản đích tiếp theo từ người nhận trong 7 ngày

Tất cả 20 tên cột đều được kiểm tự động trong `ml-features.spec.ts` để bảo đảm không chứa dữ liệu định danh cá nhân.

## Thành phần kỹ thuật

| Thành phần | Đường dẫn | Vai trò |
|---|---|---|
| Hợp đồng v1 & v2 | `backend/src/modules/risk/ml/ml-features.ts` | Định nghĩa `ML_V2_FEATURE_NAMES`, `ML_FEATURE_SETS`, `combineMlWithGraphFeatures`, `mlV2FeatureVector` |
| Bộ duyệt cây & giải thích | `tree-model.ts`, `explain.ts` | Hỗ trợ cả `featureVersion: 1` (15 cột) và `featureVersion: 2` (20 cột); tự kiểm `feature_names`, `max_feature_idx`, `split_feature` và trả nhãn tiếng Việt |
| Cấu hình bộ luật | `config/rule-set.ts`, `risk-config-validation.ts` | Thêm khối tùy chọn `delayedMl` (`shadow`, `modelId`, `threshold`) tách biệt khỏi `ml` mốc 0. Bộ luật v4 đặt `shadow: true`; từ v5 `shadow: false`, model mở cờ thật ([15-delayed-ml-flags.md](15-delayed-ml-flags.md)) |
| Chấm điểm trễ 24 giờ | `ml/ml-delayed-scorer.ts`, `risk-worker.module.ts` | `MlDelayedShadowScorer` nối vào `DelayedGraphScoringService` (G5) qua token `DELAYED_ML_SCORER`, kiểm `featureVersion === 2`, ghi bóng vào `delayed_risk_scores` |
| Xuất bảng huấn luyện 20 cột | `ml/export-ml-graph-features.ts`, `scripts/export-features.ts` | Cờ `--ml-graph [--as-of-hours 0\|24] [--graph-features <features.csv>]`; không rò tương lai vượt `occurred_at + asOfHours` |
| Huấn luyện & holdout mới | `ml/train-m7.ipynb`, `ml/holdout-m7.py`, `ml/README.md` | So sánh trực tiếp 15 cột vs 20 cột trên cùng tập khách, xuất `lgbm-v2-*.json` (< 2 MB); `holdout-m7.py` khóa một lần và từ chối hash holdout M6 |

## Kiểm thử

- **Unit (`unit`):** `ml-features.spec.ts` (`TC-M7-01`), `tree-model.spec.ts` (`TC-M7-10`..`TC-M7-12`, đối chiếu khớp xác suất Python ↔ TypeScript trên toàn bộ 1.000 dòng `lgbm-v2-20261203.golden.csv`), `ml-delayed-scorer.spec.ts`, `ml-shadow-migrations.spec.ts` (`TC-M7-50`..`TC-M7-52`), `export-ml-graph-features.spec.ts` (`TC-M7-20`..`TC-M7-22`).
- **Tích hợp thật (`e2e` trên CI):** `TC-M7-01` trong `backend/test/services/graph-g5-online.services-spec.ts` nạp model `featureVersion: 2` thật qua `TreeModel.fromDump` + `MlDelayedShadowScorer` + `DelayedGraphScoringService` trên PostgreSQL 17 + Neo4j 5.26, xác minh phân biệt `LAYERING_CYCLE` (gắn cờ bóng, đặc trưng hàng đầu `cycle_length`) và `HN_FAMILY_LOOP` (không gắn cờ).

## Kết quả huấn luyện thật `lgbm-v2-20261203` (2026-12-03)

- **Artifact đóng gói:** `backend/src/modules/risk/ml/models/lgbm-v2-20261203.json` (`1.737.615 B`, SHA-256 `bea99ad4ed637a1cb1b87139eca5d30abda20188dbed31383aae7060ec5c823d`, ngưỡng đóng băng `0.10508542398757115` từ 2026-12-04; ngưỡng cũ `0.006686610204244068` còn trong bộ luật v4), golden đối chiếu `testdata/lgbm-v2-20261203.golden.csv`, bằng chứng đầy đủ tại `docs/components/risk/evidence/ml-metrics-lgbm-v2-20261203.json` và `ml-shap-lgbm-v2-20261203.png`.
- **Bộ luật v4 (`1795000030000-AddRuleSetDelayedMlV2.ts`):** bật `delayedMl` ở chế độ bóng (`shadow: true`) song song với `ml` mốc 0 (`lgbm-v1-20261202`); không thay đổi trọng số luật R1–R6 và không tự tạo cờ gian lận.

| Tập đánh giá | Số dòng | PR-AUC | Recall (luật + model) | Recall luật v4 | Cờ / 1.000 GD | Báo nhầm `HN_FAMILY_LOOP` |
|---|---:|---:|---:|---:|---:|---:|
| Validation (15 cột, so sánh) | 493.631 | 99,10% | 99,96% | 44,49% | 20,76 | 38 / 114 (33,3%) |
| **Validation (20 cột có đồ thị)** | 493.631 | **99,55%** | **100,00%** | 44,49% | 20,76 | 37 / 114 (32,5%) |
| **Tập hạt giống khác (`ml-v2-tune`, 20 cột)** | 1.647.393 | **99,74%** | **99,99%** | 38,83% | 20,19 | 92 / 374 (24,6%) |

### Siết ngưỡng và holdout một lần (2026-12-04)

Ngưỡng cũ cho 20,19–20,76 cờ trên 1.000 GD, vượt trần 20, và báo nhầm 92/374 `HN_FAMILY_LOOP` ở hạt giống khác. Cây giữ nguyên; chỉ chọn lại ngưỡng bằng `ml/tune-threshold-m7.py` trên **phần validation** của hạt giống `dbs-ml-v1` (chia theo khách bằng `isTrainCustomer`), ngưỡng thấp nhất để cờ gộp còn ≤ 15 trên 1.000 GD: **`0.10508542398757115`** (14,997 cờ/1.000; recall 99,92%; 35 `HN_FAMILY_LOOP` trên validation). Đo chéo trên `ml-v2-tune`: 14,35 cờ/1.000, recall 99,93%, 86/374 `HN_FAMILY_LOOP`.

Holdout mới: `split.mjs --seed dbs-ml-v3 --customers 50000 --days 90 --structured`, xuất 20 đặc trưng `--ml-graph --as-of-hours 24` (713.256 dòng, `inputSha256` `2ac314770f803c83c5f7415e4485b19ffdd69ec6d6a9feb57ad2c00e051f1c52`). `ml/holdout-m7.py` chạy **một lần** với model đã đóng băng; file khóa chặn lần hai. Bằng chứng: `evidence/ml-holdout-lgbm-v2-20261203.json`.

| Điều kiện | Kết quả | |
|---|---|---|
| Recall tổng hơn luật v4 ≥ 10 điểm, KTC 95% > 0 | +60,92 điểm, [+53,05; +67,81] | đạt |
| Recall trong phạm vi không thấp hơn luật v4 | 99,51% so với 78,06% | đạt |
| Cờ trên 1.000 GD ≤ 20 | 15,14 | đạt |

Recall tổng 99,76%, precision 65,52%, PR-AUC 99,34%. `HN_FAMILY_LOOP`: 37/162 báo nhầm (22,8%). Dữ liệu tổng hợp tách sạch, nên số cao không chứng minh model tốt ngoài đời thật. Quyết định: **GO** cho gắn cờ sau giao dịch ở mốc 24 giờ (xem [15-delayed-ml-flags.md](15-delayed-ml-flags.md)). Bộ luật v5 (`1795000032000-AddRuleSetDelayedMlLive.ts`) bật `delayedMl.shadow: false` với ngưỡng này.

## Cập nhật 2026-12-05: ML M9 thay model v2 bằng một model ba mốc

`lgbm-v2-20261203` (20 đặc trưng, một mốc 24 giờ) được thay bằng `lgbm-v3-20261204` (21 đặc trưng, thêm `as_of_hours`) chấm ở t=0, 24 giờ và 168 giờ, trong bộ luật v6. Kết quả holdout `dbs-ml-v4`, thiết kế và vòng đời hồ sơ: [ADR-20](../../adr/0020-one-model-three-marks.md). Số liệu của v2 ở trên giữ nguyên làm lịch sử.
