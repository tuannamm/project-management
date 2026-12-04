# Câu hỏi phỏng vấn — Keyset Pagination & Anchor

Che đáp án, nói thành tiếng 60–90 giây: vấn đề → cơ chế → đánh đổi → bằng chứng đo thực tế. Chỉ đánh dấu đã thuộc khi trả lời được câu hỏi phụ.

## Phần A. Chiến lược phân trang và đếm tổng

### Offset, Keyset và Range

- [ ] 🟢 Offset pagination (`skip/limit`) bị chậm ở trang sâu vì sao? · 📚 #0, #7
  *Ý chính:* Database vẫn phải duyệt và bỏ qua `skip` bản ghi đầu (O(N)); nếu thiếu index phủ sort thì còn phải gom toàn bộ tập khớp vào RAM để `SORT` và tràn đĩa khi vượt 100 MiB. Trong benchmark P0, `tasks` trang 10.000 mất 549,6 ms và spill đĩa 3 lần (273 MiB).
- [ ] 🟡 Ngoài hiệu năng, offset còn lỗi đúng đắn nào khi dữ liệu thay đổi? · 📚 #0
  *Ý chính:* Khi có dòng mới chèn vào phía trước lúc người dùng chuyển từ trang 1 sang trang 2, bản ghi cuối trang 1 bị đẩy xuống xuất hiện lặp lại ở đầu trang 2; ngược lại khi xóa dòng phía trước thì một dòng bị nhảy cóc biến mất. Keyset định vị bằng khóa `(field, _id)` nên không lặp và không sót các bản ghi còn tồn tại.
- [ ] 🟡 So sánh Offset, Keyset và Range-based pagination — khi nào chọn loại nào? · 📚 #0
  *Ý chính:* Offset phù hợp bảng nhỏ hoặc bắt buộc nhảy số trang trực tiếp. Keyset đạt O(1) ở mọi độ sâu, ổn định khi ghi đồng thời, hợp danh sách lớn chỉ cần Trước/Sau. Range chia theo cửa sổ thời gian/số liên tục (như tuần/tháng), mạnh khi người dùng muốn xem theo khoảng ngày, nhưng một khoảng quá dày vẫn cần kết hợp keyset bên trong (như `time_entries`).
- [ ] 🟡 Vì sao dự án bỏ `total` khỏi response danh sách (D5), và làm sao biết còn trang sau không? · 📚 #1
  *Ý chính:* `countDocuments` tốn 219–228 ms trên 400k task và gây `COLLSCAN` trên collection thiếu index phủ. Thay bằng kỹ thuật `limit + 1`: lấy dư 1 dòng để đặt `hasNext` rồi cắt bỏ dòng thừa, tốn đúng 1 dòng thay vì quét hàng trăm nghìn dòng. Khi UI cần số tổng sẽ tách API riêng (exact, `estimatedDocumentCount`, hoặc capped count như `1000+`).

## Phần B. Index ESR và thực chiến MongoDB 7

### Compound index, Partial index và `$or`

- [ ] 🟢 Quy tắc ESR khi đặt thứ tự cột trong compound index là gì? · 📚 #2
  *Ý chính:* Equality (lọc `=`) đặt trước để thu hẹp ngay về một nhánh hẹp → Sort đặt tiếp để đọc đúng thứ tự không cần `SORT` trong RAM → Range (`$gt`, `$lt`, `$gte`, `$lte`) đặt cuối. Với keyset, cột sort đứng ngay sau các cột equality và luôn kèm `_id` ở cuối.
- [ ] 🟡 Vì sao một index `{ projectId: 1, number: 1, _id: 1 }` phục vụ được cả `asc` lẫn `desc`? · 📚 #2, #3
  *Ý chính:* Vì thư viện luôn ép `field` và `_id` đi **cùng chiều** (`{ number: 1, _id: 1 }` hoặc `{ number: -1, _id: -1 }`). MongoDB duyệt được B-tree index ngược lại hoàn toàn nên không cần tạo cặp index riêng cho `desc`. Nếu sort ngược chiều nhau (`{ number: -1, _id: 1 }`) thì index một chiều không dùng được và sinh `SORT` trong RAM (đây chính là nguyên nhân khiến P0 dính `SORT` ngay từ trang 1).
- [ ] 🔴 Vì sao dùng `partialFilterExpression: { deletedAt: null }` thay vì đưa `deletedAt: 1` lên đầu index? · 📚 #2
  *Ý chính:* Trong MongoDB, `{ deletedAt: null }` khớp cả `null` lẫn trường không tồn tại (`undefined`), nên planner tạo khoảng đa miền khiến truy vấn `$or` của keyset không thể dùng `SORT_MERGE`. Partial index chỉ lập chỉ mục đúng document chưa xóa, giữ index nhỏ gọn và cho phép `SORT_MERGE` trên mọi nhánh.
