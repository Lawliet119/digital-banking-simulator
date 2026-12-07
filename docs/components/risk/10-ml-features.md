# Mười lăm đặc trưng lịch sử cho lớp ML (ML M2)

> **Lịch sử, đối chiếu 2026-12-07:** tài liệu này ghi lại một chặng của hành trình chấm điểm gian lận (sáu luật R1–R6, rồi model, rồi đồ thị). Từ [ADR-21](../../adr/0021-one-score.md) chỉ còn một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm; luật R1–R6, chạy bóng và các model cũ đã xóa khỏi mã. Số đo bên dưới giữ nguyên làm hồ sơ; thiết kế hiện hành ở [02-architecture](02-architecture.md).

> **Status:** Implemented · **Chặng:** M2 của kế hoạch ML · **Số liệu đo ngày:** 2026-12-02 trên Windows 16 GB, Node 24. Chưa có số đo trên AWS (không dùng AWS ở chặng này).

Mỗi đặc trưng được viết **một lần** bằng TypeScript (`ml-features.ts`, hàm `deriveMlFeatures`) từ một nhóm "số liệu thô" (`MlRawFacts`). Có hai cách lấy số liệu thô, và một test chứng minh hai cách cho cùng kết quả:

| Cài đặt | Nguồn | Dùng ở đâu |
|---|---|---|
| **Online** (`OnlineFeatureProvider.extractMl`) | SQL trên view `v_transfer_facts`, trong một snapshot `REPEATABLE READ READ ONLY` | worker, sau khi sổ cái đã ghi (M4) |
| **Offline** (`OfflineMlFeatures`) | chỉ mục trong bộ nhớ, tính một lượt cho cả bảng | xuất bảng huấn luyện (`export-features --ml`) |

Lớp ML chỉ **gắn cờ**, không bao giờ chặn giao dịch. Chặng này chưa lưu 15 cột vào DB (để M4).

## Định nghĩa đã chốt khi cài đặt

Kế hoạch (mục 4.1) chưa nói rõ vài chỗ; đây là cách đã chọn, và cả hai cài đặt cùng theo:

- **Cửa sổ** là `(t − W, t]` trên `created_at` **cắt xuống mili giây**. Mọi giao dịch cùng một mili giây nhìn thấy nhau, kể cả chính nó. Phần micro giây của cột `created_at` không ảnh hưởng gì (bảng huấn luyện chỉ có mili giây). Dạng SQL: `created_at >= B + 1ms AND created_at < t + 1ms`.
- **Giao dịch trước** là giao dịch đứng ngay trước theo thứ tự `(mili giây, id)` của cùng tài khoản gửi. `time_delta_seconds = floor((t − trước) / 1000)`, `−1` nếu chưa có giao dịch trước; `amount_diff`, `amount_diff_ratio` bằng `0` khi chưa có.
- **Lần đầu tương tác** = chưa có giao dịch đã hoàn tất nào từ người gửi tới người nhận với mili giây **nhỏ hơn hẳn** `t`.
- **Tiền vào** (cột `in_out_ratio`) = tiền đổ vào tài khoản gửi trong 24 giờ, **không tính** giao dịch đang chấm; `in_out_ratio = tiền vào / (tiền ra + 1)`, nên không chia cho 0.
- **`time_of_day_risk`** theo giờ Việt Nam (UTC+7): `2` từ 00:00 đến 04:59; `1` từ 22:00 đến 23:59 và từ 05:00 đến 05:59; còn lại `0`.
- Không có đặc trưng nào dùng giới tính, ngày sinh, địa chỉ, số CCCD, số điện thoại, họ tên. Test `TC-ML2-0x` kiểm cả tên lẫn các chuỗi con (`gender`, `birth`, `address`, `phone`).

## Chi phí truy vấn (đọc kỹ trước khi bật ở M4)

