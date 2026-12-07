# Lớp đồ thị, chặng G0: view nguồn sự thật, hai bảng kết quả, bộ mẫu và đáp án

> **Lịch sử, đối chiếu 2026-12-07:** tài liệu này ghi lại một chặng của hành trình chấm điểm gian lận (sáu luật R1–R6, rồi model, rồi đồ thị). Từ [ADR-21](../../adr/0021-one-score.md) chỉ còn một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm; luật R1–R6, chạy bóng và các model cũ đã xóa khỏi mã. Số đo bên dưới giữ nguyên làm hồ sơ; thiết kế hiện hành ở [02-architecture](02-architecture.md).

> **Status:** Implemented (chặng G0; G1 đến G5 là việc của người làm lớp đồ thị) · **Số liệu đo ngày:** 2026-12-03 trên Windows 16 GB, Node 24 · Chưa chạy trên AWS.

Chặng này làm phần **phía hệ thống** của hợp đồng với phía đồ thị: dữ liệu để dựng đồ thị, nơi ghi kết quả, và một bộ mẫu kèm đáp án để nghiệm thu. **Chưa có Neo4j nào** và không có gì đọc hay ghi hai bảng mới. Chuyển tiền không đổi.

## Gồm những gì

| | Ở đâu | Vai trò |
|---|---|---|
| View `v_graph_edges` | migration `1795000026000-AddGraphLayerStorage` | nguồn sự thật duy nhất của đồ thị |
| Index một phần trên `audit_log` | migration `1795000027000-AddAuditLogDeferredCreditIndex` | tăng tốc điều kiện `NOT EXISTS` kiểm tài khoản quỹ trong `v_graph_edges` |
| Bảng `graph_features` | cùng migration | đặc trưng đồ thị ở mốc 24 giờ (chỉ thêm) |
| Bảng `graph_alerts` | cùng migration | cảnh báo cho nhân viên (chỉ thêm) |
| `export-features --graph-edges` | `src/scripts/export-features.ts` | xuất `edges.csv` từ dữ liệu sinh |
| Bản tham chiếu năm đặc trưng | `src/modules/risk/graph/graph-features.ts` | cài đặt **độc lập với Neo4j**, theo đúng mục 5 của kế hoạch |
| Chế độ batch | `src/modules/risk/graph/graph-batch.ts` | `queries.csv` vào, `features.csv` ra, cùng đầu vào thì cùng từng byte |
| Bộ mẫu | `docs/components/risk/graph-sample/` | `edges.csv`, `queries.csv`, `expected.csv`, `cases.csv` |

## View `v_graph_edges`

Cột: `transfer_id`, `from_account`, `to_account`, `amount` (bigint), `at_ms` (`created_at` cắt xuống mili giây, tính bằng mili giây từ epoch). **Không có cột khách nào**: bộ lọc dùng `customer_id` bên trong view rồi không đưa ra.

Một giao dịch là cạnh khi **cả bốn** điều kiện đúng: là `TRANSFER` đã `COMPLETED`; không đầu nào là tài khoản `SYSTEM`; không đầu nào là **tài khoản quỹ**; hai tài khoản thuộc **hai khách khác nhau**.

**Tài khoản quỹ** là tài khoản **từng** có dòng audit `account.deferred_credit.enable`, kể cả khi sau đó tắt. Không dùng giá trị hiện tại của `accounts.deferred_credit`: cờ đó bật tắt được, nên nạp lại hôm nay sẽ ra đồ thị khác đồ thị đã dựng hôm qua. Hệ quả cố ý: một tài khoản **từng** là quỹ thì **mọi cạnh của nó** bị loại, ở mọi thời điểm, kể cả những cạnh có từ trước lúc nó thành quỹ. Test `TC-G0-33` ghim điều này.

View chạy với quyền của chủ view (không `security_invoker`), như `v_transfer_facts`: `dbs_worker` đọc view mà không cần `SELECT` trên `transfers`, `accounts` hay `audit_log`. View do `dbs_migrator` sở hữu, cả trong migration lẫn trong `infra/scripts/db-roles.sql`.

### Chi phí của view

Điều kiện «chưa từng là quỹ» là một `NOT EXISTS` trên `audit_log` theo `action`, `target_type` và `target_id`. Migration `1795000027000-AddAuditLogDeferredCreditIndex` đã thêm index một phần `audit_log_deferred_credit_enable_target_idx` trên `audit_log (target_id) WHERE action = 'account.deferred_credit.enable' AND target_type = 'account'`: chỉ các dòng bật quỹ mới vào index nên gần như không ảnh hưởng đường ghi `audit_log` bình thường, đồng thời giúp planner tra `target_id` qua index thay vì quét bảng. Thời gian nạp lại thực tế trên dữ liệu AWS vẫn chưa đo.

## Hai bảng kết quả

