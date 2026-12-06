# Huấn luyện model rủi ro giao dịch (ML M3)

Thư mục này chỉ chứa nơi huấn luyện. **Không có dịch vụ Python nào trong hệ thống**: Python chỉ chạy một lần trên Google Colab Pro để ra `model.json`, rồi worker (TypeScript) tự duyệt cây khi chấm điểm.

- Dữ liệu hoàn toàn tổng hợp, sinh từ bộ sinh của dự án (`load-tests/fraud-dataset`). Không dùng dữ liệu ngoài.
- Model chỉ **gắn cờ** sau khi sổ cái đã ghi, không bao giờ chặn giao dịch. Chạy bóng trước. NO-GO là kết quả chấp nhận được.
- Không commit dữ liệu thô và không commit output của notebook (`train.ipynb` trong repo không có output).

## Cần những gì

> **ML M10 (2026-12-05): luật R1–R6 đã bị xóa khỏi hệ thống.** `npm run export-features` không còn chế độ `--ml` và `--ml-graph` không còn ghi hai cột `rule_v4_score`, `rule_v4_flag`. Các script `marks_common*.py`, `train-*`, `rescore-*`, `holdout*.py` ở đây là bản ghi của những lượt thí nghiệm đã chạy xong; chúng đọc các bảng xuất TRƯỚC thay đổi này (có hai cột đó, dùng làm mốc so với luật cũ) và không chạy lại trên bảng xuất mới. Model đang chạy là `lgbm-v5-20261205-s20261206`.

Hai bảng đặc trưng do `npm run export-features -- --ml` xuất ra (xem `docs/components/risk/10-ml-features.md`), mỗi bảng kèm file `.meta.json`:

| File | Vai trò | SHA-256 của file CSV |
|---|---|---|
| `ml-v1-tune-features.csv` (+ `.meta.json`) | hạt giống `dbs-ml-v1`: chia train và validation theo khách | `cb7c6b99099af3892ad4cc581cdd8d6b18581f016f617f352c6aa36f980d2fb2` |
| `ml-v2-tune-features.csv` (+ `.meta.json`) | hạt giống `dbs-ml-v2`: chưa từng huấn luyện, chỉ để đo xem số có giữ không | `3f2ff4cf89cbf1160bf6306a89a17e9f597d753b8d5822fac8a5f46bbe18f8a4` |

Mỗi file CSV khoảng 300 MB. Notebook tự kiểm `featureVersion`, danh sách và thứ tự 15 cột, số dòng, rồi in hash của file để so với bảng trên. Lệch thì dừng.

## Chạy trên Colab

