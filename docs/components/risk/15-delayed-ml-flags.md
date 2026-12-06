# 15. Chấm lại theo mốc: một điểm ở t=0, 24 giờ, 168 giờ (bộ luật v7)

> **Từ bộ luật v7 (2026-12-05, [ADR-21](../../adr/0021-one-score.md))** chỉ còn một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm; sáu luật, model `lgbm-v1/v2/v3` và chế độ chạy bóng đã bị xóa khỏi mã. Phần từ «Lịch sử» trở xuống mô tả bộ luật v4–v6, chỉ còn đúng cho cờ đã mở trước đó (`source` là `RULES`, `DELAYED_ML_V2`, `DELAYED_ML_V3`): chúng vẫn đọc được, nhưng không còn đường mã nào tạo ra chúng.
>
> ## Ba mốc (bộ luật v7)
>
> | Mốc | Ngưỡng mở cờ (điểm 50) | Mức cao (điểm 80) | Ở đâu |
> |---|---:|---:|---|
> | t=0 | 0,0031014794324192227 | 0,9999798270803327 | `risk-scoring.consumer.ts`, ghi `risk_decisions.rule_score` (điểm) và `ml_*`; 5 cột đồ thị là NaN, `as_of_hours = 0` |
> | 24 giờ | như trên | như trên | `DelayedGraphScoringService`, `delayed_risk_scores.mark_hours = 24`, `score` |
> | 168 giờ | như trên | như trên | như trên, `mark_hours = 168` |
>
> - **Một ngưỡng mở cho cả ba mốc**; cả ba mốc đều mở cờ (`role: 'FLAG'`), không còn mốc «tham khảo». Điểm là phần nguyên của phép ánh xạ logit từng đoạn (`ml/model-score.ts`), nên cờ mở khi điểm ≥ 50 và mức HIGH khi ≥ 80.
> - **Cờ** có `source = 'MODEL'` và `ml_mark_hours` (0, 24 hoặc 168). Cờ giữ điểm và mức của chính mốc đã mở nó: mốc 24/168 là 50–100, không phải điểm của quyết định t=0. Điểm các mốc còn lại ở `delayed_risk_scores.score`.
> - **Không trùng cờ, một transaction, `CONFIRMED` khi đã có cờ, worker chỉ `SELECT, INSERT`**: các quy tắc 2–5 và 9 bên dưới giữ nguyên cho cờ `MODEL`.
> - **Mỗi mốc tính lại đặc trưng đồ thị** tại `t + mốc` (cửa sổ 7 ngày giữ nguyên) rồi chấm với `as_of_hours` danh nghĩa 24 hoặc 168. Sáu cột thô của luật cũ (`tx_count_10m`, `new_recipients_1h`, `amount_to_median_30d`, `account_age_hours`, `amount_to_balance`, `seconds_since_reverse`) lấy ở t=0 từ `feature_snapshot->'rule'` (`NaN` lưu `null`) và dùng lại nguyên giá trị. Truy vấn đến hạn và truy vấn chấm lại chỉ lấy giao dịch có `feature_snapshot ? 'rule'`, tức giao dịch được quyết định dưới v7.
> - **Model lỗi ở t=0** ném lỗi (thử lại, nhận lần thứ 5 vào DLQ, không ghi gì). **Chấm lại khi lỗi** áp cho từng mốc: khóa hoãn là `transfer|as_of_ms`, nên lỗi ở mốc 24 giờ không hoãn mốc 168 giờ.
> - **Hồ sơ tự đóng**: một giao dịch ra khỏi hàng chờ khi cờ của nó đã được review, hoặc khi đã có đặc trưng ở mốc 168 giờ. **Không xóa gì**: điểm từng mốc và cờ đã mở là bằng chứng kiểm toán.
> - **Demo nén thời gian**: `GRAPH_DELAYED_MARK_MS` (24 giờ, ví dụ 180000 = 3 phút) và `GRAPH_DELAYED_MARK_168_MS` (168 giờ, ví dụ 1260000 = 21 phút). Bắt buộc 168 giờ lớn hơn 24 giờ; ở production cả hai bị cố định ở giá trị thật. `as_of_hours` không đổi theo đồng hồ nén.
> - **Chi phí truy vấn ở mốc 168 giờ** (đã đo, số liệu ở [ADR-20](../../adr/0020-one-model-three-marks.md)): p95 73 ms ở đồ thị thưa nhưng 2,3 giây ở đồ thị dày (bậc ra trung bình 20), do truy vấn chu trình. Chỉ chạy lại `backend/scripts/measure-mark168.ts` khi đổi truy vấn.
> - **API** `GET /v1/operator/fraud-flags/{id}`: `score`, `topFeatures` (ba lý do, nhãn tiếng Việt), `marks[]` (điểm và mức từng mốc; trạng thái `DONE`, `PENDING`, `CLOSED`, `MISSING`), `caseState`. Không còn `hits`, `ml`, `delayedMl`.
> - **Cơ sở dữ liệu** `1795000037000-AddOneScoreModel`: nguồn `MODEL`, `fraud_flags.ml_mark_hours`, `delayed_risk_scores.score`, hai bất biến BL-223 mới, bộ luật v7. Test: `TC-M10-30`..`38` (migration), `TC-M10-40`..`47` (worker t=0), `TC-M10-50`..`56` (scorer và dịch vụ mốc), `TC-M10-60`..`64` (`one-score-marks.db-spec.ts`).
> - **Seed demo** `backend/scripts/seed-ml-marks.mjs` chuyển 20 triệu từ một tài khoản mới rồi vòng B → C → A để đồ thị có chu trình. Chỉ qua API (sổ cái, outbox, worker), nên tổng sổ cái giữ 0 (`npm run check:invariants` PASS). **Không lùi ngày được**: `transfers` chỉ-ghi-thêm và `created_at` do DB đặt.

