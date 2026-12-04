# Keyset Pagination & Anchor — sổ tay học và thiết kế

Sổ tay học tập và ôn phỏng vấn về phân trang hiệu năng cao trên MongoDB 7 trong hệ thống `project-management`: so sánh offset, keyset và range; chiến lược đếm tổng; quy tắc index ESR; cơ chế seek `(field, _id)`, đảo chiều `before`, bản ghi neo (`anchor`), bất biến cursor, giới hạn độ dài theo spec, các bẫy khi sort, số liệu đo thực tế trước/sau trên 2,26 triệu bản ghi, và hướng dẫn thêm một danh sách phân trang mới. Tài liệu gắn trực tiếp với mã nguồn đã nghiệm thu trong `@lib-infrastructure/pagination`, `@lib-infrastructure/database`, `@lib-infrastructure/gateway-rpc`, `api-gateway` và `w-resource-management`; bản kế hoạch và quyết định D1–D10 xem ở `PLAN.md`.

## Bảng tiến độ

| # | Chủ đề | Nhóm | Trạng thái |
|---|---|---|---|
| 0 | Offset, Keyset và Range-based pagination | Nền tảng | ✅ |
| 1 | Chiến lược đếm tổng và vì sao bỏ `total` (D5) | Nền tảng | ✅ |
| 2 | Quy tắc index ESR, Partial Index và `$or` `SORT_MERGE` | Cơ sở dữ liệu | ✅ |
| 3 | Cơ chế Keyset seek `(field, _id)`, `before` và `limit + 1` | Thuật toán | ✅ |
| 4 | Bản ghi neo (`anchor`), fallback trang rỗng và bất biến cursor | Thuật toán | ✅ |
| 5 | Cursor mờ, ràng buộc phạm vi (D9) và độ dài theo spec | Hợp đồng API | ✅ |
| 6 | Bẫy khi sort (tie-breaker, `null`, collation) và phạm vi Search (D7) | Bẫy thường gặp | ✅ |
| 7 | Kết quả benchmark thực tế P0 → P5 (2,26 triệu bản ghi) | Thực nghiệm | ✅ |
| 8 | Hướng dẫn thêm một danh sách phân trang mới | Thực hành | ✅ |

## 0. Offset, Keyset và Range-based pagination

Khi danh sách lớn hơn vài trăm dòng, cách cắt trang quyết định trực tiếp độ trễ ở trang sâu và tính đúng đắn khi dữ liệu đang được ghi đồng thời.

| Tiêu chí | Offset (`skip` / `limit`) | Keyset (cursor) | Range-based (theo khoảng) |
|---|---|---|---|
| Truy vấn điển hình | `.sort(s).skip((p - 1) * L).limit(L)` | `.find({ (f, _id) > (v, id) }).sort(s).limit(L + 1)` | `.find({ workDate: { $gte: from, $lte: to } })` |
| Độ phức tạp trang `k` | **O(k · L)** — càng sâu càng chậm | **O(L)** — trang 10.000 nhanh như trang 1 | O(số bản ghi trong khoảng) |
| Độ ổn định khi chèn/xóa | **Lệch trang**: chèn dòng mới phía trước làm lặp dòng cuối trang cũ ở trang mới; xóa làm nhảy cóc mất dòng | **Ổn định**: mọi bản ghi còn tồn tại xuất hiện đúng 1 lần, không trùng không sót | Ổn định theo ranh giới ngày/tuần |
| Nhảy thẳng trang số `k` | Được (`?page=47`) | Không (chỉ Trước / Sau, hoặc giữ vị trí qua `anchor`) | Nhảy theo cửa sổ thời gian (tháng/tuần) |
| Khi nào nên dùng | Bảng nhỏ cố định, báo cáo bắt buộc số trang | Danh sách lớn (`tasks`, `projects`, `timesheets`, `time_entries`) chỉ cần Trước/Sau và lọc | Dữ liệu chuỗi thời gian có cửa sổ tự nhiên (chấm công theo tuần/tháng) |

**Vì sao Offset chết ở trang sâu?** Ngay cả khi đã có index khớp hoàn toàn thứ tự sort, database vẫn phải duyệt và đếm bỏ qua đúng `skip` mục trong B-tree (trong kiểm chứng P0 của dự án, chỉ riêng `skip(199_980)` trên `tasks` đã phải đọc 200.000 key và mất **302 ms**). Nếu sort không khớp index (chỉ cần lệch chiều `_id`), MongoDB phải nạp toàn bộ 400.000 bản ghi vào RAM để `SORT`, vượt trần 100 MiB và **tràn ra đĩa (disk spill)** — trang 10.000 mất **549,6 ms** với 3 lần spill 273 MiB.

