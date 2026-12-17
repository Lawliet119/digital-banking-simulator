# Báo cáo 14 — Quỹ nhận ủng hộ sau khi bớt việc cho DB

> **Status:** Implemented · **Owner:** Techlead (`huyasuo1109@gmail.com`) · **Đo trên:** AWS `ap-southeast-2`, 2026-12-17 `12:35Z–13:06Z` (một lượt 31 phút), image `dbs-api` `9729898f51fcfe123b984e2b73849317d421dd5a` ([PR #341](https://github.com/Lawliet119/digital-banking-simulator/pull/341)), harness `36dd9b4b` ([PR #342](https://github.com/Lawliet119/digital-banking-simulator/pull/342)) · Cách chạy: [runbook](../../runbooks/load-test-fund-aws.md) · Lượt trước: [báo cáo 13](13-ket-qua-quy-fan-in-nen-dan-so-2026-12-07.md) · Bằng chứng: [results/fund-20261217](results/fund-20261217/)

## 0. Tóm tắt

**Mục tiêu 300 lệnh/giây của kế hoạch không đạt:** pha 300 chạy đủ 5 phút, không lỗi nào, tiền khớp từng đồng, nhưng p95 **636 ms** (mục tiêu dưới 300 ms) và p99 **1,69 giây** (mục tiêu dưới 1 giây).

**Mức cao nhất đạt mọi tiêu chí trong 5 phút: 200 lệnh/giây** (p95 205 ms, p99 774 ms, 0 lỗi). Ở báo cáo 13, mức 100 lệnh/giây còn chưa đạt p95 và mức 200 đã bão hòa.

"300 lệnh/giây" ở đây là **300 lần ghi tiền vào quỹ mỗi giây**, không phải 300 người dùng ứng dụng mỗi giây (một người dùng thật gửi khoảng 7 request cho một phiên). Đây là mục tiêu của kế hoạch, không phải NFR (NFR-SCAL-02: 20 lệnh/giây, p95 < 1 giây).

| Pha (lệnh vào quỹ/giây) | 201/giây (13 → 14) | p50 / p95 / p99 ms, báo cáo 13 | p50 / p95 / p99 ms, báo cáo 14 | Lỗi hệ thống (13 → 14) |
|---|---:|---:|---:|---:|
| `p50` (3 phút) | 50,0 → 50,0 | 35 / 172 / 547 | 26 / 53 / 261 | 0 → 0 |
| `p100` (7 phút) | 99,3 → 99,8 | 43 / 494 / 1.559 | 26 / 66 / 417 | 0 → 0 |
| `p200` (5 phút) | 160 → **199,5** | 501 / 10.000 / 10.001 | 29 / 205 / 774 | 7,0 % → **0** |
| `p300` (5 phút) | 151 → **298** | 5.626 / 9.515 / 10.001 | 52 / 636 / 1.686 | 4,5 % → **0** |
| `p400` (5 phút, chỉ đo) | 125 → 261 | 7.175 / 10.001 / 10.001 | 2.018 / 10.001 / 10.001 | 21,8 % → 15,3 % |
| `rec` (100/giây, 5 phút) | 83,6 → 96,2 | 392 / 7.960 / 9.997 | 29 / 4.589 / 7.515 | 1,2 % → 0 |

`p400` vẫn vỡ: 14.195 request client bỏ chờ sau 10 giây và 273 lần 503. Năm đợt dồn (+500/giây × 10 giây) không có lỗi (báo cáo 13: đợt đầu 24 %), nhưng p99 6,9–9,8 giây nên **không đạt** p99 < 2 giây, và mỗi đợt k6 bỏ 1.184–1.584 lượt vì hết VU.

Tiền: đối soát quỹ `PASS` (340.454 lệnh, mỗi lệnh đủ hai bút toán, không bút toán lạ); trong đó 13.267 lệnh client đã bỏ chờ nhưng server vẫn ghi đúng. Bất biến sổ cái `PASS` (`invariantExit=0`), hàng chờ ghi có về 0 ngay khi k6 dừng.

## 1. Cấu hình đo

| Thành phần | Giá trị |
|---|---|
| RDS PostgreSQL 17 Multi-AZ | `db.m7g.large` (2 vCPU, 8 GiB), gp3 20 GB |
| Valkey | `cache.t4g.micro`, 1 replica |
| `api` | 4 task × 0,5 vCPU / 1 GB, mở đủ từ đầu |
| `worker` lõi | 2–3 task × 0,5 vCPU / 1 GB (lượt đo chạy 3) |
| `worker-graph` + Neo4j | `large` |
| Máy tải | `t3.large` trong VPC, k6 v2.3.0, Node 24 |
| Người gửi | 8.000 khách, mỗi người 50.000.000 đ nạp qua workflow nạp tại quầy; mỗi lệnh 1.000 đ |
| Token | tự ký trên máy tải, **không** dùng Cognito |
| Giới hạn tốc độ | giữ 10 lệnh/phút/khách; giới hạn theo IP nâng lên 1.000.000 |

**Mọi thay đổi so với báo cáo 13.** Các thay đổi này đi cùng nhau, **không tách được** phần cải thiện của từng cái:

1. Không còn lưu lượng nền (báo cáo 13: 120 RPS trên 8.000 khách).
2. Lượt ủng hộ không được chấm điểm gian lận (`decided = 0` trên 340.454 lệnh).
3. Sửa câu SQL đối soát sổ cái, chấm lại mốc 24/168 giờ, gộp thông báo ủng hộ; thêm index BRIN.
4. 8.000 người gửi (báo cáo 13: 200).
5. Token tự ký thay Cognito.
6. 4 task `api` từ đầu (báo cáo 13: 3, co giãn 2–4).
7. Image mới: gồm cả các thay đổi khác đã merge từ `9129a6c9` (workflow engine, mã hóa dữ liệu khách, …).
8. Region Sydney (trước: Singapore).
9. Đối soát đọc cả sổ 5 phút một lần, giữa hai lần chỉ cộng phần mới (trước: đọc cả sổ mỗi 60 giây).
10. Giới hạn 10 lệnh/phút/khách giữ nguyên (báo cáo 13 nâng lên 1.000.000).

## 2. Số liệu

**Pha 300 không chậm đều.** Theo từng phút:

| Phút của pha | 1 | 2 | 3 | 4 | 5 |
|---|---:|---:|---:|---:|---:|
| p95 (ms) | 357 | 288 | 710 | 294 | 1.690 |
| p99 (ms) | 553 | 461 | 1.198 | 429 | 2.543 |

Phút 2 đạt cả hai ngưỡng; phút 1 và 4 đạt p99 và gần đạt p95; phút 3 và 5 bị giật. **Chưa xác định được nguyên nhân giật.** Đĩa không phải nguyên nhân: cả lượt WriteIOPS dưới 480 (mức nền gp3 là 3.000), hàng đợi đĩa 0–1, độ trễ ghi 2–7 ms ([cloudwatch-disk.txt](results/fund-20261217/cloudwatch-disk.txt), giờ UTC+7). k6 bỏ 427 lượt ở pha này (0,5 %).

Lượt ngắn trước đó (100 → 200 → 300, mỗi pha 2–3 phút, [results/fund-20261217/short](results/fund-20261217/short/)): p95 77 / 166 / 1.292 ms, p99 330 / 814 / 2.500 ms, 0 lỗi, 89.336 lệnh.

**Câu SQL tốn nhiều giây DB nhất** ([pgss-delta.txt](results/fund-20261217/pgss-delta.txt); delta gồm cả khoảng 10 phút sau lượt vì ảnh chụp cuối bị trễ):

| Câu | Số lần | Trung bình | Tổng |
|---|---:|---:|---:|
| `INSERT INTO ledger_entries` | 340.454 | 0,86 ms | 294 s |
| `INSERT INTO transfers` | 340.454 | 0,54 ms (13: 4,7 ms) | 185 s |
| `settle_pending_credits` | 4.975 | 26 ms (13: 55 ms) | 127 s |
| `UPDATE accounts` | 340.454 | 0,28 ms | 94 s |
| Đối soát: đọc cả sổ | 25 | 3,5 s (13: 11,3 s) | 88 s |
| Đối soát: cộng phần mới | 92 | 0,89 s | 82 s |
| Đối soát: dời mốc | 117 | 0,40 s | 47 s |

Câu chấm lại ở mốc nén (báo cáo 13: 2,4 giây mỗi lần, tổng 1.244 giây) và các câu đặc trưng ML (khoảng 1.000 giây) không còn trong nhóm đầu. DB giờ chủ yếu làm chính việc ghi tiền.

**Đối soát sổ cái:** 83 lượt trong lúc đo, tất cả `OK`, trung bình 2,6 giây, lâu nhất 19 giây. Alarm `reconciliation-failed` không kêu (báo cáo 13 có kêu).

## 3. Nút thắt

**Ở pha 300, giới hạn là CPU của RDS** (90–94 % từ phút thứ hai). CPU trung bình theo phút ([cloudwatch-cpu-conns.txt](results/fund-20261217/cloudwatch-cpu-conns.txt), giờ UTC+7):

| Pha | RDS | `api` (trung bình / task cao nhất) | `worker` lõi | Kết nối RDS |
|---|---:|---:|---:|---:|
| 50 | 17–36 % | 17–27 % / 38 % | 90–92 % | 49–78 |
| 100 | 35–48 % | 27–48 % / 65 % | 90–91 % | 58–80 |
| 200 | 48–70 % | 48–53 % / 65 % | 90–92 % | 80 |
| 300 | 71–94 % | 67–75 % / 91 % | 89–93 % | 80 |
| 400 | 90–99 % | 70–81 % / 100 % | 91–94 % | 70–80 |

80 kết nối là đúng tổng pool của 8 task (10 mỗi task). `worker-graph` 6–8 % (không còn việc chấm điểm lượt ủng hộ).

### Outbox không theo kịp

Hai hàng đợi sự kiện được xử lý hết ngay (tồn đọng dưới 20), nhưng số sự kiện đi qua **giữ quanh 98/giây dù tải là 50, 300 hay 0 lệnh/giây** ([cloudwatch-sqs.txt](results/fund-20261217/cloudwatch-sqs.txt)). Lượt đo tạo 340.454 sự kiện trong 31 phút (183/giây) và chỉ khoảng 184.000 sự kiện được phát trong cùng khoảng đó; 10 phút sau khi k6 dừng `worker` vẫn đang phát. Đây là lý do `worker` ở 90 % suốt lượt và alarm `outbox-age` kêu.

Hệ quả, suy từ cách relay đọc (`ORDER BY id`, phát từng sự kiện một) chứ chưa đo trực tiếp: khi tiền vào quỹ nhiều hơn khoảng 98 lệnh/giây, thông báo ủng hộ trễ dần (340.000 sự kiện mất gần một giờ), và sự kiện của **chuyển khoản thường** xếp sau cũng bị chấm gian lận trễ. Tiền và số dư không đi qua đường này nên không bị ảnh hưởng.

Alarm đã kêu trong phiên: `outbox-age`, `read-latency-p95`, `transfer-latency-p95`, `redis-fallback` và alarm co giãn của `api`, `worker` ([alarm-history.json](results/fund-20261217/alarm-history.json)).

## 4. Việc chưa biết, nên làm tiếp

- **Đường phát outbox** (mục 3): cần phát theo lô hoặc song song, hoặc để sự kiện của chuyển khoản thường không phải chờ sau sự kiện ủng hộ. Chưa rõ vì sao thêm task `worker` không làm tốc độ phát tăng.
- Nguyên nhân hai phút giật trong pha 300. Cần số đo theo giây của RDS (Performance Insights) và giờ chạy của từng lượt đối soát.
- **Mỗi task `worker` tự chạy đối soát riêng**, nên 3 task làm cùng một việc 3 lần (117 lượt trong khoảng 43 phút). Cho một task giữ việc này sẽ bớt khoảng hai phần ba số đó.
- Pha 300 trên `db.m7g.xlarge` hoặc `api` 1 vCPU: chưa đo, ngoài cấu hình đã khóa.

## 5. Giới hạn

- Một lượt đầy đủ, không lặp, không khoảng tin cậy.
- Không có lưu lượng thường chạy cùng. Lượt 5 phút có nền chỉ chạy khi lượt chính đạt, nên **không chạy**. Số này không nói gì về quỹ lúc hệ thống còn phục vụ người dùng khác.
- DB không trống lúc bắt đầu: còn 89.336 lệnh ủng hộ của lượt ngắn.
- Lượt đầy đủ đầu tiên dừng sau 5 giây, trước khi k6 chạy, vì harness tính sai ngân sách người gửi (đã sửa, `36dd9b4b`).
- Chế độ của từng lượt đối soát (đọc cả sổ hay cộng phần mới) không được ghi vào `reconciliation_runs`; số 25/92 lấy từ `pg_stat_statements`.
- Chi phí: máy tải sống khoảng 1 giờ 40 phút, stack đo khoảng 1 giờ 50 phút. Ước lượng **2–2,5 USD** theo đơn giá Sydney, **chưa** đối chiếu Cost Explorer (trần duyệt 10 USD). Cognito 0 USD.
- Dọn: `terraform destroy` `session` (82 tài nguyên) và `loadgen` (18), khóa riêng và token đã xóa, hai bucket của máy tải trả 404. `verify-clean.sh` còn báo đúng một thứ: một `t3.micro` đang tắt có từ trước phiên, không thuộc dự án, nên không thoát 0; ba mục cuối của script được kiểm bằng lệnh riêng do mạng chậm, đều trống.