## Lịch sử: bộ luật v4–v6 (đã bỏ khỏi mã)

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

Mỗi mốc hiện điểm số và mức của chính nó; không có điểm model dạng xác suất hay phần trăm trên màn hình, và không có văn bản giải thích.

- `/operator/fraud-flags`: cột **Nguồn** (`Model` cho cờ v7; nhãn cũ cho cờ lịch sử); hàng ô lọc theo ngày, nguồn (có `Model`), khoảng tiền, tài khoản hoặc tên và **Mã đồ thị** (chỉ cờ trên giao dịch của cảnh báo đó, query `graph_alert`; mở sẵn khi vào từ link `?graph_alert=<mã>`), áp dụng khi bấm «Lọc». Bốn thẻ đếm ở đầu màn vẫn là số toàn hệ thống.
- **Khóa là kết luận (ML M10):** khóa một tài khoản với lý do `CONFIRMED_FRAUD` (từ bất kỳ màn nào) đóng, trong cùng transaction, mọi cờ đang mở trên giao dịch mà tài khoản đó gửi hoặc nhận thành `CONFIRMED_FRAUD`, người kết luận là nhân viên khóa, mỗi cờ một dòng audit `fraud_flag.review` theo mã chuỗi của giao dịch; khóa lại một tài khoản đã khóa cũng chạy bước này. Lý do khác (`OPERATOR_LOCK`, yêu cầu của khách, ghi chú tự do) không đóng cờ. Cài đặt: `AccountLockHooks` của `accounts`, `FraudLockListener` và `closeOpenFlags` của `risk`.
- `/operator/fraud-flags/:transferId`: một điểm trên 100, khối **Ba lý do chính**, bảng **Điểm theo mốc** (t=0, 1 ngày, 7 ngày; mốc chưa đến hiện «Chưa đến mốc», hồ sơ đã đóng hiện «Hồ sơ đã đóng»), trạng thái hồ sơ; nút khóa tài khoản gửi và nhận (không hiện khi tài khoản không có chủ). Cờ của bộ luật dưới 7 chỉ có một dòng: điểm lúc mở cờ.
- `/operator/graph-alerts`: không có điểm riêng của cảnh báo (điểm cố định theo mẫu đã bỏ khỏi API và giao diện, điểm duy nhất là điểm model). Bảng cờ liên kết có cột **Căn cứ mở cờ** (`Model · 78 điểm`) và cột **Mức**; tab **ML theo mốc** hiện điểm 0–100 của mốc. Panel bên thay form kết luận cũ: link «Cờ của đường dây» (hàng chờ lọc theo mã), nút **Khóa đường dây (n)** và nút **Bỏ qua đường dây** (cả hai có bước xác nhận). Khóa đường dây gửi lần lượt `POST /v1/operator/accounts/{id}/lock` cho mọi tài khoản khách của cảnh báo (kể cả tài khoản đã khóa, để đóng cờ còn mở) với một lý do (mặc định `CONFIRMED_FRAUD`), mỗi tài khoản một dòng audit; khóa hết thì cảnh báo thành `REVIEWED`, tài khoản lỗi được liệt kê. Bỏ qua đường dây ghi `DISMISSED` và máy chủ đóng mọi cờ đang mở trên giao dịch của cảnh báo thành `FALSE_POSITIVE` (cờ đã kết luận giữ nguyên). Mỗi nút đồ thị có `status` (`ACTIVE`, `LOCKED`, `null` với tài khoản hệ thống).
- `/admin/ml-models`: model đang chấm, ngưỡng mở cờ và mức cao, số lần chấm theo mốc.
- `/admin/risk-config`: khối model một điểm (hai ngưỡng, ba mốc); phiên bản mới bắt đầu từ cấu hình đang hiệu lực không có khối `rules`.