1. Trên Google Drive, tạo thư mục `dbs-ml` ở **My Drive** (đường dẫn `MyDrive/dbs-ml`) và tải bốn file ở bảng trên vào đó.
2. Mở [Google Colab](https://colab.research.google.com), **File → Upload notebook**, chọn `ml/train.ipynb`.
3. **Runtime → Change runtime type**: CPU (không cần GPU), bật **High-RAM** nếu có.
4. **Runtime → Run all**. Cho phép Colab truy cập Drive khi được hỏi. Không cần sửa ô nào.
5. Kết quả nằm ở `MyDrive/dbs-ml/out/`:
   - `model.json`: model LightGBM (`dump_model()` cộng khối `meta`), nhắm dưới 2 MB;
   - `metrics.json`: mọi số đo, kể cả khoảng tin cậy bootstrap;
   - `golden.csv`: 1.000 dòng validation kèm xác suất và ba đặc trưng đóng góp lớn nhất, để unit test M4 đối chiếu bộ duyệt cây TypeScript;
   - `shap_importance.png`: độ quan trọng SHAP.
6. Tải bốn file này về máy và báo lại thư mục chứa chúng. Từ đó đi tiếp M4 (chấm điểm trong worker, chạy bóng). Đừng sửa các file này bằng tay.

Thời gian chạy trọn trên Colab chưa được đo. Bản thử cục bộ trên mẫu 10% số khách chạy trong vài phút; bản đầy đủ có khoảng 10 lần số dòng.

## Kết quả đã có trong repo

Lần chạy ngày 2026-12-02 (model `lgbm-v1-20261202`): model ở `backend/src/modules/risk/ml/models/`, dữ liệu đối chiếu ở `backend/src/modules/risk/ml/testdata/`, số đo ở `docs/components/risk/evidence/`, báo cáo ở [`10-ml-evaluation.md`](../docs/components/risk/10-ml-evaluation.md).

## Holdout (đã chạy một lần, đừng chạy lại)

`ml/holdout.py` chấm điểm bảng đặc trưng của holdout bằng model và ngưỡng đã đóng băng ở M3: nó kiểm hash của model, ngưỡng và hash của holdout rồi mới đo, và **ghi file khóa** để lần chạy thứ hai dừng ngay. Nó không huấn luyện gì và không có tham số để chỉnh sau khi xem số.

Đã chạy một lần ngày 2026-12-03, kết quả NO-GO: [ADR-19](../docs/adr/0019-ml-risk-scoring.md), số ở `docs/components/risk/evidence/ml-holdout-lgbm-v1-20261202.json`. Holdout nằm ngoài repo và đã dùng; một model mới (ví dụ có đặc trưng đồ thị, M7) phải qua cổng với **holdout mới**.

## Notebook làm gì

1. Đọc hai bảng, kiểm hợp đồng cột (danh sách 15 tên được dán từ `ML_FEATURE_NAMES`).
2. Chia train và validation **theo khách gửi** bằng đúng công thức của `isTrainCustomer`
   (`backend/src/modules/risk/evaluation/customer-split.ts`), hạt giống `dbs-ml-v1`. Có ô kiểm: năm khách mẫu phải ra đúng phần như hàm TypeScript (xem mục dưới).
3. Model chỉ nhận đúng 15 cột. Bỏ `tx_id`, `from_customer`, `scenario`, `rule_v4_score`, `rule_v4_flag`, `is_laundering`.
4. Mô hình mốc là hồi quy logistic; mô hình chính là LightGBM `binary`, dừng sớm theo PR-AUC trên 20% khách của **train** (không bao giờ dùng validation để dừng sớm).
5. **Ngưỡng chọn trên train**: ngưỡng thấp nhất mà cờ gộp (luật v4 hoặc model) còn ≤ 20 trên 1.000 giao dịch. Kế hoạch viết "ngưỡng lớn nhất sao cho cờ ≤ 20 và recall cao nhất"; hai vế chỉ nhất quán với cách đọc này, vì cờ gộp tăng khi ngưỡng giảm.
6. Đo **một lần** trên validation, rồi trên bộ hạt giống khác: recall tổng, recall trong phạm vi, recall theo từng kịch bản, precision, PR-AUC, cờ trên 1.000, so với luật v4 trên **cùng** dòng. Khoảng tin cậy 95% của chênh recall bằng bootstrap theo khách (2.000 lần, hạt giống cố định).
7. SHAP, rồi ghi `model.json`, `metrics.json`, `golden.csv`. Nếu `dump_model()` lớn hơn 2 MB thì cắt bớt cây và dùng đúng model đã cắt cho mọi bước sau.

## Đọc kết quả thế nào

Dữ liệu là tổng hợp và các kịch bản gian lận có hình dạng rõ, nên **điểm số rất cao không chứng minh model tốt ngoài đời thật**. Bản thử trên mẫu 10% đã cho điểm gần như hoàn hảo, đúng giới hạn mà kế hoạch đã nêu (dữ liệu tổng hợp tách sạch, BL-173). Báo cáo `docs/components/risk/10-ml-evaluation.md` (viết sau khi có kết quả thật) phải nói rõ điều này, và so sánh với luật v4 luôn trên đúng cùng dòng.

Cổng bật model (kế hoạch mục 2) đo ở notebook gồm ba điều kiện, `metrics.json` ghi `gate` cho từng điều kiện:
recall tổng cao hơn luật v4 ít nhất 10 điểm phần trăm và khoảng tin cậy 95% của chênh lệch không chứa 0; recall trong phạm vi không thấp hơn luật; cờ gộp ≤ 20 trên 1.000. Độ trễ, giải thích và danh sách đặc trưng cấm đo ở chặng khác. Qua cổng này **chưa** có nghĩa là bật: còn holdout một lần ở M6.

## Kiểm công thức chia khách với hàm TypeScript

Năm khách mẫu trong ô 2 được in bằng chính hàm `isTrainCustomer`. Muốn in lại, chạy trong thư mục `backend` (đã có `node_modules`), thay đường dẫn bảng đặc trưng nếu cần:

```ts
// src/tmp-splitcheck.ts (xóa sau khi chạy)
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { isTrainCustomer } from './modules/risk/evaluation/customer-split';

(async () => {
  const seen: string[] = [];
  const rows = createInterface({ input: createReadStream('<đường dẫn>/ml-v1-tune-features.csv') });
  let first = true;
  for await (const line of rows) {
    if (first) { first = false; continue; }
    const customer = line.split(',')[1]; // cột from_customer
    if (!seen.includes(customer)) seen.push(customer);
    if (seen.length >= 400) break;
  }
  const train = seen.filter(c => isTrainCustomer('dbs-ml-v1', c)).slice(0, 3);
  const validation = seen.filter(c => !isTrainCustomer('dbs-ml-v1', c)).slice(0, 2);
  console.log(JSON.stringify([...train, ...validation].map(c => [c, isTrainCustomer('dbs-ml-v1', c) ? 'train' : 'validation'])));
})();
```

```bash
npx ts-node -r tsconfig-paths/register src/tmp-splitcheck.ts
```

## Chạy thử cục bộ (không bắt buộc)

Notebook đọc ba biến môi trường để chạy được ngoài Colab trên mẫu nhỏ: `DBS_ML_DATA_DIR` (thư mục chứa bảng đặc trưng), `DBS_ML_OUT_DIR` (nơi ghi kết quả), `DBS_ML_SMOKE_SHARE` (phần khách giữ lại, ví dụ `0.1`). Khi `DBS_ML_SMOKE_SHARE` nhỏ hơn 1, các file ra có tiền tố `smoke-` và **không** được dùng làm model.

## Chặng M7: 20 đặc trưng (lịch sử + đồ thị mốc 24 giờ)

Sau khi lớp đồ thị Neo4j (G0–G5) hoàn tất, pipeline huấn luyện model `featureVersion: 2` gồm 15 đặc trưng lịch sử + 5 đặc trưng đồ thị tại `as_of = t + 24h`:

1. **Xuất bảng 20 đặc trưng** (chạy từ `backend/`, có thể ghép trực tiếp từ Neo4j qua `--graph-features` hoặc tính bằng bản tham chiếu `GraphIndex`):
   ```bash
   NODE_OPTIONS=--max-old-space-size=8192 npm run export-features -- \
     --ml-graph --as-of-hours 24 \
     --input <thư mục ngoài repo>/ml-v1-tune/tune.csv \
     --output <thư mục ngoài repo>/features/ml-v1-tune-ml-graph-24h.csv
   ```
   Làm tương tự cho `ml-v2-tune/tune.csv`. Để so sánh mốc 0 và mốc 24 giờ, chạy thêm với `--as-of-hours 0`.
2. **Huấn luyện trên Colab Pro**: tải hai bảng 20 đặc trưng (kèm `.meta.json`) lên `MyDrive/dbs-ml/`, mở `ml/train-m7.ipynb` và **Run all**. Notebook so sánh trực tiếp model 15 đặc trưng và 20 đặc trưng trên cùng tập validation (kể cả số cờ nhầm `HN_FAMILY_LOOP`) rồi xuất `lgbm-v2-<ngày>.json`, `metrics-v2.json`, `lgbm-v2-<ngày>.golden.csv`, `shap_importance_v2.png`.
3. **Holdout mới một lần (`ml/holdout-m7.py`)**: sinh một bộ holdout **hạt giống mới** (ví dụ `dbs-ml-v3`, không bao giờ dùng lại holdout đã khóa của M6 — script tự từ chối hash M6), xuất bảng 20 đặc trưng mốc 24 giờ rồi chạy `ml/holdout-m7.py` đúng một lần.
4. **Đưa vào worker**: đặt `lgbm-v2-<ngày>.json` vào `backend/src/modules/risk/ml/models/` và bật khối `delayedMl` trong bộ luật (`shadow: true`). Worker tự kiểm `featureVersion === 2` và ghi kết quả bóng mốc 24 giờ vào bảng `delayed_risk_scores` mà không sửa `risk_decisions` hay `fraud_flags`.

## Holdout M7 (đã chạy một lần, đừng chạy lại)

`ml/tune-threshold-m7.py` chọn lại ngưỡng của `lgbm-v2-20261203` trên phần validation (không huấn luyện lại); `ml/holdout-m7.py` đo model với ngưỡng đã đóng băng trên holdout hạt giống `dbs-ml-v3`, đã chạy một lần ngày 2026-12-04, kết quả GO. Số ở `docs/components/risk/evidence/ml-holdout-lgbm-v2-20261203.json`. Một ngưỡng hay model khác phải qua holdout mới.
