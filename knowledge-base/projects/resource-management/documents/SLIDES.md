# w-resource-management

Dự án, task và chấm công tuần.

Tài liệu thiết kế theo CONTRACT; trạng thái triển khai xem PLAN.md.

Note: Mở đầu: worker này trả lời "ai được làm gì trên dự án nào" và "ai đã làm bao nhiêu giờ".

---

## Hai lớp phân quyền

Lớp 1 ở gateway: quyền toàn cục (RBAC).

Lớp 2 ở worker: PM, thành viên, assignee.

Note: Gateway chuyển tiếp user.permissions, worker không gọi lại w-authorization.

---

## Tin gateway: đánh đổi

| | Tin gateway | Kiểm tra lại |
|---|---|---|
| Độ trễ | Không thêm hop | +1 RPC |
| Nguồn sự thật | Một | Hai |
| Gateway bị bypass | Mất hàng rào | Còn một lớp |

Note: Nói thật điểm yếu: ai gọi thẳng cổng TCP thì tự khai quyền.

---

## Aggregate

Project nhúng members (PM ở managerId).

Task là aggregate riêng.

Note: Ranh giới giao dịch bằng ranh giới aggregate.

---

## Counter và concurrency

`$inc` upsert cho số task theo dự án.

`version` + cập nhật có điều kiện: 409 khi xung đột.

Idempotency key: retry không tạo bản thứ hai.

Note: Counter có thể có lỗ, chấp nhận được.

---

## State machine

Task: todo → in_progress ↔ in_review → done.

Timesheet: draft → submitted → approved hoặc rejected.

Khoá được suy ra từ trạng thái timesheet.

Note: Race giữa submit và ghi entry được chấp nhận trên Mongo standalone.

---

## Tuần và múi giờ

Tuần bắt đầu thứ Hai; ngày là YYYY-MM-DD.

"Hôm nay" theo APP_TIMEZONE, không theo giờ server.

Note: Giải thích ví dụ nửa đêm VN so với UTC.

---

## Chưa có sự kiện

Cần Transactional Outbox, tức replica set.

Làm sau, kèm consumer idempotent.

Note: Dual write là lý do không phát sự kiện "cho có".
