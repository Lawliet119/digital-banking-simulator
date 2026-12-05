# Một đầu điểm: bỏ luật cứng, luật thành đặc trưng của model (ML M10)

Đăng ký trước: 2026-12-05, **trước khi huấn luyện bất kỳ lượt nào có sáu cột mới**. Phần tiêu chí (mục "Tiêu chí") không sửa sau khi có số. Kết quả ghi ở mục cuối, kể cả lượt hỏng.

## Bối cảnh và quyết định của techlead

Ở M9, điểm model và điểm luật tách rời: luật quyết định ở t=0, model chỉ tham khảo; từ mốc 24 giờ là "luật hoặc model". Techlead chốt:

- bỏ luật cứng R1–R6 khỏi quyết định và khỏi điểm;
- mọi thứ luật từng nhìn trở thành **đặc trưng của một model**; đầu ra duy nhất là điểm của model, chuẩn hóa 0–100;
- vẫn ba mốc: t=0, 24 giờ, 168 giờ (7 ngày, theo ADR-20);
- **phương án B**: không có cột "luật trúng" 0/1 và không có cột tổng trọng số. Chỉ thêm sáu cột số liệu thô, không ngưỡng, không 0/1;
- thứ tự bắt buộc: (1) đăng ký trước tiêu chí (file này), (2) huấn luyện thử trên validation và báo recall cho techlead, (3) chỉ khi đạt mới làm phần hệ thống.

## Đặc trưng: `featureVersion: 4`, 27 cột

15 lịch sử + 5 đồ thị + `as_of_hours` (như `featureVersion: 3`) + sáu cột thô mới, mỗi cột định nghĩa MỘT lần ở `backend/src/modules/risk/ml/ml-rule-features.ts`:

| Cột | Luật cũ | Định nghĩa | NaN khi |
|---|---|---|---|
| `tx_count_10m` | R1 | `features.txCount10m` (giao dịch của người gửi trong 10 phút, gồm giao dịch này) | không bao giờ |
| `new_recipients_1h` | R5 | `features.newRecipients1h` | không bao giờ |
| `amount_to_median_30d` | R2 | số tiền / trung vị 30 ngày = `2 × amount / medianAmount30dTimes2` | `medianAmount30dTimes2` là null (lịch sử dưới 5 giao dịch) |
| `account_age_hours` | R3 | `(occurredAt − fromAccountCreatedAt)` theo giờ, không âm, **không cắt trần** | không bao giờ |
| `amount_to_balance` | R6 | `amount / fromBalanceBefore` | số dư bằng 0 |
| `seconds_since_reverse` | R4 | `(occurredAt − reverseTransferOccurredAt)` theo giây | không có giao dịch ngược trong 1 giờ trước |

- Sáu cột này chỉ phụ thuộc lịch sử trước giao dịch, nên **lấy lúc t=0 và dùng lại nguyên giá trị ở mốc 24 và 168** (bản chụp).
- Ở t=0 năm cột đồ thị vẫn là NaN như M9.
- Bảng huấn luyện: `export-features --ml-graph` thêm tùy chọn xuất sáu cột (`featureVersion: 4` trong `.meta.json`). Bảng cũ `featureVersion: 2` vẫn đọc được cho v1, v2 đóng băng.
- `rule_v4_flag` giữ lại trong bảng **chỉ để so sánh** (cổng t=0), không là đặc trưng.

## Dữ liệu và model

- Dữ liệu: `dbs-ml-v1` (huấn luyện, validation), `dbs-ml-v2` (kiểm khái quát), cùng lệnh và hash như M9 (`inputSha256` v1 `8998888b…`).
- Chia theo khách, hạt giống `dbs-ml-v1`, dừng sớm trên 20% khách của train; tham số LightGBM như M9; giới hạn `model.json` 4 MB; cắt cuối kỳ như M9.
- **Không còn `rule_valid` trong phép chọn ngưỡng.** Cờ ở mỗi mốc chỉ do model.

## Ngưỡng (chọn trên validation của `dbs-ml-v1`)

Mỗi giao dịch có tối đa một cờ; ngân sách tính gộp dần chỉ theo model. Giá trị thấp nhất sao cho:

