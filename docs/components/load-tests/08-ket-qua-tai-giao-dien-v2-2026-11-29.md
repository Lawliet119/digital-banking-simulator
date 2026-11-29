# load-tests: Đo lại đủ năm bài sau giao diện v2 và ADR-16 (2026-11-29)

> **Status:** Implemented (một phiên, một lượt mỗi bài, đã dọn sạch) · **Owner:** Dev (đo thay Platform & Ops) · **Verified against code:** chạy thật trên AWS `ap-southeast-1` từ 00:19Z đến 01:50Z ngày 2026-11-29 (07:19 đến 08:50 giờ Việt Nam), mọi số lấy từ k6, `pg_stat_statements` và CloudWatch của lượt thật · **Cập nhật:** 2026-11-29 · Báo cáo trước: [04](04-ket-qua-bl-418-2026-11-22.md) (BL-418), [06](06-ket-qua-thoi-gian-toi-co-2026-11-22.md) (thời gian tới cờ) · Kết quả thô: [results/](results/) (thư mục `v2-*-20261129`)

## 0. Tóm tắt

Đo lại đủ năm bài như đợt [DBS-166](02-ket-qua-tai-cloud-2026-11-21.md) (`rate-limit`, `baseline`, `hot-account`, `duplicate`, `stress`), trên image `main` sau ba thay đổi lớn kể từ đợt đo trước: đăng ký bằng QR CCCD (#262), chấm điểm gian lận chỉ bằng sáu luật và xóa các cột AI (ADR-16, #263), web tĩnh trên S3 + CloudFront.

| Bài | Kết quả | So với đợt trước gần nhất |
|---|---|---|
| `rate-limit` (giới hạn mặc định 10/100) | **Đạt**: 10 lần 201 rồi 429; 100 lần 200 rồi 429; `RATE_LIMITED`, `Retry-After` | như [02](02-ket-qua-tai-cloud-2026-11-21.md) |
| `baseline` 12 → 60 → 120 RPS | **Đạt cả ba plateau** (`meetsDoD3` `true`): **0 lỗi, 0 dropped**; plateau 120: chuyển p95 **68,0 ms**, p99 242,9 ms; đọc số dư p95 33,1 ms, lịch sử 39,5 ms | 04: p95 91,9 ms, p99 585,5 ms, 9 lỗi, `meetsDoD3` `false` |
| p95 chuyển tiền **từng phút** ở plateau 120 | **Đạt: 16 trên 16 khung dưới 300 ms** (cao nhất 143 ms) | 04: 13 trên 15 (2 khung 442 và 377 ms); 03: 11 trên 16 |
| `hot-account` 20 lệnh/giây, 15 phút | **Đạt**: 18.001 lệnh, tất cả 201, **0 lỗi**; p95 **86,4 ms**, p99 154,7 ms | 03 lượt 1: p95 121 ms, 4 timeout |
| `duplicate` | **Đạt**: 61 loạt × 10 bản trùng = 610 lần 201 cùng thân, 61 lần 422 `IDEMPOTENCY_KEY_REUSED`, 122/122 check | 03: 600 × 201, 60 × 422 |
| `stress` 120 / 180 / 240 RPS | 120: **đạt** (p95 112 ms, 0 lỗi); 180: **0 lỗi, 0 dropped** nhưng p95 chuyển 592 ms, đọc 172–238 ms (vượt ngưỡng); 240: **gãy** (91,8% lỗi, 11.806 dropped) | 04: 180 có 0,13% lỗi; 240: 68,9% lỗi |
| Bất biến sổ cái (DBS-69) | `invariantExit` 0 sau cả năm lượt | như trước |
| Giao dịch → quyết định chấm điểm | p95 0,57 / 0,75 / **1,31 giây** ở 12 / 60 / 120 RPS (`baseline`), dưới SLO 5 giây; `stress` 180: p95 16,1 giây (worker bão hòa) | xem §4 |
| `HTTPCode_ELB_5XX_Count` | 0 trong `baseline`, `hot-account`, `duplicate` | 04: 0 |

**Kết luận trung thực.** Lượt này đạt mọi ngưỡng NFR ở 120 RPS, kể cả điều kiện «p95 từng phút dưới 300 ms» mà BL-419 và BL-423 còn để mở. Nhưng đây là **một lượt trên DB mới**: hai lượt cùng cấu hình của DBS-173 từng cho kết quả khác nhau, và các lần đứng hình 1–2 giây của BL-419 vẫn chưa có nguyên nhân. Vì vậy lượt này là bằng chứng hệ thống **có thể** đạt, chưa chứng minh **luôn** đạt. BL-419 giữ mở, ghi thêm lượt này (§6). Điểm gãy không đổi về bản chất: CPU của api (2 × 0,5 vCPU) và worker (0,25 vCPU), không phải RDS (BL-417).

## 1. Cấu hình đo

Giống [04 §1](04-ket-qua-bl-418-2026-11-22.md#1-cấu-hình-đo) (2 task api 0,5 vCPU, 1 worker 0,25 vCPU, RDS `db.t4g.small` Multi-AZ PostgreSQL 17, Valkey 1 primary + 1 replica, giới hạn tốc độ nâng lên 1.000.000 sau bài `rate-limit`, máy tải `t3.medium` cùng VPC, k6 v2.3.0, fixture 3 khách). Khác:

| Hạng mục | Đợt này |
|---|---|
| Image `dbs-api` | `79e171ed9c4f96b28f4234e115d7be3203a81362` (`main` sau #263, build của workflow Image) |
| Migration | đến `RemoveExternalAi1795000017000` (thêm `AddCustomerIdentity1795000016000` của #262) |
| WAF | **tắt** (`waf_enabled=false`, bắt buộc khi bật web, xem [infra/terraform/README](../../../infra/terraform/README.md#giao-diện-web-s3--cloudfront-giao-diện-v2)); đợt trước bật WAF và miễn trừ IP máy tải. k6 vẫn gọi thẳng ALB HTTPS, không qua CloudFront |
| Web | bật (S3 + CloudFront); không có lưu lượng web trong lúc đo |
| DB | không mới hoàn toàn: trước `prepare` đã có một lượt kiểm thử luồng đăng ký trên web (2 khách đăng ký bằng QR, 1 lệnh nạp, 1 lệnh chuyển). Để kế hoạch seed (BL-213) chạy được, hai tài khoản đã được nạp bù bằng API nhân viên về đúng mốc «đã nạp» của kế hoạch (người dùng đồng ý, sổ cái vẫn cân: `invariantExit` 0). Ảnh hưởng tới số đo: không đáng kể (vài dòng so với 52.000 giao dịch) |
| Thứ tự | `prepare` → `pgss reset` → `rate-limit` → nâng giới hạn, `update-service` → `baseline` → `hot-account` → `quiesce` → `duplicate` → `stress` |
| `pg_stat_statements` | bật và reset trước lượt đầu (`pgss.sh`, BL-420); chụp sát đầu và cuối `baseline` và `stress`. Ảnh cuối `baseline` chụp khi `hot-account` đã chạy khoảng một phút, nên delta `baseline` lẫn ≈ 1.200 lệnh của `hot-account` |
| Số lượt | một lượt mỗi bài: **không có khoảng tin cậy** |

## 2. Cách đo và đọc số

Như [02 §2](02-ket-qua-tai-cloud-2026-11-21.md#2-cách-đo-và-đọc-số): k6 `constant-arrival-rate`; p95/p99 tính từ `requests.csv.gz`; phán quyết theo plateau ở `aggregate.json › plateaus` (lỗi < 0,1%, không dropped, mọi 429 ngoài `rate-limit` là lỗi); p95 theo phút lấy `per-minute.json`, chỉ khung có ≥ 500 mẫu (≥ 800 với `hot`); độ trễ giao dịch → quyết định lấy `flag-latency.json` (DBS-174); CPU là trung bình và đỉnh theo phút của CloudWatch trong đúng cửa sổ plateau.

## 3. Số liệu

### 3.1 `baseline` (mỗi plateau 15 phút, 80% đọc / 20% chuyển)

| Plateau | Request | Lỗi / dropped | Chuyển p50 / p95 / p99 (ms) | Đọc số dư p95 | Đọc lịch sử p95 | Khung > 300 ms |
|---|---|---|---|---|---|---|
| 12 | 10.802 | 0 / 0 | 21,8 / 32,4 / 66,4 | 18,5 | 21,4 | 0 |
| 60 | 54.001 | 0 / 0 | 26,7 / 39,4 / 145,0 | 21,6 | 25,5 | 0 / 15 (cao nhất 102) |
| 120 | 108.002 | 0 / 0 | 27,9 / **68,0** / 242,9 | 33,1 | 39,5 | **0 / 16** (cao nhất 143) |

| CloudWatch | Plateau 120 | Cả lượt |
|---|---|---|
| CPU RDS trung bình / đỉnh | 40,8% / 47,2% | 23,0% / 47,2% |
| CPU api trung bình / đỉnh | 38,8% / 46,8% | 22,6% / 46,8% |
| CPU worker trung bình / đỉnh | 63,0% / 85,8% | 34,8% / 85,8% |
| Kết nối RDS đỉnh | 30 | 30 |

`pg_stat_statements` cả lượt ([v2-pgss-20261129/baseline-delta.txt](results/v2-pgss-20261129/baseline-delta.txt)): truy vấn đặc trưng của worker 9,57 ms + 1,83 ms ≈ **11,4 ms mỗi giao dịch** (DBS-173 sau tối ưu: 11,8 ms); truy vấn khóa tài khoản của api trung bình 3,28 ms (04: chờ khóa 9,8 ms ở plateau 120).

### 3.2 `hot-account` (20 lệnh/giây, 15 phút, một nguồn vào một đích)

18.001 lệnh, tất cả 201, 0 lỗi; p50 28,3 / p95 **86,4** / p99 154,7 ms, max 1.583 ms. p95 theo phút tăng đều 57 → 116 ms khi lịch sử 30 ngày của nguồn nóng lên **29.535 dòng** cuối lượt: đúng dạng chi phí O(cửa sổ 30 ngày) của [BL-413](../../BACKLOG.md). Lượt này **chưa chạm** mức ≥ 40.000 dòng mà DBS-173 lượt 2 gãy (10,4% timeout), nên không nói gì mới về BL-413. CPU RDS 35,3% / 43,0%, worker 48,4% / 53,5%, api 11,2% / 15,7%.

### 3.3 `stress` (mỗi plateau 5 phút)

| Plateau | Đạt được | Lỗi / dropped | Chuyển p95 / p99 (ms) | Đọc số dư / lịch sử p95 | CPU RDS / api / worker (tb / đỉnh) |
|---|---|---|---|---|---|
| 120 | 120,0 RPS | 0 / 0 | 112,1 / 483,6 | 45,5 / 56,8 | 37,6/54,2 · 34,7/49,9 · 54,8/80,1 |
| 180 | 179,6 RPS | **0 / 0** | 591,5 / 1.151,4 | 172,1 / 238,1 | 72,7/81,3 · 53,8/66,0 · 86,7/94,3 |
| 240 | 199,3 RPS | 55.230 (91,8%) / 11.806 | timeout 2 s | timeout 2 s | 62,7/83,2 · 52,8/**100** · 60,5/94,6 |

`runExit` 99 là k6 báo vượt ngưỡng (đúng mục đích của `stress`: tìm điểm gãy, không nới ngưỡng); `invariantExit` 0. `pg_stat_statements` cả lượt `stress`: truy vấn khóa tài khoản của api trung bình **129 ms** (25.163 lần), truy vấn đặc trưng của worker 61,6 + 8,4 ms: ở 180 và 240 RPS thời gian chờ khóa và CPU, không phải truy vấn chậm, chiếm phần lớn.

### 3.4 `duplicate` và `rate-limit`

`duplicate`: 61 loạt trong 60 giây (k6 kịp thêm một loạt), mỗi loạt 10 bản sao song song cùng `Idempotency-Key` trả 201 cùng thân, bản đổi số tiền trả 422 `IDEMPOTENCY_KEY_REUSED`; p95 54,9 ms; `quiesce` trước đó: 52.584 → 52.584 giao dịch sau 30 giây. `rate-limit`: `runExit` 0, đúng như [02 §5](02-ket-qua-tai-cloud-2026-11-21.md#5-các-bài-còn-lại).

## 4. Thời gian giao dịch → quyết định chấm điểm

| Cửa sổ | Giao dịch | Đã chấm | Cờ | Quyết định p50 / p95 / p99 (ms) |
|---|---|---|---|---|
| `baseline` 12 | 2.161 | 2.161 | 0 | 331 / 574 / 612 |
| `baseline` 60 | 10.800 | 10.800 | 0 | 473 / 752 / 950 |
| `baseline` 120 | 21.600 | 21.600 | 0 | 840 / **1.314** / 1.625 |
| `hot-account` | 18.000 | 18.000 | 0 | 680 / 1.042 / 1.305 |
| `stress` 120 | 7.200 | 7.200 | 0 | 953 / 1.907 / 3.429 |
| `stress` 180 | 10.800 | 10.800 | 0 | 4.696 / **16.062** / 20.268 |

Không còn giao dịch chưa chấm sau 120 giây (`flagLatencyExit` 0). **Không có cờ** trong lượt này: bộ luật `v1` mặc định và ba khách seed đã có lịch sử không trúng ngưỡng, nên **thời gian tới cờ không đo được**; con số so sánh được là thời gian tới quyết định (mỗi quyết định đi cùng đường SQS và worker như cờ). Đợt [06](06-ket-qua-thoi-gian-toi-co-2026-11-22.md) dùng bộ luật làm mọi giao dịch đều có cờ (trường hợp xấu nhất, có thêm ghi cờ, thông báo nhân viên và audit), nên 578 / 828 / 2.009 ms ở đó **không so trực tiếp** với cột p95 ở đây. Ở `stress` 180, worker 0,25 vCPU (86,7% trung bình, đỉnh 94,3%) không theo kịp 36 sự kiện mỗi giây: quyết định trễ tới 16 giây, vượt SLO 5 giây, dù api vẫn trả 201 (tách đồng bộ / bất đồng bộ của ADR-03 làm đúng việc của nó).

## 5. Vì sao tốt hơn đợt trước (giả thuyết, chưa tách riêng)

Từ đợt 04 đến đợt này, các thay đổi chạm đường chuyển tiền: bộ đếm hạn mức ngày (BL-418, đã có ở 04), relay đặt được chu kỳ và cỡ lô (DBS-175, giữ mặc định), drain khi SIGTERM (BL-381), xóa các cột và nhánh AI (ADR-16: bớt cột ghi ở `risk_decisions`, worker không còn đọc cấu hình AI). Không thay đổi nào ở đây nhắm vào đuôi độ trễ của api, và WAF tắt bớt một chặng xử lý ở biên. Không đủ dữ liệu để nói cái nào tạo ra khác biệt; một lượt không loại được may rủi (§0).

## 6. Giới hạn và việc còn mở

- **BL-419** (đứng hình 1–2 giây): lượt này không có khung nào vượt 300 ms và p99 plateau 120 là 243 ms, nhưng một lượt không đóng được BL-419. Đóng khi có ít nhất hai lượt liền đạt trên DB mới, có WAF bật như cấu hình demo không bật web.
- **BL-417** (cỡ task): điểm gãy vẫn ở CPU api (đỉnh 100% ở 240) và worker (94% ở 180 và 240).
- **BL-413** (tài khoản nóng ≥ 40.000 dòng): lượt này dừng ở 29.535 dòng, không đo được.
- Thời gian tới cờ dưới tải không đo trong lượt này (§4).
- Một lượt mỗi bài, ba khách, một IP nguồn: không có khoảng tin cậy ([02 §3](02-ket-qua-tai-cloud-2026-11-21.md#3-tính-đại-diện-đọc-trước-khi-trích-số)).

## 7. Dọn dẹp

Sau lượt cuối: kéo kết quả về, `terraform destroy` stack `session` (cùng bộ biến lúc đo) rồi `loadgen` (máy tải, bucket tạm, client Cognito `dbs-loadgen`, luật ingress 5432); token tải đã bị `prepare` xóa khỏi máy tải và bucket. `destroy` session 75 tài nguyên trong 8 phút 9 giây, `loadgen` 14 tài nguyên trong 41 giây; `verify-clean.sh` thoát 0 (13 loại sạch); `list-user-pool-clients` chỉ còn `dbs-app`.

## 8. Kết quả thô

`results/v2-{rate-limit,baseline,hot-account,duplicate,stress}-20261129/`: `aggregate.json`, `per-minute.json`, `flag-latency.json`, `summary.json`, `invariants.txt`, `exit.json`, `requests.csv.gz` (không có id tài khoản hay token); `raw.json` chỉ giữ SHA-256 và kích thước (bản nén nằm trong bucket tạm, đã xóa cùng stack). `results/v2-pgss-20261129/`: delta `pg_stat_statements` của `baseline` và `stress`.
