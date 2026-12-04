# ADR-19: Model ML chấm điểm giao dịch: NO-GO, giữ chạy bóng

| | |
|---|---|
| Trạng thái | Accepted (quyết định: **NO-GO**, model giữ chế độ bóng) |
| Ngày | 2026-12-03 |
| Người viết | Dev |
| Người duyệt | Techlead |
| Quan hệ | Hiện thực hóa phần «model tự train» mà [ADR-16](0016-rules-only-scoring.md) để ngỏ; sáu luật R1–R6 giữ nguyên |
| Liên quan | UC-9/10/12, BR-13, [ADR-16](0016-rules-only-scoring.md), [10-ml-features](../components/risk/10-ml-features.md), [10-ml-evaluation](../components/risk/10-ml-evaluation.md), [11-ml-shadow](../components/risk/11-ml-shadow.md) |

## Bối cảnh

ADR-16 bỏ API AI bên ngoài và để ngỏ một model tự train chạy trong hệ thống. Kế hoạch ML (2026-12-02) dựng nó theo bảy chặng: luật v4 làm bộ luật version 2 (M0), dữ liệu huấn luyện từ bộ sinh của dự án (M1), mười lăm đặc trưng lịch sử viết một lần với hai cài đặt (M2), huấn luyện trên Colab (M3), chấm điểm trong worker ở chế độ bóng (M4), nhân viên xem kết quả (M5), rồi holdout đúng một lần để quyết định (M6).

Ràng buộc đã chốt từ đầu: dữ liệu chỉ từ bộ sinh của dự án (không có dữ liệu ngoài); không có dịch vụ Python trong hệ thống (Python chỉ để huấn luyện); model chạy **sau** khi sổ cái đã ghi và chỉ **gắn cờ**, không bao giờ chặn giao dịch; chạy bóng trước; NO-GO là kết quả chấp nhận được.

**Cổng bật model** (kế hoạch mục 2). Model chỉ được góp điểm vào cờ khi qua tất cả điều kiện trên validation rồi xác nhận một lần trên holdout:

1. Recall tổng cao hơn luật v4 ít nhất 10 điểm phần trăm, khoảng tin cậy 95% của chênh lệch (bootstrap theo khách, 2.000 lần) không chứa 0.
2. Recall trong phạm vi luật không thấp hơn luật v4.
3. Luật cộng model gắn không quá 20 cờ trên 1.000 giao dịch.
4. Độ trễ: suy luận dưới 5 ms; giao dịch đến quyết định p95 dưới 5 giây.
5. Mỗi điểm model có ba đặc trưng giải thích.
6. Không dùng giới tính, ngày sinh, nơi thường trú, số CCCD, số điện thoại làm đặc trưng.

## Phương án

| | Mô tả | Đánh giá |
|---|---|---|
| A | Chỉ sáu luật | Đơn giản, nhưng luật v4 chỉ bắt 39,05% gian lận trên holdout; năm trong mười một kịch bản gian lận luật không bắt được gì (`FAN_IN`, `LAYERING_CYCLE`, `PASS_THROUGH`, `SLOW_DRIP`, `STRUCTURING`) |
| B | Luật cộng model, model góp điểm vào cờ ngay | Recall cao nhất, nhưng cổng số cờ không đạt và model gắn cờ cả `HN_FAMILY_LOOP` |
| C | Luật cộng model, model chạy bóng; quyết định góp điểm sau | Giữ cờ như cũ, thu số liệu thật từ worker, không rủi ro cho nhân viên review |

## Quyết định

**Chọn C: NO-GO. Model `lgbm-v1-20261202` giữ chế độ bóng; không góp điểm vào cờ.**

Lý do: tiêu chí số cờ của cổng không đạt trên cả ba lần đo, và ngưỡng đó là điều kiện cứng của cổng, không phải mục tiêu mềm.

