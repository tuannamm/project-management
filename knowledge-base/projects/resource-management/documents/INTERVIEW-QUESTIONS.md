# Câu hỏi phỏng vấn — w-resource-management

Che đáp án, nói thành tiếng 60–90 giây: bối cảnh → lựa chọn → đánh đổi → giới hạn. Chỉ đánh dấu đã thuộc khi trả lời được câu hỏi phụ.

## Phần A. Phân quyền

### Hai lớp và niềm tin vào gateway

- [ ] 🟢 Vì sao phân quyền chia hai lớp? · 📚 #0
  *Ý chính:* Lớp toàn cục (RBAC) trả lời "loại người nào làm được loại việc nào" và nằm ở gateway; lớp theo tài nguyên (PM, thành viên, assignee) phụ thuộc dữ liệu dự án nên chỉ worker biết.
- [ ] 🟡 Vì sao không cho worker gọi lại w-authorization? · 📚 #1
  *Ý chính:* Tránh thêm một hop mỗi request và hai nguồn sự thật có thể lệch cache. Gateway chuyển tiếp tập quyền đã giải quyết (`user.permissions`), worker dùng cho quy tắc theo dữ liệu.
- [ ] 🔴 Tin gateway có rủi ro gì, giảm nhẹ ra sao? · 📚 #1
  *Ý chính:* Ai gọi thẳng cổng TCP của worker thì tự khai quyền. Giảm nhẹ: mạng nội bộ, gateway luôn tự dựng `user` (client không chèn được), worker validate input và tự kiểm tra quy tắc dữ liệu. Production: mTLS hoặc ký envelope.
- [ ] 🟡 Vì sao người không thấy dự án nhận 404 chứ không phải 403? · 📚 #0
  *Ý chính:* 403 lộ rằng dự án tồn tại. 404 cho người không được thấy; 403 chỉ khi đã thấy nhưng không được ghi.

## Phần B. Mô hình dữ liệu

### Aggregate và counter

- [ ] 🟡 Vì sao members nhúng trong Project còn Task tách riêng? · 📚 #2
  *Ý chính:* Members ít, cùng vòng đời, cần bất biến nguyên tử trong một document. Task không giới hạn số lượng, ghi độc lập và liên tục, truy vấn theo assignee/status, nên là aggregate riêng.
- [ ] 🔴 Gỡ thành viên đụng cả Project lẫn Task, xử lý sao? · 📚 #2, #5
  *Ý chính:* Chuyển task mở → gỡ member → quét lại chuyển nốt: nhiều bước, không nguyên tử trên Mongo standalone. Lượt quét thu hẹp khe hở; một lần gán xen sau lượt quét vẫn có thể lọt, được chấp nhận. Chạy lại an toàn.
- [ ] 🟡 Làm sao sinh `PM-12` an toàn khi nhiều request song song? · 📚 #3
  *Ý chính:* `findOneAndUpdate` với `$inc` và upsert trên `task_counters` là nguyên tử; unique index `(projectId, number)` là lưới an toàn. Có thể có "lỗ" trong dãy số, không sao.
- [ ] 🟢 Vì sao counter ở collection riêng? · 📚 #3
  *Ý chính:* Không đụng `version` của dự án mỗi lần tạo task, và `$inc` trên document nhỏ rẻ, ít xung đột.

## Phần C. Độ tin cậy

### Concurrency và idempotency

- [ ] 🟡 Optimistic concurrency hoạt động thế nào ở đây? · 📚 #4
  *Ý chính:* Mỗi aggregate có `version`; ghi bằng cập nhật có điều kiện `{_id, version}` rồi `$inc` version. Không khớp thì 409 `CONCURRENT_UPDATE`. `version` trong PATCH là tuỳ chọn.
- [ ] 🔴 Khi nào chọn pessimistic lock thay vì optimistic? · 📚 #4
  *Ý chính:* Khi xung đột thường xuyên hoặc chi phí làm lại cao. Ở đây xung đột hiếm nên optimistic rẻ hơn và không có nguy cơ giữ khoá.
