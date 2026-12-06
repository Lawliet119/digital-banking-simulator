# ADR-21: Một điểm duy nhất do model chấm, bỏ sáu luật và hai model cũ

| | |
|---|---|
| Trạng thái | Accepted (techlead chốt thiết kế và phạm vi xóa; chưa đo tải trên AWS, chưa chạy holdout `dbs-ml-v5`) |
| Ngày | 2026-12-05 |
| Người viết | Dev (phiên Techlead) |
| Người duyệt | Techlead |
| Quan hệ | **Thay [ADR-20](0020-one-model-three-marks.md)** (một model ba mốc, t=0 chỉ tham khảo, luật quyết định) và kết thúc [ADR-16](0016-rules-only-scoring.md) (chấm bằng sáu luật). Giữ ba mốc 0, 24 giờ, 168 giờ và vòng đời hồ sơ của ADR-20 |
| Liên quan | [ml/marks-experiment-v4.md](../../ml/marks-experiment-v4.md), [15-delayed-ml-flags](../components/risk/15-delayed-ml-flags.md), [14-ml-graph-m7](../components/risk/14-ml-graph-m7.md), [database-design](../components/_shared/database-design.md) |

## Bối cảnh

Đến bộ luật v6 hệ thống có hai đầu điểm: sáu luật R1–R6 (cộng trọng số, cờ ở t=0) và một model ba mốc (t=0 chỉ tham khảo, mở cờ ở 24 giờ và 168 giờ). Hai thang điểm, hai ngưỡng, hai đường code, và một câu hỏi người vận hành không trả lời được gọn: "cờ này do luật hay do model, điểm nào là điểm thật?". Techlead chốt: **bỏ luật cứng khỏi quyết định; mọi thứ luật từng nhìn trở thành đặc trưng của model; đầu ra duy nhất là điểm của model, chuẩn hóa 0–100; vẫn ba mốc.**

## Quyết định

1. **Một model, một điểm, ba mốc.** `lgbm-v5-20261205-s20261206` (`featureVersion 5`, 28 cột, 211 cây) chấm ở t=0, 24 giờ và 168 giờ. 28 cột = 15 lịch sử + 5 đồ thị + `as_of_hours` + 6 cột thô của luật (`tx_count_10m`, `new_recipients_1h`, `amount_to_median_30d`, `account_age_hours`, `amount_to_balance`, `seconds_since_reverse`) + `reciprocal_transfers_30d`. Sáu cột thô lấy ở t=0 và dùng lại nguyên giá trị ở hai mốc sau; cột đồ thị là `NaN` ở t=0 (chỉ cột được huấn luyện với `missing_type: NaN` mới nhận `NaN`, như ADR-20 mục 5).
2. **Điểm 0–100, tuyến tính từng đoạn theo logit của xác suất** (xác suất cắt ở 1e-9): 1e-9 → 0, ngưỡng mở `T = 0.0031014794324192227` → **50**, ngưỡng cao `0.9999798270803327` → **80**, 1 − 1e-9 → 100. **Cờ mở khi điểm ≥ 50, mức HIGH khi ≥ 80**, cùng một ngưỡng mở cho cả ba mốc. Điểm cờ là phần nguyên, nên `xác suất ≥ T` tương đương `điểm ≥ 50`, không có quy tắc thứ hai phải giữ đồng bộ (`ml/model-score.ts`).
3. **Bộ luật v7** (`mode: 'model_only'`, ngưỡng 50/80, khối `model` có `highThreshold` và ba mốc cùng vai trò `FLAG`) do migration `1795000037000-AddOneScoreModel` chèn. Parser **chỉ đọc v7**; v1–v6 nằm lại trong bảng làm lịch sử và bị từ chối, nên worker không bao giờ chấm bằng chúng. Dòng v7 vẫn mang khối `rules` cũ đã tắt (mọi luật `enabled: false`, `weight: 0`); API ghi phiên bản mới không nhận khối này.
4. **Nguồn cờ `MODEL`** (cột `fraud_flags.ml_mark_hours` = 0, 24 hoặc 168 cho biết mở ở mốc nào). Cờ giữ **điểm và mức của chính mốc đã mở nó** (mốc 24/168: 50–100, không phải điểm của quyết định t=0). Điểm mọi mốc nằm ở `delayed_risk_scores.score`; điểm t=0 là `risk_decisions.rule_score` (tên cột giữ vì dashboard và test đọc, nay là điểm một đầu, không còn là tổng trọng số).
5. **Model lỗi ở t=0 thì giao dịch không được chấm hộ bằng thứ khác**: ném lỗi, thử lại, đến lần nhận thứ 5 vào DLQ, không ghi gì. Lỗi ở mốc 24/168 không hoãn mốc còn lại (khóa hoãn theo `transfer|as_of_ms`, như ADR-20).
6. **Vòng đời hồ sơ giữ nguyên ADR-20**: tự đóng sau mốc 168 giờ hoặc khi operator review; điểm và cờ đã ghi giữ lại làm bằng chứng.
7. **API chi tiết cờ** `GET /v1/operator/fraud-flags/{id}`: `score`, `topFeatures` (tối đa ba lý do, nhãn tiếng Việt, không tên đặc trưng, không giá trị), `marks[]` (điểm và mức từng mốc, trạng thái `DONE | PENDING | CLOSED | MISSING`), `caseState`, `source` có `MODEL`. Không còn `hits`, `ml`, `delayedMl`. Cờ cũ (bộ luật dưới 7) vẫn mở được: `marks` rỗng, điểm là điểm lúc mở cờ.

