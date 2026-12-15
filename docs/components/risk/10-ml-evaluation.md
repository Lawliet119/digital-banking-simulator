# Đánh giá model ML `lgbm-v1-20261202` (ML M3)

> **Lịch sử, đối chiếu 2026-12-07:** tài liệu này ghi lại một chặng của hành trình chấm điểm gian lận (sáu luật R1–R6, rồi model, rồi đồ thị). Từ [ADR-21](../../adr/0021-one-score.md) chỉ còn một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm; luật R1–R6, chạy bóng và các model cũ đã xóa khỏi mã. Số đo bên dưới giữ nguyên làm hồ sơ; thiết kế hiện hành ở [02-architecture](02-architecture.md).

> **Status:** Implemented (đo trên validation, bộ hạt giống khác và holdout, holdout chạy một lần ngày 2026-12-03) · **Chặng:** M3 của kế hoạch ML · **Ngày chạy:** 2026-12-02 trên Google Colab · **Phán quyết cổng (mục 2 của kế hoạch): NO-GO** (xác nhận trên holdout, xem [ADR-19](../../adr/0019-ml-risk-scoring.md)) vì tiêu chí số cờ không đạt trên validation. Model giữ chạy bóng.

Model chỉ **gắn cờ** sau khi sổ cái đã ghi, không bao giờ chặn giao dịch. Dữ liệu hoàn toàn tổng hợp, sinh từ bộ sinh của dự án ([03-ml-dataset](../fraud-dataset/03-ml-dataset.md)); không có dữ liệu ngoài. Quy trình huấn luyện nằm ở [`ml/README.md`](../../../ml/README.md) và `ml/train.ipynb` *(đã lưu lịch sử git)*.

## Kết luận ngắn

| Tiêu chí của cổng (đo ở notebook) | Ngưỡng | Validation | Kết quả |
|---|---|---|---|
| Recall tổng so với luật v4 | cao hơn ≥ 10 điểm phần trăm, khoảng tin cậy 95% không chứa 0 | **+55,5** điểm, khoảng tin cậy [+42,0; +66,5] | đạt |
| Recall trong phạm vi luật | không thấp hơn luật v4 | 99,96% so với 82,40% | đạt |
| Số cờ (luật cộng model) | ≤ 20 trên 1.000 giao dịch | **20,57** | **không đạt** |

Tiêu chí số cờ chỉ vượt 0,57 trên 1.000 (khoảng 279 cờ trên 493.631 giao dịch: 10.152 cờ so với ngân sách 9.873), nhưng ngưỡng của cổng là cứng. Theo kế hoạch, không qua cổng thì giữ chạy bóng và ghi NO-GO, và đây là kết quả chấp nhận được. Ngưỡng của model **không** được chỉnh lại sau khi nhìn số validation. Các tiêu chí còn lại (độ trễ, giải thích, danh sách đặc trưng cấm) đo ở M4 và M2.

**Điều cần đọc trước khi tin các con số:** recall gần như tuyệt đối ở mức 2% số giao dịch bị gắn cờ cho thấy các kịch bản gian lận của bộ sinh **tách quá sạch** theo 15 đặc trưng (kế hoạch đã nêu giới hạn này, BL-173). Đây không phải bằng chứng model sẽ tốt trên giao dịch thật. Xem mục «Giới hạn».

## Dữ liệu và cách chia

| | Giá trị |
|---|---|
| Bảng chính | `ml-v1-tune-features.csv` (hạt giống `dbs-ml-v1`), 1.643.091 dòng, sha256 `cb7c6b99099af3892ad4cc581cdd8d6b18581f016f617f352c6aa36f980d2fb2` (CSV đầu vào `8998888b…8312`) |
| Bộ hạt giống khác | `ml-v2-tune-features.csv` (`dbs-ml-v2`), 1.647.393 dòng, sha256 `3f2ff4cf89cbf1160bf6306a89a17e9f597d753b8d5822fac8a5f46bbe18f8a4` (CSV đầu vào `c6c8ad36…d501`); chưa từng dùng để huấn luyện |
| Chia | theo khách gửi, đúng công thức của `isTrainCustomer`, hạt giống `dbs-ml-v1`; ô kiểm năm khách mẫu khớp với hàm TypeScript |
| Train | 1.149.460 dòng, 21.780 khách |
| Validation | 493.631 dòng, 9.300 khách, 5.156 giao dịch gian lận (2.557 thuộc năm kịch bản trong phạm vi luật) |
| Dừng sớm | theo PR-AUC trên 20% số khách của **train**; validation không dùng để dừng sớm |

