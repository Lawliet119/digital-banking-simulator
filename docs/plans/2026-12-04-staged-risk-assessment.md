# Đề xuất: đánh giá rủi ro theo giai đoạn

Ngày: 2026-12-04. Trạng thái: **đã thực hiện một phần bằng [ADR-20](../adr/0020-one-model-three-marks.md) (2026-12-05)**: một model ba mốc, bộ luật v6, `caseState` suy ra từ dữ liệu sẵn có, không thêm bảng `risk_cases`. Phần còn lại giữ làm đề xuất. Phạm vi: lớp rủi ro (`backend/src/modules/risk`), màn hàng chờ của nhân viên, ADR-19.

## 1. Vấn đề

Đã kiểm trên bản local (nhánh `demo/local`, Rule Set v5):

1. **Cột ML ở hàng chờ hiện điểm của model t=0 (`lgbm-v1`) cho mọi dòng.** Dòng cờ `DELAYED_ML_V2` cũng hiện điểm này. API đọc `risk_decisions.ml_probability` và ngưỡng `config.ml.threshold` = 0,0054 (`graph-alerts-http.service.ts` dòng 388–389). Điểm của model t+24h (`lgbm-v2`) đã nằm sẵn trong `fraud_flags.ml_probability` và `delayed_risk_scores`, nhưng không hiện.
   - Hệ quả: dòng "Hồ Bích Ngọc → Ngô Trung Kiên" hiện **25% ▲** in đậm. Model v1 không có quyền mở cờ; cờ do v2 mở với điểm 0,206, ngưỡng 0,105.
2. **Hiện điểm dạng % trái ADR-19.** Mục "Cần hiểu" số 3 nói không dùng `probability` như khả năng gian lận ở bất kỳ màn hình nào. Lý do: train với `scale_pos_weight` ≈ 99, không hiệu chỉnh.
3. **Hai model phụ thuộc ngầm.** Bản chụp 15 đặc trưng chỉ được ghi khi bộ luật có khối `ml` (`risk-scoring.consumer.ts` dòng 117–123). Lớp t+24h đọc lại đúng bản chụp đó (`delayed-graph-scoring.service.ts`, `FIND_RETRY_TRANSFERS_SQL` đòi `jsonb_typeof(feature_snapshot->'ml') = 'object'`). Tắt v1 thì giao dịch mới không còn gì cho v2 chấm.
4. **Tài liệu lệch.**
   - `docs/components/risk/14-ml-graph-m7.md`, bảng "Thành phần kỹ thuật", còn ghi `delayedMl` là `shadow: true`.
   - ADR-19 có tiêu đề NO-GO và nói phải có ADR mới khi cho model góp vào cờ. Việc v2 mở cờ thật lại chỉ nằm trong một mục bổ sung.
5. **Mốc quan sát không nằm trong bộ luật.** v2 được train ở mốc 24 giờ, nhưng mốc chạy thật lấy từ env `GRAPH_DELAYED_MARK_MS` (local đặt 3 phút). Bộ luật không ghi model này được train cho mốc nào.

## 2. Nguyên tắc

Tách hai thứ hay bị gộp làm một:

| | Lần đánh giá | Cảnh báo / hồ sơ |
|---|---|---|
| Là gì | Một lần chấm ở một mốc: model hoặc bộ luật, ngưỡng, bản chụp đặc trưng, kết quả | Việc nhân viên phải xử lý |
| Đổi được không | **Không bao giờ.** Thông tin mới tạo một lần đánh giá mới | Có: OPEN → kết luận → đóng |
| Gắn với | Một giao dịch, ở một mốc thời gian | Một giao dịch (cờ) hoặc một tài khoản, mạng lưới (hồ sơ) |
| Ai đóng | Không áp dụng | Con người, có ghi chú và audit |

Cách này trả lời câu hỏi "điểm cập nhật liên tục hay chốt cuối":

- **Điểm của giao dịch chốt tại mỗi mốc**, để giải thích và kiểm toán được: lúc ra quyết định hệ thống đã thấy gì.
- **Rủi ro của tài khoản và mạng lưới cập nhật liên tục** theo cửa sổ thời gian. Đây là phần "cần thời gian quan sát" của rửa tiền.
- **Không có "điểm cuối".** Hồ sơ đóng khi nhân viên kết luận, không phải khi điểm ngừng thay đổi.

Đối chiếu ngành (nguồn ở §9, phần lớn là tài liệu nhà cung cấp):

