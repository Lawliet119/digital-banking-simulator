# Kịch bản đo tải bản 2: mô hình tải theo phiên người dùng, dân số khách thật, kịch bản chuẩn

> **Status:** Draft (đặc tả; harness chưa làm, xem §6; đã audit ở §8 và chốt thứ tự local trước, AWS sau ở §9, 2026-12-06) · **Owner:** Dev (phiên Techlead) · **Cập nhật:** 2026-12-05 (viết lại cho bộ luật v7, [ADR-21](../adr/0021-one-score.md): một điểm do model chấm, không còn sáu luật) · **Thay cho:** mô hình «80 % đọc / 20 % chuyển, 3 khách» của các báo cáo [02](../components/load-tests/02-ket-qua-tai-cloud-2026-11-21.md)–[10](../components/load-tests/10-ket-qua-m9-2026-12-05.md) · **Dùng cho:** phiên đo AWS kế tiếp (báo cáo 11) và chương đánh giá hiệu năng của technical report

## 0. Vì sao phải viết lại kịch bản

Các lượt đo từ 21/11 đến 05/12 dùng **một** mô hình tải:

- **Hai loại request.** k6 gửi `GET` số dư hoặc lịch sử (80 %) và `POST /v1/transfers` (20 %).
- **Ba khách.** Họ chuyển vòng A → B → C → A, mỗi lệnh 1.000 đ.
- **Một nhịp đều.** `constant-arrival-rate` giữ đúng 12, 60 hoặc 120 request/giây.

Mô hình này đủ để đo đường tiền, nhưng **không đủ** cho một technical report:

| Điểm yếu | Hậu quả đã thấy | Nguồn |
|---|---|---|
| Ba khách gửi 24 lệnh/giây, tức 8 lệnh/giây mỗi khách | Bộ luật v6 gắn cờ gần 100 % giao dịch (luật R1 trúng từ lệnh thứ 3 trong 10 phút; từ v7 mật độ lệnh là cột `tx_count_10m` của model, chưa đo nó đẩy điểm bao nhiêu); worker làm việc của ca xấu nhất, số «giao dịch → quyết định» không đại diện | [báo cáo 10](../components/load-tests/10-ket-qua-m9-2026-12-05.md) §4.1 |
| Đồ thị chỉ có 3 đỉnh với hàng chục nghìn cạnh song song | Rule đồ thị bắn mọi giao dịch (`graph_alerts` 185.389 dòng), truy vấn Neo4j bùng nổ tổ hợp | báo cáo 10 §4.2 |
| Không có hành trình người dùng (đăng nhập, tra số tài khoản, hạn mức, thông báo) | Không đo được endpoint mà người dùng thật gọi nhiều nhất; không nói được «một phiên chuyển tiền mất bao lâu» | `openapi.json` |
| 20 % ghi là **cận trên** của BRD, không phải giả định | Số tải thiết kế bị hiểu sai là tỉ lệ thật | [BRD](../BRD.md) §5.1, dòng «Lệnh chuyển tiền ở tải thiết kế: cận trên» |
| Không có giao dịch gian lận có đáp án | Không đo được tỉ lệ cờ trên giao dịch sạch (NFR-FRD-02), thời gian tới cờ **thật** (NFR-FRD-01), cờ của mốc 1 ngày / 7 ngày | báo cáo 10 §4.2 |
| Mỗi bài chỉ là một mức tải phẳng | Thiếu các loại kịch bản chuẩn: ramp tìm điểm gãy, spike, soak, chèn lỗi | |

Tài liệu này đặc tả lại toàn bộ kịch bản. Mỗi kịch bản có cùng một khung (§4), để mỗi khối chép thẳng thành một mục của technical report.

## 1. Mô hình tải suy ra từ BRD

### 1.1 Giả định gốc (BRD §2, §5)

| Mã | Giả định |
|---|---|
| A-1 | 50.000 khách đăng ký, **5.000 khách hoạt động mỗi ngày** |
| A-2 | Mỗi khách hoạt động gửi **khoảng 20 yêu cầu/ngày**, trong đó **khoảng 2 lệnh chuyển tiền** |
| A-3 | Giờ cao điểm tải gấp **khoảng 10 lần** trung bình |

Suy ra (BRD §5.1):
- **tải trung bình** = 5.000 × 20 / 86.400 ≈ 1,2 RPS;
- **cao điểm** ≈ 12 RPS;
- **tải thiết kế** = 10 × cao điểm ≈ 120 RPS.

Tỉ lệ chuyển tiền **theo A-2** là 2 / 20 = **10 %** yêu cầu, không phải 20 %.

### 1.2 Hành trình (journey): đơn vị của tải

Một lần k6 chạy là **một phiên của một khách**: một chuỗi request nối tiếp, theo đúng thứ tự của màn hình web. Đường dẫn lấy từ `docs/deliverables/openapi.json`.

| Mã | Hành trình | Chuỗi request | Số request | Số lệnh chuyển |
|---|---|---|---:|---:|
| J1 | Xem tài khoản | `GET /v1/accounts` → `GET /v1/accounts/{id}` → `GET /v1/accounts/{id}/transactions?limit=20` → `GET /v1/notifications?limit=20` | 4 | 0 |
| J2 | Chuyển tiền | `GET /v1/accounts` → `GET /v1/accounts/{id}` → `GET /v1/accounts/lookup?accountNumber=…` → `GET /v1/accounts/{id}/limits` → `POST /v1/transfers` (có `Idempotency-Key` và PIN) → `GET /v1/transfers/{transferId}` → `GET /v1/notifications?limit=20` | 7 | 1 |
| J3 | Xem thống kê | `GET /v1/accounts` → `GET /v1/insights/summary?days=30` → `GET /v1/accounts/{id}/transactions?limit=20&cursor=…` (trang 2) | 3 | 0 |

Đăng nhập (Cognito) **không** nằm trong tải. Token được cấp trước khi chạy (§5.3), vì Cognito là dịch vụ ngoài, không phải hệ thống được đo.

**Tỉ trọng hành trình**, chọn để tỉ lệ chuyển tiền khớp A-2:

| | J1 | J2 | J3 |
|---|---:|---:|---:|
| Tỉ trọng phiên | 35 % | 55 % | 10 % |

Tính theo tỉ trọng trên:
- **Số request trung bình một phiên** R = 0,35 × 4 + 0,55 × 7 + 0,10 × 3 = **5,55**.
- **Tỉ lệ chuyển tiền** = 0,55 / 5,55 = **9,9 %** ≈ 10 % (khớp A-2).

| Tải (RPS) | Phiên/giây (RPS ÷ 5,55) | Lệnh chuyển/giây | Đọc/giây |
|---:|---:|---:|---:|
| 12 (cao điểm) | 2,16 | 1,19 | 10,8 |
| 60 | 10,8 | 5,95 | 54,1 |
| 120 (thiết kế) | 21,6 | **11,9** | 108,1 |
| 240 (2 × thiết kế) | 43,2 | 23,8 | 216,2 |

**Biến thể «ghi nặng» (W).** Giữ một bài theo đúng mô hình cũ ở 120 RPS: 20 % là `POST /v1/transfers`, tức 24 lệnh/giây, đây là cận trên của BRD. Có hai lý do:
- mô hình mới không được phép làm nhẹ đi chuẩn của NFR-PERF-01;
- số mới phải so được với báo cáo 08 và 10.

Biến thể này cũng dùng dân số §1.4, **không** dùng 3 khách.

### 1.3 Phân phối dữ liệu trong một hành trình