**Kết hợp Range + Keyset:** Với `time_entries`, người dùng lọc theo khoảng ngày (`from..to`), nhưng một dự án lớn trong 30 ngày vẫn có hơn **11.000 bản ghi** (P0 trả thẳng cả 11.160 dòng trong 55,7 ms). Kết hợp bộ lọc khoảng `workDate: { $gte, $lte }` với **keyset pagination** bên trong cửa sổ giúp mỗi trang chỉ đọc **21–22 key (~0,5–1,1 ms)**.

> Nói khi phỏng vấn: chọn Keyset (D1) vì giao diện không cần nhảy thẳng trang 47, còn chi phí đổi lấy là độ trễ phẳng O(1) ở mọi độ sâu và không bao giờ trùng/mất dòng khi có người khác tạo hoặc xóa bản ghi.

## 1. Chiến lược đếm tổng và vì sao bỏ `total` (D5)

Kiểu phân trang cũ luôn gọi song song `find(...)` và `countDocuments(query)` để trả `{ items, total, page, limit }`. Thực nghiệm P0 cho thấy chính `countDocuments` là gánh nặng khổng lồ:

- Trên `tasks` (`400.000` task của một dự án): `countDocuments` tốn **219–228 ms** và quét đủ **400.000 key + 400.000 document** cho *mỗi* lần người dùng bấm sang trang tiếp theo.
- Trên `projects` (`50.500` dòng) và `timesheets` (`210.000` dòng): thiếu index phủ điều kiện lọc nên `countDocuments` chạy `COLLSCAN` toàn collection (**16–38 ms** mỗi trang).

So sánh 4 chiến lược đếm tổng:

| Chiến lược | Cách làm | Độ chính xác | Chi phí | Phù hợp khi |
|---|---|---|---|---|
| **Không trả `total` trong list (D5)** | Dùng `limit + 1` suy ra `hasNext`/`hasPrev`; tách API count riêng nếu cần | Không hiện tổng trên list | **0 ms** (chỉ đọc dư 1 dòng) | Mặc định cho mọi endpoint list |
| Exact count (`countDocuments`) | Quét toàn bộ tập khớp theo bộ lọc | Chính xác 100% | O(N) theo số dòng khớp (hoặc `COUNT_SCAN` nếu index phủ hoàn toàn) | Màn hình dashboard/thống kê gọi riêng, có cache ngắn |
| Estimated (`estimatedDocumentCount`) | Đọc metadata kích thước collection | Gần đúng, **không nhận filter** | O(1) (< 1 ms) | Chỉ dùng được khi không có bất kỳ điều kiện lọc hay `baseScope` nào |
| Capped count (`limit: 1001`) | Đếm tối đa `1000 + 1` dòng rồi hiển thị `"1000+"` | Chính xác dưới ngưỡng, chặn chi phí trên ngưỡng | O(min(N, cap)) | Khi UI cần con số ước lượng có filter mà không được phép chậm |

**Quyết định D5:** Response danh sách trả `{ items, pageInfo: { limit, hasNext, hasPrev, nextCursor, prevCursor } }`, bỏ hoàn toàn `total`. Nếu UI sau này cần hiện tổng số bản ghi, tách thành endpoint count riêng có thể cache hoặc áp ngưỡng capped count mà không làm chậm thao tác lật trang.

## 2. Quy tắc index ESR, Partial Index và `$or` `SORT_MERGE`

Keyset pagination chỉ đạt O(1) khi MongoDB tìm thẳng tới điểm bắt đầu trong B-tree và đọc tuần tự `limit + 1` mục **mà không có stage `SORT` trong RAM**.

### Quy tắc ESR (Equality → Sort → Range)

Thứ tự cột trong compound index quyết định MongoDB có vừa lọc vừa đọc theo thứ tự sort được hay không:

