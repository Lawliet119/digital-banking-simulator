# Kế hoạch đo tải trước demo (đợt 12/2026)

> Bản 2 · 2026-12-05 · Trạng thái: **đã duyệt để chạy** (đợt đo cuối của ML M9; techlead giao việc, không còn bước xin đồng ý từng phiên) · Người nhận: cả nhóm
> Liên quan: BL-454 (đo lại sau PIN), ADR-17 (ghi có trễ cho quỹ), ADR-18 (PIN giao dịch), báo cáo [08](../components/load-tests/08-ket-qua-tai-giao-dien-v2-2026-11-29.md), [09](../components/load-tests/09-ket-qua-tu-co-gian-2026-11-29.md), [`load-tests/README.md`](../../load-tests/README.md), [`infra/terraform/README.md` mục «Máy chạy tải»](../../infra/terraform/README.md#máy-chạy-tải-và-đợt-đo-k6-dbs-166)

## 0. Đọc trước trong 1 phút

- **Vì sao phải đo lại.** Mọi số tải đang có (báo cáo 08, 09, ngày 29/11) được đo **trước** ba thay đổi đi trên đường tiền:
  - ghi có trễ cho tài khoản quỹ (ADR-17, #268);
  - vách ngăn 4 lệnh mỗi tài khoản mỗi task api (#269, `TRANSFER_ACCOUNT_CONCURRENCY`);
  - PIN giao dịch (ADR-18, #274): thêm một transaction ngắn khóa dòng `customers` của người gửi.

  Số cũ vì thế không còn là số của bản sẽ đem đi demo.
- **Mục tiêu.** Có bộ số mới, đo trên đúng image sẽ demo, đủ để nói ba câu:
  1. 120 RPS vẫn đạt NFR sau PIN và vách ngăn.
  2. Tài khoản quỹ chịu được 300 lệnh/giây (trước khi sửa: sập ở khoảng 75/giây).
  3. Hệ thống gãy ở đâu, và gãy vì sao.
- **Cách làm.** Hai phiên AWS riêng (đợt A, đợt B), mỗi phiên dựng rồi hủy sạch trong ngày, cộng một đợt C tùy chọn. Trước khi bật AWS phải xong **P0**: sửa harness fan-in và smoke local đạt.

## 1. P0: việc phải xong trước khi bật AWS

| # | Việc | Vì sao | Cách kiểm |
|---|---|---|---|
| P0-1 | `prepare-fan-in.cjs` gọi `POST /v1/operator/accounts/:id/deferred-credit/enable` (token nhân viên; thân có `reason` bắt buộc; chỉ cho tài khoản CHECKING; gọi lại vô hại) cho tài khoản quỹ ngay sau khi tạo, rồi đọc lại `GET /v1/accounts/:id` và kiểm `donationAccount = true` (sai thì dừng) | Hiện harness **không bật** cờ ghi có trễ. Chạy như cũ là đo lại đường khóa dòng quỹ cũ, sẽ sập y như 29/11 | Test đơn vị của `prepare-fan-in` và smoke local P0-4 |
| P0-2 | `postflight.cjs › verifyFanIn` **đợi** tới khi các dòng `pending_credits` của quỹ đã được ghi hết (tối đa 120 giây, hỏi lại mỗi 2 giây) rồi mới so số dư và đếm bút toán. Ghi vào kết quả: số dòng còn chờ lúc k6 dừng và thời gian chờ tới khi hết | Khi bật ghi có trễ, vế Có của quỹ chỉ có sau khi worker ghi theo lô. Kiểm ngay sau lượt sẽ báo sai «thiếu bút toán» và «số dư quỹ lệch» | Test `assertFanIn` với hai trường hợp: còn dòng chờ (phải đợi) và hết hạn chờ (phải FAIL, nêu số dòng còn lại) |
| P0-3 | Ghi vào `aggregate.json` hai số của quỹ: tuổi lớn nhất của dòng chờ trong lượt (lấy từ metric `deferred_credit_oldest_pending_age_seconds`) và thông lượng ghi có (dòng/giây) | Đây là số để nói quỹ «chịu được» hay chỉ «nhận nhanh rồi dồn nợ» | Có trong báo cáo |
| P0-4 | Smoke local: `LOAD_FANIN_SENDERS=20 node load-tests/run.cjs fan-in --smoke` **với cờ đã bật** | Không mang lỗi harness lên AWS | Thoát 0, đối soát `PASS`, bất biến `PASS`, mọi pha 0 lỗi |
| P0-5 | Smoke local các bài còn lại: `baseline`, `hot-account`, `duplicate`, `rate-limit` (cờ `--smoke`) | Bài nào cũng phải gửi `transactionPin`; seed phải đặt PIN | Thoát 0 cả bốn |

| P0-6 | Biến Terraform cho CPU và RAM của task worker (hiện cố định 1 vCPU / 3 GB khi `graph_enabled`, `envs/dev/session/worker.tf`): `worker_cpu`, `worker_memory` với danh sách cặp hợp lệ của Fargate, và **heap Neo4j theo RAM** (hiện cố định 512 MB heap / 256 MB page cache, nên thêm RAM cho task mà không đổi heap thì Neo4j không dùng được) | Cấu hình đề xuất ở mục 3b dùng 2 vCPU / 6 GB; Neo4j là chỗ đã hết bộ nhớ giao dịch ở local | `terraform test` có ca cho giá trị hợp lệ và bị từ chối |

**Cập nhật 2026-12-07:** P0-1 (bật cờ ghi có trễ cho quỹ rồi đọc lại `donationAccount`), P0-2 (đợi `pending_credits`, ghi `fan-in-pending.json`, còn dòng chờ thì lượt đỏ kèm số dòng) và P0-3 (độ trễ ghi có `settled_at − created_at` p50/p95/max và số dòng ghi có mỗi giây, ghi `fan-in-settle.json`; lấy từ DB nên chạy được cả local lẫn AWS, không cần metric CloudWatch) đã làm trong `load-tests/`. P0-4 đạt: `LOAD_FANIN_SENDERS=20 node load-tests/run.cjs fan-in --smoke` thoát 0, 112 lệnh vào quỹ đều 201, đối soát `PASS`, ghi có trễ p95 0,96 giây, bất biến `PASS`, 0 lỗi. Bài `fan-in` có biến `FANIN_SPEND=0` để bỏ bước quỹ chi mỗi phút (mặc định vẫn có): trong lúc nhận ủng hộ, lệnh chi xếp sau khóa dòng của người ủng hộ (ADR-17 bổ sung: khoảng 9 giây với 40 lệnh đang bay, vượt `DATABASE_LOCK_TIMEOUT_MS` 2 giây) nên ở 300 lệnh/giây nó trả 503 và không nói gì về sức nhận của quỹ; đợt đo AWS chạy với `FANIN_SPEND=0` và báo cáo ghi rõ. Quỹ bật cờ **không đặt `availableAt`**, nên vừa nhận vừa chi được suốt lượt (cần cho `fanin_spend`; đặt `availableAt` thì chi bị `FUND_NOT_AVAILABLE`). Việc ghi có chạy ở job `core` của worker, nên trên AWS phải có task worker `WORKER_JOBS=core` (không chỉ `worker-graph`). Bài `fan-in` có biến `FANIN_BACKGROUND=population`: nền thường là phiên J1/J2/J3 trên fixture dân số 8.000 khách (như KB-04) thay cho 3 khách; cần `prepare-population` trước `prepare-fan-in` (`LOAD_POP_AGENTS=0` vì không chèn gian lận). Smoke local đạt. `FANIN_DONORS=population` (cùng `prepare-population` trước): người ủng hộ là 8.000 khách của dân số, quay vòng từng người, thay cho 200 người gửi riêng. Đã đo trên AWS (cấu hình Đợt 2, 2026-12-07): báo cáo 13 — quỹ sạch tới 100 lệnh/giây, bão hòa từ 200 (RDS `large` 99 % CPU); 300/giây chưa đạt. Báo cáo đợt B đặt tên `12-ket-qua-quy-fan-in-<ngày>.md`, vì số 11 đã dùng cho [báo cáo đo tải v2](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md).

Sửa harness làm theo quy trình `dbs-delivering-task` như mọi task, một PR riêng. Đề xuất mở một BL mới cho P0-1..P0-3, gắn vào BL-454.

> Ghi chú khi đọc code: các đợt dồn của `fan-in` là **500 lệnh/giây cộng thêm vào 100/giây của pha `rec`**, tổng 600/giây (`load-tests/lib/config.js`, chú thích của `fanInPlan`). Không phải lỗi, đừng sửa.

## 2. Đóng băng cấu hình

Ghi các mục dưới đây vào đầu báo cáo, **trước** khi chạy bài đầu tiên. Trong cả đợt đo không merge gì đổi chúng.

| Mục | Giá trị phải ghi | Lý do |
|---|---|---|
| Image `dbs-api` | SHA của `main` sẽ đem demo (sau #274, #275 và PR P0) | Số đo phải là số của bản demo |
| Commit harness | SHA trong file `COMMIT` của `src.tgz` | Harness khác thì số khác |
| Migration mới nhất | tên migration cuối trong bảng `migrations` | |
| Bộ luật chấm điểm đang dùng | `version` của rule set đang hoạt động (hiện là bản 1, sáu luật R1..R6) | **Không merge ML M0 (bộ luật v4) trong đợt đo.** Với v4, R1 bắt gần như mọi lệnh của bài tải (ba khách chuyển qua lại liên tục). Tỉ lệ cờ vọt lên, alarm tỉ lệ cờ kêu, worker làm việc khác hẳn, và số không còn so được với 08/09 |
| `TRANSFER_ACCOUNT_CONCURRENCY` | mặc định 4 | Vách ngăn mới; đầy thì trả 503 ngay |
| `DEFERRED_CREDIT_INTERVAL_MS`, `DEFERRED_CREDIT_BATCH_SIZE` | mặc định 1000, 5000 | |
| Giới hạn tốc độ của app | mặc định 10/100 cho `rate-limit`; 1.000.000 cho các bài khác | Ghi rõ lúc nâng và lúc hạ |
| Số người dùng Cognito trong pool | đếm **trước** phiên | Sau phiên phải bằng đúng số này |

## 3. Môi trường

| | Đợt A (đo lại sau PIN, so với 08/09) | Đợt B (quỹ, fan-in) | Đợt C (sự cố, tùy chọn) |
|---|---|---|---|
| RDS | `db.t4g.small` Multi-AZ, PostgreSQL 17 (giống 08/09) | `db.m7g.xlarge` Multi-AZ (giống lần đo 29/11) | `db.t4g.small` Multi-AZ |
| api | 2 task 0,5 vCPU, `autoscaling_enabled=true`, `api_max_count=4` | như A; trần task theo cỡ RDS lớn hơn | như A |
| worker | `worker_desired_count=1`, `worker_max_count=2` (giống 09) | `worker_max_count=4` (ghi có trễ và chấm điểm cùng ở worker) | như A |
| Valkey | 1 primary + 1 replica | như A | như A |
| Máy tải | `t3.medium` | **`t3.large`** (tối đa khoảng 2.710 VU) | `t3.medium`, `redis_fault_enabled=true` nếu chạy bài Redis |
| WAF, web | WAF tắt, web tắt (giống 09) | như A | như A |
| Dữ liệu | DB mới, `prepare` một lần | DB mới, `prepare` rồi `prepare-fan-in` | DB mới |
| Thời gian ước lượng | khoảng 3 giờ (dựng 15 phút, chạy 1 giờ 25 phút, chờ và dọn) | khoảng 2 giờ | khoảng 2 giờ |

**Vì sao tách phiên.** Đổi cỡ RDS giữa phiên là dựng lại DB, mất fixture. Thêm vào đó, fan-in chạy 120 RPS nền suốt 30 phút làm DB lớn lên rất nhanh, đo `baseline` sau đó không còn so được với 08.

**Chi phí.** Cỡ `m7g.xlarge` Multi-AZ đắt hơn nhiều so với `t4g.small`. Hủy ngay khi xong, không để qua đêm. Sau mỗi phiên chạy `infra/scripts/cost-report.py` để có số thật, không dùng số ước lượng cho báo cáo.

## 3b. Đợt M9: một phiên cuối, cấu hình lớn, có chấm lại ba mốc

Đợt này **thay** hai phiên A và B ở trên khi phải gộp (thời gian và tiền còn lại ít): một stack, một cấu hình lớn, chạy A, B và luồng mới. Luồng mới là **chấm lại theo ba mốc** (ADR-20): worker chấm 1 ngày và 7 ngày bằng Neo4j với mốc nén, nên khi tải 120 RPS thì mỗi giao dịch kéo thêm hai truy vấn Neo4j về sau. Không đo phần này là bỏ sót phần đắt nhất của thiết kế.

**Mốc nén cho phiên đo.** `GRAPH_DELAYED_MARK_MS` = 180000 (3 phút) và `GRAPH_DELAYED_MARK_168_MS` = 1260000 (21 phút) (biến `graph_delayed_mark_ms`, `graph_delayed_mark_168_ms` của `envs/dev/session`). `as_of_hours` vẫn là 24 và 168. Với 120 RPS trong 15 phút, mốc 21 phút nghĩa là hàng chờ chấm lại luôn đầy suốt lượt: đó là **ca xấu cố ý**, ở production mốc 7 ngày trải đều hơn nhiều.

**Số đo bắt buộc của luồng mới** (thêm vào mục 9):

| Số | Nguồn | Đạt khi |
|---|---|---|
| Độ trễ chấm lại thực tế: `delayed_risk_scores.scored_at` trừ (`transfers.created_at` + mốc) | SQL trên RDS sau lượt | p95 dưới 60 giây ở mốc 24 giờ nén; ghi số của mốc 168 giờ, **không đặt ngưỡng** (chưa có số) |
| Số giao dịch còn chờ chấm lại khi k6 dừng và thời gian hết hàng chờ | SQL (`FIND_DUE_TRANSFERS_SQL`) | hết trong 30 phút sau lượt; không hết thì ghi tốc độ chấm thật |
| Độ trễ truy vấn Neo4j ở mốc 168 giờ | log worker / script `backend/scripts/measure-mark168.ts` chạy trên máy tải | so với số local: p95 73 ms đồ thị thưa, **2.312 ms** đồ thị dày (ADR-20); ghi số của đồ thị do tải này tạo ra |
| Neo4j trong task worker: heap, bộ nhớ giao dịch, task có bị OOM không | CloudWatch Container Insights, log | không OOM; local đã gặp `MemoryPoolOutOfMemoryError` ở đồ thị rất dày |
| Ảnh hưởng lên đường chuyển tiền | p95 chuyển ở plateau 120 khi luồng chấm lại chạy, so với báo cáo 08 (68 ms) | vẫn dưới 300 ms: luồng chấm lại không được làm chậm đường tiền |
| Số cờ model mở ở mốc 1 ngày và 7 ngày (`fraud_flags.source = 'DELAYED_ML_V3'`) | SQL | ghi số; bài tải toàn giao dịch sạch nên kỳ vọng gần 0, đây là kiểm không có cờ rác |

**Cấu hình đề xuất (một phiên, ~5,5 giờ).** Đơn giá là số **đã trả** ở Cost Explorer ngày 29/11 (`APS1-Multi-AZUsage:db.m7g.xl` 0,937/giờ, `BoxUsage:t3.large` 0,1056/giờ, Fargate 0,0506/vCPU-giờ và 0,0055/GB-giờ, Valkey `cache.t4g.micro` 0,0192/giờ/node, ALB 0,0252/giờ cộng LCU 0,039, IPv4 0,005/địa chỉ-giờ), cộng nhóm ước lượng ghi rõ:

| Hạng mục | SL | USD/giờ mỗi cái | USD/giờ |
|---|---:|---:|---:|
| RDS `db.m7g.xlarge` Multi-AZ, PostgreSQL 17 | 1 | 0,9370 | 0,9370 |
| RDS storage gp3 20 GB Multi-AZ (0,276/GB-tháng) | 1 | 0,0076 | 0,0076 |
| api: 4 task × 0,5 vCPU / 1 GB, cố định (không tự co giãn, để số đo so được) | 1 | 0,1232 | 0,1232 |
| worker + Neo4j: 1 task × **2 vCPU / 6 GB** (hiện 1 vCPU / 3 GB, xem P0-6) | 1 | 0,1342 | 0,1342 |
| Valkey `cache.t4g.micro` × 2 node: giữ nhỏ vì 29/11 Redis không là nút thắt | 1 | 0,0384 | 0,0384 |
| ALB (giờ cộng LCU khi có tải) | 1 | 0,0642 | 0,0642 |
| IPv4 công khai (4 api + 1 worker + 2 ALB + 1 máy tải) | 8 | 0,0050 | 0,0400 |
| Máy tải `t3.large` cộng EBS (ước lượng EBS 0,01) | 1 | 0,1156 | 0,1156 |
| Data transfer giữa AZ, Secrets Manager, KMS (**ước lượng**) | 1 | 0,0410 | 0,0410 |
| **Tổng** | | | **≈ 1,50 USD/giờ** |

| Giai đoạn | Giờ |
|---|---:|
| Dựng stack, migrate, seed, smoke | 0,75 |
| E2E mốc nén trên AWS (t=0, 3 phút, 21 phút, tự đóng, ảnh màn hình 1440 và 390 px) | 0,75 |
| Đo tải: `rate-limit`, `baseline` 12/60/120, `hot-account`, `quiesce`, `duplicate`, `stress` | 2,5 |
| `fan-in` 30 phút cộng chờ hết hàng chờ chấm lại 30 phút | 1,0 |
| Kéo kết quả, hủy, `verify-clean` | 0,5 |
| **Tổng** | **5,5** |

**Chi phí dự kiến: 5,5 giờ × 1,50 = 8,26 USD; chặn trên 16,5 USD (nhân đôi cho tăng thời gian, phí WAF-không-có nhưng phí request ALB, data transfer).** Sau phiên chạy `cost-report.py` để thay số ước lượng bằng số thật.

**Kiểm tra credit (Cost Explorer và Free Tier API, 2026-12-05, profile `dbs`).**

| Số | Giá trị | Cách lấy |
|---|---:|---|
| Credit còn lại | **180,01 USD** | `aws freetier get-account-plan-state` (`accountPlanRemainingCredits`; gói PAID, đang hoạt động) |
| Tháng 11: chi phí gộp, và credit đã khấu trừ | 18,76 USD và -18,76 USD | `ce get-cost-and-usage` nhóm `RECORD_TYPE` (`Usage` 18,76, `Credit` -18,76) |
| Tháng 12 tới 05/12 | 0,19 USD và -0,19 USD | như trên |
| Tài nguyên đang chạy | RDS `db.t4g.micro` Single-AZ, 2 task ECS, Valkey 1 node, ALB (stack demo cho người dùng test, khoảng 0,2 USD/giờ) | `describe-db-instances`, `list-services` |

Chặn trên của phiên (16,5 USD) là **9,2 %** credit còn lại, nên **nằm trong credit với biên rộng**; kể cả cộng stack demo chạy thêm 24 giờ (≈ 4,8 USD) vẫn dưới 12 %. Không cần hạ cấu hình để vừa credit. Lý do không lên cỡ cao hơn `m7g.xlarge`: `db_capacity.tf` chỉ biết bốn cỡ (micro, small, large, xlarge), và 29/11 `xlarge` chưa phải nút thắt ở 120 RPS.

**Việc phải trả về nhỏ sau phiên:** `destroy` cả `session` và `loadgen`, `verify-clean` thoát 0. Stack demo đang chạy cho người dùng test (cấu hình nhỏ) **không** nằm trong phiên này: chỉ cập nhật image và biến mốc nén của nó, rồi trả lại cấu hình nhỏ.

## 4. Vai trò

| Vai trò | Việc | Cần |
|---|---|---|
| Người vận hành (1) | `terraform`, SSM, chạy bài, chụp `pgss` | profile AWS admin `dbs` (không phải default) |
| Người theo dõi (1) | mở dashboard `dbs-dev-overview` suốt lượt, ghi giờ UTC đầu và cuối mỗi plateau, ghi mọi điều lạ (task bị thay, alarm kêu) vào nhật ký phiên | quyền đọc CloudWatch |
| Người viết báo cáo (1) | kéo kết quả, tính số, viết báo cáo 10, 11 | kết quả đã tải về |

Một người có thể kiêm hai vai, nhưng **phải có người theo dõi dashboard trong lúc chạy**. Lần 29/11 có một task api bị thay giữa chừng, và chỉ thấy được nhờ nhìn ECS lúc đó.

## 5. Runbook một phiên (chung cho A, B, C)

Lệnh chi tiết ở [`infra/terraform/README.md` mục «Máy chạy tải và đợt đo k6»](../../infra/terraform/README.md#máy-chạy-tải-và-đợt-đo-k6-dbs-166). Ở đây là thứ tự và điểm kiểm.

1. Ghi cấu hình của đợt (mục 3), giờ dự kiến hủy và ngân sách của phiên (mục 3b) vào nhật ký phiên.
2. Đếm người dùng Cognito trong pool, ghi lại.
3. `apply` stack `loadgen` (state tạm riêng, ví dụ `dev/loadgen-dot-a.tfstate`); lấy `public_ip`, `cognito_client_id`, `bucket`.
4. `git archive --add-file=COMMIT -o src.tgz HEAD backend load-tests infra/scripts` (loại `load-tests/fraud-dataset`), đẩy lên bucket, chạy `loadgen-bootstrap.sh` bằng SSM. Kiểm SHA in ra khớp với SHA đã ghi ở mục 2.
5. `apply` stack `session` với **một** `-var-file` dùng chung cho mọi `plan`/`apply`/`destroy` của phiên:
   - `desired_count=0` trước;
   - `api_extra_environment={COGNITO_CLIENT_ID="<id>"}`.

   Rồi chạy theo thứ tự: `db-roles.sh` → `IMAGE_TAG=<sha> migrate.sh` → `pgss.sh enable` → `pgss.sh reset` → `apply` lại với `desired_count=2`, `worker_desired_count=1`.
6. Ghi `/opt/loadgen/run.env` (`BUCKET`, `BASE_URL`, `DB_HOST`, `TOKENS_S3_KEY`).
7. Lấy token **ngay trước** `prepare`, trên máy vận hành: `COGNITO_CLIENT_ID=<id> AWS_PROFILE=dbs node infra/scripts/loadgen-tokens.mjs tokens.json`. Đẩy lên bucket, xóa bản trên máy. Token sống 240 phút: nếu phiên dài hơn, lấy lại token và dùng fixture mới.
8. `loadgen-run.sh prepare` (một lần cho cả phiên).
9. Chạy các bài theo thứ tự của đợt (mục 6, 7, 8):
   - bài dài chạy nền (`nohup setsid bash .../loadgen-run.sh run <bài> > /opt/loadgen/logs/<bài>.out 2>&1 &`);
   - hỏi tiến độ bằng lệnh SSM ngắn;
   - bằng chứng là `run.log` và `exit.json`, không phải output SSM (bị cắt ở 24.000 ký tự).
10. `pgss.sh snapshot <file>` **sát đầu và sát cuối** mỗi plateau cần giải thích. Delta: `python3 infra/scripts/pgss_delta.py <đầu> <cuối>`.
11. Sau mỗi bài: `exit.json` có `invariantExit` = 0. Khác 0 thì **dừng cả phiên**, báo ngay, không chạy tiếp bài khác.
12. Chụp dashboard cho từng plateau: `node infra/scripts/dashboard-snapshot.mjs --start <ISO> --end <ISO> --out <thư mục>`.
13. Kéo toàn bộ `results/` từ bucket về máy (raw.json.gz, aggregate.json, flag-latency.json, invariants.txt, run.log, exit.json, cloudwatch.json). **Kéo trước khi hủy**: lần 29/11 mất raw vì bucket bị hủy trước khi tải.
14. Hủy:
    1. `destroy` `session`, rồi `destroy` `loadgen`.
    2. `AWS_PROFILE=dbs-admin bash infra/scripts/verify-clean.sh` phải thoát **0**. Thoát 2 nghĩa là chưa kết luận được là sạch.
    3. `list-user-pool-clients` chỉ còn `dbs-app`.
    4. Số người dùng Cognito bằng số đã ghi ở bước 2. Chỉ được xóa người dùng `load-fanin-*` (bằng `loadgen-fanin-users.mjs delete`), không xóa ai khác.

**Dừng phiên ngay (không chạy tiếp) khi:**
- `invariantExit` khác 0;
- đối soát quỹ FAIL;
- `verify-clean` không sạch sau khi hủy;
- có alarm không giải thích được ở hạ tầng (RDS failover ngoài kế hoạch, task api khởi động lại liên tục).

## 6. Đợt A: đo lại sau PIN và vách ngăn (BL-454)

Thứ tự giống 08 để so được: `rate-limit` → nâng giới hạn (`api_extra_environment` thêm hai khóa `RATE_LIMIT_*` = 1000000, `update-service`) → `baseline` → `hot-account` → `quiesce` → `duplicate` → `stress`.

| Bài | Tải | Đạt khi (giữ nguyên ngưỡng trong `lib/config.js`, không nới) | Số cũ để so (08 / 09) |
|---|---|---|---|
| `rate-limit` | 11 lệnh chuyển trong một phút, 101 GET trong phút mới | 10 lần 201 rồi 429; 100 lần 200 rồi 429; `RATE_LIMITED`, `application/problem+json`, `Retry-After` 1..60 | đạt |
| `baseline` | 12 → 60 → 120 RPS, mỗi mức 15 phút, 80% đọc (số dư, lịch sử) / 20% chuyển | Từng plateau: chuyển p95 < 300 ms, p99 < 1 s; đọc số dư và lịch sử p95 < 150 ms; lỗi < 0,1%; `dropped_iterations` = 0; checks 100% | 120: p95 68 ms (08), 74,8 ms (09); p99 243 / 418 ms |
| p95 chuyển **theo phút** ở plateau 120 | tính từ `requests.csv.gz` | 15 trên 15 phút dưới 300 ms | 16/16 (08), 14/15 (09) |
| Giao dịch → quyết định chấm điểm | `flag-latency.json` | p95 < 5 giây ở mọi plateau | 120: 1,31 giây (08) |
| `hot-account` | 20 lệnh/giây, một nguồn vào một đích, 15 phút | p95 < 1 s; mọi lệnh 201; lỗi < 0,1% | p95 86,4 ms, 0 lỗi |
| `duplicate` | 1 loạt/giây × 60 giây, mỗi loạt 10 POST cùng khóa | 10 lần 201 cùng thân; đổi amount ra 422 `IDEMPOTENCY_KEY_REUSED`; đúng 1 lệnh, 2 bút toán mỗi loạt; p95 < 300 ms | 610 × 201, 61 × 422 |
| `stress` | 120 / 180 / 240 RPS, mỗi mức 5 phút | Không kỳ vọng đạt cả ba. **Ghi điểm gãy và nguyên nhân** | 180: p95 592 ms (08), 410 ms (09); 240: gãy |
| Bất biến | sau mọi bài | `invariantExit` = 0, báo cáo `PASS` | đạt |

**Ba câu báo cáo đợt A phải trả lời bằng số:**

1. **PIN tốn bao nhiêu.** Lấy từ delta `pg_stat_statements`: số lần gọi, tổng thời gian và thời gian trung bình của câu khóa `customers … FOR UPDATE` của PIN. Đặt cạnh câu khóa `accounts … FOR UPDATE` của lệnh chuyển. Ở `hot-account` chỉ có một người gửi với 20 lệnh/giây, nên mọi lệnh xếp hàng trên **một** dòng `customers`: đây là chỗ dễ thấy chi phí nhất.
2. **Vách ngăn có cắt lệnh nào không.** Đếm mọi 503 (`SERVICE_TEMPORARILY_UNAVAILABLE`) theo plateau. **Phía client không tách được** 503 do vách ngăn với 503 do chờ khóa quá `DATABASE_LOCK_TIMEOUT_MS`: cả hai trả cùng mã lỗi, và vách ngăn không ghi log (`problem-details.filter.ts`). Cách đọc:
   - ở `baseline` tổng 503 phải bằng 0, nên không cần tách;
   - ở `stress` 180 và 240, ghi tổng 503 và phút bắt đầu; muốn biết phần do chờ khóa thì đếm dòng log lỗi `55P03` của api trong cùng cửa sổ (CloudWatch Logs), phần còn lại là vách ngăn;
   - nếu cần số chính xác, mở một BL thêm metric đếm lần vách ngăn từ chối (chưa có, **không làm trước demo**).

   Cả hai loại 503 đều tính là lỗi hệ thống, không được bỏ ra.
3. **Điểm gãy có dời không**, và nút thắt vẫn là khóa dòng tài khoản (như 09) hay đã chuyển sang chỗ khác.

## 7. Đợt B: tài khoản quỹ (fan-in) sau ghi có trễ

Chỉ chạy khi P0 đã xong và smoke local đạt.

**Chuẩn bị riêng:**
- Thử tạo và xóa người dùng tạm trước: `loadgen-fanin-users.mjs create 2`, rồi `delete`, rồi kiểm số người dùng trong pool trở về đúng số đã ghi. Sau đó mới `create 200`.
- Token phải sống qua cả chuẩn bị, 30 phút chạy và thêm 60 giây (`assertTokensOutliveRun` sẽ từ chối nếu không).
- Thứ tự lệnh: `prepare` → `prepare-fan-in` → kiểm quỹ có `donationAccount = true` → `pgss.sh reset` → `run fan-in`.

**Tải (30 phút, có sẵn trong `fanInPlan`):**

| Pha | Lệnh vào quỹ/giây | Thời lượng | Đạt khi |
|---|---|---|---|
| `p50`, `p100`, `p200`, `p300` | 50, 100, 200, 300 | 3, 7, 5, 5 phút | p95 < 300 ms, p99 < 1 s (theo `phase`); lỗi < 0,1%; không dropped |
| `p400` | 400 | 5 phút | chỉ đo, không có ngưỡng: đây là mốc dò trần |
| `rec` + 5 đợt dồn | 100, mỗi phút dồn thêm 500 trong 10 giây (tổng 600) | 5 phút | đợt dồn p99 < 2 s |
| Nền | `baseline` 120 RPS giữa 3 khách thường, suốt 30 phút | 30 phút | như plateau 120 của `baseline`: lưu lượng thường **không được** bị quỹ kéo sập (29/11 nó đã bị kéo sập) |
| Chi quỹ | quỹ chi 100.000 đ mỗi phút | | mọi lệnh chi 201 |
| Chủ quỹ đọc | đọc lịch sử mỗi 2 giây | | |

**Ngoài ngưỡng k6, phải đạt thêm:**
- Đối soát `verifyFanIn` (đã sửa ở P0-2) `PASS`:
  - số dư quỹ thay đổi đúng bằng tổng tiền vào trừ tổng tiền chi của lượt;
  - mọi lệnh 201 phía client đều có trong DB;
  - mỗi lệnh vào có đủ hai bút toán sau khi đã ghi có.
- Tuổi lớn nhất của dòng chờ ghi có **dưới 30 giây** (ngưỡng alarm `deferred-credit-age`). Alarm này kêu trong lượt thì ghi lại là không đạt.
- Không còn dòng chờ nào sau 120 giây kể từ khi k6 dừng.
- Bất biến `PASS` (có vế `inFlight` cho tiền đang chờ ghi có).

**Đọc kết quả.** Kết luận theo `aggregate.json › plateaus.fanin_<pha>` và `byScenario`, **không theo mã thoát của k6**. Ngưỡng lỗi và dropped áp cho toàn lượt, kể cả pha dò 400/giây, nên k6 có thể thoát đỏ dù các pha 50..300 đều đạt.

**Câu báo cáo đợt B phải trả lời:** bảng goodput (số lệnh 201 mỗi giây) theo pha, đặt cạnh số đo 29/11: p50 ≈ 50, p100 ≈ 75,4, p200 ≈ 69,7, p300 ≈ 26, sập dây chuyền. Kèm một câu giải thích vì sao đã hết sập: lệnh ủng hộ chỉ khóa dòng của người gửi, không khóa dòng quỹ. Lấy số chờ khóa từ `pg_stat_statements` để chứng minh.

## 8. Đợt C (tùy chọn): sự cố giữa tải

Chỉ làm nếu A và B xong sớm và còn thời gian trước demo.

| Bài | Công cụ có sẵn | Đạt khi |
|---|---|---|
| Redis tắt và Redis chậm giữa 120 RPS | `redis-fault` (bài k6) và `infra/scripts/redis-fault.sh schedule slow\|down\|none`; stack `loadgen` cần `redis_fault_enabled=true` | Xem [báo cáo 05](../components/load-tests/05-ket-qua-redis-2026-11-22.md): tiền không sai, lỗi chỉ trong cửa sổ sự cố |
| Task api bị dừng cứng giữa lệnh chuyển | `infra/scripts/ac-5-10-kill.sh` (prepare, baseline, kill, recover) | Gửi lại cùng `Idempotency-Key` ra đúng một giao dịch; bất biến `PASS` |
| RDS failover (Multi-AZ) | **chưa có script**; làm tay bằng `aws rds reboot-db-instance --force-failover` giữa plateau 120 | Ghi thời gian gián đoạn và số lỗi. Kết quả này **chưa được xác nhận lần nào**, báo cáo phải ghi đúng như vậy |

## 9. Số liệu phải thu ở mọi lượt

| Nguồn | Số |
|---|---|
| k6 (`aggregate.json`) | theo plateau hoặc pha: số request, RPS đạt, p50/p95/p99 chuyển và đọc, lỗi hệ thống theo mã (0 timeout, 5xx, 503 vách ngăn, 503 chờ khóa), dropped |
| `requests.csv.gz` | p95 chuyển theo từng phút |
| `flag-latency.json` | giao dịch → quyết định, giao dịch → cờ: p50/p95/max theo plateau; `flagLatencyExit` |
| `pg_stat_statements` | 25 câu tốn thời gian nhất theo delta; riêng câu khóa PIN, câu khóa tài khoản, `settle_pending_credits` |
| CloudWatch | CPU api, worker, RDS; số task api và worker theo thời gian (có tự co giãn không); `DatabaseConnections`; `HTTPCode_ELB_5XX_Count`; tuổi dòng chờ ghi có; alarm nào đã kêu |
| ECS | task nào bị thay giữa lượt, giờ, lý do |
| Bất biến | `invariantExit`, `invariants.txt` |
| Chi phí | `cost-report.py` sau phiên |

## 10. Mẫu báo cáo

Hai báo cáo, theo đúng khung của [báo cáo 08](../components/load-tests/08-ket-qua-tai-giao-dien-v2-2026-11-29.md):
- `docs/components/load-tests/10-ket-qua-sau-pin-<ngày>.md` cho đợt A;
- `docs/components/load-tests/12-ket-qua-quy-fan-in-<ngày>.md` cho đợt B (số 11 đã dùng cho báo cáo đo tải v2).

Khung chung:
- **§0 Tóm tắt.** Bảng một dòng mỗi bài, gồm kết quả và số cũ để so, rồi một đoạn «Kết luận trung thực».
- **§1 Cấu hình đo.** Đủ các mục đóng băng ở mục 2 của kế hoạch này.
- **§2 Cách đo và đọc số.**
- **§3 Số liệu** từng bài.
- **§4 Nút thắt.** Phần `pg_stat_statements` và CloudWatch.
- **§5 Giới hạn.** Ghi rõ những điểm sau:
  - chỉ một lượt mỗi bài, nên không có khoảng tin cậy;
  - fixture chỉ có 3 khách;
  - máy tải nằm trong VPC, đi một IP;
  - k6 bỏ kiểm chứng chỉ vì ALB dev dùng chứng chỉ tự ký;
  - WAF tắt.
- **§6 Việc còn mở** (BL).

**Quy tắc khi viết:**
- Mọi lượt đã chạy đều phải có trong báo cáo, kể cả lượt đỏ và lượt smoke. Không chạy lại để chọn lượt đẹp.
- Số nào là ước lượng thì ghi là ước lượng.
- Không đưa email, mật khẩu hay token vào báo cáo hoặc ảnh chụp. PIN mẫu `482915` đã công khai ở `docs/demos`, ghi được.

Cập nhật thêm sau khi có số:
- slide 12 (quỹ) và slide 16 (tải) của bộ slide báo cáo;
- `docs/BACKLOG.md`: đóng BL-454 nếu đạt, mở BL mới cho những gì không đạt.

## 11. Ngày demo

- **Không chạy tải nặng trực tiếp lúc demo.** Một lượt 120 RPS cần môi trường riêng, 45 phút và DB mới, lại làm bẩn dữ liệu demo.
- Trình bày bằng số của báo cáo 10 và 11, cùng ảnh dashboard đã chụp ở bước 12 của runbook.
- Nếu muốn có phần trực tiếp:
  - chạy `node load-tests/run.cjs baseline --smoke` trên **local** (Docker), khoảng 30 giây;
  - hoặc phát lại ảnh dashboard của plateau 120.
- Câu nói gợi ý:
  - «120 lệnh/giây, p95 dưới 300 ms, kể cả sau khi thêm PIN.»
  - «Quỹ nhận 300 lệnh/giây vì lệnh ủng hộ không còn khóa dòng của quỹ; tiền vẫn khớp từng đồng.»
  - «Hệ thống gãy ở khoảng 180–240 lệnh/giây với RDS nhỏ, nút thắt là khóa dòng tài khoản, không phải CPU.»

## 12. Ngoài phạm vi đợt này (cần viết k6 mới, chưa có script)

Không đưa vào lịch đo trước demo. Ghi lại cho đợt sau, mỗi mục là một task riêng:

| Bài | Mô tả | Vì sao chưa làm |
|---|---|---|
| Hành trình người dùng | Mỗi VU đi trọn một chuỗi: đăng nhập → xem số dư → xem lịch sử → chuyển có PIN → xem biên nhận, thay cho trộn 80/20 theo endpoint | Cần script k6 mới và nhiều khách (hàng nghìn), trong khi fixture hiện có 3 |
| Dữ liệu lớn | 50.000 khách, vài triệu giao dịch có sẵn trước khi đo | Cần công cụ nạp dữ liệu nhanh; seed qua API hiện quá chậm |
| Đường cong theo ngày, đột biến (spike) | 12 → 200 RPS trong 30 giây rồi về | Cần scenario `ramping-arrival-rate` mới |
| Chạy dài (soak) | 60–120 RPS trong 4–8 giờ | Token Cognito chỉ sống 240 phút; cần làm mới token giữa lượt |
| Tải đi từ ngoài VPC, bật WAF | Máy tải ngoài region, đi qua CloudFront và WAF | Hiện bật WAF thì không bật web được (xem infra README) |
| Lặp ≥ 3 lượt | Để có khoảng tin cậy | Tốn 3 lần thời gian và tiền |

## Phụ lục A: cạm bẫy khi chạy từ Windows (Git Bash)

- `pgss.sh` và các lệnh SSM có tham số dạng đường dẫn: đặt `MSYS_NO_PATHCONV=1`. **Không** đặt biến này cho `deploy-web.sh`.
- `db-roles.sh`, `migrate.sh` cần `python3`: tạo shim trỏ tới `python`. Đặt `TMPDIR` dạng `F:/...`, vì `aws.exe` không đọc `/tmp` của MSYS.
- `git archive` và `aws` dùng đường dẫn dạng `F:/...`; `tar` cần `--force-local`.
- Profile AWS admin là `dbs`, không phải default. Luôn đặt `AWS_PROFILE` tường minh.
- `loadgen-tokens.mjs` chạy trên máy vận hành, **không** chạy trên máy tải: máy tải không được đọc secret tài khoản demo.

## Phụ lục B: checklist một trang cho người vận hành

```
[ ] Ghi cấu hình, giờ hủy và ngân sách phiên (mục 3b)
[ ] P0 đã merge, smoke local đạt (chỉ cần cho đợt B)
[ ] Ghi: image SHA, harness SHA, migration cuối, rule set đang dùng, số người dùng Cognito
[ ] apply loadgen → bootstrap → SHA khớp
[ ] apply session (desired 0) → db-roles → migrate → pgss enable → pgss reset → desired 2/1
[ ] run.env → token (ngay trước prepare) → prepare
[ ] Từng bài: snapshot pgss đầu → chạy → snapshot pgss cuối → exit.json invariantExit = 0
[ ] Kéo results về máy TRƯỚC khi hủy
[ ] destroy session → destroy loadgen → verify-clean = 0 → chỉ còn client dbs-app → số người dùng Cognito như cũ
[ ] cost-report.py
[ ] Viết báo cáo 10 / 11, cập nhật slide và BACKLOG
```
