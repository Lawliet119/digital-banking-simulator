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

## Kết quả (2026-12-04)

**NO-GO theo tiêu chí đã đăng ký.** G-24 trượt trên cả hai bộ, chỉ vì báo nhầm `HN_FAMILY_LOOP`; recall và precision đạt. Không chạy holdout. Chờ techlead quyết định.

### Chạy thế nào

- `python ml/train-marks.py`, khoảng 15 phút ở máy cục bộ.
- Bảng 168 giờ:
  - `v1-g168.csv` `82bbef3b…`;
  - `v2-g168.csv` `7b7c1d0a…`.
- Sau khi cắt cuối kỳ, validation còn 1.625.678 dòng ở mốc 24 và 1.521.564 dòng ở mốc 168, trên 1.643.091.
- Model 202 cây, 3,74 MB, không phải cắt.
- Ngưỡng: mốc 0 `0.0016464…`, mốc 24 `0.0146076…`, mốc 168 `0.00019806…`.
- Số đo đầy đủ: `docs/components/risk/evidence/ml-metrics-lgbm-v3-marks-20261204.json`.
- **Lần chạy đầu bị hỏng.** pandas 3 lưu thời gian theo micro giây, nên mọi dòng 24 và 168 giờ bị cắt. Script dừng ở bước chọn ngưỡng trước khi đo, nên không có số nào được tính. Đã sửa và thêm kiểm tra (commit `fix(ml)`).

### Số đo

| Bộ | Mốc | Model | Cờ / 1.000 | Recall gộp | Precision gộp | `HN_FAMILY_LOOP` bị cờ |
|---|---|---|---:|---:|---:|---:|
| Validation | 0 | một model | 20,00 | 99,98% | 52,22% | 114 / 114 |
| Validation | 0 | v1 | 20,57 | 99,98% | 50,78% | 114 / 114 |
| Validation | 24 | một model | 15,00 | 99,94% | 70,34% | **42** (trần 39) |
| Validation | 24 | v2 | 15,14 | 99,92% | 69,65% | 35 |
| Validation | 168 gộp | một model | 18,95 | 100,00% | 59,40% | 73 |
| Kiểm khái quát | 0 | một model | 19,43 | 99,98% | 51,21% | 374 / 374 |
| Kiểm khái quát | 0 | v1 | 20,07 | 99,96% | 49,57% | 374 / 374 |
| Kiểm khái quát | 24 | một model | 14,30 | 99,93% | 70,27% | **97** (trần 95) |
| Kiểm khái quát | 24 | v2 | 14,48 | 99,93% | 69,41% | 86 |
| Kiểm khái quát | 168 gộp | một model | 18,30 | 100,00% | 58,53% | 228 |

**Mốc 0.** Model đạt cổng mở cờ ở t=0 trên cả hai bộ:
- recall hơn luật +55,5 điểm [41,5; 66,4] và +61,2 điểm [53,4; 68,0];
- recall trong phạm vi 99,96% so với 82,40% của luật.

Điều kiện còn lại là holdout, nhưng holdout chưa chạy vì G-24 trượt.

**Mốc 24.** Recall và precision ngang hoặc hơn v2. Báo nhầm `HN_FAMILY_LOOP` vượt trần 110%: 42 so với 35 (+20%); 97 so với 86 (+13%).

**Mốc 168.** Đạt G-168 nhưng **gần như vô ích**:
- mở thêm 1.429 cờ (validation) và 4.866 cờ (kiểm khái quát), chỉ bắt thêm 3 và 11 giao dịch gian lận, precision dưới 0,3%;
- báo nhầm `HN_FAMILY_LOOP` gần gấp đôi.

Nguyên nhân là cách chọn ngưỡng đã đăng ký: lấy ngưỡng thấp nhất còn trong ngân sách 20, tức là tiêu hết phần ngân sách còn dư. Trên dữ liệu tổng hợp này, gần như mọi giao dịch gian lận đã bị bắt ở mốc 24 giờ.

## Sửa đổi M9b (2026-12-04, trước holdout)

Techlead đã xem kết quả validation ở trên và quyết định đi tiếp. Holdout `dbs-ml-v4` chưa sinh, chưa ai nhìn. Vì phần sửa đổi được viết sau khi xem validation, chỉ holdout mới có giá trị làm bằng chứng.

