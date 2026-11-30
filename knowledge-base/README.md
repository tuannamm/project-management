# Knowledge Base

Một file `index.html` gộp sổ tay của mọi project để ôn phỏng vấn và thuyết trình.

- **Nội dung không nằm ở đây.** Mỗi project tự giữ nguồn trong `apps/<project>/documents/*.md`
  và sinh `knowledge-base/projects/<id>/knowledge.html`. Knowledge base nhúng nguyên văn file đó, chỉ thêm
  trang chủ (tiến độ, danh sách mọi chủ đề) và thanh chuyển project.
- **Không sửa tay `index.html`**: nó được sinh từ `template.html` + `projects.json`.

## Build

```bash
npm run docs:knowledge-base                  # sinh lại sổ tay từng project từ markdown, rồi gộp
node knowledge-base/build.mjs --no-rebuild   # chỉ gộp các knowledge.html đã có
```

Mở `knowledge-base/index.html` trong trình duyệt. Link trực tiếp:
`#home`, `#api-gateway`, `#api-gateway/topic-3`, `#service-discovery/practice`, `#api-gateway/slides`.

## Clean Architecture

Mục `#clean-architecture` gồm 17 bài học (bài 14 là phần so sánh Clean Architecture, DDD và CQRS, bài 15 là SOLID/Boundary/cấu trúc dự án, bài 16 là RBAC).
Nguồn đặt trong `apps/w-identity/documents/`: `KNOWLEDGE.md`, `INTERVIEW-QUESTIONS.md`, `SLIDES.md`.
Ví dụ dựa trên thiết kế và code w-identity đã có kiểm thử local; không đại diện cho kinh nghiệm vận hành production. Các thao tác quản lý tài khoản hiện bị `AuthorizationPolicy.management()` từ chối nên được ghi là kịch bản thiết kế.
Ví dụ quán ăn và hai sơ đồ minh họa nằm ở bài 0–1. Luyện câu hỏi ở `#clean-architecture/practice`; đánh dấu đã thuộc/cần ôn được lưu riêng trên trình duyệt (`ca-practice-marks`).

## Domain-Driven Design

Mục `#ddd` là sổ tay riêng, tách khỏi Clean Architecture: 8 bài (Strategic, Tactical, ví dụ nhà hàng, anemic model/Event Storming, DDD ở w-identity), câu hỏi, thuật ngữ và slide.
Nguồn đặt trong `apps/w-identity/documents/ddd/` (cùng định dạng, kèm `ddd-restaurant-contexts.svg`); template ở `knowledge-base/projects/ddd/template.html`; đánh dấu ôn tập dùng khóa `ddd-practice-marks`, nên tiến độ cũ của các câu DDD từng nằm trong Clean Architecture không được chuyển sang.
Dự án này đăng ký trong `projects.json` với thêm trường `docs` (`documents/ddd`) để builder biết đọc thư mục nào.
Sinh lại các sổ tay của w-identity (clean-architecture, ddd, authz, oidc): `npm exec nx run w-identity:docs:knowledge` (hoặc `npm run docs:knowledge` trong `apps/w-identity`); sinh lại toàn bộ bằng lệnh build ở trên.

## Phân quyền

Mục `#authz` là sổ tay riêng về authentication/authorization: mô hình RBAC (các collection `users`, `user_roles`, `roles`, `permissions`), luồng từ đăng nhập đến từng request (có sơ đồ `authz-flow.svg`), UI render theo quyền, gateway kiểm tra bằng `x-required-permissions`, cache/single-flight/fail closed, so sánh với permission trong JWT, và trạng thái triển khai.
Nguồn đặt trong `apps/w-identity/documents/authz/`; template ở `knowledge-base/projects/authz/template.html`; đánh dấu ôn tập dùng khóa `authz-practice-marks`. Đăng ký trong `projects.json` với trường `docs` (`documents/authz`).
Nội dung này từng nằm ở bài 17 của sổ tay Clean Architecture và đã được tách ra.

## Keycloak và OIDC

Mục `#oidc` là sổ tay riêng về cách client tương tác với Keycloak: OAuth 2.0 và OIDC, endpoint, Authorization Code + PKCE từng bước, ba loại token và claim, xác minh token, session SSO khác token, làm mới và xoay vòng refresh token, đăng xuất (cái gì mất, cái gì còn), lưu token và các tấn công, chẩn đoán lỗi thật, cách nói khi phỏng vấn, và bài 11 về những điều riêng của SPA (vòng đời trang khi đăng nhập, `/callback` và history fallback, làm mới token, CORS/preflight, rủi ro XSS và BFF, chẩn đoán lỗi từ UI).
Thông số (thời hạn token, tên cookie, mã lỗi) được đo bằng script trên Keycloak 26 local với một realm tạm. Nguồn đặt trong `apps/w-identity/documents/oidc/` (kèm `login-logout-flow.svg`, `token-session-lifecycle.svg`); template ở `knowledge-base/projects/oidc/template.html`; đánh dấu ôn tập dùng khóa `oidc-practice-marks`.

## Transactional Outbox

Mục `#outbox` là sổ tay về Transactional Outbox: dual write, cấu trúc outbox và transaction trên MongoDB, relay (claim bằng lease, publisher confirm), at-least-once và inbox idempotent, thứ tự/retry/poison message, polling so với change stream, vận hành, và cách nói khi phỏng vấn (có sơ đồ `outbox-flow.svg` và mô phỏng tương tác ở trang Tổng quan).
Đây là tài liệu thiết kế: dự án chưa cài outbox và code ví dụ chưa chạy thử. Nguồn đặt trong `apps/w-identity/documents/outbox/`; template ở `knowledge-base/projects/outbox/template.html`; đánh dấu ôn tập dùng khóa `outbox-practice-marks`.

## Resource Management

Mục `#resource-management` là sổ tay thiết kế của worker `w-resource-management` (dự án, thành viên, task, time entry, timesheet tuần), gồm 8 bài (0–7): hai lớp phân quyền, tin gateway so với phòng thủ nhiều lớp, aggregate (Project nhúng members, Task tách riêng), counter `$inc`, optimistic concurrency và idempotency key, state machine và khoá timesheet suy ra (kèm race được chấp nhận), tuần/múi giờ, và vì sao chưa có sự kiện (outbox); kèm 21 câu luyện tập và 8 slide.
Đây là tài liệu thiết kế theo CONTRACT; code ví dụ là minh họa. Nguồn đặt trong `knowledge-base/projects/resource-management/documents/` (`PLAN.md` có quyết định D1–D12, các pha P0–P5 và phụ lục CONTRACT); đánh dấu ôn tập dùng khóa `resource-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs resource-management knowledge-base/projects/resource-management/documents`, rồi `node knowledge-base/build.mjs --no-rebuild` (cần gói `marked` cài tạm).

## Thêm project mới

1. Trong `apps/<project>/`: viết `documents/KNOWLEDGE.md`, `INTERVIEW-QUESTIONS.md`, `SLIDES.md`
   (cùng định dạng với api-gateway) và copy thư mục `scripts/` từ api-gateway, sửa phần
   Tổng quan (hero, sơ đồ, simulator) trong `knowledge-base/projects/<id>/template.html`.
   Đổi key localStorage (`gw-…`) sang tiền tố riêng để tiến độ không lẫn giữa các project.
2. Thêm một dòng vào `projects.json` (`id`, `name`, `app`, `tagline`; thêm `docs` nếu tài liệu không nằm ở `documents/`).
3. Chạy `npm run docs:knowledge-base`.
