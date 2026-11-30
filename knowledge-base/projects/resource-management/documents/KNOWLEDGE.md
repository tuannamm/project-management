# w-resource-management — sổ tay thiết kế

Sổ tay để ôn và thuyết trình về worker quản lý dự án, task và chấm công: vì sao phân quyền hai lớp, tin gateway đến đâu, thiết kế aggregate, counter, concurrency, idempotency, state machine, múi giờ, và vì sao chưa có sự kiện. Đây là **tài liệu thiết kế theo CONTRACT**; code là minh họa, tiến độ triển khai xem `PLAN.md`. Trạng thái 📖 nghĩa là tài liệu, không khẳng định bạn đã thuộc.

## Bảng tiến độ

| # | Chủ đề | Nhóm | Trạng thái |
|---|---|---|---|
| 0 | Hai lớp phân quyền | Phân quyền | 📖 |
| 1 | Tin gateway hay phòng thủ nhiều lớp | Phân quyền | 📖 |
| 2 | Aggregate: Project nhúng members, Task tách riêng | Dữ liệu | 📖 |
| 3 | Counter theo dự án với `$inc` | Dữ liệu | 📖 |
| 4 | Optimistic concurrency và idempotency key | Độ tin cậy | 📖 |
| 5 | State machine, khoá timesheet suy ra và race chấp nhận | Nghiệp vụ | 📖 |
| 6 | Tuần và múi giờ | Nghiệp vụ | 📖 |
| 7 | Vì sao chưa có sự kiện: outbox | Kiến trúc | 📖 |

## 0. Hai lớp phân quyền

- **Lớp 1, toàn cục (RBAC)**: "bạn có quyền `projects:create` không?" Trả lời bằng role → permission, không cần biết dự án nào. Gateway thực thi qua `x-required-permissions`.
- **Lớp 2, theo tài nguyên**: "bạn có là PM của dự án này không? có là thành viên không? task này có phải của bạn không?" Câu trả lời nằm trong **dữ liệu** của dự án, nên chỉ worker biết.

Ví dụ `PATCH /projects/{id}`: gateway không đòi quyền nào (`[]`), worker quyết định: `projects:manage-all` **hoặc** là PM của dự án. Vì vậy cần gateway chuyển tiếp tập quyền đã giải quyết (`user.permissions`) để worker khỏi hỏi lại w-authorization.

| Tình huống | Kết quả |
|---|---|
| Không thấy dự án (không phải thành viên, không có `read-all`) | `404 PROJECT_NOT_FOUND` — không lộ sự tồn tại |
| Thấy dự án nhưng không được ghi | `403 FORBIDDEN` |

Các kiểm tra "được thấy / được quản lý dự án" nằm trong **một hàm policy thuần** (`canSeeProject`, `canManageProject`), không rải ở handler. Quy tắc đã chốt: được xem = `read-all` hoặc `manage-all` hoặc PM/thành viên (`manage-all` bao hàm xem; `read-all` một mình chỉ đọc). Gom một chỗ để đổi quy tắc chỉ là sửa một dòng.

> Nói khi phỏng vấn: RBAC trả lời "loại người nào làm được loại việc nào"; lớp 2 trả lời "với *đối tượng này* thì sao" (thường gọi là ownership/ABAC nhẹ). Cần cả hai.

## 1. Tin gateway hay phòng thủ nhiều lớp

**Quyết định (D1)**: worker **tin** `user.permissions` do gateway gửi, không gọi lại w-authorization.

| | Chỉ tin gateway | Worker kiểm tra lại (defence in depth) |
|---|---|---|
| Độ trễ | Không thêm hop | +1 RPC mỗi request (hoặc cache thêm) |
| Nguồn sự thật | Một | Hai, có thể lệch (cache) |
| Nếu gateway bị bypass/lỗi cấu hình | Mất hết hàng rào | Còn một lớp nữa |
| Độ phức tạp | Thấp | Cao: worker phụ thuộc runtime vào w-authorization |

Vì sao chấp nhận: worker chỉ nhận request từ mạng nội bộ qua TCP, gateway **luôn tự dựng** `user` (client không thể chèn `permissions`), và đây là dự án học tập. Phần giảm nhẹ: worker vẫn tự kiểm tra mọi quy tắc theo dữ liệu nó sở hữu (thành viên, PM, assignee), và validate mọi input.

