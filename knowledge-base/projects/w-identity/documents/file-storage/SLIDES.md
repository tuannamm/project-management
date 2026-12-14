# File Storage & Presigned URL

Tách Control Plane và Data Plane để upload và tải file an toàn, không nghẽn API.

Dựa trên kiến trúc và mã nguồn đã triển khai & kiểm chứng của `w-file-management`, `w-resource-management`, `TaskAttachments.tsx` và `docker-compose.yml`.

Note: Mở đầu bằng bối cảnh: tính năng đính kèm task (25 MB/file, 50 file/task) trên kiến trúc `api-gateway` giới hạn body `1 MB` và xử lý đồng thời đa người dùng.

---

## Bài toán: Vì sao không đẩy file qua API?

- **Body limit:** `api-gateway` đặt mặc định `1 MB` (`413 Payload Too Large`).
- **Nhân bản RAM:** mỗi hop proxy (`Gateway → w-rm → w-file-management`) giữ buffer trong bộ nhớ.
- **TCP RPC & timeout:** NestJS RPC gửi JSON phải Base64 (+33%), chậm và dễ đụng timeout `10s`.
- **Giải pháp:** tách **Control Plane** (kiểm quyền, metadata, chữ ký) khỏi **Data Plane** (truyền byte thẳng tới Storage).

Note: Nhấn mạnh nguyên tắc quan trọng nhất của thiết kế file: API chỉ nói chuyện bằng vài trăm byte JSON, còn megabyte/gigabyte đi thẳng vào Object Storage.

---

## Chọn nơi lưu trữ & Object Storage

| Lựa chọn | Nhược điểm chính | Phù hợp khi |
|---|---|---|
| DB BLOB / GridFS | Tốn RAM/IOPS DB, phình backup | File cực nhỏ cần transaction chặt |
| Local Disk / Volume | Vỡ khi scale nhiều replica | File scratch tạm trên 1 node |
| **Object Storage (S3/MinIO)** | Cần đồng bộ metadata với DB | Đính kèm, ảnh, tài liệu, backup |

- **Bucket (`pm-files`) + Object Key (`uploads/<fileId>` tạm → `<type>/<id>/<fileId>` chính)**: kho khóa–giá trị phẳng; "thư mục" chỉ là `prefix` chứa dấu `/`.
- **MinIO trên đĩa (`xl.meta`)**: không phải file POSIX thường; luôn thao tác qua S3 API hoặc `mc`.

Note: Nhắc người nghe bẫy hay gặp ở local dev: vào `/data` của container MinIO không mở xem trực tiếp được file ảnh vì MinIO bọc trong cấu trúc `xl.meta`.

---

## Presigned URL & Ký SigV4 Offline

![Luồng ký offline và xác minh Presigned URL](./presigned-url-sequence.svg)

Note: Chỉ rõ pha 1 (ký HMAC-SHA256 cục bộ bằng MINIO_PUBLIC_URL + MINIO_REGION=us-east-1, upload vào `uploads/<fileId>`, download từ final key — 0 lời gọi mạng tới MinIO) và pha 2 (MinIO tự tính lại HMAC từ Host + query/policy để trả 200 hoặc 403 SignatureDoesNotMatch).

---

## Presigned PUT vs Presigned POST Policy

- **Presigned PUT:** khó ép khoảng kích thước; không ký `Content-Length` thì client đẩy quá cỡ được.
- **Presigned POST Policy (dự án chọn):** ký JSON policy ép `content-length-range` + `Content-Type` vào **staging key `uploads/<fileId>`** (không ký vào final key!).
  - Chống **policy replay**: có gửi lại POST policy trong 300s sau khi confirm/delete cũng không chạm tới final key.
- **Luật thứ tự FormData:** append toàn bộ **`fields` trước**, **`file` cuối cùng**.

Note: Giải thích `TaskAttachments.tsx` lặp `Object.entries(fields)` trước rồi mới `body.append('file', file)`, và vì sao ký vào `uploads/<fileId>` chặn triệt để việc tráo file sau confirm hoặc tái tạo orphan sau cleanup.

---

## Luồng upload 3 bước & Vòng đời file

![Luồng upload và vòng đời file trong dự án](./upload-lifecycle-flow.svg)

Note: Đi từ trái qua phải ở Panel A: Prepare (`withOwner` + POST policy `uploads/<fileId>`) → XHR Direct POST → Confirm (`lock → re-read → statObject + copy setMatchETag → commit ready → afterCommit removeStaging`, lỗi thì `discardUncommitted` khóa & đọc lại trước khi xóa final key). Rồi chỉ xuống Panel B vòng đời và nhánh ILM 1 ngày + `file.cleanup`.

---

## Tải về & Xem trước an toàn

- **Presigned GET 60 giây** đọc **chỉ từ final key**, ép `response-content-disposition` và `response-content-type`.
- **`inline` chỉ cho 4 ảnh raster** (`png`, `jpeg`, `gif`, `webp`); **tuyệt đối cấm SVG và HTML** (Stored XSS trên origin của storage).
- **Quy tắc tên file dùng chung 3 lớp (OpenAPI + `w-rm` + `w-file-management`):** trim, từ chối thẳng `/ \ \p{C}`, `.` và `..`, giới hạn **1..255 byte UTF-8**; xuất `filename*=UTF-8''...` (RFC 5987).

Note: Nhấn mạnh sự đồng bộ sau review: cả gateway OpenAPI, DTO của `w-rm` (`IsValidFileName`) và domain `w-file-management` đều kiểm tra UTF-8 byte và từ chối ký tự điều khiển thay vì tự cắt sửa đường dẫn.

---

## Thiết kế tái sử dụng (Cách 1): RPC-only

