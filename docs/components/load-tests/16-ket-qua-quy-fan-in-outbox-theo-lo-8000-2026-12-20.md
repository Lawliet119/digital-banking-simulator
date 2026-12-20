# Báo cáo 16 — `main` và PR #350 ở cấu hình báo cáo 14

> **Status:** Implemented · **Owner:** Techlead (`huyasuo1109@gmail.com`) · **Đo trên:** AWS `ap-southeast-2`, 2026-12-20 `12:21Z–14:35Z`, image `dbs-api` `89b15c303da15483e347a8d1e0ea38f22739e0e1` ([PR #350](https://github.com/Lawliet119/digital-banking-simulator/pull/350)) rồi `9e54630eab29092bb00f827a6ddacf49142d8322` (`main`), **mỗi image một stack và DB mới** · Cách chạy: [runbook](../../runbooks/load-test-fund-aws.md) · Lượt trước: [báo cáo 14](14-ket-qua-quy-fan-in-sau-toi-uu-2026-12-17.md), [báo cáo 15](15-ket-qua-outbox-phat-theo-lo-2026-12-20.md) · Bằng chứng: [results/fund-20261220](results/fund-20261220/)

## 0. Tóm tắt

- **Cả hai image giữ được 200 lệnh/giây trong 5 phút:** 0 lỗi, p95 dưới 1 giây, đối soát và bất biến `PASS`.
- **Không image nào đạt 300 lệnh/giây** với p95 dưới 300 ms.
- **PR #350 không làm độ trễ API khác đi một cách đo được.** Ở 300/s, lượt đầy đủ cho nhánh tốt hơn nhưng lượt ngắn cho `main` tốt hơn, nên chênh lệch nằm trong dao động.
- **PR #350 sửa được outbox:** nhánh phát hết ngay, `main` tồn đọng.
- **Cả hai image đều chậm hơn báo cáo 14 rõ rệt.** Đây không phải do PR #350.

Lượt đầy đủ (31 phút), p50 / p95 / p99 ms của `POST /v1/transfers`:

| Pha | Báo cáo 14 | `main` | Nhánh |
|---|---:|---:|---:|
| 50 (3 phút) | 26 / 53 / 261 | 31 / 78 / 248 | 30 / 69 / 228 |
| 100 (7 phút) | 26 / 66 / 417 | 31 / 119 / 550 | 29 / 77 / 298 |
| 200 (5 phút) | 29 / 205 / 774 | 35 / 354 / 1.066 | 33 / 331 / 1.087 |
| 300 (5 phút) | 52 / 636 / 1.686 | 2.204 / 7.469 / 8.466 | 2.003 / 4.899 / 7.355 |
| Thành công/giây ở pha 300 | 298 | 268 | 283 |
| 400: thành công/giây, lỗi | 221, 15,3 % | 160, 27 % (18.441) | 215, 12 % (9.285) |

Ở pha 400, "thành công/giây" là số lệnh trả 201 chia cho thời gian pha, không tính lệnh lỗi (chủ yếu hết hạn chờ 10 giây). `achievedRps` trong `aggregate.json` tính cả lệnh lỗi.

Lượt ngắn (100 → 200 → 300, mỗi pha 2–3 phút), cùng stack, chạy trước lượt đầy đủ:

| Pha | `main` | Nhánh |
|---|---:|---:|
| 100 | 30 / 106 / 324 | 31 / 109 / 462 |
| 200 | 33 / 458 / 974 | 35 / 324 / 1.301 |
| 300 | 442 / 4.720 / 5.536, 0 lỗi | 1.153 / 10.000 / 10.001, 3.217 lỗi |

## 1. Outbox

| Lượt đầy đủ | `main` | Nhánh |
|---|---:|---:|
| Sự kiện | 302.852 | 316.333 |
| Chưa phát khi k6 dừng | 141.922 | 0 |
| Chưa phát sau khi đợi thêm khoảng 10 phút | 69.022 | 0 |
| Trễ phát p50 / p95 | ít nhất 533 / 1.130 giây | 0,36 / 0,76 giây |

Lượt đầy đủ của `main` bắt đầu khi relay còn đang phát phần tồn của lượt ngắn (57.970 sự kiện lúc lượt ngắn dừng). Báo cáo 14 cũng chạy theo thứ tự này.

## 2. Cấu hình đo

Theo báo cáo 14: RDS `db.m7g.large` Multi-AZ, `api` 4 task, `worker` lõi 2–3 task (lượt đầy đủ của cả hai chạy 3), `worker-graph` `large`, 8.000 người gửi mỗi người 50.000.000 đ, mỗi lệnh 1.000 đ, token tự ký, giới hạn 10 lệnh/phút/khách, `FANIN_SPEND=0`, không lưu lượng nền. Nạp 8.000 khách mất khoảng 195 giây mỗi stack.

## 3. Vì sao chậm hơn báo cáo 14

**Nguyên nhân khả dĩ nhất (suy luận, chưa kiểm bằng A/B): mỗi lệnh tốn thêm việc từ ADR-27, trên một hệ thống vốn đã sát trần.**

Điều đo được:

- **Thêm hai lượt đi DB cho mỗi lệnh**, kể cả lệnh 1.000 đ: khóa dòng khách (`FOR NO KEY UPDATE`) và tính tổng tiền trong ngày để quyết định có cần OTP ([`transfer-otp.service.ts`](../../../backend/src/modules/accounts/transfer-otp.service.ts)). Image của báo cáo 14 không có hai câu này.
- **CPU cao hơn ở cùng thông lượng:**

| Pha (lệnh/giây) | CPU RDS: 14 → `main` | CPU `api` trung bình: 14 → `main` / nhánh |
|---|---:|---:|
| 100 | 44 → 50 % | 31 → 40 / 36 % |
| 200 | 68 → 76 % | 53 → 66 / 61 % |
| 300 | 92 → 98 % | 74 → 85 / 85 % |

- **Ở 300/s cả DB và `api` đều hết chỗ:** RDS 98–99 %, có task `api` chạm 100 % nhiều phút.
- **Báo cáo 14 đã đứng sát mép:** p95 từng phút của pha 300 dao động 288–1.690 ms.
- Mọi câu ghi cũ đều chậm hơn mỗi lần gọi (`INSERT INTO ledger_entries` 0,86 → 1,04 ms, `INSERT INTO transfers` 0,54 → 0,78 ms). Điều này khớp với CPU bận hơn, nhưng cũng không loại được khác biệt máy chủ vật lý.

Đã loại:

- **Cỡ máy và cỡ task:** giống nhau (theo task definition trên ECS). Báo cáo 14 ghi `worker` 0,5 vCPU / 1 GB là nhầm; thực tế cả hai hôm chạy 0,25 vCPU / 512 MB.
- **Máy phát tải:** CPU trung bình 5 phút cao nhất khoảng 25 % cả hai hôm, chế độ credit không giới hạn (CloudWatch `AWS/EC2`).
- **Thứ tự chạy:** nhánh chạy trước trên stack mới mà vẫn p95 4,9 giây ở 300/s.

Cách chứng minh: chạy lại image `9729898f` (còn trong ECR) và image hiện tại cùng một buổi.

## 4. Kết luận cho PR #350

Merge được vì lợi ích ở đường sự kiện, **không** vì tốc độ API. Không dùng kết quả này để nói PR làm API nhanh hơn hay chậm đi.

Báo cáo 15 (500 người gửi) thấy phần đuôi của nhánh xấu hơn ở mọi mức. Lượt này không lặp lại điều đó.

## 5. Giới hạn

- Mỗi image một stack, một lượt đầy đủ và một lượt ngắn. Không có khoảng tin cậy. Hai lượt ở 300/s đã cho kết quả ngược nhau.
- Không có lưu lượng thường chạy cùng.
- Chi phí: hai stack đo trong khoảng 3 giờ. **Ước lượng 4 USD**, chưa đối chiếu Cost Explorer. Cognito 0 USD.
- Dọn: cả hai stack đã hủy, `verify-clean.sh` thoát 0, bucket khóa công khai trả 404.
