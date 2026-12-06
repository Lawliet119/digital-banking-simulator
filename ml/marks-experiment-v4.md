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

## Kết quả huấn luyện thử trên validation (2026-12-05): TRƯỢT G-24, dừng, chờ techlead

**Một lượt huấn luyện duy nhất, không lượt hỏng.** Holdout `dbs-ml-v5` chưa sinh, chưa chạy (đã chạy một lần ngày 2026-12-06 cho model chính thức, xem mục "Kết quả holdout" ở cuối file). Chưa làm phần hệ thống.

- `python ml/train-marks-v4.py` (`DBS_M10_TABLES=F:/dbs-ml-d/v4`), khoảng 6 phút. Model `lgbm-v4-20261205`: 211 cây (dừng sớm ở 341, cắt xuống 211 để dưới 4 MB), 3,91 MB, SHA-256 `4d406e5b3c44...`.
- Ngưỡng mở cờ (xác suất): mốc 0 `0.01204745`, mốc 24 và 168 `0.00065454`; ngưỡng HIGH `0.99998365` (4,91 cờ / 1.000 ở mốc 24, theo ngân sách 5 đã đăng ký).
- Số đo đầy đủ: `docs/components/risk/evidence/ml-metrics-lgbm-v4-marks-20261205.json`.

| Bộ | Mốc | Một đầu điểm | Luật v4 / v2 | Ghi chú |
|---|---|---|---|---|
| Validation | 0 | 12,00 cờ / 1.000, recall 99,01%, trong phạm vi 98,01%, precision 86,19% | luật: 6,35 cờ, recall 44,49%, trong phạm vi 82,40% | hơn luật +54,5 điểm [39,3; 66,4]; HN_FAMILY_LOOP bị cờ 10 |
| Validation | 24 | 15,00 cờ, recall 99,98%, precision 70,37% | v2: 15,14 cờ, recall 99,92%, precision 69,65% | HN_FAMILY_LOOP **51** so với 35 (trần 39) |
| Validation | 168 gộp | 16,47 cờ, recall 100,00%, precision 68,36% | | thêm 226 cờ, 1 giao dịch gian lận chỉ bắt được ở mốc này |
| Kiểm khái quát | 0 | 11,57 cờ, recall 99,58%, trong phạm vi 99,08%, precision 85,67% | luật: 5,52 cờ, recall 38,83%, trong phạm vi 78,10% | hơn luật +60,8 điểm [52,4; 67,9] |
| Kiểm khái quát | 24 | 14,48 cờ, recall 99,98%, precision 69,45% | v2: 14,48 cờ, recall 99,93%, precision 69,41% | HN_FAMILY_LOOP **145** so với 86 (trần 95) |
| Kiểm khái quát | 168 gộp | 15,96 cờ, recall 100,00%, precision 67,09% | | thêm 839 cờ, 3 giao dịch gian lận |

**Cổng:**

| Cổng | Validation | Kiểm khái quát |
|---|---|---|
| G-0 | Đạt | Đạt |
| G-24 | **Trượt** (chỉ vì HN_FAMILY_LOOP 51 > 39; recall và precision đạt) | **Trượt** (145 > 95; recall và precision đạt) |
| G-168 | Đạt | Đạt |

**Kết luận: NO-GO theo tiêu chí đã đăng ký.** Trượt đúng cổng mà M9 đã trượt (báo nhầm `HN_FAMILY_LOOP` ở mốc 24); M9b đã được techlead miễn cổng này, bản đăng ký này đặt lại làm cổng theo bàn giao. Không sửa tiêu chí sau khi có số. Quyết định tiếp (miễn lại cổng HN, hoặc đổi cách khác) thuộc techlead.

**Điều cần biết khi đọc số:**
- Sáu cột mới chỉ chiếm 3,7% tổng gain. `amount_to_median_30d` 1,55% và `amount_to_balance` 1,46% là hai cột có đóng góp; `account_age_hours` 0,06% và `seconds_since_reverse` 0,00% gần như không dùng. Trên dữ liệu tổng hợp này, `seconds_since_reverse` gần như luôn NaN (1 giá trị trong 400.000 dòng đầu). Model dựa chủ yếu vào `time_delta_seconds` (46%) và `unique_senders_to_account_24h` (37%).
- Recall t=0 99% so với luật 44% là do luật yếu ở các kịch bản không có chu trình (FAN_IN, LAYERING_CYCLE, PASS_THROUGH, SLOW_DRIP, STRUCTURING đều 0% ở luật), không phải do sáu cột. Dữ liệu tổng hợp tách sạch, nên số cao không chứng minh model tốt ngoài đời thật (như M9).
- Ngưỡng HIGH `0.99998` rất sát 1,0: đoạn 50→80 của bản đồ điểm trải trên khoảng xác suất `0.00065`→`0.99998`, nên điểm 50–79 gần như phẳng theo xác suất. Điểm xếp hạng giữa MEDIUM và HIGH cần xem lại nếu đi tiếp.
- ROUND_TRIP ở t=0 đạt 93,4% (validation), thấp hơn các kịch bản khác, vì `seconds_since_reverse` không giúp được.


## Lượt 2 (2026-12-05): một ngưỡng cho mọi mốc, đăng ký trước khi chạy

Techlead chọn hướng 2 sau khi xem kết quả lượt 1. **Số validation của lượt 1 đã bị nhìn**, nên cũng như M9b, chỉ holdout `dbs-ml-v5` mới có giá trị làm bằng chứng. Các cổng G-0, G-24, G-168 giữ nguyên chữ, không sửa.

**Chẩn đoán (chỉ trên khách thuộc phần train của `dbs-ml-v1`, không đụng validation, kiểm khái quát, holdout):**
- Ngưỡng mốc 24 của lượt 1 (`0.00065`) mở thêm 3.203 cờ so với t=0, trong đó 3.117 là giao dịch bình thường, 85 là `HN_FAMILY_LOOP`, 1 là gian lận. Đây là cách chọn "tiêu hết ngân sách" mà M8 đã gặp ở mốc 168. Nó không bắt thêm gian lận, chỉ thêm báo nhầm.
- `HN_FAMILY_LOOP` không giống gian lận ở đặc trưng đang có: không chu trình, không bị người nhận chuyển tiếp, số tiền nhỏ. Điểm khác là người nhận từng chuyển ngược cho người gửi (33,7% so với 0% ở gian lận chu trình và giao dịch thường). Cột này **chưa có**; xem "Phương án 2b".

