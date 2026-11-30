# PLAN — w-resource-management

Worker quản lý tài nguyên: **dự án, thành viên, task, time entry, timesheet tuần**. Nguồn sự thật là CONTRACT (phụ lục ở cuối file này). Mọi quyết định dưới đây đã được người dùng duyệt, không mở lại.

## Quyết định D1–D12

Đánh số theo thỏa thuận ngày 2026-11-30.

| # | Quyết định | Vì sao |
|---|---|---|
| D1 | Phân quyền chỉ thực thi ở gateway (`x-required-permissions`); worker không gọi w-authorization, nhưng vẫn tự kiểm tra các quy tắc theo dữ liệu nó sở hữu (là thành viên, là PM của dự án, task của chính mình) | Một nơi duy nhất sở hữu RBAC toàn cục; không thêm một hop mạng cho mỗi request (hiệu năng) |
| D2 | Quyền mới nằm trong catalog code của w-authorization; admin = mọi quyền trong catalog | Cùng cơ chế seed với các quyền hiện có; admin là system role nên tự nhận quyền mới |
| D3 | Mỗi dự án có đúng **một** PM (`managerId`), chọn lúc tạo, đổi bằng `setManager` | Một người chịu trách nhiệm rõ ràng; kiểm tra quyền đơn giản |
| D4 | Thành viên được tạo task, tự nhận task, sửa và đổi trạng thái task được gán cho mình hoặc do mình báo cáo; không được xoá task | Cho người làm tự chủ việc của mình, còn xoá (khó hoàn tác) dành cho PM/manage-all |
| D5 | Gỡ thành viên còn task mở phải chỉ định `reassignTo` (PM cũng được nhận) | Task không bao giờ mồ côi người làm; hệ quả của việc gỡ người là tường minh |
| D6 | Task có 4 trạng thái `todo/in_progress/in_review/done`, không có `cancelled`, luồng chặt | Xoá mềm đã đủ cho "bỏ"; luồng chặt cho báo cáo tiến độ đáng tin |
| D7 | Timesheet theo tuần, thứ Hai đầu tuần; người duyệt có `timesheets:approve` (senior-manager và admin); không ai tự duyệt mình | Tách người làm khỏi người duyệt (separation of duties). Admin tạm thời giữ đủ quyền, gồm cả duyệt; ý tưởng "admin chỉ xem" được gác lại |
| D8 | Time entry chỉ nhập số phút thủ công, không có timer | Đơn giản; timer cần thêm trạng thái "đang chạy" và xử lý khi quên tắt |
| D9 | Không kiểm tra user tồn tại; UI cho chọn user từ danh sách (directory) | Tránh phụ thuộc w-identity trên đường ghi |
| D10 | Vòng này chưa có sự kiện RabbitMQ (sau này làm kèm outbox) | Chưa có consumer; thêm sự kiện mà không có outbox là dual write |
| D11 | Mã nguồn worker nằm ở repo GitHub riêng `tuannamm/w-resource-management`, tạo **public** (người dùng đồng ý) | Mỗi service một repo như các worker khác; repo public nên không để secret trong repo |
| D12 | UI (`u-project-management`) nằm trong vòng này | Để thấy luồng chạy trọn vẹn |

Xác nhận bổ sung cùng ngày: gateway chuyển tiếp quyền đã giải quyết thành `user.permissions` cho thao tác gắn `x-forward-permissions: true`; w-identity thêm `identity.directory.list` (`GET /directory/users`, không cần quyền) cho các ô chọn user.
Ràng buộc kèm theo: một DB Mongo dùng chung `project-management` (không tách DB theo service).

## Kiến trúc

```
Client ──HTTP──▶ api-gateway ──TCP──▶ w-resource-management ──▶ Mongo `project-management`
                  │ JWT + x-required-permissions                projects · tasks · task_counters
                  │ x-forward-permissions                        time_entries · timesheets
                  └─ user.permissions (đã sắp xếp)
w-identity: GET /directory/users (chọn user)      w-authorization: catalog quyền + seed
```

