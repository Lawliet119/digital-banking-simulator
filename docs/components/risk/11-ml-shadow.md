# Chấm điểm bằng model ở chế độ bóng (ML M4)

> **Lịch sử, đối chiếu 2026-12-07:** tài liệu này ghi lại một chặng của hành trình chấm điểm gian lận (sáu luật R1–R6, rồi model, rồi đồ thị). Từ [ADR-21](../../adr/0021-one-score.md) chỉ còn một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm; luật R1–R6, chạy bóng và các model cũ đã xóa khỏi mã. Số đo bên dưới giữ nguyên làm hồ sơ; thiết kế hiện hành ở [02-architecture](02-architecture.md).

> **Status:** Implemented (chưa đo trên AWS) · **Chặng:** M4 của kế hoạch ML · **Số liệu đo ngày:** 2026-12-03 trên Windows 16 GB, Node 24 · Model: [`lgbm-v1-20261202`](10-ml-evaluation.md), phán quyết cổng **NO-GO tạm thời**, nên chỉ chạy bóng.

Worker chấm mỗi giao dịch `TRANSFER` bằng sáu luật như trước, rồi **thêm** kết quả của model và ghi cạnh quyết định. **Chế độ bóng nghĩa là model không đổi điểm luật, không đổi mức rủi ro và không tạo cờ.** Mọi cờ vẫn do luật tạo ra, và `fraud_flags.score` vẫn bằng `risk_decisions.rule_score`.

## Dòng chạy

1. `prepare()` đọc bộ luật hiện hành, chấm bằng luật (như cũ). Nếu bộ luật có khối `ml` và luật đã chấm được giao dịch (kết quả khác `null`), lấy 15 đặc trưng ML (`extractMl`, một snapshot `REPEATABLE READ READ ONLY`), duyệt cây, tính ba đặc trưng đóng góp lớn nhất.
2. `apply()` ghi một câu `INSERT` duy nhất vào `risk_decisions`, thêm ba cột `ml_*`, rồi (nếu mức không phải LOW) cờ như cũ.
3. `onCommitted()` (chỉ khi lượt giao này thắng việc ghi quyết định) đo `risk_ml_inference_ms` và đếm `risk_ml_shadow_would_flag_total` nếu xác suất ≥ ngưỡng.

## Cấu hình

Bộ luật version 3 (migration `1795000025000-AddRuleSetMlShadow`) = version 2 + khối:

```json
"ml": { "enabled": true, "shadow": true, "modelId": "lgbm-v1-20261202", "threshold": 0.005394810875904343 }
```

Luật, trọng số và ngưỡng mức rủi ro giống hệt version 2 (test `TC-ML4-50` so từng khóa). Ngưỡng là ngưỡng đã chọn trên train ở M3 và **không chỉnh sau khi nhìn validation**.

- Phía ghi (`validateRiskConfig`) và phía đọc (`parseRuleSet`) cùng chặt: `enabled: true` cần đúng bốn khóa, `shadow: true`, `modelId` dạng `^[a-z0-9][a-z0-9._-]{2,63}$` (không thể là đường dẫn) **và là model có trong thư mục `ml/models` của bản build**, `threshold` thuộc (0, 1). `{ "enabled": false }` vẫn hợp lệ.
- **`shadow: false` bị từ chối.** Chưa có chế độ tính model vào cờ; một bộ luật xin chế độ mà worker không có sẽ im lặng chạy như chế độ bóng, nên tôi từ chối ngay lúc ghi. Việc đó thuộc M6, sau holdout.

## Bộ duyệt cây

`ml/tree-model.ts` đọc JSON của `Booster.dump_model()` cộng khối `meta` do notebook thêm, rồi cộng giá trị lá của các cây rồi áp sigmoid. Không có thư viện nào ở thời gian chạy. Chỉ nhận đúng loại model notebook tạo ra, còn lại **bị từ chối khi nạp** chứ không chấm gần đúng: chia số `<=`, không xử lý thiếu giá trị (`missing_type: None`), một cây mỗi vòng, đầu ra sigmoid, `feature_names` và `meta.featureNames` đúng bằng `ML_FEATURE_NAMES`.

| Đo | Kết quả |
|---|---|
| Xác suất so với LightGBM trên 1.000 dòng `golden.csv` | lệch tối đa **1,1e-16** (kế hoạch yêu cầu 1e-6) |
| Điểm thô so với LightGBM | lệch **0** |
| Suy luận | khoảng **37 µs** mỗi dòng (tiêu chí: dưới 5 ms) |
| Đóng góp theo đường đi: tổng so với điểm thô | lệch tối đa 2,4e-14 |

