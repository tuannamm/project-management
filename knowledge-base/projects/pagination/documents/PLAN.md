# Plan: Pagination dùng chung (keyset + bản ghi neo)

> Trạng thái: **ĐÃ HOÀN THÀNH & NGHIỆM THU (2026-12-04)** — áp dụng trên `lib-infrastructure`, `api-gateway`, `w-resource-management`.
> Phạm vi: `lib-infrastructure` (lib mới `pagination`, bộ chạy Mongo trong `database`, `CursorPageQuery` trong `gateway-rpc`), `api-gateway`, `w-resource-management`.
> Ngoài phạm vi: search toàn văn (D7), đếm tổng `total` (D5), Keycloak / `w-identity` / `w-authorization`, chế độ offset.

---

## 1. Quyết định đã chốt (D1–D10)

| # | Quyết định | Nguồn |
|---|---|---|
| D1 | **Chỉ dùng keyset (cursor)** cho mọi danh sách. Không làm chế độ offset trong phase này; giữ nguyên `PageQuery` offset cũ cho `w-identity` và `w-authorization` | User: không cần nhảy trang, bỏ qua Keycloak |
| D2 | **Server khai báo cột được sort** (whitelist) trong đặc tả danh sách (`ListSpec`); client chỉ chọn trong danh sách đó | User |
| D3 | **Sort đúng 1 cột** + `_id` làm khóa phụ (tie-breaker) do thư viện tự thêm | User |
| D4 | **Đổi sort hoặc filter không về trang đầu**: giữ **bản ghi neo** (`anchor`) | User |
| D5 | **Response không có `total`.** Đếm tổng là một API riêng ở phase sau | User |
| D6 | **Đổi thẳng contract response list** (`{ items, pageInfo }`), không giữ kiểu cũ song song | User |
| D7 | **Không làm search** trong phase này. `$regex` hiện có ở project list giữ nguyên chức năng | User |
| D8 | **Không cho sort trên trường có thể `null`**; thư viện từ chối đặc tả có cột `nullable: true` ngay lúc khởi động (`INVALID_SPEC`) | Orchestrator |
| D9 | Cursor sai list, sai route scope, sai sort hoặc sai filter thì **báo lỗi rõ ràng (`CURSOR_MISMATCH`)**, không tự đoán. Giữ vị trí khi đổi sort/filter chỉ đi qua `anchor` | Orchestrator |
| D10 | Chia code 3 lớp: `@lib-infrastructure/pagination` (lõi thuần, không phụ thuộc gì), bộ chạy Mongo + `assertIndexedList` trong `@lib-infrastructure/database`, DTO `CursorPageQuery(spec)` trong `@lib-infrastructure/gateway-rpc` | Orchestrator |

---

## 2. Cơ chế và các làm rõ sau thiết kế

### 2.1 Thứ tự và điều kiện seek

Sort luôn là `(field, _id)` **cùng chiều** `order`. Nhờ cùng chiều, **một index `{ ...filters, field: 1, _id: 1 }` phục vụ cả `asc` lẫn `desc`**, vì MongoDB duyệt B-tree index được theo cả hai chiều.

Với bản ghi mốc có giá trị `(v, id)`:

| Hướng đi | `order = asc` | `order = desc` |
|---|---|---|
| `after` (trang sau) | `{ $or: [ { f: { $gt: v } }, { f: { $gte: v, $lte: v }, _id: { $gt: id } } ] }` | `{ $or: [ { f: { $lt: v } }, { f: { $gte: v, $lte: v }, _id: { $lt: id } } ] }` |
| `before` (trang trước) | Điều kiện ngược chiều, sort đảo chiều, lấy `limit + 1` rồi **đảo lại** kết quả | (tương tự) |

