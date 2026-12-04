# Thí nghiệm một model cho cả hai mốc (ML M8)

Đăng ký trước: 2026-12-04, **trước khi huấn luyện**. Sau khi có số, file này không được sửa phần tiêu chí; kết quả ghi ở mục cuối.

## Câu hỏi

Một model duy nhất, chấm ở t=0 rồi chấm lại ở t+24h khi có thêm dữ liệu, có thay được hai model hiện tại không?

- `lgbm-v1-20261202`: 15 đặc trưng, mốc 0, chạy bóng (NO-GO, ADR-19).
- `lgbm-v2-20261203`: 20 đặc trưng, mốc 24 giờ, mở cờ (GO, `14-ml-graph-m7.md`).

## Thiết kế

**Dữ liệu.** Sinh lại đúng hai bộ đã dùng, kiểm bằng hash trước khi dùng:

| Bộ | Lệnh | `inputSha256` |
|---|---|---|
| Chính | `split.mjs --seed dbs-ml-v1 --customers 50000 --days 90 --structured` | `8998888b…158312` |
| Kiểm khái quát | `split.mjs --seed dbs-ml-v2 --customers 50000 --days 90 --structured` | `c6c8ad36…ecd501` |

**Đặc trưng: 21 cột** (`featureVersion: 3`), theo thứ tự:
- 15 cột lịch sử (`ML_FEATURE_NAMES`);
- 5 cột đồ thị (`ML_GRAPH_FEATURE_NAMES`);
- `as_of_hours`: 0 hoặc 24.

**Hai dòng cho mỗi giao dịch:**
- **Dòng mốc 0:** 15 cột lịch sử; 5 cột đồ thị để **trống (NaN)**; `as_of_hours = 0`.
  - Lý do: lúc chuyển tiền, worker không hỏi Neo4j (`risk-scoring.consumer.ts` không có lời gọi đồ thị). Huấn luyện bằng giá trị đồ thị `--as-of-hours 0` sẽ buộc phải thêm một lời gọi Neo4j trên đường chấm t=0. Đó là đổi kiến trúc, chưa đo độ trễ p95, và truy vấn chu trình đang có điểm yếu đã biết.
  - Bản xuất `--as-of-hours 0` chỉ dùng để mô tả xem đặc trưng đồ thị lúc t=0 chứa gì, không dùng để huấn luyện.
- **Dòng mốc 24:** đủ 20 cột từ `--ml-graph --as-of-hours 24`; `as_of_hours = 24`.

**Chia dữ liệu:**
- Train và validation theo khách gửi, bằng `isTrainCustomer`, hạt giống `dbs-ml-v1`. Hai dòng của một giao dịch luôn cùng phía.
- Dừng sớm trên 20% khách của train (`{seed}:es:`), như notebook M3 và M7.

**Model:**
- LightGBM `binary`, đúng tham số của `train-m7.ipynb`: `learning_rate` 0,05, `num_leaves` 47, `min_child_samples` 50, `subsample` 0,8, `colsample_bytree` 0,8, `scale_pos_weight = neg/pos`, `deterministic`.
- Dừng sớm theo PR-AUC.
- Cắt cây nếu `model.json` vượt 2 MB.

**Ngưỡng: mỗi mốc một ngưỡng**, chọn đúng cách của model mà nó so với:
- **Mốc 0:** như v1. Ngưỡng thấp nhất mà cờ gộp (luật v4 hoặc model) ≤ 20 trên 1.000 giao dịch, chọn trên **train** (`choose_threshold`).
- **Mốc 24:** như v2 (`tune-threshold-m7.py`). Ngưỡng thấp nhất mà cờ gộp ≤ 15 trên 1.000, chọn trên **validation**.

**So sánh:** trên **cùng dòng**. v1 và v2 dùng model và ngưỡng đã đóng băng, chấm lại bằng bộ duyệt cây đọc `model.json`.

## Tiêu chí GO

Phải đạt **cả ba**, trên validation và trên bộ kiểm khái quát. Số đo của từng mốc tách riêng, không gộp hai mốc.

| | Điều kiện |
|---|---|
| **G1: mốc 0** | Cổng mà v1 trượt: cờ gộp ≤ 20 trên 1.000; recall tổng hơn luật v4 ≥ 10 điểm với khoảng tin cậy 95% (bootstrap theo khách, 2.000 lần) không chứa 0; recall trong phạm vi không thấp hơn luật v4 |
| **G2: mốc 24** | So với v2 trên cùng dòng: recall gộp không thấp hơn quá 0,2 điểm phần trăm, precision gộp không thấp hơn quá 1 điểm phần trăm |
| **G3: báo nhầm gia đình** | Số dòng `HN_FAMILY_LOOP` bị cờ gộp ở mốc 24 không nhiều hơn v2 |

**Holdout mới:**
- Chỉ chạy nếu G1–G3 đạt trên validation và bộ kiểm khái quát.
- Hạt giống `dbs-ml-v4`, cùng tham số sinh. Sinh **sau khi** model và hai ngưỡng đã đóng băng.
- Chạy một lần bằng script có file khóa. Script từ chối hash holdout M6 (`dbs-ml-v3` 15 cột) và M7 (`2ac31477…`).
- GO cuối cùng khi G1–G3 đạt trên holdout.

**Không đạt thì giữ hai model.** Kết quả này là bằng chứng cho thiết kế hai mốc (ADR-20).

## Sai khác so với quy trình trước

