# Demo giao diện v2 · Từ đăng ký bằng CCCD tới tra một giao dịch

> **Status:** Active (diễn tập trọn trên AWS qua CloudFront ngày 2026-11-29, image `3e076adb`, 14 bước đạt, 0 lỗi 5xx; chưa quay). **Cập nhật 2026-12-06:** mục D, E, G và phần hỏi đáp viết lại theo ADR-21 (một điểm 0–100, không còn luật); chưa diễn tập lại trọn kịch bản này trên bản mới (kiểm chức năng cờ MODEL trên AWS ngày 06/12 đạt 7/7 nhưng dùng dữ liệu riêng, không phải chuyển 20.000.000 ở mục C) · **Owner:** Dev · **Chuẩn bị môi trường:** [demo-checklist.md](../runbooks/demo-checklist.md) · **Bản API bằng `curl`:** [demo-midterm-end-to-end.md](demo-midterm-end-to-end.md)

Một lượt khoảng 15 phút, chỉ dùng trình duyệt, theo đúng một câu chuyện: một khách mới mở tài khoản bằng CCCD, được nạp tiền, chuyển gần hết số dư cho người khác; hệ thống chuyển tiền ngay nhưng gắn cờ cho nhân viên xem; nhân viên kết luận và khóa xem xét tài khoản; kiểm toán viên truy lại cả chuỗi bằng một mã. Mỗi bước có **điều cần nói**, **thấy gì** và **nếu lệch**.

## Chuẩn bị

- Môi trường theo [demo-checklist](../runbooks/demo-checklist.md) mục 1 đến 5, link web `<web_url>`.
- Bốn tab trình duyệt (mỗi tab một phiên): tab **Khách mới** (chưa đăng nhập), **Minh Anh** (`customer1`), **Nhân viên** (`operator`), **Kiểm toán** (`auditor`); tab **Quản trị** (`admin`) mở ở phần G. Mật khẩu đọc từ secret `dbs/dev/demo-accounts` trên máy riêng.
- Thư mục ảnh `frontend/id-card-samples/` vừa sinh (`npm run id-card:samples`): `hop-le-nam-1992.png` (Phạm Minh Khang), `chua-du-18-tuoi.png`, `khong-phai-qr-cccd.png`.
- Ở tab Minh Anh, ghi lại **số tài khoản thanh toán** (trên thẻ «Thanh toán», 12 chữ số): đây là người nhận ở phần C.

## A. Khách mới đăng ký bằng QR CCCD (4 phút)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| A1 | Tab Khách mới: `<web_url>` (trang giới thiệu) → **Đăng nhập** → «Chưa có tài khoản? **Mở tài khoản**» (hoặc thẳng `<web_url>/signup`). Nhập email thật, số điện thoại, mật khẩu | Thanh bước «Tài khoản → Mã email → CCCD → Kiểm tra» | Đăng nhập do Cognito giữ, mật khẩu đi bằng SRP, không qua máy chủ của mình (ADR-06) |
| A2 | Nhập mã 6 số nhận qua email | Sang bước «Xác minh danh tính» | Email đã xác minh; chưa có hồ sơ khách nên chưa vào được trang tài khoản |
| A3 | Chọn `khong-phai-qr-cccd.png` | Báo ngay «Mã QR này không phải mã trên CCCD gắn chip.» | Ảnh **chỉ đọc trên trình duyệt**, không tải lên máy chủ |
| A4 | Chọn `chua-du-18-tuoi.png` → xem trước → **Thông tin đúng, hoàn tất đăng ký** | Thẻ xem trước đủ thông tin; bấm xác nhận thì báo «Bạn cần đủ 18 tuổi để mở tài khoản.» kèm mã truy vết | Trình duyệt chỉ đọc; **API kiểm lại** mọi quy tắc (mã tỉnh, chữ số thế kỷ và giới tính khớp ngày sinh, đủ 18 tuổi, ngày cấp) |
| A5 | **Chọn ảnh khác** → `hop-le-nam-1992.png` → kiểm thẻ → nhập **Mã PIN giao dịch** (thử `111111` để thấy bị từ chối, rồi đặt một mã khác, ví dụ `482915`) → xác nhận | «Chào Phạm Minh Khang · Đã xác minh CCCD», «Tài khoản thanh toán 1000 0000 00xx đã được mở sẵn» | PIN phải đúng 6 số và không quá dễ đoán (số giống nhau, dãy liên tiếp, ngày sinh): form chặn ngay, API kiểm lại (ADR-18). Họ tên lấy từ thẻ, khách không tự gõ. Số CCCD chỉ lưu HMAC và 4 số cuối; một thẻ chỉ mở một khách (thử lại cùng ảnh ở khách khác sẽ báo trùng) |
| A6 | **Vào trang tài khoản** → menu **Hồ sơ** | Số dư 0 ₫; trang hồ sơ có số CCCD che `•••• •••• xxxx` | |

