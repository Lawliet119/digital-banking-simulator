# ADR-20: Một model chấm lại ở ba mốc (t=0, 1 ngày, 7 ngày)

| | |
|---|---|
| Trạng thái | **Superseded by [ADR-21](0021-one-score.md)** (quyết định: **GO** cho thiết kế một model ba mốc; t=0 chỉ tham khảo, luật quyết định; phần ba mốc và vòng đời hồ sơ vẫn giữ) |
| Ngày | 2026-12-05 |
| Người viết | Dev (phiên Techlead) |
| Người duyệt | Techlead |
| Quan hệ | Thay hai model của [ADR-19](0019-ml-risk-scoring.md) và cờ ML sau giao dịch của bộ luật v5 bằng một model; sáu luật R1–R6 giữ nguyên |
| Liên quan | [ml/marks-experiment.md](../../ml/marks-experiment.md), [ml/one-model-experiment.md](../../ml/one-model-experiment.md), [15-delayed-ml-flags](../components/risk/15-delayed-ml-flags.md), [14-ml-graph-m7](../components/risk/14-ml-graph-m7.md) |

## Bối cảnh

Đến bộ luật v5 hệ thống có **hai model**: `lgbm-v1-20261202` (15 đặc trưng lịch sử, chạy bóng ở t=0) và `lgbm-v2-20261203` (thêm 5 đặc trưng đồ thị, mở cờ ở 24 giờ). Hai model có hai thang điểm khác nhau, hai ngưỡng khác nhau và hai đường code trong worker. Techlead muốn một câu chuyện đơn giản hơn: **một model**, chấm lại giao dịch ở các mốc cố định, mỗi mốc tính lại đặc trưng.

Hai thí nghiệm có đăng ký trước (pre-registration) đã chạy để trả lời câu hỏi đó.

## Thí nghiệm M8: một model cho hai mốc (t=0 và 24 giờ): **NO-GO**