## Đã xóa và đã giữ

| | |
|---|---|
| **Xóa (mã)** | `rules/` (R1–R6), `ScoringService`, `config/rule-params`, `risk-level`, `risk-rule-error`, `ml/ml-shadow`, `evaluation/`, `scripts/evaluate-rules`, `ml/export-ml-features`, hai cột `rule_v4_score`/`rule_v4_flag` của `export-ml-graph-features`, model `lgbm-v1/v2/v3` cùng golden và `ml/metrics`, đường parse bộ luật v1–v6, các test gắn với chúng |
| **Xóa (vận hành)** | counter `risk_rule_error_total` và `risk_ml_shadow_would_flag_total`, alarm `dbs-dev-risk-rule-error`, widget "Risk: lỗi luật" (alarm còn 19 hiển thị trên dashboard) |
| **Giữ** | mọi migration (không migration nào import mã risk), dữ liệu cũ trong DB (bộ luật 1–6, nguồn cờ `RULES`, `DELAYED_ML_V2`, `DELAYED_ML_V3`, bảng `fraud_rule_hits`); cờ cũ vẫn xem được |

Techlead trả lời "xóa như đề xuất, không cần đọc cờ cũ" về việc đọc lại cờ cũ qua mã chấm điểm cũ; trang chi tiết cờ vẫn trả được cờ cũ vì chỉ đọc cột đã lưu.

## Phương án

| | Mô tả | Đánh giá |
|---|---|---|
| A | Giữ luật quyết định, model tham khảo ở t=0 (ADR-20) | Hai thang điểm, hai đường code, khó giải thích cho operator |
| B | Thêm cột "luật trúng" 0/1 và tổng trọng số làm đặc trưng | Techlead không chọn: biến luật thành đầu vào dưới dạng quyết định thay vì số đo thô |
| C | **Sáu cột số liệu thô, một điểm** | Chọn |

## Hệ quả

- **Cơ sở dữ liệu** (`1795000037000-AddOneScoreModel`): `fraud_flags.source` nhận `MODEL`; `fraud_flags.ml_mark_hours`; `delayed_risk_scores.score`; hai ràng buộc BL-223 đổi: cờ `RULES` và cờ `MODEL` mở ở mốc 0 có điểm của quyết định, cờ `MODEL` mở ở 24/168 giờ có điểm của mốc đó, mức luôn đúng với điểm theo ngưỡng 50/80 (chỉ hai nguồn trễ cũ còn được miễn). `down` từ chối khi đã có cờ `MODEL`, điểm theo mốc, hoặc quyết định và cờ dưới v7.
- **Worker**: một đường chấm (`prepareOneScore`), không còn nhánh luật; `feature_snapshot` giữ `ml` (cột model) và `rule` (bảy cột thô, `NaN` lưu `null`) để chấm lại ở mốc sau.
- **Giao diện**: chi tiết cờ hiện một điểm, ba lý do và một dòng cho mỗi mốc; trang cấu hình hiện khối model (hai ngưỡng, ba mốc) và phiên bản mới bắt đầu không có sáu luật; trang model hiện model đang chấm và số lần chấm. Không thêm văn bản giải thích (quy ước giao diện).
- **Số liệu vận hành**: `risk_decision_total`, `risk_flag_total{RiskLevel}` và `risk_ml_error_total{Reason}` giữ nguyên tên.

## Việc kèm theo sau đánh giá (2026-12-06)