- [ ] 🔴 Tại sao `GET /me/tasks` tách ngưỡng `<= 32` dự án dùng `$or` còn `> 32` dự án dùng `$in`? · 📚 #2
  *Ý chính:* Keyset seek sinh 2 nhánh `$or` (chặt + hòa). MongoDB subplanner không trải phẳng `$or` lồng trong `$or`, nên `buildSeekQuery` trải phẳng tích Descartes thành tối đa `MAX_FLAT_OR_BRANCHES = 64` nhánh (= 32 dự án × 2 nhánh seek), dùng `{ assigneeId, [status,] projectId, field, _id }` để bỏ qua toàn bộ task lịch sử đã `done` ở dự án cũ. Khi user thuộc `> 32` dự án, chuyển sang `projectId: { $in }` kèm index `{ assigneeId, [status,] field, _id }` để không bao giờ sinh nested `$or` và không bao giờ rơi về `SORT` trong RAM.
- [ ] 🟡 `assertIndexedList` ngăn thoái hóa hiệu năng bằng cách nào? · 📚 #2, #8
  *Ý chính:* Tự động chạy `explain('executionStats')` trên Mongo thật cho mọi tổ hợp `indexedShapes × sortable × {asc, desc} × {first, cursor}`, kiểm không có `SORT`/`COLLSCAN`, không có nested `$or` hay vượt 64 nhánh, mọi `IXSCAN` phủ đủ trường lọc + `(sortField, _id)`, số key và doc đọc `<= limit + 1 + allowance`, và fixture đủ dòng để không qua bài giả.

## Phần C. Cơ chế Seek, `before`, `anchor` và Fallback

### Duyệt hai chiều và giữ vị trí

- [ ] 🟢 Điều kiện seek cho `after` với `(field, _id)` viết như thế nào và vì sao nhánh hòa viết `{$gte: v, $lte: v}`? · 📚 #3
  *Ý chính:* Với `asc`: `{ f: { $gt: v } } OR { f: { $gte: v, $lte: v }, _id: { $gt: id } }` (với `desc` đổi `$gt` thành `$lt`). Viết `{$gte: v, $lte: v}` giữ khoảng index `[v, v]` chặt y như `f: v`, nhưng ngăn subplanner của Mongo 7 chọn nhầm unique index 1 cột (như `{ key: 1 }` thiếu `_id`), tránh bị `SORT` trong RAM.
- [ ] 🟡 Đi ngược trang (`before` / `prevCursor`) hoạt động ra sao? · 📚 #3
  *Ý chính:* Đảo ngược cả điều kiện so sánh lẫn chiều sort của truy vấn, lấy `limit + 1` dòng (để biết còn trang trước nữa không qua `hasPrev`), cắt còn `limit` dòng rồi đảo ngược lại mảng trong bộ nhớ trước khi trả về đúng thứ tự client yêu cầu.
- [ ] 🟡 Bản ghi neo (`anchor`, D4) giải quyết vấn đề gì và chạy mấy truy vấn? · 📚 #4, #7
  *Ý chính:* Khi đổi cột sort hoặc filter, cursor cũ mất nghĩa (D9) nhưng nhảy về trang 1 làm người dùng mất dấu. Client gửi `anchor = id` dòng đầu màn hình. Server chạy 3 truy vấn nhẹ có index (~1,1–3,9 ms, 23–25 key): (1) `findOne` theo `_id` + `baseScope` (không áp filter người dùng), (2) seek xuôi **bao gồm mốc** (`>=`/`<=`) với sort/filter mới, (3) thăm dò ngược `limit: 1` với projection `{ _id: 1 }` để lấy `hasPrev`.
- [ ] 🔴 Chuyện gì xảy ra khi trang `cursor` hoặc `anchor` trả về rỗng do dữ liệu bị xóa giữa hai lần gọi? · 📚 #4
  *Ý chính:* Thay vì trả `items: []` cùng `hasPrev: true, prevCursor: null` làm kẹt client, hệ thống thực hiện fallback: `after` hoặc `anchor` vượt cuối thì seek ngược (bao gồm khóa mốc nếu còn) lấy tối đa `limit` dòng gần nhất phía trước (`hasNext = false`); `before` vượt đầu thì seek xuôi lấy dòng gần nhất phía sau (`hasPrev = false`). Chỉ trả `items: []` (cả hai cờ `false`, hai cursor `null`) khi tập khớp thật sự rỗng — giữ bất biến `nextCursor !== null ⇔ hasNext` và `prevCursor !== null ⇔ hasPrev` trên mọi trang.

