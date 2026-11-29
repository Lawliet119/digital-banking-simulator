# load-tests: Tự co giãn api và worker theo CPU (BL-417, 2026-11-29)

> **Status:** Implemented (một phiên, một lượt `baseline` và một lượt `stress` với `autoscaling_enabled=true`, đã dọn sạch) · **Owner:** Dev · **Verified against code:** chạy thật trên AWS `ap-southeast-1` từ 04:58Z đến 06:08Z ngày 2026-11-29, mọi số lấy từ k6, Application Auto Scaling, `pg_stat_statements` và CloudWatch của lượt thật · **Cập nhật:** 2026-11-29 · Cấu hình: [infra/terraform/README](../../../infra/terraform/README.md#tự-co-giãn-api-và-worker-theo-cpu-bl-417) · So với: [08](08-ket-qua-tai-giao-dien-v2-2026-11-29.md) (cùng ngày, không co giãn) · Kết quả thô: [results/](results/) (thư mục `as-*-20261129`)

## 0. Tóm tắt

| Câu hỏi | Trả lời (số đo) |
|---|---|
| Terraform còn bật và tắt service bằng `desired_count` như trước không? | **Có.** Autoscaling tắt, `desired_count` 0 → 2 và `worker_desired_count` 0 → 1: Terraform chỉ đổi `min`/`max` của hai scalable target, Application Auto Scaling ghi «Setting desired count to 2 / 1», 2 api + 1 worker chạy sau **43 giây**. Về 0 khi đang bật autoscaling: hai policy bị gỡ, target 0..0, mọi task dừng sau **178 giây**. Lệnh của [demo-checklist](../../runbooks/demo-checklist.md) dùng như cũ |
| Worker có tự tăng không, có ích không? | **Có, và có ích rõ.** Worker 1 → 2 lúc 05:38Z (plateau 120 của `baseline`, CPU worker đỉnh 80%). `stress` plateau 180: giao dịch → quyết định chấm điểm p95 **0,95 giây** (08, một worker: **16,1 giây**, vượt SLO 5 giây); plateau 240: 1,16 giây |
| api có tự tăng không? | **Không lần nào.** CPU trung bình theo phút của hai task api: 31% ở `baseline` 120, 43% ở `stress` 180, 51% ở 240 (đỉnh 1 phút 100%). Alarm của target tracking cần ≥ 60% trong 3 phút liền; tải 240 RPS không giữ CPU trung bình ở đó vì request kẹt chờ, không phải vì tính toán |
| Điểm gãy có dời không? | **Không.** 240 RPS vẫn gãy (83,1% lỗi, 10.675 dropped; 08: 91,8%). 180 RPS: p95 chuyển 410 ms (08: 592 ms) nhưng 3 lỗi và 36 dropped (08: 0 và 0), `meetsDoD3` `false` |
| Vậy nút thắt ở 180–240 RPS là gì? | **Khóa dòng tài khoản và RDS, không phải CPU api.** Truy vấn khóa `FOR UPDATE` của api chiếm thời gian DB lớn nhất cả phiên: 3.422 giây cho 62.914 lần, trung bình 54 ms, độ lệch chuẩn 168 ms (truy vấn đặc trưng của worker 31,6 ms). CPU RDS 63% ở 180 và 71% (đỉnh 83%) ở 240 |
| `baseline` 120 RPS | Đạt plateau (`meetsDoD3`, 0 lỗi, 0 dropped), p95 chuyển 74,8 ms, p99 418 ms; **1 trên 15 phút p95 vượt 300 ms (495 ms)**: đuôi BL-419 xuất hiện lại sau lượt 16/16 của báo cáo 08 |
| Bất biến sổ cái | `invariantExit` 0 sau cả hai lượt |

**Kết luận.** Giữ tự co giãn worker: nó đưa thời gian chấm điểm dưới tải cao về dưới SLO. Tự co giãn api theo CPU vô hại nhưng không kích hoạt ở mức tải gây gãy, vì api không phải nút thắt; điểm gãy 180–240 RPS nằm ở tranh khóa dòng tài khoản (ba khách, mọi lệnh khóa cùng vài hàng) và RDS. Đẩy điểm gãy lên đòi giảm thời gian giữ khóa hoặc chia tài khoản nóng (bài «tài khoản nhận cực nóng», BL-413), hoặc RDS lớn hơn; thêm task api không giúp. Nhận định «CPU api 100% ở 240» của [08 §3.3](08-ket-qua-tai-giao-dien-v2-2026-11-29.md#33-stress-mỗi-plateau-5-phút) là CPU **đỉnh** một phút, trung bình cả plateau chỉ 53%.

## 1. Cấu hình đo

Giống [08 §1](08-ket-qua-tai-giao-dien-v2-2026-11-29.md#1-cấu-hình-đo) (2 task api 0,5 vCPU, worker 0,25 vCPU, RDS `db.t4g.small` Multi-AZ, Valkey 1 + 1, giới hạn tốc độ 1.000.000, WAF tắt, k6 v2.3.0 trên `t3.medium` cùng VPC, fixture 3 khách, DB mới). Khác:

| Hạng mục | Lượt này |
|---|---|
| Image | `3e076adbd4d9c7d1664904b43b52b5a5d50b8af0` (`main` sau #261; khác `79e171ed` của 08 chỉ ở frontend) |
| Terraform `session` | nhánh `feat/ecs-autoscaling` (PR #265): `autoscaling_enabled=true`, api 2..4 task, CPU 60%; worker 1..2, CPU 70%; tăng sau 60 giây, giảm sau 300 giây |
| Web | tắt (`web_enabled=false`); 08 bật web nhưng không có lưu lượng web |
| Thứ tự | `prepare` → `pgss reset` → `baseline` → `stress` liền nhau. **Không chạy** `rate-limit`, `hot-account`, `duplicate`: DB lúc vào `stress` có ≈ 34.500 giao dịch (08: ≈ 52.600 sau ba bài kia), nên `stress` ở đây chạy trên DB nhỏ hơn |
| `pg_stat_statements` | reset trước `baseline`, chụp một lần sau `stress` (gộp hai lượt) |

## 2. Hoạt động co giãn (Application Auto Scaling)

| Thời điểm (UTC) | Service | Hoạt động |
|---|---|---|
| 04:59:30 | api | Setting desired count to 2 (Terraform đổi `min` 0 → 2, autoscaling còn tắt) |
| 04:59:30 | worker | Setting desired count to 1 |
| 05:38:37 | worker | **Setting desired count to 2** (target tracking, CPU > 70% trong 3 phút ở plateau 120) |
| 06:05–06:08 | api, worker | Về 0 khi `apply` với `desired_count=0` (policy bị gỡ trước) |

Alarm do target tracking tạo cho api: `AlarmHigh` ngưỡng 60, 3 chu kỳ 60 giây, thống kê `Average`; `AlarmLow` ngưỡng 54, 15 chu kỳ.

## 3. Số liệu

### 3.1 `baseline`

| Plateau | Lỗi / dropped | Chuyển p95 / p99 (ms) | Khung > 300 ms | Quyết định p95 (ms) | CPU api / worker / RDS (tb, plateau 120) |
|---|---|---|---|---|---|
| 12 | 0 / 0 | 32,7 / 73,1 | | 568 | |
| 60 | 0 / 0 | 36,6 / 101,6 | | 762 | |
| 120 | 0 / 0 | 74,8 / 418,5 | **1 / 15** (495 ms) | 1.278 | 31,3% / 51,0% (đỉnh 80,2%) / 38,9% |

### 3.2 `stress`

| Plateau | Đạt được | Lỗi / dropped | Chuyển p95 / p99 (ms) | Quyết định p95 (ms) | CPU api tb/đỉnh | CPU worker tb/đỉnh | CPU RDS tb/đỉnh |
|---|---|---|---|---|---|---|---|
| 120 | 120,0 RPS | 0 / 0 | 87,1 / 337,0 | 709 | | | |
| 180 | 179,9 RPS | 3 / 36 | 409,6 / 1.348,0 | **952** (08: 16.062) | 42,9 / 61,8 | 44,4 / 60,5 (2 task) | 62,9 / 71,5 |
| 240 | 203,1 RPS | 50.992 (83,1%) / 10.675 | timeout 2 s | 1.155 | 51,3 / 100 | 45,5 / 70,9 | 70,9 / 82,9 |

## 4. Giới hạn

- Một lượt mỗi bài, DB vào `stress` nhỏ hơn 08: so sánh 180 RPS giữa hai báo cáo chỉ là tín hiệu (p95 tốt hơn, lỗi tệ hơn một chút).
- Chưa thử đích CPU api thấp hơn (ví dụ 40%) hay co giãn theo `ALBRequestCountPerTarget`; với nút thắt ở khóa và RDS, thêm task api dự kiến không đổi điểm gãy, nhưng chưa đo.
- Task mới cần khoảng 60–90 giây để vào ALB; một đợt tăng đột ngột vẫn chạm số task cũ trước.

## 5. Dọn dẹp

`apply` về 0 task (178 giây), `destroy` `session` rồi `loadgen`; `verify-clean.sh` thoát 0; client Cognito chỉ còn `dbs-app` (ghi ở PR #265). Service-linked role `AWSServiceRoleForApplicationAutoScaling_ECSService` do AWS tạo ở lần đầu, giữ lại (miễn phí, không thuộc Terraform).
