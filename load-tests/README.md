# load-tests

## Demo 1 — chuyển chéo nhiều khách và tài khoản nóng

Cần Node 24, Docker Desktop đang chạy, dependency cài qua `npm --prefix backend ci`. Trong Git Bash từ `backend/`:

```bash
env -u DATABASE_URL npm run test:db -- --runInBand transfer-concurrency
```

TC-99-01…03 dùng 5 khách P1…P5 (mỗi người nạp 100.000 đồng qua deposit API) và khách H có 0 đồng. Mỗi round gửi một Promise.all thật gồm 25 chuyển chéo vòng P1→P2→…→P5→P1 và 25 chuyển từ P vào H, mỗi lệnh 1.000 đồng, key riêng. Chạy 10 round liên tiếp, không sleep và không retry response lỗi.

Mong đợi mỗi round đủ 50×201, 50 transferId khác nhau; delta transfer/ledger/audit/outbox/key là 50/100/50/50/50. Mỗi P giảm 5.000 và H tăng 25.000 đồng/round. Sau round10 mỗi P còn 50.000, H có 250.000. Checker sau từng round phải PASS, tổng Nợ=Có, balance toàn hệ thống 0, không khách âm và đủ cặp bút toán. Bất cứ 500/503, treo, số dư/count lệch đều là failure cần điều tra.

Test fixture dùng pool60, không thay cấu hình production. Unset DATABASE_URL chỉ trong process con ép Testcontainers PostgreSQL 17. Suite chạy trong job db CI sẵn, chứa đủ 10 round; chỉ ghi nhận CI đạt khi có run URL thật. Demo correctness không thay benchmark k6/NFR hay nghiệm thu AWS.

## Demo 2 — request trùng song song

Từ checkout sạch, Node 24 và Docker Desktop đang chạy, cài dependency bằng `npm --prefix backend ci`. Trong Git Bash, từ `backend/` chạy:

```bash
env -u DATABASE_URL npm run test:db -- --runInBand customer-transfers
```

TC-79-07/TC-97-01…03 nạp 1.000.000 đồng cho A qua deposit API, B bắt đầu 0. Mỗi trong 10 round gửi 10 request cùng key/cùng amount `1000` bằng Promise.all thật. Mong đợi 10×201 body giống nhau, chỉ một giao dịch và hai bút toán/round, một audit/outbox/key; replay không ghi thêm, đổi amount thành `2000` trả 422 IDEMPOTENCY_KEY_REUSED. Sau 10 round A còn 990.000, B có 10.000 đồng. Mỗi round in report checker PASS, tổng balance 0 và không violation. Không retry để làm xanh; dừng và điều tra mọi lỗi bất thường.

Suite dùng DB tạm PostgreSQL 17, giữ seed qua deposit API. Lệnh bỏ DATABASE_URL chỉ trong process con để ép Testcontainers. Đây là demo correctness local/CI, không thay báo cáo hiệu năng k6 hoặc nghiệm thu AWS. CI job db hiện hữu chạy file này, nên một CI run chạy đủ 10 round. Ghi link CI thật khi có PR được phép tạo.

## Các kịch bản k6

> **Status:** Implemented; đã chạy trên AWS ngày 2026-11-21 ([DBS-166](../docs/features/DBS-166-load-report.md), [kết quả](../docs/components/load-tests/02-ket-qua-tai-cloud-2026-11-21.md)): đạt ngưỡng NFR ở 12, 60, 120 RPS trên DB mới, không đạt `hot-account` và `stress` khi worker bật. Dev viết script, Platform & Ops chạy tải cùng region. [Thiết kế và bằng chứng DBS-165](../docs/features/DBS-165-k6-scenarios.md).

