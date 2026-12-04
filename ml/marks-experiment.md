# Một model, chấm lại ở các mốc cố định t=0, 1 ngày, 7 ngày (ML M9)

Đăng ký trước: 2026-12-04, **trước khi huấn luyện**. Phần tiêu chí không sửa sau khi có số; kết quả ghi ở mục cuối.

## Bối cảnh và quyết định của techlead

M8 (`one-model-experiment.md`) cho thấy một model ở mốc 0 và 24 giờ **ngang** hai model riêng: lệch dưới 1 điểm. Nó trượt vì tiêu chí "không kém v2 dù một dòng". Techlead chọn **một model** vì dễ kiểm soát, và chấp nhận precision giảm một chút.

Thiết kế cho simulator:
- ba mốc cố định: t=0, t+1 ngày, t+7 ngày;
- đến mốc thì cập nhật đặc trưng, kể cả đồ thị, rồi chấm lại;
- hồ sơ theo dõi đóng **tự động sau mốc 7 ngày**, hoặc sớm hơn khi operator review cờ của giao dịch. Khi đóng, giao dịch bị xóa khỏi hàng chờ chấm lại. Lịch sử điểm ở từng mốc và cờ đã mở vẫn giữ, vì đó là bằng chứng kiểm toán;
- mốc lớn nhất là 7 ngày, trùng cửa sổ 7 ngày của đặc trưng đồ thị hiện có. Không đổi định nghĩa đặc trưng.

Vì đổi tiêu chí sau khi đã xem số validation của M8, quyết định cuối cùng chỉ dựa vào **holdout mới** chưa ai nhìn.

## Thiết kế

**Dữ liệu:**
- Các bộ `dbs-ml-v1` (huấn luyện, validation) và `dbs-ml-v2` (kiểm khái quát), cùng lệnh và hash như M8.
- Bảng `--ml-graph` ở `--as-of-hours` 24 và 168, cửa sổ 7 ngày mặc định.

**Đặc trưng:** 21 cột (`featureVersion: 3`). Gồm 15 lịch sử, 5 đồ thị, và `as_of_hours` (0, 24 hoặc 168). `as_of_hours` là **mốc danh nghĩa**: khi demo nén thời gian, giá trị vẫn là 24 hoặc 168.

**Dòng theo mốc:** mỗi giao dịch có tối đa ba dòng.
- **Mốc 0:** đồ thị trống (NaN). Lúc chuyển tiền, worker không hỏi Neo4j (lý do ở M8).
- **Mốc 24 và 168:** đồ thị tính đúng tại mốc.

**Cắt cuối kỳ:**
- Dòng ở mốc `h` bị bỏ khi `occurred_at + h` muộn hơn giao dịch cuối cùng của bộ dữ liệu. Giao dịch đó chưa được quan sát đủ, và giữ lại sẽ dạy model rằng "không thấy gì" là bình thường.
- Áp dụng giống nhau cho huấn luyện, validation, bộ kiểm khái quát và holdout.

**Chia dữ liệu và model:**
- Chia như M8: theo khách, `isTrainCustomer`, hạt giống `dbs-ml-v1`; dừng sớm trên 20% khách của train.
- Tham số LightGBM như M8.
- Giới hạn `model.json` nâng từ 2 MB lên **4 MB**, vì M8 phải cắt từ 200 xuống 105 cây. Đây là quyết định có chủ ý, ghi lại ở đây.

**Ngưỡng:** một cách chọn cho mọi mốc, trên **validation** của `dbs-ml-v1`. Mỗi giao dịch chỉ có một cờ, nên ngân sách tính **gộp dần** qua các mốc:

| Mốc | Vai trò mặc định | Ngưỡng là giá trị thấp nhất sao cho |
|---|---|---|
| 0 | tham khảo (luật quyết định) | luật hoặc model ở mốc 0 ≤ 20 cờ / 1.000 |
| 24 | mở cờ | luật hoặc model ở mốc 24 ≤ 15 cờ / 1.000 (như v2) |
| 168 | mở cờ | luật hoặc model ở mốc 24 hoặc model ở mốc 168 ≤ 20 cờ / 1.000 |

Cờ trên 1.000 ở mỗi mốc tính trên các giao dịch còn lại sau khi cắt cuối kỳ cho mốc đó.

## Tiêu chí GO

Phải đạt trên validation **và** bộ kiểm khái quát, rồi đạt lại trên holdout.

| | Điều kiện |
|---|---|
| **G-24** | So với v2 đóng băng, trên cùng dòng (đã cắt cuối kỳ cho mốc 24): recall gộp ≥ v2 − 0,5 điểm; precision gộp ≥ v2 − 5 điểm; số `HN_FAMILY_LOOP` bị cờ ≤ 110% của v2 (làm tròn lên) |
| **G-168** | Trên các giao dịch đủ 7 ngày quan sát: cờ gộp (luật, mốc 24, mốc 168) ≤ 20 / 1.000; recall gộp sau mốc 168 không thấp hơn recall gộp sau mốc 24 |

**Vai trò ở mốc 0:**
- Model chỉ được mở cờ ở t=0 nếu đạt cổng mà v1 trượt, trên validation, bộ kiểm khái quát **và** holdout:
  - cờ gộp ≤ 20;
  - recall hơn luật ≥ 10 điểm, khoảng tin cậy 95% không chứa 0;
  - recall trong phạm vi không thấp hơn luật.
- Không đạt thì ở t=0 luật quyết định, model chỉ tham khảo. Điều này không làm trượt GO.

**Holdout mới:**
- Hạt giống `dbs-ml-v4`, cùng tham số sinh.
- Sinh **sau khi** model và ba ngưỡng đã đóng băng; chạy một lần, có file khóa.
- Từ chối hash holdout M6 và M7.

**Không đạt thì giữ hai model hiện tại** và ghi kết quả.

## Báo thêm (không phải cổng)

- Ở từng mốc: cờ mới mở, recall theo kịch bản, báo nhầm theo từng kịch bản `HN_`.
- Số giao dịch gian lận mà chỉ mốc 168 bắt được: lợi ích của việc quan sát lâu hơn.

## Kết quả

(điền sau khi chạy)
