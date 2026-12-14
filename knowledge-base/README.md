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

Mục `#ddd` là sổ tay riêng, tách khỏi Clean Architecture, gồm 17 bài (0–16) chia 4 phần: Strategic Design (ngôn ngữ chung, bounded context, subdomain/distillation, đủ 9 pattern của context map), Tactical Design có code TypeScript minh họa (entity/value object, aggregate với 4 quy tắc của Vernon và optimistic locking, các loại service/specification, domain event và outbox, repository/factory/unit of work), Thực hành (Event Storming, Transaction Script và anemic model, ví dụ nhà hàng làm trọn vẹn), So sánh và áp dụng (bài 13 so sánh DDD với Clean Architecture, bài 14 về CQRS/Event Sourcing/Microservices, bài 15 về Hexagonal/Onion, bài 16 phân tích User/Role/UserRole ở w-identity kèm race condition của `DeleteRoleHandler`).
Code TypeScript ở bài 5–15 là minh họa, chưa chạy thử; phần "đề xuất" ở bài 16 chưa triển khai.
Nguồn đặt trong `apps/w-identity/documents/ddd/` (cùng định dạng, kèm `ddd-restaurant-contexts.svg`, `ddd-context-map.svg`, `ddd-clean-mapping.svg`); template ở `knowledge-base/projects/ddd/template.html`; đánh dấu ôn tập dùng khóa `ddd-practice-marks`, nên tiến độ cũ của các câu DDD từng nằm trong Clean Architecture không được chuyển sang.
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

## RabbitMQ

Mục `#rabbitmq` là sổ tay học RabbitMQ từ nền tảng, gồm 15 bài (0–14): vì sao cần broker, connection và channel, exchange và binding, queue, ack và prefetch, ba chặng không mất message, at-least-once và idempotent, DLX và retry, thứ tự, patterns, vận hành, cluster và quorum queue, so sánh với Kafka, và cách nói khi phỏng vấn (có sơ đồ `rabbitmq-routing.svg`).
Đây là tài liệu lý thuyết tổng quát, không mô tả code của `@lib-infrastructure/rabbitmq`; code `amqplib` chỉ để minh họa và chưa chạy thử. Nguồn đặt trong `apps/w-identity/documents/rabbitmq/`; template ở `knowledge-base/projects/rabbitmq/template.html`; đánh dấu ôn tập dùng khóa `rabbitmq-practice-marks`.

## Saga Pattern

Mục `#saga` là sổ tay về Saga Pattern, gồm 12 bài (0–11): giao dịch phân tán và vì sao không dùng 2PC, choreography và orchestration (sơ đồ `saga-styles.svg`), ba loại bước (compensatable, pivot, retriable), thiết kế compensating transaction, thiếu isolation và 6 countermeasure, độ tin cậy (outbox, idempotent, retry, timeout), state machine (sơ đồ `saga-state-machine.svg`), code orchestrator bằng NestJS TCP, saga tạo project kèm Keycloak, công cụ (Temporal, Camunda, Step Functions…), và cách nói khi phỏng vấn.
Đây là tài liệu thiết kế: dự án chưa cài saga, code chưa chạy thử, saga tạo project ở bài 9 là đề xuất. Nguồn đặt trong `knowledge-base/projects/w-identity/documents/saga/`; template ở `knowledge-base/projects/saga/template.html`; đánh dấu ôn tập dùng khóa `saga-practice-marks`.
Sinh lại sổ tay này: `node knowledge-base/build-handbook.mjs saga knowledge-base/projects/w-identity/documents/saga`, rồi `node knowledge-base/build.mjs --no-rebuild`. `build-handbook.mjs` là builder chung (tham số `<id> <thư mục docs>`, tự nhúng ảnh `./*.svg` dạng base64), dùng được cho các sổ tay khác có cùng định dạng markdown.

## OOP

Mục `#oop` là sổ tay độc lập về lập trình hướng đối tượng, gồm 14 bài (0–13): bốn trụ cột, composition so với inheritance, quan hệ giữa các lớp, SOLID (tóm tắt, bản đầy đủ ở `#solid`), coupling/cohesion, design pattern, OOP trong TypeScript/JavaScript, anti-pattern và OOP so với FP, cách nói khi phỏng vấn; kèm 48 câu luyện tập và 15 slide.
Đây là tài liệu lý thuyết tổng quát, không mô tả code dự án; code TypeScript chưa chạy thử. Nguồn đặt trong `knowledge-base/projects/oop/documents/`; template ở `knowledge-base/projects/oop/template.html`; đánh dấu ôn tập dùng khóa `oop-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs oop knowledge-base/projects/oop/documents`, rồi `node knowledge-base/build.mjs --no-rebuild` (builder cần gói `marked`, repo chưa khai báo nên phải cài tạm).

## SOLID