DBS-173 (BL-413) đã loại việc đọc heap trên tài khoản bận. M2 giữ nguyên bài học đó:

- Các cửa sổ chỉ đọc cột mà index mang theo (`to_account_id`, `amount`, `created_at`), **không đọc `id`**, nên quét chỉ-index. Thứ tự "giao dịch trước" cần `id`, nhưng chỉ chạm hàng của **một** mili giây.
- Giao dịch đang chấm có thể chưa thấy trong DB (sự kiện tới trước khi commit nhìn thấy). Thay vì loại nó bằng `id <> $4` (sẽ ép đọc heap cả cửa sổ 24 giờ), truy vấn hỏi riêng "nó đã thấy chưa" bằng một lần dò khóa chính (`current_visible`), và hàm `extractMl` **cộng thêm** phần nó sẽ đóng góp khi chưa thấy.
- **Cảnh báo, người nhận bận (không phải quỹ):** đếm số người gửi khác nhau vào một tài khoản (`unique_senders_to_account_24h`) cần `from_account_id`, mà index nhận (`transfers_received_completed_idx`) không mang cột này, nên truy vấn đó **phải đọc heap** với mọi hàng trong 24 giờ của người nhận. Với một tài khoản nhận hàng chục nghìn giao dịch mỗi ngày, đây là chi phí thật.
- **Ngoại lệ cho quỹ:** nếu người nhận có `accounts.deferred_credit = true` (ADR-17, quỹ nhận quyên góp qua duyệt), `unique_senders_to_account_24h` được **đặt bằng 1** và truy vấn đếm người gửi **không chạy**. Hệ quả: với quỹ, giá trị online (1) khác offline (đếm thật). Bảng huấn luyện không có quỹ nên model chưa từng thấy ca này; M4 phải ghi nhận khi chạy bóng. Test `TC-ML2-83` ghim đúng hành vi này, và so khớp 14 cột còn lại.
- Test kế hoạch `test/db/ml-features-plan.db-spec.ts` (chạy ở job `db`): không có `Seq Scan` trên `transfers` ở cả ba truy vấn, và quét chỉ-index của cửa sổ gửi và tiền vào có **0 heap fetch** sau `VACUUM`.

## Xuất bảng huấn luyện (`--ml`)

```
npm run export-features -- --ml --input <tune.csv> --output <features.csv> [--rule-config <v4.json>] [--rule-config-version 2]
```

Mỗi dòng: `tx_id, from_customer, scenario`, 15 cột đặc trưng theo đúng thứ tự `ML_FEATURE_NAMES`, `rule_v4_score`, `rule_v4_flag`, `is_laundering`. Luật được chấm bằng **chính** `ScoringService` với `configs/v4.json` nạp làm version 2, và cờ là `level ≠ LOW` (điểm ≥ ngưỡng `medium`, 40), giống `evaluate-rules`. Không ghi thời gian hay mã tài khoản vào bảng (giảm rủi ro rò nhãn). File `<output>.meta.json` ghi `featureVersion`, `featureNames`, `inputSha256`, `rows`, `ruleConfigVersion`, `ruleMediumThreshold`.

Đọc và ghi theo luồng, không nạp cả file thành một chuỗi (giới hạn chuỗi của V8 khoảng 536 triệu ký tự, bộ lớn nặng ~470 MB). Số thực in bằng `String(x)`.

### Số đo

| Bộ | Dòng | Thời gian | RAM đỉnh | Cờ luật v4 | Trong đó gian lận | `evaluate-rules` (cùng file) |
|---|---:|---:|---:|---:|---:|---|
| `dev-tune` | 656.000 | 23,5 giây | 1,58 GB | 3.684 | 2.566 | TP 2.566 + FP 1.118 = 3.684, khớp |
| `ml-v1-tune` | 1.643.091 | 50,1 giây | 3,38 GB | 9.131 | 6.387 | TP 6.387 + FP 2.744 = 9.131, khớp |
| `ml-v2-tune` | 1.647.393 | 56,3 giây | 3,29 GB | 9.086 | 6.366 | TP 6.366 + FP 2.720 = 9.086, khớp |

