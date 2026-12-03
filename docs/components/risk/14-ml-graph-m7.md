# Mô hình ML 20 đặc trưng và chấm điểm trễ mốc 24 giờ (ML M7)

> **Status:** Implemented (pipeline 20 đặc trưng, hỗ trợ model `featureVersion: 2` trong worker, xuất `--ml-graph`, notebook Colab `ml/train-m7.ipynb` và script `ml/holdout-m7.py`)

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
| Cấu hình bộ luật | `config/rule-set.ts`, `risk-config-validation.ts` | Thêm khối tùy chọn `delayedMl` (chế độ bóng `shadow: true`, `modelId`, `threshold`) tách biệt khỏi `ml` mốc 0 |
| Chấm điểm trễ 24 giờ | `ml/ml-delayed-scorer.ts`, `risk-worker.module.ts` | `MlDelayedShadowScorer` nối vào `DelayedGraphScoringService` (G5) qua token `DELAYED_ML_SCORER`, kiểm `featureVersion === 2`, ghi bóng vào `delayed_risk_scores` |
| Xuất bảng huấn luyện 20 cột | `ml/export-ml-graph-features.ts`, `scripts/export-features.ts` | Cờ `--ml-graph [--as-of-hours 0\|24] [--graph-features <features.csv>]`; không rò tương lai vượt `occurred_at + asOfHours` |
| Huấn luyện & holdout mới | `ml/train-m7.ipynb`, `ml/holdout-m7.py`, `ml/README.md` | So sánh trực tiếp 15 cột vs 20 cột trên cùng tập khách, xuất `lgbm-v2-*.json` (< 2 MB); `holdout-m7.py` khóa một lần và từ chối hash holdout M6 |

## Kiểm thử

- **Unit (`unit`):** `ml-features.spec.ts` (`TC-M7-01`), `tree-model.spec.ts` (`TC-M7-10`, `TC-M7-11`), `ml-delayed-scorer.spec.ts`, `export-ml-graph-features.spec.ts` (`TC-M7-20`..`TC-M7-22`, bao gồm kiểm 0 rò tương lai và khớp từng byte giữa chế độ `GraphIndex` với chế độ ghép `--graph-features`).
- **Tích hợp thật (`e2e` trên CI):** `TC-M7-01` trong `backend/test/services/graph-g5-online.services-spec.ts` nạp model `featureVersion: 2` thật qua `TreeModel.fromDump` + `MlDelayedShadowScorer` + `DelayedGraphScoringService` trên PostgreSQL 17 + Neo4j 5.26, xác minh phân biệt `LAYERING_CYCLE` (gắn cờ bóng, đặc trưng hàng đầu `cycle_length`) và `HN_FAMILY_LOOP` (không gắn cờ).