## Phần D. Cursor, bảo mật và bẫy khi Sort

### D9, độ dài cursor, null và collation

- [ ] 🟡 Vì sao cursor cần gắn `spec.name` và `routeScope`, nhưng **không** băm `baseScope`? · 📚 #5
  *Ý chính:* Gắn `spec.name` (`l`) và `routeScope` (như `projectId` trên path hay phân biệt `/me/tasks` vs `/projects/:id/tasks`) vào `filterHash` giúp chặn lỗi phát lại cursor nhầm danh sách/dự án (`400 CURSOR_MISMATCH`, D9). Không băm `baseScope` vì phạm vi phân quyền do server tự suy ra và luôn được áp lại ở DB — nếu quyền thay đổi hoặc người dùng thêm dự án mới giữa chừng, cursor không hỏng và dữ liệu ngoài quyền không bao giờ lọt ra.
- [ ] 🟡 Vì sao không dùng một hằng cố định `512` ký tự cho độ dài tối đa của cursor? · 📚 #5
  *Ý chính:* `Project.name` cho phép 100 ký tự UTF-16: 100 ký tự tiếng Việt có dấu (3 byte UTF-8), emoji (4 byte) hay ký tự điều khiển (`\u00xx` = 6 byte JSON) sau khi mã hóa base64url dễ vượt 512 ký tự, làm chính `GET /projects?sort=name` tự nổ 400! Vì vậy mỗi cột `string` phải khai báo `maxLength`, `defineListSpec` tính giới hạn theo spec (`6 byte/ký tự + khung`, trần 4096), và lỗi server khi mã hóa luôn là 500 chứ không đổ lỗi 400 cho client.
- [ ] 🟢 Tại sao không cần ký mật mã (HMAC) cho cursor ở đây? · 📚 #5
  *Ý chính:* Cursor chỉ là gợi ý vị trí bắt đầu `(value, id)`, không mang quyền truy cập. Server luôn áp lại `baseScope`, filter và kiểm kiểu/cấu trúc của cursor; người dùng tự sửa cursor cũng chỉ xem được dữ liệu họ vốn đã có quyền đọc.
- [ ] 🟡 Bẫy của `null`, tie-breaker và collation khi làm keyset pagination là gì? · 📚 #6
  *Ý chính:* Thiếu `_id` tie-breaker làm lặp/mất dòng khi cột sort có giá trị trùng (ví dụ 2.100 timesheet cùng `weekStart`). Giá trị `null` đứng riêng theo thứ tự BSON và làm gãy toán tử `$gt/$lt`, nên D8 cấm sort cột nullable (`dueDate`, `submittedAt`). Cột chuỗi tiếng Việt cần cùng `collation` (`{ locale: 'vi', strength: 2 }`) ở cả query lẫn index, lệch một thuộc tính là mất index.

## Phần E. Đánh đổi thực tế và mở rộng

### Benchmark và Search

- [ ] 🟡 Nhìn vào kết quả benchmark P0 → P5, đánh đổi lớn nhất phải trả là gì? · 📚 #7
  *Ý chính:* Độ trễ trang sâu giảm 200×–1.037× (0,45–1,70 ms) và bỏ hoàn toàn `SORT`/tràn đĩa, nhưng tổng dung lượng index trên 2,26 triệu dòng tăng từ 85,6 MiB lên 448,9 MiB (riêng `projects` lên 21 index để phủ 3 cột sort × 4 shape lọc × 2 nhánh participant). Vì vậy whitelist cột sort (D2) phải giữ gọn, đặc biệt trên collection ghi nhiều.
- [ ] 🟡 Vì sao tìm kiếm văn bản (`search`) không nằm trong phase keyset pagination (D7)? · 📚 #6
  *Ý chính:* `$regex` chứa chuỗi con không phân biệt hoa/thường (`/.*abc.*/i`) không dùng được B-tree index prefix để vừa lọc vừa giữ thứ tự sort. Dù bước qua index sort giúp giảm bớt so với `COLLSCAN` + `SORT`, nếu từ khóa hiếm vẫn phải lọc tuyến tính nhiều dòng. Search chuẩn cần trường chuẩn hóa prefix, Mongo text/Atlas Search hoặc công cụ chuyên dụng như Elasticsearch/Meilisearch.
