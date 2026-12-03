# Bộ dữ liệu huấn luyện cho lớp ML (ML M1)

> **Status:** Implemented · **Chặng:** M1 của kế hoạch ML · **Số liệu đo ngày:** 2026-12-02 trên Windows 16 GB, Node 24.

Bộ sinh dữ liệu của dự án ([README](../../../load-tests/fraud-dataset/README.md)) được mở rộng bằng bốn kịch bản có cấu trúc, **chỉ bật khi được yêu cầu** (`--structured`). Mục đích: có bộ dữ liệu đủ lớn để so mô hình với luật v4 chắc chắn, và có kịch bản tiền đi theo hình dạng (vòng, chia nhỏ rồi gom, nhận rồi chuyển đi) mà 15 đặc trưng lịch sử không nhìn thấy trực tiếp. Dữ liệu hoàn toàn tổng hợp, sinh từ bộ sinh của dự án.

## Bốn kịch bản mới

Mọi chặng đi giữa **hai khách khác nhau**, mỗi khách một tài khoản, mỗi tài khoản chỉ dùng trong một episode (riêng 8 tài khoản đích của `PASS_THROUGH` dùng chung). Thời gian tăng chặt dọc theo mọi chuỗi; số tiền chỉ giảm dọc chuỗi (phí hoặc phần giữ lại 0–3%), nên mỗi tài khoản luôn có đủ tiền để chuyển đi. Nhãn `is_fraud` theo tên kịch bản: **mọi chặng** của ba kịch bản gian lận là `1`, cả hai chặng của `HN_FAMILY_LOOP` là `0`.

| Kịch bản | Nhãn | Hình dạng | Số episode (theo `q`) |
|---|---|---|---|
| `LAYERING_CYCLE` | gian lận | Tiền đi vòng qua 3–5 khách rồi quay về tài khoản đầu, khép kín trong 1–48 giờ; mỗi bước giữ 97–100% bước trước | `q/4`, trung bình 4 chặng mỗi vòng |
| `SMURF_GATHER` | gian lận | Một tài khoản chia khoản 30–90 triệu thành 5–15 chặng tới ngần ấy trung gian trong vài chục phút; mỗi trung gian, trong vòng 24 giờ sau khi nhận, chuyển 97–100% số đó tới **cùng một** tài khoản gom | `q/20`, trung bình 20 chặng mỗi episode |
| `PASS_THROUGH` | gian lận | Tài khoản nhận 2–40 triệu rồi 10 phút đến 6 giờ sau chuyển đi 99,05–100% số đó, tới một trong 8 tài khoản đích dùng chung | `q/2`, hai chặng mỗi episode |
| `HN_FAMILY_LOOP` | hợp lệ | Hai khách chuyển qua lại: đi 0,3–1 triệu, **trả lại sau 1–5 ngày** (cộng 0–6 giờ), nhỏ hơn 3–10%. Giống vòng tiền nhưng không bị luật «chuyển tiếp ≤ 6 giờ» hay «lệch ≤ 1%» bắt | `q/8`, hai chặng mỗi episode |

`q = floor(ngân sách gian lận / 11)` khi bật `--structured` (11 họ gian lận, mỗi họ chừng `q` giao dịch). Kịch bản mới **ngoài phạm vi của luật**; `IN_SCOPE_SCENARIOS` giữ nguyên năm kịch bản cũ (`ATO_DRAIN`, `MULE_FANOUT`, `VELOCITY_BURST`, `BUST_OUT`, `ROUND_TRIP`).

## Mặc định không đổi một byte

`structured` mặc định `false`: không thêm lần gọi `random()` nào, không đổi nhóm khách, không đổi vòng điều chỉnh ngân sách. Hai hash đã ghim trong test `ML-M1-01` (chạy trong job `unit`):

| Bộ | SHA-256 CSV |
|---|---|
| `generateFraudDataset()` mặc định (`dbs-fraud-v1`, 2.000 khách, 60 ngày) | `b0887ad0d613ee823d5d2c5dda9e09ffb8a9bcad8c98efba515eff62f8e25807` |
| tune của `dbs-split-v1` (4.000 khách, 60 ngày), cùng hash với [07-tuning-rules](../risk/07-tuning-rules.md) | `c387b43605d8a9be05dd8288490130295c6d8928c66fb2c16d2f9cbae36f1b01` |

