# 15. Cờ ML sau giao dịch (t+24h, và theo ba mốc từ bộ luật v6)

> **Từ bộ luật v6 (2026-12-05, [ADR-20](../../adr/0020-one-model-three-marks.md))** một model `lgbm-v3-20261204` thay cho hai model bên dưới và chấm lại giao dịch ở ba mốc. Phần dưới mô tả bộ luật v4 và v5, vẫn đúng cho cờ đã mở trước đó (`source = 'DELAYED_ML_V2'`).
>
> ## Ba mốc (bộ luật v6)
>
> | Mốc | Ngưỡng | Vai trò | Ở đâu |
> |---|---:|---|---|
> | t=0 | 0,0016464291365832246 | **tham khảo**: luật quyết định | `risk-scoring.consumer.ts`, ghi vào `risk_decisions.ml_*`; 5 cột đồ thị là NaN, `as_of_hours = 0` |
> | 24 giờ | 0,014607583145735136 | **mở cờ** | `DelayedGraphScoringService`, `delayed_risk_scores.mark_hours = 24` |
> | 168 giờ | 0,014607583145735136 | **mở cờ** | như trên, `mark_hours = 168` |
>
> - Cờ mới có `source = 'DELAYED_ML_V3'`; mọi quy tắc 2–5 và 8 bên dưới giữ nguyên (không trùng cờ, một transaction, `CONFIRMED` khi đã có cờ, worker chỉ `SELECT, INSERT`).
> - **Mỗi mốc tính lại đặc trưng đồ thị** tại `t + mốc` (cửa sổ 7 ngày giữ nguyên) rồi chấm v3 với `as_of_hours` danh nghĩa 24 hoặc 168. Khóa chính `(transfer_id, as_of_ms, model_id)` đã có `as_of_ms`, nên hai mốc là hai dòng.
> - **Chấm lại khi lỗi** áp cho từng mốc: khóa hoãn là `transfer|as_of_ms`, nên lỗi ở mốc 24 giờ không hoãn mốc 168 giờ của cùng giao dịch.
> - **Hồ sơ tự đóng**: một giao dịch ra khỏi hàng chờ khi cờ của nó đã được review (truy vấn đến hạn và truy vấn chấm lại đều loại `review_status <> 'OPEN'`), hoặc khi đã có đặc trưng ở mốc 168 giờ (không còn mốc nào để chấm). **Không xóa gì**: điểm từng mốc và cờ đã mở là bằng chứng kiểm toán.
> - **Demo nén thời gian**: `GRAPH_DELAYED_MARK_MS` (24 giờ, ví dụ 180000 = 3 phút) và `GRAPH_DELAYED_MARK_168_MS` (168 giờ, ví dụ 1260000 = 21 phút). Bắt buộc 168 giờ lớn hơn 24 giờ; ở production cả hai bị cố định ở giá trị thật. `as_of_hours` không đổi theo đồng hồ nén.
> - **Snapshot lịch sử luôn được ghi**: 15 đặc trưng lịch sử vào `feature_snapshot->'ml'` bất kể bộ luật có khối `ml`; mục 7 bên dưới chỉ còn đúng cho bộ luật v4 và v5.
> - **Chi phí truy vấn ở mốc 168 giờ** (đã đo, số liệu ở [ADR-20](../../adr/0020-one-model-three-marks.md)): p95 73 ms ở đồ thị thưa nhưng 2,3 giây ở đồ thị dày (bậc ra trung bình 20), do truy vấn chu trình. Chỉ chạy lại `backend/scripts/measure-mark168.ts` khi đổi truy vấn.
> - **Seed demo** `backend/scripts/seed-ml-marks.mjs`: mỗi đợt một tài khoản mới nhận 21 triệu, chuyển 20 triệu (luật R3 và R6 mở cờ ở t=0), rồi vòng B → C → A để đồ thị có chu trình. Chỉ qua API (sổ cái, outbox, worker), nên tổng sổ cái giữ 0 (`npm run check:invariants` PASS). **Không lùi ngày được**: `transfers` chỉ-ghi-thêm và `created_at` do DB đặt; "lùi ngày" làm bằng mốc nén của worker và giãn cách giữa các đợt.
> - **API** `GET /v1/operator/fraud-flags/{id}` trả thêm `marks[]` (mọi mốc; mỗi mốc `DONE` / `PENDING` / `CLOSED`, điểm, ngưỡng của chính mốc, vai trò, kết quả). `PENDING` là mốc chưa đến, `CLOSED` là hồ sơ đã đóng trước khi mốc đến.
> - **Cơ sở dữ liệu** `1795000035000-AddRuleSetMarkModel`: `DELAYED_ML_V3` trong CHECK nguồn cờ, `delayed_risk_scores.mark_hours`, bộ luật v6. Test: `TC-M9-20`..`24` (bộ luật), `TC-M9-30`..`34` (scorer), `TC-M9-40`..`44` (worker), `TC-M9-89`..`92` ở `backend/test/db/mark-model.db-spec.ts`.