- [ ] 🟡 Idempotency key giải quyết vấn đề gì và lưu thế nào? · 📚 #4
  *Ý chính:* Client retry sau timeout không tạo bản thứ hai. Lưu key trên document với unique partial index `(createdBy, idempotencyKey)`; lặp lại trả về tài nguyên đã tạo.
- [ ] 🔴 Idempotency key hiện chưa xử lý trường hợp nào?
  *Ý chính:* Cùng key nhưng payload khác (không so sánh), và key không hết hạn (không TTL). Có thể thêm hash payload và TTL.

## Phần D. Nghiệp vụ

### State machine, khoá, múi giờ

- [ ] 🟢 Kể luồng trạng thái của task và timesheet. · 📚 #5
  *Ý chính:* Task: todo → in_progress ↔ in_review → done, done mở lại về in_progress chỉ PM/manage-all. Timesheet: draft → submitted → approved/rejected, rejected → submitted, approved → draft (reopen).
- [ ] 🟡 Vì sao khoá timesheet được "suy ra" thay vì lưu cờ `locked`? · 📚 #5
  *Ý chính:* Một nguồn sự thật: khoá = trạng thái timesheet của tuần là submitted/approved. Reject/reopen tự mở khoá, không có cờ nào lệch.
- [ ] 🔴 Race giữa submit và ghi entry là gì, vì sao chấp nhận? · 📚 #5
  *Ý chính:* Kiểm tra khoá rồi ghi là hai bước; submit xen vào thì entry lọt vào tuần đã nộp. Mongo standalone không có transaction. Cửa sổ hẹp, thường cùng một người, vẫn hiện ở màn hình duyệt. Chữa đúng bằng replica set + transaction.
- [ ] 🟡 Vì sao tuần bắt đầu thứ Hai và `weekStart` phải là thứ Hai? · 📚 #6
  *Ý chính:* Chuẩn ISO, khớp lịch làm việc VN; một ngày chỉ thuộc đúng một tuần, entry lưu sẵn `weekStart`. Sai thì 400 `INVALID_WEEK`.
- [ ] 🔴 "Hôm nay" tính theo múi giờ nào và vì sao? · 📚 #6
  *Ý chính:* `APP_TIMEZONE` (mặc định Asia/Ho_Chi_Minh), không theo giờ server. Server thường chạy UTC nên quanh nửa đêm VN sẽ chặn nhầm hoặc cho phép nhầm ngày tương lai.
- [ ] 🟡 Vì sao người duyệt không được duyệt timesheet của chính mình? · 📚 #5
  *Ý chính:* Tách người làm khỏi người duyệt (separation of duties); trả 403 `SELF_APPROVAL_FORBIDDEN` kể cả khi có quyền `timesheets:approve`.

## Phần E. Kiến trúc và mở rộng

### Sự kiện và outbox

- [ ] 🟡 Vì sao vòng này chưa phát sự kiện RabbitMQ? · 📚 #7
  *Ý chính:* Chưa có consumer; phát sự kiện mà không có outbox là dual write dễ mất hoặc ma sự kiện. Làm sau, kèm outbox.
- [ ] 🔴 Khi thêm sự kiện, thiết kế đúng là gì và vướng điểm nào của hạ tầng? · 📚 #7
  *Ý chính:* Transactional Outbox: ghi sự kiện cùng giao dịch với nghiệp vụ, relay đẩy broker, consumer idempotent (at-least-once). Cần transaction đa document, tức chuyển Mongo sang replica set.
- [ ] 🟢 Vì sao dùng UUID v4 làm `_id` và sinh ở ứng dụng? · 📚 #2, #4
  *Ý chính:* ID có sẵn trước khi ghi nên idempotency và tham chiếu chéo đơn giản; không lộ thứ tự tạo như số tăng dần.
