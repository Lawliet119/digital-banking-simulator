# Báo cáo 15 — Outbox phát theo lô, lệnh ủng hộ chỉ vào notification

> **Status:** Implemented · **Owner:** Techlead (`huyasuo1109@gmail.com`) · **Đo trên:** AWS `ap-southeast-2`, 2026-12-20 `10:53Z–11:24Z`, image `dbs-api` `9e54630eab29092bb00f827a6ddacf49142d8322` (`main`) và `89b15c303da15483e347a8d1e0ea38f22739e0e1` ([PR #350](https://github.com/Lawliet119/digital-banking-simulator/pull/350)) trên **cùng một stack** · Cách chạy: [runbook](../../runbooks/load-test-fund-aws.md) · Lượt trước: [báo cáo 14](14-ket-qua-quy-fan-in-sau-toi-uu-2026-12-17.md) · Bằng chứng: [results/outbox-20261220](results/outbox-20261220/)

## 0. Tóm tắt

**Outbox hết tồn đọng.** Với image nhánh, sự kiện được phát ngay khi tạo, kể cả ở khoảng 280 sự kiện/giây. Với `main`, relay chỉ phát khoảng 63–68 sự kiện/giây trong lúc tải.

**Độ trễ API không tốt hơn, và phần đuôi xấu hơn ở mọi mức.** Ở 300 lệnh/giây cả hai image đều không đạt, CPU của RDS đều kịch 98–99 %. Ở 100 và 200 lệnh/giây p99 của nhánh cũng cao hơn, **chưa rõ vì sao** (một lượt, nhánh đo sau trên DB lớn hơn). Thay đổi này gỡ nghẽn ở đường sự kiện, **không** nâng trần của đường ghi tiền.

| Số đo | `main` | Nhánh |
|---|---:|---:|
| Trễ từ lúc tạo đến lúc phát sự kiện, p50 / p95 / max | ít nhất 312 / 432 / 433 giây (¹) | **0,34 / 0,71 / 1,36 giây** |
| Sự kiện chưa phát, nửa phút sau khi k6 dừng | 56.116 | 0 |
| Phát xong sau khi k6 dừng | ít nhất 7 phút (¹) | ngay |
| Bản sao lệnh ủng hộ vào hàng đợi `risk` và `graph` | 1 mỗi lệnh | 0 |
| CPU `worker` lõi ở pha 200–300 | khoảng 90 % (phát ~68/giây) | 58–82 % (phát 200–280/giây) |

(¹) Số của `main` là **cận dưới**: từ khoảng phút 11:05 relay của nhánh (vừa triển khai) phát nốt phần tồn của `main`. Relay của `main` sau khi tải dừng chỉ phát khoảng 100 sự kiện/giây, nên tự làm hết sẽ mất khoảng 9–10 phút.

Lệnh ủng hộ (lượt ngắn 100 → 200 → 300, mỗi pha 2–3 phút):

| Pha (lệnh/giây) | `main`: p50 / p95 / p99 ms | Nhánh: p50 / p95 / p99 ms | Lỗi hệ thống (`main` → nhánh) | k6 bỏ lượt (`main` → nhánh) |
|---|---:|---:|---:|---:|
| 100 | 31 / 70 / 279 | 29 / 117 / 670 | 0 → 0 | 2 → 34 |
| 200 | 33 / 243 / 881 | 31 / 271 / 1.182 | 0 → 0 | 116 → 149 |
| 300 | 768 / 7.464 / 10.000 | 2.254 / 8.795 / 10.000 | 880 (1,7 %) → 1.249 (2,5 %) | 2.053 → 4.866 |

Giữ riêng 300 lệnh/giây trong 5 phút với image nhánh: p50 2,3 giây, p95 9,0 giây, p99 10 giây, 784 lỗi (1,0 %), đạt trung bình **261/giây**. **Không đạt.**

Tiền: cả ba lượt đối soát quỹ `PASS` và bất biến sổ cái `PASS` (tổng nợ bằng tổng có, không còn khoản treo). Mọi lỗi ở trên là request client bỏ chờ sau 10 giây; server vẫn ghi đúng các lệnh đó. `run=99` ở cả ba lượt là do ngưỡng lỗi của k6 ở pha 300.

## 1. Thay đổi được đo

1. Lệnh ủng hộ (ghi có trả sau, ADR-17) mang cờ `deferredCredit`; relay chỉ gửi nó vào `notification`. Trước đây mỗi lệnh được gửi vào cả `risk`, `notification` và `graph`.
2. Relay gửi trước theo lô 10 bằng `SendMessageBatch`. Phần gửi từng sự kiện vẫn giữ nguyên cho mọi thứ SQS chưa xác nhận, nên quy tắc cách ly, tạm dừng và đánh dấu đã phát không đổi.

Số đo không tách được phần của từng thay đổi. CPU `worker` giảm một phần vì consumer `risk` không còn nhận lệnh ủng hộ, một phần vì gửi theo lô.

## 2. Vì sao 300 lệnh/giây xấu hơn

**Nguyên nhân nhiều khả năng nhất, chưa chứng minh:** `main` hoãn phần lớn việc phía consumer sang sau khi tải dừng, còn nhánh làm ngay trong lúc tải, đúng khi RDS đang hết CPU.

- Trong `pg_stat_statements` ([pgss-cumulative.txt](results/outbox-20261220/pgss-cumulative.txt), cộng dồn cả ba lượt), ba câu ghi của consumer (`notification_log`, `audit_log` phía `worker`, `processed_events`) chiếm khoảng 9 % thời gian chạy của 25 câu đầu.
- Hai câu đọc và đánh dấu của relay trên `outbox_events` chỉ khoảng 30 giây cho cả ba lượt, nên bản thân relay không phải nguyên nhân.
- Thứ tự đo có thể ảnh hưởng: nhánh chạy sau, DB đã có thêm 87.832 lệnh. Đo lại trên hai DB mới ([báo cáo 16](16-ket-qua-quy-fan-in-outbox-theo-lo-8000-2026-12-20.md)) không còn thấy nhánh chậm hơn.

## 3. Cấu hình đo

| Thành phần | Giá trị |
|---|---|
| RDS PostgreSQL 17 Multi-AZ | `db.m7g.large` |
| Valkey | `cache.t4g.micro`, 1 replica |
| `api` | 4 task |
| `worker` lõi | 2 task |
| `worker-graph` + Neo4j | `large` |
| Máy tải | `t3.large` trong VPC |
| Người gửi | **500** khách dùng lại, mỗi lệnh 1.000 đ, token tự ký (không tạo người dùng Cognito) |
| Giới hạn tốc độ | theo IP và theo khách đều nâng lên 1.000.000/phút |

Số người gửi ít là để không tốn phí Cognito và thời gian nạp. Vì vậy **không so trực tiếp với báo cáo 14** (8.000 người gửi, giới hạn 10 lệnh/phút/khách). So với lượt ngắn của báo cáo 14 (p95 77 / 166 / 1.292 ms ở 100 / 200 / 300), `main` hôm nay ngang ở pha 100 (70 ms), chậm hơn ở pha 200 (243 ms) và chậm hơn nhiều ở pha 300 (7,5 giây). **Chưa rõ vì sao**: số người gửi, code đã đổi sau đó (gồm hai câu SQL của OTP), hay cả hai.

## 4. Nên làm tiếp

- Trần hiện tại là CPU của RDS trên đường ghi tiền. Muốn đạt 300 lệnh/giây phải bớt số lượt đi DB của mỗi lệnh ủng hộ hoặc tăng cỡ RDS.
- Nếu không muốn thông báo tranh CPU lúc cao điểm, giới hạn số tin `notification` xử lý đồng thời. Đổi lại thông báo đến trễ hơn.
- **Trước khi merge:** đo lại cùng hai image theo thứ tự đảo (nhánh trước, `main` sau) để biết phần đuôi xấu hơn là do thay đổi hay do thứ tự đo.
- Đo lại pha 300 của `main` với 8.000 người gửi để biết có thụt lùi so với báo cáo 14 không.

## 5. Giới hạn

- Mỗi image một lượt, không lặp, không đảo thứ tự, không khoảng tin cậy.
- Pha ngắn (2–3 phút). Không chạy lượt đầy đủ 31 phút: ở 300/giây RDS đã hết CPU với cả hai image.
- Không có lưu lượng thường chạy cùng.
- Lúc đổi image, relay của nhánh phát nốt phần tồn của `main`, nên số trễ và thời gian phát của `main` chỉ là cận dưới.
- Giải thích ở mục 2 chỉ áp dụng cho pha 300; ở pha 100 và 200 RDS chưa kịch CPU.
- `pg_stat_statements` chỉ có số cộng dồn, không có delta theo lượt.
- Chi phí: stack đo sống khoảng 1 giờ 5 phút (`10:29Z–11:34Z`), máy tải khoảng 1 giờ 10 phút (`10:25Z–11:35Z`). **Ước lượng 1–2 USD**, chưa đối chiếu Cost Explorer. Cognito không phát sinh (số người dùng trong pool giữ nguyên 63).