- Clean Architecture + CQRS như `w-identity`/`w-authorization`: domain (Project, Task, Timesheet) không biết Mongo; handler theo command/query; DTO `class-validator` (whitelist + forbidNonWhitelisted); filter lỗi chuyển thành `GatewayRpcError`.
- Mỗi service giữ bản copy riêng của contract gateway (không import chéo).
- Hai lớp phân quyền: toàn cục ở gateway, theo tài nguyên ở worker (xem KNOWLEDGE bài 0–1).

## Các pha

- [x] **P0 — Repo và scaffold**: repo public `tuannamm/w-resource-management`, submodule, scaffold (TCP 4004, health 9004, `resource.ping`).
- [ ] **P1 — Project + Members** (W1).
- [ ] **P1' — song song với P1**:
  - Gateway `x-forward-permissions` + spec `resource.*`/directory (W3).
  - Catalog quyền w-authorization + seed grant, `identity.directory.list` ở w-identity (W4).
- [ ] **P2 — Task** (W1).
- [ ] **P3 — Time entry + Timesheet** (W2).
- [ ] **P4 — Tích hợp W1 + W2 và E2E toàn stack**.
- [ ] **P5 — UI `u-project-management`** (W5). Tài liệu knowledge-base: W6.

## Quyết định bổ sung (CONTRACT rev 2026-11-30c)

- "Được xem dự án" = `projects:read-all` HOẶC `projects:manage-all` HOẶC là PM/thành viên; `manage-all` bao hàm quyền xem. `read-all` một mình chỉ đọc. Mọi kiểm tra gom vào một hàm policy thuần (`canSeeProject` / `canManageProject`).
- PATCH không nhận `null` và **không có cách xoá** giá trị tuỳ chọn đã nhập (chỉ thay bằng giá trị hợp lệ khác); bỏ qua = giữ nguyên, `null` → 400 `VALIDATION_ERROR`. UI không có nút xoá giá trị; spec không đánh dấu trường nullable.
- Vòng đời dự án giữ như contract: archive/restore chỉ `manage-all`; xoá cần `projects:delete` và dự án phải đã archived (xoá mềm).
- Metadata PM: `projects` lưu `managerAssignedBy` + `managerAssignedAt`, đặt lúc tạo và mỗi lần `setManager`; `ProjectMember` của PM dùng hai giá trị này làm `addedBy`/`addedAt`.
- `PATCH /time-entries/{entryId}` có body riêng (xem CONTRACT mục 4).
- Khoảng `from..to` tính cả hai đầu, tối đa 31 ngày (01..31 được, 01..01 tháng sau thì không).
- UI gửi header `Idempotency-Key: <uuid>` trong mọi thao tác tạo.
- Thêm member cũng idempotent: entry nhúng lưu `idempotencyKey?`; gửi lại cùng key, cùng người, cùng `userId` trả 201 với member đã có; khác key hoặc không key mà user đã là PM/member thì 409 `MEMBER_EXISTS`. Không thêm index (key nằm trong document dự án) và không trả key ra response.
- Gửi lại key cũ khi bản đã tạo (project, task) đã bị xoá mềm → 409 `IDEMPOTENCY_KEY_USED` (không lộ tài nguyên đã xoá); UI gặp mã này thì sinh key mới. Time entry và member bị xoá hẳn nên key mất theo: gửi lại key cũ sẽ tạo bản mới (chấp nhận, không cần tombstone).
- Được nộp tuần trống (0 entry); bỏ mã lỗi `TIMESHEET_EMPTY`.

## Chưa làm và rủi ro chấp nhận