Từ Rule Set v5 (2026-12-04), model `lgbm-v2-20261203` ở mốc 24 giờ không còn chạy bóng: khi xác suất ≥ ngưỡng đóng băng `0.10508542398757115`, worker mở cờ gian lận cho giao dịch mà sáu luật không gắn cờ ở t=0. Căn cứ: holdout một lần GO ([14-ml-graph-m7.md](14-ml-graph-m7.md)). Model mốc 0 (`lgbm-v1-20261202`) vẫn chạy bóng.

## Hai loại cờ

| | Cờ tức thì | Cờ ML sau giao dịch |
|---|---|---|
| `fraud_flags.source` | `RULES` | `DELAYED_ML_V2` |
| Thời điểm | t=0, trong luồng chấm điểm | t+24h, trong `DelayedGraphScoringService` |
| Điểm | tổng trọng số luật trúng | bằng `risk_decisions.rule_score` của giao dịch |
| Mức | `MEDIUM` hoặc `HIGH` theo ngưỡng của bộ luật | luôn `MEDIUM` |
| Luật trúng (`fraud_rule_hits`) | có | không |
| Bằng chứng | luật và giải thích | `ml_model_id`, `ml_probability`, `ml_threshold`, `ml_top_features` (3 lý do) |
| Audit | `fraud.flagged` | `fraud.flagged_delayed` |

## Quy tắc