1. **E (Equality)** — đặt đầu tiên: các trường lọc bằng (`projectId`, `status`, `assigneeId`, `userId`). Thu hẹp ngay cây B-tree về một nhánh liên tục.
2. **S (Sort)** — đặt tiếp theo: cột sort của danh sách (`number`, `createdAt`, `name`, `weekStart`, `workDate`), **luôn theo sau bởi `_id`** làm khóa phụ cùng chiều (`{ ...E, field: 1, _id: 1 }`).
3. **R (Range)** — đặt cuối (hoặc trùng với cột sort như `workDate: { $gte, $lte }` kết hợp seek trên `workDate`).

```ts
// Một index chiều tăng dần phục vụ CẢ asc ({ number: 1, _id: 1 }) LẪN desc ({ number: -1, _id: -1 })
taskSchema.index({ projectId: 1, status: 1, number: 1, _id: 1 }, { partialFilterExpression: { deletedAt: null } });
```

**Vì sao một index phục vụ cả hai chiều?** Vì thư viện ép `(field, _id)` **cùng chiều** (`{ f: 1, _id: 1 }` hoặc `{ f: -1, _id: -1 }`). B-tree của MongoDB có liên kết hai chiều giữa các nút lá nên đọc ngược từ cuối về đầu tốn đúng bằng đọc xuôi. Ngược lại, trong P0 `MongoTaskRepository` từng sort `{ number: -1, _id: 1 }` (ngược chiều nhau) nên dù có index `{ projectId: 1, number: 1 }`, MongoDB vẫn phải `SORT` toàn bộ 400.000 dòng ngay từ trang 1!

### Bài học thực chiến 1: Partial Index thay vì `deletedAt: 1` ở đầu index

Đặt `deletedAt: 1` làm cột đầu của compound index trông có vẻ hợp lý cho xóa mềm (`{ deletedAt: null }`), nhưng trong MongoDB, bộ lọc `{ deletedAt: null }` khớp **cả `null` lẫn trường bị thiếu (`undefined`)**. Planner biến nó thành hợp hai khoảng `[undefined] ∪ [null]`, phá vỡ khả năng dùng `SORT_MERGE` trên nhánh `$or` của keyset và đẩy truy vấn về quét tuyến tính từ `MinKey`.

Giải pháp đúng: dùng `partialFilterExpression: { deletedAt: null }` (với mọi document chưa xóa luôn ghi rõ `deletedAt: null`). Index chỉ chứa bản ghi sống, nhỏ hơn, và MongoDB lập kế hoạch `SORT_MERGE` chuẩn trên mọi nhánh seek.

### Bài học thực chiến 2: Trải phẳng `$or` và ngưỡng 32 dự án trên `GET /me/tasks`

Keyset seek tự nó tạo 2 nhánh `$or` (nhánh chặt `f > v` và nhánh hòa `f == v, _id > id`). Khi bộ lọc hoặc `baseScope` cũng có `$or` (ví dụ `projects`: `{ $or: [{ managerId: u }, { 'members.userId': u }] }`, hoặc `/me/tasks` với nhiều `projectId`):

- **Subplanner của MongoDB 7 chỉ trải phẳng `$or` ở cấp ngoài cùng, KHÔNG tự trải phẳng `$or` lồng trong `$or` (nested `$or`).** Nếu nhét `$or` lọc vào trong `$or` seek, truy vấn rơi về `OR -> SORT` trong RAM!
- Vì vậy `buildSeekQuery()` trong `@lib-infrastructure/database` nhân tích Descartes thành **một `$or` phẳng duy nhất** (tối đa `MAX_FLAT_OR_BRANCHES = 64` nhánh).
- Với `GET /me/tasks`:
  - Khi người dùng thuộc **`<= 32` dự án**: trải phẳng tối đa `32 × 2 = 64` nhánh `$or` dùng index `{ assigneeId, [status,] projectId, field, _id }` → `SUBPLAN -> LIMIT -> FETCH -> SORT_MERGE`, **không quét bất kỳ task `done` lịch sử nào** từ các dự án người dùng đã rời đi (SF3).
  - Khi người dùng thuộc **`> 32` dự án** (ví dụ PM quản lý 40–105 dự án): chuyển sang `projectId: { $in: projectIds }` (không có `$or` trong `baseScope`) dùng bộ index `{ assigneeId, [status,] field, _id }` → chỉ có 2 nhánh seek phẳng, **không bao giờ sinh nested `$or` và không bao giờ rơi về `SORT` trong RAM** (R2).

### Khóa chất lượng tự động bằng `assertIndexedList`