- Sự kiện RabbitMQ và outbox (D10).
- Giao dịch giữa `submit` và ghi time entry (Mongo standalone, không có transaction): race được chấp nhận, xem KNOWLEDGE bài 5.
- Kiểm tra user tồn tại (D9).
- Giới hạn 1440 phút/ngày là best-effort: cộng tổng rồi ghi, không có collection counter; hai request đồng thời của cùng người cho cùng ngày có thể cùng vượt. Chấp nhận như race submit và ghi entry (KNOWLEDGE bài 5).
- Gỡ member: chuyển task mở → gỡ member → quét lại và chuyển nốt task mở còn gán cho người đó; `reassignedTaskCount` = tổng hai lượt, chạy lại an toàn. Khe hở còn lại (một lần gán xen vào sau lượt quét) được chấp nhận.
- Gỡ member chạy lại sau khi gãy giữa chừng: nếu người đó không còn là member nhưng vẫn giữ task mở thì có `reassignTo` hợp lệ → quét và trả 200, không có → 409 `MEMBER_HAS_TASKS`; không còn task mở → 404 `MEMBER_NOT_FOUND`.

## Phụ lục — CONTRACT, mục 1–7 (nguyên văn)

### 1. Permission catalog additions (w-authorization)
| key | description | admin | senior-manager | member |
|---|---|:-:|:-:|:-:|
| projects:create | Create projects | ✓ | ✓ | ✗ |
| projects:read-all | View every project, its members, tasks and time entries | ✓ | ✓ | ✗ |
| projects:manage-all | Manage any project: update, archive/restore, set PM, members, tasks | ✓ | ✓ | ✗ |
| projects:delete | Delete archived projects | ✓ | ✗ | ✗ |
| timesheets:read-all | View every timesheet | ✓ | ✓ | ✗ |
| timesheets:approve | Approve, reject and reopen timesheets of other users | ✓ | ✓ | ✗ |
(admin gets them automatically — system role.)

### 2. Gateway behaviour
- New spec extension on an operation: `x-forward-permissions: true`. For such an authenticated route the gateway
  resolves the caller's permissions (same cached resolver) EVEN IF `x-required-permissions` is empty, and sets
  `user.permissions: string[]` (sorted) in the GatewayRequest. Whenever the gateway already resolved permissions
  for a route with `x-forward-permissions: true` it forwards that same set. Routes without the flag are unchanged
  (no `permissions` field). The gateway always builds `user` itself; a client can never inject `permissions`.
- Every `resource.*` operation has `x-forward-permissions: true`.
- `GatewayUser` gains `permissions?: string[]` (canonical contract + every service copy that is touched).

### 3. Common shapes
- IDs: UUID v4 strings (crypto.randomUUID) stored as Mongo `_id`. API field `id`.
- Dates: `YYYY-MM-DD` strings for startDate/endDate/dueDate/workDate/weekStart/weekEnd; ISO-8601 for timestamps.
- Paged<T> = `{ items: T[], total: number, page: number, limit: number }`; query `page` default 1, `limit` default 10, max 100.
- Optimistic concurrency: aggregates carry `version` (int, starts 1, +1 per write). PATCH bodies accept optional
  `version`; if given and different from stored -> 409 CONCURRENT_UPDATE. Writes use conditional update on version.
- Idempotency: create ops read `meta.idempotencyKey`; if present, store it on the document with a unique partial index
  `(createdBy, idempotencyKey)`; a repeated create with the same key returns the already-created resource (same status).
- Visibility: a caller who may not see a project gets 404 PROJECT_NOT_FOUND (do not leak existence). A caller who can
  see it but may not perform a write gets 403 FORBIDDEN.
- [rev 2026-11-30c, USER DECISION] "Can see a project" = RA OR MA OR part: projects:manage-all IMPLIES visibility.
  Wherever a rule says "RA or part" read it as "RA or MA or part". read-all alone = read-only everywhere.
- [rev 2026-11-30c, USER DECISION] PATCH bodies do NOT accept null and optional values CANNOT be cleared once set
  (only replaced by another valid value). Omitted = unchanged; null -> 400 VALIDATION_ERROR.
- [rev 2026-11-30c, USER DECISION] Project lifecycle confirmed as written: archive/restore only projects:manage-all
  (PM cannot), delete needs projects:delete AND archived status, soft delete.