> Ghi chú triển khai MongoDB 7: nhánh hòa (tie) viết `{ f: { $gte: v, $lte: v }, _id: { $gt/$lt: id } }` để giữ khoảng index chặt `[v, v]` đồng thời tránh việc subplanner rút gọn về unique index 1 cột (thiếu `_id` sẽ gây `SORT` trong RAM). Khi bộ lọc hoặc `baseScope` cũng có `$or` ở cấp ngoài, `buildSeekQuery` trải phẳng thành một `$or` duy nhất (tối đa `MAX_FLAT_OR_BRANCHES = 64`) để MongoDB lập kế hoạch `SORT_MERGE` trên mọi nhánh `IXSCAN`.

Luôn lấy `limit + 1` bản ghi: thừa 1 bản ghi nghĩa là còn trang kế tiếp theo hướng đang đi.

### 2.2 Cờ `hasNext` / `hasPrev` và bất biến cursor

| Tình huống | `hasNext` | `hasPrev` |
|---|---|---|
| Trang đầu (không cursor, không anchor) | Thừa 1 bản ghi | `false` |
| Đi `after` bằng cursor (có kết quả) | Thừa 1 bản ghi | `true` |
| Đi `before` bằng cursor (có kết quả) | `true` | Thừa 1 bản ghi |
| Đi bằng `anchor` | Thừa 1 bản ghi | Thăm dò 1 bản ghi theo chiều ngược (`limit: 1`) |

**Bất biến áp dụng cho mọi trang (kể cả trang rỗng):**
`nextCursor !== null` **khi và chỉ khi** `hasNext === true`;
`prevCursor !== null` **khi và chỉ khi** `hasPrev === true`.

Nhờ bất biến này, client không bao giờ rơi vào trạng thái biết còn trang (`hasPrev: true`) nhưng `prevCursor: null` nên bị kẹt.

### 2.3 Bản ghi neo (`anchor`) và fallback trang rỗng

Khi đổi sort hoặc filter, client gửi `anchor = id` của bản ghi đang ở đầu màn hình và **không gửi `cursor`** (gửi đồng thời cả hai → `400 VALIDATION_ERROR` với reason `CURSOR_AND_ANCHOR`).

1. Server đọc bản ghi neo theo `_id`, **áp phạm vi nền `baseScope`** (quyền truy cập, `deletedAt: null`) nhưng **không áp filter người dùng**. Bản ghi ngoài quyền xem coi như không tồn tại.
2. Không tìm thấy bản ghi neo (đã xóa hoặc không có quyền) → trả **trang đầu** theo sort và filter mới.
3. Tìm thấy → lấy giá trị `(v, id)` theo **cột sort mới**, seek **bao gồm cả mốc** (`$gte`/`$lte` trên cặp `(f, _id)`), kèm filter mới.
4. Bản ghi neo bị filter mới loại ra → seek theo giá trị vẫn rơi vào **vị trí gần nhất** trong tập mới.
5. *(Làm rõ 2026-12-01 — anchor vượt cuối danh sách)* Nếu seek bao gồm mốc không còn bản ghi nào phía sau, trả **tối đa `limit` bản ghi gần nhất phía trước** (seek ngược từ vị trí neo, đảo lại đúng thứ tự yêu cầu), `hasNext = false`, `nextCursor = null`, `hasPrev` xác định theo `limit + 1` của chiều ngược. Chỉ khi không có bản ghi nào khớp mới trả `items: []` với cả hai cờ `false` và hai cursor `null`.
6. *(Làm rõ 2026-12-04 — trang cursor rỗng khi dữ liệu bị xóa giữa hai lần gọi)*
   - Cursor `after` trả rỗng → seek ngược từ khóa cursor **bao gồm cả bản ghi mốc nếu nó còn tồn tại**, đảo lại đúng thứ tự (`hasNext = false`, `hasPrev` từ `limit + 1`).
   - Cursor `before` trả rỗng → seek xuôi từ khóa cursor **bao gồm cả bản ghi mốc nếu nó còn tồn tại** (`hasPrev = false`, `hasNext` từ `limit + 1`).
   - Chỉ trả `items: []` khi tập khớp hoàn toàn rỗng.

### 2.4 Cursor, ràng buộc phạm vi và độ dài theo spec