| Kịch bản | Mục đích | Liên quan |
|---|---|---|
| `baseline` | 12 →60 →120 RPS, mỗi plateau15 phút, 80% đọc/20% chuyển, một HTTP request/iteration | Từng plateau: chuyển p95<300ms, p99<1s; từng loại đọc số dư/lịch sử p95<150ms |
| `hot-account` | 20 chuyển/giây, 15 phút, nguồn Minh Anh vào cùng CHECKING Hà | NFR-SCAL-02: p95<1s, mọi lệnh201 COMPLETED |
| `duplicate` | 1 burst/giây trong60s;10 POST song song cùng user/key/body, rồi đổi amount | AC-5.4: 10 response201 cùng JSON; đổi amount422 IDEMPOTENCY_KEY_REUSED; DB đúng1transfer/2entries mỗi burst |
| `stress` | 120/180/240 RPS, mỗi plateau5 phút, 80/20 | Giữ thresholds NFR để tìm điểm gãy, không tự nới ngưỡng |
| `rate-limit` | 11 chuyển trong một phút,101 GET trong phút mới, luân phiên2URL API | 10 chuyển201 rồi429;100 GET200 rồi429; RATE_LIMITED/problem+json/Retry-After1..60 |
| `fan-in` | Nhiều người gửi vào **một** tài khoản (quỹ từ thiện): 50 → 100 → 200 → 300 → 400 lệnh/giây rồi 5 đợt dồn 600/giây × 10 giây, 30 phút; song song `baseline` 120 RPS | Tài khoản nóng chặng 0b: 50..300/giây p95<300ms, p99<1s; dồn cục p99<2s; 400/giây chỉ đo; quỹ khớp từng đồng (mục «Bài `fan-in`») |

Sau mỗi lần chạy phải kiểm tra bất biến: tổng Nợ = tổng Có, tổng số dư = 0, không tài khoản khách nào âm.