**Hai thay đổi:**
1. **Báo nhầm `HN_FAMILY_LOOP` không còn là cổng.**
   - Techlead chấp nhận mức tăng khoảng 13–20% so với v2 ở mốc 24 (`Techlead waiver`).
   - Con số vẫn được báo cáo ở mọi mốc.
2. **Mốc 168 dùng chung ngưỡng với mốc 24.**
   - Không chọn ngưỡng riêng để tiêu hết ngân sách nữa.
   - Một giao dịch chỉ bị mở cờ ở mốc 7 ngày khi điểm của nó, tính với đồ thị 7 ngày, vượt đúng ngưỡng đã dùng ở mốc 1 ngày.
   - Lý do: đây là một model, nên dùng một ngưỡng cho các mốc mở cờ. Ngưỡng cũ mở thêm khoảng 1.400 cờ để bắt 3 ca.

Model, ngưỡng mốc 0 và ngưỡng mốc 24 **giữ nguyên**. Script huấn luyện chạy lại phải ra đúng hash của model đã đo.

**Cổng trên holdout:**

| | Điều kiện |
|---|---|
| **G-24** | Recall gộp ≥ v2 − 0,5 điểm; precision gộp ≥ v2 − 5 điểm |
| **G-168** | Cờ gộp ≤ 20 / 1.000; recall gộp sau mốc 168 ≥ sau mốc 24 |
| **Mốc 0** | Như trên: model chỉ được mở cờ ở t=0 khi holdout cũng đạt cổng t=0 |

GO cuối cùng khi G-24 và G-168 đạt trên holdout.

## Kết quả holdout M9b (2026-12-05): GO

**Cách chạy:**
- Holdout sinh bằng `split.mjs --seed dbs-ml-v4 --customers 50000 --days 90 --structured` sau khi model `8c10db89…` và ngưỡng đã đóng băng.
- Phần holdout có 701.330 dòng, `inputSha256` `6165cd50…46ceea`.
- Sau khi cắt cuối kỳ còn 693.931 dòng ở mốc 24 và 649.822 dòng ở mốc 168.
- `ml/holdout-marks.py` chạy **một lần** và ghi file khóa.
- Bằng chứng: `docs/components/risk/evidence/ml-holdout-lgbm-v3-marks-20261205.json`.

**Sự cố khi sinh holdout:** `split.mjs` không ghi được khi thư mục cha là ổ gốc `F:\`, báo `EPERM mkdir 'F:\'`. Đã chuyển sang thư mục con có sẵn; không sửa script.

| Mốc | Model | Cờ / 1.000 | Recall gộp | Precision gộp | `HN_FAMILY_LOOP` bị cờ |
|---|---|---:|---:|---:|---:|
| 0 | một model | 20,23 | 99,91% | 49,22% | 158 |
| 0 | v1 | 21,42 | 99,89% | 46,46% | 158 |
| 24 | một model | 15,14 | 99,84% | 66,41% | 48 |
| 24 | v2 | 15,42 | 99,86% | 65,20% | 41 |
| 168 gộp | một model | 16,06 | 99,97% | 66,59% | 48 |

Mốc 168 mở thêm 67 cờ, trong đó 6 giao dịch gian lận chỉ bị bắt ở mốc này.

**Cổng:**

| Cổng | Kết quả |
|---|---|
| G-24 | Đạt: recall −0,02 điểm, precision +1,2 điểm so với v2 |
| G-168 | Đạt: 16,06 ≤ 20; recall 99,97% ≥ 99,88% |
| Mở cờ ở t=0 | **Không đạt**: 20,23 cờ / 1.000 > 20 |

Ở t=0, recall hơn luật +60,9 điểm [53,1; 67,8] và recall trong phạm vi 99,91% so với 78,03%. Hai tiêu chí đó đạt; chỉ trần cờ không đạt.

**Quyết định:**
- **GO** cho một model `lgbm-v3-20261204` (21 đặc trưng) chấm ở ba mốc, thay v1 và v2.
- **t=0: tham khảo**, luật quyết định.
- **Mốc 24 và 168: mở cờ**, cùng ngưỡng `0.014607583145735136`.
- Báo nhầm `HN_FAMILY_LOOP` ở mốc 24 cao hơn v2 (48 so với 41). Techlead đã chấp nhận ở M9b.
- Dữ liệu tổng hợp tách sạch, nên số cao không chứng minh model tốt ngoài đời thật.