| Lần đo | Luật cộng model, cờ trên 1.000 | Ngưỡng của cổng |
|---|---:|---:|
| Validation (3 chặng M3) | 20,57 | 20 |
| Bộ hạt giống khác (`dbs-ml-v2`) | 20,07 | 20 |
| **Holdout (một lần)** | **21,39** | 20 |

Trên holdout, vượt 1,39 cờ trên 1.000 giao dịch (khoảng 959 cờ trên 692.104). Ngưỡng của model (0,005394810875904343) đã chọn trên tập train và **không chỉnh lại sau khi xem validation hay holdout**: chỉnh để vừa ngân sách cờ trên chính tập holdout sẽ làm holdout hết là holdout.

Các điều kiện còn lại, đo ở chỗ đo được:

| Tiêu chí | Holdout | Kết quả |
|---|---|---|
| Recall tổng hơn luật v4 ≥ 10 điểm, khoảng tin cậy không chứa 0 | +60,77 điểm, [+52,85; +67,81] | đạt |
| Recall trong phạm vi không thấp hơn luật | 99,68% so với 78,13% | đạt |
| Số cờ luật cộng model ≤ 20 trên 1.000 | **21,39** | **không đạt** |
| Suy luận dưới 5 ms | khoảng 37 µs mỗi dòng (đo cục bộ ở M4) | đạt |
| Giao dịch đến quyết định p95 dưới 5 giây | chưa đo trên AWS | chưa kiểm |
| Ba đặc trưng giải thích | có; đặc trưng đầu khớp SHAP 84,0%, dưới mục tiêu 90% | có, đã ghi số thật |
| Không dùng đặc trưng cấm | test danh sách cấm ở M2 | đạt |

## Số holdout

Holdout: 692.104 giao dịch, 6.893 gian lận (3.128 thuộc năm kịch bản trong phạm vi luật), 13.263 khách gửi. Sinh bằng `dbs-ml-v1`, tách theo khách khỏi tập tune, nằm ngoài repo, và **không được mở trước lần chạy này**.

| | Cờ | Cờ trên 1.000 | Recall | Recall trong phạm vi | Precision |
|---|---:|---:|---:|---:|---:|
| Luật v4 | 3.835 | 5,54 | 39,05% | 78,13% | 70,20% |
| Model đơn lẻ | 13.760 | 19,88 | 99,81% | 99,65% | 50,00% |
| **Luật + model** | **14.801** | **21,39** | **99,83%** | **99,68%** | **46,49%** |

PR-AUC 0,9855. Chênh recall (luật + model trừ luật), bootstrap theo khách: tổng +60,77 điểm [+52,85; +67,81]; trong phạm vi +21,55 điểm [+15,51; +29,71].

Số holdout cùng chiều và cùng cỡ với validation (recall tổng +55,49, trong phạm vi +17,56, cờ 20,57), nên quyết định không phụ thuộc vào việc chọn tập nào.

Theo kịch bản (recall luật + model): cả mười một kịch bản gian lận đều từ 99,20% (`VELOCITY_BURST`) đến 100%; bảy kịch bản đạt đúng 100%. Năm kịch bản mà luật bắt được 0% (`FAN_IN`, `LAYERING_CYCLE`, `PASS_THROUGH`, `SLOW_DRIP`, `STRUCTURING`) model bắt 99,68% đến 100%; `SMURF_GATHER` luật bắt 38,8%, luật + model 100%.

## Hệ quả

**Giữ nguyên:** cờ vẫn do sáu luật; `fraud_flags.score = risk_decisions.rule_score`; trigger bất biến không đổi; bộ luật version 3 chạy bóng. Không có migration nào ở chặng này.

**Cần hiểu trước khi dựa vào các con số:**

