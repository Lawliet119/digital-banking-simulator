# Báo cáo 13 — Quỹ nhận ủng hộ (fan-in) với nền dân số, cấu hình Đợt 2

> **Status:** Implemented · **Owner:** Techlead (`huyasuo1109@gmail.com`) · **Đo trên:** AWS `ap-southeast-1`, 2026-12-07 `07:39Z–08:13Z` (một lượt, 30 phút), image `dbs-api` `9129a6c9eef6bebad5c0bb56e762483e84e976df` (cùng báo cáo 11 và 12), harness `6f3991db` ([PR #327](https://github.com/Lawliet119/digital-banking-simulator/pull/327)) · Đặc tả: [kế hoạch đo tải](../../plans/2026-12-02-load-test-plan.md) mục 7 · Lượt trước: [báo cáo 12](12-ket-qua-quy-fan-in-2026-12-07.md) (nền 3 khách) · Bằng chứng: [results/fan-in-population-20261207/](results/fan-in-population-20261207/)

## 0. Tóm tắt

Lượt này lặp lại [báo cáo 12](12-ket-qua-quy-fan-in-2026-12-07.md) **đúng cấu hình Đợt 2** (RDS `db.m7g.large`, cùng image, cùng kế hoạch pha), chỉ đổi một thứ: **lưu lượng thường** là phiên J1/J2/J3 trên 8.000 khách (như KB-04) thay cho 3 khách nóng. Mục đích: tách tải quỹ khỏi tải tài khoản nóng mà nền cũ tạo ra.

**Kết luận: nền 3 khách là một phần nguyên nhân nhưng không phải nguyên nhân chính.** Bỏ nó đi thì quỹ nhận sạch tới **100 lệnh/giây** (không lỗi hệ thống, p95 494 ms; lượt trước hỏng từ mức này) và DB làm được nhiều hơn khoảng một nửa; nhưng từ **200 lệnh/giây** RDS vẫn chạm 99 % CPU và quỹ lại bão hòa. Mục tiêu 300 lệnh/giây của kế hoạch **vẫn không đạt** trên cấu hình này. Tiền đúng từng đồng.

| Pha (lệnh vào quỹ/giây) | Goodput 201/giây (lượt 12 → lượt này) | p50 / p95 / p99 ms của lệnh ủng hộ | Lỗi hệ thống | DB commit/giây (cả nền) | Kết quả |
|---|---:|---:|---:|---:|---|
| `p50` (3 phút) | 49,7 → **50,0** | 35 / 172 / 547 | 0 | 62 | Đạt hết ngưỡng |
| `p100` (7 phút) | 84,9 → **99,3** | 43 / 494 / 1.559 | **0** (trước: 2,0 %) | 111 | Sạch nhưng p95 vượt ngưỡng 300 ms, p99 vượt 1 giây |
| `p200` (5 phút) | 52,9 → **160** | 501 / 10.000 / 10.001 | 7,0 % (trước: 33 %) | 186 | Bão hòa, RDS 99 % CPU |
| `p300` (5 phút) | 28,0 → **151** | 5.626 / 9.515 / 10.001 | 4,5 % (trước: 73 %) | 166 | Bão hòa |
| `p400` (5 phút, chỉ đo) | 16,2 → **125** | 7.175 / 10.001 / 10.001 | 21,8 % (trước: 88 %) | 157 | Bão hòa |
| `rec` (100/giây, 5 phút) | 58,2 → **83,6** | 392 / 7.960 / 9.997 | 1,2 % | 143 | Chưa hồi phục hẳn |
| 5 đợt dồn (+500/giây × 10 giây) | — | p50 ≈ 6–9 giây | đợt 1: 24 %, đợt 2: 9 %, đợt 3–5: 0–0,2 % | — | Không đạt p99 < 2 giây (lỗi giảm dần) |

Goodput = số 201 client nhận kịp trong 10 giây, chia thời lượng thực của pha; không phải số lệnh DB đã làm (cột DB commit/giây lấy từ `flag-latency.json › perMinute`).

Đạt:

- **NFR-SCAL-02** (20 lệnh/giây vào một tài khoản, p95 < 1 giây): đạt ở 50 và 100 lệnh/giây (p95 172 và 494 ms), tức gấp 5 lần yêu cầu, lúc RDS còn 75–82 % CPU.
- Đối soát quỹ `PASS`: số dư quỹ `236.566.000` = đúng tổng 236.566 lệnh ủng hộ, mỗi lệnh có đủ hai bút toán, không bút toán lạ.
- Bất biến sổ cái `PASS` (`invariantExit=0`): nợ = có = `409.640.523.000`, `inFlight = 0`.
- Hàng chờ ghi có hết ngay (0 dòng chờ lúc k6 dừng). Độ trễ ghi có p50 **0,43 s**, p95 **1,03 s**, tối đa **3,9 s**, trung bình 131 dòng/giây (lượt trước: p95 0,94 s, tối đa 14,4 s, 83 dòng/giây).

Không đạt:

- Ngưỡng k6 ở `p100` (p95 < 300 ms, p99 < 1 giây) và mọi pha từ `p200`; `runExit=99`.
- Lưu lượng thường (nền) chỉ đạt khoảng 100/120 RPS: k6 báo 5.621 lượt bị bỏ (`dropped_iterations`), lỗi 0,8 % (lượt trước 20,4 %) nhưng độ trễ cuối đuôi cao (J2 chuyển tiền p95 9,5 giây toàn lượt; từ phút 11 đến 25 mỗi phút chỉ 265–646 lệnh thay vì ≈ 714).
- Chấm điểm không kịp: lúc thu bằng chứng (154 giây sau khi k6 dừng) còn **84.338** lệnh chưa có quyết định, độ trễ giao dịch → quyết định p50 **405 giây** (lượt trước: 100 % có quyết định, p50 74 giây). Chấm điểm đang bị đói cùng RDS.
- Alarm `reconciliation-failed` kêu (mục 3).

## 1. Cấu hình đo

Giống [báo cáo 12 mục 1](12-ket-qua-quy-fan-in-2026-12-07.md), kể cả hai lệch đã nêu (hai giới hạn tốc độ nâng lên 1.000.000; `FANIN_SPEND=0`). **Chỉ khác nền thường:**

| | Báo cáo 12 | Báo cáo 13 |
|---|---|---|
| Nền | 120 RPS giữa 3 khách, mix 80/20 đọc/ghi (≈ 24 lệnh ghi/giây trên 3 tài khoản nóng) | Phiên J1 35 % / J2 55 % / J3 10 % trên **8.000 khách sạch** (0 tác nhân gian lận), 5,55 yêu cầu/phiên: 120 RPS ≈ **11,9 lệnh ghi/giây** + 108 đọc/giây, rải khắp dân số |
| Chuẩn bị | `prepare-fan-in` | `prepare-population` (`LOAD_POP_AGENTS=0`) rồi `prepare-fan-in`; chạy `FANIN_BACKGROUND=population` |
| Quỹ | CHECKING bật `deferred-credit/enable`, không đặt `availableAt`; 200 người gửi × 5.000.000 đ | giống |

Máy chủ không đổi: RDS `db.m7g.large` Multi-AZ, `api` 3 task (co giãn 2–4), `worker` lõi 2 task (2–3), `worker-graph` + Neo4j `large`, Valkey `cache.t4g.micro`, máy tải `t3.large`; điểm chấm `lgbm-v5-20261205-s20261206`, bộ luật v7. Một khác biệt vô tình: tải nền nhẹ ghi hơn (≈ 12 so với ≈ 24 lệnh ghi/giây) nên so hai lượt là so luôn cả khối lượng ghi của nền, không chỉ độ nóng tài khoản.

Dấu vết kiểm: dùng cùng bài `fan-in` (phiên bản harness `6f3991db`, 215 test đạt, smoke local đạt trước khi lên AWS).

## 2. Số liệu

Nguồn: `aggregate.json`, `per-minute.json`, `flag-latency.json`, `pgss-delta.txt`.

- **DB làm được nhiều hơn khoảng một nửa.** Giao dịch DB commit trong cùng 30 phút: **253.579** (lượt 12: 175.474). Từ phút 3 đến hết lượt trung bình **≈ 150/giây** (lượt 12: ≈ 97/giây); đỉnh theo phút ở `p200` là 12.417 lệnh/phút ≈ 207/giây.
- **Trần ghi trên `m7g.large` ≈ 150–185 commit/giây**, nơi RDS chạm 99 % CPU. CPU RDS: 75–82 % ở `p50`–`p100`, **99 %** ngay khi bắt đầu `p200` (14:50) và đến hết lượt. Số kết nối RDS tối đa 80 / 200 (không phải trần kết nối).
- **Nền không còn chết nhưng vẫn chịu đòn.** Lỗi hệ thống nền 0,8 % (1.448 trên 179.903) so với 20,4 %; nhưng J2 chuyển tiền (POST) p50 162 ms, p95 9,5 giây, p99 10 giây; trong 5 phút `rec` còn p95 3,5–4,2 giây (chưa hồi phục sau `p400`). J1 đọc `GET /v1/accounts` p95 4,1 giây; J3 insights p95 6,4 giây. Phần lỗi: 503 `pool_exhausted` 1.953 (lượt 12: 13.444), `lock_timeout` 2 (lượt 12: 4); `bulkhead` không xuất hiện (lượt 12: 8.258).
- **Loại lỗi quỹ ở `p200`–`p400`** chủ yếu là timeout phía client 10 giây (`status 0`) khi DB đầy; `committedNotSeen = 14.748` (6 %; lượt 12: 34 %): phần lớn lệnh ủng hộ client bỏ chờ vẫn đã commit đúng.
- **Chấm điểm t=0:** `flagged 160.377` trên `decided 169.581` là số do công cụ báo (`flag-latency.json`), mình không diễn giải nó ở đây; điều chắc chắn là hàng đợi dồn (mục trên: 84.338 lệnh chưa có quyết định).

## 3. Nút thắt

| Tầng | Số đo (07:39Z–08:13Z, bước 5 phút, tối đa) |
|---|---|
| RDS CPU | 75 → 82 % → **99 %** (4 bước liên tiếp) → 95 % |
| `api` CPU | 86 % → 96–99 % từ ≈ phút 6 |
| `worker` lõi CPU | 90–97 % |
| `worker-graph` CPU | 7 → 79 % (khởi động) rồi 15–43 % (lượt 12: **99 %** suốt lượt) |
| Alarm đã kêu | `redis-fallback`, `transfer-to-flag-p95`, `risk-config-redis-fallback`, `outbox-age`, `read-latency-p95`, `transfer-latency-p95`, `graph-delayed-due-age`, `risk-events-age`, `api-5xx-rate`, **`reconciliation-failed`** ([alarm-history.json](results/fan-in-population-20261207/alarm-history.json)); `deferred-credit-age` **không** kêu |

`pg_stat_statements` ([pgss-delta.txt](results/fan-in-population-20261207/pgss-delta.txt)), delta một lượt, câu tốn nhiều giây DB nhất:

1. Câu của `delayed-graph-scoring.service.ts` đọc `feature_snapshot` (chấm lại ở mốc nén): 511 lần × trung bình **2,4 giây**, tổng **1.244 giây**. Đây là câu đắt nhất và chưa xuất hiện trong báo cáo 12; lượt này có nhiều lệnh hơn nên mỗi lần quét lớn hơn.
2. `INSERT INTO transfers`: 253.579 lần, 4,7 ms trung bình, tổng **1.198 giây**.
3. Đối soát sổ cái định kỳ của worker (`WITH unsettled AS …` trong `reconciliation.service.ts`): 60 lần, trung bình **11,3 giây** (lượt 12: 7,4 giây), 580.000 buffer mỗi lần, tổng **679 giây**.
4. `INSERT INTO ledger_entries` 236.566 lần (469 giây); ba câu đặc trưng ML t=0 trên `v_transfer_facts` ≈ 1.000 giây cộng lại; `settle_pending_credits` 3.936 lần, **55 ms** trung bình (lượt 12: 25,7 ms; mỗi lần gộp nhiều dòng hơn, tổng 216 giây).

**Phát hiện mới: `reconciliation-failed`.** Lần chạy 08:04:14Z của đối soát sổ cái chạm trần 60 giây (`status: ERROR`, `durationMs 60027`) khi `pending_credits` đã hàng trăm nghìn dòng; các lần trước đó 21–38 giây rồi tăng. Đối soát không sai số dư (`mismatchedAccounts: 0` các lần còn lại) nhưng câu này có chi phí tăng theo số dòng ghi có trễ, sẽ kêu alarm khi quỹ nhận nhiều. Đây là việc cần xem trước khi bật quỹ nhận ủng hộ ở tải thật (cân nhắc đọc theo cửa sổ hoặc gộp), không phải lỗi tiền.

## 4. So với kỳ vọng ghi trước khi chạy

Trước khi chạy, ba kịch bản được ghi sẵn để không diễn giải theo kết quả:

| Kịch bản | Có xảy ra không |
|---|---|
| (a) `p100` sạch và commit/giây tăng ở `p200` ⇒ nền 3 khách là thủ phạm | **Một phần.** `p100` sạch (0 lỗi) và commit/giây tăng ≈ 50 % (97 → 150), nền hết sụp (20 % → 0,8 % lỗi). Nhưng `p200` vẫn bão hòa. |
| (b) RDS 99 % CPU, commit phẳng ≈ 100/giây ⇒ trần ghi của nền tảng trên `large` | **Đúng ở mức khác:** RDS 99 % CPU từ `p200`; trần ≈ 150–185/giây chứ không phải ≈ 100/giây. |
| (c) nền vẫn sụp ⇒ cần vách ngăn/tách | **Không** ở mức lỗi; nhưng độ trễ cuối đuôi của nền (p95 4–10 giây) và chấm điểm dồn là có thật. |

**Đọc đúng:** thủ phạm là cộng hưởng của hai thứ. Nền 3 khách (≈ 24 lệnh ghi/giây dồn vào 3 tài khoản, khóa dòng PIN của 3 khách mỗi lệnh) góp phần làm hỏng sớm (lượt 12 có 503 `bulkhead` 8.258, lượt này không có); sau khi bỏ, giới hạn còn lại là CPU của RDS 2 vCPU. Vì thế muốn đạt 300 lệnh/giây thì phải đổi cấu hình (lớn hơn) hoặc giảm chi phí DB cho mỗi lệnh ghi, không phải chỉnh bài đo.

## 5. Việc chưa biết, nên làm tiếp

Những việc dưới đây **chưa làm**, cần techlead duyệt (chi phí hoặc lệch cấu hình):

- **`m7g.xlarge` sau ADR-17:** cho biết trần ghi có tăng tuyến tính theo vCPU không (nếu CPU DB vẫn là nút thắt thì kỳ vọng ≈ gấp đôi).
- **Giảm chi phí DB mỗi lệnh ghi** (rẻ hơn thuê máy lớn): câu `delayed-graph-scoring` 2,4 giây, đối soát `unsettled` 11 giây, ba câu đặc trưng ML t=0.
- **Đối soát sổ cái `reconciliation-failed`:** sửa trước khi bật quỹ ở tải thật (mục 3).

## 6. Giới hạn

- Một lượt, không lặp, không khoảng tin cậy; chạy ngay sau lượt 12 nhưng là stack dựng mới (cùng cấu hình).
- Nền khác lượt 12 ở cả độ nóng tài khoản lẫn khối lượng ghi (≈ 12 so với ≈ 24 lệnh ghi/giây), nên phần "cải thiện" gộp hai yếu tố; lượt này không tách riêng chúng.
- Nền chỉ chạy được ≈ 100/120 RPS (k6 báo 5.621 lượt bị bỏ); tải đọc thực tế thấp hơn danh nghĩa.
- Dữ liệu chấm điểm không đầy đủ: thu bằng chứng sau 154 giây, còn 84.338 lệnh chưa có quyết định, nên `flag-latency.json` phản ánh hàng đợi dồn chứ không phải độ trễ ổn định. `flag-latency.json` ghi `modes: rule_only` là nhãn của công cụ, không phải bộ luật đang chạy (v7, `model_only`). Đã lược trường `sourceAccountRows30d` khỏi tệp để nhẹ.
- Mục tiêu 300 lệnh/giây là mục tiêu của kế hoạch, không phải NFR (NFR-SCAL-02 = 20 lệnh/giây, p95 < 1 giây: đạt gấp 5 lần).
- Chi phí: stack `session` và `loadgen` sống khoảng 2,5 giờ (tạo 8.001 người dùng Cognito mất ≈ 55 phút trong lúc stack đã dựng sẵn, nên phần lớn thời gian là chờ); ước lượng khoảng 4–5 USD theo đơn giá báo cáo 11, **chưa** đối chiếu Cost Explorer. Nếu lặp lại, tạo người dùng trước khi dựng stack.
- Dọn: `terraform destroy` `session` (74 tài nguyên) rồi `loadgen` (14), xóa 8.004 + 202 người dùng Cognito tạm, bucket rỗng; `verify-clean.sh` thoát 0 (`sạch (13 loại)`), Cognito về đúng 6 người dùng thật. Chỉ chạy một lệnh hủy duy nhất (không chồng như lượt 12).