1. Chỉ bộ luật có `delayedMl.shadow = false` mới mở cờ. Bộ luật v4 trở về trước chỉ ghi nhận.
2. Dưới ngưỡng: ghi kết quả `NONE`, không mở cờ.
3. Từ ngưỡng trở lên và giao dịch **chưa có cờ**: `INSERT ... ON CONFLICT (transfer_id) DO NOTHING` mở cờ mới (`OPENED`). Phiên bản bộ luật của cờ lấy từ chính `risk_decisions` của giao dịch, nên khóa ngoại `(transfer_id, rule_set_version)` luôn đúng.
4. Từ ngưỡng trở lên và giao dịch **đã có cờ**: không tạo cờ thứ hai, không đổi cờ cũ; kết quả được ghi `CONFIRMED` và hiện thêm trong hồ sơ cờ như xác nhận của model.
5. Cờ, kết quả `delayed_risk_scores` và dòng audit được ghi trong **một transaction**; lỗi ở bước nào thì hoàn tác cả ba.
6. **Chấm lại khi lỗi.** Đặc trưng đồ thị (`graph_features`) được lưu trước khi chấm, nên giao dịch đã có đặc trưng không còn nằm trong truy vấn «đến hạn». Mỗi 5 phút worker chạy thêm `FIND_RETRY_TRANSFERS_SQL`: giao dịch có đặc trưng 24 giờ, có snapshot ML ở t=0, chưa có kết quả, mốc 24 giờ trong 7 ngày gần nhất. Lần chấm lại dùng **đặc trưng đã lưu**, không hỏi lại Neo4j, để bằng chứng trùng với cái model đã dùng. Giao dịch lỗi tiếp được hoãn 5, 10, 20 phút… (tối đa 6 giờ) và bị loại khỏi truy vấn trong lúc hoãn, nên không chắn các giao dịch khác. Không có snapshot ML ở t=0, hoặc bộ luật không có model mốc 24 giờ, thì không chấm lại.
7. **Truy vấn đồ thị có giới hạn thời gian (BL-458).**
   - **Đọc Neo4j.** Mỗi lần đọc Neo4j (đặc trưng, luật cảnh báo) chạy tối đa `NEO4J_READ_TIMEOUT_MS`, mặc định 10 giây; quá thời gian thì Neo4j dừng nó với mã `Neo.ClientError.Transaction.TransactionTimedOut…`.
   - **Một lô bị dừng.** Từng giao dịch trong lô được tính riêng. Giao dịch nào tự nó quá thời gian thì không được lưu, vào danh sách hoãn như mục 6, và bị loại khỏi truy vấn «đến hạn» (tham số `$5`); các giao dịch còn lại vẫn được chấm. Ba lần quá thời gian liên tiếp thì bỏ phần còn lại của lô cho lượt sau.
   - **Graph-sync.** Ở đây chỉ bỏ cảnh báo của giao dịch đó (cạnh vẫn vào đồ thị), không trả sự kiện về hàng đợi.
   - **Log và gauge.** Log lỗi giữ mã `Neo.*`. Gauge `graph_delayed_oldest_due_age_seconds` là tuổi của giao dịch tới hạn cũ nhất chưa chấm, kể cả giao dịch đang hoãn. Alarm `dbs-dev-graph-delayed-due-age` kêu khi gauge trên 300 giây trong 3 trên 5 phút; alarm chỉ có khi `graph_enabled`.
8. **Model mốc 24 giờ phụ thuộc vào khối `ml` mốc 0.** 15 đặc trưng lịch sử mà model mốc 24 giờ dùng là bản chụp `risk_decisions.feature_snapshot->'ml'` ghi lúc t=0, và bản chụp này chỉ được ghi khi bộ luật có khối `ml` (`risk-scoring.consumer.ts`). Tắt khối `ml` thì giao dịch mới không được chấm ở mốc 24 giờ.
9. Worker chỉ có `SELECT, INSERT` trên `fraud_flags`; không có đường nào sửa hoặc xóa cờ. Người vận hành review cờ ML như cờ luật (một lần).

## Cơ sở dữ liệu

- `1795000031000-AddFraudFlagDelayedMlSource`: thêm `fraud_flags.source` và bốn cột bằng chứng với CHECK `fraud_flags_source_evidence` (cờ `RULES` không có bằng chứng, cờ `DELAYED_ML_V2` có đủ và là `MEDIUM`); viết lại hai trigger bất biến của BL-223 (`risk_check_rule_score_hits`, `risk_check_flag_level`) để chỉ xét cờ `RULES`; thêm `delayed_risk_scores.flag_outcome` (`SHADOW`, `NONE`, `OPENED`, `CONFIRMED`). `down` từ chối khi đã có cờ ML hoặc kết quả `OPENED`/`CONFIRMED`.
- `1795000032000-AddRuleSetDelayedMlLive`: Rule Set v5, giống v4 trừ `delayedMl.shadow = false` và ngưỡng đã siết. `down` từ chối khi còn dòng dùng phiên bản 5.
- Bất biến `fraud_flags_score_decision` (điểm cờ bằng điểm luật của quyết định) giữ nguyên cho cả hai loại cờ.

## Giao diện

Mỗi lần đánh giá được hiện với model hoặc bộ luật, ngưỡng và kết quả của chính nó. Điểm model hiện dạng số thập phân (`0,206 / 0,105`), không dạng phần trăm (ADR-19, mục «Cần hiểu» số 3), và không đặt điểm của hai model cạnh nhau như cùng một thang.