## Kiểm thử

`TC-M7-60`..`64` (migration, `ml-shadow-migrations.spec.ts`), `TC-M7-70`..`73` (đọc và kiểm bộ luật), `TC-M7-80`..`85` (dịch vụ chấm điểm: mở cờ, xác nhận, dưới ngưỡng, bóng, hoàn tác, lỗi audit) và `TC-M7-86`..`89`, `TC-M7-98` (chấm lại: từ đặc trưng đã lưu, sau lỗi audit, 5 phút một lần, dừng khi không có model, hoãn tăng dần không chắn giao dịch khác) ở unit; `TC-458-01`..`09` (giao dịch quá thời gian vào hoãn, lô chạy tiếp, gauge, mã timeout, graph-sync bỏ cảnh báo) ở unit, `TC-458-10` ở `alarms.tftest.hcl`; `TC-M7-90`..`97`, `TC-M7-99` ở `backend/test/db/delayed-ml-flag.db-spec.ts` trên PostgreSQL thật (bộ luật v5, cờ có bằng chứng, không trùng cờ luật, CHECK, trigger bất biến vẫn xét cờ luật, down, truy vấn chấm lại); hai kịch bản Playwright `ML M7` ở `frontend/e2e/ml-model-block.spec.ts`.

## Giới hạn

- Dữ liệu holdout là tổng hợp, nên 15 cờ trên 1.000 giao dịch và recall 99,76% không phải số liệu ngoài đời thật.
- Model vẫn gắn cờ khoảng một phần năm `HN_FAMILY_LOOP` (37/162 ở holdout); người vận hành cần review.
- Chưa đo tải worker ở mốc 24 giờ trên AWS.
- Truy vấn chấm lại quét `graph_features` trong cửa sổ 7 ngày mà không có index theo thời gian (5 phút một lần). Danh sách hoãn nằm trong bộ nhớ của từng worker: khởi động lại thì giao dịch đang hoãn được thử ngay ở lượt kế.