Helper test `assertIndexedList(model, spec, options)` chạy `explain('executionStats')` trên MongoDB thật cho toàn bộ ma trận `indexedShapes × sortable × {asc, desc} × {first, cursor}` và làm đỏ test ngay nếu phát hiện:
- Có stage `SORT` hoặc `COLLSCAN`, hoặc không có `IXSCAN`.
- Có nested `$or` hoặc số nhánh `$or` vượt `MAX_FLAT_OR_BRANCHES = 64`.
- Bất kỳ `IXSCAN.keyPattern` nào không phủ đủ trường lọc bắt buộc, nhánh `$or`, `sortField` và `_id`.
- `totalKeysExamined` hoặc `totalDocsExamined` vượt `limit + 1 + orKeyAllowance` (mặc định allowance = 4 cho lookahead của `SORT_MERGE`).
- `nReturned` nhỏ hơn `limit + 1` (trang đầu) hoặc `< 1` (trang cursor) — chống fixture rỗng/thiếu dữ liệu làm test xanh giả.

## 3. Cơ chế Keyset seek `(field, _id)`, `before` và `limit + 1`

Với cột sort `f`, giá trị tại mốc là `(v, id)` và chiều sắp xếp `order`:

| Hướng đi | `order = asc` | `order = desc` | Chiều sort truy vấn |
|---|---|---|---|
| `after` (trang kế) | `f > v` **OR** (`f == v` AND `_id > id`) | `f < v` **OR** (`f == v` AND `_id < id`) | Giữ nguyên `order` |
| `before` (trang trước) | `f < v` **OR** (`f == v` AND `_id < id`) | `f > v` **OR** (`f == v` AND `_id > id`) | **Đảo ngược** `order`, lấy `limit + 1`, cắt `limit` rồi **đảo ngược mảng kết quả** |

**Mẹo nhánh hòa trên MongoDB 7:** Thay vì viết `{ [f]: v, _id: { $gt: id } }`, `buildSeekQuery` viết `{ [f]: { $gte: v, $lte: v }, _id: { $gt: id } }`. Về mặt toán học hai điều kiện hoàn toàn tương đương và đều tạo khoảng index chặt `[v, v]`, nhưng dạng `{$gte, $lte}` ngăn subplanner của Mongo 7 chọn nhầm unique index 1 cột (như `{ key: 1 }` trên `projects`, thiếu `_id` nên gây `SORT` trong RAM).

**Kỹ thuật `limit + 1` cho `hasNext` / `hasPrev`:**
- Luôn truy vấn `limit + 1` bản ghi. Nếu nhận được nhiều hơn `limit` bản ghi (`rows.length > limit`), cờ "còn tiếp theo hướng đang đi" là `true` và ta cắt bỏ bản ghi thứ `limit + 1`.
- Trang đầu (không `cursor`, không `anchor`): `hasNext = hasMore`, `hasPrev = false`.
- Đi `after` (có kết quả): `hasNext = hasMore`, `hasPrev = true`.
- Đi `before` (có kết quả): `hasNext = true`, `hasPrev = hasMore`.
- `nextCursor` mã hóa khóa `(f, _id)` của **bản ghi cuối trang** (`direction: 'after'`); `prevCursor` mã hóa khóa của **bản ghi đầu trang** (`direction: 'before'`).

## 4. Bản ghi neo (`anchor`), fallback trang rỗng và bất biến cursor

### Bản ghi neo (`anchor` — Quyết định D4)

Khi người dùng đang xem giữa danh sách rồi bấm đổi cột sort (`createdAt → name`) hoặc thêm filter (`status=todo`), cursor cũ trở nên vô nghĩa (D9). Nếu đẩy về trang 1, người dùng mất dấu dòng đang xem.

Giải pháp: client gửi `anchor = id` của bản ghi đầu màn hình (và **không** gửi `cursor`; gửi cả hai bị chặn ngay bằng `400 CURSOR_AND_ANCHOR`):