**Nếu lệch:** không nhận được email trong 1 phút thì xem thư rác; mã sai ba lần thì Cognito tạm khóa, dùng email khác. Thẻ báo «đã dùng» thì chạy lại `npm run id-card:samples`.

## B. Nhân viên nạp tiền tại quầy (1 phút)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| B1 | Tab Nhân viên → **Nạp tiền** → nhập số tài khoản của khách mới → **Tìm** | Tên chủ «Phạm Minh Khang» để đối chiếu | Nhân viên không sửa số dư: nạp là một giao dịch từ tài khoản SYSTEM `funding`, bút toán kép (ADR-09) |
| B2 | Số tiền `21.000.000` → **Nạp tiền** | «Đã nạp 21.000.000 ₫» | Mỗi lần bấm mang một `Idempotency-Key`: bấm hai lần cũng chỉ nạp một lần (ADR-05) |

## C. Khách chuyển gần hết số dư (2 phút)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| C1 | Tab Khách mới → **Chuyển tiền** → số tài khoản của Minh Anh → **Kiểm tra** | Tên người nhận «Nguyễn Minh Anh» | Tra người nhận trước khi chuyển, tránh chuyển nhầm |
| C2 | Số tiền `20.000.000`, nội dung `PHAM MINH KHANG chuyen tien thue nha` → **Tiếp tục** → nhập **mã PIN**: thử một mã **sai** (báo «còn 4 lần thử», tiền chưa trừ) rồi mã đúng → **Chuyển** | Trạng thái **Hoàn tất**, biên nhận, số dư còn 1.000.000 ₫ | Mã PIN được kiểm **trước** transaction của lệnh: sai thì không tạo lệnh và không mất mã yêu cầu, 5 lần sai khóa 15 phút (ADR-18). Chuyển tiền **đồng bộ** trong một transaction: khóa hai tài khoản theo thứ tự id (ADR-04), ghi bút toán, ghi sự kiện vào outbox cùng transaction (ADR-03) |
| C2b | Tab Minh Anh → **Tài khoản** → lịch sử | Dòng nhận tiền có cột **Nội dung** `PHAM MINH KHANG chuyen tien thue nha` | Cả người gửi và người nhận đều thấy nội dung chuyển khoản; nó không đi vào sự kiện hay nhật ký |
| C3 | Tab Minh Anh → **Thông báo** | «Tài khoản của bạn vừa nhận tiền · Từ Phạm Minh Khang · +20.000.000 ₫» | Thông báo đi đường bất đồng bộ: outbox → SQS → worker, vài trăm mili giây |

## D. Cờ gian lận và review (3 phút)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| D1 | Tab Nhân viên → **Cờ gian lận** | Dòng «Phạm Minh Khang → Nguyễn Minh Anh · 20.000.000 ₫ · điểm · mức · Chưa review», cột nguồn «Model» (trang tự cập nhật mỗi 10 giây). Cờ chỉ có khi điểm model từ 50 trở lên; lần kiểm 06/12 trên AWS ra điểm 54 đến 78 cho các giao dịch kiểu này | Chấm điểm chạy **sau** khi tiền đã chuyển, không làm chậm giao dịch; SLO giao dịch → cờ p95 < 5 giây, đo dưới tải ở [báo cáo 11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) |
| D2 | Mở dòng đó | **Một điểm** 0–100 và mức (Trung bình từ 50, Cao từ 80); «**Ba lý do chính**» (nhãn tiếng Việt, mỗi lý do làm tăng hay giảm điểm); «**Điểm theo mốc**»: mốc 0 đã xong, mốc 1 ngày và 7 ngày còn chờ nếu chưa tới giờ | Một model chấm cả ba mốc bằng một điểm, không còn luật cộng trọng số; model chạy trong tiến trình, không gọi API bên ngoài, dữ liệu không rời hệ thống. Mốc 24 giờ nén còn 3 phút và 168 giờ còn 21 phút khi stack đặt `GRAPH_DELAYED_MARK_MS=180000`, `GRAPH_DELAYED_MARK_168_MS=1260000` (ADR-21) |
| D3 | Chọn **Gian lận thật** → **Gửi review** | «Cờ này đã được review.» | Mỗi cờ review một lần; hệ thống **không tự khóa** tài khoản, người quyết. Muốn kết luận cả đường dây thì dùng màn đồ thị ở mục E |
| D4 | Tab Khách mới → mở lại biên nhận giao dịch | Không có chữ nào về cờ | Khách không bao giờ thấy cờ (AC-10.2) |

