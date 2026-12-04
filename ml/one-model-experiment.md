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

## Kết quả

(điền sau khi chạy)