- Chấm tức thời và giám sát sau giao dịch thường tách lớp.
- Hồ sơ hành vi của khách được cập nhật theo từng sự kiện, kiểu Featurespace.
- Điểm gắn với quyết định thanh toán không bị sửa về sau. Kết quả về sau thành nhãn để model học lại (Stripe).

Lần trước mình nói "ngành không chấm lại liên tục" là quá tay. Câu đúng hẹp hơn: **điểm lúc quyết định giữ nguyên, hồ sơ của thực thể thì cập nhật liên tục.**

## 3. Hiện trạng so với nguyên tắc

| Thành phần | Có sẵn | Đúng nguyên tắc chưa |
|---|---|---|
| `risk_decisions` (PK `transfer_id`) | Lần đánh giá t=0: điểm luật, bản chụp, điểm v1 | Đúng, nhưng chỉ chứa một model ML |
| `delayed_risk_scores` (PK `transfer_id, as_of_ms, model_id`) | Lần đánh giá t+24h, chỉ thêm | Đúng: nhiều mốc, nhiều model |
| `fraud_flags` (PK `transfer_id`) | Cờ cho giao dịch, `source` RULES hoặc `DELAYED_ML_V2`, 3 trigger, bất biến `score = rule_score` | Đúng vai cảnh báo |
| `graph_alerts` + `graph_alert_reviews` | Cảnh báo mạng lưới, nhiều tài khoản; review chỉ thêm | Gần với hồ sơ, nhưng không nối với cờ |
| Màn hàng chờ | Một cột ML cho mọi dòng | **Sai**: lẫn hai lần đánh giá |

Phần dữ liệu đã gần đúng, phần đọc và hiển thị thì sai. Vì vậy giai đoạn A không cần đổi schema.

## 4. Kiến trúc đích

```mermaid
flowchart LR
  T[Giao dịch] --> R0[Đánh giá t=0<br/>luật quyết định<br/>ML v1 tham khảo]
  R0 -->|vượt ngưỡng luật| F[Cờ giao dịch<br/>fraud_flags]
  T --> G[Đồ thị Neo4j]
  G --> R24[Đánh giá t+24h<br/>ML v2 quyết định]
  R24 -->|vượt ngưỡng, chưa có cờ| F
  G --> GA[Cảnh báo mạng lưới<br/>graph_alerts]
  F --> C[Hồ sơ theo tài khoản<br/>giai đoạn C]
  GA --> C
  AR[Rủi ro tài khoản<br/>cửa sổ trượt] --> C
  C -->|nhân viên kết luận| X[Đóng]
```

## 5. Các giai đoạn

### A. Sửa phía đọc và hiển thị (không đổi schema)

Mục tiêu: màn hình nói đúng điều dữ liệu nói.

- **API danh sách và chi tiết cờ** trả thêm `assessments[]`, ghép từ `risk_decisions` và `delayed_risk_scores`. Mỗi phần tử có:
  - `stage`: `T0` hoặc `T24H`;
  - `at`: thời điểm chấm;
  - `kind`: `RULES` hoặc `ML`;
  - `role`: `DECIDING` hoặc `ADVISORY`;
  - `modelId` hoặc `ruleSetVersion`;
  - `threshold` và `aboveThreshold`;
  - `topFeatures` nếu có.

  Ngưỡng t=0 lấy từ bộ luật của chính quyết định (`risk_decisions.rule_set_version`), không lấy bộ luật hiện hành.
- **Hàng chờ:** thay cột ML bằng cột "Lần đánh giá mở cờ".
  - Cờ luật: "Luật t=0 · 110 điểm".
  - Cờ ML: "ML t+24h · vượt ngưỡng".
  - Không hiện %.
  - Điểm v1 không lên hàng chờ.
- **Chi tiết cờ:** dòng thời gian các lần đánh giá theo thứ tự thời gian. Mỗi lần có model, ngưỡng, vượt hay dưới ngưỡng, và lý do (top features). v1 gắn nhãn "tham khảo, không quyết định".
- **Tài liệu:** sửa bảng ở `14-ml-graph-m7.md` và mục giao diện ở `15-delayed-ml-flags.md`. Ghi rõ phụ thuộc bản chụp v1 → v2.
- **Kiểm thử:**
  - test DB cho truy vấn ghép;
  - test OpenAPI;
  - test giao diện: không còn ký tự `%` trong cột;
  - chạy thủ công trên bản local với chuỗi gom tiền đã seed.