`graph_features(transfer_id, as_of_ms, in_graph, cycle_length, parallel_mule_count, dwell_time_min, forwarded_amount_match, receiver_onward_reach_7d, computed_at)`: khóa chính `(transfer_id, as_of_ms)`, khóa ngoại tới `transfers`. Ràng buộc đúng miền của định nghĩa: `cycle_length` bằng 0 hoặc từ 2 đến 6; `parallel_mule_count` bằng 0 hoặc từ 2 trở lên; `dwell_time_min` từ −1; `forwarded_amount_match` là 0 hoặc 1; **ngoài đồ thị thì chỉ nhận đúng các giá trị thiếu** (`0, 0, −1, 0, 0`).

`graph_alerts(id, pattern, accounts uuid[], transfer_ids uuid[], score, detected_at, status)`: `pattern` thuộc ba mẫu của kế hoạch, `score` từ 0 đến 100, `status` là `OPEN`, `REVIEWED` hoặc `DISMISSED`, mảng không rỗng và không có `NULL`.

**Khóa chống trùng (từ migration `1795000036000-GraphAlertKeys`, BL-457):**
- Trigger `graph_alerts_keys` tự tính ba cột khi thêm dòng; người ghi không tự đặt được giá trị:
  - `transfer_ids_key`: SHA-256 của các transfer id đã sắp xếp, bỏ trùng;
  - `accounts_key`: SHA-256 của các tài khoản đã sắp xếp, bỏ trùng;
  - `window_day`: ngày UTC của `detected_at`.
- Hai khóa UNIQUE:
  - `(pattern, transfer_ids_key)`: cùng một cảnh báo chỉ ghi một lần;
  - `(pattern, accounts_key, window_day)`: một nhóm tài khoản lặp cùng mẫu chỉ có **một cảnh báo mỗi ngày**, không phải một cảnh báo mỗi giao dịch.
- graph-sync ghi bằng `ON CONFLICT DO NOTHING`, không khóa toàn bảng. Màn chi tiết cờ vẫn tìm thấy cảnh báo theo tài khoản.
- Dòng ghi trước migration có khóa `NULL` và không chặn dòng mới.

Lý do: đợt đo tải ngày 04/12 ([báo cáo 10](../load-tests/10-ket-qua-m9-2026-12-05.md) §4.2) ghi nhận ba vấn đề:
- khóa advisory toàn cục cộng `NOT EXISTS` không có index làm consumer chờ quá `lock_timeout`;
- hàng `graph-events` tồn hơn 100.000 tin;
- bảng phình lên 185.389 dòng.

**Cả hai chỉ thêm**: `UPDATE`, `DELETE` và `TRUNCATE` bị chặn bằng `forbid_mutation()`, như các bảng bằng chứng khác. Kế hoạch ghi «đổi `status` qua một đường riêng sẽ chốt ở G4»; vì vậy `status` hiện **không đổi được**, và G4 sẽ phải chọn cách (một bảng sự kiện đổi trạng thái, hoặc mở một cột có quyền riêng). Tôi không chọn thay G4.

Quyền: `dbs_worker` đọc view, đọc và ghi hai bảng, dùng chuỗi `id` của cảnh báo; `dbs_api` chỉ đọc `graph_alerts` (cho màn hình nhân viên sau này). `down` của migration từ chối khi hai bảng còn dòng.

## Bản tham chiếu năm đặc trưng

`GraphIndex.features(transferId, asOfMs)` làm đúng mục 5. Nó **không phải** bản chạy trên Neo4j và không nhằm chạy trên hàng triệu cạnh trong sản xuất; nó có hai việc: sinh `expected.csv` cho bộ mẫu, và là thước đo để so kết quả Neo4j. Các điểm dễ sai và cách xử lý:

- **Thời gian chỉ nhìn về phía sau `as_of`.** Test `TC-G0-06` chạy mọi ca với mọi cạnh, rồi chạy lại chỉ với cạnh `at ≤ as_of`: kết quả phải **giống hệt**. Đây là phép thử chống «giỏi giả» (đặc trưng lén dùng dữ liệu tương lai).
- **Thứ tự toàn phần** theo `(at_ms, transfer_id)` so chuỗi; cạnh đúng bằng `as_of` được tính; `as_of` nhỏ hơn giao dịch thì **dừng và báo lỗi**, không đoán.
- **So sánh số tiền bằng số nguyên lớn**: `100 × |amount − a| ≤ a`, chính xác kể cả trên 2^53 (`TC-G0-08`). Đúng 1% tính là khớp; thêm một đồng thì không.
- **Cửa sổ 7 ngày**: cạnh đúng ở mốc 7 ngày tính, chậm một mili giây thì không (`TC-G0-09`). **Chu trình** dài tối đa 6 cạnh gồm giao dịch xét; vòng 7 không tính (`TC-G0-10`); khi có hai chu trình, báo ngắn nhất (`TC-G0-11`). **Trung gian song song** cần ít nhất 2, và chỉ tính các cạnh chuyển tiếp trong 24 giờ sau cạnh nhận (`TC-G0-12`).

## Bộ mẫu và kết quả lần đầu chạy bằng code

Mười lăm ca của kế hoạch (mục 8: 1, 1b, 1c, 1d, 2, 2b, 3, 3b, 3c, 4, 4b, 5, 6, 6b, 7) cộng 150 cạnh nhiễu nền; tổng 176 cạnh. Ca 8 và 9 nói về **view**, nên được kiểm trên PostgreSQL thật (`TC-G0-32`). Kế hoạch ghi rõ các đáp án «tính tay, chưa chạy bằng code» và dặn «báo lại, đừng sửa theo» nếu lệch.