| Mốc | Ngưỡng là giá trị thấp nhất sao cho |
|---|---|
| 0 | cờ ở mốc 0 ≤ **12** / 1.000 |
| 24 | cờ ở mốc 0 hoặc 24 ≤ **15** / 1.000 (bằng mức của v2) |
| 168 | **dùng chung ngưỡng mốc 24** (như M9b); cờ gộp ≤ 20 / 1.000 là cổng, không là mục tiêu chọn |

Lý do chọn 12 và 15 (ước lượng, chọn trước khi có số): trần t=0 của techlead là 20, nhưng cổng G-24 so precision với v2 (cờ 15 / 1.000, tỉ lệ gian lận khoảng 10 / 1.000 trong bộ tổng hợp). Cờ gộp ở mốc 24 mà lên 20 thì precision tối đa khoảng 52%, không thể ≥ precision của v2 − 5 điểm. Nên t=0 phải để chỗ cho mốc 24.

## Điểm 0–100

Đơn điệu từng đoạn trong xác suất `p` của model, chốt lúc huấn luyện, **theo từng mốc**:
`0 → 0`, ngưỡng mở cờ của mốc → **50**, ngưỡng HIGH → **80**, `1,0 → 100`.
- Ngưỡng HIGH: giá trị thấp nhất sao cho số cờ có `p ≥ ngưỡng` ở mốc 24 trên validation ≤ **5 / 1.000** (ước lượng, chốt ở đây).
- Điểm là điểm xếp hạng, không phải xác suất gian lận (ADR-19 giữ nguyên); UI không hiện %.
- Mức MEDIUM (50 ≤ điểm < 80) và HIGH (≥ 80) của cờ suy ra từ điểm này.

## Tiêu chí

Phải đạt trên validation **và** bộ kiểm khái quát, rồi đạt lại trên holdout. Mốc nào có "bộ luật v4" là bộ luật đóng băng ở M9 trên cùng dòng (cột `rule_v4_flag`).

| | Điều kiện |
|---|---|
| **G-0** | (a) cờ ≤ 20 / 1.000 (ngưỡng thực chọn ở 12); (b) recall không thấp hơn bộ luật v4 trên cùng dòng: hiệu recall (model trừ luật) có cận dưới khoảng tin cậy 95% (bootstrap theo khách, như `bootstrap_gain`) ≥ 0, tức khoảng không chứa mức thấp hơn luật; (c) recall trong phạm vi (5 kịch bản) không thấp hơn luật |
| **G-24** | So với v2 đóng băng ("luật hoặc v2") trên cùng dòng đã cắt cuối kỳ: recall gộp ≥ v2 − 0,5 điểm; precision gộp ≥ v2 − 5 điểm; số `HN_FAMILY_LOOP` bị cờ ≤ 110% của v2 (làm tròn lên) |
| **G-168** | Trên giao dịch đủ 7 ngày: cờ gộp (mốc 0, 24, 168) ≤ 20 / 1.000; recall gộp sau mốc 168 ≥ sau mốc 24 |

GO khi G-0, G-24, G-168 đạt trên holdout. Khác M9b: báo nhầm `HN_FAMILY_LOOP` **lại là cổng** (theo bàn giao).

**Nếu trượt G-0: dừng, báo kết quả cho techlead quyết. Không âm thầm quay lại luật cứng.** Trượt G-24 hoặc G-168 cũng dừng và báo.

## Holdout mới `dbs-ml-v5`

- Hạt giống `dbs-ml-v5`, cùng tham số sinh với `dbs-ml-v4` (`split.mjs --customers 50000 --days 90 --structured`).
- Sinh **sau khi** model, ba ngưỡng và hai mốc điểm 50/80 đã đóng băng. Chạy **đúng một lần**, có file khóa.
- Script từ chối hash holdout M6 (`c962f6ab…`), M7 (`2ac31477…`) và `dbs-ml-v4` M9 (`6165cd50…46ceea`).
- Mọi lượt huấn luyện và đo phải có trong báo cáo, kể cả lượt hỏng. Số nào là ước lượng thì ghi là ước lượng.

## Báo thêm (không phải cổng)

- Recall theo kịch bản và báo nhầm theo từng kịch bản `HN_` ở mỗi mốc.
- Số giao dịch gian lận chỉ mốc 168 bắt được.
- Tầm quan trọng của sáu cột mới (gain) và phần còn lại.
- Số cờ ở mức HIGH trên 1.000.

## Kết quả

(chưa có: ghi sau khi chạy)