| Đại lượng | Phân phối | Lý do |
|---|---|---|
| Số tiền chuyển | log-normal, trung vị 300.000 đ, σ = 1,0, cắt trong [10.000; 9.000.000] đ | Đa số chuyển nhỏ, vài lệnh lớn. Trần 9 triệu nằm dưới 10 triệu: mọi tài khoản của bài đo đều mới (dưới 24 giờ tuổi) và `account_age_hours` cùng `amount_to_balance` là cột của model, nên lệnh sạch không được giống mẫu «tài khoản mới chuyển số tiền lớn» một cách giả tạo. P(số tiền > 5 × trung vị) ≈ 5,4 %: lệnh lớn so với thói quen xuất hiện thỉnh thoảng (cột `amount_to_median_30d`); số cờ do nó là đại lượng cần đo, không giả định |
| Người nhận | mỗi khách có **danh bạ cố định 4 người nhận**, bốc ngẫu nhiên (có seed) trong dân số khi chuẩn bị. Mỗi lệnh chọn đều một người trong danh bạ | Chuyển cho người quen là thói quen phổ biến. Danh bạ 4 người giữ `new_recipients_1h` thấp với khách sạch (luật R5 cũ cần từ 5 người nhận **mới** trong 60 phút) |
| Khách thực hiện J2 | **xoay vòng tất định** trên dân số đã xáo trộn: phiên J2 thứ k dùng khách `perm[k mod P]` | Hai lệnh của cùng một khách cách nhau đúng P / (lệnh/giây) giây (§1.4) |
| Khách thực hiện J1, J3 | Zipf (s = 1,1) trên dân số: 20 % khách chiếm khoảng 89 % lượt xem (trên 8.000 khách; đã chốt giữ s = 1,1 theo A1) | Xem nhiều không đổi cột nào của model, nên mô phỏng được độ lệch của người dùng thật |
| Nhịp đến | `constant-arrival-rate` theo **phiên/giây**, không có thời gian nghĩ giữa các bước | k6 phát phiên đều, **không phải Poisson**. Thời gian nghĩ của người thật không đổi số request/giây tới server, chỉ đổi số kết nối đồng thời; điều này ghi ở §7 |
| Thời điểm số dư | mỗi khách được nạp 50.000.000 đ khi chuẩn bị | Một khách chuyển tối đa khoảng 32 lệnh trong 3 giờ (trung bình khoảng 500.000 đ), nên `amount_to_balance` luôn thấp (luật R6 cũ từ 90 % số dư) và không chạm hạn mức ngày 200 triệu |

### 1.4 Dân số khách: vì sao 8.000

Điều kiện để giao dịch sạch giữ `tx_count_10m` thấp (ngưỡng của luật R1 cũ ở v6: `maxTransfers` 2, cửa sổ 10 phút; v7 không còn ngưỡng cứng, model tự cân): mỗi khách có tối đa 2 lệnh trong 600 giây bất kỳ. Giữ điều kiện này để số cờ trên giao dịch sạch phản ánh model chứ không phản ánh mật độ do harness tự tạo.

- Với xoay vòng tất định, khoảng cách giữa hai lệnh của một khách là P / T giây, với P là số khách và T là số lệnh mỗi giây.
- Điều kiện thành 2 × P / T > 600, tức **P > 300 × T**.

| Kịch bản | T (lệnh/giây) | P tối thiểu | P = 8.000 cho khoảng cách |
|---|---:|---:|---:|
| Tải thiết kế 120 RPS (mix phiên) | 11,9 | 3.570 | 672 s |
| Biến thể W và stress 240 RPS | 24 | 7.200 | **333 s** (vẫn tối đa 2 lệnh trong 600 s) |
| Ramp trên 269 RPS (T > 26,7) | > 26,7 | > 8.000 | < 300 s: **`tx_count_10m` của giao dịch sạch bắt đầu vượt 2** |

Vì vậy chọn **P = 8.000 khách sạch**:
- gần với 5.000 khách hoạt động/ngày của A-1;
- đủ cho mọi kịch bản tới 2 × tải thiết kế.

Trên 269 RPS, cờ do mật độ lệnh trên giao dịch sạch là hệ quả có thể dự đoán, nên báo cáo tách riêng thành «cờ do mật độ tải» (§3.3), không gộp vào tỉ lệ cờ sai.

Thêm vào dân số sạch:
- **200 «tác nhân gian lận»** (§2), tách khỏi dân số sạch;
- **1 tài khoản thương nhân** cho kịch bản tài khoản nóng (KB-04);
- **3 nhân viên** (operator);
- nhóm fan-in của kế hoạch cũ (quỹ, điểm cứu trợ, 200 người ủng hộ) **chỉ** khi chạy KB-05.

## 2. Giao dịch gian lận có đáp án (fraud injection)

Mục tiêu:
- đo hệ thống phát hiện **trong lúc chịu tải**, trên các mẫu có đáp án biết trước;
- và đo tỉ lệ cờ trên giao dịch sạch.

Mẫu dựng **từ mô tả hành vi** mà sáu luật cũ nhắm tới (nay là cột của model) và **từ ba mẫu đồ thị** trong `backend/src/modules/risk/graph/neo4j/neo4j-alerts.ts`. **Không** dùng `load-tests/fraud-dataset/`: tập đó dành cho đánh giá ngoại tuyến, đọc nó là rò nhãn.

| Mẫu | Dựng thế nào (tác nhân A, B, C… là tài khoản riêng của nhóm 200) | Ở t = 0 | Ở mốc 1 ngày / 7 ngày |
|---|---|---|---|
| `VELOCITY_BURST` | A chuyển 3 lệnh trong 60 giây cho danh bạ của mình | **chưa biết**: đo điểm và có cờ hay không | model chấm lại; ghi điểm từng mốc |
| `MULE_FANOUT` | A chuyển cho 6 người nhận chưa từng nhận từ A, trong 5 phút | **chưa biết**: đo điểm và có cờ hay không | như trên |
| `ATO_DRAIN` | A (tài khoản dưới 24 giờ tuổi, số dư 13 triệu) chuyển 12 triệu | **chưa biết**: đo điểm và có cờ hay không | như trên |
| `LAYERING_CYCLE` | A → B → C → A trong 10 phút, mỗi bước giữ ≥ 95 % số tiền (5,0 / 4,9 / 4,8 triệu) | đồ thị là NaN ở t=0; đo điểm và có cờ hay không | cảnh báo đồ thị `LAYERING_CYCLE`; điểm mốc 1 ngày và 7 ngày dùng đặc trưng đồ thị, cờ `MODEL` nếu ≥ 50 |
| `SMURF_GATHER` | S chuyển cho 5 «la» M1..M5, mỗi la chuyển tiếp cho D trong 30 phút | **chưa biết**: đo điểm và có cờ hay không | cảnh báo `SMURF_GATHER` |
| `PASS_THROUGH` | A → R 3.000.000 đ, R → W 2.980.000 đ (± 1 %) trong 10 phút | đồ thị là NaN ở t=0; đo điểm và có cờ hay không | cảnh báo `PASS_THROUGH` |

**Tần suất** trong một plateau 15 phút ở 120 RPS:

| Mẫu | Số lần | Lệnh |
|---|---:|---:|
| `VELOCITY_BURST` | 15 | 45 |
| `MULE_FANOUT` | 7 | 42 |
| `ATO_DRAIN` | 3 | 3 |
| `LAYERING_CYCLE` | 5 | 15 |
| `SMURF_GATHER` | 3 | 30 |
| `PASS_THROUGH` | 5 | 10 |
| **Tổng** | | **≈ 145 lệnh, khoảng 1,3 % của 10.700 lệnh sạch** |