Mục `#solid` là sổ tay độc lập, tách ra từ bài 8 của `#oop` (bài đó nay chỉ còn bản tóm tắt), gồm 11 bài (0–10): SOLID trong 60 giây, từng nguyên tắc SRP/OCP/LSP/ISP/DIP kèm ví dụ vi phạm và cách sửa, bài refactor `OrderService` xuyên suốt, liên hệ với design pattern và kiến trúc (Clean Architecture/Hexagonal), SOLID trong TypeScript/NestJS (token DI), khi nào không áp dụng, và cách nói khi phỏng vấn; kèm 37 câu luyện tập và 13 slide.
Đây là tài liệu lý thuyết tổng quát; code TypeScript chưa chạy thử. Nguồn đặt trong `knowledge-base/projects/solid/documents/`; template ở `knowledge-base/projects/solid/template.html`; đánh dấu ôn tập dùng khóa `solid-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs solid knowledge-base/projects/solid/documents`, rồi `node knowledge-base/build.mjs --no-rebuild`.

## Resource Management

Mục `#resource-management` là sổ tay thiết kế của worker `w-resource-management` (dự án, thành viên, task, time entry, timesheet tuần), gồm 8 bài (0–7): hai lớp phân quyền, tin gateway so với phòng thủ nhiều lớp, aggregate (Project nhúng members, Task tách riêng), counter `$inc`, optimistic concurrency và idempotency key, state machine và khoá timesheet suy ra (kèm race được chấp nhận), tuần/múi giờ, và vì sao chưa có sự kiện (outbox); kèm 21 câu luyện tập và 8 slide.
Đây là tài liệu thiết kế theo CONTRACT; code ví dụ là minh họa. Nguồn đặt trong `knowledge-base/projects/resource-management/documents/` (`PLAN.md` có quyết định D1–D12, các pha P0–P5 và phụ lục CONTRACT); đánh dấu ôn tập dùng khóa `resource-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs resource-management knowledge-base/projects/resource-management/documents`, rồi `node knowledge-base/build.mjs --no-rebuild` (cần gói `marked` cài tạm).

## Pagination

Mục `#pagination` là sổ tay học tập và thiết kế phân trang dùng chung (keyset + bản ghi neo) đã triển khai trên `@lib-infrastructure/pagination`, `@lib-infrastructure/database`, `@lib-infrastructure/gateway-rpc`, `api-gateway` và `w-resource-management`, gồm 9 bài (0–8): so sánh offset/keyset/range, chiến lược đếm tổng (D5), quy tắc index ESR + partial index + `$or` `SORT_MERGE` (bao gồm ngưỡng 32 dự án ở `/me/tasks`), cơ chế seek `(field, _id)` và `before`, bản ghi neo (`anchor`) + fallback trang rỗng + bất biến cursor, ràng buộc phạm vi cursor (D9: `spec.name` + `routeScope`) và giới hạn độ dài theo spec, các bẫy khi sort (`_id`, `null`, collation tiếng Việt) và phạm vi search (D7), kết quả đo P0→P5 trên 2,26 triệu bản ghi, và hướng dẫn thêm danh sách phân trang mới; kèm 19 câu luyện tập và 9 slide.
Nguồn đặt trong `knowledge-base/projects/pagination/documents/` (`PLAN.md`, `KNOWLEDGE.md`, `HOW-TO.md`, `INTERVIEW-QUESTIONS.md`, `SLIDES.md`); template ở `knowledge-base/projects/pagination/template.html`; đánh dấu ôn tập dùng khóa `pagination-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs pagination knowledge-base/projects/pagination/documents`, rồi `node knowledge-base/build.mjs --no-rebuild`.

## Circuit Breaker

Mục `#circuit-breaker` là sổ tay học tập và ôn phỏng vấn về Circuit Breaker gắn với cài đặt thật trong `apps/api-gateway`, gồm 11 bài (0–10): lỗi dây chuyền và vì sao timeout/retry đơn lẻ làm nặng hơn, ba trạng thái Closed/Open/Half-Open (sơ đồ `circuit-breaker-states.svg`) cùng các chiến lược đếm lỗi và minimum throughput, phân loại lỗi hạ tầng vs nghiệp vụ `4xx`, so sánh 7 pattern resilience và thứ tự phối hợp (`Timeout → Retry → Circuit Breaker → Fallback`), fail-fast `503 + Retry-After` cùng fallback và idempotency, vị trí đặt / phạm vi / lưu trạng thái, chi tiết cài đặt thật trong `api-gateway` (sơ đồ `gateway-cb-flow.svg`, per-instance `CircuitRegistry` dùng chung cho HTTP route và `authorization.access.resolve`, đồng hồ `performance.now()`, `generation`, `finally`, env caps, 3 metric OTel và Grafana panel), công cụ thực tế trong ngành (Resilience4j, Polly, Sentinel, gobreaker, opossum, cockatiel, Envoy/Istio Outlier Detection, Linkerd, Kong, APISIX, AWS), vận hành/alert/tuning/testing/sai lầm phổ biến, và khung trả lời phỏng vấn 90 giây; kèm 29 câu luyện tập và 12 slide.
Phần cài đặt `api-gateway` (bài 7) bám sát mã nguồn và kiểm thử thật (CB-D1..D3); giao tiếp RPC trực tiếp giữa các service worker chưa gắn breaker (theo CB-D1), các bài còn lại là kiến thức tổng quát và công cụ tham chiếu. Nguồn đặt trong `knowledge-base/projects/w-identity/documents/circuit-breaker/`; template ở `knowledge-base/projects/circuit-breaker/template.html`; đánh dấu ôn tập dùng khóa `circuit-breaker-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs circuit-breaker knowledge-base/projects/w-identity/documents/circuit-breaker`, rồi `node knowledge-base/build.mjs --no-rebuild`.