- Chuỗi mờ: base64url của JSON `{ v: 1, l?: specName, s: sortKey, o: order, d: 'after' | 'before', k: [typedValue, id], h: filterHash }`.
- Giá trị gắn kiểu (`date`, `number`, `string`) để khôi phục đúng kiểu nguyên bản.
- *(Làm rõ sau review R1)* Cursor gắn chặt với **định danh danh sách** (`spec.name` → trường `l`) và **tham số phạm vi do route cố định** (`routeScope`, ví dụ `{ route: 'project-tasks', projectId }` hoặc `{ route: 'my-tasks' }`), gộp vào `filterHash` cùng filter người dùng nhưng **tuyệt đối không gộp phạm vi phân quyền suy ra từ server (`baseScope`)**. Nhờ vậy:
  - Không thể phát lại cursor từ `/me/tasks` sang `/projects/:id/tasks` hay từ dự án A sang dự án B (`CURSOR_MISMATCH`).
  - Quyền truy cập (`baseScope`) luôn được server áp lại khi thực thi truy vấn mà không làm hỏng cursor hợp lệ.
- *(Làm rõ 2026-12-04 & R3 — độ dài tối đa theo spec)* Mỗi cột `string` được sort **bắt buộc** khai báo `maxLength` (số ký tự). `defineListSpec` tính độ dài base64url xấu nhất bằng `6 byte/ký tự` (bao trọn cả ký tự UTF-8 4 byte lẫn chuỗi thoát JSON `\u00xx` 6 byte cho ký tự điều khiển) + phần khung JSON + `spec.name`, từ chối ngay lúc khởi động (`INVALID_SPEC`) nếu vượt trần tuyệt đối **4096**.
- Lỗi từ phía client (`INVALID_CURSOR`, `CURSOR_MISMATCH`, `CURSOR_AND_ANCHOR`, `INVALID_SORT`, `INVALID_LIMIT`) trả `400 VALIDATION_ERROR`. Lỗi cấu hình `INVALID_SPEC` và lỗi server tự mã hóa dữ liệu trong DB luôn trả `500 INTERNAL_ERROR` (không lộ ID bản ghi nội bộ).
- Không cần ký mật mã: mọi quyền và điều kiện lọc đều được server áp lại trong DB.

### 2.5 Sort trên chuỗi và collation

Cột kiểu `string` có thể khai báo `collation` (ví dụ `Project.name` dùng `{ locale: 'vi', strength: 2 }`). Truy vấn và index **phải dùng cùng một collation**, nếu không MongoDB sẽ bỏ qua index và rơi về `SORT` trong RAM. `defineListSpec` từ chối thuộc tính collation lạ (`INVALID_SPEC`), còn `assertIndexedList` tự động phát hiện lệch collation.

---

## 3. Kiến trúc 3 gói trong `lib-infrastructure`

1. **`@lib-infrastructure/pagination`** (không phụ thuộc bên ngoài):
   - `defineListSpec`: chuẩn hóa, tính `maxCursorLength`, kiểm D8/collation/`indexedShapes`, `Object.freeze` sâu.
   - `resolvePageRequest`, `computeFilterHash`, `encodeCursor`, `parseCursor`, `decodeCursor`, `buildSeekPredicate`, `getFieldValue`, `PaginationError`.
   - Kiểu `PageRequest`, `PageInfo`, `Page<T>`, `ListSpec`.
2. **`@lib-infrastructure/database`**:
   - `paginate(model, { spec, request, baseScope, routeScope, filter, map })`: thực thi 3 chế độ (trang đầu, cursor + fallback, anchor + tail fallback), trải phẳng `$or` tối đa `MAX_FLAT_OR_BRANCHES = 64`.
   - `assertIndexedList(model, spec, options)`: kiểm `explain('executionStats')` cho toàn bộ tổ hợp `indexedShapes × sortable × {asc, desc} × {first, cursor}` — báo lỗi ngay nếu có `SORT`, `COLLSCAN`, nested `$or` / vượt 64 nhánh, `IXSCAN` không phủ đủ trường lọc + `(sortField, _id)`, `totalKeysExamined`/`totalDocsExamined` vượt `limit + 1 + allowance`, hoặc fixture quá ít dữ liệu.