1. **Đọc bản ghi neo**: `findOne({ ...baseScope, _id: anchorId })` — chỉ áp `baseScope` (quyền truy cập + `deletedAt: null`), **không áp filter người dùng**. Nếu bản ghi bị xóa hoặc ngoài quyền xem → coi như không tồn tại và trả về **trang đầu** theo sort/filter mới (không lộ sự tồn tại).
2. **Seek xuôi bao gồm mốc (`inclusive: true`)**: lấy giá trị `(v, id)` của bản ghi neo theo **cột sort mới**, truy vấn `{ f > v } OR { f == v, _id >= id }` (hoặc `<`/`<=` khi `desc`) kèm `baseScope + filter mới`, lấy `limit + 1` bản ghi. Nếu bản ghi neo vẫn khớp filter mới, nó nằm ngay đầu trang; nếu bị filter mới loại ra, truy vấn vẫn dừng ở **vị trí lân cận gần nhất**.
3. **Thăm dò ngược cho `hasPrev`**: chạy 1 truy vấn cực nhẹ `limit: 1` với projection `{ _id: 1 }` theo hướng ngược lại từ bản ghi đầu trang (covered index trên các shape không `$or`, 0 doc examined). Tổng cả 3 truy vấn chỉ mất **1,1–3,9 ms** (23–25 key).

### Fallback trang rỗng và Bất biến Cursor (Làm rõ 2026-12-01 & 2026-12-04)

Nếu toàn bộ bản ghi phía sau `anchor` hoặc phía sau `after` cursor (hoặc phía trước `before` cursor) vừa bị xóa đồng thời trước khi client bấm sang trang:
- Trả `{ items: [], hasPrev: true, prevCursor: null }` là một **lỗi kẹt giao diện (dead-end)**: client biết có trang trước nhưng không có cursor để quay lại!
- **Bất biến bắt buộc trên mọi trang (kể cả trang rỗng):**
  - `nextCursor !== null` **khi và chỉ khi** `hasNext === true`
  - `prevCursor !== null` **khi và chỉ khi** `hasPrev === true`
- **Cơ chế fallback (không reset về trang 1):**
  - `anchor` vượt quá mọi dòng khớp → seek ngược từ vị trí neo, lấy tối đa `limit` dòng đuôi gần nhất, đảo đúng thứ tự (`hasNext = false`, `hasPrev` từ `limit + 1`).
  - `after` cursor trả rỗng → seek ngược **bao gồm cả khóa mốc** nếu dòng mốc còn sống, đảo đúng thứ tự (`hasNext = false`, `hasPrev` từ `limit + 1`).
  - `before` cursor trả rỗng → seek xuôi **bao gồm cả khóa mốc** (`hasPrev = false`, `hasNext` từ `limit + 1`).
  - Chỉ trả `items: []` với `hasNext = false, hasPrev = false, nextCursor = null, prevCursor = null` khi **không còn bản ghi nào khớp**.

## 5. Cursor mờ, ràng buộc phạm vi (D9) và độ dài theo spec

Cấu trúc JSON bên trong chuỗi base64url:

```json
{
  "v": 1,
  "l": "tasks",
  "s": "number",
  "o": "desc",
  "d": "after",
  "k": [{ "t": "number", "v": 184 }, "task-084"],
  "h": "k9pQ2x..."
}
```

- **Gắn kiểu tường minh (`t`: `date` | `number` | `string`)**: bảo đảm `Date` (ISO 8601) không bị giải mã nhầm thành chuỗi, `-0` chuẩn hóa về `0`.
- **Chống phát lại cursor xuyên danh sách và xuyên route (D9 + R1)**:
  - `l` lưu `spec.name` (`projects`, `tasks`, `time-entries`, `timesheets`): cursor từ `GET /projects?sort=createdAt` gửi sang `GET /me/tasks?sort=createdAt` bị từ chối ngay (`400 CURSOR_MISMATCH`).
  - `h` (`filterHash`) băm ổn định (sắp xếp khóa đệ quy) của `{ $filter: userFilter, $route: routeScope }`: đưa tham số cố định bởi route (`{ route: 'project-tasks', projectId }` hoặc `{ route: 'my-tasks' }`) vào hash để cursor từ dự án A không phát lại được sang dự án B hay `/me/tasks` (`CURSOR_MISMATCH`), trong khi **`baseScope` (quyền truy cập do server suy ra) tuyệt đối không băm** và luôn được server áp lại vào truy vấn.
