# Hướng dẫn thêm một danh sách phân trang mới

Tài liệu tham khảo nhanh 6 bước khi thêm một endpoint list dùng keyset pagination trong hệ thống này.

## Bước 1 — Khai báo `ListSpec` với `defineListSpec`

Tạo đặc tả trong module bootstrap của worker (ví dụ `apps/w-resource-management/src/bootstrap/list-specs.ts`):

```ts
import { defineListSpec } from '@lib-infrastructure/pagination';

export const invoiceListSpec = defineListSpec({
  name: 'invoices', // bắt buộc duy nhất để khóa cursor theo đúng danh sách (D9)
  sortable: {
    issuedAt: { field: 'issuedAt', type: 'date' },
    code: {
      field: 'code',
      type: 'string',
      maxLength: 32, // bắt buộc cho cột string; defineListSpec tự tính maxCursorLength <= 4096
      collation: { locale: 'vi', strength: 2 }, // tùy chọn
    },
  },
  defaultSort: { by: 'issuedAt', order: 'desc' },
  limit: { default: 20, max: 100 },
  filters: ['projectId', 'status'],
  indexedShapes: [
    ['projectId'],
    ['projectId', 'status'],
  ],
});
```

Checklist đặc tả:
- Mọi cột trong `sortable` **không bao giờ được `null`/`undefined`** (D8) — đánh dấu `required: true` trong Mongoose schema.
- Mọi cột `type: 'string'` phải khai báo `maxLength` khớp DTO ghi dữ liệu.
- Đặt `name` duy nhất theo danh sách.

## Bước 2 — Tạo compound index theo quy tắc ESR

Với mỗi `shape` trong `indexedShapes` × mỗi cột `col` trong `sortable`, tạo **một** index chiều tăng dần `(equality..., col.field: 1, _id: 1)` (MongoDB tự duyệt xuôi cho `asc` và ngược cho `desc`):

```ts
const activeOnly = { partialFilterExpression: { deletedAt: null } } as const;
const viCollation = { collation: { locale: 'vi', strength: 2 } } as const;

invoiceSchema.index({ projectId: 1, issuedAt: 1, _id: 1 }, activeOnly);
invoiceSchema.index({ projectId: 1, status: 1, issuedAt: 1, _id: 1 }, activeOnly);
invoiceSchema.index({ projectId: 1, code: 1, _id: 1 }, { ...activeOnly, ...viCollation });
invoiceSchema.index({ projectId: 1, status: 1, code: 1, _id: 1 }, { ...activeOnly, ...viCollation });
```

Lưu ý quan trọng:
- Dùng `partialFilterExpression: { deletedAt: null }` thay vì đặt `deletedAt: 1` ở đầu index (vì `{ deletedAt: null }` trong Mongo khớp cả `null` lẫn `undefined`, dễ làm hỏng `SORT_MERGE`).
- Nếu cột sort có `collation`, **index phải có đúng `collation` đó**.
- Nếu có truy vấn lọc theo danh sách ID (`projectIds`): chỉ dùng `$or` khi số nhánh `<= MAX_FLAT_OR_BRANCHES / 2` (32), vượt ngưỡng thì chuyển sang `$in` kèm index bỏ qua cột đa trị đó để tránh nested `$or` và `SORT` trong RAM.

## Bước 3 — Gọi `paginate()` trong Repository

Tách rạch ròi 3 lớp điều kiện:
1. **`baseScope`**: điều kiện bảo mật và vòng đời do server ép (`deletedAt: null`, `userId`, tập quyền). Không bao giờ đưa vào `filterHash`, luôn áp cho cả tìm `anchor` lẫn seek.
2. **`routeScope`**: tham số cố định bởi route/path do client chọn (`{ route: 'project-invoices', projectId }` hoặc `{ route: 'my-invoices' }`). Được băm vào `filterHash` để chặn phát lại cursor xuyên route/dự án (D9), không làm trùng điều kiện truy vấn.
3. **`filter`**: bộ lọc tùy chọn từ query string (`status`, `workDate: { $gte, $lte }`, …).

```ts
return paginate<Invoice>(this.model, {
  spec: invoiceListSpec,
  request: {
    sort: query.sort,
    order: query.order,
    limit: query.limit,
    cursor: query.cursor,
    anchor: query.anchor,
  },
  baseScope: { deletedAt: null, projectId },
  routeScope: { route: 'project-invoices', projectId },
  filter: query.status ? { status: query.status } : {},
  map: (doc) => fromDocument<Invoice>(doc),
});
```

## Bước 4 — Tạo DTO nhận request bằng `CursorPageQuery(spec)`

```ts
import { CursorPageQuery, OptionalField } from '@lib-infrastructure/gateway-rpc';
import { IsIn } from 'class-validator';
import { invoiceListSpec } from '../../../bootstrap/list-specs';

export class ListInvoicesDto extends CursorPageQuery(invoiceListSpec) {
  @OptionalField()
  @IsIn(['draft', 'paid'])
  status?: 'draft' | 'paid';
}
```

`CursorPageQuery(spec)` tự động validate:
- `sort` nằm trong whitelist `spec.sortable`
- `order` là `'asc' | 'desc'`
- `limit` là số nguyên trong `[1, spec.limit.max]`
- `cursor` đúng base64url và dài `<= spec.maxCursorLength`
- `anchor` là UUID v4 và loại trừ nhau với `cursor`

## Bước 5 — Khóa index bằng `assertIndexedList` trong Mongo test

Viết test tích hợp trên Mongo thật (seed đủ dữ liệu `> 2 * limit` cho **mọi** `indexedShapes`, có cả giá trị trùng lặp ở cột sort):

```ts
await assertIndexedList(repo.getModel(), invoiceListSpec, {
  baseScope: { deletedAt: null },
  sampleFilters: {
    projectId: 'proj-1',
    status: 'paid',
  },
  limit: 4,
});
```

Test sẽ **đỏ ngay** nếu thiếu bất kỳ index nào, sai collation, xuất hiện `SORT`/`COLLSCAN`, sinh nested `$or` / quá 64 nhánh, quét vượt `limit + 1 + allowance` khóa/document, hoặc fixture chưa đủ dòng.

Đừng quên thêm test hồi quy D9: lấy `nextCursor` từ project A (hoặc `/me/...`) rồi gửi sang project B (hoặc `/projects/:id/...`) phải ném `PaginationError('CURSOR_MISMATCH')`.

## Bước 6 — Cập nhật OpenAPI ở `api-gateway`

Trong `apps/api-gateway/specs/identity/openapi.yml`:
- Khai báo query param `sort` (enum đúng `sortable`), `order` (`asc`/`desc`), `limit` (`1..max`, default khớp spec), `cursor` (`minLength: 1`, `maxLength: <spec.maxCursorLength>`, `pattern: "^[A-Za-z0-9_-]+$"`), `anchor` (`format: uuid`).
- Response trả `{ items: [...], pageInfo: { $ref: "#/components/schemas/PageInfo" } }` (không có `total`, `page`).
- Chạy `api-gateway:test:e2e` xác nhận gateway chuyển tiếp `cursor` và `anchor` đúng xuống worker.