Xong khi: dòng "→ Ngô Trung Kiên" hiện "ML t+24h · vượt ngưỡng", và chi tiết thấy cả lần t=0 (tham khảo) lẫn lần t+24h.

### B. Tách phụ thuộc và chính thức hóa

Mục tiêu: hai lớp độc lập, quy tắc nằm trong ADR chứ không trong mục bổ sung.

- **Luôn ghi bản chụp đặc trưng** khi `ml` hoặc `delayedMl` bật. Tính đặc trưng tách khỏi chấm v1: chỉ cần một trong hai khối bật là ghi `feature_snapshot.ml`.
  - Test: tắt `ml`, bật `delayedMl`, giao dịch vẫn được chấm ở t+24h.
- **Mốc quan sát vào bộ luật:** `delayedMl.asOfHours: 24` là mốc model được train.
  - Env `GRAPH_DELAYED_MARK_MS` chỉ còn để nén thời gian khi demo.
  - Khi env khác mốc của bộ luật, worker ghi log cảnh báo lúc khởi động.
  - Đổi bộ luật cần migration Rule Set v6, theo cách các bản trước.
- **ADR-20 "Đánh giá rủi ro theo giai đoạn"**, thay mục bổ sung của ADR-19:
  - Mỗi mốc có vai trò: t=0 luật quyết định, ML v1 tham khảo; t+24h ML v2 quyết định, chỉ mở cờ MEDIUM.
  - Lần đánh giá không bao giờ bị sửa.
  - Mốc sau không hạ, không đóng cờ của mốc trước. Điểm thấp ở t+24h chỉ là bằng chứng cho nhân viên.
  - Giữ bất biến `fraud_flags.score = rule_score` và 3 trigger hiện có.
  - Hiển thị: không %.

Xong khi: ADR-20 merge, test tắt v1 đạt, worker báo lệch mốc.

### C. Giám sát theo tài khoản và hồ sơ

Mục tiêu: phần "cập nhật liên tục" đặt đúng chỗ, ở mức tài khoản.

- **Giữ nguyên `fraud_flags` và `graph_alerts`**, cùng PK, CHECK `source_evidence`, 3 trigger và bất biến điểm. Thêm lớp hồ sơ bên trên, không thiết kế lại cờ.
- **Bảng mới:**
  - `risk_cases`: `id`, `subject_account_id`, `status` (OPEN, ESCALATED, CLOSED), `opened_at`, `closed_at`, `closed_by`, `outcome`, `note`.
  - `risk_case_evidence` (chỉ thêm): `case_id`, `kind` (FLAG, GRAPH_ALERT, ACCOUNT_ASSESSMENT), `ref`, `added_at`.
  - Một tài khoản có tối đa một hồ sơ OPEN.
- **Rủi ro tài khoản:** bảng chỉ thêm `account_risk_assessments`: `account_id`, `as_of`, `method_version`, `score`, `threshold`, `inputs`.
  - Bản đầu tính bằng quy tắc trên cửa sổ trượt 7 ngày: số cờ, số cảnh báo đồ thị, số người gửi mới, tỉ lệ tiền vào rồi ra ngay.
  - Tính lại khi có cờ hoặc cảnh báo mới, và mỗi ngày.
  - Dùng ML ở mức tài khoản thì cần nhãn mức tài khoản, để sau.
- **Gom bằng chứng:** cờ mới hoặc cảnh báo đồ thị chạm tài khoản đang có hồ sơ OPEN thì gắn vào hồ sơ đó, không mở hồ sơ thứ hai. Ví dụ: Đinh Thùy Dung có 1 cảnh báo gom tiền và 5 cờ ML t+24h, gom thành 1 hồ sơ.
- **Đóng hồ sơ:** nhân viên kết luận trên hồ sơ. Kết luận ghi xuống từng cờ qua đường review hiện có, có audit. Cờ vẫn xem và review riêng được.
- **Điều kiện trước:** sửa truy vấn chu trình Neo4j (kế hoạch 5 bước đã nêu). Giai đoạn C chạy truy vấn đồ thị thường xuyên hơn, và quét toàn bộ lịch sử thì không chịu tải được.

Xong khi: chuỗi gom tiền và vòng tiền trong dữ liệu seed mỗi chuỗi ra đúng 1 hồ sơ. Đóng hồ sơ ghi review cho mọi cờ trong đó. Ledger không đổi.

### D. Thử nghiệm một model (việc nghiên cứu, có tiêu chí GO/NO-GO)

Câu hỏi: một model có thay được hai model không?