**Giải thích (`ml/explain.ts`).** Ba đặc trưng có đóng góp tuyệt đối lớn nhất, tính theo cách cộng thay đổi kỳ vọng dọc đường đi trong cây (Saabas), kèm nhãn tiếng Việt. Kỳ vọng của một nút lấy theo `leaf_count` của các lá dưới nó, giống kỳ vọng TreeSHAP của LightGBM; `internal_value` của file **không** dùng vì không phải trung bình có trọng số (lệch tới 3,6 trong file này). **Đặc trưng đầu khớp SHAP của notebook trên 84,0% số dòng `golden.csv`, thấp hơn mục tiêu 90% của kế hoạch** (tập ba đặc trưng đầu khớp 49,9%, đúng thứ tự cả ba 29,2%). Kế hoạch cho phép ghi số thật thay vì cổng cứng; test chỉ giữ ngưỡng sàn 80% để bắt hồi quy.

## Nạp model: lỗi thì worker không khởi động

`MlModelRegistry.load()` đọc **mọi** file `ml/models/<id>.json` khi worker khởi động và kiểm từng file. Một file không đọc được, không phải JSON, không phải kiểu model nói trên, lệch danh sách đặc trưng, hay có `meta.modelId` khác tên file thì ném lỗi, Nest không khởi động được và không có giao dịch nào bị chấm bằng model lệch cột. Thư mục được đưa vào ảnh qua `assets` của `nest-cli.json`; đã kiểm bằng `nest build` rằng `dist/modules/risk/ml/models/lgbm-v1-20261202.json` có mặt và nạp được từ `dist`.

Bộ luật có thể nêu một model mà bản build không có (ví dụ sau khi hạ phiên bản ảnh): đó là lỗi theo từng giao dịch chứ không phải lỗi khởi động, xem mục dưới.

## Lỗi của model không bao giờ giữ cờ của luật

Ở chế độ bóng, một lỗi khi chấm bằng model (không có model trong ảnh, không đọc được đặc trưng, đặc trưng không phải số hữu hạn) được **đếm và ghi log lý do**, quyết định vẫn được ghi **không có** kết quả model (ba cột `ml_*` cùng `NULL`, snapshot không có khóa `ml`), và cờ của luật vẫn được ghi. Kế hoạch không nói rõ chỗ này; đây là lựa chọn của M4. Log chỉ có id giao dịch, `modelId` và lý do, không có xác suất hay đặc trưng.

## Dữ liệu ghi

Migration `1795000024000-AddMlDecisionColumns` thêm vào `risk_decisions` ba cột, cùng `NULL` hoặc cùng có (`risk_decisions_ml_all_or_none`):

| Cột | Ràng buộc |
|---|---|
| `ml_model_id text` | đúng dạng id model |
| `ml_probability double precision` | trong [0, 1]; NaN và vô cực bị chặn |
| `ml_top_features jsonb` | mảng 1 đến 3 phần tử `{feature, label, contribution}` |

Bảng vẫn chỉ-thêm: không sửa trigger, `UPDATE` bị chặn (`TC-ML4-80`). `dbs_worker` đã có `INSERT` cả bảng nên không cần cấp quyền mới. Khi có kết quả model, `feature_snapshot` giữ nguyên 11 khóa cũ và thêm khóa `ml` chứa 15 đặc trưng model đã thấy. API cho nhân viên và khách **chưa** trả các cột này (chưa có giao diện, việc của M5); các câu truy vấn hiện có chọn cột cụ thể nên không lộ.

`down` của cả hai migration từ chối khi còn dòng dùng chúng (quyết định mang kết quả model; quyết định hay cờ ghi dưới version 3), vì xóa sẽ mất bằng chứng.

## Chỉ số

| Chỉ số | Kiểu | Ghi chú |
|---|---|---|
| `risk_ml_inference_ms` | phân phối, `[Role]` | chỉ phần model (duyệt cây và giải thích), không tính đọc đặc trưng; các mốc của biểu đồ phân bố là 1, 2, 5, 10 ms |
| `risk_ml_shadow_would_flag_total` | bộ đếm, `[Role]` | số quyết định đã ghi mà xác suất ≥ ngưỡng của bộ luật |
| `risk_ml_error_total` | bộ đếm, `[Role]` và `[Role, Reason]` | `Reason` chỉ là `model_missing` hoặc `failed`; thêm so với kế hoạch để thấy lỗi bị che |

Không chỉ số nào mang id, số tiền hay đặc trưng. Chưa có alarm Terraform (không `terraform apply` ở chặng này).

## Test