`run.cjs` tự gọi checker này sau mỗi run (kể cả run đỏ), ghi `invariants.txt` và in `invariantExit`; từ DBS-166 nó chạy CLI thật `backend/src/scripts/invariants/invariants.ts` (trước đó gọi tệp re-export nên thoát 0 mà không kiểm) và chỉ nhận 0 khi có báo cáo `PASS` trên stdout; chạy tay (ví dụ sau k6 chạy trực tiếp) từ checkout có devDependencies: `npm run --silent check:invariants` trong `backend/` với `DATABASE_URL` của môi trường vừa chạy tải. Phải nhận exit **0**; exit **1** kèm IDs vi phạm, exit **2** là lỗi chưa kiểm được. Giữ report và mã thoát cùng bằng chứng load run, không bỏ qua lỗi. Công cụ kiểm thêm từng balance khớp sổ và mỗi COMPLETED đủ cặp/đúng tiền/nguồn/đích; funding được âm nhưng vẫn tính vào tổng. [Cách dùng, quyền DB và giới hạn full scan](../backend/README.md#9-kiểm-tra-bất-biến-sổ-cái). Câu SQL riêng trả report, CLI mới ánh xạ kết quả thành exit code.

Kết quả chạy lưu ở `load-tests/results/` (không commit); số liệu tổng hợp đưa vào báo cáo P4.

### Chuẩn bị môi trường riêng

Cần Node24, devDependencies backend (`npm --prefix backend ci`), PostgreSQL17 đã migrate, API thật và [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) trên PATH hoặc `K6_BIN` trỏ executable. Đã smoke với k6v2.3.0, không thêm npm dependency.

Chỉ dùng DB/khách demo dành riêng, không có traffic khác. Runner đối chiếu owner/status account với token/fixture, kiểm số dư và ngân sách ngày200triệu. Duplicate kiểm delta toàn bảng transfers/ledger_entries và từng key của run. Dữ liệu do [DBS-70](../docs/features/DBS-70-seed-demo-data.md) tạo qua API; nạp bù CHECKING lên50triệu bằng workflow `counter-deposit`. Không sửa tiền bằng SQL. Dùng DB mới mỗi đợt đo: seed đọc số dư qua API trước mỗi bước và dừng với thông báo khi số dư CHECKING đã lệch kế hoạch (đã nạp bù hoặc đã chạy tải, BL-213), nên prepare không chạy lại được trên DB đã đo. Hết ngân sách thì dừng và tạo đợt mới.

**Mã PIN giao dịch (ADR-18).** Mọi lệnh chuyển của k6 gửi `transactionPin`: mặc định `482915`, PIN của khách do seed và `prepare-fan-in.cjs` đăng ký; `LOAD_TRANSACTION_PIN` đổi cả hai. Báo cáo 08 và 09 được đo **trước** ADR-18; mỗi lệnh nay có thêm một transaction ngắn có khóa dòng khách, cần đo lại (BL-454).

Cho baseline/hot/duplicate/stress: nâng `RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE` và `RATE_LIMIT_TRANSFERS_PER_MINUTE` bằng env hiện có ở API chạy tải, đủ cho workload (ví dụ1000000). Giữ auth, ownership và giới hạn tiền. Đây là cấu hình tải ở docs/03 §12; phải ghi lại và khôi phục trước bài rate-limit. Trên cloud, Ops cần ngoại lệ WAF cho IP máy chạy tải.

Ví dụ Git Bash từ root, sau khi start API performance với local JWKS theo [DBS-53](../docs/features/DBS-53-local-test-auth-keys-tokens.md):

```bash
export NODE_ENV=development
export BASE_URL=http://127.0.0.1:3000
export DATABASE_URL='<URL DB tải riêng>'
export LOAD_DEDICATED=1
export AUTH_KEY_DIR="$PWD/backend/.auth-local"
node load-tests/run.cjs baseline --smoke
```

Runner tự seed nếu chưa có fixture. Local token dùng helper DBS-53, hạn4giờ, chỉ cho local; đặt ACCESS_TOKEN_TTL_SECONDS tương ứng nếu diễn tập thu hồi phiên. Fixture/token chỉ ở results (gitignore, quyền0600 khi OS hỗ trợ). Không bật K6_HTTP_DEBUG, không in/commit fixture. Có thể tái dùng bằng `LOAD_FIXTURE=/absolute/path/to/fixture.json` với cùng BASE_URL. Runner kiểm exp đủ toàn run+biên, số dư và ngân sách ngày.

`--smoke` giảm tải/thời lượng nhưng giữ thresholds và gắn profile smoke; không chứng minh120RPS/15phút. Bỏ cờ để dùng tải mặc định. Tất cả có checks=100%, lỗi hệ thống<0,1%; bài arrival-rate yêu cầu dropped_iterations=0. Loại422 nghiệp vụ khỏi lỗi hệ thống theo BRD; 429 chỉ được loại ở bài `rate-limit` (mục «Hai điều cần biết» bên dưới), nhưng vẫn làm bài performance đỏ vì không đúng đường thành công. Không retry. Ngưỡng latency tách từng plateau/route. k6 có thể bắt đầu iteration đúng biên cuối; preflight cộng biên ngân sách và hậu kiểm dùng số burst thực tế.

### Cảnh báo: bộ luật v4 (version 2) làm tỉ lệ cờ vọt lên (ML M0)

DB mới có hai bộ luật; worker dùng version 2 (luật đã tune, R1 `maxTransfers` 2). Các bài tải dùng ba khách gửi liên tục nên **gần như mọi lệnh trúng R1** (từ lệnh thứ ba trong 10 phút): worker ghi nhiều cờ, nhiều audit và nhiều dòng `risk_decisions` hơn hẳn, và alarm `dbs-dev-risk-flag-rate` (> 20 cờ/1.000 giao dịch) sẽ kêu khi đo. Số đo mới **không so được** với các báo cáo 08/09 (đo lúc còn bộ luật version 1). Trước khi đo lại: ghi `version` của bộ luật đang chạy vào phần đóng băng cấu hình (mục «Đóng băng cấu hình» của kế hoạch đo tải), và coi alarm kêu là kết quả của bộ luật, không phải lỗi.

### Hai điều cần biết khi đọc kết quả (BL-415)

**429 chỉ hợp lệ ở bài `rate-limit`.** Runner truyền tên bài cho k6 qua `LOAD_SCENARIO`; `lib/client.js` dùng `validStatuses` (`lib/config.js`): bài `rate-limit` nhận 200, 201, 422, 429; mọi bài khác chỉ nhận 200, 201, 422. Ở các bài khác giới hạn của ứng dụng đã được nâng (mục trên), nên 429 là WAF hoặc ALB đẩy lại tải và tính vào `system_errors` (ngưỡng `rate<0.001`), cùng quy tắc `aggregate-raw.cjs` áp lên `raw.json`. Bằng chứng chạy thật: `node load-tests/test/status-429.manual.mjs` (k6 thật, `lib/client.js` thật, một máy chủ giả luôn trả 429): `system_errors` = 1 ở `baseline`, `hot-account`, `duplicate`, `stress` và 0 ở `rate-limit` (trước BL-415 là 0 ở cả năm bài). Chạy k6 trực tiếp (không qua `run.cjs`) thì phải thêm `-e LOAD_SCENARIO=<bài>`: thiếu biến này `rate-limit.js` coi 429 của giới hạn ứng dụng là lỗi và đỏ giả (hướng sai an toàn: không bao giờ xanh giả).

**Cách hiểu NFR-SCAL-02 («20 lệnh/giây vào 1 tài khoản», p95 < 1 giây).** Bài `hot-account` là một nguồn, một đích: 20 chuyển/giây từ Minh Anh vào cùng CHECKING của Hà trong 15 phút (18.000 lệnh × 1.000đ = 18 triệu, trong hạn mức ngày 200 triệu của nguồn). Mỗi lệnh chuyển khóa cả hai dòng theo thứ tự id (`SELECT … FOR UPDATE`, ADR-04), nên mọi lệnh của bài xếp **một** hàng chờ, ở dòng có id nhỏ hơn. Biến thể «nhiều khách cùng chuyển vào MỘT tài khoản» (nhiều nguồn, một đích) cũng xếp một hàng, ở dòng đích, với cùng 20 lệnh/giây và cùng thời gian giữ khóa, nên hàng chờ khóa bằng nhau; bài một nguồn còn dồn thêm việc ghi phía nguồn (số dư và bộ đếm `sent_today` do trigger của BL-418) lên một dòng, nên không nhẹ hơn. Biến thể hai nguồn vào một đích chạy được ngay với fixture 3 khách; nhiều nguồn thật (≥ 20) phải mở rộng fixture (đang cố định 3 khách), vì vậy **không có bài riêng**.

### Chạy trên AWS (DBS-166)

Máy tải EC2 cùng region, token Cognito 240 phút và `LOAD_FIXTURE` tái dùng cho năm bài: `infra/terraform/README.md` mục «Máy chạy tải và đợt đo k6». Sau mỗi lượt, `load-tests/aggregate-raw.cjs <thư mục kết quả>` rút gọn `raw.json` thành `aggregate.json` (phán quyết từng plateau: lỗi < 0,1% và 0 dropped iteration; 429 ngoài bài `rate-limit` tính là lỗi), `per-minute.json` và `requests.csv.gz`.

### Bài `fan-in` (tài khoản nóng, chặng 0b)

Mô hình «chiến dịch kêu gọi»: một quỹ công bố số tài khoản, rất nhiều người cùng chuyển vào. Mục đích là tìm trần lệnh/giây vào **một** tài khoản trước khi sửa luồng tiền (chặng 0c đo trên AWS: trần ≥ 300 thì dừng lại bàn).

| Pha (scenario k6) | Lệnh vào quỹ/giây | Thời lượng | Ngưỡng |
|---|---|---|---|
| `fanin_p50`, `fanin_p100`, `fanin_p200`, `fanin_p300` | 50, 100, 200, 300 | 3, 7, 5, 5 phút | p95 < 300 ms, p99 < 1 s (theo `phase`) |
| `fanin_p400` | 400 | 5 phút | chỉ đo, không ngưỡng độ trễ (mốc tìm trần) |
| `fanin_rec` + `fanin_burst1..5` | 100, cộng 500 trong 10 giây mỗi phút = 600 | 5 phút | dồn cục p99 < 2 s (`phase:burst`) |
| `read_120`, `write_120` | `baseline` 120 RPS giữa 3 khách thường, suốt 30 phút | 30 phút | như `baseline` |
| `fanin_spend` | quỹ chi 100.000 đ cho điểm cứu trợ mỗi phút (khóa dòng quỹ giữa lúc tiền đổ vào) | | phải 201 |
| `fanin_owner_read` | chủ quỹ đọc 20 dòng lịch sử mỗi 2 giây (thay cho trang công khai, chưa có) | | |

- **Chọn lượt chạy (biến môi trường):** `FANIN_PLAN` để trống = bảng trên (30 phút); `short` = 100 (2 phút) → 200 (2 phút) → 300 (3 phút), để thử môi trường trước lượt đủ; `hold300` = 5 phút ở 300/giây. `FANIN_BACKGROUND` để trống = `baseline` giữa 3 khách; `population` = phiên J1/J2/J3 trên dân số; `none` = chỉ đánh vào quỹ, không nền và không ngưỡng của nền. Giá trị lạ bị từ chối để không chạy nhầm một lượt tốn tiền.
- **Người gửi:** mặc định 200 (`LOAD_FANIN_SENDERS`), tối thiểu 120 để mỗi người ≤ 5 lệnh/giây ngay cả lúc dồn 600/giây. Kế hoạch ban đầu ghi 1.000; số người gửi không đổi việc của DB (mỗi lệnh vẫn khóa một dòng người gửi và dòng quỹ), chỉ thêm việc tạo người dùng.
- **Số tiền:** cố định 1.000 đ như mọi bài tải (khoảng 376.000 lệnh). Số tiền thật 10k–500k sẽ vượt số dư và hạn mức ngày 200 triệu của người gửi mà không đổi gì ở DB.
- **Chờ lâu hơn:** client chờ tới 10 giây (bài khác 2 giây) để đo được độ trễ lúc dồn cục thay vì cắt; VU tính cho khoảng 3 giây trễ ở mỗi pha (bản đầy đủ tối đa 2.710 VU, nên dùng máy tải `t3.large`).
- **Chuẩn bị:** `run.cjs fan-in` gọi `prepare.cjs` như mọi bài (3 khách), rồi `prepare-fan-in.cjs` tạo quỹ, điểm cứu trợ và N người gửi qua API (đăng ký bằng QR CCCD mẫu, mở CHECKING, nạp qua quầy). Cần DB mới (BL-213) và giới hạn tốc độ đã nâng ngay từ lúc chuẩn bị. Local ký token bằng khóa dev; trên AWS dùng `LOAD_FANIN_TOKENS_FILE` do `infra/scripts/loadgen-fanin-users.mjs create <N> <file>` tạo (người dùng Cognito tạm `load-fanin-…@loadtest.dbs.invalid`); cuối phiên `… delete` xóa đúng tiền tố đó và kiểm pool còn đúng 7 người.
- **Đối soát sau lượt** (`postflight.cjs` `verifyFanIn`): số dư quỹ thay đổi đúng bằng tổng lệnh vào trừ tổng lệnh chi của lượt (theo khóa idempotency mang `runId`); mọi lệnh 201 phía client có trong DB; mỗi lệnh vào đủ hai bút toán; không có bút toán lạ trên quỹ. Lệnh client đã bỏ chờ nhưng vẫn commit được báo là `committedNotSeen`, không tính lỗi. Sau đó vẫn chạy kiểm bất biến như mọi bài.
- **Kết quả theo pha:** `aggregate-raw.cjs` coi mỗi `fanin_<pha>` là một plateau riêng (lỗi, dropped iteration, RPS đạt), cạnh plateau `120` của lưu lượng thường.
- **Đọc phán quyết theo pha, không theo mã thoát.** `system_errors` và `dropped_iterations` là ngưỡng toàn lượt, gồm cả pha dò 400/giây, nên k6 có thể thoát đỏ dù 50..300 đều đạt. Chặng 0c kết luận từ `aggregate.json`: `plateaus.fanin_<pha>` (lỗi, dropped, RPS đạt) và `byScenario.fanin_<pha>` (phân vị, đếm theo mã HTTP; ở bài này 422 cũng là bất thường vì ngân sách đã kiểm trước).
- **Trần hiện ra thành lỗi, không thành độ trễ.** Chờ khóa dòng quỹ quá `DATABASE_LOCK_TIMEOUT_MS` (mặc định 2 giây) thì API trả 503 (`55P03`, lỗi tạm), nên khi quá tải độ trễ dừng quanh 2 giây và tỉ lệ 503 của pha tăng. Đối soát vẫn đúng vì lệnh 503 không ghi gì.
- **Máy chạy tải và token cho 0c:** `instance_type = "t3.large"`. Thứ tự: `loadgen-fanin-users.mjs create 2` rồi `delete` (kiểm pool còn 7) trước khi tạo 200; token Cognito phải còn hạn qua cả chuẩn bị và 30 phút chạy cộng 60 giây (`assertTokensOutliveRun` từ chối nếu không). Sau lượt, `fan-in-before.json` trong thư mục kết quả giữ số dư quỹ và mốc thời gian, đủ để chạy lại đối soát bằng tay.

Smoke local (2026-11-29, Docker, 20 người gửi): `node load-tests/run.cjs fan-in --smoke` với `LOAD_FANIN_SENDERS=20` thoát 0. 113 lệnh vào quỹ đều 201; đối soát `PASS` (quỹ 0 → 109.000 = 113.000 vào − 4.000 chi); bất biến `PASS`; mọi pha 0 lỗi, 0 dropped iteration.

### Bài `redis-fault` (DBS-167)

Một plateau 120 RPS, 900 s, tỉ lệ đọc/ghi và ngưỡng như plateau 120 của `baseline`; chạy ba lần trên AWS: không sự cố (đối chứng), Redis chậm giữa tải, Redis tắt giữa tải. Sự cố do `infra/scripts/redis-fault.sh schedule slow|down|none` tiêm lúc +300 s (đợi `k6` chạy; ghi `fault-events.jsonl` và `health.jsonl` mỗi giây cho `GET /health/ready`); `loadgen-run.sh run redis-fault` chép hai file đó cạnh kết quả và, nếu đặt `FAULT_MODE=slow|down|none` (kèm `FAULT_NOISE=<ms>` từ lượt đối chứng), chạy `node load-tests/window-stats.cjs <thư mục> --mode …` để tính p95/p99/lỗi theo cửa sổ (trước, sự cố, hồi phục, sau) và phán quyết theo tiêu chí chốt trước ở [DBS-167](../docs/features/DBS-167-redis-fault-load.md) G1.8. `window-stats.cjs` thoát 2 và không in phán quyết nếu thiếu mốc sự cố. Cần `redis_fault_enabled=true` ở stack `loadgen` ([README Terraform](../infra/terraform/README.md)). Bài này không chạy ngoài đợt đo Redis: `FLUSHALL` và xung `CLIENT PAUSE` làm bẩn số của mọi bài khác.

### Độ trễ giao dịch → quyết định và cờ (DBS-174)

`node load-tests/flag-latency.cjs <thư mục kết quả> [--settle 120] [--window nhãn=ISO,ISO]` (`loadgen-run.sh run` gọi sau `aggregate-raw.cjs`; cần `DATABASE_URL`, `DATABASE_SSL`, `DATABASE_SSL_CA_PATH` như `postflight.cjs`) đổi mỗi plateau của `aggregate.json` thành một cửa sổ thời gian và tính bằng SQL, từ `transfers.created_at`: độ trễ tới **quyết định** (`risk_decisions.decided_at`, mọi giao dịch được chấm) và tới **cờ** (`fraud_flags.created_at`, chỉ MEDIUM/HIGH), p50/p95/p99/max theo plateau và theo phút, số giao dịch chưa có quyết định, số quyết định (mọi quyết định là `rule_only` từ ADR-16; trường `modes` giữ dạng cũ), số dòng lịch sử 30 ngày của mỗi tài khoản nguồn. Ghi `flag-latency.json` cạnh kết quả, thoát 0 (không tồn đọng), 1 (còn giao dịch chưa có quyết định sau hạn đợi), 2 (không đo được); `exit.json` có `flagLatencyExit`. Chỉ đọc ba bảng mà `dbs_api` được SELECT. **Bộ luật mặc định không gắn cờ tải tổng hợp** (R1 nặng 30 < ngưỡng MEDIUM 40): muốn có mẫu `fraud_flags` phải tạo một phiên bản cấu hình hạ ngưỡng bằng `POST /v1/admin/risk-config/versions`; số đó là trường hợp xấu nhất của worker, không phải tỉ lệ cờ thật. Thiết kế và kết quả: [DBS-174](../docs/features/DBS-174-time-to-flag.md), [báo cáo 06](../docs/components/load-tests/06-ket-qua-thoi-gian-toi-co-2026-11-22.md).

### Cognito và TLS

**Operator phải là maker.** Mọi lệnh nạp khi chuẩn bị dữ liệu (`prepare*.cjs`, bơm ATO_DRAIN) start workflow `counter-deposit` (ADR-25), nên `sub` của token operator phải có trong `staff_directory` với loại maker: local chạy `npm run --silent auth:dev-token -- --role operator --kind maker --sub demo-operator` trong `backend/` với `DATABASE_URL` của DB đo, AWS dùng `infra/scripts/seed-staff-directory.sh` (người dùng Cognito tạm của `loadgen-*` cũng cần một dòng như vậy). Số tiền nạp phải không vượt ngưỡng duyệt. Phần AWS chưa chạy lại từ khi đổi.

`LOAD_TOKENS_FILE` là file JSON riêng trong results: thuộc tính `operator` và `customers` (map nhãn `demo-customer-minh-anh`, `demo-customer-thu-ha`, `demo-customer-van-binh` sang token Cognito). Đây là nhãn kế hoạch seed, sub thật lấy từ token và đối chiếu ownerDB. Token phải còn hạn toàn run (baseline khoảng46phút+biên), runner không tự gia hạn Cognito.

Đặt NODE_ENV=staging, DATABASE_SSL=true, DATABASE_SSL_CA_PATH trỏ CA RDS, BASE_URL dùng HTTPS. Preflight và checker xác minh chứng chỉ, không tắt TLS. Máy chạy cần kết nối DB/checker và devDependencies; không đặt credential trong argv.

### Rate limit

API phải dùng mặc định10chuyển/phút/user và100request/phút/IP, Valkey hoạt động. API_URL_2 trỏ instance thứ hai dùng chung DB/Valkey; không có traffic khác từ IP k6 trong hai phút đo. Script đợi phút mới trước mỗi pha, không xóa Redis, không giả X-Forwarded-For và fail nếu pha vượt biên phút. Không truyền API_URL_2 thì chạy1instance, không gọi đó là bằng chứng2task. Hai URL khác nhau chưa tự chứng minh2process: Ops phải xác nhận tuyến/instance/proxy đúng trên cloud. Smoke driver khởi động2process AppModule thật. Redis down phải làm bài này đỏ vì limiter fail-open.

### Output và kiểm harness

Mỗi run có `results/<scenario>-<runId>/raw.json` (JSON Lines), summary.json và invariants.txt; fixture cũng ở đây nếu tự seed. Raw giữ status/method/name/scenario/expected_response và tag hữu hạn, không Authorization/token. Route name không chứa UUID. [Arrival-rate của k6](https://grafana.com/docs/k6/latest/using-k6/scenarios/) lập lịch theo iteration; script đọc/ghi có đúng1request mỗi iteration.

Runner luôn gọi checker sau seed/preflight/k6, kể cả bài đỏ. Chỉ exit0 khi bài và checker cùng đạt; checker exit1=vi phạm,2=không kiểm được. Nếu k6 không chạy hoặc cardinality sai thì runner vẫn đỏ dù checkerPASS. Giữ rawJSON, report, imageSHA và cấu hình cùng bằng chứng; runner không tự chứng nhận AWS.

Từ checkout sạch, Docker đang chạy:

```bash
node --test load-tests/test/*.test.mjs
cd backend
npm ci --ignore-scripts
node node_modules/@nestjs/cli/bin/nest.js build
node -r ts-node/register -r tsconfig-paths/register ../load-tests/test/smoke.cjs
```

Driver tự tạo PostgreSQL/Valkey và JWKS riêng, chạy đủ5bài qua AppModule thật (2process cho limiter), rồi thử API unreachable, dừng Valkey riêng và PostgreSQL riêng. Mọi ca âm phải fail rõ. Không dừng Docker daemon/container dùng chung. Thử DB ngừng hoạt động không thay thao tác tắt cả Docker Desktop; khi daemon không truy cập được, Testcontainers phải fail thay vì skip. Khóa tạm chỉ ở TEMP, không trong git.

Bộ dữ liệu tổng hợp [fraud-dataset/README.md](fraud-dataset/README.md) có CLI NORMAL tương thích DBS-71 và CLI mixed (8 kịch bản gian lận, 5 hard negatives), cùng inspector replay/summary. Dữ liệu này phục vụ đánh giá offline; chưa là bằng chứng load test hoặc scoring runtime. CLI DBS-127 sinh cohort khách70/30 độc lập, có verifier CSV offline; tune đã tạo để bàn giao, nhưng nơi lưu holdout riêng và xác nhận nhận/chạy offline của #4 còn thiếu (BL-171).