Mỗi lần chèn ghi vào **manifest đáp án** (`injected.jsonl`): mẫu, thời điểm, các `transferId` trả về từ API và **nhãn là giao dịch gian lận**. Dưới v7 không còn đáp án «luật nào trúng»; đáp án là nhãn, và điểm từng mốc là kết quả đo (đối chiếu với cờ trên 1.000 giao dịch ≤ 20 của NFR-FRD-02). Script đánh giá (§6, P0-C) nối manifest với `fraud_flags`, `delayed_risk_scores`, `graph_alerts` để ra:
- **Phát hiện ở t = 0.** Số mẫu chèn có cờ, và thời gian từ giao dịch tới cờ (p50 / p95 / max). Đây là số **thật** cho NFR-FRD-01; báo cáo 08 phải dùng thời gian tới quyết định thay thế.
- **Tỉ lệ cờ trên giao dịch sạch.** Số cờ trên 1.000 lệnh **không** nằm trong manifest, so với NFR-FRD-02 (≤ 20/1.000). Tách riêng «cờ do mật độ tải» (trên 269 RPS, §1.4).
- **Kết quả mốc 1 ngày / 7 ngày.** Với mỗi giao dịch, mỗi mốc có chấm hay không, độ trễ chấm so với mốc, kết quả mở cờ hoặc xác nhận cờ.
- **Cảnh báo đồ thị.** Số cảnh báo khớp mẫu chèn, số cảnh báo ngoài manifest, và độ trễ từ lệnh cuối của mẫu tới cảnh báo.

## 3. Đại lượng đo và cách đọc

### 3.1 Theo từng request và từng hành trình (k6)

- **Mọi request** gắn tag `journey` (J1/J2/J3/W/INJ/OPS), `step` (tên endpoint theo dạng openapi) và `plateau`.
- **Từ mỗi tag:** p50 / p95 / p99 / max của độ trễ, số request, và lỗi theo mã (0 = timeout, 5xx, 503 vách ngăn, 503 chờ khóa, 503 pool, theo BL-459; 429 ngoài KB-07 tính là lỗi).
- **Thời gian cả hành trình** J2 (từ `GET /v1/accounts` tới `GET /v1/notifications`): p95. Thời gian người dùng thấy là tổng của các bước nối tiếp.
- **Từng phút:** p95 chuyển tiền, chỉ tính khung có từ 500 mẫu (như các báo cáo trước).
- `dropped_iterations` = 0, nếu không thì k6 thiếu VU và lượt đó vô hiệu.

### 3.2 Đường bất đồng bộ

| Đại lượng | Nguồn |
|---|---|
| Giao dịch → quyết định t = 0 (mọi lệnh), giao dịch → cờ (lệnh có cờ) | `flag-latency.json` (DBS-174), mở rộng theo manifest |
| Độ trễ chấm lại = `delayed_risk_scores.scored_at` − (`transfers.created_at` + mốc), theo mốc 24 giờ và 168 giờ | SQL sau lượt (P0-H) |
| Số giao dịch tới hạn chưa chấm và tuổi cũ nhất | gauge `graph_delayed_oldest_due_age_seconds` (BL-458), SQL `FIND_DUE_TRANSFERS_SQL` |
| Độ sâu và tuổi tin cũ nhất của từng hàng SQS (`risk-events`, `graph-events`, `notification-events`, DLQ) | CloudWatch `ApproximateNumberOfMessagesVisible`, `ApproximateAgeOfOldestMessage` |
| Tuổi outbox, tuổi ghi có trễ | gauge sẵn có |

### 3.3 Tài nguyên

| Thành phần | Đại lượng | Nguồn |
|---|---|---|
| api, worker-risk, worker-graph và container Neo4j của nó (sau khi tách, mục 7.6 của bàn giao) | CPU, bộ nhớ trung bình và đỉnh theo phút; số task theo thời gian | CloudWatch `AWS/ECS`; bật **Container Insights** trong phiên đo để tách theo container |
| RDS | CPU, `DatabaseConnections`, `ReadIOPS`, `WriteIOPS`, `CommitLatency` | `AWS/RDS` |
| PostgreSQL | 25 truy vấn tốn nhất theo delta, riêng câu khóa tài khoản, câu PIN, truy vấn đặc trưng ML, `INSERT graph_alerts`, `settle_pending_credits` | `pg_stat_statements` (`pgss.sh`), chụp sát đầu và cuối mỗi plateau |
| Neo4j | thời gian truy vấn đặc trưng và cảnh báo (p95), số truy vấn timeout | log worker (sau BL-458 có mã lỗi), metric `risk_graph_feature_ms` |
| Valkey | `EngineCPUUtilization`, `CurrConnections`, `Evictions` | `AWS/ElastiCache` |
| Alarm | alarm nào kêu, lúc nào | `describe-alarm-history` (còn đọc được sau khi hủy stack) |

### 3.4 Đúng đắn

- Bất biến sổ cái DBS-69 (`invariantExit`) sau mọi lượt, chạy bằng role chỉ-đọc riêng (BL-456).
- `duplicate`: không ghi trùng.
- Số `POST /v1/transfers` trả 201 bằng số dòng `transfers` mới (k6 so với SQL).
- Số Cognito: 21 người dùng trước phiên, 21 sau khi dọn.

## 4. Danh mục kịch bản

Mỗi khối có cùng các trường: mục tiêu, NFR, tải, trạng thái DB lúc bắt đầu, thời lượng, tiêu chí đạt, điều kiện dừng sớm. Cấu hình chung đóng băng ở §5.

### KB-00 Smoke

| | |
|---|---|
| Mục tiêu | Harness, token, manifest và postflight chạy đúng trước khi tốn tiền |
| Tải | Mix phiên ở 2 RPS, 2 phút; mỗi mẫu chèn một lần |
| Đạt | 0 lỗi; mỗi mẫu chèn có trong manifest; bất biến PASS |
| Dừng | Bất kỳ lỗi nào: sửa rồi chạy lại, không đi tiếp |

### KB-01 Làm ấm (warm-up)

| | |
|---|---|
| Mục tiêu | Có lịch sử trong DB trước khi đo: cache, buffer, thống kê bảng, lịch sử 30 ngày của truy vấn đặc trưng (BL-413). **Không có đường ghi hợp lệ để lùi ngày** (`transfers.created_at` do DB đặt), nên lịch sử phải tạo bằng tải thật |
| Tải | Mix phiên 60 RPS, 30 phút: khoảng 10.700 lệnh, tương đương khoảng 1 ngày của BRD (10.000 lệnh/ngày) |
| Ghi nhận | Số đo của KB-01 ghi vào báo cáo nhưng **không** dùng để phán NFR |
| Trạng thái sau | Khoảng 10.700 giao dịch, mỗi khách khoảng 1,3 lệnh; đồ thị 8.000 đỉnh, bậc ra tối đa 4 |

### KB-02 Tải bậc thang (chính)