- **Cách train:**
  - Xuất đặc trưng ở nhiều mốc cho mỗi giao dịch (0, 1, 6, 24 giờ; script đã hỗ trợ `--as-of-hours`).
  - Thêm `observation_age_hours`.
  - Thêm cờ "đã quan sát" cho từng đặc trưng đồ thị, để model phân biệt "chưa thấy vòng" với "không có vòng".
- **Ngưỡng riêng cho từng mốc**, vì phân phối điểm ở mỗi mốc khác nhau.
- **Holdout mới.** Holdout v3 đã dùng cho v2, không dùng lại.
- **GO khi cùng lúc đạt cả ba:**
  - ở t=0: qua cổng số cờ/1.000 mà v1 đã trượt;
  - ở t+24h: recall và precision không kém v2;
  - `HN_FAMILY_LOOP`: báo nhầm không quá mức của v2.
- **Không đạt thì giữ hai model** và ghi kết quả vào ADR-20.

## 6. Hiển thị điểm

- **Mặc định:** chỉ "vượt ngưỡng / dưới ngưỡng" kèm lý do. Đủ cho nhân viên và đúng ADR-19.
- **Nếu cần một con số để xếp thứ tự:** dùng **thứ hạng phần trăm** trong các điểm gần đây của cùng model, ví dụ "cao hơn 97% giao dịch 7 ngày qua". Con số này không giả làm xác suất.
- **Không khuyến nghị: hiệu chỉnh theo trọng số lớp,** `p' = p / (p + 99·(1 − p))`.
  - Với 0,253 ra khoảng 0,34%; với 0,972 ra khoảng 26%.
  - Đúng về toán, nhưng vẫn phản ánh tỉ lệ gian lận của dữ liệu giả lập, nên vẫn không phải xác suất thật.

## 7. Câu hỏi mở

1. Thứ tự làm: đề xuất A → B → C, còn D làm sau buổi bảo vệ.
2. Rủi ro tài khoản ở C: bản đầu dùng quy tắc như đề xuất, hay muốn ML ngay (cần nhãn mức tài khoản)?
3. Học lại từ kết luận của nhân viên: kết luận cờ và hồ sơ là nhãn tự nhiên. Việc này đã hoãn từ 2026-12-04 vì chưa chốt nơi chạy pipeline, nên không nằm trong đề xuất.

## 8. Rủi ro và cách lùi

| Giai đoạn | Rủi ro | Cách lùi |
|---|---|---|
| A | Truy vấn ghép chậm khi hàng chờ lớn | `delayed_risk_scores` có PK theo `transfer_id`; trang có giới hạn. Nếu cần: chỉ ghép ở chi tiết, hàng chờ đọc `fraud_flags` |
| B | Đổi bộ luật cần migration | Chỉ thêm khóa vào config; revert migration là xong |
| C | Bảng mới, quyền mới cho `dbs_api` và `dbs_worker` | Tính năng độc lập, tắt bằng cờ cấu hình; cờ và cảnh báo vẫn chạy như cũ |

## 9. Nguồn

- Stripe Radar, chấm theo thời gian thực và phản hồi: https://docs.stripe.com/radar/risk-evaluation, https://stripe.com/gb/resources/more/fraud-scores-explained
- Giám sát theo lô so với tức thời: https://www.sardine.ai/learn/batch-monitoring, https://www.flagright.com/insight/batch-monitoring, https://nerous-ai.pages.dev/en/resources/blog/realtime-vs-batch-monitoring
- Xếp hạng rủi ro khách hàng động: https://www.mckinsey.com/~/media/mckinsey/business%20functions/risk/our%20insights/transforming%20approaches%20to%20aml%20and%20financial%20crime/transforming-approaches-to-aml-and-financial-crime.pdf, https://www.crisil.com/en/home/our-analysis/reports/2018/05/machine-learning-for-creating-dynamic-customer-risk-ratings.html
- Tài khoản trung gian: https://experian.co.uk/business-products/experian-mule-score, https://risk.lexisnexis.com/insights-resources/article/money-mules
- ML xếp ưu tiên cảnh báo: https://arxiv.org/pdf/2112.07508v1
- Hạn báo cáo giao dịch đáng ngờ (Mỹ): https://www.fincen.gov/resources/sar/sar-filing-guide/
- Featurespace ARIC: https://www.featurespace.com/wp-content/uploads/2021/04/ARIC-Risk-Hub-brochure-updated-Feb2021_1.pdf
