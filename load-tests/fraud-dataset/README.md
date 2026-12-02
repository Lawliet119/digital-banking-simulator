# Bộ dữ liệu giao dịch tổng hợp

> **Status:** Implemented (NORMAL, mixed và CLI cohort tune/holdout; bàn giao #4 chưa hoàn tất) · **Owner:** Dev dataset (#6) · **Verified against code:** CLI và Node tests

Chạy bằng Node 24 tại gốc repo. Script chỉ tạo dữ liệu tổng hợp cục bộ, không kết nối backend/DB/AWS. CSV, manifest và thống kê đầu ra nằm trong `load-tests/results/` đã gitignore.

## Bộ mixed có gian lận và hard negatives

```bash
node load-tests/fraud-dataset/generate-fraud.mjs --output load-tests/results/fraud-mixed.csv
node load-tests/fraud-dataset/inspect-fraud.mjs --csv load-tests/results/fraud-mixed.csv --simulation load-tests/results/fraud-mixed.csv.simulation.json
node --test load-tests/fraud-dataset/generate.test.mjs load-tests/fraud-dataset/inspect-fraud.test.mjs load-tests/fraud-dataset/generate-fraud.test.mjs
```

Tùy chọn mixed: `--seed` (1–128 ký tự, mặc định `dbs-fraud-v1`), `--customers` (số nguyên 1.000–100.000, mặc định 2.000), `--days` (30–90, mặc định 60), `--output` (mặc định `load-tests/results/fraud-mixed.csv`). Cùng seed/tham số cho cả ba artifact bằng bytes, không phụ thuộc timezone máy hoặc output path. Tham số sai bị từ chối trước ghi file; CLI exit 1 khi generation/validation/I/O lỗi, chỉ in summary thành công sau khi ghi đủ ba file. Không coi một file ghi dở do lỗi I/O là bộ dữ liệu thành công.

| Artifact | Nội dung |
|---|---|
| `<output>` | CSV 12 cột như bộ NORMAL; `is_fraud=1` cho tám scenario fraud, `0` cho NORMAL và HN |
| `<output>.simulation.json` | Registry customer/account, thời điểm mở, vốn đầu, lương/cấp vốn và số dư cuối; chỉ phục vụ replay, không dùng làm feature scoring |
| `<output>.stats.json` | Hash CSV, số giao dịch/từng scenario, fraud rate, phân phối số tiền, hoạt động/khách/ngày và tổng bảo toàn tiền |

Inspector độc lập kiểm header/ID/owner/nhãn, thứ tự thời gian, mọi snapshot, credit và số dư cuối từ CSV + manifest. Test ngữ nghĩa từng scenario kiểm hành vi và các điều kiện v1; inspector không thay scoring runtime hoặc chứng minh recall. Tiền trên artifact là chuỗi nguyên đồng, so sánh/replay bằng BigInt. Quantile lấy phần tử tại `floor((n-1)*p)` trong dãy đã sắp, không nội suy; số giao dịch/khách/ngày cộng các tài khoản cùng chủ, theo ngày Việt Nam, gồm cả ngày/khách không giao dịch.

| Nhóm | Mô tả dành cho người dùng dữ liệu |
|---|---|
| ATO_DRAIN | Tài khoản bị chiếm đoạt và chuyển gần hết tiền cho người nhận mới |
| MULE_FANOUT | Tài khoản trung gian nhận rồi phân tán tiền |
| VELOCITY_BURST | Nhiều lệnh nhỏ trong thời gian ngắn |
| BUST_OUT | Tài khoản mới chuyển số tiền lớn ngay |
| ROUND_TRIP | Chuyển tiền qua lại để làm rối dòng tiền |
| SLOW_DRIP | Rút nhỏ dần trong nhiều ngày, ngoài tầm chủ đích của luật |
| STRUCTURING | Chia nhỏ khoản tiền dưới mốc minh họa, ngoài tầm chủ đích của luật |
| FAN_IN | Nhiều nguồn tập trung vào một tài khoản, ngoài tầm chấm phía gửi |
| HN_RENT | Tiền thuê nhà lớn, định kỳ, hợp lệ |
| HN_SELF_TRANSFER | Chuyển phần lớn số dư giữa hai tài khoản cùng chủ, hợp lệ |
| HN_NEW_SALARY | Khách mới nhận lương rồi chuyển khoản lớn, hợp lệ |
| HN_GROUP_MEAL | Chia tiền ăn cho nhiều bạn mới quen, hợp lệ |
| HN_BORROW_REPAY | Mượn và trả lại trong cùng ngày, hợp lệ |
| LAYERING_CYCLE | Tiền đi vòng qua 3–5 khách rồi quay về tài khoản đầu trong 1–48 giờ, mỗi bước bớt một ít. **Chỉ có khi `--structured`** |
| SMURF_GATHER | Chia khoản lớn thành 5–15 chặng tới các trung gian, rồi các trung gian cùng chuyển về một tài khoản gom trong 24 giờ. **Chỉ có khi `--structured`** |
| PASS_THROUGH | Nhận tiền rồi chuyển đi gần đúng số đó sau 10 phút đến 6 giờ. **Chỉ có khi `--structured`** |
| HN_FAMILY_LOOP | Gia đình chuyển qua lại, trả lại sau ít nhất 1 ngày và nhỏ hơn 3–10%, hợp lệ. **Chỉ có khi `--structured`** |

Mẫu mặc định `dbs-fraud-v1`: 73.106 giao dịch, 723 fraud (**0,989%**), đủ 8+5 nhóm. Số tiền p50 **507.000đ**, p90 **2.541.000đ**, p99 **8.960.000đ**; trung bình **0,6092 giao dịch/khách/ngày** trên 120.000 customer-days. Các tổng và phân phối đầy đủ nằm trong report, không phải số đo precision/recall/F1. Đây là ví dụ tái lập, seed khác có thống kê khác.

**Giới hạn:** 75% khách sinh background NORMAL, 25% dành cho các kịch bản; hai nhóm không chuyển qua lại. Mặc định khoảng 70–80 nghìn dòng thay vì khoảng 100 nghìn của NORMAL. Các episode và số hard negatives ít không đại diện tỉ lệ hành vi ngoài thực tế; chỉ dùng để kiểm/tune/đánh giá trên dữ liệu tổng hợp. Tỉ lệ fraud được kiểm trong 0,8–1,2%, không cắt episode hay đổi nhãn để khớp. Không phải mọi cấu hình/seed lớn đã được chạy nghiệm thu; số liệu thực tế phải đọc từ report.

**Bức tường dữ liệu:** #4 chỉ nhận mô tả tên/một câu và tập tune được giao đúng quy trình; không gửi source generator, test/oracle, manifest hoặc CSV mixed toàn bộ cho #4. CLI DBS-127 sinh hai cohort độc lập 70/30; chỉ tune được xuất mặc định. Nhãn holdout thật chưa lưu vì chưa có nơi riêng; ngày giao và xác nhận offline của #4 chưa có (BL-171). Không dùng `scenario` hoặc `is_fraud` làm feature.

## Bộ NORMAL tương thích DBS-71

Chạy tại gốc repo với Node 24:

```powershell
node load-tests/fraud-dataset/generate.mjs
node --test load-tests/fraud-dataset/generate.test.mjs
```

Mặc định tạo 2.000 khách trong 60 ngày và ghi khoảng 100.000 giao dịch vào `load-tests/results/fraud-normal.csv` (đã gitignore). Có thể dùng `--seed <chuỗi>`, `--customers <số>`, `--days <số>` và `--output <đường-dẫn>`. Cùng seed và tham số cho CSV byte-identical trên mọi máy. Lệnh in SHA-256 và thống kê phân phối, lương, số dư để kiểm nhanh.

CSV có đúng 12 cột theo thứ tự `tx_id,occurred_at,from_account,to_account,from_customer,to_customer,amount,from_balance_before,from_account_created_at,to_account_created_at,is_fraud,scenario`. Thời gian là UTC ISO 8601, tiền là số nguyên đồng, `0` nghĩa là `is_fraud=false`, `NORMAL` là giao dịch bình thường. Lương và vốn ban đầu chỉ thay đổi sổ mô phỏng, không tạo dòng CSV. Funding nội bộ đối ứng mọi số dư ban đầu và khoản lương; tổng số dư khách cộng funding luôn bằng 0.

Ví dụ đối chiếu tái lập:

```powershell
node load-tests/fraud-dataset/generate.mjs --output load-tests/results/a.csv
node load-tests/fraud-dataset/generate.mjs --output load-tests/results/b.csv
Get-FileHash load-tests/results/a.csv -Algorithm SHA256
Get-FileHash load-tests/results/b.csv -Algorithm SHA256
```

`generateDataset()` còn trả `simulation` để replay độc lập; CSV và summary CLI NORMAL giữ nguyên. SHA-256 mặc định: `60e10c49abe8a6f9377dab29b729eaaf4a0f1d1a11dadfa759d8813aa7a7476f`. Bộ NORMAL chỉ có `0,NORMAL`; dùng CLI mixed ở trên để sinh kịch bản.

Không commit CSV và không gửi source generator hoặc nhãn holdout. [Thiết kế, test và bằng chứng DBS-126](../../docs/features/DBS-126-fraud-scenarios.md); [FRAUD guide](../../docs/components/risk/FRAUD_DETECTION_GUIDE.md).

## Tune/holdout theo khách hàng (DBS-127)

```bash
node load-tests/fraud-dataset/split.mjs --tune-dir backend/data/fraud/tune-v1
node load-tests/verify-tune.mjs backend/data/fraud/tune-v1/tune.csv
node --test load-tests/fraud-dataset/split.test.mjs
```

Mặc định 4.000 khách, 60 ngày, seed `dbs-split-v1`: 2.800 khách tune và 1.200 khách holdout. `--customers` nhận 3334–100000 (mỗi cohort tối thiểu1000), `--days`30–90, `--seed`1–128 ký tự. Khách chưa giao dịch vẫn được tính trong registry. Tỉ lệ70/30 là số khách, không phải số dòng. Hai cohort sinh độc lập với seed tách namespace trước khi sinh giao dịch; cả người gửi và người nhận của từng dòng đều thuộc cùng cohort. Giữ nguyên generator DBS-126 và replay kiểm mỗi cohort. CLI không chia CSV mixed cũ: bộ mặc định có thành phần liên thông1.500/2.000 khách nên không thể tách1.400/600 mà giữ mọi giao dịch.

Output directory phải mới. Tune package chỉ có `tune.csv` (12 cột) và `manifest.json` (hash/số dòng/số khách/schema); không có source seed, simulation hoặc nhãn/ID holdout. Verifier CSV độc lập không import generator, có thể dùng để kiểm offline trước bàn giao; `scenario` và `is_fraud` chỉ là nhãn, không dùng làm feature. Con số `activeCustomers` từ CSV không tính các khách không giao dịch; count trong manifest lấy đủ registry.

Mặc định holdout chỉ ở RAM, không lưu xuống đĩa. Chỉ dùng `--private-dir <new-absolute-directory>` khi Dev dataset đã kiểm quyền và xác nhận #4 không truy cập được. Công cụ từ chối private-dir trong mọi checkout Git, qua symlink/junction hoặc lồng trong tune-dir. Mode0700/0600 có ý nghĩa trên POSIX; Windows cần ACL riêng, CLI không chứng nhận quyền truy cập. Private package có holdout CSV, simulation và manifest; không giao simulation/source/test cho #4. I/O lỗi thoát1, không báo thành công; manifest cuối là dấu hoàn tất, không dùng output dở.

Mẫu tune mặc định có101.551 dòng, 2.485 khách hoạt động trên registry2.800 khách; SHA256 `c387b43605d8a9be05dd8288490130295c6d8928c66fb2c16d2f9cbae36f1b01` (từ DBS-146; trước đó `6366f108…b122c0`). Đây là dữ liệu tổng hợp để kiểm/tune, không là bằng chứng recall hoặc nghiệm thu AWS. Cấu hình rất lớn chưa benchmark (BL-173). Theo [feature doc](../../docs/features/DBS-127-customer-split.md), còn phải có nơi giữ nhãn riêng, ngày giao tune cho #4 và xác nhận offline độc lập; nhãn chỉ được giao sau freeze theo giao thức tuần7.

## Kịch bản rửa tiền theo cấu trúc (ML M1)

`--structured` (cờ, không có giá trị; có ở `generate-fraud.mjs`, `split.mjs`, `audit-split.mjs`) bật bốn kịch bản thêm ở bảng trên. Mặc định tắt và khi đó đầu ra giữ nguyên từng byte (test `ML-M1-01` ghim hash `dbs-fraud-v1` và tune `dbs-split-v1`). Khi bật, nhóm kịch bản là 35% số khách và tám họ cũ sinh theo `budget/11`, nên tổng gian lận vẫn quanh 1%. Phải truyền cùng `--structured` cho `audit-split.mjs` như đã truyền cho `split.mjs`, nếu không audit sinh lại một cặp khác và báo `tuneMatchesRegenerated: false`.

```bash
node --max-old-space-size=8192 load-tests/fraud-dataset/split.mjs --seed dbs-ml-v1 --customers 50000 --days 90 --structured   --tune-dir <thư mục mới> --private-dir <thư mục mới ngoài mọi checkout>
```

**Giới hạn quy mô:** CSV của mỗi phần được dựng thành một chuỗi nên không quá ~1,87 triệu dòng (~34.000 khách mỗi phần); `--customers` quá ~48.000 ở `split.mjs` sẽ lỗi `Invalid string length`. Chi tiết, số liệu và hash: [03-ml-dataset](../../docs/components/fraud-dataset/03-ml-dataset.md).

## Kiểm rò rỉ và độ hợp lý của split (DBS-146)

```bash
node load-tests/fraud-dataset/audit-split.mjs [--tune-csv <tune.csv>] [--tune-manifest <manifest.json>] [--hits-out <hits.csv>]
node --test load-tests/fraud-dataset/audit-split.test.mjs
```

Sinh lại cặp cohort (holdout chỉ ở RAM), kiểm không trùng khách/tài khoản/`tx_id`, quét nguyên byte gói tune, kiểm header và manifest, tỉ lệ fraud, số tiền, giao dịch/khách/ngày, cài lại R1–R6 offline (đã đối chiếu 0 lệch với `npm run export-features` trên tune mặc định) và tìm bin lộ nhãn. In một dòng JSON; exit 1 khi kiểm bắt buộc hỏng. Seed khác: `DBS_AUDIT_SEED_FILE=<tệp>` (bỏ đúng một dấu xuống dòng cuối; từ chối BOM, ký tự điều khiển). `--hits-out` dùng luật đường dẫn của `split.mjs`. JSON có chi tiết theo kịch bản: không chuyển cho #4. Cơ chế các phát hiện và bảng *nội tại* ở [AUDIT-NOTES.md](AUDIT-NOTES.md); báo cáo công khai ở [docs/components/fraud-dataset/02-dataset-audit.md](../../docs/components/fraud-dataset/02-dataset-audit.md).

DBS-146 đổi ngày mở tài khoản của khách nhóm kịch bản (cùng phân phối với nhóm nền, suy ra bằng hash), nên byte của bộ mixed và tune mặc định đổi; số tiền, thời điểm, người nhận và mọi thống kê khác giữ nguyên. Mixed mặc định `dbs-fraud-v1` từ DBS-146: CSV `b0887ad0d613ee823d5d2c5dda9e09ffb8a9bcad8c98efba515eff62f8e25807`.