| | |
|---|---|
| Mục tiêu | Chứng minh NFR-PERF-01 (p95 chuyển < 300 ms, p99 < 1 s), NFR-PERF-02 (p95 xem < 150 ms), NFR-SCAL-01 (120 RPS 15 phút, lỗi < 0,1 %), NFR-FRD-01 (cờ p95 < 5 s), NFR-FRD-02 (≤ 20 cờ/1.000 trên lệnh sạch) |
| Tải | Mix phiên J1/J2/J3 ở 12 → 60 → 120 RPS, mỗi bậc 15 phút, nghỉ 10 giây giữa các bậc; chèn gian lận theo §2 (tần suất tỉ lệ với tải) |
| Trạng thái DB | Sau KB-01 |
| Sau tải | **Cửa sổ xả 25 phút không tải** (mốc 168 giờ nén = 21 phút, cộng biên), đo độ trễ chấm lại của mọi giao dịch KB-02 |
| Đạt | Mỗi bậc: lỗi < 0,1 %, 0 dropped, p95/p99 chuyển trong ngưỡng, p95 từng phút < 300 ms ở 15/15 khung, p95 mọi endpoint đọc < 150 ms; quyết định t = 0 p95 < 5 s; cờ trên mẫu chèn p95 < 5 s; cờ trên lệnh sạch ≤ 20/1.000; chấm lại mốc 24 giờ p95 < 60 s sau mốc; mốc 168 giờ: ghi số (chưa đặt ngưỡng) |
| Dừng sớm | Lỗi > 5 % trong 2 phút, hoặc bất biến FAIL |

### KB-03 Biến thể ghi nặng (W)

| | |
|---|---|
| Mục tiêu | Cận trên của BRD (24 lệnh/giây ở 120 RPS), so được với báo cáo 08 và 10 |
| Tải | 120 RPS, 80 % `GET` số dư hoặc lịch sử, 20 % `POST /v1/transfers`, khách theo xoay vòng §1.3 trên dân số 8.000 (khoảng cách 333 s, `tx_count_10m` không vượt 2); 15 phút |
| Đạt | Như NFR-PERF-01, NFR-SCAL-01 |
| Ghi chú | Khác 08 và 10 ở dân số (8.000 so với 3) và cách chấm (một điểm của model, v7): báo cáo ghi cả hai số, không trộn |

### KB-04 Tài khoản nóng (NFR-SCAL-02)

| | |
|---|---|
| Mục tiêu | 20 lệnh/giây vào **một** tài khoản vẫn đúng, p95 < 1 s |
| Tải | Thương nhân M nhận 20 lệnh/giây từ dân số sạch xoay vòng trong 15 phút, **cộng** nền mix phiên 60 RPS (tổng T = 25,95 lệnh/giây → khoảng cách thực 308 s với P = 8.000, biên 16 s theo A3; đo thêm `tx_count_10m` thực tế của lệnh sạch). **Đúng một** lệnh điều khiển (báo cáo 10 lỡ chạy chồng hai lượt) |
| Biến thể KB-04b | Một nguồn → một đích 20/s, như các báo cáo cũ, để giữ số so sánh và đo BL-413 (lịch sử 30 ngày của nguồn nóng lên khoảng 18.000 dòng sau 15 phút) |
| Đạt | p95 chuyển vào M < 1 s, lỗi < 0,1 %, 503 phân loại được (BL-459), bất biến PASS, số dư M khớp tổng lệnh 201 |

### KB-05 Quỹ nhận ủng hộ (fan-in, ADR-17)

Theo [kế hoạch cũ](2026-12-02-load-test-plan.md) mục 7: các pha 50 → 100 → 200 → 300 → 400 lệnh/giây vào một quỹ, 5 đợt bùng 500/s, quỹ chi mỗi phút, nền 120 RPS. Thay nền bằng mix phiên §1.2. Điều kiện chạy: P0-1..P0-3 của kế hoạch cũ đã xong (ghi có trễ trong harness, postflight chờ `pending_credits`).

### KB-06 Trùng lặp (idempotency)

61 loạt × 10 bản sao song song cùng `Idempotency-Key`, mỗi loạt thêm một bản đổi số tiền (422). Giữ như cũ. **Đạt:** mọi bản sao trả cùng thân, 0 giao dịch trùng.

### KB-07 Giới hạn tốc độ (chức năng)

**Giới hạn mặc định:** 10 lệnh/phút/khách, 20 tra cứu/phút/khách, 100 request/phút/IP. Bài này chạy trước khi nâng giới hạn theo IP.

**Đạt:**
- 10 lệnh 201 rồi 429;
- 20 tra cứu rồi 429;
- 100 request rồi 429;
- có `Retry-After`.

### KB-08 Tìm điểm gãy (breakpoint, ramp)

| | |
|---|---|
| Mục tiêu | Mức tải mà hệ thống bắt đầu vi phạm NFR, và **thành phần nào gãy trước** |
| Tải | Mix phiên `ramping-arrival-rate` từ 120 RPS, cộng 30 RPS mỗi 3 phút tới 360 RPS hoặc tới điều kiện dừng; api **bật tự co giãn** (2–6 task) để đo cả phản ứng scale |
| Dừng | Lỗi > 1 % trong 1 phút, hoặc p95 chuyển > 1 s trong 2 phút liên tiếp (k6 `abortOnFail`) |
| Kết quả | Bậc cuối còn đạt NFR, bậc gãy, thành phần bão hòa (CPU 90 % trở lên, pool, khóa, hàng đợi) theo thời gian; từ 269 RPS (bốn bậc cuối: 270, 300, 330, 360 RPS) tách «cờ do mật độ tải» (§1.4) |

### KB-09 Đột biến (spike) và hồi phục

| | |
|---|---|
| Mục tiêu | Hệ thống chịu cú tăng đột ngột và **tự hồi phục** |
| Tải | Mix phiên 12 RPS 3 phút, tăng lên 240 RPS trong 10 giây, giữ 3 phút, về 12 RPS và theo dõi 10 phút |
| Đạt | Trong lúc tăng: lỗi < 1 %, không mất giao dịch (bất biến PASS). Sau khi về 12 RPS: quyết định t = 0 về dưới 5 s trong 5 phút; hàng `risk-events` và `graph-events` xả hết trong 10 phút |
| Ghi | Thời gian hồi phục, số task api và worker theo thời gian |

### KB-10 Chạy dài (soak), tùy chọn, có chi phí

**Tải:** mix phiên 60 RPS trong 2 giờ, có chèn gian lận.

**Mục tiêu:** tìm những lỗi chỉ lộ ra theo thời gian:
- rò bộ nhớ (api, worker, Neo4j);
- độ trễ trôi lên khi lịch sử lớn dần (BL-413);
- hàng chấm lại có ở trạng thái ổn định không, tức số tới hạn chưa chấm không tăng mãi.

**Đạt:**
- p95 chuyển giờ thứ 2 không vượt quá 1,5 lần giờ thứ 1;
- bộ nhớ task không tăng đều;
- gauge tới hạn chưa chấm dưới 15 phút suốt lượt.

### KB-11 Chèn lỗi giữa tải, tùy chọn

Nền mix phiên 60 RPS, mỗi sự cố cách nhau 10 phút:

| Sự cố | Cách tạo | Đạt khi |
|---|---|---|
| (a) Mất một task worker-risk | `aws ecs stop-task` | Không mất sự kiện; quyết định t = 0 về dưới 5 s trong 3 phút |
| (b) Mất Neo4j | ECS Exec vào container `neo4j` của worker-graph, dừng tiến trình; ECS khởi động lại riêng container này (`restartPolicy`, không essential) | Đường tiền không ảnh hưởng; graph-sync và chấm lại tự nạp lại đồ thị; không giao dịch nào bị chấm sai `inGraph = false` |
| (c) Redis chết | `redis-fault` sẵn có (DBS-167) | Như báo cáo 05 |
| (d) RDS failover | `reboot-db-instance --force-failover` | Lỗi chỉ trong cửa sổ failover; ghi thời gian gián đoạn; bất biến PASS |