Điểm yếu phải nói thật: nếu ai đó gọi được thẳng cổng TCP của worker thì tự khai quyền tuỳ ý. Production cần thêm mTLS hoặc mạng cách ly, hoặc ký/cap quyền trong envelope.

## 2. Aggregate: Project nhúng members, Task tách riêng

- **Project** là aggregate gồm danh sách `members` **nhúng** (PM nằm riêng ở `managerId`, không nằm trong `members`). Lý do: thành viên không có vòng đời độc lập, luôn đọc cùng dự án, số lượng nhỏ (tới vài chục), và các bất biến ("PM không bị gỡ", "không trùng thành viên") cần kiểm tra trong **một document** bằng một ghi nguyên tử.
- **Task** là aggregate **riêng** (collection `tasks`, tham chiếu bằng `projectId`). Lý do: số lượng không giới hạn (vượt giới hạn 16 MB và làm document dự án phình), được ghi liên tục và độc lập (đổi trạng thái không nên khoá/đụng dự án), cần truy vấn theo assignee/status.
- Ranh giới giao dịch = ranh giới aggregate. Gỡ thành viên đụng cả hai aggregate (reassign task) nên là thao tác **nhiều bước**, không nguyên tử: chuyển task mở → gỡ member → **quét lại** chuyển nốt task mở còn gán cho người đó. Lượt quét thu hẹp khe hở nhưng không đóng hẳn: một lần gán xen vào sau lượt quét vẫn có thể để lại task mở cho người đã bị gỡ. Chấp nhận. Chạy lại an toàn: nếu người đó không còn là member nhưng còn task mở, gọi lại với `reassignTo` thì dọn nốt và trả 200 (thiếu `reassignTo` thì 409 `MEMBER_HAS_TASKS`); hết task mở thì 404 `MEMBER_NOT_FOUND`. Xem bài 5.
- Quy tắc gỡ thành viên: PM không gỡ được; còn task mở thì phải `reassignTo` (PM hoặc thành viên khác), chuyển **mọi** task mở (hai lượt, `reassignedTaskCount` là tổng) rồi mới coi là xong; task `done` giữ nguyên người làm.

```ts
// Minh họa: bất biến được giữ trong aggregate, không rải ở handler
project.addMember(userId, by);   // MEMBER_EXISTS nếu đã là PM hoặc thành viên
project.setManager(userId);      // PM cũ thành member, member mới lên PM rời danh sách
```

## 3. Counter theo dự án với `$inc`

Task có `number` tăng dần trong từng dự án để hiển thị `PM-12`. Cách làm: collection `task_counters` với `_id = projectId` và

```ts
db.task_counters.findOneAndUpdate({ _id: projectId }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
```

- `$inc` + upsert là **nguyên tử** trên một document: hai request song song không bao giờ nhận cùng số.
- Thay thế tệ hơn: `count + 1` hoặc `max(number) + 1` — race, hai task cùng số. Chỉ được an toàn nhờ unique index `(projectId, number)` bắt lỗi, nhưng phải retry.
- Đánh đổi: nếu tạo task thất bại **sau** khi đã tăng counter thì để lại "lỗ" trong dãy số. Chấp nhận: số chỉ cần duy nhất và tăng, không cần liên tục.
- Counter tách khỏi `projects` để mỗi lần tạo task không phải ghi đè/đụng `version` của dự án.

## 4. Optimistic concurrency và idempotency key

**Optimistic concurrency**: aggregate mang `version` (bắt đầu 1, +1 mỗi lần ghi). `PATCH` nhận `version` tuỳ chọn; ghi bằng cập nhật có điều kiện:

```ts
updateOne({ _id, version: expected }, { $set: {...}, $inc: { version: 1 } })  // matchedCount 0 → 409 CONCURRENT_UPDATE
```