- **Độ dài tối đa tính theo spec (B2 + R3)**:
  - Một hằng cứng `512` ký tự sẽ tự làm hỏng `GET /projects?sort=name` khi tên dự án chứa 90–100 ký tự tiếng Việt có dấu (3 byte UTF-8) hoặc emoji (4 byte) hay ký tự điều khiển (`\u00xx` = 6 byte khi `JSON.stringify`).
  - Vì vậy mọi cột `string` trong `sortable` **bắt buộc** khai báo `maxLength` (số ký tự). `defineListSpec` tính `maxCursorLength` bằng `6 byte/ký tự + khung JSON + spec.name` rồi quy sang base64url, và ném `INVALID_SPEC` ngay lúc khởi động nếu vượt trần tuyệt đối **4096**:
    - `projects` (`name: 100`): **1051** ký tự
    - `tasks`: **290** ký tự
    - `time-entries` (`workDate: 10`): **335** ký tự
    - `timesheets` (`weekStart: 10`): **334** ký tự
- **Phân tách mã lỗi HTTP (SF2)**:
  - Lỗi đầu vào từ client (`INVALID_CURSOR`, `CURSOR_MISMATCH`, `CURSOR_AND_ANCHOR`, `INVALID_SORT`, `INVALID_LIMIT`) → `400 VALIDATION_ERROR`.
  - Lỗi cấu hình `INVALID_SPEC` và lỗi server tự mã hóa dữ liệu trong DB (ví dụ document hỏng dữ liệu thiếu cột sort) → ném `Error` thường và trả `500 INTERNAL_ERROR` với thông điệp chung, tuyệt đối không đổ lỗi 400 cho client và không làm lộ `_id` nội bộ.
- **Không cần ký mật mã (HMAC)**: cursor không chứa quyền hạn; mọi điều kiện `baseScope` và `filter` đều được áp lại ở tầng DB.

## 6. Bẫy khi sort (tie-breaker, `null`, collation) và phạm vi Search (D7)

1. **Thiếu khóa phụ `_id` (tie-breaker — D3)**: Trong thực tế cột sort rất hay trùng giá trị (benchmark có **2.100 timesheet trùng cùng `weekStart`**, **500 task trùng `createdAt`**). Nếu chỉ seek theo `weekStart < v`, toàn bộ phần còn lại của tuần đó bị bỏ qua; nếu dùng `<=`, các dòng đã xem bị lặp lại. Ghép cặp `(field, _id)` bảo đảm thứ tự toàn phần duy nhất (strict total order).
2. **Cột có thể `null` / `undefined` (D8)**: Trong MongoDB, thứ tự BSON xếp `null` và `undefined` khác kiểu `Date`/`Number`/`String`, làm điều kiện `$gt`/`$lt` trên bản ghi `null` bỏ sót hoặc gãy chuỗi duyệt. Vì vậy `defineListSpec` cấm tuyệt đối `nullable: true` và các Mongoose schema đánh dấu `required: true` cho mọi cột sort. Hai cột `Task.dueDate` và `Timesheet.submittedAt` có thể rỗng nên bị loại khỏi whitelist sort trong phase này.
3. **Collation tiếng Việt**: So sánh chuỗi nhị phân (ASCII/UTF-8 codepoint) xếp `'Đào'` sau `'Z'` và `'an'` khác `'An'`. `Project.name` khai báo `collation: { locale: 'vi', strength: 2 }` (phân biệt dấu tiếng Việt, không phân biệt hoa/thường). **Bẫy chí mạng:** truy vấn và index phải khớp y hệt từng thuộc tính collation; chỉ cần gõ sai chính tả một khóa (`strenght: 2`) là MongoDB bỏ qua index và chạy `SORT` trong RAM. `defineListSpec` từ chối mọi khóa collation lạ (`INVALID_SPEC`) và `assertIndexedList` kiểm chứng bằng `explain`.
4. **Vì sao Search không thuộc phase này (D7)**: Tìm kiếm chuỗi con không phân biệt hoa/thường (`$regex: /alpha/i`) không tận dụng được tiền tố B-tree để vừa lọc vừa giữ thứ tự sort. Dù đi qua index sort vẫn nhanh hơn P0 (tránh `COLLSCAN` + `SORT`, giảm từ 22,4 ms xuống 2,3 ms với độ chọn lọc 20%), nhưng với từ khóa hiếm (0,1% kết quả) DB vẫn phải lọc tuyến tính nhiều bản ghi. Search bài bản cần trường chuẩn hóa (không dấu, viết thường) cho prefix search, text index hoặc search engine chuyên dụng ở phase riêng.

## 7. Kết quả benchmark thực tế P0 → P5 (2,26 triệu bản ghi)