- [rev 2026-11-30d, USER DECISION] PM metadata: `projects` stores managerAssignedBy + managerAssignedAt, set at create
  and on every setManager. ProjectMember for the manager uses addedBy=managerAssignedBy, addedAt=managerAssignedAt.
  On setManager the OLD PM becomes a member with addedBy = actor of setManager, addedAt = time of setManager.
- [rev 2026-11-30d, USER DECISION] PATCH /time-entries/{entryId} body = { projectId?, taskId?, workDate?,
  durationMinutes?, note?, billable? } (all optional, same types/limits as create, no null). All create rules are
  re-checked on the merged result; both the old and the new week must be unlocked; daily limit recomputed excluding
  the entry itself.
- [rev 2026-11-30d, USER DECISION] Range limit: from..to counts BOTH ends; at most 31 days (01..31 ok, 01..next 01 not).
- [rev 2026-11-30d, USER DECISION] UI sends header `Idempotency-Key: <uuid>` on every create (project, task, member add,
  time entry); one key per opened form, reused when the user retries after a network error, new key after success.
- [rev 2026-11-30e, USER DECISION] members.add idempotency: the embedded member entry stores `idempotencyKey?`
  ({ userId, addedBy, addedAt, idempotencyKey? }). Retry with the SAME key by the SAME actor for the SAME userId ->
  201 with the existing ProjectMember. Different/no key and the user is already PM/member -> 409 MEMBER_EXISTS.
  No extra index (scoped inside the project document). The key is never returned in responses.
- [rev 2026-11-30f, USER DECISION] Idempotent create whose earlier resource was SOFT-deleted (project, task): repeating
  the same (createdBy, idempotencyKey) -> 409 IDEMPOTENCY_KEY_USED (do not reveal the deleted resource). Time entries are
  hard-deleted, so the key disappears with them and a retry after deletion simply creates a new entry (documented,
  accepted). Members: a removed member's entry (and its key) is gone, so the same rule as time entries applies.
- [rev 2026-11-30g, USER DECISION] Daily 1440-minute limit is best-effort: sum-then-write, no counter collection. Two
  concurrent writes by the same user for the same day may both pass (accepted like the submit-vs-entry race; document it).
- [rev 2026-11-30h, USER DECISION] members.remove = reassign open tasks -> remove member -> reassign AGAIN (sweep) open
  tasks still assigned to the removed user in that project. Residual race (an assign landing after the sweep) is accepted
  and documented. reassignedTaskCount = total of both passes. Retry-safe.
- [rev 2026-11-30i, USER DECISION] members.remove cleanup retry: if the target is NOT (any more) a member but still holds
  open tasks in the project: with a valid reassignTo -> run the sweep and return 200 { reassignedTaskCount }; without
  reassignTo -> 409 MEMBER_HAS_TASKS. Not a member and no open tasks -> 404 MEMBER_NOT_FOUND (unchanged).
- Validation errors: 400 VALIDATION_ERROR with `details` listing fields (class-validator, whitelist + forbidNonWhitelisted).
- Field limits: project key `^[A-Z][A-Z0-9]{1,9}$` (unique, immutable, case-sensitive upper); project name 1..100;
  description ≤ 2000; task title 1..200; labels ≤ 10 items each 1..30; estimateMinutes 1..100000; note ≤ 500;
  durationMinutes 1..1440; reviewNote ≤ 500 (required non-empty for reject).

Response types:
```
Project       { id, key, name, description?, status: 'active'|'archived', managerId, memberCount,
                startDate?, endDate?, createdBy, createdAt, updatedAt, version,
                myRole: 'manager'|'member'|null }          // myRole of the caller
ProjectMember { userId, role: 'manager'|'member', addedBy, addedAt }   // manager listed first
Task          { id, projectId, projectKey, number, key /* "PM-12" */, title, description?,
                status: 'todo'|'in_progress'|'in_review'|'done', priority: 'low'|'medium'|'high'|'urgent',
                assigneeId: string|null, reporterId, dueDate?, estimateMinutes?, labels: string[],
                createdAt, updatedAt, version }
TimeEntry     { id, userId, projectId, taskId: string|null, workDate, durationMinutes, note?, billable,
                createdAt, updatedAt }
Timesheet     { id: string|null /* null = not stored yet, virtual draft */, userId, weekStart, weekEnd,
                status: 'draft'|'submitted'|'approved'|'rejected', submittedAt?, reviewedBy?, reviewedAt?,
                reviewNote?, totalMinutes, dailyMinutes: Record<'YYYY-MM-DD', number> /* all 7 days */,
                entries?: TimeEntry[] /* only on getMine/get */, version /* 0 when virtual */ }
DirectoryUser { userId, username, displayName }   // displayName = "firstName lastName" trimmed, else username
```