- Không khoá, không chặn; người thua nhận 409 và tải lại. Hợp với xung đột hiếm (hai người sửa cùng task cùng lúc).
- PATCH **không nhận `null`**: bỏ qua trường = giữ nguyên, `null` → 400 `VALIDATION_ERROR`; giá trị tuỳ chọn đã nhập **không xoá được**, chỉ thay bằng giá trị hợp lệ khác.
- `version` là **tuỳ chọn**: không gửi thì ghi đè kiểu last-write-wins. Gửi thì phát hiện được "lost update".
- Pessimistic lock phù hợp khi xung đột thường xuyên; ở đây thì tốn kém không cần thiết.

**Idempotency key**: thao tác tạo đọc `meta.idempotencyKey`; nếu có, lưu vào document với unique partial index `(createdBy, idempotencyKey)`. Gửi lại cùng key trả về **tài nguyên đã tạo** (cùng status), không tạo bản thứ hai.

- UI sinh `Idempotency-Key` (uuid) cho mỗi thao tác tạo, gửi qua header.
- Với thêm member, key được lưu **ngay trong entry nhúng** của dự án (không cần index riêng): retry cùng key + cùng người + cùng `userId` trả 201 member đã có, còn khác key thì 409 `MEMBER_EXISTS`.
- Giải quyết: client timeout rồi retry, mạng gửi trùng, double-click.
- Phạm vi key theo `createdBy`: key của người này không đụng người kia.
- Partial index (chỉ khi có key) để các document không có key không vi phạm unique.
- Bản đã tạo bị **xoá mềm** (project, task) mà client gửi lại key cũ: trả 409 `IDEMPOTENCY_KEY_USED`, không "hồi sinh" và không lộ tài nguyên đã xoá; client sinh key mới. Time entry và member xoá hẳn nên key mất theo, retry sau khi xoá sẽ tạo bản mới (chấp nhận, không dựng tombstone).
- Chưa làm: so sánh payload (cùng key khác nội dung), TTL cho key. Ghi nhận như giới hạn.

## 5. State machine, khoá timesheet suy ra và race chấp nhận

**Task**: `todo → in_progress`; `in_progress → todo | in_review`; `in_review → in_progress | done`; `done → in_progress` (chỉ PM/`manage-all`). Cùng trạng thái = no-op 200. Còn lại `409 INVALID_TRANSITION` kèm `{from,to}`. Bảng chuyển trạng thái đặt trong domain, không rải `if` ở handler.

**Timesheet**: `draft → submitted → approved | rejected`; `rejected → submitted`; `approved → draft` (reopen). Người duyệt có `timesheets:approve`, **không tự duyệt chính mình** (`SELF_APPROVAL_FORBIDDEN`). Reject bắt buộc ghi chú.

**Tuần trống**: được phép nộp tuần không có entry (0 phút); không có mã lỗi `TIMESHEET_EMPTY`.

**Timesheet ảo**: tuần chưa có dữ liệu thì `getMine` trả bản `draft` ảo (`id: null`, `version: 0`), chỉ được lưu khi submit. Tránh tạo document rỗng cho mọi tuần.

**Khoá suy ra**: không lưu cờ `locked` trên time entry. Khoá được **suy ra** từ trạng thái timesheet của tuần: `submitted` hoặc `approved` thì mọi ghi vào entry của tuần đó bị chặn (`TIMESHEET_LOCKED`); sửa entry sang tuần khác thì cả tuần cũ **và** tuần mới đều phải mở. Lợi: không có hai nguồn sự thật để lệch nhau; reopen/reject tự mở khoá.

**Race chấp nhận (Mongo standalone, không transaction)**: "kiểm tra timesheet chưa khoá" và "ghi entry" là hai thao tác. Nếu `submit` xen vào giữa thì một entry có thể lọt vào tuần vừa nộp. Cách chữa đúng là transaction (cần replica set) hoặc ghi cờ khoá trong cùng document. Vòng này **chấp nhận** vì: cửa sổ race rất hẹp, người ghi và người nộp thường là cùng một người, và entry lọt vào vẫn thấy được ở màn hình duyệt. Phải ghi rõ khi thuyết trình để không bị hỏi vặn.

Tương tự, `submit` đếm `totalMinutes`/`dailyMinutes` từ entry tại thời điểm đọc.