Khi bật: nhóm kịch bản là **35%** số khách (thay vì 25%) vì bốn họ mới cần thêm tài khoản (tính theo số tài khoản mỗi họ cần, khoảng 0,28 tài khoản mỗi khách; thiếu nhóm thì bộ sinh báo `insufficient scenario cohort` chứ không bỏ episode lặng lẽ), và tám họ cũ sinh theo `budget/11` thay vì `budget/8` để tổng gian lận vẫn quanh 1%.

## Quy mô đã sinh, lệch so với kế hoạch

Kế hoạch ghi bản chính `--customers 80000` (~4,4 triệu giao dịch). **Không chạy được trên đường sinh hiện có:** CSV được dựng thành một chuỗi, mỗi dòng ~286 byte, và V8 giới hạn chuỗi ở ~536 triệu ký tự, tức tối đa ~1,87 triệu dòng (~34.000 khách) cho mỗi lần sinh. `split.mjs` sinh phần tune bằng **một** lần gọi với 70% số khách, nên 80.000 khách (tune 56.000 khách, ~3 triệu dòng) vượt giới hạn. Đo ở 28.000 khách: 1,52 triệu dòng, 435 triệu ký tự, 19 giây, đỉnh 2,7 GB. Cũng vì giới hạn này, `export-features` (đọc cả tệp bằng `readFileSync`) không đọc nổi tệp lớn hơn ~512 MB.

Đã chọn `--customers 50000` (tune 35.000 khách, ~1,64 triệu dòng, 469 MB, còn dư ~12% so với giới hạn). Muốn bản 80.000 khách thật phải đổi bộ sinh và bộ đọc sang ghi/đọc theo luồng; chưa làm vì ngoài phạm vi M1.

| Bộ | Lệnh | Khách tune | Giao dịch tune | Gian lận | SHA-256 `tune.csv` | Thời gian, đỉnh RAM |
|---|---|---|---|---|---|---|
| Phát triển nhanh | `--seed dbs-ml-dev --customers 20000 --days 90 --structured` | 14.000 | 656.000 | 6.596 (1,005%) | `902e495d626a32c4dfe6f04db02da9b5c852223e617890061a55a3ae74a1b8d4` | 20 giây, 1,5 GB |
| **Bản chính** | `--seed dbs-ml-v1 --customers 50000 --days 90 --structured` | 35.000 | 1.643.091 | 16.392 (0,998%) | `8998888ba15c2c2b2f72752f914bf5ed7ca2cd2f590604c274c66eae07158312` | 51 giây, 2,9 GB |
| Kiểm khái quát | `--seed dbs-ml-v2 --customers 50000 --days 90 --structured` (chỉ tune) | 35.000 | 1.647.393 | 16.395 (0,995%) | `c6c8ad363b1cc7a0dae16fbbb253a9e6dcf2d35bf9f8e4e84bd360e542ecd501` | 31 giây, 2,9 GB |