### 4. Operations (HTTP route -> operationId = MessagePattern -> x-required-permissions -> worker rule)
Notation: P = caller is PM of the project, M = caller is a member, part = P or M,
MA = has projects:manage-all, RA = has projects:read-all.

### Identity directory (w-identity)
| GET /directory/users?search&ids&page&limit | identity.directory.list | [] (no forward flag) | any authenticated user; chỉ user NGƯỜI THẬT đang enabled — loại service account của Keycloak (`serviceAccountClientId` / username `service-account-*`) khỏi `items` và `total`; quét theo lô 100 vì Keycloak không lọc phía server (O(N)); `ids` repeatable (≤100) returns exactly those found, no paging; `search` matches username/first/last/email (case-insensitive). -> Paged<DirectoryUser> |

### Projects
| method path | operationId | perms | rule / notes | 2xx |
|---|---|---|---|---|
| GET /projects?status&search&page&limit | resource.projects.list | [] | RA -> all non-deleted; else only projects where part. status filter active/archived; search on key/name | 200 Paged<Project> |
| POST /projects | resource.projects.create | [projects:create] | body {key,name,description?,managerId,startDate?,endDate?}; endDate ≥ startDate; key unique (incl. deleted) -> PROJECT_KEY_CONFLICT | 201 Project |
| GET /projects/{projectId} | resource.projects.get | [] | RA or part, else 404 | 200 Project |
| PATCH /projects/{projectId} | resource.projects.update | [] | MA or P; body {name?,description?,startDate?,endDate?,version?}; key immutable; archived -> PROJECT_ARCHIVED | 200 Project |
| POST /projects/{projectId}/archive | resource.projects.archive | [projects:manage-all] | active -> archived (already archived -> PROJECT_ARCHIVED) | 200 Project |
| POST /projects/{projectId}/restore | resource.projects.restore | [projects:manage-all] | archived -> active (active -> PROJECT_NOT_ARCHIVED) | 200 Project |
| DELETE /projects/{projectId} | resource.projects.delete | [projects:delete] | must be archived (else PROJECT_NOT_ARCHIVED); soft delete `deletedAt`; afterwards invisible everywhere (404) | 204 |
| PUT /projects/{projectId}/manager | resource.projects.setManager | [projects:manage-all] | body {userId}; old PM becomes a member; if new PM was a member he leaves the members list; same user -> no-op 200 | 200 Project |

### Members
| GET /projects/{projectId}/members | resource.projects.members.list | [] | RA or part | 200 { items: ProjectMember[] } |
| POST /projects/{projectId}/members | resource.projects.members.add | [] | MA or P; body {userId}; already member/PM -> MEMBER_EXISTS; archived -> PROJECT_ARCHIVED | 201 ProjectMember |
| POST /projects/{projectId}/members/{userId}/remove | resource.projects.members.remove | [] | MA or P; body {reassignTo?}; target is PM -> MANAGER_NOT_REMOVABLE; not a member -> MEMBER_NOT_FOUND; open tasks (status != done) assigned to target and no reassignTo -> MEMBER_HAS_TASKS (details {openTaskCount}); reassignTo must be PM or another member and != target -> INVALID_REASSIGNEE; reassign ALL open tasks of target in this project, then remove. Done tasks keep their assignee | 200 { reassignedTaskCount } |