Đo trên cùng một container `mongo:7` cô lập (14 vCPU, 8 GiB RAM), seed tất định `20261201` gồm **2.260.500 bản ghi** (`50.500` projects, `1.000.000` tasks với 400k trong 1 dự án nóng, `210.000` timesheets, `1.000.000` time entries với 260k cho 1 user/dự án nóng), `limit = 20`, lấy trung vị 5 lần đo.

### So sánh độ trễ và số key quét (không tính `countDocuments` đã loại bỏ ở D5)

| Danh sách & Shape | Trang | P0 Offset (ms) | P5 Keyset (ms) | Tăng tốc | P0 Keys / Docs | P5 Keys / Docs | P0 SORT | P5 SORT |
|---|---:|---:|---:|---:|---:|---:|---|---|
| `projects` tất cả (50k) | 1 → 2.500 | 20,6 → 55,2 | **1,46 → 1,61** | **14× → 34×** | 0 / 50.500 | **21 → 20** | Yes | **No** |
| `projects` `status=active` (40k) | 1 → 2.000 | 21,1 → 49,8 | **1,11 → 1,02** | **19× → 49×** | 0 / 50.500 | **21 → 20** | Yes | **No** |
| `projects` `participantId` (5k) | 1 → 250 | 4,58 → 6,28 | **1,10 → 2,02** | **3× → 4×** | 5.000 / 5.000 | **22 → 20** | Yes | **No** |
| `tasks` `projectId` (400k) | 1 | 279,55 | **1,24** | **225×** | 400.000 / 400.000 | **21 / 21** | Yes | **No** |
| `tasks` `projectId` (400k) | 10.000 | 549,63 | **0,53** | **1.037×** | 400.000 / 400.000 | **21 / 21** | **Yes (3 spill, 273 MiB)** | **No** |
| `tasks` `projectId+status` (220k) | 10.000 | 324,74 | **1,46** | **222×** | 220.000 / 220.000 | **21 / 21** | **Yes (2 spill, 150 MiB)** | **No** |
| `tasks` `myTasks` (241k) | 10.000 | 379,33 | **1,70** | **223×** | 241.350 / 241.350 | **21 / 21** | **Yes (2 spill, 165 MiB)** | **No** |
| `timesheets` tất cả (210k) | 10.000 | 274,78 | **0,45** | **611×** | 0 / 210.000 | **22 / 21** | Yes (66 MiB) | **No** |
| `timesheets` `submitted` (115k) | 5.000 | 128,49 | **0,67** | **192×** | 0 / 210.000 | **22 / 21** | Yes (31 MiB) | **No** |
| `time_entries` `userId` 30 ngày (11k) | 1 | 55,73 (trả 11.160) | **1,12** (trả 20) | **50×** | 11.160 / 11.160 | **21 / 21** | Yes | **No** |
| `time_entries` `userId` 260k | 10.000 | 390,09 | **0,53** | **736×** | 260.000 / 260.000 | **22 / 21** | **Yes (2 spill)** | **No** |
| `time_entries` `projectId` 260k | 10.000 | 396,99 | **0,71** | **559×** | 260.000 / 260.000 | **22 / 21** | **Yes (2 spill)** | **No** |

### Hiệu năng `prevCursor`, `anchor` và chi phí đã loại bỏ

- **`prevCursor` (`before` lùi 1 trang từ trang sâu nhất)**: **0,46 – 2,10 ms**, đọc đúng **21–22 key / 21 doc**, 0 `SORT`.
- **`anchor` (đổi cột sort / đảo chiều / đổi filter từ trang 10.000)**: **1,14 – 3,86 ms** tổng cộng cho cả 3 truy vấn (`findOne` + seek xuôi + probe ngược), **23–25 key**, 0 `SORT`.
- **Chi phí `countDocuments` được loại bỏ (D5)**: tiết kiệm thêm **15,9 – 228,0 ms** và tối đa **400.000 lượt đọc** cho mỗi lần chuyển trang.
- **Đánh đổi dung lượng index (trade-off trung thực)**: tổng dung lượng index trên 976,4 MiB dữ liệu tăng từ **85,57 MiB (P0)** lên **448,86 MiB (P5)** (`projects`: 2,6 → 54,5 MiB với 21 index; `tasks`: 35,1 → 295,6 MiB; `timesheets`: 5,3 → 33,8 MiB; `time_entries`: 42,7 → 65,0 MiB). Vì mỗi cột sort nhân số index lên theo số shape lọc, whitelist sort (D2) cần được kiểm soát chặt, đặc biệt ở các bảng ghi nhiều.