Hash `tune.csv` bằng hash trong `manifest.json` của từng gói. Mã sinh là mã ở commit `2281103b` trên `main` (PR #277, squash merge của nhánh `feat/ml-m1`; bất biến thật là hash CSV). Dấu vân tay các tệp sinh (16 ký tự đầu của sha256): `scenarios.mjs` `cbed11192cf095c9`, `generate-fraud.mjs` `98784a4b6e9fc396`, `generate.mjs` `7ec8a41231c6b7c2`, `split.mjs` `4d6e186c13131d9f`.

Bản chính gồm cả **holdout** (15.000 khách), sinh cùng lệnh với `--private-dir` là một thư mục mới **ngoài mọi checkout Git**. Holdout không được mở ra xem tới M6; tài liệu này không ghi bất kỳ số nào của nó.

### Số giao dịch theo kịch bản (tune)

| Kịch bản | Nhãn | `dbs-ml-dev` | `dbs-ml-v1` (chính) | `dbs-ml-v2` |
|---|---|---:|---:|---:|
| NORMAL | 0 | 649.243 | 1.626.314 | 1.630.611 |
| `ATO_DRAIN` | 1 | 594 | 1.488 | 1.494 |
| `MULE_FANOUT` | 1 | 595 | 1.491 | 1.491 |
| `VELOCITY_BURST` | 1 | 594 | 1.488 | 1.494 |
| `BUST_OUT` | 1 | 596 | 1.493 | 1.497 |
| `ROUND_TRIP` | 1 | 596 | 1.492 | 1.496 |
| `SLOW_DRIP` | 1 | 595 | 1.491 | 1.491 |
| `STRUCTURING` | 1 | 594 | 1.488 | 1.494 |
| `FAN_IN` | 1 | 594 | 1.488 | 1.494 |
| `LAYERING_CYCLE` | 1 | 600 | 1.483 | 1.518 |
| `SMURF_GATHER` | 1 | 642 | 1.498 | 1.430 |
| `PASS_THROUGH` | 1 | 596 | 1.492 | 1.496 |
| `HN_FAMILY_LOOP` | 0 | 148 | 372 | 374 |
| `HN_RENT`, `HN_GROUP_MEAL`, `HN_BORROW_REPAY`, `HN_NEW_SALARY`, `HN_SELF_TRANSFER` | 0 | 13 | 13 | 13 |

Ở bản chính, năm kịch bản trong phạm vi luật có 7.452 giao dịch gian lận trong tune (khoảng 2.200 trong phần validation 30% khi chia theo khách).

## Kiểm tra đã chạy

- Test của bộ sinh: `node --test load-tests/fraud-dataset/{generate,inspect-fraud,generate-fraud,split,audit-split}.test.mjs`, 93 test (83 cũ + 10 mới `ML-M1-*`). Có kiểm đột biến: làm hỏng cố ý mức hao hụt và khoảng cách `HN_FAMILY_LOOP` thì `ML-M1-04` và `ML-M1-07` đỏ.
- `audit-split.mjs --structured --tune-csv … --tune-manifest …` trên bản chính (hạt giống qua `DBS_AUDIT_SEED_FILE`): `dod1: met`, không trùng khách, tài khoản hay `tx_id` giữa hai phần (A1–A4 = 0), manifest và nhãn khớp (A5, A6 đúng), tune khớp bản sinh lại từ hạt giống, tỉ lệ gian lận, số tiền và hoạt động theo khách trong ngưỡng (B1, B2, B3, B5 đúng). 103 giây, đỉnh 4,0 GB. Công cụ tự sinh lại holdout trong RAM và chỉ in số tổng hợp; không có tệp holdout nào được đọc.

`A6` ban đầu đỏ vì danh sách nhãn hợp lệ của audit chưa biết bốn tên mới; đã sửa chỉ ở nhánh kiểm nhãn (`STRUCTURED_FRAUD`, `STRUCTURED_HN`), mọi phân tích còn lại giữ danh sách cũ nên báo cáo của bộ cũ không đổi.

## Tái lập

```bash
# từ gốc repo, Node 24; cần ~3 GB RAM (audit: ~4 GB)
node --max-old-space-size=8192 load-tests/fraud-dataset/split.mjs --seed dbs-ml-v1 \
  --customers 50000 --days 90 --structured \
  --tune-dir <thư-mục-mới-cho-tune> --private-dir <thư-mục-mới-NGOÀI-mọi-checkout>
# bộ kiểm khái quát: --seed dbs-ml-v2, bỏ --private-dir
echo -n dbs-ml-v1 > seed.txt
DBS_AUDIT_SEED_FILE=seed.txt node --max-old-space-size=8192 load-tests/fraud-dataset/audit-split.mjs \
  --customers 50000 --days 90 --structured --tune-csv <tune>/tune.csv --tune-manifest <tune>/manifest.json
```

Không commit CSV. Gói tune để ngoài repo (hoặc `backend/data/fraud/`, đã gitignore) rồi tải lên Google Drive cho bước huấn luyện.

## Giới hạn

- Dữ liệu tổng hợp tách khá sạch (BL-173); kết quả trên đây không nói gì về dữ liệu thật. Bộ kiểm khái quát (`dbs-ml-v2`) chỉ chứng minh mô hình không học thuộc một hạt giống, không phải một bộ sinh khác.
- Phần lớn các kịch bản mới là **hình dạng nhiều bước**; 15 đặc trưng lịch sử (M2) chỉ nhìn được từng người gửi, nên khả năng nhận ra vòng và gom tiền của model mốc 0 bị hạn chế. Đặc trưng đồ thị làm ở M7.
- `HN_SELF_TRANSFER` là **một** chuyển tiền giữa hai tài khoản cùng chủ trong mỗi bộ (khách đó có hai tài khoản). Tài liệu lớp đồ thị ghi «bộ lọc 1–4 không loại cạnh nào trên dữ liệu M1»; đúng gần như tuyệt đối nhưng không tuyệt đối: bộ lọc điều kiện 4 loại đúng một cạnh này.
- Nhóm kịch bản là 35% số khách khi bật `--structured`, nên số giao dịch mỗi khách (~47 trong 90 ngày) thấp hơn bộ cũ (~54).
- Số episode `HN_FAMILY_LOOP` (372 trong tune bản chính) đủ để đo báo nhầm của luật đồ thị ở mức thô, không đủ cho khoảng tin cậy chặt.