## File Storage & Presigned URL

Mục `#file-storage` là sổ tay học tập và ôn phỏng vấn về lưu trữ file trên Object Storage và Presigned URL gắn với `w-file-management` và `w-resource-management`, gồm 12 bài (0–11): bài toán không đẩy file qua API Gateway/RPC và so sánh nơi lưu trữ, khái niệm Bucket/Key/Metadata/`xl.meta` của MinIO, cơ chế ký SigV4 offline và xác minh phía storage (sơ đồ `presigned-url-sequence.svg`), Presigned PUT vs Presigned POST Policy với staging key `uploads/<fileId>` chống replay (`content-length-range`, thứ tự `fields` trước `file` cuối), luồng Prepare → Staging POST → Confirm theo thứ tự khóa `file_owners` → re-read → ETag copy (`setMatchETag`) → commit → `afterCommit` xóa staging kèm xóa bù `discardUncommitted` (sơ đồ `upload-lifecycle-flow.svg`), tải về/xem trước an toàn (Presigned GET 60s chỉ đọc từ final key, `inline` chỉ cho ảnh raster chặn SVG/HTML chống Stored XSS, quy tắc tên file UTF-8 byte dùng chung 3 lớp & RFC 5987 `filename*`), thiết kế service dùng lại được Cách 1 (`w-file-management` mở 6 RPC gồm `file.limits` cấp động cho UI, `file.delete` hỗ trợ `expectedUploadedBy` idempotent cho cả `pending`/`ready`, cấm `ownerType = "uploads"`, giới hạn từ env FM-D5 và không dùng `purposes`), nhất quán qua collection khóa & tombstone `file_owners` (quy tắc Read-A-Write-B ép `WriteConflict`) xử lý 4 race condition kèm `event_inbox` cho `task.deleted` và job `file.cleanup` xóa cả staging + final key trước khi purge DB, checklist bảo mật 11 điểm, vận hành (`MINIO_PUBLIC_URL` vs `MINIO_ENDPOINT`, `MINIO_REGION`, MinIO readiness `bucketExists`, luật ILM 1 ngày bằng `mc ilm import` trên bucket riêng, `index_configs`, `volumes: []`, công cụ `mc` đóng gói sẵn trong `pgsty/minio`), bức tranh thực tế (S3, R2, GCS, Azure SAS, SeaweedFS, Ceph RGW, Garage, Signed Cookies, S3 Multipart, `tus`), và khung trả lời phỏng vấn 90 giây; kèm 37 câu luyện tập và 12 slide.
Các bài 3–9 phản ánh mã nguồn đã hoàn thiện và kiểm chứng qua 3 vòng review trong `apps/w-file-management`, `apps/w-resource-management`, `apps/u-project-management`, `apps/api-gateway` và `docker-compose.yml` (FM-D1..FM-D10 + Revision 2). Nguồn đặt trong `knowledge-base/projects/w-identity/documents/file-storage/`; template ở `knowledge-base/projects/file-storage/template.html`; đánh dấu ôn tập dùng khóa `file-storage-practice-marks`.
Sinh lại: `node knowledge-base/build-handbook.mjs file-storage knowledge-base/projects/w-identity/documents/file-storage`, rồi `node knowledge-base/build.mjs --no-rebuild`.

## Thêm project mới

1. Trong `apps/<project>/`: viết `documents/KNOWLEDGE.md`, `INTERVIEW-QUESTIONS.md`, `SLIDES.md`
   (cùng định dạng với api-gateway) và copy thư mục `scripts/` từ api-gateway, sửa phần
   Tổng quan (hero, sơ đồ, simulator) trong `knowledge-base/projects/<id>/template.html`.
   Đổi key localStorage (`gw-…`) sang tiền tố riêng để tiến độ không lẫn giữa các project.
2. Thêm một dòng vào `projects.json` (`id`, `name`, `app`, `tagline`; thêm `docs` nếu tài liệu không nằm ở `documents/`).
3. Chạy `npm run docs:knowledge-base`.