### KB-12 Nhân viên dưới tải

| | |
|---|---|
| Tải | 3 nhân viên chạy song song với KB-02: mỗi 15 giây `GET /v1/operator/fraud-flags?limit=50` rồi mở 1 chi tiết; mỗi 30 giây `GET /v1/operator/graph-alerts`. **Không review trong KB-02**: review đóng hồ sơ và loại giao dịch khỏi hàng chấm lại, sẽ làm sai số mốc 1 ngày / 7 ngày |
| Pha review riêng | Sau cửa sổ xả của KB-02: review 100 cờ của mẫu chèn với tốc độ 2 lần/giây |
| Đạt | p95 các màn nhân viên < 500 ms; sau review, `caseState` = `CLOSED_REVIEWED` và giao dịch không còn trong truy vấn tới hạn |

## 5. Cấu hình đóng băng và chuẩn bị

### 5.1 Hệ thống được đo

| Mục | Giá trị |
|---|---|
| Image `dbs-api` | SHA của `main` **sau** #313 (graph_alerts), BL-458 (Neo4j an toàn) và mục 7.6 (tách Neo4j và worker); ghi SHA vào đầu báo cáo |
| Bộ luật | v7 (một điểm 0–100, model `lgbm-v5-20261205-s20261206`, ba mốc; ADR-21); mốc nén 24 giờ → 3 phút, 168 giờ → 21 phút (`as_of_hours` vẫn 24 / 168) |
| Giới hạn tốc độ | **Giữ mặc định** theo khách (10 lệnh/phút, 20 tra cứu/phút); **chỉ nâng giới hạn theo IP** lên 1.000.000 sau KB-07, vì máy tải đi một IP. Gần production hơn cách cũ (nâng mọi giới hạn) |
| Hạn mức | Mặc định: 50 triệu/lệnh, 200 triệu/ngày |
| `TRANSFER_ACCOUNT_CONCURRENCY` | Mặc định 4 |
| RDS | `db.m7g.xlarge` Multi-AZ, PostgreSQL 17 |
| api | 4 task × 0,5 vCPU / 1 GB, **cố định** ở KB-02..KB-07 (để so được); tự co giãn 2–6 ở KB-08, KB-09 |
| worker-risk | 2 task (chấm điểm, thông báo, relay, ghi có trễ), tự co giãn tới 4 |
| worker-graph | 1 task 4 vCPU / 12 GB: container worker (graph-sync, chấm lại theo mốc) và container Neo4j (heap 4 GB, page cache 2 GB) chạy cạnh nhau, Neo4j chỉ nghe loopback |
| Neo4j | Sidecar của worker-graph, **không** thành service riêng. Lý do: service riêng phải mở Neo4j ra mạng (mật khẩu trong Secrets Manager, security group cổng 7687, Cloud Map); sidecar tách được Neo4j khỏi đường tiền với ít thay đổi hơn. Không volume: Neo4j trống thì worker nạp lại từ PostgreSQL |
| Valkey | `cache.t4g.small` 1 primary + 1 replica (`redis-fallback` kêu từ 60 RPS với `t4g.micro`, báo cáo 10 §5.6) |
| WAF, web | Tắt (như 08–10); k6 gọi thẳng ALB |
| Máy tải | `t3.large` cùng VPC, k6 v2.3.0 |
| Container Insights | **Bật** trong phiên |

### 5.2 Dữ liệu

DB mới. `prepare` tạo qua API, không ghi SQL vào bảng tiền:

- **8.000 khách sạch:**
  - đăng ký bằng QR CCCD mẫu, PIN mẫu `482915`;
  - mỗi khách một tài khoản CHECKING, được nhân viên nạp 50.000.000 đ;
  - danh bạ 4 người nhận, seed cố định.
- **200 tác nhân gian lận:**
  - số dư theo từng mẫu ở §2;
  - các tài khoản `ATO_DRAIN` được mở trong lúc chạy, để dưới 24 giờ tuổi.
- **1 thương nhân, 3 nhân viên.**

Seed của mọi phân phối ghi vào manifest, để chạy lại cho cùng dữ liệu.

### 5.3 Token và Cognito

- **Người dùng Cognito.** Cần 8.000 + 200 + 1 + 3 = 8.204 người dùng tạm (dùng lại cơ chế `loadgen-fanin-users.mjs`). Sau phiên xóa hết; pool phải về đúng **21**.
- **Hạn token.** Client `dbs-loadgen` cấp access token 240 phút (`infra/terraform/envs/dev/loadgen/main.tf`). Lượt dài nhất là KB-02 cộng cửa sổ xả, khoảng 75 phút. Cấp lại token trước mỗi khối kịch bản nếu đã qua 3 giờ; `assertTokensOutliveRun` chặn lượt có token sắp hết.
- **Chi phí Cognito.** Kiểm tier của pool trước khi tạo; 8.204 MAU nằm trong mức miễn phí 10.000 MAU của các tier hiện hành theo hiểu biết lúc viết, **phải kiểm lại trên bảng giá**.

### 5.4 Lịch một phiên AWS (ước lượng)

| Bước | Phút |
|---|---:|
| Dựng stack, migrate, `db-roles`, smoke hạ tầng | 25 |
| `prepare` 8.204 khách (Cognito khoảng 3 lệnh mỗi khách, API khoảng 3 lệnh mỗi khách, chạy song song 50/giây) | 30 |
| KB-00 smoke, KB-07 rate-limit, nâng giới hạn IP | 10 |
| KB-01 làm ấm | 30 |
| KB-02 bậc thang (45) + cửa sổ xả (25) + KB-12 pha review (5) | 75 |
| KB-03 W | 20 |
| KB-04 + KB-04b | 35 |
| KB-06 | 3 |
| KB-08 ramp | 25 |
| KB-09 spike + theo dõi hồi phục | 20 |
| Kéo kết quả, hủy, `verify-clean`, xóa Cognito | 30 |
| **Tổng** | **≈ 303 phút (5,05 giờ)** |

**Chi phí ước lượng.** Lấy đơn giá đã trả ở báo cáo 10 (stack lớn khoảng 1,38 USD/giờ), cộng phần tăng thêm:

| Phần thêm | USD/giờ |
|---|---:|
| worker-graph 4 vCPU / 12 GB, phần tăng so với task worker 2 vCPU / 6 GB có Neo4j của báo cáo 10 | ≈ 0,13 |
| 1 task worker-risk thêm | ≈ 0,03–0,07 |
| Valkey `t4g.small` × 2 | ≈ 0,03 |
| Container Insights | ≈ 0,02 |

Tổng khoảng **1,65 USD/giờ** × 5,05 giờ ≈ **8,3 USD**. Chặn trên 17 USD, nhân đôi cho phát sinh. Credit còn khoảng 170 USD.

KB-05, KB-10, KB-11 để **phiên thứ hai, tùy chọn**, khoảng 4 giờ, khoảng 7 USD.

## 6. Việc phải làm trong harness trước phiên đo (P0)