**Thay đổi ở lượt 2a (không huấn luyện lại, không thêm cột):**
1. **Một ngưỡng cho cả ba mốc:** `thr[0] = thr[24] = thr[168]`, chọn như lượt 1 ở t=0 với ngân sách 12 / 1.000 trên validation. Giao dịch được mở cờ ở mốc 24 hoặc 168 khi điểm tại mốc đó ≥ ngưỡng này. Lý do: một model thì một ngưỡng, và ngưỡng mốc 24 không còn dùng hết ngân sách còn dư.
2. **Bản đồ điểm 0–100 nội suy trong không gian logit:** `logit(p)` tuyến tính từng đoạn qua ba điểm (ngưỡng mở cờ → 50, ngưỡng HIGH → 80, `logit` của `1 − 1e-9` → 100, và `logit` của `1e-9` → 0). Đơn điệu như cũ. Bản đồ lượt 1 nội suy theo `p`, làm điểm 50–79 gần như phẳng vì ngưỡng HIGH là `0.99998`.
3. Ngưỡng HIGH và ngân sách 5 / 1.000: đặt ở mốc 24 như cũ (ước lượng).
4. Model, dữ liệu, tham số, cắt cuối kỳ, cổng: giữ nguyên. Chạy lại phải ra đúng model `lgbm-v4-20261205` (SHA-256 `4d406e5b3c44...`); lệch thì lượt này hỏng và phải báo.

**Phương án 2b (chỉ chạy nếu 2a trượt G-24 trên validation hoặc kiểm khái quát):** thêm một cột thô `reciprocal_transfers_30d` (số giao dịch hoàn thành từ tài khoản nhận về tài khoản gửi trong 30 ngày trước giao dịch; không ngưỡng, không 0/1), `featureVersion: 5`, 28 cột, huấn luyện lại. Phải ghi rõ trong báo cáo rằng cột này nhắm vào một hard negative đã biết của bộ dữ liệu tổng hợp, nên số cải thiện trên dữ liệu này không chứng minh giá trị ngoài đời thật. Nếu 2b cũng trượt: dừng, báo techlead.

**Không đổi:** nếu 2a và 2b đều không cần, `HN_FAMILY_LOOP` ở mốc 24 phải ≤ 110% của v2 như cổng đã đăng ký.

### Kết quả lượt 2a (2026-12-05, validation và kiểm khái quát; holdout chưa sinh)

**Hai lần chạy.** Lần 1 hỏng ở bước đo vì hết bộ nhớ (`ArrayMemoryError`, máy còn 7,4 / 15,7 GB trống khi hai tác vụ Jest và Playwright chạy song song); đã dừng trước khi có số nào ngoài ngưỡng. Lần 2 chạy sạch sau khi các tác vụ kia xong. Model đúng `lgbm-v4-20261205` (kiểm SHA-256 file `.txt` trước khi chạy). Ngưỡng một cho cả ba mốc: `0.01204745` (trùng ngưỡng t=0 của lượt 1). Bằng chứng: `docs/components/risk/evidence/ml-metrics-lgbm-v4-marks-20261205-lap2a.json`.

| Bộ | Mốc | Một đầu điểm | v2 | Ghi chú |
|---|---|---|---|---|
| Validation | 24 | 12,24 cờ, recall 99,05%, precision 85,46%, HN_FAMILY_LOOP **10** | 15,14 cờ, recall 99,92%, precision 69,65%, HN 35 | recall thấp hơn v2 0,87 điểm (cổng cho phép 0,5) |
| Validation | 168 gộp | 13,19 cờ, recall 99,07%, precision 84,56% | | thêm 68 cờ, 1 gian lận chỉ bắt ở mốc này |
| Kiểm khái quát | 24 | 11,78 cờ, recall 99,59%, precision 85,02%, HN_FAMILY_LOOP **26** | 14,48 cờ, recall 99,93%, precision 69,41%, HN 86 | đạt cả ba điều kiện G-24 |
| Kiểm khái quát | 168 gộp | 12,72 cờ, recall 99,65%, precision 83,89% | | thêm 265 cờ, 9 gian lận chỉ bắt ở mốc này |

| Cổng | Validation | Kiểm khái quát |
|---|---|---|
| G-0 | Đạt | Đạt |
| G-24 | **Trượt**: recall 99,05% < 99,42% (v2 trừ 0,5 điểm) | Đạt |
| G-168 | Đạt | Đạt |

- Báo nhầm `HN_FAMILY_LOOP` hết là vấn đề: 10 so với trần 39 (validation), 26 so với trần 95 (kiểm khái quát). Ngân sách cờ gộp giảm từ 15–16 xuống 12–13 / 1.000 và precision tăng từ 70% lên 85%.
- Cổng trượt đổi chỗ: bây giờ là **recall** ở mốc 24, do `ROUND_TRIP` chỉ bắt được 93,6% (validation) và 96,3% (kiểm khái quát), v2 bắt 99,9% ở kiểm khái quát. `VELOCITY_BURST` 99,8% và `ATO_DRAIN` 99,6% (kiểm khái quát) cũng thấp hơn 100% nhưng không đáng kể.
- **Phương án 2b đã đăng ký (cột `reciprocal_transfers_30d`) nhắm vào `HN_FAMILY_LOOP`, mà 2a đã giải quyết.** Nó không nhắm vào `ROUND_TRIP`. Vì vậy 2b **không chạy** theo chữ của đăng ký; chạy nó sẽ là làm việc khác với lý do đã nêu. Quyết định tiếp thuộc techlead.
- Bản đồ điểm logit: p = 1e-6 → 21,17; ngưỡng mở cờ → 50; HIGH → 80; p = 1 − 1e-6 → 85,76; p = 1 → 100. Đoạn 80→100 gần như chỉ dùng cho p rất sát 1; đoạn 0→50 đã không còn phẳng.

### Chẩn đoán cho lượt 3 (2026-12-05): ROUND_TRIP chỉ có một khách mỗi bộ

Chạy trước khi đăng ký lượt 3, chỉ đọc cấu trúc dữ liệu và điểm của model trên khách thuộc phần train; không chọn gì trên validation.