### Tasks
| GET /projects/{projectId}/tasks?status&assigneeId&priority&search&page&limit | resource.tasks.list | [] | RA or part; sorted by number desc | 200 Paged<Task> |
| GET /me/tasks?status&page&limit | resource.tasks.listMine | [] | tasks assigned to caller in non-deleted projects where caller is still part | 200 Paged<Task> |
| POST /projects/{projectId}/tasks | resource.tasks.create | [] | MA or part; project active; body {title,description?,priority? (default medium),assigneeId?,dueDate?,estimateMinutes?,labels?}; assignee must be part (else INVALID_ASSIGNEE); a plain member (not P, not MA) may only leave it empty or assign himself (else FORBIDDEN); status starts todo; reporterId = caller; number = per-project counter | 201 Task |
| GET /tasks/{taskId} | resource.tasks.get | [] | RA or part of task's project, else 404 TASK_NOT_FOUND | 200 Task |
| PATCH /tasks/{taskId} | resource.tasks.update | [] | MA or P any task; plain member only if assignee or reporter; body {title?,description?,priority?,dueDate?,estimateMinutes?,labels?,version?} | 200 Task |
| POST /tasks/{taskId}/status | resource.tasks.changeStatus | [] | same actor rule as update; body {status,version?}; strict flow (section 5) | 200 Task |
| PUT /tasks/{taskId}/assignee | resource.tasks.assign | [] | body {assigneeId: string|null}; MA or P: any part or null; plain member: may assign himself only when currently unassigned, or unassign himself; else FORBIDDEN; non-part assignee -> INVALID_ASSIGNEE | 200 Task |
| DELETE /tasks/{taskId} | resource.tasks.delete | [] | MA or P only; soft delete | 204 |
All task writes on an archived project -> 409 PROJECT_ARCHIVED.

### Time entries (owner = caller)
| GET /me/time-entries?from&to | resource.timeEntries.listMine | [] | from,to required, to ≥ from, span ≤ 31 days; sorted workDate asc, createdAt asc | 200 { items: TimeEntry[] } |
| POST /me/time-entries | resource.timeEntries.create | [] | body {projectId,taskId?,workDate,durationMinutes,note?,billable? (default false)}; caller must be part (cannot see -> 404 PROJECT_NOT_FOUND; can see but not part -> 403 FORBIDDEN, per the visibility rule); project active (else PROJECT_ARCHIVED); task must belong to project & not deleted (else TASK_PROJECT_MISMATCH); workDate ≤ today in APP_TIMEZONE (default Asia/Ho_Chi_Minh) else FUTURE_WORK_DATE; caller's total for that workDate incl. this ≤ 1440 else DAILY_LIMIT_EXCEEDED; week timesheet submitted/approved -> TIMESHEET_LOCKED | 201 TimeEntry |
| PATCH /time-entries/{entryId} | resource.timeEntries.update | [] | owner only (else 404 TIME_ENTRY_NOT_FOUND); same checks; BOTH old and new week must be unlocked | 200 TimeEntry |
| DELETE /time-entries/{entryId} | resource.timeEntries.delete | [] | owner only; week unlocked; hard delete | 204 |
| GET /projects/{projectId}/time-entries?from&to&userId | resource.timeEntries.listByProject | [] | P or RA or has timesheets:read-all (else 404 PROJECT_NOT_FOUND for non-part, FORBIDDEN for plain member); same from/to rules | 200 { items: TimeEntry[] } |