- `/operator/fraud-flags`: cột **Nguồn** (cờ tức thì hoặc cờ ML sau giao dịch); hàng ô lọc theo ngày, nguồn, khoảng tiền và tài khoản hoặc tên, áp dụng khi bấm «Lọc». Bốn thẻ đếm ở đầu màn vẫn là số toàn hệ thống.
- `/operator/fraud-flags/:transferId`:
  - khối **Các lần đánh giá**: sáu luật t=0 (quyết định), model t=0 (tham khảo), model t+24h (quyết định khi bộ luật không còn bóng), theo thứ tự thời gian, mỗi dòng có điểm / ngưỡng và kết quả; thời điểm t=0 là `decidedAt` của API;
  - cờ ML ẩn khối «Luật trúng» và hiện ba lý do của model; kết quả `Mở cờ mới` hoặc `Xác nhận cờ luật`;
  - khối model t=0 ghi «tham khảo», kết quả «Vượt ngưỡng» hoặc «Dưới ngưỡng».
- `/operator/graph-alerts`: chi tiết cảnh báo chia tab (Sơ đồ, Chuỗi giao dịch, Cờ liên kết, ML sau 24 giờ), mỗi bảng phân trang. Bảng cờ liên kết có cột **Căn cứ mở cờ** (`Luật t=0 · 110 điểm` hoặc `ML t+24h · vượt ngưỡng`) và cột **Mức**; không còn hiện điểm model t=0. Tab ML sau 24 giờ hiện kết quả thay cho «sẽ gắn cờ». Panel kết luận dính khi cuộn.
- `/admin/ml-models`: thẻ model mốc 24 giờ có nhãn «Mở cờ thật (t+24h)» khi bộ luật hiệu lực không còn bóng.
- `/admin/risk-config`: trạng thái mốc t+24h (đang tắt, chạy bóng, mở cờ thật).

## Kiểm thử

`TC-M7-60`..`64` (migration, `ml-shadow-migrations.spec.ts`), `TC-M7-70`..`73` (đọc và kiểm bộ luật), `TC-M7-80`..`85` (dịch vụ chấm điểm: mở cờ, xác nhận, dưới ngưỡng, bóng, hoàn tác, lỗi audit) và `TC-M7-86`..`89`, `TC-M7-98` (chấm lại: từ đặc trưng đã lưu, sau lỗi audit, 5 phút một lần, dừng khi không có model, hoãn tăng dần không chắn giao dịch khác) ở unit; `TC-458-01`..`09` (giao dịch quá thời gian vào hoãn, lô chạy tiếp, gauge, mã timeout, graph-sync bỏ cảnh báo) ở unit, `TC-458-10` ở `alarms.tftest.hcl`; `TC-M7-90`..`97`, `TC-M7-99` ở `backend/test/db/delayed-ml-flag.db-spec.ts` trên PostgreSQL thật (bộ luật v5, cờ có bằng chứng, không trùng cờ luật, CHECK, trigger bất biến vẫn xét cờ luật, down, truy vấn chấm lại); hai kịch bản Playwright `ML M7` ở `frontend/e2e/ml-model-block.spec.ts`.

## Giới hạn

- Dữ liệu holdout là tổng hợp, nên 15 cờ trên 1.000 giao dịch và recall 99,76% không phải số liệu ngoài đời thật.
- Model vẫn gắn cờ khoảng một phần năm `HN_FAMILY_LOOP` (37/162 ở holdout); người vận hành cần review.
- Chưa đo tải worker ở mốc 24 giờ trên AWS.
- Truy vấn chấm lại quét `graph_features` trong cửa sổ 7 ngày mà không có index theo thời gian (5 phút một lần). Danh sách hoãn nằm trong bộ nhớ của từng worker: khởi động lại thì giao dịch đang hoãn được thử ngay ở lượt kế.