## E. Khóa tài khoản và thu hồi phiên (2 phút)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| E1 | Tab Nhân viên (maker) → **Tìm tài khoản** → số tài khoản khách mới → **Khóa xem xét** → trong hộp form chọn lý do, checker → **Gửi** → **Đóng** | Trạng thái **Bị khóa**, checker có một task | Không ai tự khóa một mình: maker mở, checker được chỉ định quyết |
| E2 | Tab Khách mới → bấm **Chuyển tiền** | Bị đưa về màn đăng nhập: «Phiên đã hết hạn hoặc bị thu hồi» | Khóa là thu hồi **mọi** phiên ngay (mốc thu hồi trong Valkey), không đợi token 15 phút hết hạn |
| E3 | Tab checker → **My Tasks** → mở task → **Bỏ khóa** (hoặc **Khóa thật**, vĩnh viễn: dùng khách bỏ đi) | **Hoạt động** | Khóa thật không mở lại được, kể cả bằng API (ADR-26) |
| E4 | Tab Nhân viên → **Cảnh báo rửa tiền** → mở một cảnh báo (dữ liệu từ `seed-ml-marks.mjs`, chu trình B→C→A) → **Đã xem xét** hoặc **Bỏ qua đường dây** → xác nhận | Alert chuyển sang REVIEWED hoặc DISMISSED | «Bỏ qua đường dây» thì cờ mở thành «Báo nhầm»; muốn khóa thì khóa xem xét từng tài khoản |
| E5 (tùy chọn, làm giữa E2 và E3) | Tab Khách mới → đăng nhập lại khi tài khoản còn bị khóa | Chỉ còn hộp thoại tạm khóa với nút «Quay lại»; API trả `403 ACCOUNT_SUSPENDED` cho mọi route khách | Khách bị khóa không thao tác được; không còn tạo thêm lệnh bị từ chối `ACCOUNT_NOT_ACTIVE` |

## F. Kiểm toán viên truy một giao dịch (2 phút)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| F1 | Tab Kiểm toán → **Nhật ký kiểm toán** → Hành động `transfer` → **Tra cứu** → bấm thời điểm của dòng chuyển 20.000.000 | Bản ghi đầy đủ, có `correlationId` | Mỗi request mang một mã truy vết, đi theo sự kiện qua SQS và worker |
| F2 | Dán mã đó vào **Mã truy vết** → **Tra cứu** | Một chuỗi: `transfer` (customer) → `fraud.flagged` (worker) → `notification.sent` (worker) → `fraud_flag.view`, `fraud_flag.review` (operator) | Nhật ký chỉ cho ghi thêm (trigger chặn sửa, xóa); kiểm toán viên không có nút ghi nào |

## G. Quản trị cấu hình chấm điểm (1 phút, tùy thời gian)

| Bước | Làm | Thấy gì | Điều cần nói |
|---|---|---|---|
| G1 | Tab Quản trị (`admin`) → **Cấu hình chấm điểm** | Phiên bản đang hiệu lực (7, `model_only`); khung «Ngưỡng gắn cờ» (Trung bình từ 50, Cao từ 80); khung «Model một điểm» với mã model `lgbm-v5-20261205-s20261206` và ba mốc; nút «Xem danh sách mô hình» | Cấu hình có phiên bản, chỉ thêm mới, kiểm hợp lệ ở server; worker nhận phiên bản mới trong ≤ 60 giây. Không còn thẻ luật: chỉ model, ngưỡng và mốc |
| G2 | (không lưu) **Tạo phiên bản mới** | Cảnh báo đóng băng cấu hình, ô JSON | Đổi cấu hình là một hành động có kiểm toán, không phải sửa code |

## Câu hỏi hay gặp

- **Hai người bấm chuyển cùng lúc, hoặc mạng rớt rồi bấm lại?** Idempotency-Key và khóa hàng; bài `duplicate` của [08](../components/load-tests/08-ket-qua-tai-giao-dien-v2-2026-11-29.md) gửi 10 bản trùng song song × 61 lần: đúng một giao dịch mỗi khóa.
- **Tải?** Bản đo mới nhất ([báo cáo 11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md), AWS, 2026-12-06): 250 RPS đạt đủ NFR (chuyển tiền p95 79 ms, đọc p95 tối đa 67 ms), 0 lỗi tới 400 RPS, điểm gãy khoảng 425–450 RPS, hồi phục ngay; chấm lại mốc 24 giờ và 168 giờ đạt 100%.
- **Sao không dùng AI bên ngoài?** Dữ liệu giao dịch không rời hệ thống: một model gradient boosting (`lgbm-v5`) chạy ngay trong worker, huấn luyện ngoài và đóng gói theo image. Sáu luật cũ đã bị bỏ (ADR-21) vì model đạt chỉ tiêu cờ ≤ 20 trên 1.000 giao dịch ở holdout (14,54 / 14,81 / 15,90) với recall 1,0000; lịch sử ở ADR-16, 19, 20.