### Timesheets
| GET /me/timesheets/{weekStart} | resource.timesheets.getMine | [] | weekStart must be a Monday (else INVALID_WEEK); returns stored or virtual draft, with entries | 200 Timesheet |
| POST /me/timesheets/{weekStart}/submit | resource.timesheets.submit | [] | from draft or rejected (virtual draft is created); an EMPTY week (0 entries) MAY be submitted [user decision rev b]; other status -> INVALID_TRANSITION | 200 Timesheet |
| GET /timesheets?status&weekStart&userId&page&limit | resource.timesheets.list | [timesheets:read-all] | review queue / overview; sorted weekStart desc, submittedAt asc | 200 Paged<Timesheet> (no entries) |
| GET /timesheets/{timesheetId} | resource.timesheets.get | [timesheets:read-all] | with entries | 200 Timesheet |
| POST /timesheets/{timesheetId}/approve | resource.timesheets.approve | [timesheets:approve] | submitted -> approved; reviewer == owner -> SELF_APPROVAL_FORBIDDEN; body {note?} | 200 Timesheet |
| POST /timesheets/{timesheetId}/reject | resource.timesheets.reject | [timesheets:approve] | submitted -> rejected; body {note} required; self -> SELF_APPROVAL_FORBIDDEN | 200 Timesheet |
| POST /timesheets/{timesheetId}/reopen | resource.timesheets.reopen | [timesheets:approve] | approved -> draft; self -> SELF_APPROVAL_FORBIDDEN | 200 Timesheet |
Lock rule: entries in a week are read-only while that week's timesheet is submitted or approved (checked on every
time-entry write; known accepted race between submit and a concurrent entry write — document it, no transactions on
standalone Mongo).

### 5. State machines
Task: todo->in_progress; in_progress->todo | in_review; in_review->in_progress | done; done->in_progress (only MA or P).
Same status -> no-op 200. Anything else -> 409 INVALID_TRANSITION (details {from,to}).
Timesheet: draft->submitted; submitted->approved | rejected; rejected->submitted; approved->draft (reopen). Else INVALID_TRANSITION.

### 6. Error codes (GatewayRpcError.code -> HTTP)
404: PROJECT_NOT_FOUND, MEMBER_NOT_FOUND, TASK_NOT_FOUND, TIME_ENTRY_NOT_FOUND, TIMESHEET_NOT_FOUND
409: IDEMPOTENCY_KEY_USED, PROJECT_KEY_CONFLICT, PROJECT_ARCHIVED, PROJECT_NOT_ARCHIVED, MEMBER_EXISTS, MEMBER_HAS_TASKS,
     MANAGER_NOT_REMOVABLE, INVALID_TRANSITION, DAILY_LIMIT_EXCEEDED, TIMESHEET_LOCKED, CONCURRENT_UPDATE
400: VALIDATION_ERROR, INVALID_ASSIGNEE, INVALID_REASSIGNEE, TASK_PROJECT_MISMATCH, INVALID_WEEK, FUTURE_WORK_DATE
403: FORBIDDEN, SELF_APPROVAL_FORBIDDEN      401: UNAUTHENTICATED (no user in request)

### 7. Persistence (shared DB `project-management`; field names are part of the contract)
- `projects`: { _id, key, name, description, status, managerId, members: [{ userId, addedBy, addedAt, idempotencyKey? }] (manager NOT
  inside), startDate, endDate, createdBy, idempotencyKey?, createdAt, updatedAt, version, deletedAt: Date|null }.
  Fields also: managerAssignedBy, managerAssignedAt. Indexes: key unique; members.userId; managerId; (createdBy,idempotencyKey) unique partial.
- `tasks`: { _id, projectId, number, title, description, status, priority, assigneeId|null, reporterId, dueDate,
  estimateMinutes, labels, createdBy, idempotencyKey?, createdAt, updatedAt, version, deletedAt: Date|null }.
  Indexes: (projectId,number) unique; (projectId,status); (assigneeId,status); idempotency partial unique.
- `task_counters`: { _id: projectId, seq } — findOneAndUpdate $inc upsert.
- `time_entries`: { _id, userId, projectId, taskId|null, workDate, weekStart, durationMinutes, note, billable,
  createdBy, idempotencyKey?, createdAt, updatedAt }. Indexes: (userId,workDate); (projectId,workDate); (userId,weekStart).
- `timesheets`: { _id, userId, weekStart, status, submittedAt, reviewedBy, reviewedAt, reviewNote, createdAt,
  updatedAt, version }. Index: (userId,weekStart) unique.
- w-authorization: `authorization_seed_grants`: { _id: grantId, appliedAt } (see brief W4).