1. **Dữ liệu tổng hợp tách quá sạch.** Recall 99,8% ở khoảng 2% số cờ, và gần 100% ở các kịch bản luật không nhắm tới, cho thấy bộ sinh để lại dấu hiệu riêng trong mười lăm đặc trưng. Kế hoạch đã nêu giới hạn này (BL-173). Số holdout đo khả năng **khái quát trong cùng bộ sinh** (khách khác, cùng cách sinh), **không** đo hiệu quả trên giao dịch thật.
2. **`HN_FAMILY_LOOP` bị gắn cờ hết** (156 trên 156 ở holdout; 114 trên 114 ở validation; 374 trên 374 ở bộ hạt giống khác), trong khi luật gắn 0. Mười lăm đặc trưng lịch sử không thấy hình dạng chuỗi chuyển, nên model không phân biệt được gia đình chuyển qua lại với vòng tiền. Đây là lỗi **loại** chứ không phải lỗi số lượng: tăng dữ liệu không sửa được, và nó là lý do chính của lớp đồ thị (đặc trưng 16 đến 20, M7).
3. **Xác suất không hiệu chỉnh.** `scale_pos_weight` ≈ 99 kéo ngưỡng xuống 0,54%. Không dùng `probability` như «khả năng gian lận» ở bất kỳ màn hình nào.
4. **Cắt cây** từ 252 xuống 178 để `model.json` dưới 2 MB; chưa đo tác động riêng.
5. **Chưa đo trên AWS:** tiêu chí «giao dịch đến quyết định p95 dưới 5 giây» và chi phí đọc đặc trưng cho người nhận bận (không phải quỹ) chưa kiểm. Hai điều này phải đo trước khi bật góp điểm.

**Việc để mở, theo thứ tự:**

- Thu số liệu chạy bóng thật từ worker (`risk_ml_shadow_would_flag_total`, `risk_ml_inference_ms`, `risk_ml_error_total`) khi hệ thống chạy.
- Lớp đồ thị (Neo4j) và đặc trưng 16 đến 20 (M7) để xử lý `HN_FAMILY_LOOP`; model mới phải qua cổng này lại, **với holdout mới** (holdout này đã dùng).
- Nếu sau này cân nhắc lại góp điểm: cần ADR mới, migration bộ luật `shadow: false`, và **sửa trigger bất biến** `fraud_flags.score = rule_score` thành `rule_score + ml_score` (thêm cột `ml_score`), cập nhật `invariants.sql` và test bất biến. Chưa làm gì trong số này.

## Bổ sung 2026-12-04: model mốc 24 giờ mở cờ sau giao dịch

Model đồ thị `lgbm-v2-20261203` qua holdout mới một lần (GO, xem `docs/components/risk/14-ml-graph-m7.md`). Quyết định NO-GO ở trên chỉ nói về model mốc 0 và vẫn đúng. Với mốc 24 giờ, Rule Set v5 cho model mở cờ sau giao dịch (`fraud_flags.source = 'DELAYED_ML_V2'`, mức `MEDIUM`, không có luật trúng) và không tạo cờ thứ hai khi luật đã gắn cờ. Điểm của cờ vẫn bằng `rule_score`, nên không phải sửa bất biến `fraud_flags.score = rule_score`; hai trigger đọc luật trúng và mức theo ngưỡng chỉ còn xét cờ `RULES`. Chi tiết: `docs/components/risk/15-delayed-ml-flags.md`.

## Cách đã chạy holdout

Một lần, đúng quy trình của kế hoạch: bảng đặc trưng xuất bằng đúng lệnh của M2 (`export-features --ml`, đã khớp `inputSha256` của manifest); model, ngưỡng và bộ luật kiểm hash trước khi chấm điểm (`ml/holdout.py`); model chấm bằng bộ duyệt cây viết lại bằng Python **giống hệt** `tree-model.ts` (đã kiểm khớp LightGBM tới 1,1e-16 trên 1.000 dòng và tái tạo đúng số validation của M3 trước khi chạm holdout); file khóa được ghi để chạy lần hai dừng ngay. Số holdout nằm ngoài repo; chỉ số tổng hợp ở trên được ghi lại ở đây.