Model chỉ nhận đúng 15 cột `ML_FEATURE_NAMES`; bỏ `tx_id`, `from_customer`, `scenario`, `rule_v4_score`, `rule_v4_flag`, `is_laundering`.

## Model

| | |
|---|---|
| Thuật toán | LightGBM `binary`, `num_leaves` 31, `learning_rate` 0,05, `min_data_in_leaf` 100, `feature_fraction` 0,9, `bagging_fraction` 0,8, `lambda_l2` 1, `scale_pos_weight` ≈ 99,34, hạt giống 20261202, `deterministic` |
| Số cây | **178**. Dừng sớm tốt nhất ở cây 252, nhưng `dump_model` vượt 2 MB nên cắt còn 178 để dưới trần (`model.json` 1.995.141 byte). Mọi số đo dưới đây là của model đã cắt; ảnh hưởng của việc cắt chưa đo riêng |
| Ngưỡng | **0,005394810875904343**, chọn trên train: ngưỡng thấp nhất để cờ gộp ≤ 20 trên 1.000 (kế hoạch viết «lớn nhất … và recall cao nhất», hai vế chỉ nhất quán với cách đọc này) |
| Cờ gộp | luật v4 **hoặc** `xác suất ≥ ngưỡng`; model chỉ thêm cờ, không bỏ cờ của luật |
| Môi trường | Colab: Python 3.13.18, LightGBM 4.6.0, SHAP 0.54.1, numpy 2.4.6, pandas 2.2.3 |

Ngưỡng rất thấp vì `scale_pos_weight` ≈ 99 làm xác suất lệch xa so với tần suất thật; **xác suất của model không phải xác suất gian lận đã hiệu chỉnh** và không nên hiển thị như vậy cho nhân viên.

## Số đo trên validation (đo một lần)

| | Cờ | Cờ / 1.000 | Recall | Recall trong phạm vi | Precision |
|---|---:|---:|---:|---:|---:|
| Luật v4 | 3.136 | 6,35 | 44,49% | 82,40% | 73,15% |
| Model đơn lẻ | 9.387 | 19,02 | 99,94% | 99,88% | 54,90% |
| **Luật + model** | **10.152** | **20,57** | **99,98%** | **99,96%** | **50,78%** |
| Luật + hồi quy logistic (mốc) | 10.324 | 20,91 | 93,46% | 92,49% | 46,68% |

PR-AUC của LightGBM là 0,9940, của hồi quy logistic 0,5671. Chênh recall (luật + model trừ luật), bootstrap theo khách 2.000 lần: tổng **+55,49** điểm, khoảng tin cậy 95% [+42,03; +66,51]; trong phạm vi **+17,56**, [+10,53; +25,48].

Vì sao vượt ngân sách cờ: trên train, cờ gộp đúng 19,99 trên 1.000 (22.976 cờ); luật một mình gắn 5,2 trên 1.000 ở train nhưng 6,35 ở validation, do khác nhau theo nhóm khách. Số cờ model **thêm** ngoài cờ của luật gần như không đổi (khoảng 14,8 trên 1.000 ở train, 14,2 ở validation, tính bằng cờ gộp trừ cờ luật). Chênh nằm ở phía luật, tức dao động giữa nhóm khách, không phải lỗi của notebook.

### Theo từng kịch bản (validation, recall)

| Kịch bản | Số dòng | Luật v4 | Model đơn lẻ | Luật + model |
|---|---:|---:|---:|---:|
| ATO_DRAIN | 546 | 66,7% | 100% | 100% |
| BUST_OUT | 467 | 100% | 100% | 100% |
| MULE_FANOUT | 372 | 66,7% | 100% | 100% |
| ROUND_TRIP | 746 | 99,7% | 99,6% | 99,9% |
| VELOCITY_BURST | 426 | 66,7% | 100% | 100% |
| SMURF_GATHER | 462 | 40,5% | 100% | 100% |
| FAN_IN | 437 | 0% | 100% | 100% |
| LAYERING_CYCLE | 410 | 0% | 100% | 100% |
| PASS_THROUGH | 436 | 0% | 100% | 100% |
| SLOW_DRIP | 392 | 0% | 100% | 100% |
| STRUCTURING | 462 | 0% | 100% | 100% |

Năm dòng đầu là năm kịch bản luật nhắm tới. Luật không bắt được năm kịch bản cuối (và chỉ bắt 40,5% `SMURF_GATHER`), model bắt hết.