- Số khách có kịch bản `ROUND_TRIP`: **1** ở train (746 dòng), **1** ở validation (746 dòng), **2** ở bộ kiểm khái quát (1.496 dòng), **0** ở tập dừng sớm.
- Trên train, model bắt **100%** dòng `ROUND_TRIP` (746 / 746), ở cả mốc 0 lẫn mốc 24. Model đã học đúng khách đó.
- Vì vậy recall `ROUND_TRIP` 93,6% ở validation là kết quả của **một khách**: khoảng 49 dòng bị bỏ sót trên 5.156 dòng gian lận, và đó là toàn bộ chỗ trượt G-24 (99,05% so với ngưỡng 99,42%).
- Tập dừng sớm không có dòng `ROUND_TRIP` nào, nên không chọn được gì cho kịch bản này từ phần train.

**Hệ quả cho thiết kế:** mọi chỉnh sửa nhắm vào recall `ROUND_TRIP` (hạ ngưỡng, đổi ngân sách, thêm cột) chỉ có thể được kiểm trên đúng một khách của validation, rồi được chấm lại trên một đến hai khách của holdout. Số đạt hay trượt khi đó phụ thuộc phần lớn vào việc khách mới trong holdout có giống khách đó hay không, không phải vào chất lượng model. Chưa đăng ký lượt 3; chờ techlead quyết hướng.

## Lượt 3 (2026-12-05): chọn ngưỡng đơn có ràng buộc, đăng ký trước khi chạy

Techlead chốt "nốt cái ROUND_TRIP". **Số validation của lượt 1 và 2a đã bị nhìn**, nên chỉ holdout `dbs-ml-v5` có giá trị làm bằng chứng. Model `lgbm-v4-20261205` giữ nguyên (kiểm SHA-256 file `.txt`), không huấn luyện lại, không thêm cột. Các cổng giữ nguyên chữ.

**Chẩn đoán ở trên cho thấy hạn chế phải nói thẳng:** khách `ROUND_TRIP` duy nhất ở train có `amount_to_median_30d` ≈ 1 và số tiền lớn; khách ở validation có `amount_to_median_30d` ≈ 0,38 và số tiền nhỏ hơn. Model đã thuộc khách ở train, nên 48 dòng bị sót ở validation là lỗi tổng quát hóa, và hạ ngưỡng chỉ vá triệu chứng. Số `ROUND_TRIP` ở lượt này vì thế phản ánh một khách, không phản ánh chất lượng model.

**Quy tắc chọn ngưỡng (một ngưỡng `T` cho cả ba mốc, chọn trên validation của `dbs-ml-v1`):** `T` thấp nhất sao cho đồng thời, trên các dòng đủ 24 giờ quan sát:
1. cờ gộp mốc 0 hoặc 24 (`p0 ≥ T` hoặc `p24 ≥ T`) ≤ **15** / 1.000 (bằng v2);
2. số `HN_FAMILY_LOOP` bị cờ ở mốc 24 ≤ **110% của v2, làm tròn lên** (trên validation: 39);
3. cờ ở t=0 (`p0 ≥ T`) ≤ 20 / 1.000.

`T` tìm trên lưới 400 điểm cách đều theo `log` từ `0.01204745` (ngưỡng lượt 2a) xuống `1e-4`. Ngưỡng HIGH và ngân sách 5 / 1.000 giữ như cũ (đặt ở mốc 24 theo `T` mới không đổi ý nghĩa: vẫn là xác suất sát 1,0).

**Điều kiện dừng:** nếu không có `T` nào thỏa cả ba điều kiện thì ghi rõ và dừng, không nới điều kiện. Nếu có `T` mà G-24 vẫn trượt trên validation hoặc kiểm khái quát thì dừng và báo techlead; không chạy holdout.

### Kết quả lượt 3 (2026-12-05, validation và kiểm khái quát; holdout chưa sinh)

**Hai lần chạy.** Lần 1 đo xong cả hai bộ rồi dừng ở dòng in cuối vì lỗi đánh máy trong script (`NameError`, biến `t` thay vì `T`); số đã in hết, chưa ghi file. Lần 2 chạy lại cùng model, cùng ngưỡng (`T` tìm lại ra đúng số), sạch. Log lần 1: `F:\dbs-ml-d\v4\rescore3-crashed-print-1.log`. Bằng chứng: `docs/components/risk/evidence/ml-metrics-lgbm-v4-marks-20261205-lap3.json`.

**Ngưỡng chọn được:** `T = 0.00203720`. Điều kiện chặn đầu tiên là `HN_FAMILY_LOOP` (39 là trần trên validation, `T` kế tiếp cho 40), không phải ngân sách cờ (14,23 / 1.000, còn dư so với 15).

| Bộ | Mốc | Một đầu điểm | v2 | Ghi chú |
|---|---|---|---|---|
| Validation | 0 | 13,81 cờ, recall 99,28% | luật: 6,35 cờ, recall 44,49% | |
| Validation | 24 | 14,23 cờ, recall 99,71%, precision 73,99%, HN_FAMILY_LOOP 39 | 15,14 cờ, recall 99,92%, precision 69,65%, HN 35 | recall đạt (cần ≥ 99,42%) |
| Validation | 168 gộp | 15,48 cờ, recall 99,98% | | thêm 150 cờ, 14 gian lận chỉ bắt ở mốc này |
| Kiểm khái quát | 0 | 13,35 cờ, recall 99,71% | luật: 5,52 cờ, recall 38,83% | |
| Kiểm khái quát | 24 | 13,73 cờ, recall 99,87%, precision 73,14%, HN_FAMILY_LOOP **126** | 14,48 cờ, recall 99,93%, precision 69,41%, HN **86** | recall đạt; HN vượt trần 95 |
| Kiểm khái quát | 168 gộp | 14,92 cờ, recall 100,00% | | thêm 456 cờ, 21 gian lận chỉ bắt ở mốc 168 |

| Cổng | Validation | Kiểm khái quát |
|---|---|---|
| G-0 | Đạt | Đạt |
| G-24 | **Đạt** | **Trượt** (chỉ HN_FAMILY_LOOP 126 > 95; recall và precision đạt) |
| G-168 | Đạt | Đạt |