Một model `featureVersion` có `as_of_hours` huấn luyện chung cho t=0 và 24 giờ, đo trên holdout `dbs-ml-v3`. Kết quả không đạt cổng đã đăng ký, nên giữ hai model (hồ sơ: [ml/one-model-experiment.md](../../ml/one-model-experiment.md), PR #308). M8 không bị xóa: nó là lý do M9 đổi cách đặt vấn đề.

## Thí nghiệm M9: một model, ba mốc: **GO**

Model `lgbm-v3-20261204`: 21 đặc trưng (15 lịch sử, 5 đồ thị, `as_of_hours`), 202 cây. Ở mỗi mốc 0, 24 và 168 giờ, đặc trưng được tính lại (kể cả đồ thị, cửa sổ 7 ngày giữ nguyên) rồi chấm lại. Ngưỡng chọn trên tập train **trước** khi holdout `dbs-ml-v4` chạy; holdout chạy đúng một lần và đã khóa.

| Mốc | Ngưỡng | Cờ / 1.000 | Recall | Precision | Vai trò |
|---|---:|---:|---:|---:|---|
| t=0 | 0,0016464291365832246 | 20,23 | 99,91% | 49,22% | **tham khảo** (vượt trần 20 cờ / 1.000) |
| 24 giờ | 0,014607583145735136 | 15,14 | 99,84% | 66,41% | **mở cờ** |
| 168 giờ (gộp với 24 giờ) | 0,014607583145735136 | 16,06 | 99,97% | 66,59% | **mở cờ** |

Ở t=0 recall hơn luật +60,9 điểm [53,1; 67,8], nhưng số cờ 20,23 vượt trần 20 của cổng. Theo đăng ký trước, khi không đạt cổng t=0 thì luật quyết định và model chỉ tham khảo; điều này **không** làm trượt GO của hai mốc sau.

## Quyết định

1. **Một khối `model` trong bộ luật v6** thay cho `ml` và `delayedMl`: `modelId` và đúng ba mốc `[{hours: 0, threshold, role: 'ADVISORY'}, {hours: 24, …, 'FLAG'}, {hours: 168, …, 'FLAG'}]`. Bộ luật không được có cả `model` lẫn `ml`/`delayedMl` (sẽ chấm một giao dịch hai lần). Bộ luật v1–v5 vẫn đọc được: lịch sử cờ và điểm cũ không đổi.
2. **t=0 chỉ tham khảo.** Điểm t=0 được ghi cạnh quyết định của luật, không bao giờ mở cờ. Parser từ chối bộ luật cho mốc 0 vai trò `FLAG` hoặc cho mốc sau vai trò `ADVISORY`, nên một phiên bản cấu hình không thể làm model mở cờ ở t=0 do nhầm.
3. **Mốc 24 giờ và 168 giờ được mở cờ** nếu giao dịch chưa có cờ; nếu đã có (của luật hoặc của mốc trước) thì chỉ ghi `CONFIRMED`. Cờ mới có `source = 'DELAYED_ML_V3'`, điểm bằng `rule_score` của quyết định (bất biến `score = rule_score` giữ nguyên), mức `MEDIUM`, không có luật trúng.
4. **Vòng đời hồ sơ** (quyết định của Techlead): hồ sơ theo dõi **tự đóng sau mốc 7 ngày**, hoặc sớm hơn khi operator review cờ. Khi đóng, giao dịch **ra khỏi hàng chờ chấm lại**; **điểm từng mốc và cờ đã mở được giữ**, vì là bằng chứng kiểm toán. Cài đặt: không có bảng hồ sơ riêng; trạng thái hồ sơ **suy ra từ dữ liệu sẵn có** (xem "Phương án" bên dưới). Worker chỉ chấm giao dịch được quyết định dưới một bộ luật có khối `model` (không chấm lại lịch sử của bộ luật 4 và 5 khi bật bộ luật 6).
5. **Giá trị trống ở t=0.** 5 cột đồ thị là `NaN` ở t=0. Bộ duyệt cây TypeScript xử lý `missing_type` `None`, `Zero`, `NaN` và `default_left` đúng như `LightGBM::Tree::NumericalDecision`, khớp LightGBM 4.7 đến 1e-12 trên 200 dòng vàng (86 dòng có NaN). **NaN chỉ hợp lệ ở cột mà model được huấn luyện với `missing_type: NaN`**; mọi cột khác vẫn từ chối NaN như trước. Một cột chỉ được một `missing_type` trong toàn model.
6. **`as_of_hours` là mốc danh nghĩa** (0, 24 hoặc 168), kể cả khi demo nén thời gian: đặc trưng không đổi theo đồng hồ nén. Thời lượng thực của mốc nén được bằng biến môi trường (`GRAPH_DELAYED_MARK_MS` cho 24 giờ, `GRAPH_DELAYED_MARK_168_MS` cho 168 giờ; ví dụ 3 phút và 21 phút). Cả hai bị cố định ở giá trị thật trên production.
7. **Snapshot lịch sử luôn được ghi.** 15 đặc trưng lịch sử là đầu vào của mọi mốc sau, nên được ghi vào `feature_snapshot` bất kể khối `ml` có mặt hay model t=0 có lỗi. Phụ thuộc ngầm "mốc 24 giờ cần khối `ml`" (mục 7 của [15-delayed-ml-flags](../components/risk/15-delayed-ml-flags.md)) không còn.

## Phương án

| | Mô tả | Đánh giá |
|---|---|---|
| A | Giữ hai model (v1 ở t=0, v2 ở 24 giờ) | Đã chạy tốt, nhưng hai thang điểm và hai đường code; không có mốc 7 ngày |
| B | Một model cho t=0 và 24 giờ (M8) | **NO-GO** trên holdout |
| C | **Một model ba mốc** (M9) | **GO**, chọn |

Về hồ sơ: phương án thêm bảng `risk_cases` (một dòng mỗi giao dịch đang theo dõi, đóng tự động) bị **không chọn ở bước này**. Lý do: trạng thái hồ sơ suy ra được từ hai nguồn sẵn có: `fraud_flags.review_status` (đã review) và `delayed_risk_scores.mark_hours = 168` (đã chấm xong mốc 7 ngày). API chi tiết cờ trả `caseState` (`OPEN`, `CLOSED_REVIEWED`, `CLOSED_AFTER_7_DAYS`) và cho mỗi mốc một trong `DONE`, `PENDING`, `CLOSED`, `MISSING`. Tuổi giao dịch **không** là nguồn: vai trò API không biết độ dài mốc nén của worker. Một bảng mới sẽ lặp lại hai nguồn đó và thêm một chỗ có thể lệch.

Hệ quả cần biết: hồ sơ chỉ có màn chi tiết khi giao dịch **đã có cờ** (của luật ở t=0, hoặc của model ở 1 hay 7 ngày). Giao dịch chưa bao giờ có cờ vẫn có điểm từng mốc ở `delayed_risk_scores` nhưng không có trang để xem. Nếu sau này cần danh sách hồ sơ cho operator thì thêm màn hình truy vấn trên các nguồn đó; chỉ khi truy vấn không đủ nhanh mới cần bảng.

## Hệ quả

- **Cơ sở dữ liệu** (`1795000035000-AddRuleSetMarkModel`): `fraud_flags.source` nhận `DELAYED_ML_V3` với cùng bằng chứng như `DELAYED_ML_V2`; `delayed_risk_scores.mark_hours` (24 hoặc 168; dòng cũ mặc định 24); bộ luật v6. Hai trigger bất biến của BL-223 đã chỉ xét cờ `RULES` nên không đổi. `down` từ chối khi đã có cờ `DELAYED_ML_V3`, kết quả mốc 168, hoặc quyết định và cờ dưới bộ luật 6.
- **Worker** (`DelayedGraphScoringService`): lặp qua các mốc của bộ luật; mỗi mốc có đặc trưng đồ thị tại `t + mốc`, dòng kết quả và cơ chế chấm lại riêng (khóa hoãn `transfer|as_of_ms`, nên lỗi ở mốc 24 giờ không hoãn mốc 168 giờ của cùng giao dịch). Giao dịch có cờ đã review bị loại khỏi truy vấn đến hạn và truy vấn chấm lại.
- **API** (`GET /v1/operator/fraud-flags/{id}`): thêm `marks[]`, trả **mọi mốc** với điểm, ngưỡng của chính mốc, vai trò và trạng thái. `delayedMl` (một dòng, mới nhất) giữ nguyên cho các cờ chấm bằng bộ luật cũ.
- **Giao diện**: bảng "Các lần đánh giá" có dòng luật t=0, model t=0 (tham khảo), 1 ngày, 7 ngày; mốc chưa đến hiện "Chưa đến mốc", hồ sơ đã đóng hiện "Hồ sơ đã đóng"; trang cấu hình bộ luật hiện ba mốc với ngưỡng và vai trò.
- **Hai model cũ** (`lgbm-v1`, `lgbm-v2`) vẫn nằm trong thư mục model và danh mục: cờ và điểm lịch sử tham chiếu chúng.

## Rủi ro và điều chưa đo

- **Truy vấn Neo4j ở mốc 168 giờ** đã đo cục bộ (2026-12-05, `backend/scripts/measure-mark168.ts`, Neo4j 5.26 một nút, heap 1 GB, từng giao dịch một truy vấn như worker):

  | Đồ thị tổng hợp | Mốc 24 giờ p95 | Mốc 168 giờ p95 | Ghi chú |
  |---|---:|---:|---|
  | 100.000 cạnh, 20.000 tài khoản | 59 ms | 59 ms | |
  | 300.000 cạnh, 50.000 tài khoản (bậc ra trung bình 6) | 62 ms | 73 ms | |
  | 200.000 cạnh, 10.000 tài khoản (bậc ra trung bình 20) | 104 ms | **2.312 ms** (p50 1.342 ms, max 2.709 ms) | 26/40 mẫu có chu trình |
  | 300.000 cạnh, 3.000 tài khoản (bậc ra trung bình 100) | | | Neo4j hết bộ nhớ giao dịch (716 MB) ở lần chạy đầu |

  Nguyên nhân ở đồ thị dày là truy vấn chu trình `(r)-[:SENT*1..5]->(s)`: Neo4j dựng cả đường đi rồi mới lọc theo thứ tự thời gian, nên số đường đi bùng nổ khi cửa sổ là 7 ngày (truy vấn tiếp cận `*1..3` chỉ mất p50 23 ms). Viết lại thành từng bước hop cho cùng kết quả và p50 giảm 815 → 57 ms, nhưng ca không có chu trình vẫn phải dò đủ 5 bước (khoảng 1 giây), vì đó là chi phí của chính định nghĩa đặc trưng. **Truy vấn không bị đổi** trong thay đổi này: nó được đối chiếu với bộ tham chiếu trong bộ nhớ (G2) và một thay đổi ngữ nghĩa cần phiên có người trông. Hệ quả: ở đồ thị dày worker chấm mốc 168 giờ ở tốc độ khoảng một giao dịch mỗi giây rưỡi, nên lần đo tải cuối trên AWS phải theo dõi độ trễ chấm lại của mốc 168 giờ, và hướng sửa là viết lại chu trình theo từng hop (đã thử, cùng kết quả) cộng giới hạn thời gian mỗi truy vấn.
- **Chấm lại theo mốc không chạy dưới tải (đo trên AWS 2026-12-04/05, [báo cáo 10](../components/load-tests/10-ket-qua-m9-2026-12-05.md) §4.2):**
  - Ở `baseline` 12 → 120 RPS, lần chấm lại cuối cùng là của 22 giao dịch có trước tải: `graph_features` dừng ở 22 dòng, không có dòng mốc 168 giờ, không có cờ `DELAYED_ML_V3`.
  - graph-sync kẹt vì khóa advisory `graph_alerts` cộng `NOT EXISTS` không có index: `55P03`, hàng `graph-events` tồn hơn 100.000 tin.
  - Task worker + Neo4j (2 vCPU) bão hòa từ 12 RPS.
  - Sau khi nạp lại đồ thị (≈ 102.000 cạnh), một lõi bận suốt mà không ra kết quả, khớp với truy vấn chu trình ở trên.
  - Đường tiền không bị ảnh hưởng (p95 45 ms ở 120 RPS).
  - Thiết kế ba mốc **chưa được chứng minh ở tải 120 RPS**, cho tới khi xong [BL-457](../BACKLOG.md) (graph-sync), [BL-458](../BACKLOG.md) (timeout Neo4j, truy vấn trên cạnh gộp, metric tồn hạn) và có một lần đo lại.
- **Mốc 168 giờ chưa chạy thật trên production**: toàn bộ kết quả mốc 168 giờ là từ holdout ngoại tuyến cộng với mốc nén trên AWS dev. Mỗi bước nén thời gian chỉ đổi thời lượng chờ, không đổi `as_of_hours`.
- **Cờ muộn** (mốc 7 ngày) mở sau khi tiền đã chuyển đi 7 ngày; cờ không chặn hay hoàn tác giao dịch, chỉ đưa vào hàng chờ review.