- `w-file-management` **không có HTTP route** trên `api-gateway`; mở **6 TCP RPC** (`file.limits`, `prepare_upload`, `confirm_upload`, `list`, `download_url`, `delete`).
- **`file.limits` + UI động:** `GET /tasks/{taskId}/attachments` trả `{ items, limits }`; UI dùng `limits` trực tiếp, không hardcode.
- **Xóa file với `expectedUploadedBy`:** non-manager gửi `expectedUploadedBy = actor`, manager bỏ trống (không cần gọi `file.list`); xóa được cả `pending` và `ready`, **idempotent `204`**.
- **Giới hạn từ env (`FM-D5`):** không `purposes.json`, không mount `./config`, cấm `ownerType = "uploads"`.

Note: Nhấn mạnh việc consumer mới chỉ truyền `ownerType` riêng là dùng ngay mà không sửa `w-file-management`, và việc cấm `ownerType: "uploads"` bảo vệ final key khỏi luật ILM 1 ngày.

---

## Nhất quán, khóa `file_owners` & 4 Race Condition

- **Quy tắc Read-A-Write-B (MongoDB Snapshot Isolation):** đọc A + ghi B không tự xung đột (Write Skew) → mọi thao tác (`prepare`, `confirm`, `delete`, `task.deleted`) đều **`$inc: { lockSeq: 1 }`** trên doc **`file_owners`** (`_id = ownerType:ownerId`) để ép **`WriteConflict`** tuần tự hóa.
- **4 race đã vá qua 3 vòng verify:**
  1. POST policy replay sau confirm/delete → **staging `uploads/<fileId>` + `setMatchETag` copy + ILM 1 ngày**.
  2. `task.deleted` đua với `prepare`/`confirm` → **tombstone `file_owners.deletedAt`** (`409 FILE_OWNER_DELETED`).
  3. Quota 50 file đua ở slot cuối → **đếm trước `insertOne` trong `withOwner` transaction**.
  4. Individual `delete` + `cleanup` đua với `confirm` đang copy → **`Files.delete` lấy `withOwner` + `discardUncommitted` re-check**.
- **Cleanup 02:00:** `objects.remove()` xóa **cả staging + final key trước**, `repo.purge()` **sau**.

Note: Đây là slide ăn điểm cao nhất trong phỏng vấn hệ thống: nói rõ Read-A-Write-B là gì và vì sao xóa staging phải chờ `afterCommit` còn xóa cleanup phải thực hiện trên MinIO trước MongoDB.

---

## Bảo mật & Vận hành

- **Bảo mật:** private bucket, user `pm-files` policy `pm-files-rw`, credential tại 1 service, staging + ETag copy, anti-IDOR (`expectedUploadedBy`), `volumes: []` (chấp nhận hoãn magic bytes & ClamAV).
- **Endpoint kép:** `signer` (`MINIO_PUBLIC_URL` = `http://localhost:9000`) vs `storage` (`MINIO_ENDPOINT` = `http://minio:9000`) + `MINIO_REGION=us-east-1`.
- **Vận hành:** `/health/ready` (`:9014`) kiểm đủ **MongoDB + MinIO (`bucketExists`) + RabbitMQ**; `mc ilm import` cài rule 1 ngày cho `uploads/` (thay toàn bộ rule — an toàn vì bucket riêng); **`mc` nằm sẵn trong `pgsty/minio`** (không có `pgsty/mc`).

Note: Nhắc câu hỏi vận hành thực tế: `mc ilm import` thay thế tất cả rule trên bucket, nên chỉ dùng khi bucket thuộc quyền sở hữu chuyên biệt của một service như `pm-files`.

---

## Bức tranh thực tế trong ngành

- **Cloud & Self-host:** AWS S3 (chuẩn SigV4, tốn egress), Cloudflare R2 (S3 API, miễn phí egress), GCS (V4 Signed URL), Azure Blob (**SAS Token**); Self-host: MinIO, SeaweedFS, Ceph RGW, Garage.
- **CDN & Signed Cookies:** dùng cho video HLS/DASH nhiều segment hoặc album nhiều ảnh private thay cho việc ký từng URL lẻ.
- **Upload file lớn / mạng yếu:** **S3 Multipart Upload** (≥ 5 MiB/part, nhớ `AbortIncompleteMultipartUpload`) hoặc giao thức **`tus`** (resume chính xác theo `Upload-Offset`).

Note: Nhắc rằng giá cả và hạn mức cloud thay đổi theo thời gian, cần đối chiếu tài liệu nhà cung cấp khi chọn hạ tầng thật.

---

## Khung trả lời phỏng vấn 90 giây

1. **Vấn đề (15s):** Proxy file qua Gateway/RPC tốn RAM, đụng body limit `1 MB` và timeout.
2. **Kiến trúc (20s):** Tách Control/Data Plane; `w-file-management` ký SigV4 offline, trình duyệt đi thẳng MinIO.
3. **Luồng 3 bước + Staging (25s):** `Prepare` (staging `uploads/<fileId>`) → `Direct POST` (`fields` trước, `file` cuối) → `Confirm` (khóa `file_owners` → re-read → `setMatchETag` copy → commit → `afterCommit` removeStaging).
4. **Nhất quán & Bảo mật (20s):** Quy tắc Read-A-Write-B (`file_owners` lock/tombstone), `expectedUploadedBy`, `file.limits` cho UI, cấm SVG/HTML inline, cleanup xóa staging + final trước purge DB.
5. **Mở rộng (10s):** Multipart/`tus` cho file lớn, magic bytes và ClamAV quarantine khi cần bảo mật sâu.

Note: Luyện nói hết 5 ý này đúng 90 giây trên đồng hồ, kèm câu chuyện thực tế về 4 race condition đã phát hiện và sửa.
