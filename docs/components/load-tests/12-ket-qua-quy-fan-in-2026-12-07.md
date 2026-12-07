# Báo cáo 12 — Quỹ nhận ủng hộ (fan-in) sau ghi có trễ, cấu hình Đợt 2

> **Status:** Implemented · **Owner:** Techlead (`huyasuo1109@gmail.com`) · **Đo trên:** AWS `ap-southeast-1`, 2026-12-07 `04:55Z–05:27Z` (một lượt, 30 phút), image `dbs-api` `9129a6c9eef6bebad5c0bb56e762483e84e976df` (cùng image báo cáo 11), harness `598ea0fa` ([PR #327](https://github.com/Lawliet119/digital-banking-simulator/pull/327)) · Đặc tả: [kế hoạch đo tải](../../plans/2026-12-02-load-test-plan.md) mục 7 · Báo cáo trước: [11](11-ket-qua-do-tai-v2-2026-12-06.md), [08](08-ket-qua-tai-giao-dien-v2-2026-11-29.md) · Bằng chứng: [results/fan-in-20261207/](results/fan-in-20261207/)

## 0. Tóm tắt

Đây là lượt đo quỹ đầu tiên **sau ghi có trễ (ADR-17)**; lần trước (29/11) chạy trên đường khóa dòng quỹ cũ. Câu hỏi của kế hoạch: quỹ chịu được 300 lệnh/giây không?

**Không đạt mục tiêu 300 lệnh/giây của kế hoạch trên cấu hình Đợt 2 (RDS `db.m7g.large`).** Quỹ nhận sạch 50 lệnh/giây (gấp 2,5 lần NFR-SCAL-02: 20 lệnh/giây, p95 < 1 giây; ở đây p95 353 ms). Từ 100 lệnh/giây trở lên, **phía client** thấy timeout 10 giây, nhưng phía DB hệ thống **không sụp mà bão hòa** (mục 2). Tiền vẫn đúng từng đồng.

| Pha (lệnh vào quỹ/giây) | Goodput 201/giây | p50 / p95 / p99 ms | Lỗi hệ thống | Số 29/11 (m7g.xlarge, khóa dòng quỹ) | Kết quả |
|---|---:|---:|---:|---:|---|
| `p50` (3 phút) | **49,7** | 48 / 353 / 1.360 | 0 | ≈ 50 | Chạy sạch; p95 **vượt** ngưỡng 300 ms |
| `p100` (7 phút) | 84,9 | 521 / 8.018 / 10.000 | 2,0 % | ≈ 75 | Không đạt: client timeout, DB bão hòa (mục 2) |
| `p200` (5 phút) | 52,9 | 8.162 / 10.000 / 10.003 | 33,1 % | ≈ 70 | Bão hòa, client timeout |
| `p300` (5 phút) | 28,0 | 10.000 / 10.001 / 10.007 | 72,8 % | ≈ 26 | Bão hòa, client timeout |
| `p400` (5 phút, chỉ đo) | 16,2 | 10.000 / 10.001 / 10.006 | 87,7 % | ≈ 26 | Bão hòa, client timeout |
| `rec` (100/giây, 5 phút) | 58,2 | 2.746 / 10.000 / 10.001 | 13,5 % | ≈ 47 | Chưa hồi phục hẳn (còn dồn chấm điểm) |
| 5 đợt dồn (500/giây cộng thêm trong 10 giây) | 14–40 mỗi đợt | p50 8,3–10,0 giây | 30–87 % | — | Không đạt p99 < 2 giây |

Ngoài k6, những gì **đạt**:

- Đối soát quỹ `PASS`: số dư quỹ `149.687.000` = đúng tổng 149.687 lệnh ủng hộ; mọi lệnh có đủ hai bút toán sau khi ghi có; không bút toán lạ.
- Bất biến sổ cái `PASS` (`invariantExit=0`): nợ = có = `1.347.974.000`, `inFlight = 0`.
- Hàng chờ ghi có hết ngay: 0 dòng chờ lúc k6 dừng. Độ trễ ghi có (`settled_at − created_at`) p50 **0,37 s**, p95 **0,94 s**, tối đa **14,4 s**, trung bình khoảng 83 dòng/giây suốt lượt (dưới ngưỡng 30 giây của alarm `deferred-credit-age`).

Những gì **không đạt**:

- Ngưỡng k6 (p95 < 300 ms, p99 < 1 giây ở `p50..p300`): chỉ `p50` gần đạt (p95 353 ms); `runExit=99`.
- Lưu lượng thường 120 RPS (3 khách) **cũng bị quá tải** (lỗi 20,4 %; chuyển tiền p50 6,3 giây): cùng điều kiện mà kế hoạch yêu cầu «không được bị quỹ kéo sập».

**Đọc cột goodput cho đúng:** đó là số phản hồi 201 mà client nhận kịp trong 10 giây, **không phải** số lệnh hệ thống đã làm. Cùng lượt, DB commit **149.687** lệnh ủng hộ nhưng client chỉ thấy 98.254; 34 % commit sau khi client bỏ chờ.

**Kết luận trung thực:** ghi có trễ đã bỏ nút thắt khóa dòng quỹ (chờ khóa chỉ **4** lần trong cả lượt, `lock_timeout: 4`), nhưng trên cấu hình 520 USD/tháng nút thắt chuyển sang **CPU của RDS**: `db.m7g.large` (2 vCPU) ở 90–99 % từ phút đầu đến hết lượt. Vì vậy kết quả này **không chứng minh** được «quỹ chịu 300/giây» và cũng **không chứng minh** ngược lại cho cấu hình lớn hơn: chưa có lượt đo `xlarge` sau ADR-17. Goodput 29/11 và lượt này khác cỡ RDS nên chỉ so được về dạng đường cong, không so từng con số.

## 1. Cấu hình đo

Cấu hình Đợt 2 của báo cáo 11 (§1), giữ nguyên, trừ **hai chỗ ghi rõ**:

| Thành phần | Giá trị |
|---|---|
| RDS PostgreSQL 17 Multi-AZ | `db.m7g.large` (2 vCPU, 8 GiB), `max_connections = 200` |
| Valkey | `cache.t4g.micro`, 1 replica |
| `api` | 3 task × `512 CPU / 1024 MiB`, tự co giãn 2–4 @ 60 % CPU (lên 4 task giữa lượt) |
| `worker` lõi (`WORKER_JOBS=core`) | 2 task × `512 / 1024`, tự co giãn 2–3 @ 70 % CPU (lên 3 task giữa lượt) |
| `worker-graph` + Neo4j | `large`: 2 vCPU / 6 GiB (heap 2g, pagecache 1g) |
| Máy tải | `t3.large` trong VPC, k6 v2.3.0, Node 24 |
| Điểm chấm / bộ luật | ADR-21: `lgbm-v5-20261205-s20261206`, bộ luật v7; mốc nén `180.000 / 1.260.000 ms`; `NODE_ENV=staging` |
| Quỹ | CHECKING bật `deferred-credit/enable`, **không đặt `availableAt`**; 200 người gửi, mỗi người nạp 5.000.000 đ; 3 khách nền 120 RPS |

**Hai lệch so với Đợt 2 của báo cáo 11:**

1. **Hai giới hạn tốc độ nâng ngay từ đầu** (`RATE_LIMIT_TRANSFERS_PER_MINUTE` và `RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE` = 1.000.000). Đợt 2 chỉ nâng giới hạn theo IP vì 8.000 khách chia tải; ở đây 200 người gửi vào một quỹ sẽ vượt 10 lệnh/phút/khách ở mọi pha. Không có KB-07 trong phiên này.
2. **`FANIN_SPEND=0`:** bỏ bước quỹ chi 100.000 đ mỗi phút. Trong lúc nhận ủng hộ, lệnh chi xếp sau khóa dòng của người ủng hộ (ADR-17 bổ sung: khoảng 9 giây với 40 lệnh đang bay, vượt `DATABASE_LOCK_TIMEOUT_MS` 2 giây), nên nó trả 503 và không nói gì về sức nhận của quỹ. Vì thế `outSum = 0` và đối soát chỉ kiểm phía nhận.

3. **Nền vẫn là 3 khách, chưa phải dân số (đã đo lại với nền dân số ở [báo cáo 13](13-ket-qua-quy-fan-in-nen-dan-so-2026-12-07.md)).** Đặc tả v2 (KB-05) ghi «thay nền bằng mix phiên §1.2», nhưng harness chưa làm; lượt này giữ nền cũ của bài `fan-in` (120 RPS giữa 3 khách, như 29/11). 3 khách khiến mọi tài khoản đều nóng (BL-461) và mỗi lệnh còn khóa dòng khách để kiểm PIN (ADR-18), nên nền này là một tải tài khoản nóng riêng, nhiều khả năng góp phần lớn vào 503 `bulkhead` và độ chờ của câu khóa tài khoản. Số của quỹ vì thế **chưa tách** được khỏi nền.

Cũng khác 29/11: lần đó dùng `db.m7g.xlarge` (4 vCPU) và 2–3 task api.

## 2. Số liệu

Nguồn: `aggregate.json › plateaus.fanin_<pha>` và `byScenario`, không theo mã thoát k6. Goodput = số lệnh 201 chia thời lượng thực của pha.

- **Phía client và phía DB không khớp:** DB có **149.687** lệnh ủng hộ hoàn tất, client chỉ thấy **98.254** phản hồi 201; **51.433** lệnh (34 %) đã commit nhưng k6 bỏ chờ sau 10 giây. Đối soát tính chúng là `committedNotSeen`, không phải lỗi tiền. Hệ quả: lỗi `0` (timeout phía client) chiếm phần lớn số lỗi (xem bảng dưới); thông lượng thật vào DB cao hơn goodput phía client.
- **DB bão hòa, không sụp đổ.** Số giao dịch DB commit mỗi phút (`flag-latency.json › perMinute[].transfers`, gồm cả nền): 4.395 / 4.432 / 4.300 ở 3 phút đầu (≈ 73/giây, khớp 50 + 24 nền), nhảy lên 7.032–7.296 ở `p100` (≈ 120/giây), rồi **dao động 4.300–7.800 mỗi phút (≈ 70–130/giây, trung bình ≈ 97/giây) suốt 27 phút còn lại** dù tải chào mời tăng gấp 4. Đó là trần ghi của nền tảng trên 2 vCPU: phẳng, không giảm dần. Khác 29/11 (goodput tụt từ 75 xuống 26/giây khi RDS chỉ 12–25 % CPU, xoáy khóa dòng quỹ). Điều người dùng thấy xấu là hệ thống không từ chối sớm, nên client chờ đủ 10 giây.
- **So với báo cáo 11 theo lệnh ghi/giây, không theo RPS.** `R2-06` gãy ở 428–449 RPS nhưng đó là khoảng **42–45 lệnh ghi/giây** (phần còn lại là đọc); `R2-02` ở 250 RPS làm khoảng 25 lệnh ghi/giây. Lượt này DB commit trung bình ≈ 97 lệnh ghi/giây, **gấp hơn hai lần** điểm gãy ghi của báo cáo 11. Nên đường ghi vào quỹ không tệ hơn đường ghi thường; trần là chi phí DB cho mỗi lệnh ghi trên `m7g.large` (mỗi lệnh còn được chấm điểm ML, chấm lại ở hai mốc nén, ghi `audit_log`, `notification_log`...).
- **Loại lỗi (toàn lượt, 109.641 lỗi hệ thống):** 503 `pool_exhausted` **13.444** (hết pool kết nối DB của api), 503 `bulkhead` **8.258** (vách ngăn theo tài khoản), chờ khóa `55P03` **4**; phần còn lại là timeout phía client (`status 0`) và 504 từ ALB.
- **Lưu lượng thường (`write_120`/`read_120`, 3 khách):** lệnh chuyển 201 chỉ 17.812/43.059; đọc số dư p95 8,2 giây, đọc lịch sử p95 10 giây.
- **Chấm điểm t=0:** 175.474 lệnh đều có quyết định, **100 %**; độ trễ giao dịch → quyết định p50 **74 giây**, p95 **119 giây**, tối đa 138 giây (SLO 5 giây không đạt; hết hàng chờ 46 giây sau khi k6 dừng). Worker lõi ở 80–94 % CPU.

## 3. Nút thắt

| Tầng | Số đo (04:55Z–05:30Z) |
|---|---|
| RDS CPU | 90 % ở 5 phút đầu, **99 %** từ phút 5 đến hết lượt |
| RDS kết nối | tối đa 80 / 200 (pool api bão hòa, không phải trần RDS) |
| `api` CPU | 80–88 %, **100 %** từ phút 15 |
| `worker` lõi CPU | 80–94 % |
| `worker-graph` CPU | **99 %** suốt lượt |
| Alarm đã kêu | `transfer-to-flag-p95`, `redis-fallback`, `risk-config-redis-fallback`, `graph-events-age`, `api-5xx-rate`, `outbox-age`, `transfer-latency-p95`, `read-latency-p95`, `graph-delayed-due-age`, `risk-events-age` ([alarm-history.json](results/fan-in-20261207/alarm-history.json)); `deferred-credit-age` **không** kêu |

`pg_stat_statements` ([pgss-delta.txt](results/fan-in-20261207/pgss-delta.txt)), delta một lượt:

- Câu khóa tài khoản của api (`SELECT a.id, a.customer_id …`, `FOR NO KEY UPDATE`): 175.474 lần, trung bình **81 ms**, độ lệch chuẩn 335 ms. Đây là chỗ chờ, nhưng không còn chờ khóa dòng quỹ (lệnh ủng hộ chỉ khóa dòng người gửi, ADR-17); chờ ở đây là xếp hàng khi CPU DB đã đầy.
- Ba câu đặc trưng ML t=0 của worker (`v_transfer_facts`): 175.474 lần mỗi câu, tổng khoảng **1.550 giây** DB, tức khoảng một phần ba thời gian câu lệnh còn lại. Chấm điểm và nhận quỹ cạnh tranh cùng một RDS 2 vCPU.
- Ghi có trễ rẻ: `settle_pending_credits` 4.380 lần, trung bình **25,7 ms**, tổng khoảng 113 giây.
- Đối soát sổ cái định kỳ của worker (`reconciliation.service.ts`, câu `WITH unsettled AS …`): 60 lần, trung bình **7,4 giây**, mỗi lần đọc khoảng 457.000 buffer, tổng khoảng **443 giây**. Với quỹ nhận hàng chục nghìn dòng trong một lượt, câu này là một nguồn tải CPU cho RDS, chạy cùng lúc với lưu lượng; cần xem lại tần suất hoặc cách tính khi đo cỡ RDS lớn hơn.

## 4. Việc chưa biết, nên làm tiếp

- **Chưa biết trần của quỹ trên `m7g.xlarge` sau ADR-17.** Một lượt `p50..p300` trên `xlarge` (không nén cấu hình khác) cho biết nút thắt có còn là CPU DB hay đã sang chỗ khác. Chi phí khoảng 2 giờ, cần techlead duyệt vì lệch khỏi cấu hình Đợt 2.
- **Tách chấm điểm khỏi RDS chính** (read replica cho `v_transfer_facts`) hoặc đặc trưng t=0 đọc nhẹ hơn: một phần ba thời gian DB là chấm điểm.
- **`pool_exhausted` 13.444:** hỏi lại `DATABASE_POOL_MAX` (10) và thời gian chờ pool khi DB đã đầy CPU; hiện api trả 503 sau khi giữ kết nối rất lâu.
- `FANIN_SPEND=0`: bước quỹ chi trong lúc nhận chưa được đo; theo ADR-17 bổ sung, quỹ chỉ chi sau khi hết đợt, nên không nên đòi `201` cho nó.

## 5. Giới hạn

- Một lượt, không lặp, không khoảng tin cậy.
- So với 29/11 khác cỡ RDS (`xlarge` → `large`), khác image, khác cấu hình worker và có chấm điểm ML ba mốc; chỉ so dạng đường cong.
- Mục tiêu 300 lệnh/giây là mục tiêu của kế hoạch, **không phải NFR** (NFR-SCAL-02 là 20 lệnh/giây vào một tài khoản, p95 < 1 giây; lượt này đạt ở 50/giây).
- Ước lượng goodput theo thời lượng thực của pha; `committedNotSeen` làm goodput thật vào DB cao hơn số phía client.
- `flag-latency.json` ghi nhãn chế độ cũ (`rule_only`) trong trường `modes`; đó là nhãn của công cụ, không phải bộ luật đang chạy (v7, `model_only`).
- Chi phí: stack `session` sống khoảng 1 giờ và `loadgen` khoảng 1 giờ 15 phút; ước lượng khoảng 1,5–2 USD theo đơn giá báo cáo 11, **chưa** đối chiếu Cost Explorer (số của ngày chưa có).
- Dọn: `terraform destroy` cả `session` (74 tài nguyên) và `loadgen` (14), bucket rỗng, `verify-clean.sh` thoát 0 (`sạch (13 loại)`), Cognito về đúng 6 người dùng không tạm. Hai lệnh hủy chạy chồng nhau một lần (khóa state báo lỗi ở lần thứ hai, lần đầu hủy xong); không để sót gì.