- Trên validation, `ROUND_TRIP` lên 98,0% (từ 93,6%) và G-24 đạt. Nhưng `T` được **chọn trên validation** với đúng trần `HN_FAMILY_LOOP` của validation, nên đạt ở đó là kết quả của phép chọn, không phải bằng chứng. Kiểm khái quát dùng cùng `T` mà không được chọn theo nó, và đó là bộ có giá trị: trượt vì `HN_FAMILY_LOOP` 126 so với trần 95 (+46% so với v2).
- `ROUND_TRIP` ở kiểm khái quát 98,9%.
- **Kết luận: không GO.** Cổng trượt trên kiểm khái quát, nên không sinh holdout `dbs-ml-v5`. Đây là lượt thứ ba cùng một bộ validation; mọi lượt sau chỉ có ý nghĩa nếu dừng tối ưu theo validation.
- **Điều đã học được ở ba lượt:** một ngưỡng đơn chỉ đổi qua lại giữa hai lỗi. Hạ ngưỡng để lấy lại `ROUND_TRIP` thì `HN_FAMILY_LOOP` tăng, và ngược lại (lượt 2a: HN 10 / recall 99,05%; lượt 3: HN 39 / recall 99,71%). Cả hai là hệ quả của việc dữ liệu tổng hợp chỉ có một khách `ROUND_TRIP` mỗi bộ. Phương án 2b (`reciprocal_transfers_30d`, nhắm vào `HN_FAMILY_LOOP`) là cách duy nhất còn đăng ký để tách hai lỗi này.

## Lượt 4 (2026-12-05): thêm khách `ROUND_TRIP` vào dữ liệu huấn luyện, đăng ký trước khi sinh

Techlead chọn hướng A: nguyên nhân gần nhất của hai lỗi đổi chỗ (xem lượt 2a và 3) là mỗi bộ chỉ có **một khách** `ROUND_TRIP`. Số validation của lượt 1, 2a, 3 đã bị nhìn; chỉ holdout `dbs-ml-v5` có giá trị làm bằng chứng.