**Kết quả: cả mười lăm đáp án trong kế hoạch khớp bản cài đặt độc lập ở lần chạy đầu tiên, không ô nào lệch.** Đó là bằng chứng hai chiều: bảng của kế hoạch đúng theo định nghĩa mục 5, và bản tham chiếu đúng theo bảng. Chưa nói được gì về Neo4j.

`expected.csv` do `runBatch` sinh từ `edges.csv` và `queries.csv`, và test `TC-G0-35` đọc lại ba file rồi so từng dòng: file không phải là thứ ai đó gõ tay. Không cạnh nào trong bộ mẫu mang `customer_id`, họ tên hay nhãn.

## Xuất `edges.csv` từ dữ liệu sinh: một điểm lệch so với kế hoạch

```
npm run export-features -- --graph-edges --input <tune.csv> --output <edges.csv>
```

Năm cột đúng như view, không nhãn, không kịch bản, không khách; ghi theo luồng (tập chính nặng khoảng 470 MB); từ chối giao dịch trùng mã.

**Kế hoạch (1.3) ghi: dữ liệu sinh «mỗi khách đúng một tài khoản», nên bộ lọc không loại cạnh nào. Không đúng.** Hard negative `HN_SELF_TRANSFER` chuyển giữa **hai tài khoản của cùng một khách**, mỗi bộ có đúng một giao dịch như vậy. View loại nó (điều kiện 4), nên lệnh xuất cũng loại, in ra số lượng bỏ, và trả về `sameOwnerSkipped`. Đây là lý do bộ lọc **phải** có mặt ngay cả với dữ liệu sinh, và là việc cần báo cho phía đồ thị: số cạnh phải so với số dòng của `edges.csv` (không phải số dòng của bảng tune).

| Bộ | Dòng của tune | Cạnh trong `edges.csv` | Bỏ (cùng chủ) | SHA-256 của `edges.csv` |
|---|---:|---:|---:|---|
| `dev-tune` | 656.000 | 655.999 | 1 | `331715de…827b` |
| `ml-v1-tune` | 1.643.091 | 1.643.090 | 1 | `3a063623…2946` |
| `ml-v2-tune` | 1.647.393 | 1.647.392 | 1 | `92c0bfa9…66f2` |

Ba file nằm ngoài repo (`dbs-ml-data/graph/`, 87 đến 218 MB); chỉ hash được ghi ở đây. Thời gian xuất 4 đến 11 giây.

**Tốc độ bản tham chiếu** (chỉ để biết nó có là điểm nghẽn không): nạp 655.999 cạnh trong 0,8 giây, dựng chỉ mục 0,5 giây, và 2.000 giao dịch ở mốc 24 giờ mất 51 ms, tức khoảng 39.000 giao dịch mỗi giây. Cao vì đồ thị sinh rất thưa (gần như không có chuỗi nào đi xa); đồ thị thật dày hơn sẽ chậm hơn. Đây **không** phải số đo của mục 9.5 (tốc độ trên Neo4j), việc đó của G3.

## Điểm cần phía đồ thị biết

1. Bộ lọc loại cả cạnh **cùng chủ**; với dữ liệu sinh là 1 cạnh mỗi bộ. Đếm theo `edges.csv`.
2. Tài khoản quỹ loại theo lịch sử audit, **không** theo cờ hiện tại.
3. `graph_alerts.status` không đổi được cho đến khi G4 chọn đường.
4. `HN_FAMILY_LOOP` phải ra **0 cảnh báo** (ca 2); bộ mẫu mang ca đó, và tập dữ liệu của M1 có hard negative này (xem ADR-19: model đã gắn cờ nhầm hết 156 trên 156 ở holdout, đó là lý do cần đồ thị).
5. Chưa có luật cảnh báo nào chạy; ba mẫu và điểm của chúng (80, 70, 40) nằm ở mục 7 của kế hoạch và là việc G3.

## Test

- **Đơn vị (job `unit`):** `graph-sample.spec.ts` (mười lăm ca, các biên, không nhìn tương lai), `graph-batch.spec.ts` (đọc ghi CSV, thứ tự, từng byte, lỗi nêu số dòng không nêu nội dung, xuất cạnh), các ca `--graph-edges` trong `export-features.spec.ts`.
- **DB (job `db`, chỉ chạy trên CI):** `test/db/graph-layer-storage.db-spec.ts` (các cột của view, ca 8 và 9, quỹ từng bật rồi tắt, ràng buộc của hai bảng, chỉ-thêm, `down`, `expected.csv` khớp bản tham chiếu, và `TC-G0-43` kiểm index một phần trên `audit_log` cùng đường hoàn tác) và một ca trong `db-roles.db-spec.ts` chạy dưới **đúng role** `dbs_worker` và `dbs_api` thật.

Các test DB chưa từng chạy cục bộ (máy 16 GB); CI là lần chạy đầu tiên của chúng.