Mọi cột hữu hạn (không NaN, không vô cực) trên cả ba bộ. Bộ lớn cần `NODE_OPTIONS=--max-old-space-size=8192`. Kế hoạch ghi "4,4 triệu dòng"; bộ thật sau M1 có ~1,64 triệu dòng (M1 giảm xuống 50.000 khách vì giới hạn chuỗi V8), nên số đo trên là số thật.

| Bộ | SHA-256 CSV vào | SHA-256 bảng đặc trưng |
|---|---|---|
| `dev-tune` | `902e495d626a32c4dfe6f04db02da9b5c852223e617890061a55a3ae74a1b8d4` | `1e6a705ac55e0a20639f128d37a7755f3922034ec2cdf89d9a2f5bccffdf52ab` |
| `ml-v1-tune` | `8998888ba15c2c2b2f72752f914bf5ed7ca2cd2f590604c274c66eae07158312` | `cb7c6b99099af3892ad4cc581cdd8d6b18581f016f617f352c6aa36f980d2fb2` |
| `ml-v2-tune` | `c6c8ad363b1cc7a0dae16fbbb253a9e6dcf2d35bf9f8e4e84bd360e542ecd501` | `3f2ff4cf89cbf1160bf6306a89a17e9f597d753b8d5822fac8a5f46bbe18f8a4` |

Các file nằm ngoài repo (`dbs-ml-data/features/`); chỉ hash được ghi ở đây.

## Test

- **Đơn vị** (job `unit`): `ml-features.spec.ts` (biên 1 phút, 1 giờ, 23:59 và 00:00 giờ Việt Nam, chia cho 0, danh sách cấm), `offline-ml-features.spec.ts` (so với bộ chấm brute-force độc lập; không rò tương lai: tính lại bằng provider chỉ nạp giao dịch `≤ t` phải ra kết quả y hệt), `online-ml-features.spec.ts` (phép cộng bù giao dịch chưa thấy, hình dạng SQL, không có `id <> $4`), `export-ml-features.spec.ts`, và các ca `--ml` của `export-features.spec.ts`.
- **So khớp Online/Offline** (job `e2e`, `feature-provider-parity.services-spec.ts`, PostgreSQL thật): 1.200 giao dịch chọn dày ở các biên cửa sổ, micro giây ngẫu nhiên, nhiều giao dịch trong cùng một mili giây; 15 cột bằng nhau cho mọi giao dịch được lấy mẫu. Có ca "giao dịch chưa thấy trong DB", ca micro giây khác nhau trong cùng mili giây, ca quỹ, ca giao dịch bị từ chối và nạp tiền. Các ngưỡng "không rỗng" (số cặp cùng mili giây, số giao dịch có giao dịch trước...) được hiệu chỉnh trên chính bộ sinh này.
- **Kế hoạch truy vấn** (job `db`): `ml-features-plan.db-spec.ts` như trên.

Các test DB chỉ chạy trên CI (máy 16 GB không chạy DB cục bộ); trên máy chỉ chạy tsc, eslint, prettier và unit.

## Điểm lệch so với kế hoạch

1. **Ngoại lệ quỹ** cho `unique_senders_to_account_24h` (online = 1) do kế hoạch (mục 4.1) quy định. Phần thêm của M2 chỉ là **không chạy** truy vấn đếm người gửi trong trường hợp đó, để không đọc heap trên tài khoản quỹ. Không phải điểm lệch so với kế hoạch.
2. **Số dòng** 1,64 triệu thay vì 4,4 triệu (xem M1).
3. Thứ tự "giao dịch trước" theo `(mili giây, id)` thay vì micro giây, để bảng huấn luyện tái tạo được đúng.