**Giới hạn 1440 phút/ngày là best-effort**: handler cộng tổng các entry của ngày rồi mới ghi (sum-then-write), không có collection counter. Hai request đồng thời của cùng một người cho cùng ngày có thể cùng thấy "còn chỗ" và cùng vượt. Người dùng chấp nhận, cùng loại với race submit và ghi entry; cách chữa đúng là counter theo (userId, ngày) cập nhật có điều kiện hoặc transaction.

## 6. Tuần và múi giờ

- Ngày là chuỗi `YYYY-MM-DD` (không có giờ, không có múi giờ) nên "ngày làm việc" không bị lệch khi server và người dùng khác múi giờ.
- Tuần bắt đầu **thứ Hai**; `weekStart` phải là thứ Hai, nếu không `INVALID_WEEK`. `weekEnd = weekStart + 6 ngày`. Mỗi entry lưu sẵn `weekStart` (đã tính) để truy vấn và khoá theo tuần mà không tính lại.
- "Hôm nay" để chặn ngày tương lai (`FUTURE_WORK_DATE`) tính theo `APP_TIMEZONE`, mặc định `Asia/Ho_Chi_Minh`, **không** theo giờ server (container thường chạy UTC; 00:30 sáng thứ Ba ở VN vẫn là tối thứ Hai theo UTC).
- Tính tuần chỉ dùng số học trên ngày lịch (UTC thuần), không dùng `Date` cục bộ, để tránh lỗi giờ mùa hè ở múi giờ khác.
- Khoảng truy vấn `from..to` tính **cả hai đầu**, tối đa 31 ngày (01..31 được, 01..01 tháng sau thì không) để chặn quét rộng.

## 7. Vì sao chưa có sự kiện: outbox

Vòng này không phát sự kiện RabbitMQ (D10). Lý do: chưa có consumer nào, và phát sự kiện "cho có" tạo gánh nặng vận hành.

Nếu làm ngay mà thiếu outbox sẽ dính **dual write**: ghi Mongo xong rồi publish, process chết ở giữa thì mất sự kiện (hoặc publish xong mà ghi thất bại thì có sự kiện ma). Cách đúng là **Transactional Outbox**: ghi sự kiện vào collection `outbox` **cùng giao dịch** với thay đổi nghiệp vụ, một relay đẩy sang broker, consumer phải idempotent (at-least-once). Xem sổ tay `#outbox` và `#rabbitmq`.

Điều kiện tiên quyết cần lưu ý: outbox nguyên tử cần transaction đa document, tức replica set; Mongo standalone hiện tại không có (cùng nguyên nhân với race ở bài 5). Kế hoạch sau này: chuyển sang replica set, rồi thêm outbox và các sự kiện như `project.archived`, `timesheet.approved`.

## Từ điển nhanh

| Thuật ngữ | Nghĩa |
|---|---|
| PM | Quản lý dự án; mỗi dự án có đúng một (`managerId`) |
| `manage-all` / `read-all` | Quyền toàn cục cho phép quản lý/xem mọi dự án, không cần là thành viên |
| Aggregate | Cụm đối tượng được ghi như một đơn vị nhất quán; ranh giới giao dịch |
| Optimistic concurrency | Ghi có điều kiện theo `version`, xung đột thì 409 thay vì khoá |
| Idempotency key | Khoá do client gửi để thao tác tạo lặp lại không sinh bản thứ hai |
| `$inc` upsert | Tăng số nguyên tử trên một document, tạo mới nếu chưa có; dùng làm counter |
| Timesheet ảo | Bản nháp chưa lưu (`id: null`, `version: 0`) trả về cho tuần chưa có dữ liệu |
| Khoá suy ra | Trạng thái khoá tính từ trạng thái timesheet, không lưu cờ riêng |
| `weekStart` | Ngày thứ Hai của tuần, `YYYY-MM-DD` |
| `APP_TIMEZONE` | Múi giờ dùng để xác định "hôm nay"; mặc định `Asia/Ho_Chi_Minh` |
| Dual write | Ghi hai hệ thống (DB và broker) không nguyên tử, có thể lệch |
| Outbox | Ghi sự kiện cùng giao dịch với nghiệp vụ, relay đẩy sau |