- **Huấn luyện ở máy cục bộ** (16 GB RAM, Python 3.12, LightGBM 4.7.0, venv riêng) thay vì Colab như M3 và M7. Khoảng 1,15 triệu dòng train mỗi mốc (2,3 triệu dòng cả hai mốc), vừa RAM.
- **Script Python thay cho notebook**, để chạy lại được bằng một lệnh.

## Kết quả (2026-12-04)

**NO-GO.** G1 trượt trên validation; G3 trượt trên cả hai bộ. Không chạy holdout, theo đúng điều kiện đã đăng ký. Giữ hai model.

### Chạy thế nào

- Dữ liệu sinh lại khớp hash, cả `inputSha256` lẫn bảng 15 cột `cb7c6b99…` của M3. 15 cột lịch sử trong bản 24 giờ trùng từng giá trị với bản 15 cột.
- `python ml/train-one-model.py`, khoảng 15 phút ở máy cục bộ.
- Model `lgbm-v3-20261204`, 21 đặc trưng. Dừng sớm ở 200 cây, **cắt còn 105 cây** để `model.json` dưới 2 MB.
- Ngưỡng: mốc 0 là `0.011314873552710464`, mốc 24 là `0.07049309352418875`.
- Số đo đầy đủ: `docs/components/risk/evidence/ml-metrics-lgbm-v3-20261204.json`.
- Kiểm bộ chấm lại: v1 và v2 đóng băng, chấm lại ở đây, ra đúng số đã ghi ở ADR-19 và tài liệu M7:
  - cờ gộp của v1: 20,57 (validation) và 20,07 (bộ kiểm khái quát);
  - `HN_FAMILY_LOOP` của v2: 35 và 86.

### Mốc 0

| Bộ | Model | Cờ / 1.000 | Recall gộp | Precision gộp | PR-AUC | `HN_FAMILY_LOOP` bị cờ |
|---|---|---:|---:|---:|---:|---:|
| Validation | một model | **20,33** | 99,96% | 51,36% | 98,10% | 52 / 114 |
| Validation | v1 | 20,57 | 99,98% | 50,78% | 99,40% | 114 / 114 |
| Kiểm khái quát | một model | 19,77 | 99,95% | 50,30% | 99,14% | 131 / 374 |
| Kiểm khái quát | v1 | 20,07 | 99,96% | 49,57% | 99,60% | 374 / 374 |

Recall hơn luật v4: +55,5 điểm [41,8; 66,5] trên validation, +61,1 điểm [53,3; 67,9] trên bộ kiểm khái quát. Recall trong phạm vi không thấp hơn luật.

**G1:** đạt trên bộ kiểm khái quát. **Không đạt** trên validation: 20,33 > 20.

### Mốc 24 giờ

| Bộ | Model | Cờ / 1.000 | Recall gộp | Precision gộp | PR-AUC | `HN_FAMILY_LOOP` bị cờ |
|---|---|---:|---:|---:|---:|---:|
| Validation | một model | 14,97 | 99,96% | 69,75% | 98,94% | **37** / 114 |
| Validation | v2 | 15,00 | 99,92% | 69,59% | 99,55% | 35 / 114 |
| Kiểm khái quát | một model | 14,34 | 99,95% | 69,36% | 99,57% | **92** / 374 |
| Kiểm khái quát | v2 | 14,35 | 99,93% | 69,29% | 99,74% | 86 / 374 |

**G2 đạt:** recall và precision ngang v2. **G3 không đạt:** báo nhầm `HN_FAMILY_LOOP` nhiều hơn v2 (37 so với 35; 92 so với 86).

### Đọc kết quả

- **Model gộp không hơn hai model.** Ở mỗi mốc nó chỉ xấp xỉ model chuyên cho mốc đó: cờ, recall và precision lệch nhau dưới 1 điểm. PR-AUC thấp hơn ở cả hai mốc.
- **Lý do chính ở mốc 0** đã thấy trước khi huấn luyện. Lúc t=0, đặc trưng đồ thị gần như không có gì: trên bản `--as-of-hours 0`, 0% giao dịch gian lận có `cycle_length` hay `forwarded_amount_match` khác 0, so với 10,2% và 16,8% ở mốc 24 giờ. Model gộp ở mốc 0 vì vậy chỉ dùng được đúng thông tin của v1.
- **Một điểm đáng ghi, không đổi kết luận:** ở mốc 0, model gộp báo nhầm `HN_FAMILY_LOOP` ít hơn hẳn v1 (52/114 so với 114/114; 131/374 so với 374/374). Cổng không có tiêu chí này cho mốc 0, nên nó không được dùng để đổi kết luận. Nếu muốn khai thác, đó là một thí nghiệm mới, phải đăng ký trước và cần holdout mới.
- **Cắt cây có thể làm model gộp thiệt.** 21 cột làm model lớn hơn, phải bỏ 95 trong 200 cây. Đây là chi phí thật của phương án gộp dưới giới hạn 2 MB.
- **Nếu gộp còn phải đổi thêm:**
  - bộ duyệt cây TypeScript phải xử lý giá trị trống (`default_left`);
  - hợp đồng đặc trưng mới (`featureVersion: 3`);
  - hai ngưỡng trong một khối cấu hình.

  Không có lợi ích đo được để bù cho các thay đổi này.

**Quyết định:** giữ hai model (v1 tham khảo ở t=0, v2 mở cờ ở t+24h). Ghi kết quả này vào ADR khi chính thức hóa thiết kế hai mốc (giai đoạn B của `docs/plans/2026-12-04-staged-risk-assessment.md`).