| Mã | Việc | Hiện trạng |
|---|---|---|
| P0-A | Fixture dân số: `prepare` tạo N khách (8.000), tác nhân, thương nhân, nhân viên; `validateFixture` bỏ điều kiện «đúng 3 khách»; token trong `SharedArray` | `validateFixture` đòi đúng 3 khách; `prepare.cjs` tạo 3 |
| P0-B | Hành trình J1/J2/J3 và biến thể W trong `lib/client.js`, tag `journey` và `step`; xoay vòng J2, Zipf cho J1/J3, log-normal số tiền, danh bạ 4 người | `read()` và `write()` xoay vòng 3 khách, số tiền cố định 1.000 đ |
| P0-C | Chèn gian lận (§2) và manifest `injected.jsonl`; script đánh giá TP / cờ sạch / thời gian tới cờ / mốc / cảnh báo đồ thị | Chưa có |
| P0-D | Luồng nhân viên KB-12 (đọc trong KB-02, pha review riêng) | Chưa có |
| P0-E | KB-08 (`ramping-arrival-rate`, `abortOnFail`) và KB-09 (spike) | Chưa có |
| P0-F | Postflight theo dân số: ngân sách lệnh theo kịch bản thay `maxTransfers` cố định; bất biến chạy bằng role chỉ-đọc (BL-456); chờ `pending_credits` (P0-1..P0-3 cũ, chỉ cho KB-05) | `maxTransfers` cố định theo 3 khách |
| P0-G | Phân loại 503 (BL-459) | Log chỉ có `errorType Error` |
| P0-H | Script đo chấm lại theo mốc sau cửa sổ xả (SQL `delayed_risk_scores`, `graph_features`) | Chạy tay trong phiên 04/12 |
| P0-I | Dọn: xóa 8.204 người dùng Cognito; kiểm pool về 21 | `loadgen-fanin-users.mjs delete` chỉ cho nhóm fan-in |

Mỗi P0 có test của harness (`load-tests/test/*.test.mjs`) và một lượt KB-00 cục bộ (Docker, auth cục bộ) trước khi lên AWS.

## 7. Giới hạn đã biết của mô hình (ghi vào technical report)

- **Nhịp đến đều, không Poisson.** Không có thời gian nghĩ, nên số kết nối đồng thời thấp hơn người dùng thật ở cùng RPS. Ở 120 RPS, độ trễ trung bình khoảng 30 ms, nên chỉ khoảng 4–10 phiên chạy đồng thời.
- **Một IP nguồn.** Không đo được giới hạn theo IP trong tải; WAF tắt.
- **Lịch sử ngắn.** Không lùi ngày được, nên DB lúc đo chỉ có khoảng 1–2 ngày lịch sử, trong khi production có 30 ngày (BL-413). Kịch bản KB-10 và KB-04b là cách duy nhất để thấy lịch sử dài.
- **Tài khoản đều mới.** Mọi tài khoản dưới 24 giờ tuổi. Vì vậy số tiền sạch bị cắt dưới 10 triệu (§1.3), và mẫu «tài khoản mới chuyển số tiền lớn» chỉ xuất hiện trong mẫu chèn.
- **Gian lận chèn theo mô tả hành vi, nhãn do harness gán.** Đo được hệ thống chấm và mở cờ ra sao dưới tải trên các mẫu đã biết nhãn, **không** đo độ chính xác phát hiện gian lận ngoài đời. Model được huấn luyện trên dữ liệu tổng hợp, và hạt giống chọn sau khi thấy kết quả validation (ADR-21): số đo ở đây không thay cho holdout `dbs-ml-v5`, chưa chạy. Độ chính xác đó thuộc đánh giá ngoại tuyến (NFR-FRD-02/03, `ml/`).
- **Mốc nén.** 24 giờ thành 3 phút, 168 giờ thành 21 phút. Hàng chấm lại vì thế dày hơn production khoảng 480 lần: đây là ca xấu có chủ ý.

## 8. Audit đặc tả (2026-12-06, đối chiếu với `main` tại `5e583061`)

Phạm vi: đọc toàn bộ đặc tả, kiểm từng khẳng định kiểm chứng được bằng code, Terraform và tài liệu trong repo. **Không** dùng AWS, **không** chạy tải. Mục nào cần AWS để kiểm thì ghi rõ "chưa kiểm". Mức: **Sai** (đặc tả nói khác thực tế, phải sửa trước khi làm), **Thiếu việc** (đặc tả đúng nhưng chưa nêu việc phải làm), **Đúng** (đã kiểm).

### 8.1 Phát hiện cần sửa hoặc làm thêm