- **Đơn vị (job `unit`):** `tree-model.spec.ts` (khớp 1.000 dòng LightGBM, biên `<=`, từ chối model hỏng, cây quá sâu, đặc trưng không hữu hạn), `ml-model-registry.spec.ts`, `ml-shadow.spec.ts`, các ca khối `ml` trong `rule-set.spec.ts` và `risk-config-validation.spec.ts`, `ml-shadow-migrations.spec.ts` (version 3 = version 2 chỉ khác khối `ml`; ngưỡng ghi trong migration bằng ngưỡng trong file model và trong `metrics.json`).
- **DB (job `db`, chỉ chạy trên CI):** `test/db/risk-ml-shadow.db-spec.ts`: giao dịch bị cờ có ba cột và khóa `ml` với 15 đặc trưng đúng bằng `extractMl` của chính giao dịch đó, xác suất lưu bằng xác suất tính lại; cờ đúng bằng cờ của luật; giao dịch LOW không có cờ; bật tắt model cho cùng loại giao dịch; không có model hoặc đọc đặc trưng lỗi thì vẫn có cờ và đếm lỗi; giao hàng trùng không thêm gì; ràng buộc của ba cột; không sửa được kết quả đã ghi.
- Các test có sẵn phải dịch số version lên một bậc (bộ luật hiện hành thành 3): `risk-config-http`, `rule-set-repository`, `risk-scoring-consumer` (DB), `risk-config-switch` và `rule-set-repository` (services), `risk-decisions` (thêm 3 cột và 4 ràng buộc). `RiskScoringConsumer` nhận `MlModelRegistry` là tham số cuối **tùy chọn**: consumer dựng tay trong test không có nó thì model không chạy, nên các test cũ giữ nguyên hành vi.

## Cho nhân viên xem (ML M5)

`GET /v1/operator/fraud-flags/{transferId}` trả thêm trường `ml`, và trang chi tiết cờ có khối «Điểm model (thử nghiệm)». **Khách không thấy gì** (BR-13): chỉ vai trò `operator` gọi được endpoint này, và danh sách cờ cùng bản tóm tắt **không** mang `ml`.

`ml` là `null` khi không có model nào chấm giao dịch (bộ luật cũ, model lỗi, hay bản build không có model). Khi có:

| Trường | Ý nghĩa |
|---|---|
| `modelId` | model đã chấm |
| `probability` | đầu ra của model trong [0, 1]; **không phải xác suất gian lận đã hiệu chỉnh** (xem [10-ml-evaluation](10-ml-evaluation.md)), chỉ để so với `threshold` |
| `threshold` | ngưỡng của **bộ luật mà quyết định này được đưa ra**, không phải bộ luật hiện hành; đọc bằng một `JOIN` `risk_decisions` với `risk_rule_sets` theo `rule_set_version` |
| `topFeatures` | tối đa ba phần tử `{label, contribution}`; **chỉ nhãn tiếng Việt và độ lớn**, không có tên đặc trưng, không có giá trị đặc trưng, không có `feature_snapshot` |

Màn hình ghi rõ: «Chỉ để tham khảo. Không nằm trong điểm ở trên và không tạo ra cờ: cờ này do các luật.» Nó hiện đầu ra dưới dạng phần trăm cùng ngưỡng, một nhãn «Model cũng sẽ gắn cờ» hoặc «Model sẽ không gắn cờ», và ba thanh đóng góp: chiều rộng chỉ so với yếu tố lớn nhất trong ba (đóng góp tính bằng log-odds nên không có thang 0 đến 100 tự nhiên), dấu + đẩy về phía gắn cờ, dấu − kéo ra xa. `role="progressbar"` có nhãn cho trình đọc màn hình.

Quyền: `dbs_api` đã có `SELECT` trên `risk_decisions` và `risk_rule_sets`, nên không cần cấp thêm. Chưa làm trang admin «Mô hình» (mục tùy chọn của kế hoạch, cũng không có nút đổi model: đổi model vẫn qua migration).

## Chưa làm, chưa đo

- **Chưa đo trên AWS và chưa chạy load test.** Tiêu chí «giao dịch → quyết định p95 < 5 giây» của kế hoạch chưa được kiểm; đo cục bộ chỉ có suy luận 37 µs. Cột 13 trên người nhận bận (không phải quỹ) phải đọc heap (xem [10-ml-features](10-ml-features.md)): chi phí thật của `extractMl` trên tài khoản nhận hàng chục nghìn giao dịch mỗi ngày chưa đo.
- Test DB chỉ chạy trên CI; hai test mới (`risk-ml-shadow`, các ca sửa) chưa từng chạy cục bộ.
- Chưa có giao diện (M5), chưa có chế độ tính model vào cờ, và quyết định không góp điểm: holdout đã chạy một lần ngày 2026-12-03, kết quả NO-GO, xem [ADR-19](../../adr/0019-ml-risk-scoring.md).

## Điểm lệch so với kế hoạch

1. **`shadow: false` bị từ chối** (kế hoạch chỉ nói chấp nhận khóa `shadow`).
2. **Lỗi model không giữ cờ luật** và có bộ đếm `risk_ml_error_total` (kế hoạch không nói).
3. **Đặc trưng đầu khớp SHAP 84,0%**, dưới 90% (kế hoạch cho ghi số thật).
4. **Nạp mọi model trong thư mục** khi khởi động, không chỉ model đang dùng, để lỗi file lộ ra ngay.
5. **Bộ luật version 3 do migration `1795000025000`**, và cột do migration `1795000024000`; hai migration này kéo dài thêm các test hoàn tác migration bằng CLI (đã nâng timeout ở #280).