Report đánh giá M10 giữ cả bảy feature và đề xuất các việc nhỏ (BL-467..478). Quyết định và đổi hành vi của các việc đó ghi ở đây.

### Cờ đóng theo khóa: giữ đóng cả hai phía, đánh dấu để lọc (BL-467)

- Khóa tài khoản vì `CONFIRMED_FRAUD` vẫn đóng **mọi** cờ OPEN mà tài khoản đó gửi **hoặc nhận**, mọi thời điểm. Techlead chốt 2026-12-06: giữ hành vi này, không đổi thành "chỉ phía gửi".
- Lý do: cột `fraud_flags.closed_by_action` cho biết cờ nào đóng theo khóa (`ACCOUNT_LOCK`) hay theo bỏ qua đường dây (`RING_DISMISS`), tách khỏi cờ review tay (`REVIEW`). Nhãn phía nhận có thể sai (tài khoản nhận ủng hộ, người gửi lương thiện), nhưng lọc được khi huấn luyện lại.
- Câu lọc nhãn cho lượt huấn luyện lại dùng nhãn review (chưa có script xuất nhãn từ DB, BL-465 và memory "huấn luyện lại tự động" còn hoãn):

```sql
SELECT f.transfer_id, f.review_status = 'CONFIRMED_FRAUD' AS label
  FROM fraud_flags f
 WHERE f.review_status <> 'OPEN'
   AND f.closed_by_action = 'REVIEW';   -- bỏ ACCOUNT_LOCK, RING_DISMISS và NULL (đóng trước cột này)
```

### Khóa đường dây: xem trước và bỏ chọn (BL-469)

- Form "Khóa đường dây" đọc `GET /v1/operator/graph-alerts/{id}/lock-preview`: mỗi tài khoản có ô chọn, số cờ phía gửi và phía nhận, nhãn "Quỹ" cho tài khoản nhận ủng hộ. Mặc định chọn mọi tài khoản trừ quỹ. Tổng "Cờ sẽ đóng" là hợp tập cờ của các tài khoản đã chọn (cờ giữa hai tài khoản đã chọn đếm một lần).
- Preview và lệnh khóa dùng chung một điều kiện SQL (`openFlagsOfAccountsWhere`), nên số xem trước đúng bằng số cờ lệnh khóa đóng (db-spec TC-M10-P2-01 kiểm cả hai).
- Chỉ các tài khoản đã chọn được khóa; alert sang REVIEWED khi mọi tài khoản đã chọn khóa xong. Tài khoản bỏ chọn giữ ACTIVE và cờ của nó (trừ cờ chung với tài khoản đã khóa) giữ OPEN.

### Lý do khóa chọn từ danh sách, guard theo lý do (BL-472)

- Form khóa (trang tài khoản, trang cờ, khóa đường dây) chọn một trong năm mã, cộng ghi chú tùy chọn. Trang cờ và khóa đường dây mở sẵn `CONFIRMED_FRAUD`; trang tài khoản bắt chọn. Khóa đường dây với mã khác `CONFIRMED_FRAUD` không đóng cờ (`FraudLockListener` chỉ chạy với mã này), nên "Cờ sẽ đóng" hiện 0.
- Mã lưu ở `accounts.lock_reason` (migration `1795000039000`). `SuspendedCustomerGuard` chỉ chặn cả app khi tài khoản `LOCKED` có mã điều tra (`CONFIRMED_FRAUD`, `SUSPICIOUS_ACTIVITY`, `COMPLIANCE_HOLD`) hoặc chưa có mã (khóa cũ). Vẫn một câu `EXISTS`, không cache.
- Đổi hành vi so với M10: khóa vì `CUSTOMER_REQUEST` hoặc `OPERATOR_LOCK` (kể cả chữ tự do cũ) không còn đưa khách vào màn tạm khóa; tài khoản đó vẫn `LOCKED`, các route tiền vẫn từ chối nó. 403 vẫn là `ACCOUNT_SUSPENDED`, không nêu mã (BR-13).

### Khách bị khóa vẫn xem được tiền của mình, chỉ đọc (BL-473)

- `SuspendedCustomerGuard` cho qua bốn route đọc theo danh sách cho phép `SUSPENDED_READ_ROUTES` (method + mẫu route): `GET /v1/accounts`, `GET /v1/accounts/{id}`, `GET /v1/accounts/{id}/transactions`, `GET /v1/notifications`. Route mới thêm sau mặc định bị chặn. Mọi lệnh ghi vẫn 403.
- `GET /v1/customers/me` cố ý vẫn bị chặn: mọi trang khách hỏi nó trước (`CustomerGate`), nên app vẫn hiện màn tạm khóa ở mọi URL.
- Màn tạm khóa giữ hộp thoại, thêm danh sách tài khoản và số dư chỉ đọc (không link, không nút chuyển).
- db-spec TC-M10-P4-01 duyệt mọi thao tác khách trong `openapi.json`: route mở trả 200, route khác 403 `ACCOUNT_SUSPENDED`.