3. **`@lib-infrastructure/gateway-rpc`**:
   - `CursorPageQuery(spec)`: sinh DTO NestJS/class-validator validate `sort`, `order`, `limit`, `cursor` (độ dài tối đa theo `spec.maxCursorLength`, pattern base64url), `anchor` (UUID v4), và loại trừ nhau (`@ExclusiveWith`).
   - Giữ nguyên `PageQuery({ defaultLimit, maxLimit })` offset cũ cho `w-identity` và `w-authorization`.
   - `createGatewayErrorFilter`: ánh xạ chỉ 5 mã lỗi client của `PaginationError` sang HTTP 400; `INVALID_SPEC` rơi về 500.

---

## 4. Phạm vi áp dụng trong dự án

| Danh sách (`w-resource-management`) | `spec.name` | Cột sort (D8) | `maxCursorLength` |
|---|---|---|---|
| `GET /projects` | `projects` | `createdAt` (mặc định desc), `name` (`maxLength: 100`, `vi` strength 2), `key` (`maxLength: 10`) | 1051 |
| `GET /projects/:id/tasks`, `GET /me/tasks` | `tasks` | `number` (mặc định desc), `createdAt` (`dueDate` bị loại theo D8 vì nullable) | 290 |
| `GET /me/time-entries`, `GET /projects/:id/time-entries` | `time-entries` | `workDate` (mặc định desc, `maxLength: 10`) | 335 |
| `GET /timesheets` | `timesheets` | `weekStart` (mặc định desc, `maxLength: 10`; `submittedAt` bị loại theo D8 vì nullable) | 334 |

- `api-gateway`: cập nhật `specs/identity/openapi.yml` cho 6 route list (`sort`, `order`, `limit`, `cursor`, `anchor`, schema `PageInfo` chung) và E2E kiểm chuyển tiếp tham số.
- `w-identity` & `w-authorization`: không thay đổi.

---

## 5. Tiến độ các pha (P0–P6) & Kết quả nghiệm thu

- **P0**: Đo mốc offset trên 2,26 triệu bản ghi Mongo 7 — mọi danh sách đều dính `SORT` trong RAM; `tasks` trang 10.000 mất 549,6 ms và tràn đĩa 3 lần (273 MiB).
- **P1 & P1'**: Xây `@lib-infrastructure/pagination` song song với bộ test tính chất độc lập (112 test conformance + 3 mutant).
- **P2**: Xây `paginate()` và `assertIndexedList()` trong `@lib-infrastructure/database`; đạt 112/112 conformance trên Mongo 7 thật và diệt 3/3 mutant.
- **P3**: Xây `CursorPageQuery(spec)` trong `@lib-infrastructure/gateway-rpc` và cập nhật `api-gateway`.
- **P4**: Chuyển 4 danh sách trong `w-resource-management`, bổ sung index ESR (partial `deletedAt: null`), chạy `assertIndexedList`, Mongo integration và 10/10 nhóm E2E.
- **P5**: Review độc lập phát hiện B1, B2, SF1–SF6 và sau đó R1–R4; tất cả đã sửa và được duyệt (**APPROVED**). Đo lại P5: trang 10.000 còn **0,45–1,70 ms** (nhanh hơn **200×–1.037×**), **0 `SORT`**, **0 tràn đĩa**, **21–25 keys examined** ở mọi độ sâu.
- **P6**: Lưu tài liệu học tập + thiết kế vào `knowledge-base/projects/pagination/` và phát hành lên `origin/main`.

---

## 6. Để sau (ngoài phạm vi phase này)

- API đếm tổng riêng (D5).
- Search: tiền tố trên trường chuẩn hóa, text index hoặc công cụ tìm kiếm chuyên dụng (D7).
- Sort nhiều cột hoặc sort trên trường nullable (`dueDate`, `submittedAt`) (D3, D8).
- Directory người dùng hiện quét danh sách Keycloak theo từng request.
- Chế độ offset dùng chung, nếu có bài toán thật sự cần nhảy trang số.
