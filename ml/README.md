# Huấn luyện & thẩm định model rủi ro giao dịch (`lgbm-v5`, ADR-21)

Thư mục này chứa pipeline huấn luyện và thẩm định ngoại tuyến (offline) cho mô hình chấm điểm rủi ro giao dịch. **Không có dịch vụ Python nào chạy ở runtime**: Python chỉ chạy ngoại tuyến để xuất `model.json` và tập đối chiếu `golden.csv`, sau đó `worker` / `worker-graph` (TypeScript) tự duyệt cây LightGBM khi chấm điểm.

- Dữ liệu hoàn toàn tổng hợp từ bộ sinh của dự án (`load-tests/fraud-dataset`). Không dùng dữ liệu cá nhân thật.
- Model chỉ **gắn cờ bất đồng bộ** sau khi sổ cái đã ghi, không bao giờ chặn giao dịch trên đường tiền.
- Không commit dữ liệu thô CSV hay notebook chứa output.

## Model đang hoạt động (ML M10 · [ADR-21](../docs/adr/0021-one-score.md))

- **Model hiện hành:** `lgbm-v5-20261205-s20261206` (một điểm duy nhất 0–100 chấm lại ở 3 mốc `t=0`, `24h`, `168h`; mở cờ từ `50`, mức cao từ `80`).
- **Tệp runtime trong backend:**
  - Model JSON: `backend/src/modules/risk/ml/models/lgbm-v5-20261205-s20261206.json`
  - Tập đối chiếu parity TypeScript ↔ Python: `backend/src/modules/risk/ml/testdata/lgbm-v5-20261205-s20261206.golden.csv`
- **Số đo & hiệu chuẩn:** `docs/components/risk/evidence/ml-metrics-lgbm-v5-marks-20261205*.json` và [marks-experiment-v4.md](marks-experiment-v4.md).

## Cấu trúc thư mục

| Tệp | Vai trò |
|---|---|
| `marks_common.py`, `marks_common_v5.py` | Tiện ích dùng chung: đặc trưng lịch sử + đồ thị, hàm ánh xạ xác suất → điểm 0–100, kiểm cổng đo |
| `train-marks-v5.py` | Huấn luyện LightGBM v5 cho 3 mốc (`0 / 24h / 168h`) |
| `rescore-marks-v5.py` | Chấm lại và hiệu chuẩn ngưỡng mở cờ / mức cao trên tập validation |
| `holdout-marks-v5.py` | Đánh giá holdout một lần (tự kiểm SHA-256 model & holdout, khóa sau khi chạy) |
| `judge-marks-v5b.py` | Tổng hợp phán quyết cổng GO/NO-GO đa hạt giống (lap 5b) |
| `make-golden-v5.py` | Sinh `golden.csv` đối chiếu độ khớp giữa LightGBM Python và bộ duyệt cây TypeScript |
| `marks-experiment-v4.md` | Nhật ký hiệu chuẩn mốc điểm & ngưỡng đã chốt cho ADR-21 |

> **Lưu ý lịch sử:** Các script thử nghiệm cũ của `v1`–`v4b` và M7 (`train.ipynb`, `train-m7.ipynb`, `holdout.py`, `holdout-m7.py`, `train-marks-v4*.py`...) đã được dọn gọn khỏi nhánh hiện hành và vẫn còn đầy đủ trong lịch sử git.