## 8. Hướng dẫn thêm một danh sách phân trang mới

Tóm tắt 5 bước (bản đầy đủ có ví dụ code xem ở `HOW-TO.md`):

1. **Khai báo `defineListSpec`**: đặt `name` duy nhất, khai báo `sortable` (không cột `nullable`, bắt buộc `maxLength` cho `string`, kèm `collation` nếu cần), `defaultSort`, `limit`, `filters` và `indexedShapes`.
2. **Tạo compound index ESR**: với mỗi shape trong `indexedShapes` × mỗi cột trong `sortable`, tạo `{ ...equality, field: 1, _id: 1 }` kèm `partialFilterExpression: { deletedAt: null }` và đúng `collation` của cột sort; đánh dấu `required: true` cho mọi cột sort trong Mongoose schema.
3. **Gọi `paginate()` trong Repository**: tách rõ `baseScope` (quyền/xóa mềm — không băm), `routeScope` (route & path `projectId` — băm chống phát lại xuyên route), và `filter` (query lọc của người dùng).
4. **Dựng DTO bằng `CursorPageQuery(spec)` & cập nhật OpenAPI**: kế thừa `CursorPageQuery(spec)` (tự động thừa kế whitelist `sort`, biên `limit`, `maxCursorLength`, loại trừ `cursor`/`anchor`) và khai báo `cursor.maxLength` + `PageInfo` trong `apps/api-gateway/specs/identity/openapi.yml`.
5. **Khóa bằng `assertIndexedList` & test hồi quy D9**: chạy `assertIndexedList` trên Mongo thật với fixture đủ lớn (`> 2 * limit` có tie) và thêm test phát lại cursor xuyên dự án / xuyên route phải trả `CURSOR_MISMATCH`.

## Từ điển nhanh

| Thuật ngữ | Định nghĩa |
|---|---|
| Offset pagination | Phân trang bằng `skip((page - 1) * limit)` và `limit`; độ phức tạp O(N) theo độ sâu trang và dễ lệch dòng khi có ghi đồng thời. |
| Keyset pagination | Phân trang bằng điều kiện so sánh khóa của bản ghi mốc `(sortField, _id)`; độ phức tạp O(1) ở mọi độ sâu và ổn định khi chèn/xóa. |
| Tie-breaker (`_id`) | Khóa phụ duy nhất nối sau cột sort để đảm bảo thứ tự toàn phần khi nhiều bản ghi trùng giá trị cột sort. |
| Quy tắc ESR | Thứ tự cột tối ưu cho compound index MongoDB: **E**quality (bằng) → **S**ort (sắp xếp) → **R**ange (khoảng). |
| Partial Index | Index chỉ lập chỉ mục cho tập con document thỏa `partialFilterExpression` (ví dụ `{ deletedAt: null }`), giảm kích thước và giữ sạch kế hoạch `SORT_MERGE`. |
| `SORT_MERGE` | Stage của MongoDB trộn kết quả đã sắp xếp sẵn từ nhiều nhánh `IXSCAN` (sinh ra từ `$or` phẳng) mà không cần `SORT` trong RAM. |
| Bản ghi neo (`anchor`) | ID của bản ghi đầu màn hình gửi lên khi đổi sort/filter để server định vị lại vị trí gần nhất thay vì nhảy về trang đầu (D4). |
| Bất biến cursor | Quy tắc `nextCursor !== null ⇔ hasNext` và `prevCursor !== null ⇔ hasPrev` trên mọi trang, bảo đảm client không bao giờ bị kẹt. |
| `baseScope` | Điều kiện bảo mật và vòng đời do server ép (`deletedAt: null`, quyền truy cập); không băm vào `filterHash` và luôn áp lại ở DB. |
| `routeScope` | Tham số cố định bởi route/path (`route`, `projectId`); được băm cùng filter vào `filterHash` để chống phát lại cursor xuyên route/dự án (D9). |
| Collation | Quy tắc so sánh chuỗi theo ngôn ngữ (ví dụ `{ locale: 'vi', strength: 2 }`); truy vấn và index phải khai báo trùng khớp hoàn toàn. |
| `assertIndexedList` | Helper test trên MongoDB thật chạy `explain('executionStats')` để bắt thiếu index, `SORT` trong RAM, nested `$or` và sai collation ngay trong CI. |