| # | Mục | Đặc tả nói | Thực tế (bằng chứng) | Mức | Việc cần làm |
|---|---|---|---|---|---|
| A1 | §1.3 Zipf | s = 1,1: "20 % khách chiếm khoảng 70 % lượt xem" | Với s = 1,1 trên 8.000 khách, 20 % khách đầu chiếm **89 %** (tính trực tiếp; 200 khách thì 78 %). Hai con số trong đặc tả không cùng đúng | Sai | Chọn một: giữ s = 1,1 và sửa câu thành "khoảng 89 %", hoặc đổi s để ra khoảng 70 %. Lượt xem chỉ đọc, không đổi cột nào của model, nên không ảnh hưởng kết luận; chỉ cần số ghi trong báo cáo khớp số chạy. Bản nháp P0-A giữ s = 1,1 và ghi 89 % vào manifest |
| A2 | §1.4 bảng | "Ramp trên 288 RPS (T > 26,7)" | T = RPS × 0,55 / 5,55 ≈ 0,0991 × RPS. T > 26,7 tương ứng **RPS > 269**, không phải 288 (288 RPS cho T = 28,5, khoảng cách 280 s). Bậc ramp thứ 6 của KB-08 (120 + 30 × 5 = **270**) là bậc đầu tiên vượt | Sai | Sửa 288 thành 269 ở §1.4 và các chỗ nhắc (§1.4 đoạn sau bảng, KB-08 "từ 288 RPS tách cờ do mật độ tải"). Bốn bậc cuối KB-08 (270, 300, 330, 360) nằm ngoài vùng sạch |
| A3 | §4 KB-04 | "20 lệnh/giây + nền 60 RPS, khoảng cách 400 s, `tx_count_10m` không vượt 2" | Khoảng cách 400 s chỉ đúng cho riêng 20 lệnh/giây. Cộng nền 60 RPS (5,95 lệnh/giây) thì T = 25,95, khoảng cách 8.000 / 25,95 = **308 s**, và 2 × 308 = 616 > 600: còn đúng nhưng **sát biên** (dư 16 s) | Đúng, sát biên | Ghi vào KB-04 "khoảng cách thực 308 s, biên 16 s"; chỉ cần lệch 3 % (khách bị bỏ vì lỗi, jitter) là có khách có 3 lệnh trong 600 s. Cân nhắc P = 9.000 cho KB-04, hoặc đo `tx_count_10m` thật của lệnh sạch |
| A4 | §5.1 Container Insights | "Bật trong phiên" | `infra/terraform/envs/dev/session/ecs.tf:5` đặt cứng `containerInsights = "disabled"`, **không có biến** | Thiếu việc | Commit hạ tầng: thêm biến `container_insights` (mặc định `disabled`, đo tải đặt `enabled`) và test Terraform; chưa có thì §3.3 không tách được CPU, bộ nhớ theo container (Neo4j so với worker) |
| A5 | §5.1 Valkey, RDS | `cache.t4g.small` × (1 primary + 1 replica), RDS `db.m7g.xlarge` Multi-AZ | Biến có đủ: `redis_node_type` (mặc định `cache.t4g.micro`), `redis_replicas` (0..2, mặc định 0), `db_instance_class` (cho phép `db.m7g.xlarge`), `db_multi_az` (mặc định false), `worker_graph_profile = "xlarge"` (4 vCPU / 12 GB, heap 4g, page cache 2g). Mặc định đều là cỡ nhỏ | Đúng, phải truyền tay | Ghi đủ bộ `-var` của phiên đo vào runbook phiên (`redis_node_type`, `redis_replicas=1`, `db_instance_class`, `db_multi_az=true`, `worker_graph_profile=xlarge`, `container_insights`, `graph_enabled`) |
| A6 | §5.1 RDS `max_connections` | RDS `db.m7g.xlarge` | `db_capacity.tf` đặt cứng 400 cho cỡ này và ghi "chưa đo". Trần task = 39 (api 4 + worker 2 + graph 1 = 7; KB-08 tối đa api 6 + worker 4 + graph 1 = 11, đều dưới trần) | Đúng, chưa đo | Chạy `SHOW max_connections;` ở đầu phiên và ghi vào báo cáo; nếu thấp hơn 400 thì sửa map trước khi chạy KB-08 |
| A7 | §3.4, §6 P0-F, BL-456 | Postflight và bất biến chạy bằng "role chỉ-đọc (BL-456)" | `infra/scripts/db-roles.sql` chỉ tạo `dbs_migrator`, `dbs_api`, `dbs_worker`; **chưa có** role chỉ-đọc nào. BL-456 vẫn mở | Thiếu việc | P0-F không phải việc harness thuần: cần role mới (migration và `db-roles.sql`, cả hai chỗ như P7), secret mới trong Secrets Manager, quyền cho task checker (Terraform), db-spec. Làm trước khi KB-00 cục bộ có ý nghĩa với postflight |
| A8 | §6 P0-G, BL-459 | "Phân loại 503" | `problem-details.filter.ts:117-131` trả **một** `errorCode` (`SERVICE_TEMPORARILY_UNAVAILABLE`) và một `detail` cho cả `TemporarilyBusyError` lẫn lỗi DB tạm; vách ngăn, chờ khóa, pool không phân biệt được ở phía client. Chưa kiểm `TemporarilyBusyError` có mang lý do nội bộ không | Thiếu việc | P0-G là thay đổi backend trên đường chuyển tiền (ghi lý do vào log có cấu trúc; thêm header `X-Busy-Reason` hoặc trường `reason` nếu muốn k6 đếm theo loại), không phải harness thuần; cần một dòng cảnh báo §5 của CONTRIBUTING và test |
| A9 | §5.1 mốc nén | 24 giờ → 3 phút, 168 giờ → 21 phút | `GRAPH_DELAYED_MARK_MS` (≥ 60.000 ms) và `GRAPH_DELAYED_MARK_168_MS` (phải lớn hơn mốc 24 giờ) cho phép 180.000 và 1.260.000, nhưng `NODE_ENV=production` **ép** về 24 giờ và 168 giờ (`validation.schema.ts:320-333`). Stack dev chạy `staging` (`variables.tf:46`) | Đúng | Ghi hai biến này vào bộ cấu hình của phiên; kiểm lại `NODE_ENV` của task trước khi apply |
| A10 | §5.1 máy tải | k6 v2.3.0 | `loadgen-bootstrap.sh` mặc định v2.3.0 (đúng). Máy dev có **k6 v2.0.0-rc1**, nên test cục bộ chạy khác bản với AWS | Thiếu việc | Cài k6 2.3.0 cho KB-00 cục bộ, hoặc ghi rõ khác bản; `SharedArray` và `open()` trong init là chỗ dễ khác hành vi |
| A11 | §5.3 Cognito | 8.204 người dùng, pool về đúng 21 | `loadgen-fanin-users.mjs delete` chỉ xóa nhóm fan-in (đúng như §6 P0-I nói). Số 21 và tier miễn phí 10.000 MAU **chưa kiểm** (cần AWS) | Chưa kiểm | Kiểm ở đầu phiên AWS, trước khi tạo người dùng: đếm pool, đọc bảng giá tier |
| A12 | cấu hình cục bộ | KB-00 cục bộ dùng cấu hình đóng băng (§5.1) | `F:\dbs-ml-d\m10-followups\local-up.sh` đặt `RATE_LIMIT_TRANSFERS_PER_MINUTE=1000` và `RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE=10000`, trái với "giữ mặc định theo khách (10 lệnh, 20 tra cứu mỗi phút), chỉ nâng giới hạn theo IP". KB-00 ở 2 RPS cũng là khoảng 120 request/phút/IP, trên mức 100 mặc định | Thiếu việc | Cấu hình KB-00 cục bộ: `RATE_LIMIT_TRANSFERS_PER_MINUTE` và `RATE_LIMIT_LOOKUPS_PER_MINUTE` để mặc định; chỉ nâng `RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE`. Dùng P nhỏ (khoảng 200 khách cho 2 RPS theo P > 300 × T) và `GRAPH_DELAYED_MARK_MS=180000`, `GRAPH_DELAYED_MARK_168_MS=1260000` |
| A13 | §2 chèn gian lận | Mẫu dựng từ §2 và `neo4j-alerts.ts`; không dùng `load-tests/fraud-dataset/` | Đúng hướng, nhưng bảng "Ở t = 0" của §2 còn ghi kết quả của v6 ("v6: cờ HIGH", "R5 trúng") trong khi v7 không còn luật; chỉ còn cột **chưa biết, đo điểm** | Thiếu việc | Evaluator (P0-C) không được mã hóa kỳ vọng "mẫu nào phải có cờ ở t = 0": đáp án là nhãn, điểm và có cờ hay không là số đo. Đặt ngưỡng đạt chỉ cho cổng đã nêu ở KB-02 (cờ trên lệnh sạch ≤ 20/1.000, p95 tới cờ < 5 s) |
| A14 | §3.1 | Tag k6 `journey`, `step`, `plateau` | Số chuỗi thời gian tăng theo tích các giá trị tag. Chưa kiểm hành vi của k6 khi cardinality lớn (đặc tả không nêu giới hạn, và k6 2.3.0 chưa được chạy với tag này) | Thiếu việc | Chỉ tag theo `journey`, `step`, `plateau` (khoảng 10 × 12 × 6 tổ hợp), **không** tag theo khách hay `transferId`; kiểm cảnh báo và kích thước đầu ra ở KB-00 cục bộ |

### 8.2 Đã kiểm, khớp đặc tả

| Mục | Khẳng định | Bằng chứng |
|---|---|---|
| §1.2 | `lookup`, `limits`, `insights/summary`, `transfers/{id}`, `notifications` có trong API | `docs/deliverables/openapi.json` |
| §1.2 | Tỉ lệ chuyển tiền 9,9 %, bảng tải theo RPS | 0,55 / 5,55 = 9,91 %; 120 RPS → 21,6 phiên/giây, 11,9 lệnh/giây |
| §1.3 | P(số tiền > 5 × trung vị) ≈ 5,4 % | log-normal σ = 1: P(Z > ln 5) = 5,38 % |
| §1.4 | P > 300 × T; P tối thiểu 3.570 (T = 11,9) và 7.200 (T = 24) | 2 × P / T > 600 |
| §4 KB-01 | 60 RPS × 30 phút ≈ 10.700 lệnh | 108.000 request / 5,55 × 0,55 |
| §4 KB-07 | Mặc định 10 lệnh, 20 tra cứu, 100 request/IP mỗi phút | `validation.schema.ts:274-277` |
| §5.1 | `TRANSFER_ACCOUNT_CONCURRENCY` mặc định 4 | `validation.schema.ts:265` |
| §5.1 | worker-graph 4 vCPU / 12 GB với Neo4j sidecar (heap 4g, page cache 2g) | `worker.tf:140-142`, `worker_graph_profile = "xlarge"`; worker core tự co giãn 0..4 |
| §5.3 | Token Cognito 240 phút | `envs/dev/loadgen/main.tf:176-177` |
| §3.2–3.3 | `graph_delayed_oldest_due_age_seconds`, `risk_graph_feature_ms`, `FIND_DUE_TRANSFERS_SQL`, `pgss.sh`, `flag-latency` | có trong `backend/src`, `infra/scripts`, `load-tests/lib` |
| §6 | Hiện trạng harness: `validateFixture` đòi đúng 3 khách, `prepare.cjs` tạo 3, `read()`/`write()` xoay vòng 3 khách và số tiền cố định | `load-tests/lib/config.js:327-348`, `prepare.cjs`, `lib/client.js` |

