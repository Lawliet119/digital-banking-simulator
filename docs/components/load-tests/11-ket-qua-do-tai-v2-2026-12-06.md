# load-tests: Chiến dịch đo tải bản 2 (BL-464) — Khám phá trần chịu tải & Right-Sizing 250 RPS (2026-12-06)

> **Status:** Implemented (2 đợt đo đầy đủ trên AWS `ap-southeast-1`, đã dọn sạch 100% cả 2 đợt) · **Owner:** Dev / Techlead (`huyasuo1109@gmail.com`) · **Verified against code:** chạy thật trên AWS `ap-southeast-1` ngày 2026-12-06, Đợt 1 (`05:08Z–09:49Z`) và Đợt 2 (`10:11Z–13:21Z`), trên cùng image ECR `dbs-api` tag `9129a6c9eef6bebad5c0bb56e762483e84e976df` (`main` sau PR #322). Số liệu trích từ k6 (`aggregate.json`, `per-minute.json`, `summary.json`), `flag-latency.json`, `fraud-eval.json`, `delayed-scoring.json`, `kb12-review.json`, `invariants.txt`, `pg_stat_statements`, CloudWatch Metrics / Alarm History và ECS Container Insights · **Cập nhật:** 2026-12-06 · Đặc tả: [2026-12-05-load-scenarios-v2.md](../../plans/2026-12-05-load-scenarios-v2.md) · Runbook: [load-test-v2-aws.md](../../runbooks/load-test-v2-aws.md) · Báo cáo trước: [10-ket-qua-m9-2026-12-05.md](10-ket-qua-m9-2026-12-05.md) · Bằng chứng lưu kho: [results/v2-20261206/](results/v2-20261206/)

## 0. Tóm tắt điều hành

Chiến dịch đo tải bản 2 (`BL-464`) được thực hiện thành **hai đợt độc lập** trên cùng bản build `9129a6c9` (đã tích hợp toàn bộ sửa lỗi của Báo cáo 10: tách `worker` và `worker-graph`, role `dbs_readonly`, phân loại 503 bằng `X-Busy-Reason`, tối ưu `graph-sync` / Neo4j, dân số 8.000 khách sạch + 200 tác nhân chèn 6 mẫu gian lận thực):

1. **Đợt 1 — Khám phá giới hạn (Capacity Discovery, cấu hình chuẩn §5.1, ~1.050 USD/tháng):**
   - Đạt **100% NFR** ở toàn bộ bộ kịch bản mục tiêu **120 RPS**: `KB-02` ghi nhận `174.187` request, **0 lỗi**, **0 dropped**, chuyển tiền p50/p95/p99 = **28,6 / 36,3 / 74,5 ms** (< 300 ms / < 1 s), đọc p95 max = **26,8 ms** (< 150 ms) trên 42 endpoint.
   - Chấm lại 24h và 168h (nén 3 phút / 21 phút) trên `worker-graph xlarge` đạt **100% (17.271 / 17.271 giao dịch)** với p95 lag **29,00 s / 29,08 s** (< 60 s SLO); cờ rác trên dân số sạch chỉ **5,20 / 1.000** (≤ 20/1.000).
   - Ở `KB-08` và `KB-08b` (ramp mở rộng `120 → 1.000 RPS`), hệ thống **vẫn đạt toàn bộ NFR tới 540 RPS** (`0 lỗi`, chuyển tiền p95 **183,7 ms**) và chỉ chạm ngưỡng gãy tại **~580–630 RPS** khi CPU container `dbs-api` chạm trần `511,97 / 512` (100%) nhanh hơn tốc độ scale-out task 5–6; RDS `m7g.xlarge` lúc đó mới dùng tối đa 40,2% CPU.
   - **Kết luận Đợt 1:** Cấu hình §5.1 đang **dư thừa đáng kể** cho cả mục tiêu 120 RPS lẫn 250 RPS (ở 120 RPS, RDS chỉ chạy ~9,7% CPU, `worker` 6,9%, `worker-graph` 2,6%).

2. **Đợt 2 — Right-Sizing mục tiêu 250 RPS (~520 USD/tháng, giảm ~50% chi phí hạ tầng) + Sustained Stress & Self-Recovery:**
   - Nén đồng bộ hạ tầng xuống mức cân bằng: `db.m7g.large` Multi-AZ (`max_connections=200`), Valkey `cache.t4g.micro` Multi-AZ, `api` 3×`512/1024` (autoscale 2–4), `worker` 2×`512/1024` (autoscale 2–3), `worker-graph large` (2 vCPU / 6 GiB).
   - **Đạt 100% NFR tại 250 RPS (2,1× NFR-SCAL-01):** `R2-02` chạy `225.010` request ở bậc 250 RPS trong 15 phút, chỉ 1 client timeout 2s (`0,00044%` << 0,1%, giao dịch đã commit sạch vào DB, `badRows=0`), chuyển tiền p50/p95/p99 = **30,6 / 79,0 / 290,0 ms**, đọc p95 max = **67,0 ms**.
   - **Chấm lại 24h & 168h trên `worker-graph large` đạt 100% (33.146 / 33.146 giao dịch)** với p95 lag **29,13 s / 29,12 s** (< 60 s SLO), cờ rác trên dân số sạch **12,06 / 1.000** (≤ 20/1.000), `KB-12` review `100/100` (`0 lỗi`, p95 **24,7 ms**).
   - **Sustained Stress + Breakpoint + Self-Recovery (`R2-06`, 16 phút liên tục không abort):** đạt NFR (`0 lỗi`) suốt `250 → 300 → 350 → 400 RPS` (ở 400 RPS: chuyển tiền p95 **169,6 ms**, đọc p95 max **148,9 ms**); chạm ngưỡng gãy có kiểm soát ở **~425–450 RPS** (`0,23%–0,34%` timeout 2s, `api` tự scale `3 → 4` task, **0 crash / 0 OOM**); và **tự hồi phục tức thì** về `0 lỗi`, chuyển tiền p95 **39,1–45,4 ms** ngay khi hạ tải về 60 RPS.
   - **Bất biến sổ cái (DBS-69):** `invariantExit = 0` trên **100% lượt đo hợp lệ của cả 2 đợt** (cuối Đợt 2: tổng ghi nợ = tổng ghi có = `456.777.673.000 VND`, `balance = 0`, `inFlight = 0`, `violations = []`).

### Đối chiếu trực tiếp với Báo cáo 10 (đóng toàn bộ các phát hiện `BL-456`..`BL-461`)

| Hạng mục | Báo cáo 10 (2026-12-05, M9) | Báo cáo 11 — Đợt 1 (`xlarge`, 120 RPS) | Báo cáo 11 — Đợt 2 (`large`, 250 RPS, -50% chi phí) | Trạng thái |
|---|---|---|---|---|
| Role chỉ-đọc `dbs_readonly` (`BL-456`) | Lỗi quyền `42501` trên `pending_credits` | `invariantExit=0` (10/10 bài) | `invariantExit=0` (6/6 bài) | **Đóng (PASS)** |
| `graph-sync` & `graph_alerts` (`BL-457`) | Kẹt `55P03`, phình 185.389 dòng, #1 pgss | 0 lỗi `55P03`, biến mất khỏi top pgss | 0 lỗi `55P03`, biến mất khỏi top pgss | **Đóng (PASS)** |
| Chấm lại 24h & 168h dưới tải (`BL-458`) | Đứng hẳn (0 dòng tải, tồn 102.552 tin SQS) | **100%** (17.271/17.271), p95 **29,0 / 29,1 s** | **100%** (33.146/33.146), p95 **29,1 / 29,1 s** | **Đóng (PASS)** |
| Phân loại 503 & `hot-account` 20/s (`BL-459`) | Chồng 2 lượt (40/s), 107 lỗi 503 không rõ loại | `3/72.008` (`0,0042%`), 100% `bulkhead`, p95 **38,8 ms** | `4/48.007` (`0,0083%`), 100% `bulkhead`, p95 **81,7 ms** | **Đóng (PASS)** |
| Tách `worker` / `worker-graph` (`BL-460`) | Worker bão hòa 88–99% ngay từ 12 RPS | `worker` **6,9%**, `worker-graph` **2,6%** @ 120 RPS | `worker` **27,3%**, `worker-graph` **11,4%** @ 250 RPS | **Đóng (PASS)** |
| Dân số 8.000 khách + 6 mẫu gian lận (`BL-461`) | 3 khách chuyển vòng → ~100% gắn cờ | Cờ sạch **5,20/1.000**; 6/6 mẫu gian lận | Cờ sạch **12,06/1.000**; 6/6 mẫu gian lận | **Đóng (PASS)** |

---

## 1. Cấu hình hai đợt đo & Phân tích Right-Sizing

Cả hai đợt dùng cùng image ECR `dbs-api` tag `9129a6c9eef6bebad5c0bb56e762483e84e976df`, cùng máy tải EC2 `t3.large` đặt trong VPC `ap-southeast-1a` (`k6 v2.3.0`, Node 24), cùng bộ luật ML v7 (`model_only`, model `lgbm-v5-20261205-s20261206`; bản đầu của báo cáo này ghi nhầm v6 và `lgbm-v3`, đính chính 2026-12-06 vì image `9129a6c9` nằm sau PR #320 và chỉ đọc v7; một điểm, 3 mốc `0 / 24h / 168h`, mốc nén `180.000 ms` / `1.260.000 ms`, `NODE_ENV=staging`), cùng dân số tải 8.204 người dùng Cognito tạm (`8.000` khách sạch + `200` tác nhân gian lận + `1` thương nhân nóng + `3` nhân viên), `container_insights = enabled`, `waf_enabled = false`, `web_enabled = false`.

| Thành phần | Đợt 1 — Capacity Discovery (§5.1) | Đợt 2 — Right-Sized 250 RPS | Mức cắt giảm |
|---|---|---|---|
| **RDS PostgreSQL 17 (Multi-AZ)** | `db.m7g.xlarge` (4 vCPU, 16 GiB) · `max_connections = 400` | `db.m7g.large` (2 vCPU, 8 GiB) · `max_connections = 200` | **-50% compute/RAM** |
| **ElastiCache Valkey (Multi-AZ 1+1)** | `cache.t4g.small` | `cache.t4g.micro` | **-50% RAM/chi phí** |
| **ECS `api` (Fargate)** | 4 task × `512 CPU / 1024 MiB` (KB-08 bật autoscale 2–6) | 3 task × `512 CPU / 1024 MiB` (autoscale 2–4 @ 60% CPU) | **-25% baseline** |
| **ECS `worker` lõi (Fargate)** | 2 task × `1024 CPU / 2048 MiB` | 2 task × `512 CPU / 1024 MiB` (autoscale 2–3 @ 70% CPU) | **-50% compute/RAM** |
| **ECS `worker-graph` + Neo4j** | `xlarge`: 4 vCPU / 12 GiB (Neo4j heap 4g / pagecache 2g) | `large`: 2 vCPU / 6 GiB (Neo4j heap 2g / pagecache 1g) | **-50% compute/RAM** |
| **ALB + NAT GW + SQS + Logs** | Giống nhau (2 AZ, ALB chứng chỉ tự ký dev) | Giống nhau | Giữ nguyên HA |
| **Ước tính chi phí chạy 24/7 (SG)** | **~1.050 USD / tháng** | **~520 USD / tháng** | **Tiết kiệm ~50%** |

> **Xác minh thực tế `SHOW max_connections` (A6):** kiểm tra trực tiếp bằng role `dbs_readonly` trên RDS ở đầu mỗi đợt xác nhận `db.m7g.xlarge` = **`400`** và `db.m7g.large` = **`200`** (khớp với bảng năng lực kết nối trong Terraform).

---

## 2. Phân loại kịch bản (Taxonomy) & Bảng tổng hợp

Để tránh nhầm lẫn giữa kiểm thử tải danh định (Load Test) và kiểm thử chịu đựng/phá vỡ (Stress Test), toàn bộ 16 lượt chạy thực tế được phân loại tường minh:

### 2.1 Đợt 1 — Cấu hình §5.1 (`05:08Z–09:49Z`, tổng 10 kịch bản)

| Mã | Loại kiểm thử | Cấu hình tải | Tổng request | Lỗi hệ thống | Transfer p50 / p95 / p99 (ms) | Read p95 max (ms) | Bất biến | Kết quả |
|---|---|---|---:|---:|---:|---:|---|---|
| **KB-00** | Smoke + Fraud Gate | 2 RPS, 2m + 6 mẫu gian lận | 247 | 0 (0,00%) | — / **47,8** / — | — | PASS (0) | **PASS** |
| **KB-07** | Rate-Limit Functional | Giới hạn mặc định (10 tx / 100 IP) | 114 checks | 0 (0,00%) | 10×201→429; 100×200→429 | `Retry-After` OK | PASS (0) | **PASS** |
| **KB-01** | Warm-up (Load) | 60 RPS, 30m (80/20) | 108.007 | 0 (0,00%) | — / **41,7** / 80,7 | 27,5 | PASS (0) | **PASS** |
| **KB-02** | **Stepped Load Baseline** | **12→60→120 RPS, 45m** + Fraud + KB-12 | 174.187 | **0 (0,00%)** | **28,6 / 36,3 / 74,5** (@120) | **26,8** (42 ep) | PASS (0) | **PASS** |
| **KB-03** | Write-Heavy Load (W) | 120 RPS, 80/20 ghi nặng, 15m | 108.002 | 0 (0,00%) | — / **39,6** / 129,1 | 21,2 | PASS (0) | **PASS** |
| **KB-04** | Hot-Account Contention | 20 tx/s vào thương nhân M + 60 RPS nền, 15m | 72.008 | 3 (`0,0042%`, `bulkhead`) | — / **38,8** / 96,7 (M) | 0 lỗi nền | PASS (0) | **PASS** |
| **KB-06** | Idempotency / Duplicate | 61 loạt × 10 gọi trùng + 61×422 | 671 | 0 (0,00%) | 61 tx / 0 trùng lặp | 122/122 checks | PASS (0) | **PASS** |
| **KB-08** | Capacity Ramp (Autoscale) | 120 → 360 RPS, 27m (`api` 2–6) | 388.679 | **0 (0,00%)** | — / **38,9** / 115,6 | 22,5 | PASS (0) | **PASS** |
| **KB-08b** | **Breakpoint Stress** | 360 → 1.000 RPS (`abortOnFail`) | ~197k | Đạt NFR tới **540 RPS**; gãy **~580–630 RPS** | **183,7** (@540) → 1.161,7 (@581) | Timeout 2s ở phút 7 | PASS (0) | **Tìm đúng điểm gãy** |
| **KB-09** | **Spike Stress** | 12 → 240 → 12 RPS + 10m hồi phục | 55.074 | **0 (0,00%)** | — / **42,6** / — | 26,5 | PASS (0) | **PASS** |

### 2.2 Đợt 2 — Cấu hình Right-Sized 250 RPS (`10:11Z–13:21Z`, tổng 6 kịch bản)

| Mã | Loại kiểm thử | Cấu hình tải | Tổng request | Lỗi hệ thống | Transfer p50 / p95 / p99 (ms) | Read p95 max (ms) | Bất biến | Kết quả |
|---|---|---|---:|---:|---:|---:|---|---|
| **R2-01** | Warm-up (Load) | 60 RPS, 30m | 108.007 | 0 (0,00%) | 25,5 / **43,0** / 114,8 | 25,8 | PASS (0) | **PASS** |
| **R2-02** | **Stepped Load Baseline** | **120 RPS (15m) → 250 RPS (15m)** + Fraud + 25m drain + KB-12 | 333.017 | 0 (@120) · 1 (`0,00044%` @250) | **23,9 / 42,3 / 124,7** (@120)<br>**30,6 / 79,0 / 290,0** (@250) | **67,0** (29 ep) | PASS (0) | **PASS 100% NFR** |
| **R2-03** | Write-Heavy Load (W) | 120 RPS, 80/20 ghi nặng, 10m | 72.002 | 0 (0,00%) | 29,6 / **85,0** / 241,5 | 45,2 | PASS (0) | **PASS** |
| **R2-04** | Hot-Account Contention | 20 tx/s vào M + 60 RPS nền, 10m | 48.007 | 4 (`0,0083%`, `bulkhead`) | — / **81,7** / 168,7 (M) | 42,0 (0 lỗi nền) | PASS (0) | **PASS** |
| **R2-05** | **Spike Stress** | 12 → 240 → 12 RPS + 10m hồi phục | 55.074 | **0 (0,00%)** | 32,9 / **104,5** / 281,3 | 89,9 (13 ep) | PASS (0) | **PASS** |
| **R2-06** | **Sustained Stress + Breakpoint + Recovery** | **250→300→350→400→450→60 RPS** (16m, `LOAD_NO_ABORT=1`) | 231.497 | 148 (`0,064%` tổng; 0 lỗi ≤ 400 & hồi phục) | **169,6** (@400) → **992,0** (@428) → **39,1–45,4** (hồi phục) | 148,9 (@400) → 27,1–51,8 (hồi phục) | PASS (0) | **Đạt NFR ≤ 400; tự hồi phục tức thì** |

---

## 3. Chi tiết đường tiền & Stress / Breakpoint / Self-Recovery

### 3.1 Đường tiền ở mục tiêu 120 RPS (Đợt 1) và 250 RPS (Đợt 2)

- **Đợt 1 (`KB-02`, 120 RPS):** 174.187 request, 0 lỗi, 0 dropped. Chuyển tiền p50 = `28,6 ms`, p95 = `36,3 ms`, p99 = `74,5 ms` (cách xa ngưỡng SLO 300 ms / 1.000 ms). Đọc p95 cao nhất trong 42 endpoint là `26,8 ms` (< 150 ms).
- **Đợt 2 (`R2-02`, 120 → 250 RPS):**
  - Ở bậc **120 RPS** (108.007 request): `0` lỗi, chuyển tiền p50/p95/p99 = **23,9 / 42,3 / 124,7 ms** — gần tương đương Đợt 1 dù chi phí hạ tầng giảm một nửa.
  - Ở bậc **250 RPS** (225.010 request, 2,1× NFR-SCAL-01): chỉ 1 request bị client timeout 2s (`0,00044%` << 0,1% SLO; đối soát DB xác nhận `committedNotSeen = 1, badRows = 0`, không mất dữ liệu hay trùng lặp). Chuyển tiền p50/p95/p99 = **30,6 / 79,0 / 290,0 ms** (< 300 ms / < 1.000 ms); đọc p95 max = **67,0 ms** (< 150 ms).
- **Hot-Account (`KB-04` và `R2-04`, 20 tx/s vào 1 tài khoản thương nhân + 60 RPS nền):**
  - Đợt 1: 72.008 request, 3 lỗi (`0,0042%`), 100% được phân loại qua header X2 `X-Busy-Reason` là `busy503: {"bulkhead": 3}`; p95/p99 đường nóng = `38,8 / 96,7 ms` (< 1 s); đối soát số dư thương nhân PASS (`8.928.776.000 VND`); mật độ A3 thực tế `tx_count_10m ∈ {2: 13.195, 3: 10.155}`.
  - Đợt 2: 48.007 request, 4 lỗi (`0,0083%`), 100% là `busy503: {"bulkhead": 4}`; p95/p99 đường nóng = `81,7 / 168,7 ms` (< 1 s); luồng nền 60 RPS đạt `0` lỗi (chuyển tiền p95 `66,2 ms`, đọc p95 max `42,0 ms`); đối soát số dư thương nhân PASS (`5.975.431.000 VND`).
  - Chứng minh cơ chế vách ngăn (`TRANSFER_ACCOUNT_CONCURRENCY`) bảo vệ hoàn toàn luồng khách thường khỏi tài khoản nóng ở cả hai kích cỡ RDS.

### 3.2 Breakpoint Stress Đợt 1 (`KB-08b`, 360 → 1.000 RPS)

- `KB-08` ramp `120 → 360 RPS` (27 phút, `api` autoscale 2–6): chạy xong **388.679 request, 0 lỗi**, chuyển tiền p95 **38,9 ms**, `api` chỉ mới scale từ 2 lên 3 task.
- `KB-08b` kéo tiếp `360 → 1.000 RPS`:
  - **Phút 5 (`538,2 RPS`):** **0 lỗi**, chuyển tiền p95 **183,7 ms** → **vẫn đạt toàn bộ NFR ở ~540 RPS**.
  - **Phút 6 (`581,3 RPS`):** chuyển tiền p95 vọt lên **1.161,7 ms** → vượt ngưỡng SLO 300 ms (**điểm gãy ~580 RPS**).
  - **Phút 7 (`~630 RPS`):** phát sinh `2.040` lỗi client timeout 2s, `abortOnFail` ngắt bài tại `07m12s`. Đối soát sau sự cố: `dbCount = 20.168 / clientCreated = 19.652 / committedNotSeen = 516 / badRows = 0`, `invariantExit = 0`.
  - **Nguyên nhân gốc (CloudWatch + Container Insights):** `dbs-api` chạm trần **511,97 / 512 CPU units (100%)** trên 4 task trong khi task 5–6 chưa kịp khởi động; RDS `m7g.xlarge` mới ở 40,2% CPU (70/400 kết nối), Valkey 8,3% CPU, `loadgen` EC2 56,0% CPU.

### 3.3 Sustained Stress + Breakpoint + Self-Recovery Đợt 2 (`R2-06`, 16 phút liên tục)

Thay vì ngắt ngay khi chạm ngưỡng, `R2-06` bật `LOAD_NO_ABORT=1` và giữ tải liên tục theo bậc `250 → 300 → 350 → 400 → 450 RPS` (mỗi bậc 2 phút) rồi hạ thẳng về `60 RPS` trong 6 phút để kiểm chứng **hành vi chịu quá tải có kiểm soát** và **tự hồi phục không can thiệp tay** trên cấu hình 520 USD/tháng ([r2-06-stress-per-minute.json](results/v2-20261206/r2/r2-06-stress-per-minute.json)):

| Phút | Pha | RPS thực đạt | Request | Lỗi hệ thống (%) | Chuyển tiền p50 / p95 / p99 (ms) | Read p95 max (ms) | Trạng thái NFR |
|---:|---|---:|---:|---:|---:|---:|---|
| 0 | Ramp vào 250 | 151,7 | 9.100 | 0 (0,000%) | 33,9 / 142,3 / 444,4 | 190,0 | Khởi động bậc |
| 1 | Stress 250 | **250,0** | 14.998 | **0 (0,000%)** | 27,9 / **70,2** / 172,4 | 51,3 | **PASS NFR** |
| 2 | Ramp 250→300 | 279,6 | 16.775 | 0 (0,000%) | 28,9 / 82,4 / 244,5 | 60,1 | **PASS NFR** |
| 3 | Stress 300 | **300,3** | 18.020 | **0 (0,000%)** | 29,8 / **85,9** / 270,0 | 73,6 | **PASS NFR** |
| 4 | Ramp 300→350 | 329,2 | 19.751 | 0 (0,000%) | 34,2 / 127,0 / 307,5 | 96,1 | **PASS NFR** |
| 5 | Stress 350 | **350,6** | 21.037 | **0 (0,000%)** | 32,6 / **102,0** / 296,1 | 112,2 | **PASS NFR** |
| 6 | Ramp 350→400 | 380,0 | 22.802 | 0 (0,000%) | 33,8 / 187,3 / 452,3 | 141,5 | **PASS NFR** |
| 7 | **Stress 400** | **400,0** | 24.002 | **0 (0,000%)** | 34,6 / **169,6** / 413,3 | **148,9** | **PASS NFR (3,3× mục tiêu 120)** |
| 8 | **Breakpoint ~428** | **427,5** | 25.650 | **87 (0,339%)** | 41,5 / **992,0** / 2.000,2 | 809,0 | **Chạm ngưỡng gãy** (timeout 2s) |
| 9 | **Overload 450** | **449,2** | 26.954 | **61 (0,226%)** | 38,0 / **835,4** / 2.000,3 | 721,7 | **Suy giảm có kiểm soát** (`api` scale 3→4) |
| 10 | Hạ tải 450→60 | 216,6 | 12.997 | **0 (0,000%)** | 35,2 / **95,4** / 436,3 | 64,0 | **Hồi phục tức thì (< 60s)** |
| 11 | Recovery 60 | 60,0 | 3.599 | **0 (0,000%)** | 29,7 / **41,5** / 94,0 | 36,0 | **Ổn định (PASS)** |
| 12 | Recovery 60 | 60,0 | 3.602 | **0 (0,000%)** | 30,0 / **44,8** / 94,4 | 51,8 | **Ổn định (PASS)** |
| 13 | Recovery 60 | 60,0 | 3.601 | **0 (0,000%)** | 30,0 / **39,1** / 74,1 | 27,4 | **Ổn định (PASS)** |
| 14 | Recovery 60 | 60,0 | 3.598 | **0 (0,000%)** | 32,9 / **45,4** / 77,9 | 27,1 | **Ổn định (PASS)** |
| 15 | Recovery 60 | 60,0 | 3.601 | **0 (0,000%)** | 31,8 / **39,8** / 104,8 | 33,3 | **Ổn định (PASS)** |

**Xác minh tình trạng ECS & sổ cái sau `R2-06`:**
- Toàn bộ 3 service giữ nguyên trạng thái khỏe (`api: 4/4`, `worker: 2/2`, `worker-graph: 1/1`), **0 task crash, 0 OOM** (task duy nhất ở trạng thái `STOPPED` trong cả đợt là scale-in chủ động `exitCode=0, ServiceSchedulerInitiated` từ phút thấp tải của `R2-05`).
- Fraud decision xử lý đủ **22.945 / 22.945 giao dịch** (`undecided = 0`, `decP95 = 1.135,8 ms`).
- Bất biến sổ cái ([r2-06-stress-invariants.txt](results/v2-20261206/r2/r2-06-stress-invariants.txt)): `PASS`, `debit = credit = 456.777.673.000 VND`, `balance = 0`, `inFlight = 0`, `violations = []`.

---

## 4. Luồng gian lận, Đồ thị Neo4j, Chấm lại 24h / 168h & KB-12 Review

Bằng chứng JSON đầy đủ: [kb02-fraud-eval.json](results/v2-20261206/r1/kb02-fraud-eval.json), [kb02-delayed-scoring.json](results/v2-20261206/r1/kb02-delayed-scoring.json), [r2-02-fraud-eval.json](results/v2-20261206/r2/r2-02-fraud-eval.json), [r2-02-delayed-scoring.json](results/v2-20261206/r2/r2-02-delayed-scoring.json).

| Chỉ số | Ngưỡng SLO | Đợt 1 — `KB-02` (`xlarge`, 120 RPS) | Đợt 2 — `R2-02` (`large`, 250 RPS) |
|---|---|---:|---:|
| Mẫu gian lận chèn thực tế | 6/6 mẫu | **6/6** (38 ca, 145 giao dịch) | **6/6** (38 ca, 145 giao dịch) |
| Giao dịch gian lận đã quyết định / gắn cờ | — | 145 / 145 decided · **108** flagged | 145 / 145 decided · **112** flagged |
| Độ trễ gắn cờ t=0 p50 / **p95** / p99 | **p95 < 5.000 ms** (NFR-FRD-01) | 370,5 / **573,8** / 620,9 ms | 420,5 / **699,5** / 730,7 ms |
| Dân số sạch: giao dịch / gắn cờ | — | 17.126 / 89 | 33.001 / 398 |
| **Tỷ lệ cờ trên dân số sạch** | **≤ 20 / 1.000** (NFR-FRD-02) | **5,20 / 1.000** (PASS) | **12,06 / 1.000** (PASS) |
| Cảnh báo đồ thị Neo4j khớp manifest (lag p95) | — | **27** (5 cycle, 19 pass-through, 3 smurf) · p95 **664,3 ms** | **12** (4 cycle, 5 pass-through, 3 smurf) · p95 **910,1 ms** |
| **Chấm lại mốc 24h (nén 3m) — độ phủ** | **100%** | **17.271 / 17.271 (100%)** · `unscoredDue=0` | **33.146 / 33.146 (100%)** · `unscoredDue=0` |
| Chấm lại mốc 24h — lag p50 / **p95** / max | **p95 < 60 s** | 15,76 / **29,00** / 30,93 s | 16,47 / **29,13** / 31,02 s |
| **Chấm lại mốc 168h (nén 21m) — độ phủ** | **100%** | **17.271 / 17.271 (100%)** · `unscoredDue=0` | **33.146 / 33.146 (100%)** · `unscoredDue=0` |
| Chấm lại mốc 168h — lag p50 / **p95** / max | — | 15,26 / **29,08** / 31,15 s | 14,52 / **29,12** / 31,62 s |
| Kết quả chấm lại 24h (`NONE / CONFIRMED / OPENED`) | — | `17.105 / 165 / 1` | `32.835 / 305 / 6` |
| Kết quả chấm lại 168h (`NONE / CONFIRMED / OPENED`) | — | `17.113 / 143 / 15` | `32.917 / 173 / 56` |
| **KB-12 Review (2 lượt/s, 100 hồ sơ)** | **p95 < 500 ms**, 0 lỗi | **100/100**, 0 lỗi, p95 **21,05 ms**, `stillOpen=0` | **100/100**, 0 lỗi, p95 **24,70 ms**, `stillOpen=0` |

### Chi tiết độ phát hiện theo từng mẫu gian lận (`R2-02` tại 250 RPS)

| Mẫu gian lận | Số ca | Tổng GD | Gắn cờ t=0 / bất kỳ | Flag lag p95 (ms) | Chấm lại 24h (`CONFIRMED/NONE`) | Chấm lại 168h (`CONFIRMED/NONE`) |
|---|---:|---:|---:|---:|---:|---:|
| `ATO_DRAIN` | 3 | 3 | **3 / 3** | 536,5 | `3 / 0` | `3 / 0` |
| `LAYERING_CYCLE` | 5 | 15 | **15 / 15** | 700,2 | `10 / 5` | `10 / 5` |
| `MULE_FANOUT` | 7 | 42 | **42 / 42** | 652,5 | `42 / 0` | `42 / 0` |
| `PASS_THROUGH` | 5 | 10 | **10 / 10** | 689,3 | `10 / 0` | `10 / 0` |
| `VELOCITY_BURST` | 15 | 45 | **30 / 30** | 712,1 | `30 / 15` | `30 / 15` |
| `SMURF_GATHER` | 3 | 30 | **12 / 12** | 525,1 | `12 / 18` | `12 / 18` |

> **Nhận xét quan trọng:** Giảm `worker-graph` từ `xlarge` (4 vCPU / 12 GiB) xuống `large` (2 vCPU / 6 GiB) trong khi tăng tải lên **gấp đôi** (33.146 giao dịch so với 17.271 giao dịch) hầu như **không làm tăng lag chấm lại** (`29,13 s` so với `29,00 s` — chủ yếu do chu kỳ polling 30 s). Tỷ lệ cờ sạch tăng từ `5,20` lên `12,06 / 1.000` ở 250 RPS là hoàn toàn hợp lý về mặt thống kê vì tần suất giao dịch trên cùng tập 8.000 khách tăng gấp đôi (mật độ tiền gần hơn ngưỡng velocity/pattern), nhưng vẫn thấp hơn đáng kể giới hạn 20/1.000.

---

## 5. Tài nguyên hạ tầng: CloudWatch, Container Insights & `pg_stat_statements`

### 5.1 CloudWatch theo phân đoạn (trung bình / đỉnh theo phút)

**Đợt 1 — Cấu hình §5.1 (`db.m7g.xlarge`, 4 api, 2 worker `1024/2048`, `worker-graph xlarge`):**

| Cửa sổ | `api` CPU (%) | `api` task | `worker` CPU (%) | `worker-graph` CPU (%) | RDS CPU (%) | RDS Conns | `loadgen` CPU (%) |
|---|---:|---:|---:|---:|---:|---:|---:|
| KB-02 — 12 RPS | 3,6 / 8,1 | 4 | 1,9 / 4,5 | 0,7 / 2,0 | 2,8 / 3,4 | 13,1 / 17 | 3,0 / 6,8 |
| KB-02 — 60 RPS | 11,6 / 21,5 | 4 | 4,5 / 6,3 | 1,6 / 3,6 | 5,7 / 6,7 | 26,4 / 31 | 7,5 / 12,0 |
| **KB-02 — 120 RPS** | **18,4 / 35,9** | **4** | **6,9 / 9,3** | **2,6 / 4,8** | **9,7 / 10,9** | **38,2 / 44** | 13,3 / 25,6 |
| KB-03 Write-Heavy | 20,7 / 48,0 | 4 | 12,3 / 16,2 | 5,8 / 14,0 | 14,2 / 17,2 | 46,9 / 58 | 17,9 / 31,3 |
| KB-04 Hot Account | 16,0 / 49,8 | 4 | 13,0 / 16,9 | 11,4 / 19,5 | 16,9 / 20,4 | 40,3 / 46 | 9,5 / 18,4 |
| KB-08 Ramp 120→360 | 49,0 / 90,2 | 2→3 | 12,2 / 21,4 | 24,3 / 45,2 | 19,7 / 26,4 | 46,6 / 60 | 23,9 / 56,0 |
| **KB-08b Ramp 360→630** | **56,1 / 100,0** | **3→4** | 19,9 / 32,8 | 49,1 / 69,6 | 27,5 / 40,2 | 54,3 / 60 | 29,1 / 51,5 |
| KB-09 Spike 12→240→12 | 11,0 / 69,0 | 4 | 3,8 / 15,2 | 28,7 / 49,7 | 7,3 / 19,3 | 25,4 / 69 | 7,6 / 22,7 |

**Đợt 2 — Cấu hình Right-Sized (`db.m7g.large`, 3 api 2–4, 2 worker `512/1024`, `worker-graph large`, Valkey `t4g.micro`):**

| Cửa sổ | `api` CPU (%) | `api` task | `worker` CPU (%) | `worker-graph` CPU / RAM (%) | RDS CPU (%) | RDS Conns (/200) | Valkey 001 CPU (%) | SQS risk / graph age max (s) | `loadgen` CPU (%) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| R2-01 Warm-up (60) | 18,5 / 65,5 | 3 | 10,7 / 49,5 | 3,7 / 24,4 · 43,9% | 14,3 / 34,4 | 27,5 / 60 | 2,5 / 3,5 | 3 / 10 | 7,1 / 23,6 |
| R2-02 Baseline 120 | 33,0 / 70,3 | 3 | 17,1 / 49,4 | 5,1 / 9,6 · 44,5% | 22,3 / 33,7 | 44,6 / 60 | 3,9 / 4,4 | 0 / 10 | 12,3 / 19,4 |
| **R2-02 Baseline 250** | **51,3 / 71,1** | **3** | **27,3 / 49,4** | **11,4 / 25,7 · 44,7%** | **38,4 / 45,6** | **56,9 / 60** | **5,6 / 6,4** | **2 / 25** | 19,5 / 35,1 |
| R2-02 Drain 25m + KB-12 | 1,2 / 4,3 | 3 | 1,7 / 4,5 | 3,2 / 14,8 · 44,6% | 8,7 / 13,2 | 6,8 / 8 | 0,9 / 1,2 | 0 / 0 | 2,6 / 15,7 |
| R2-03 Write-Heavy (120) | 31,8 / 52,5 | 3 | 27,0 / 35,0 | 16,1 / 41,1 · 45,8% | 31,3 / 38,1 | 57,6 / 60 | 3,8 / 4,3 | 5 / 9 | 15,0 / 27,2 |
| R2-04 Hot Account | 24,1 / 49,5 | 3 | 28,9 / 35,9 | 21,7 / 42,9 · 44,7% | 34,6 / 40,4 | 45,0 / 57 | 3,3 / 3,7 | 1 / 8 | 8,8 / 20,5 |
| R2-05 Spike (12→240→12) | 17,8 / 85,9 | 2→3 | 8,3 / 32,2 | 26,3 / 47,8 · 44,7% | 22,2 / 48,7 | 20,8 / 50 | 2,3 / 5,7 | 0 / 6 | 7,1 / 18,7 |
| R2-06 Stress (250→400) | 59,6 / **95,9** | 3 | 35,5 / 52,8 | 45,4 / 71,0 · 44,9% | 51,1 / 64,4 | 54,3 / 60 | 6,3 / 7,7 | 6 / 7 | 20,2 / 27,0 |
| **R2-06 Breakpoint (425→450)** | 56,1 / **95,9** | **3→4** | **44,9 / 61,0** | **69,2 / 77,0 · 45,0%** | **63,7 / 71,0** | **66,7 / 70** | **8,0 / 8,5** | **3 / 8** | 17,6 / 27,0 |
| **R2-06 Recovery (60)** | **13,0 / 21,9** | 4 | **9,2 / 20,4** | 48,7 / 52,4 · 44,9% | **16,0 / 18,8** | **24,0 / 29** | **2,3 / 2,6** | **0 / 8** | 12,2 / 25,5 |

- **Valkey `cache.t4g.micro` (Đợt 2):** `EngineCPUUtilization` đỉnh `8,46%` (primary `001`) / `3,36%` (replica `002`), RAM đỉnh `4,59%`, **0 evictions**.
- **Máy tải `loadgen` (`t3.large`):** CPU đỉnh `56,0%` (Đợt 1 ở 580+ RPS) và `35,1%` (Đợt 2), xác nhận máy tải **không bị bão hòa** và không làm méo độ trễ đo được.

### 5.2 Container Insights: tách riêng `neo4j` và `worker` trong task `worker-graph`

Bằng chứng JSON: [r1/container-insights-breakdown.json](results/v2-20261206/r1/container-insights-breakdown.json) và [r2/container-insights-breakdown.json](results/v2-20261206/r2/container-insights-breakdown.json).

| Task / Container | Đợt 1 (`xlarge` 4096 CPU / 12288 MiB) — CPU tb / đỉnh · RAM tb / đỉnh | Đợt 2 (`large` 2048 CPU / 6144 MiB) — CPU tb / đỉnh · RAM tb / đỉnh |
|---|---|---|
| `dbs-api` / `api` (512 / 1024) | 74,2 / **511,97** units · 146 / 267 MiB | 121,8 / **466,6** units · 157 / 204 MiB |
| `dbs-worker` / `worker` | 66,4 / 345,4 units (trên 1024) · 191 / 234 MiB | 80,0 / 301,9 units (trên 512) · 149 / 173 MiB |
| `dbs-worker-graph` / **`neo4j`** | 326,5 / **2.612,5** units · 4.763 / **4.807 MiB** | 227,2 / **1.265,4** units · 2.509 / **2.547 MiB** |
| `dbs-worker-graph` / **`worker`** | 62,2 / **250,3** units · 222 / **369 MiB** | 70,5 / **234,7** units · 208 / **282 MiB** |

> Container Insights giải quyết triệt để điểm mù của Báo cáo 10: trong task `worker-graph`, **Neo4j chiếm ~84% CPU đỉnh và ~90% RAM**, còn container Node `worker` chỉ cần ~235–250 CPU units và ~282–369 MiB RAM. Trên cấu hình `large` (2 vCPU / 6 GiB), tổng RAM đỉnh hai container là `2.829 MiB` (**46% hạn mức 6.144 MiB**), không có bất kỳ áp lực bộ nhớ hay OOM nào.

### 5.3 Phân tích `pg_stat_statements`

Bằng chứng delta đầy đủ: [r1-kb02-delta.txt](results/v2-20261206/pgss/r1-kb02-delta.txt), [r2-baseline-delta.txt](results/v2-20261206/pgss/r2-baseline-delta.txt), [r2-stress-delta.txt](results/v2-20261206/pgss/r2-stress-delta.txt).

| Truy vấn | Báo cáo 10 (120 RPS / stress) | Đợt 1 `KB-02` (`m7g.xlarge`, 120) | Đợt 2 `R2-02` (`m7g.large`, 250) | Đợt 2 `R2-06` (`m7g.large`, ≤450) |
|---|---:|---:|---:|---:|
| `INSERT INTO ledger_entries` (`dbs_api`) | 0,30 ms | **0,31 ms** (46,7 buf) | **0,37 ms** (46,1 buf) | **0,42 ms** (47,7 buf) |
| `INSERT INTO transfers` (`dbs_api`) | — | **0,17 ms** (31,7 buf) | **0,19 ms** (32,1 buf) | **0,22 ms** (34,8 buf) |
| `SELECT accounts ... FOR UPDATE` (`dbs_api`) | 0,98 → 19,5 ms | **0,05 ms** (13,9 buf) | **0,05 ms** (14,0 buf) | **0,36 ms** (14,0 buf) |
| `UPDATE accounts SET balance=...` (`dbs_api`) | — | **0,07 ms** (9,5 buf) | **0,09 ms** (9,3 buf) | **0,09 ms** (9,3 buf) |
| `INSERT INTO risk_decisions` (`dbs_worker`) | — | **0,16 ms** (20,5 buf) | **0,20 ms** (20,0 buf) | **0,22 ms** (24,2 buf) |
| Đặc trưng ML t=0 `v_transfer_facts` (`dbs_worker`) | **16 → 67 ms** | **0,05 ms** (17,6 buf) | **0,08 ms** (19,3 buf) | **0,11 ms** (24,8 buf) |
| `INSERT INTO delayed_risk_scores` (`dbs_worker`) | Không chạy | **0,09 ms** (15,5 buf) | **0,11 ms** (15,8 buf) | **0,11 ms** (17,7 buf) |
| Batch poller `delayed_risk_scores` (`dbs_worker`) | Không chạy | 34,9 ms (1.953 buf) | 54,5 ms (4.007 buf) | **103,2 ms** (11.315 buf) |
| Batch settler `pending_credits` (`dbs_worker`) | 456 ms | 116,7 ms (65.207 buf) | 173,0 ms (104.262 buf) | **410,4 ms** (312.505 buf) |

> **Phát hiện DB có giá trị cho giai đoạn mở rộng:** Toàn bộ đường tiền và chấm điểm t=0 nay đều **dưới 0,5 ms/câu** kể cả khi ép 450 RPS trên `db.m7g.large`. Hai truy vấn tốn thời gian nhất DB đều là **batch nền của `dbs_worker`** nằm ngoài đường tiền (`delayed_risk_scores` poller và `pending_credits` settler); cả hai có số buffer đọc tăng tuyến tính theo quy mô bảng tích lũy trong phiên (1.953 → 11.315 buf và 65k → 312k buf), nên sẽ là ưu tiên tối ưu index/phân vùng đầu tiên nếu DB tích lũy hàng triệu giao dịch.

### 5.4 Lịch sử Alarm CloudWatch

- **Đợt 1 (15 lượt chuyển `ALARM`):** `TargetTracking api` High/Low (4), `TargetTracking worker` Low (1), `dbs-dev-graph-delayed-due-age` (1 lần ngắn khi chuyển tải), `dbs-dev-risk-flag-rate` (1 lần trong Write-Heavy), `dbs-dev-redis-fallback` (7) và `dbs-dev-risk-config-redis-fallback` (1).
- **Đợt 2 (14 lượt chuyển `ALARM`):** `TargetTracking api` High/Low (3), `TargetTracking worker` Low (1), `dbs-dev-graph-delayed-due-age` (1), `dbs-dev-risk-config-redis-fallback` (6), `dbs-dev-redis-fallback` (3).
- Không có alarm `api-5xx-rate`, `transfer-latency-p95`, `read-latency-p95`, `reconciliation-failed`, `outbox-quarantined` nào kích hoạt trong các bài đạt chuẩn NFR. Các nháy `redis-fallback` ngắn xảy ra dù Valkey `EngineCPUUtilization` chỉ ở 2–8% và 0 eviction — nhiều khả năng do client timeout ngắn khi CPU `api`/`worker` dao động hoặc kết nối nhàn rỗi bị đóng lại; cơ chế fail-open/fallback đã giữ 0 lỗi 5xx cho đường tiền.

---

## 6. Tính khách quan & Giới hạn phép đo (Threats to Validity)

Để số liệu trung thực và có thể trích dẫn trong báo cáo kỹ thuật, cần ghi nhận rõ 5 giới hạn của môi trường đo:

1. **Đo nội vùng (In-Region Server-Side Latency):** Máy tải EC2 `t3.large` đặt tại `ap-southeast-1a` bắn vào ALB cùng region `ap-southeast-1`, nên độ trễ phản ánh **thời gian xử lý phía backend + ALB nội vùng** (RTT mạng ~1–2 ms). Người dùng thực tại Việt Nam đi qua Internet tới Singapore sẽ cộng thêm **~35–60 ms WAN RTT**; cộng vào số đo Đợt 2, độ trễ đầu cuối thực tế của chuyển tiền p95 ước khoảng **~77–102 ms ở 120 RPS** và **~114–139 ms ở 250 RPS** — vẫn nằm gọn dưới ngưỡng 300 ms.
2. **HTTP Keep-Alive & một IP nguồn:** Một máy tải `k6` tái sử dụng kết nối TCP/TLS keep-alive tới ALB hiệu quả hơn hàng nghìn điện thoại di động tự mở phiên TLS mới (phiên đầu của người dùng thật có thể cộng thêm **~15–30 ms TLS handshake**). Ở chiều ngược lại, dồn toàn bộ tải từ một IP lại khắt khe hơn thực tế đối với khóa rate-limit theo IP trong Valkey và yêu cầu nâng duy nhất `RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE` lên `1.000.000` sau khi đã kiểm chứng `KB-07` ở mức mặc định `100`.
3. **Tắt AWS WAF (`waf_enabled = false`) & chứng chỉ tự ký dev:** Khi bật AWS WAF trên môi trường production, mỗi request qua ALB thường cộng thêm **~2–5 ms** độ trễ kiểm tra rule. Việc dùng `K6_INSECURE_SKIP_TLS_VERIFY=true` bỏ xác thực chuỗi CA của chứng chỉ tự ký dev nhưng vẫn mã hóa TLS đầy đủ trên đường truyền.
4. **Nén mốc chấm lại 24h / 168h xuống 3 phút / 21 phút:** Mức nén ~480× tạo mật độ dồn việc lên `worker-graph` và Neo4j **khắt khe hơn rất nhiều** so với thực tế (giải phóng áp lực nghi ngờ về năng lực CPU/RAM của `worker-graph large`), nhưng đổi lại dữ liệu trong DB chỉ tích lũy trong vài giờ chứ chưa phản ánh độ phình bảng lịch sử sau nhiều tháng vận hành (xem lưu ý `pg_stat_statements` ở §5.3).
5. **Một lượt đo cho mỗi kịch bản ở từng đợt:** Do giới hạn ngân sách và thời lượng (~8 giờ AWS tổng cho hai đợt), mỗi kịch bản chạy 1 lượt hợp lệ thay vì lặp 3–5 lượt để tính khoảng tin cậy; tuy nhiên tính nhất quán được củng cố chéo qua việc lặp lại cùng các kịch bản lõi (`Warm-up`, `Baseline`, `Write-Heavy`, `Hot-Account`, `Spike`, `Ramp/Stress`) trên hai cấu hình độc lập.

---

## 7. Phát hiện & Khuyến nghị

### 7.1 Hai lỗi nhỏ của harness / runbook phát hiện khi chạy thật trên AWS (đã sửa trong PR này)

1. **`load-tests/run.cjs` (`inject-fraud.cjs` trên dev ALB chứng chỉ tự ký):** `k6` tôn trọng `K6_INSECURE_SKIP_TLS_VERIFY=true` nhưng tiến trình con Node `inject-fraud.cjs` dùng `fetch()` mặc định bị `fetch failed` trước chứng chỉ tự ký của dev ALB. Đã thêm hàm `injectorEnv()` chỉ truyền `NODE_TLS_REJECT_UNAUTHORIZED=0` cho riêng tiến trình con `inject-fraud.cjs` khi `K6_INSECURE_SKIP_TLS_VERIFY === "true"` (không đụng tới TLS kết nối RDS của checker/postflight), kèm unit test trong `load-tests/test/runner.test.mjs`.
2. **`docs/runbooks/load-test-v2-aws.md`:** Sửa đường dẫn script migrate từ `infra/scripts/migrate.sh` sang `.github/scripts/migrate.sh`; bổ sung lưu ý chạy tường minh `aws ecs update-service --task-definition` sau khi Terraform thay đổi biến môi trường (do `lifecycle { ignore_changes = [task_definition] }`), lưu ý nâng IP rate-limit tạm khi chạy `prepare-population`, và lưu ý `NODE_TLS_REJECT_UNAUTHORIZED=0` cho `kb12-review.cjs` trên dev ALB tự ký.

### 7.2 Khuyến nghị cấu hình Production & Hạng mục tối ưu tiếp theo

- **Cấu hình khuyến nghị cho Production (mục tiêu 250 RPS, ~520 USD/tháng):** áp dụng đúng bộ thông số Đợt 2 (`db.m7g.large` Multi-AZ, Valkey `cache.t4g.micro` Multi-AZ, `api` 3×`512/1024` autoscale 2–5 @ 55–60% CPU, `worker` 2×`512/1024` autoscale 2–3, `worker-graph large` 2 vCPU / 6 GiB). Bộ cấu hình này giảm **~50% chi phí** so với §5.1 mà vẫn dư biên an toàn **1,6× so với 250 RPS (đạt NFR tới 400 RPS)** và **3,3× so với NFR-SCAL-01 (120 RPS)**.
- **Hạng mục tối ưu dài hạn (không chặn phát hành):**
  1. Tối ưu 2 truy vấn batch nền `dbs_worker` (`delayed_risk_scores` poller và `pending_credits` settler — §5.3) bằng partial index / cursor theo `settled_at IS NULL` trước khi DB tích lũy hàng triệu giao dịch.
  2. Điều tra nguyên nhân các nháy ngắn `redis-fallback` / `risk-config-redis-fallback` khi Valkey CPU chỉ ở 2–8% (kiểm tra `ioredis` command timeout / keep-alive).
  3. Nếu cần chịu ramp cực dốc vượt 400 RPS không phát sinh timeout trong lúc chờ scale-out, hạ ngưỡng scale-out CPU `api` xuống `50%` hoặc nâng `max_capacity` từ `4` lên `6`.

---

## 8. Dọn dẹp tài nguyên & Chi phí chiến dịch

Cả hai đợt đều được hủy 100% tài nguyên tính tiền ngay sau khi kéo đủ bằng chứng về máy cục bộ:

- **Đợt 1 (xong lúc `09:49Z`):** hủy toàn bộ `session` + `loadgen`, xóa sạch 8.204 user Cognito tạm (`21 → 8.225 → 21`, `loadPop = 0`), `verify-clean.sh` thoát `0` (**`KET LUAN: sạch (13 loại)`**).
- **Đợt 2 (xong lúc `13:21Z`):** xóa trống bucket S3 `dbs-loadgen-516807978519-ap-southeast-1`, xóa sạch 8.204 user Cognito tạm (`{"total":21,"nonTemp":6,"loadFanin":15,"loadPop":0}`), `terraform destroy` stack `session` (**`74 resources destroyed`**) và stack `loadgen` (**`14 resources destroyed`**), `verify-clean.sh` thoát `0` (**`KET LUAN: sạch (13 loại)`**).

**Chi phí ước lượng (Cost Explorer trễ ~24 giờ; có thể đối chiếu lại bằng `infra/scripts/cost-report.py --start 2026-12-06 --end 2026-12-07`):**

| Hạng mục | Thời lượng thực tế | Ước lượng (USD) |
|---|---:|---:|
| Đợt 1 — Stack §5.1 (`db.m7g.xlarge` Multi-AZ + ECS + Valkey `t4g.small` + NAT/ALB) | ~4,6 giờ (~1,45 USD/giờ) | ~6,7 USD |
| Đợt 2 — Stack Right-Sized (`db.m7g.large` Multi-AZ + ECS + Valkey `t4g.micro` + NAT/ALB) | ~3,1 giờ (~0,75 USD/giờ) | ~2,3 USD |
| Máy tải EC2 `t3.large` (cả 2 đợt) + S3 / CloudWatch Container Insights | ~7,8 giờ | ~1,1 USD |
| Cognito MAU (8.204 user tạm nằm trong mức 10.000 MAU miễn phí/tháng) | — | ~0,0 USD |
| **Tổng cộng cả 2 đợt** | **~7,8 giờ** | **~10,1 USD** *(dưới trần 17 USD)* |

---

## 9. Bằng chứng lưu kho

Thư mục [results/v2-20261206/](results/v2-20261206/) lưu các tệp tóm tắt gọn, đã xác minh không chứa token hay bí mật:

- `pgss/`: `r1-kb02-delta.txt`, `r2-baseline-delta.txt`, `r2-stress-delta.txt` (delta `pg_stat_statements`).
- `r1/`: `container-insights-breakdown.json`, `kb02-fraud-eval.json`, `kb02-delayed-scoring.json`.
- `r2/`: `container-insights-breakdown.json`, `r2-02-fraud-eval.json`, `r2-02-delayed-scoring.json`, `r2-06-stress-per-minute.json`, `r2-06-stress-invariants.txt`, `r2-06-stress-exit.json`.