### Hard negative (giao dịch hợp lệ giống gian lận)

| Hard negative | Dòng (validation) | Luật gắn cờ | Luật + model gắn cờ |
|---|---:|---:|---:|
| `HN_FAMILY_LOOP` | 114 | 0 | **114 (100%)** |
| `HN_BORROW_REPAY` | 1 | 1 | 1 |
| `HN_NEW_SALARY` | 1 | 0 | 1 |

Trên bộ hạt giống khác, `HN_FAMILY_LOOP` bị gắn cờ 374/374. Mười lăm đặc trưng lịch sử không nhìn thấy hình dạng chuỗi chuyển, nên model không phân biệt được gia đình chuyển qua lại với vòng tiền `LAYERING_CYCLE`. Luật không bị lỗi này vì không đụng tới nhóm đó. Đây chính là chỗ kế hoạch dự kiến lớp đồ thị (M7) bổ sung.

## Bộ hạt giống khác (`dbs-ml-v2`)

Cùng model, cùng ngưỡng, cả 1.647.393 dòng, 16.395 giao dịch gian lận, 31.100 khách.

| | Cờ / 1.000 | Recall | Recall trong phạm vi | Precision |
|---|---:|---:|---:|---:|
| Luật v4 | 5,52 | 38,83% | 78,10% | 70,06% |
| Luật + model | **20,07** | 99,96% | 99,93% | 49,57% |

Chênh recall tổng +61,13 điểm, khoảng tin cậy [+53,44; +67,90]; trong phạm vi +21,83, [+15,84; +29,81]. PR-AUC 0,9960. Số cờ vẫn nhỉnh hơn 20 một chút (20,07), cùng chiều với validation.

## SHAP

Độ quan trọng trung bình |SHAP| trên 20.000 dòng validation (đơn vị log-odds), 15 đặc trưng; năm đặc trưng đầu: `in_out_ratio` 0,905, `unique_recipients_24h` 0,440, `time_delta_seconds` 0,433, `amount_diff` 0,324, `unique_senders_to_account_24h` 0,244. Thấp nhất là `amount_log` 0,007. Biểu đồ: `ml-shap-importance-lgbm-v1-20261202.png` *(đã lưu lịch sử git)*. Số đầy đủ: `ml-metrics-lgbm-v1-20261202.json` *(đã lưu lịch sử git)*.

## Giới hạn

1. **Dữ liệu tổng hợp tách sạch.** Recall 99,98% ở 2% số cờ, và 100% ở các kịch bản mà luật không nhắm tới (kể cả những kịch bản có hình dạng khó), cho thấy bộ sinh để lại dấu hiệu riêng trong 15 đặc trưng. Chưa kiểm được dấu hiệu nào là đặc điểm thật của gian lận và dấu hiệu nào chỉ là đặc điểm của bộ sinh (ví dụ `in_out_ratio` đóng góp nhiều nhất). Không suy ra hiệu quả trên giao dịch thật.
2. **`HN_FAMILY_LOOP` bị gắn cờ hết** (114/114 và 374/374), trong khi luật gắn 0. Model thêm chính loại cờ sai mà M1 thiết kế để thử.
3. **Số cờ vượt ngưỡng cổng** (20,57 trên validation, 20,07 trên bộ hạt giống khác).
4. **Cắt cây** từ 252 xuống 178 để dưới 2 MB; chưa đo tác động riêng.
5. **Xác suất không hiệu chỉnh** (xem mục «Model»).
6. Chạy lại notebook ra cùng số chưa được kiểm trên Colab (đã đặt `deterministic` và hạt giống cố định; bản thử cục bộ dùng LightGBM 4.7.0, khác bản Colab 4.6.0).
7. Holdout **chưa mở**; chỉ mở đúng một lần ở M6, với model và ngưỡng đã đóng băng như trên.

## Các file

| File | Vị trí |
|---|---|
| Model | `backend/src/modules/risk/ml/models/lgbm-v1-20261202.json` (sha256 `d25654cb64d12b482fcbc10bac38fae7ccab47fc11c58b71af52efc6b109b264`) |
| Dữ liệu đối chiếu cho unit test M4 | `backend/src/modules/risk/ml/testdata/lgbm-v1-20261202.golden.csv` (1.000 dòng validation: 400 gian lận và 600 ngẫu nhiên, kèm xác suất và ba đặc trưng đóng góp lớn nhất theo TreeSHAP) |
| Số đo | `docs/components/risk/evidence/ml-metrics-lgbm-v1-20261202.json` |