### Mở khóa đường dây, mở lại cờ đóng theo khóa (BL-474)

- Alert `REVIEWED` có nút "Mở khóa đường dây": giao diện mở từng tài khoản đang `LOCKED` bằng `/unlock` (`OPERATOR_UNLOCK`), chỉ khi mọi lệnh mở thành công mới gọi `POST /v1/operator/graph-alerts/{id}/reopen`.
- Reopen ghi thêm dòng `REOPENED` (thế hệ kế tiếp của `graph_alert_reviews`, bảng vẫn chỉ-thêm), alert đọc lại là OPEN và có thể kết luận lần nữa.
- Cờ mở lại: `closed_by_action = ACCOUNT_LOCK`, chạm một tài khoản của alert, và không phía nào còn `LOCKED` vì gian lận. Cờ `REVIEW` và `RING_DISMISS` không bị đụng. Audit `fraud_flag.reopen` từng cờ, `graph_alert.reopen` cho alert.
- Gần đúng đã chấp nhận: "cờ đóng bởi lệnh khóa đó" được tính là mọi cờ `ACCOUNT_LOCK` chạm tài khoản của alert. Một cờ do lệnh khóa gian lận cũ, không liên quan, trên cùng tài khoản (đã mở khóa) cũng được mở lại. Muốn chính xác cần ghi mã lệnh khóa lên cờ.

## Rủi ro và điều chưa đo

- **Hạt giống được chọn sau khi đã thấy kết quả** validation và kiểm khái quát (HN_FAMILY_LOOP trung bình thấp nhất trong ba hạt; hạt gốc 20261205 trượt G-24 ở 97 so với trần 95). Hai bộ này không còn là phép đo khách quan cho riêng model này. **Holdout `dbs-ml-v5` đã chạy đúng một lần (2026-12-06, [kết quả](../../ml/marks-experiment-v4.md))**: ba cổng đạt (mốc 0: 14,54 cờ/1.000, recall 1,0000; mốc 24: 14,81 cờ/1.000; mốc 168: 15,90 cờ/1.000), nhưng `HN_FAMILY_LOOP` vẫn bị cờ 44/162 ở mốc 24. Mọi con số "cờ trên 1.000 giao dịch" và recall của model này là số trên dữ liệu tổng hợp, không chứng minh giá trị ngoài đời thật.
- **Phần "tốt hơn v4b" chủ yếu do ngưỡng và hạt giống**: cột `reciprocal_transfers_30d` chiếm gain 0,001–0,003%. Cột này nhắm vào một hard negative đã biết của bộ dữ liệu tổng hợp.
- **Chưa đo tải trên AWS** với thiết kế một điểm (AWS đã hủy sạch 2026-12-05). Các vấn đề đã đo ở M9 vẫn còn nguyên và không do ADR này sinh ra: chấm lại theo mốc không chạy dưới tải (graph-sync kẹt khóa advisory, Neo4j bão hòa), truy vấn chu trình Neo4j ở đồ thị dày (mục "Rủi ro" của ADR-20, [báo cáo 10](../components/load-tests/10-ket-qua-m9-2026-12-05.md)). Kịch bản chờ chạy: [load-scenarios-v2](../plans/2026-12-05-load-scenarios-v2.md).
- **Chưa chạy e2e Playwright** của giao diện mới (cần cả stack); đã chạy kiểm kiểu, lint, 140 test đơn vị giao diện và các db-spec của API.
- **Model lỗi ở t=0 làm giao dịch quay vòng tới DLQ** thay vì rơi về một điểm dự phòng. Đây là lựa chọn có chủ ý (không có thứ chấm hộ), nhưng một model hỏng đưa mọi giao dịch vào DLQ; alarm `dbs-dev-risk-dlq-not-empty` và `risk_ml_error_total` báo sớm.
- **Hai script Python trong `ml/`** (huấn luyện, đánh giá) vẫn đọc bảng xuất trước thay đổi này, còn cột `rule_v4_*`; chưa sửa logic (ghi chú đầu `ml/README.md`). Bảng xuất mới không có hai cột đó.