### 8.3 Việc phải làm ngoài harness (suy ra từ audit)

| Mã | Việc | Loại | Từ |
|---|---|---|---|
| X1 | Role chỉ-đọc cho checker/postflight (migration + `db-roles.sql` + secret + quyền task + db-spec) | backend + hạ tầng | A7 (BL-456) |
| X2 | Phân loại 503 (log có cấu trúc, tùy chọn header/trường `reason`) | backend, đường chuyển tiền | A8 (BL-459) |
| X3 | Biến `container_insights` trong Terraform session | hạ tầng | A4 |
| X4 | Sửa số liệu đặc tả: 70 % → 89 % (hoặc đổi s), 288 → 269 RPS, bảng "Ở t = 0" bỏ cột v6 | tài liệu | A1, A2, A13 |
| X5 | Cài k6 2.3.0 cục bộ; cấu hình KB-00 cục bộ theo A12 | môi trường | A10, A12 |
| X6 | Bộ `-var` của phiên đo, `SHOW max_connections`, đếm pool Cognito, bảng giá tier | runbook phiên AWS | A5, A6, A11 |

Thứ tự đề xuất: X4 và X5 (rẻ, mở khóa KB-00), P0-A, P0-B, X1 cùng P0-F, KB-00 cục bộ, rồi P0-C, P0-H, P0-D, P0-E, X2 cùng P0-G, P0-I, X3, X6. Chi tiết ở bàn giao `F:\dbs-ml-d\handoff-load-v2-phien1.md`.

**Quyết định techlead đã chốt (2026-12-06):**
- **A1:** giữ s = 1,1 (89 % trên 8.000 khách), đã sửa số trong §1.3.
- **A3:** giữ P = 8.000 cho KB-04 (khoảng cách thực 308 s, biên 16 s), đo thêm `tx_count_10m` thực tế.
- **A8:** ghi lý do vào log có cấu trúc và thêm header `X-Busy-Reason` (giữ nguyên body Problem Details) để k6 đếm trực tiếp theo loại 503.

## 9. Nguyên tắc đo và thứ tự thực hiện (techlead chốt 2026-12-06)

### 9.1 Thứ tự: local trước, AWS sau

1. **Local (không tốn tiền, không cho số đo):** làm từng mục P0 (§6) kèm test, rồi chạy **KB-00 cục bộ** (Docker, auth cục bộ, khoảng 200 khách, 2 RPS, 2 phút). Mục đích duy nhất là bắt lỗi của harness: token, hành trình, manifest, postflight, evaluator. Số đo ở local **không** đưa vào báo cáo: máy một node, không RDS Multi-AZ, không ALB, không worker-graph tách riêng.
2. **AWS (tốn tiền, ra số đo):** chỉ lên khi mọi P0 và KB-00 cục bộ đạt và các việc ngoài harness ở §8.3 đã xong. Mọi số trong báo cáo 11 và technical report lấy từ AWS.

### 9.2 Thế nào là đo "chuẩn chỉ"

Báo cáo 08 (29/11) là mẫu **không** lặp lại: 3 khách, mỗi bài chỉ gọi vài endpoint của API, năm bài rời nhau. Kết quả đúng cho ca đó nhưng không nói được hệ thống chịu tải của người dùng thật ra sao. Lượt đo của báo cáo 11 chỉ được coi là đạt chuẩn khi **đủ cả sáu điều kiện**:

| # | Điều kiện | Kiểm bằng |
|---|---|---|
| 1 | **Hành trình người dùng, không phải endpoint rời.** Tải là phiên J1/J2/J3 theo §1.2 (đủ chuỗi request của màn hình), cộng biến thể W (§1.2) | tag `journey` và `step` trên mọi request; không có request ngoài hành trình trừ kịch bản chức năng (KB-06, KB-07) |
| 2 | **Dân số thật.** 8.000 khách sạch, danh bạ cố định, xoay vòng và Zipf theo §1.3, không dùng 3 khách | `manifest.json` ghi seed, số khách, số tác nhân; `validateFixture` bắt fixture sai cỡ |
| 3 | **Gian lận có đáp án chạy giữa tải.** 200 tác nhân, sáu mẫu §2, nhãn trong `injected.jsonl` | evaluator (P0-C) ra TP, cờ trên lệnh sạch, thời gian tới cờ, kết quả mốc 24 giờ và 168 giờ, cảnh báo đồ thị |
| 4 | **Đo mọi tầng, không chỉ API.** Mỗi lượt có số của: api; worker-risk (hàng `risk-events`, thông báo, relay, ghi có trễ); worker-graph và Neo4j (graph-sync, chấm lại theo mốc); RDS; Valkey; SQS (độ sâu, tuổi tin cũ nhất, DLQ); outbox; màn nhân viên (KB-12); alarm | §3.2, §3.3; Container Insights bật (X3); `pg_stat_statements` đầu và cuối mỗi plateau |
| 5 | **Đúng đắn sau mỗi lượt.** Bất biến sổ cái, không ghi trùng, số 201 bằng số dòng `transfers`, mốc chấm lại đủ | postflight chạy bằng role chỉ-đọc (X1); P0-F, P0-H |
| 6 | **Tải sinh từ bên trong VPC.** k6 chạy trên máy tải EC2 **cùng VPC** với ALB (qua SSM), không chạy từ máy cá nhân hay từ mạng ngoài, vì đường internet cộng độ trễ và giới hạn băng thông của mạng nhà vào mọi số đo. Báo cáo 08 đã dùng máy `t3.medium` trong VPC; bản này dùng `t3.large` (§5.1) | `loadgen-run.sh` ghi instance id và vùng của máy tải vào đầu báo cáo; **cấm** chạy k6 ngoài máy tải |

Những gì **không** nằm trong phạm vi và phải ghi vào technical report (§7 đã có phần lớn): WAF và web tĩnh (S3, CloudFront) tắt hoặc không đo; một IP nguồn nên không đo giới hạn theo IP; nhịp đến đều, không Poisson.

### 9.3 Cổng giữa hai giai đoạn

Trước khi `terraform apply` cho phiên đo, tick đủ:

- [ ] P0-A..P0-I xong, test harness xanh trong CI
- [ ] KB-00 cục bộ đạt: 0 lỗi, mỗi mẫu chèn có trong manifest, bất biến PASS, evaluator ra số
- [ ] X1 (role chỉ-đọc), X2 (phân loại 503), X3 (Container Insights), X4 (sửa số liệu đặc tả) xong và đã merge
- [ ] Bộ `-var` của phiên, image `main` đã build của workflow Image, `image_tag` đúng ngay lần apply đầu
- [ ] Bảng giá tier Cognito và số người dùng pool (21) đã kiểm
- [ ] Techlead đồng ý ngày chạy; cả phiên (khoảng 5 giờ), hủy và `verify-clean` vừa một lần ngồi