**Thay đổi duy nhất: dữ liệu huấn luyện.**
- Sinh thêm các bộ `split.mjs --seed dbs-ml-x<k> --customers 50000 --days 90 --structured` (`k` = 1, 2, ...) vào `F:\dbs-ml-d\x<k>\`. Chỉ dùng để **huấn luyện**: mọi dòng và khách của chúng vào phần `core`. Không vào validation, kiểm khái quát hay holdout; tên hạt giống khác `dbs-ml-v1..v5`.
- Xuất bảng như cũ (`export-features --ml-graph --rule-columns`, hai mốc 24 và 168).
- Dừng sinh thêm khi tổng số khách `ROUND_TRIP` trong dữ liệu huấn luyện (gồm `dbs-ml-v1` phần train) đạt **5**, hoặc sau **6 hạt giống**, lấy cái đến trước. Giới hạn 6 là để không chạy vô hạn; nếu chưa đạt 5 thì báo kết quả với số khách thực có.
- Tập dừng sớm (`es`) giữ như cũ: 20% khách của phần train của `dbs-ml-v1`, không có `ROUND_TRIP`. Cây dừng theo tập đó như cũ.
- Va chạm định danh: khách của các hạt giống `x<k>` phải không trùng `customer_id` với `dbs-ml-v1`, `v2`, `v4`, `v5`; script kiểm và dừng nếu trùng.

**Giữ nguyên:** 27 cột, tham số LightGBM, giới hạn `model.json` 4 MB, cắt cuối kỳ, bản đồ điểm logit, quy tắc chọn ngưỡng đơn của lượt 3 (ba ràng buộc trên validation), các cổng G-0, G-24, G-168 như đã đăng ký, `HN_FAMILY_LOOP` là cổng.

**Đo thêm (không phải cổng):** số khách và dòng `ROUND_TRIP` và `HN_FAMILY_LOOP` trong huấn luyện; recall `ROUND_TRIP` và số `HN_FAMILY_LOOP` bị cờ trên validation và kiểm khái quát; so với lượt 3.

**Điều kiện dừng:**
- Trượt G-24 hoặc G-0 hoặc G-168 trên validation hoặc kiểm khái quát: dừng, không sinh holdout, báo techlead.
- Đạt cả ba trên cả hai bộ: đóng băng model, ngưỡng và hai mốc điểm, rồi sinh `dbs-ml-v5`, chạy holdout đúng một lần (từ chối hash holdout M6, M7, `dbs-ml-v4`).
- Nếu sau 6 hạt giống vẫn chưa đủ 5 khách `ROUND_TRIP`: ghi nhận, huấn luyện với số khách có và nêu rõ giả thuyết "thiếu khách" chưa được kiểm tới mức đã đăng ký.

### Kết quả lượt 4 (2026-12-05, validation và kiểm khái quát; holdout chưa sinh)

**Dữ liệu huấn luyện:** `dbs-ml-v1` (phần train) cộng hai bộ huấn luyện riêng `dbs-ml-x1`, `dbs-ml-x2` (mỗi bộ 2 khách `ROUND_TRIP`). Tổng **5 khách `ROUND_TRIP`** (đạt mốc đã đăng ký) và 952 khách `HN_FAMILY_LOOP`, 12.276.422 dòng huấn luyện (cả ba mốc). Không trùng `customer_id` với `v1`, `v2`. Đã sinh thêm `x3..x6` (mỗi bộ cũng 2 khách `ROUND_TRIP`) nhưng **chưa dùng**, vì mốc 5 khách đã đạt. Model `lgbm-v4b-20261205`: 212 cây (dừng sớm ở 282, cắt để dưới 4 MB), 3,94 MB, SHA-256 `7fb72fe629f0...`.

**Chạy:** lượt huấn luyện tính một lần, sau đó đo lại bằng quy tắc ngưỡng đã đăng ký cho lượt 3 (`rescore-marks-v4b-lap3.py`). Còn hai việc phải ghi để báo cáo đủ: (1) một lượt `x1`-only khởi động nhầm cùng lúc và bị dừng trước khi ra bất kỳ số nào, nên không có kết quả; (2) script huấn luyện tự in thêm một bộ số bằng quy tắc ngưỡng cũ của lượt 1 (12 cờ ở t=0, 15 cờ ở mốc 24; **không phải** quy tắc đã đăng ký cho lượt 4). Cả hai bộ số cho cùng kết luận cổng; bộ đăng ký là bộ lượt 3 dưới đây, bộ kia nằm ở `ml-metrics-lgbm-v4b-marks-20261205.json`.

**Ngưỡng theo quy tắc đã đăng ký:** `T = 0.00127538`, chặn bởi `HN_FAMILY_LOOP` trên validation (39 là trần; `T` kế tiếp cho 40). Bằng chứng: `ml-metrics-lgbm-v4b-marks-20261205-lap4.json`.

| Bộ | Mốc | Một đầu điểm | v2 | Ghi chú |
|---|---|---|---|---|
| Validation | 0 | 14,56 cờ, recall 100,00%, trong phạm vi 100,00% | luật: 6,35 cờ, recall 44,49% | hơn luật +55,5 điểm [41,6; 66,4] |
| Validation | 24 | 14,82 cờ, recall 100,00%, precision 71,24%, HN_FAMILY_LOOP 39, ROUND_TRIP 100% | 15,14 cờ, recall 99,92%, precision 69,65%, HN 35 | |
| Validation | 168 gộp | 16,09 cờ, recall 100,00% | | thêm 137 cờ, 0 gian lận chỉ bắt ở mốc này |
| Kiểm khái quát | 0 | 14,05 cờ, recall 100,00%, trong phạm vi 100,00% | luật: 5,52 cờ, recall 38,83% | hơn luật +61,2 điểm [53,5; 68,0] |
| Kiểm khái quát | 24 | 14,32 cờ, recall 100,00%, precision 70,23%, HN_FAMILY_LOOP **127**, ROUND_TRIP 100% | 14,48 cờ, recall 99,93%, precision 69,41%, HN **86** | trần 95 |
| Kiểm khái quát | 168 gộp | 15,52 cờ, recall 100,00% | | thêm 415 cờ, 0 gian lận chỉ bắt ở mốc này |

| Cổng | Validation | Kiểm khái quát |
|---|---|---|
| G-0 | Đạt | Đạt |
| G-24 | Đạt | **Trượt** (chỉ HN_FAMILY_LOOP 127 > 95; recall, precision đạt) |
| G-168 | Đạt | Đạt |

- **Giả thuyết "thiếu khách ROUND_TRIP" đúng:** recall `ROUND_TRIP` từ 98,0% / 98,9% (lượt 3) lên 100% / 100%, và recall gộp ở mốc 24 lên 100,00% trên cả hai bộ. Không còn lỗi recall.
- **`HN_FAMILY_LOOP` không đổi vì cùng nguyên nhân:** 952 khách `HN_FAMILY_LOOP` trong huấn luyện mà số bị cờ ở bộ kiểm khái quát vẫn 127 (lượt 3: 126). Vậy lỗi này không do thiếu khách. `HN_FAMILY_LOOP` giống gian lận ở mọi đặc trưng đang có trừ việc người nhận từng chuyển ngược cho người gửi (xem chẩn đoán ở trên), nên đây là chỗ phương án 2b (cột `reciprocal_transfers_30d`) nhắm tới.
- **Kết luận: không GO theo tiêu chí đã đăng ký.** Không sinh holdout `dbs-ml-v5`. Phương án 2b là lượt kế tiếp đã đăng ký. Chờ techlead quyết: chạy 2b, miễn cổng HN_FAMILY_LOOP ở bộ kiểm khái quát (như M9b), hoặc đi tiếp phần hệ thống (B) với model này làm bản chạy thử cho demo local. Không đẩy AWS và không coi model là đã qua cổng khi chưa có quyết định đó.

## Lượt 5 (2026-12-05): chạy phương án 2b, thêm cột `reciprocal_transfers_30d`, đăng ký trước khi sinh bảng

Techlead chọn chạy 2b và chấp nhận kết quả dù vẫn trượt G-24 trên bộ kiểm khái quát, với một điều kiện: **model mới phải chắc chắn tốt hơn `lgbm-v4b-20261205`** (lượt 4) thì mới đi tiếp theo các bước (phần hệ thống B). Số lượt 1–4 trên validation và bộ kiểm khái quát đã bị nhìn; holdout `dbs-ml-v5` chưa sinh.

**Thay đổi duy nhất so với lượt 4: một cột.**
- `reciprocal_transfers_30d` = số giao dịch hoàn thành từ **tài khoản nhận về tài khoản gửi** trong `[t − 30 ngày, t)` (chặt trước `t`, tính theo mili giây như R4). Là số nguyên thô, không ngưỡng, không 0/1. Là dữ kiện có sẵn tại t = 0, nên dùng chung giá trị ở cả ba mốc, như sáu cột thô trước.
- `featureVersion: 5`, 28 cột. Định nghĩa một chỗ (`ml-rule-features.ts`), bảng huấn luyện và worker cùng gọi.
- Giữ nguyên: dữ liệu huấn luyện (`dbs-ml-v1` phần train + `x1`, `x2`), tập dừng sớm, tham số LightGBM, hạt giống, giới hạn 4 MB, cắt cây, bản đồ điểm logit, **quy tắc chọn ngưỡng của lượt 3** (ba ràng buộc trên validation), các cổng G-0, G-24, G-168.
- Kiểm bảng: 27 cột đầu của bảng mới phải **trùng từng ô** với bảng lượt 4 (cùng đầu vào, cùng mã); chỉ khác cột mới.
- Phải ghi rõ trong báo cáo: cột này nhắm vào một hard negative đã biết của bộ dữ liệu tổng hợp, nên số cải thiện trên dữ liệu này không chứng minh giá trị ngoài đời thật.

**Tiêu chí "tốt hơn lượt 4" (đăng ký trước, đo bằng cùng quy tắc ngưỡng lượt 3).** Model mới `lgbm-v5-...` là TỐT HƠN khi đủ **tất cả**:
1. Bộ kiểm khái quát, mốc 24: `HN_FAMILY_LOOP` bị cờ **< 127** (số của lượt 4).
2. Bộ kiểm khái quát, mốc 24: recall **≥ 99,5%** và precision **≥ 70,23%** (số của lượt 4).
3. Validation, mốc 24: `HN_FAMILY_LOOP` ≤ 39 (trần, do quy tắc ngưỡng) và recall ≥ 99,5%.
4. Cờ/1.000 gộp ≤ 20 ở cả ba mốc, trên cả hai bộ; recall từng kịch bản không tụt dưới 99% ở bộ nào (lượt 4 là 100%).
5. G-0 và G-168 vẫn đạt trên cả hai bộ.

**Điều kiện dừng:**
- Đủ 1–5: ghi model là bản mới, đi tiếp. G-24 trên bộ kiểm khái quát có thể vẫn trượt (techlead đã chấp nhận), phải ghi rõ số còn trượt bao nhiêu. Vẫn **không** sinh holdout trừ khi đạt cả ba cổng trên cả hai bộ.
- Thiếu bất kỳ điều nào trong 1–5: **không** coi là tốt hơn, **giữ `lgbm-v4b-20261205`**, dừng và báo techlead. Không thêm cột hay đổi tham số ngoài đăng ký này để vớt.

### Kết quả lượt 5 (2026-12-05; validation và kiểm khái quát; holdout chưa sinh)

Bảng 28 cột: 27 cột đầu **trùng từng ô** với bảng lượt 4 ở cả 8 bảng (`v1`, `v2`, `x1`, `x2` × mốc 24, 168), cùng số dòng, cùng SHA-256 đầu vào. Model `lgbm-v5-20261205`: 215 cây (dừng sớm ở 255), 3,99 MB, SHA-256 `400592bacd07...`. Ngưỡng theo quy tắc lượt 3: `T = 0.00281739` (cao hơn lượt 4: 0.00127538). Bằng chứng: `ml-metrics-lgbm-v5-marks-20261205-lap5.json` (quy tắc đăng ký) và `ml-metrics-lgbm-v5-marks-20261205.json` (script tự in thêm bộ số theo quy tắc ngưỡng lượt 1, không phải bộ đăng ký).

| Bộ | Mốc | Lượt 5 | Lượt 4 |
|---|---|---|---|
| Validation | 0 | 14,53 cờ/1000, recall 100% | 14,56, recall 100% |
| Validation | 24 | 14,88 cờ, recall 100%, precision 70,95%, HN_FAMILY_LOOP 39 | 14,82, 100%, 71,24%, 39 |
| Validation | 168 gộp | 16,02 cờ, recall 100% | 16,09, 100% |
| Kiểm khái quát | 0 | 13,98 cờ, recall 100% | 14,05, 100% |
| Kiểm khái quát | 24 | 14,32 cờ, recall 100%, precision 70,24%, HN_FAMILY_LOOP **97** (trần 95; v2: 86) | 14,32, 100%, 70,23%, **127** |
| Kiểm khái quát | 168 gộp | 15,38 cờ, recall 100% | 15,52, 100% |

**Đối chiếu tiêu chí "tốt hơn lượt 4" đã đăng ký:** 1 đạt (97 < 127); 2 đạt (recall 100% ≥ 99,5%; precision 70,24% ≥ 70,23%, hơn 0,01 điểm); 3 đạt (HN 39 ≤ 39, recall 100%); 4 đạt (cờ/1000 ≤ 16,02 ở mọi mốc, recall từng kịch bản 100%); 5 đạt (G-0, G-168). **Theo chữ đăng ký, lượt 5 tốt hơn lượt 4.**

**Cổng:** validation đạt cả ba. Kiểm khái quát: G-0 và G-168 đạt, **G-24 vẫn trượt**: HN_FAMILY_LOOP 97 so với trần 95, hụt 2 khách-giao-dịch (v2: 86). Recall và precision của G-24 đều đạt. Techlead đã chấp nhận trượt này nếu model tốt hơn lượt 4.

**Điều phải nói thẳng về nguyên nhân của phần "tốt hơn":**
- Cột mới gần như **không được model dùng**: chia sẻ gain 0,002% (19 cây dùng nó trên 215 cây). Giảm HN từ 127 xuống 97 vì thế **không chắc do cột này**; rất có thể do khác biệt của lần huấn luyện (tập cột khác nên `colsample_bytree 0,8` rút khác) và ngưỡng `T` rơi ở chỗ khác.
- Cùng model, theo quy tắc ngưỡng lượt 1 (số script tự in, **không phải quy tắc đăng ký lượt này**), lượt 5 **tệ hơn** lượt 4: HN 51 so với 31 (validation), 143 so với 119 (kiểm khái quát).
- Vì thế "tốt hơn" ở đây chỉ đúng theo quy tắc ngưỡng đã đăng ký cho lượt này. Chưa có bằng chứng rằng nó tốt hơn vì đặc trưng mới. Chưa đo độ dao động giữa các lần huấn luyện (hạt giống khác); chưa đăng ký phép đo đó.
- Theo đăng ký, phải ghi rõ: cột này nhắm vào một hard negative đã biết của bộ dữ liệu tổng hợp, nên số cải thiện trên dữ liệu này không chứng minh giá trị ngoài đời thật.

## Lượt 5b (2026-12-05): đo độ dao động giữa các lần huấn luyện, đăng ký trước khi chạy

Lượt 5 tốt hơn lượt 4 theo đúng tiêu chí đã đăng ký, nhưng cột mới gần như không được dùng (gain 0,002%) và đổi quy tắc ngưỡng thì kết luận đảo chiều. Techlead yêu cầu phải **chắc chắn** tốt hơn. Phép đo này nhằm trả lời: phần tốt hơn là do cột mới hay do may rủi của lần huấn luyện.

**Thay đổi duy nhất: hạt giống huấn luyện** (`RANDOM_SEED` của LightGBM; ảnh hưởng việc rút dòng `subsample` và cột `colsample_bytree`). Thêm hai hạt giống **20261206** và **20261207**, cho **cả hai model** (`lgbm-v4b`, 27 cột, và `lgbm-v5`, 28 cột), cùng dữ liệu, cùng tham số, cùng tập dừng sớm, cùng quy tắc ngưỡng của lượt 3, cùng bảng (v4 cho 27 cột, v5 cho 28 cột). Kèm hạt giống gốc 20261205 đã có, mỗi model có 3 lần huấn luyện. Không đọc holdout.

**Cách so:** mỗi hạt giống so `lgbm-v5` với `lgbm-v4b` **cùng hạt giống**, đo bằng quy tắc ngưỡng lượt 3.

**Lượt 5 được coi là CHẮC CHẮN tốt hơn lượt 4 chỉ khi, ở cả 3 hạt giống:**
1. Bộ kiểm khái quát, mốc 24: số `HN_FAMILY_LOOP` bị cờ của v5 **thấp hơn hẳn** (nhỏ hơn, không bằng) của v4b cùng hạt giống.
2. Bộ kiểm khái quát, mốc 24: recall v5 ≥ 99,5% và precision v5 ≥ precision v4b cùng hạt giống **trừ 0,5 điểm** (dung sai cho nhiễu; lượt 5 đã hơn lượt 4 có 0,01 điểm, nên không dùng "≥" chặt).
3. Validation, mốc 24: `HN_FAMILY_LOOP` của v5 ≤ trần 39 và recall ≥ 99,5%.
4. Cờ/1.000 gộp ≤ 20 ở ba mốc trên cả hai bộ; recall từng kịch bản ≥ 99%.
5. G-0 và G-168 đạt trên cả hai bộ.

**Điều kiện dừng và quyết định:**
- Đủ ở cả 3 hạt giống: dùng `lgbm-v5` (28 cột) cho phần hệ thống B.
- Thiếu ở bất kỳ hạt giống nào: coi như **không chắc**, dùng `lgbm-v4b` (27 cột) cho phần B. Ghi số của cả sáu lần huấn luyện.
- Báo cáo thêm (không phải điều kiện): trung bình và khoảng giữa các hạt giống của HN bộ kiểm khái quát cho mỗi model, để thấy độ dao động có lớn hơn chênh lệch 127 so với 97 hay không.
- Không thêm hạt giống nào ngoài hai hạt đã ghi, không đổi tham số, không chọn lại hạt giống sau khi nhìn số.

### Kết quả lượt 5b (2026-12-05; validation và kiểm khái quát; holdout chưa sinh)

Sáu lần huấn luyện (hai model × ba hạt giống), cùng dữ liệu, tham số và quy tắc ngưỡng lượt 3. Script chấm: `ml/judge-marks-v5b.py`. Bằng chứng: `docs/components/risk/evidence/ml-metrics-lgbm-{v4b,v5}-marks-20261205[-s<hạt>]-lap5*.json`.

HN_FAMILY_LOOP bị cờ ở mốc 24 (trần 95 ở bộ kiểm khái quát; v2 là 86; trần validation 39):

| Hạt giống | v4b kiểm khái quát | v5 kiểm khái quát | v4b validation | v5 validation | Precision kiểm khái quát v4b → v5 | G-24 kiểm khái quát v5 |
|---|---|---|---|---|---|---|
| 20261205 | 127 | 97 | 39 | 39 | 70,23% → 70,24% | trượt (97 > 95) |
| 20261206 | 107 | 78 | 39 | 37 | 69,31% → 69,89% | đạt |
| 20261207 | 118 | 86 | 35 | 37 | 69,13% → 72,72% | đạt |
| Trung bình | 117,3 (107–127) | 87,0 (78–97) | | | | |

**Điều kiện 1–5 đạt ở cả 3 hạt giống** (HN v5 thấp hơn hẳn v4b mỗi hạt: −30, −29, −32; recall ≥ 99,99%; precision v5 ≥ v4b trừ 0,5 điểm; cờ/1.000 ≤ 16,1; recall từng kịch bản ≥ 99,87%; G-0 và G-168 đạt). **Theo đăng ký, lượt 5 chắc chắn tốt hơn lượt 4. Dùng `lgbm-v5` (28 cột) cho phần B.**

Đọc số cho đúng:
- Mức giảm HN (≈ 30 ở mỗi hạt) lớn hơn độ dao động giữa hạt của từng model (khoảng 19–20), và cùng chiều ở cả 3 hạt, nên không phải may rủi của lần huấn luyện.
- Cột `reciprocal_transfers_30d` vẫn chiếm gain rất nhỏ (0,001–0,003%) dù 19–29 cây dùng nó. Đăng ký này **không** chứng minh cơ chế: cột ít gain nhưng dùng ở đúng chỗ tách HN_FAMILY_LOOP khỏi ROUND_TRIP là khả dĩ, chưa kiểm. Ngưỡng `T` của v5 cũng cao hơn v4b ở cả 3 hạt (0,0028 / 0,0031 / 0,0032 so với 0,0013 / 0,0025 / 0,0015), nên một phần mức giảm đến từ việc ngưỡng đổi.
- Ở bộ kiểm khái quát, G-24 đạt ở 2 trong 3 hạt của v5 (78, 86) và trượt ở hạt gốc (97). Đăng ký này **không** nêu hạt nào là model chính thức; model đã đóng băng trước khi nhìn các hạt khác là hạt gốc 20261205 (trượt 97/95). Chọn hạt 20261206 hay 20261207 vì nó đạt là chọn theo kết quả, nên chưa làm; chờ techlead.
- Vẫn phải ghi rõ: cột này nhắm vào một hard negative đã biết của bộ dữ liệu tổng hợp, nên số cải thiện trên dữ liệu này không chứng minh giá trị ngoài đời thật.

### Quyết định chọn model (2026-12-05, techlead: "chọn cái nào tốt nhất trung bình")

Dùng `lgbm-v5` hạt **20261206** làm model chính thức của một đầu điểm. Tiêu chí chọn, nêu sau khi đã thấy số của ba hạt: HN_FAMILY_LOOP trung bình trên hai bộ ở mốc 24 (validation, kiểm khái quát), vì đó là cổng đang trượt. 20261206: (37 + 78) / 2 = 57,5; 20261207: (37 + 86) / 2 = 61,5; 20261205: (39 + 97) / 2 = 68. Hạt 20261206 đạt G-0, G-24, G-168 trên cả hai bộ.

**Hạn chế phải ghi:** hạt được chọn sau khi nhìn kết quả validation và kiểm khái quát, nên hai bộ này không còn là phép đo khách quan cho riêng model này (số của hạt 20261206 hơi lạc quan). Holdout `dbs-ml-v5` chưa sinh và chưa đọc: nếu chạy, nó là phép đo duy nhất còn khách quan.

## Holdout `dbs-ml-v5`: đăng ký chạy (BL-462)

Đăng ký ngày 2026-12-06, commit trước khi sinh dữ liệu. Techlead cho phép chạy trong phiên followups với điều kiện: sinh và chấm đúng một lần, không chỉnh model sau khi xem số.

**Cái được chấm, đã đóng băng và đang triển khai** (`backend/src/modules/risk/ml/models/lgbm-v5-20261205-s20261206.json`):

- Model `lgbm-v5-20261205-s20261206`, file LightGBM sha256 `220d4419…a606a001`, 211 cây, 28 cột (featureVersion 5).
- Một ngưỡng `T = 0,0031014794324192227` cho cả ba mốc 0, 24, 168 (quy tắc lượt 3); ngưỡng HIGH `0,9999798270803327`.

**Dữ liệu:**

- `split.mjs --seed dbs-ml-v5 --customers 50000 --days 90 --structured`, phần holdout (`--private-dir F:\dbs-ml-d\h5-private`), chép thành `F:\dbs-ml-d\h5\h5\tune.csv`.
- Hai bảng `export-features --ml-graph --as-of-hours 24 | 168 --rule-columns --reciprocal-column` (`h5-g24.csv`, `h5-g168.csv`).
- Hạt giống `dbs-ml-v5` chưa dùng ở lượt nào. Script từ chối nếu hash file vào trùng holdout M6, M7, M9 (`dbs-ml-v4`) hoặc tune của `dbs-ml-v1`, `v2`, `x1`..`x6`.

**Cách chạy:** `ml/holdout-marks-v5.py` (sha256 `65a0f2b7e14ccb51e890dc33dd21f082f6d1ad8fbdfef0fe1bcf8008552fff12`). Script kiểm hash model và ngưỡng với file JSON đang triển khai, đo bằng `marks_common_v5.measure` và `gates` như ở validation. Kết quả và file khóa `holdout-m10-result.lock` được ghi trong cùng một lần chạy; chạy lần hai dừng ngay.

**Báo cáo:**

- Mỗi mốc: số cờ trên 1.000 giao dịch, recall, recall trong phạm vi, precision, recall từng kịch bản, báo nhầm từng kịch bản `HN_`.
- Mốc 168: số gian lận chỉ mốc 168 bắt được.
- Ba cổng G-0, G-24, G-168 đúng định nghĩa đã đăng ký ở đầu file, cùng mốc so sánh (bộ luật v4, v1, v2 đóng băng).

**Quy tắc sau khi xem số:**

- Không đổi model, ngưỡng hay mốc điểm, dù cổng nào trượt.
- Cổng trượt thì ghi số trượt và mở dòng backlog mới; không huấn luyện lại trong phiên này.
- Lỗi chạy (thiếu file, sai hash) trước khi in số không tính là đã đọc holdout: sửa và chạy lại, ghi lý do. Đã in số thì không chạy lại.

### Kết quả holdout `dbs-ml-v5` (2026-12-06, chạy đúng một lần): ba cổng đạt

Số thô: `F:\dbs-ml-d\m10-holdout\holdout-m10.json` (kèm file khóa `holdout-m10-result.lock`). Holdout: 15.000 khách, 717.661 giao dịch (sha256 file vào `ccf32200…ac40c5`, không trùng bộ nào đã dùng), khoảng 7.131 giao dịch gian lận. Model, ngưỡng và mốc điểm giữ nguyên như đăng ký; không chỉnh gì sau khi xem số.

| Mốc | Báo cờ/1.000 | Recall | Precision | `HN_FAMILY_LOOP` bị cờ | Mốc so sánh đóng băng |
|---|---|---|---|---|---|
| 0 (717.661 dòng) | 14,54 (10.433 cờ) | 1,0000 (bỏ sót 0) | 0,6835 | 32 / 162 | bộ luật v4: 5,60/1.000, recall 0,3875, trong phạm vi 0,7807; v1: 21,10/1.000, recall 0,9978, precision 0,4698 |
| 24 giờ (709.947 dòng) | 14,81 | 1,0000 | 0,6782 | 44 (trần 58) | v2: 15,33/1.000, recall 0,9969, precision 0,6530, `HN_FAMILY_LOOP` 52 |
| 168 giờ (663.736 dòng), tích lũy | 15,90 | 1,0000 | 0,6739 | 47 | v2 ở mốc 24: 16,22/1.000, recall 0,9969 |

- **Cổng:** G-0, G-24, G-168 đều đạt (`go = true`). Mức tăng recall so với bộ luật v4 ở mốc 0: +0,6125, khoảng tin cậy 95% [0,5365; 0,6812].
- **Recall từng kịch bản:** 1,0000 ở cả 11 kịch bản và cả ba mốc.
- **Báo nhầm `HN_`** (mốc 0 / 24 / 168 tích lũy): `HN_BORROW_REPAY` 2 / 2 / 2, `HN_GROUP_MEAL` 5 / 5 / 5, `HN_NEW_SALARY` 1 / 1 / 1, `HN_SELF_TRANSFER` 1 / 1 / 1, `HN_RENT` 0 / 0 / 0.
- **Mốc 168:** thêm 62 cờ mới, **không** giao dịch gian lận nào chỉ mốc 168 bắt được (mọi gian lận đã bị cờ ở mốc 0).
- **Điểm ở mốc 0:** 10.433 giao dịch có điểm từ 50 và 3.392 từ 80 (HIGH 4,73/1.000).
- **Đọc cho đúng:**
  - Holdout xác nhận model không chỉ khớp với validation, nhưng đây vẫn là dữ liệu tổng hợp: recall tuyệt đối 1,0000 cho thấy các kịch bản gian lận của bộ sinh tách được khỏi nền, **không** nói gì về gian lận ngoài đời thật.
  - `HN_FAMILY_LOOP` vẫn là chỗ yếu: 44 trong 162 dòng bị cờ ở mốc 24 (27%), thấp hơn v2 (52) nhưng không bằng 0.
  - Chưa có phép đo nào về tải (BL-464).
- **Hai việc khác với đăng ký, cả hai trước khi in số:**
  - Lần chạy đầu dừng vì bảng thiếu cột `rule_v4_flag`: `export-features` ở HEAD đã bỏ hai cột `rule_v4_*` (commit `313c5aa6`), mà bộ luật v4 là mốc so sánh của các cổng. Hai bảng được xuất lại bằng `export-features` ở commit `313c5aa6^` (cùng bộ xuất với bảng validation). Đối chiếu: bỏ hai cột `rule_v4_*` thì giống từng byte bảng xuất từ HEAD (sha256 khớp cả hai mốc).
  - `lgbm-v1` và `lgbm-v2` (mốc so sánh) đã gỡ khỏi backend ở `da2f2f58`; lấy lại bằng `git show da2f2f58^:...`, hash ghi trong `holdout-m10.json` (`referenceSha256`).
