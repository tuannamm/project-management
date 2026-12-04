# Keyset Pagination & Anchor

Phân trang O(1) trên MongoDB 7 — từ baseline tràn đĩa 550 ms xuống dưới 2 ms ở trang 10.000.

Tài liệu học tập & thiết kế đã triển khai trên `lib-infrastructure`, `api-gateway`, `w-resource-management`.

Note: Mở đầu bằng con số thật: trang 10.000 của 400k task giảm từ 549,6 ms (3 lần spill đĩa) xuống 0,53 ms (~1.037× nhanh hơn).

---

## Offset vs Keyset vs Range

| Tiêu chí | Offset (`skip/limit`) | Keyset (cursor) | Range (khoảng thời gian) |
|---|---|---|---|
| Độ phức tạp trang k | **O(k · limit)** | **O(limit)** — luôn O(1) | O(số dòng trong khoảng) |
| Chèn/xóa giữa chừng | Trùng hoặc sót dòng | **Không trùng, không sót** | Ổn định theo khoảng |
| Nhảy thẳng trang 47 | Được | Không (chỉ Trước/Sau) | Theo mốc ngày/tuần |

Note: Nhấn mạnh: hầu hết màn hình quản trị chỉ cần Trước/Sau và lọc; không cần nhảy trang số → chọn Keyset (D1).

---

## Vì sao bỏ `total` khỏi response list (D5)

- `countDocuments` trên 400k task mất **219–228 ms** mỗi trang (gần bằng cả truy vấn `find`).
- Trên `projects`/`timesheets` không có index phủ → `COLLSCAN` toàn bộ collection mỗi lần đổi trang.
- Giải pháp: trả `hasNext`/`hasPrev` bằng kỹ thuật **`limit + 1`** (tốn đúng 1 dòng thừa); đếm tổng tách thành API riêng khi thật sự cần.

Note: Giải thích 3 chiến lược đếm tổng khi phỏng vấn: exact count (chậm), estimatedDocumentCount (O(1) nhưng không nhận filter), capped count ("1000+").

---

## Quy tắc index ESR & bài học MongoDB 7

**E**quality → **S**ort → **R**ange, luôn kết thúc bằng `_id: 1` cùng chiều với cột sort:

`{ projectId: 1, status: 1, number: 1, _id: 1 }` với `partialFilterExpression: { deletedAt: null }`.

- Một index phục vụ cả `asc` và `desc` (Mongo duyệt B-tree hai chiều).
- Tránh đặt `deletedAt: 1` ở đầu index (lỗi `[undefined] ∪ [null]` phá `SORT_MERGE`).
- Trải phẳng `$or` thành một tầng (`<= 64` nhánh); vượt 32 project ở `/me/tasks` thì chuyển sang `$in` dùng `{ assigneeId, [status,] field, _id }` để không bao giờ rơi về `SORT`.

Note: Kể lại thực chiến review R2: khi user thuộc >32 project, `$or` bị đẩy vào trong `$or` của seek nên Mongo không subplan được.

---

## Seek `(field, _id)`, `before` và `anchor`

- `after`: `{ f > v } OR { f == v AND _id > id }`, lấy `limit + 1`.
- `before`: điều kiện ngược, sort đảo chiều, lấy `limit + 1` rồi **đảo mảng** trả đúng thứ tự.
- **`anchor` (D4)**: đổi sort/filter không về trang 1 → đọc bản ghi neo với `baseScope`, seek bao gồm mốc (`>=`/`<=`), thăm dò ngược `limit: 1` lấy `hasPrev`.
- **Fallback + bất biến**: trang cursor/anchor rỗng tự lùi về các dòng gần nhất; luôn giữ `nextCursor !== null ⇔ hasNext` và `prevCursor !== null ⇔ hasPrev`.

Note: Bất biến cursor là phát hiện rất giá trị từ review B1: nếu để `hasPrev: true, prevCursor: null`, client bị kẹt chết.

---

## Cursor an toàn (D9) & Giới hạn độ dài

`base64url({ v: 1, l: specName, s, o, d, k: [typedValue, id], h: filterHash })`

- **`l` + `routeScope`**: chặn phát lại cursor giữa `/me/tasks`, `/projects/A/tasks`, `/projects/B/tasks` và `/projects` (`CURSOR_MISMATCH`).
- **`baseScope` không băm**: thay đổi quyền không vô hiệu hóa cursor và luôn được áp lại ở DB.
- **Độ dài theo spec**: `6 * maxLength` byte/ký tự (bao gồm cả UTF-8 4 byte & JSON escape `\u00xx`), trần 4096. Lỗi client → `400`, lỗi server/spec → `500`.

Note: B2 + R1 + R3 là 3 ví dụ kinh điển của phòng thủ biên dữ liệu thực tế (tên tiếng Việt 100 ký tự, ký tự điều khiển, replay xuyên route).

---

## Bẫy khi sort & Phạm vi Search

- **Thiếu `_id` tie-breaker**: giá trị trùng (như 2.100 timesheet cùng `weekStart`) gây lặp/mất dòng.
- **Trường `nullable` (D8)**: loại `dueDate`, `submittedAt` khỏi whitelist — `null` nằm lệch thứ tự BSON và gây lỗi seek.
- **Collation tiếng Việt**: `{ locale: 'vi', strength: 2 }` phải trùng khít giữa query và index.
- **Search (D7)**: `$regex` không hỗ trợ index prefix trong Mongo; để phase sau với trường chuẩn hóa hoặc search engine.

Note: Nhấn mạnh: `assertIndexedList` tự động bắt thiếu index, sai collation, và nested `$or` trong CI.

---

## Benchmark P0 → P5 (2,26 triệu bản ghi)

| Danh sách (trang sâu) | P0 Offset | P5 Keyset | Tăng tốc | P0 → P5 Keys |
|---|---:|---:|---:|---:|
| `tasks` 400k (p10.000) | 549,6 ms (3 spill) | **0,53 ms** | **1.037×** | 400.000 → **21** |
| `time_entries` 260k (p10.000) | 390,1 ms (2 spill) | **0,53 ms** | **736×** | 260.000 → **22** |
| `timesheets` 210k (p10.000) | 274,8 ms | **0,45 ms** | **611×** | 210.000 → **22** |
| `projects` 50k (p2.500) | 55,2 ms | **1,61 ms** | **34×** | 50.500 → **20** |

- `prevCursor`: **0,46–2,10 ms** · `anchor` (3 query nhẹ): **1,14–3,86 ms**.
- Đánh đổi: dung lượng index tăng từ **85,6 MiB → 448,9 MiB** trên 976 MiB data.

Note: Luôn nói cả hai mặt: tốc độ đọc tăng hàng trăm lần, đổi lại dung lượng index và chi phí ghi tăng — cân nhắc số cột sort cho mỗi collection.

---

## Thêm một danh sách mới trong 5 phút

1. `defineListSpec({ name, sortable, defaultSort, limit, filters, indexedShapes })`.
2. Thêm compound index ESR (`partialFilterExpression: { deletedAt: null }` + collation nếu có).
3. Gọi `paginate(model, { spec, request, baseScope, routeScope, filter, map })`.
4. Kế thừa `CursorPageQuery(spec)` cho DTO + cập nhật OpenAPI.
5. Gọi `assertIndexedList(model, spec, ...)` + test replay `CURSOR_MISMATCH`.

Note: Kết thúc bằng thông điệp kiến trúc: thư viện ép đúng kỷ luật ngay khi code (type + `defineListSpec` + `assertIndexedList`), không dựa vào trí nhớ lập trình viên.
