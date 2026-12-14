# Câu hỏi phỏng vấn File Storage & Presigned URL

Che đáp án, nói thành tiếng 60–90 giây: vấn đề → cơ chế → ví dụ thật trong dự án. Chỉ đánh dấu đã thuộc khi giải thích được câu hỏi phụ.

## Phần A. Nền tảng Object Storage và Presigned URL

### Bài toán lưu file & chọn hạ tầng

- [ ] 🟢 Vì sao không nên đẩy file người dùng qua API Gateway và các microservice rồi mới lưu? · 📚 #0
  *Ý chính:* Đẩy file qua nhiều hop khiến RAM bị nhân bản ở mỗi tầng proxy, tốn kết nối long-lived, chạm giới hạn body (`1 MB` ở `api-gateway`), còn RPC JSON phải Base64 (+33% dung lượng) và dễ quá timeout `10s`. Giải pháp là tách Control Plane (metadata, quyền) khỏi Data Plane (truyền byte thẳng tới storage).
- [ ] 🟡 So sánh lưu file ở DB/GridFS, Local Disk/NFS và Object Storage. Khi nào dùng cái nào? · 📚 #0
  *Ý chính:* DB/GridFS nặng backup và tốn RAM/IOPS đắt đỏ; Local Disk vỡ khi scale nhiều replica và NFS dễ nghẽn; Object Storage scale vô hạn, rẻ, hợp CDN và Presigned URL. Chỉ dùng DB cho dữ liệu rất nhỏ cần transaction chặt, Local Disk cho file tạm đang xử lý. **Bẫy cần tránh:** nói MongoDB GridFS giúp tránh phải thêm hạ tầng mà quên rằng nó ăn thẳng tài nguyên cluster DB chính.
- [ ] 🟢 Bucket, Object Key và Metadata trong Object Storage là gì? · 📚 #1
  *Ý chính:* Bucket là thùng chứa cấp cao nhất (`pm-files`); Object Key là chuỗi định danh duy nhất của blob trong bucket (final key `task/<taskId>/<fileId>` hoặc staging `uploads/<fileId>`); Metadata gồm system metadata (`Content-Type`, `Content-Length`, `ETag`) và user metadata (`x-amz-meta-*`).
- [ ] 🟡 Vì sao trong S3/MinIO "thư mục" thực chất không tồn tại? Hậu quả khi đổi tên thư mục là gì? · 📚 #1
  *Ý chính:* Object Storage là kho key–value phẳng; dấu `/` chỉ là ký tự trong key, console dùng `prefix` + `delimiter='/'` để giả lập cây thư mục. Vì vậy đổi tên "thư mục" 10.000 file không phải $O(1)$ mà phải copy sang key mới rồi xóa 10.000 object cũ.
- [ ] 🟡 Tại sao không thấy file ảnh mở được trực tiếp trong volume `/data` của MinIO? · 📚 #1
  *Ý chính:* Ở chế độ SNSD, MinIO không ghi thành file POSIX thô mà lưu theo định dạng erasure coding gồm `xl.meta` (metadata và inline small data) kèm các khối `part.1` cùng checksum. Tuyệt đối không đọc/sửa tay `/data`, phải thao tác qua S3 API hoặc `mc`.

### Cơ chế Presigned URL & SigV4

- [ ] 🟢 Presigned URL là gì? Hãy dùng một phép so sánh dễ hiểu để giải thích. · 📚 #2
  *Ý chính:* Là URL có chữ ký mật mã và thời hạn ngắn cho phép trình duyệt upload/download trực tiếp với Object Storage mà không lộ `SecretKey`. Giống phiếu ủy quyền có chữ ký lễ tân và hạn giờ: bảo vệ kho tự kiểm con dấu và đồng hồ mà không cần gọi điện hỏi lại lễ tân.
- [ ] 🔴 Giải thích các tham số SigV4 (`X-Amz-Algorithm`, `Credential`, `Date`, `Expires`, `SignedHeaders`, `Signature`) và quá trình ký có gọi mạng tới MinIO không? · 📚 #2
  *Ý chính:* Quá trình ký chạy hoàn toàn **offline** (0 network call) bằng HMAC-SHA256 với khóa dẫn xuất 4 tầng (`kDate → kRegion → kService → kSigning`) trên `CanonicalRequest`. `Credential` chứa access key công khai + ngày + region + `s3/aws4_request`; `Date + Expires` xác định hạn; `SignedHeaders` khóa các header như `host`; `Signature` là chữ ký cuối. **Bẫy cần tránh:** nói backend phải gọi sang S3/MinIO để đăng ký token tạm khi presign.
- [ ] 🟡 Điều gì xảy ra nếu user sửa `X-Amz-Expires` từ `60` thành `6000` hoặc sửa `response-content-disposition` trên Presigned URL? · 📚 #2
  *Ý chính:* MinIO tự dựng lại `CanonicalRequest` từ request thực tế và băm lại HMAC bằng `SecretKey`. Sửa bất kỳ tham số hay header đã ký (`Host`, method, path, query) đều làm lệch chữ ký → MinIO trả về **`403 SignatureDoesNotMatch`**. Nếu quá hạn thì trả `403 AccessDenied` / `Request has expired`.

## Phần B. Presigned POST, Luồng upload và Tải về an toàn

### Presigned PUT vs Presigned POST Policy

- [ ] 🟡 Presigned PUT khác Presigned POST Policy thế nào? Vì sao dự án chọn POST Policy? · 📚 #3
  *Ý chính:* PUT gửi raw binary và khó ép dải kích thước (nếu không ký `Content-Length`, user đẩy quá dung lượng được; ký cứng thì chỉ khớp đúng 1 con số byte). Dự án chọn POST Policy (`FM-D4`) vì ký được JSON policy bắt MinIO tự ép `["content-length-range", 1, sizeBytes]` và `["eq", "$Content-Type", mimeType]` vào staging key `uploads/<fileId>`.
- [ ] 🟡 Vì sao trong `FormData` upload lên MinIO, các `fields` đã ký phải append trước và `file` bắt buộc nằm cuối cùng? · 📚 #3
  *Ý chính:* MinIO/S3 đọc stream `multipart/form-data` tuần tự để kiểm tra policy mà không buffer hết file vào RAM; ngay khi gặp trường `file`, nó dừng đọc các field phía sau cho việc xác thực policy. Đặt `file` trước `policy`/`x-amz-signature` sẽ khiến MinIO báo thiếu policy và từ chối upload.
- [ ] 🔴 Vì sao Presigned POST Policy ký thẳng vào final key bị lỗi bảo mật (policy replay)? Dự án xử lý bằng staging key và ETag-conditional copy như thế nào? · 📚 #3, #4, #6, #7
  *Ý chính:* POST policy không thể thu hồi trước hạn 300s nên kẻ giữ policy có thể replay để ghi đè final key sau khi đã `confirm` (tráo nội dung) hoặc tái tạo orphan object tại final key sau khi `delete`/`cleanup`. Dự án ký POST policy vào staging `uploads/<fileId>`, `confirm` xác thực `statObject` rồi `copyObject` với `CopyConditions.setMatchETag(stat.etag)` sang final key, còn download chỉ đọc final key. Replay sau đó chỉ chạm `uploads/`, được luật ILM 1 ngày tự dọn.
- [ ] 🟡 POST Policy đã đặt `content-length-range [1, sizeBytes]`, vậy bước `confirm` còn cần `statObject` + `promote` làm gì? · 📚 #3, #4
  *Ý chính:* `content-length-range` chỉ chặn dải `[1, sizeBytes]`, nên kẻ xấu có thể khai `1024` byte lúc `prepare` rồi chỉ gửi `1` byte lên staging, hoặc chưa upload gì. `confirm` gọi `statObject` trên `uploads/<fileId>` kiểm chính xác `stat.size === f.sizeBytes` và `content-type === f.mimeType`, rồi mới copy với `setMatchETag` sang final key; sai lệch thì xóa staging và trả `409 FILE_UPLOAD_MISSING`.

### Luồng upload 3 bước trong dự án

- [ ] 🟢 Mô tả đầy đủ 3 bước upload trong dự án và trạng thái trong MongoDB sau mỗi bước. · 📚 #4
  *Ý chính:* (0) UI đọc `limits` từ `GET /tasks/{taskId}/attachments`; (1) `Prepare`: `w-rm` kiểm quyền → `w-file-management` lấy khóa `file_owners`, đếm quota chính xác, lưu `status: 'pending'` (5p) và ký POST policy vào `uploads/<fileId>`; (2) `Direct POST`: `XHR FormData` thẳng tới MinIO staging; (3) `Confirm`: khóa `file_owners` → re-read → ETag copy sang final key → commit `ready` → `afterCommit` xóa staging.
- [ ] 🔴 Giải thích thứ tự trong `confirm`: `lock → re-read → copy → commit → removeStaging afterCommit`, và vì sao `discardUncommitted` phải khóa lại và đọc lại trước khi xóa final key? · 📚 #4, #7
  *Ý chính:* Khóa `file_owners` và re-read giúp thấy trạng thái mới nhất (hoặc bị `task.deleted` / `file.delete`); giữ staging tới `afterCommit` đảm bảo nếu transaction gặp `WriteConflict` và retry thì `promote()` vẫn còn nguồn copy mà không bắt user upload lại. Nếu lỗi trước commit, `discardUncommitted` phải khóa lại `withOwner` và kiểm `status !== 'ready'` trước khi `removeFinal`, tránh xóa nhầm object của một request `confirm` song song vừa commit `ready` (trừ trường hợp owner đã `FILE_OWNER_DELETED`).
- [ ] 🟡 Vì sao `TaskAttachments.tsx` dùng `XMLHttpRequest` (`XHR`) thay vì `fetch()` khi upload file lên MinIO? · 📚 #4
  *Ý chính:* `fetch()` chuẩn trình duyệt chưa hỗ trợ sự kiện theo dõi phần trăm upload request body (`upload.onprogress`), trong khi `XHR` có `xhr.upload.onprogress` để vẽ thanh `<progress>` 0–100% cho file lớn tới 25 MB.
- [ ] 🟡 Điều gì xảy ra nếu client gọi `file.confirm_upload` hai lần liên tiếp cho một file đã `ready`, hoặc gọi khi đã quá 5 phút? · 📚 #4
  *Ý chính:* Nếu đã `ready`, `Files.confirm` trả về luôn `FileView` (idempotent). Nếu quá `uploadExpiresAt` (5 phút) mà chưa confirm → trả `410 FILE_UPLOAD_EXPIRED`. Nếu file đã `deleted` → `404 FILE_NOT_FOUND`; nếu owner đã bị xóa → `409 FILE_OWNER_DELETED`.

### Tải về & xem trước an toàn

- [ ] 🟢 Tải về file đính kèm trong dự án hoạt động thế nào và Presigned GET có thời hạn bao lâu? · 📚 #5
  *Ý chính:* Client gọi `GET /tasks/{taskId}/attachments/{fileId}/url?disposition=...`. `w-rm` kiểm quyền xem project (`loadTask`, chạy cả trên project đã archive/completed), rồi `w-file-management` ký offline Presigned GET URL trên **final key** hạn **60 giây** kèm `response-content-disposition` và `response-content-type`.
- [ ] 🔴 Vì sao dự án chỉ cho `disposition=inline` với 4 loại ảnh raster và tuyệt đối cấm `SVG`/`HTML`? · 📚 #5
  *Ý chính:* SVG (là XML chứa được `<script>`, `onload=...`) và HTML có thể chạy JavaScript khi người dùng mở thẳng presigned URL trong tab trình duyệt, gây lỗ hổng **Stored XSS** trên origin của storage. Code chặn `/(svg|html)/i` ngay lúc startup (`limits()`) và âm thầm hạ cấp `inline` của các loại khác (PDF, TXT...) thành `attachment` trong `disposition()`. **Bẫy cần tránh:** nghĩ chỉ dùng `<img src>` thì SVG vô hại, quên rằng người dùng có thể mở link presigned trực tiếp trên tab mới.
- [ ] 🟡 Quy tắc làm sạch & kiểm tra tên file dùng chung giữa OpenAPI, `w-resource-management` và `w-file-management` hoạt động thế nào? RFC 5987 giải quyết gì? · 📚 #5
  *Ý chính:* Cả 3 tầng áp dụng chung một luật: trim khoảng trắng, **từ chối thẳng** (không tự sửa đường dẫn) nếu chứa `/`, `\`, ký tự điều khiển `/\p{C}/u`, `.` hoặc `..`, và giới hạn **1..255 byte UTF-8** (`Buffer.byteLength`, chặn lỗi tiếng Việt có dấu lọt qua `.length`). Khi tải về, `attachment; filename*=UTF-8''...` theo RFC 5987 giữ nguyên dấu tiếng Việt an toàn trong header.

## Phần C. Kiến trúc service, Nhất quán, Bảo mật và Vận hành

### Thiết kế service dùng lại được (Cách 1)

- [ ] 🟡 Mô tả thiết kế "Cách 1" của `w-file-management`. Vì sao nó không có HTTP route trên API Gateway? · 📚 #6
  *Ý chính:* `w-file-management` chỉ nhận TCP RPC nội bộ qua service discovery (6 pattern gồm `file.limits`, `prepare_upload`, `confirm_upload`, `list`, `download_url`, `delete`); service sở hữu (`w-resource-management`) giữ route HTTP, kiểm toàn bộ quyền nghiệp vụ (`FM-D9`) rồi mới gọi RPC. Nhờ đó tách bạch domain authz, không tạo callback vòng ngược từ file service về các service khác.
- [ ] 🟡 So sánh Cách 1 (RPC-only) với Cách 2 (file service tự mở HTTP và gọi ngược hỏi quyền) và Cách 3 (Signed Grant Token). · 📚 #6
  *Ý chính:* Cách 1 đơn giản, authz nằm đúng domain sở hữu nhưng tốn 1 hop RPC cho metadata; Cách 2 tránh lặp HTTP route ở owner nhưng tạo coupling ngược và rủi ro vòng phụ thuộc; Cách 3 (JWT capability grant) tách sạch runtime nhưng tăng độ phức tạp quản lý khóa/token khi hệ thống chưa cần.
- [ ] 🟡 Tại sao dự án bỏ `purposes.json` (`FM-D5`), thêm `file.limits`, và UI lấy giới hạn từ API thay vì hardcode? · 📚 #6
  *Ý chính:* Một bộ limit chung từ 6 biến môi trường (và không mount `./config` vào container) giúp consumer mới chỉ truyền `ownerType` riêng mà không sửa code/config `w-file-management`. RPC `file.limits` được `GET /tasks/{taskId}/attachments` trả kèm trong `{ items, limits }` để UI dùng động cho kích thước tối đa, allowlist MIME và danh sách xem trước `inline` — đổi env backend không bị lệch UI.
- [ ] 🟡 Cơ chế `expectedUploadedBy` trong `file.delete` hoạt động thế nào để hỗ trợ idempotent delete và xóa file `pending`? · 📚 #6
  *Ý chính:* `w-resource-management` không còn gọi `file.list` trước khi xóa: manager (`canManageProject`) gọi `file.delete` không kèm `expectedUploadedBy`, còn task editor gửi kèm `expectedUploadedBy: actor.userId`. Trong `withOwner`, `w-file-management` kiểm `f.uploadedBy` khớp (lệch → `404 FILE_NOT_FOUND`) và áp dụng cho cả `pending`, `ready` lẫn file đã `deleted` (trả `null` → `204` idempotent chừng nào bản ghi chưa bị cleanup purge).
- [ ] 🟢 Dự án chống lỗ hổng IDOR và xung đột tiền tố `uploads/` như thế nào? · 📚 #6
  *Ý chính:* Mọi RPC nhận `fileId` bắt buộc kèm `ownerType` và `ownerId`; `FileRepository.get` truy vấn `{ ownerType, ownerId, _id: id }` và `file.delete` kiểm thêm `expectedUploadedBy`, lệch → `404 FILE_NOT_FOUND`. Ngoài ra `validOwnerType` cấm riêng giá trị `'uploads'` để final key không bao giờ trùng vào vùng staging có luật ILM tự xóa.

### Nhất quán hai hệ thống, `file_owners` & Các race condition

- [ ] 🔴 Dưới MongoDB Snapshot Isolation, quy tắc "Read-A-Write-B" là gì? Document `file_owners` (lock + tombstone) ngăn race giữa `task.deleted`, `prepare`, `confirm` và đếm quota 50 file ra sao? · 📚 #7
  *Ý chính:* Trong Snapshot Isolation, transaction đọc tập A rồi chèn/ghi document riêng ở tập B không tự xung đột (Write Skew). Dự án dùng collection `file_owners` (`_id = ownerType:ownerId`, `lockSeq`, `deletedAt`): `prepare`, `confirm`, `delete` đều `$inc: { lockSeq: 1 }` có điều kiện `deletedAt: null` trên cùng doc đó, còn `task.deleted` trong `event_inbox` transaction set `deletedAt` + `$inc lockSeq`. Ghi vào cùng doc ép `WriteConflict` (`TransientTransactionError`) để `UnitOfWork` retry tuần tự; nếu owner đã tombstone → `409 FILE_OWNER_DELETED`; `reserve` đếm trước `insertOne` nên quota 50 file luôn chính xác.
- [ ] 🔴 Kịch bản race giữa individual `delete`, `cleanup` và `confirm` đang copy diễn ra thế nào, và vì sao `file.delete` cũng bắt buộc lấy khóa `file_owners`? · 📚 #7
  *Ý chính:* Nếu `file.delete` không lấy khóa `file_owners`, trong lúc `confirm` đã copy xong final key nhưng chưa commit DB, `delete` có thể xóa mềm bản ghi `pending` rồi `cleanup` xóa final key chưa thấy/lỡ nhịp và purge mất metadata; khi `confirm` hoàn tất copy chậm hơn hoặc retry sau đó sẽ tạo final key mồ côi vĩnh viễn nằm ngoài `uploads/` (không bị ILM hay cleanup quét). Bọc `Files.delete` bằng `withOwner` kết hợp `discardUncommitted` re-check xóa sạch interleaving này.
- [ ] 🔴 MongoDB và MinIO không có distributed transaction. Các lỗi lệch trạng thái nào còn lại và dự án xử lý ra sao? · 📚 #7
  *Ý chính:* (1) Prepare xong không upload → `pending` hết hạn 5p tự loại khỏi quota active và bị cleanup dọn sau 1h; (2) Upload staging xong rớt mạng trước confirm → cleanup xóa sau `uploadExpiresAt < now - 1h` (và ILM `uploads/` dọn sau 1 ngày); (3) Upload sai size/type → `promote` xóa staging và trả `409`; (4) Xóa task → `@ConsumedAnyEvent` + `event_inbox` idempotent đặt tombstone `file_owners.deletedAt` và soft delete cả `pending` lẫn `ready`.
- [ ] 🔴 Trong `Files.cleanup()`, vì sao bắt buộc phải gọi `objects.remove(f)` TRƯỚC rồi mới `repo.purge(f.fileId)` SAU? · 📚 #7
  *Ý chính:* `objects.remove(f)` xóa cả staging (`uploads/<fileId>`) lẫn final key trước khi `repo.purge(f.fileId)` xóa document MongoDB. Nếu xóa MongoDB trước mà crash trước khi gọi MinIO, ta mất vĩnh viễn `objectKey` và tạo orphan object không bao giờ dọn được. Xóa MinIO trước: nếu crash trước `purge`, lần chạy sau `cleanup` quét lại bản ghi DB và gọi lại `removeObject` — trong S3/MinIO xóa object đã không còn vẫn thành công (idempotent), sau đó purge DB an toàn.

### Bảo mật & Vận hành

- [ ] 🟡 Kể 6 biện pháp bảo mật quan trọng nhất trong thiết kế lưu trữ file của dự án này. · 📚 #8
  *Ý chính:* (1) Private bucket (`mc anonymous set none`); (2) Credential cô lập tại `w-file-management` & user `pm-files` policy `pm-files-rw` tối thiểu quyền; (3) Staging key `uploads/<fileId>` + ETag copy + cấm `ownerType = 'uploads'`; (4) Kiểm tra size/MIME ở 3 tầng và quy tắc tên file UTF-8 dùng chung 3 lớp; (5) Anti-IDOR (`ownerType + ownerId + fileId`, `expectedUploadedBy`) + `volumes: []` không mount `./config`; (6) CORS origin UI + hạn URL ngắn (300s/60s) + cấm SVG/HTML inline.
- [ ] 🟡 Kiểm tra `Content-Type` trong POST Policy và `statObject` đã đảm bảo 100% đúng định dạng file thật chưa? Còn thiếu lớp nào? · 📚 #8
  *Ý chính:* Chưa: `Content-Type` do client tự khai khi upload (kẻ xấu có thể đổi đuôi file `.exe` thành `.png` và khai `image/png`). Để chắc chắn phải kiểm **magic bytes** ở header nhị phân file; ngoài ra dự án hiện hoãn quét virus (ClamAV qua quarantine bucket) do tốn RAM/độ trễ UX.
- [ ] 🔴 Giải thích bài toán `MINIO_PUBLIC_URL` vs `MINIO_ENDPOINT` và vì sao phải đặt cứng `MINIO_REGION=us-east-1`? · 📚 #9
  *Ý chính:* Trong Docker, service gọi nội bộ qua `http://minio:9000` (`MINIO_ENDPOINT`), nhưng trình duyệt ngoài máy host chỉ gọi được `http://localhost:9000` (`MINIO_PUBLIC_URL`). Không thể ký bằng `minio:9000` rồi replace chuỗi vì header `Host` nằm trong chữ ký SigV4 (`403 SignatureDoesNotMatch`). Phải tách 2 client (`signer` và `storage`), đồng thời đặt cứng `MINIO_REGION` để SDK không gọi `GetBucketLocation` qua `MINIO_PUBLIC_URL` (sẽ sập vì trong container `localhost:9000` không có MinIO).
- [ ] 🟡 Luật ILM 1 ngày trên `uploads/` cài bằng `mc ilm import` có lưu ý vận hành gì, và vì sao dự án chấp nhận được cũng như phải giữ chỗ `ownerType = "uploads"`? · 📚 #6, #7, #9
  *Ý chính:* `mc ilm import` **thay thế toàn bộ** lifecycle rule hiện có trên bucket bằng rule mới. Dự án chấp nhận được vì `pm-files` là **bucket dùng riêng** của `w-file-management` (không có rule retention nào khác bị ghi đè); đồng thời phải cấm `ownerType = 'uploads'` để không có final key nào nằm dưới tiền tố `uploads/` rồi bị ILM xóa oan sau 1 ngày.
- [ ] 🟡 Trình bày cấu hình readiness, `index_configs` và Docker image MinIO/`mc` của `w-file-management` trong dự án. · 📚 #9
  *Ý chính:* `/health/ready` trên cổng `9014` kiểm tra cả 3 thành phần: MongoDB, **MinIO** (`objects.ready` gọi `bucketExists` với timeout 2s) và RabbitMQ. Ba index của `files` quản lý qua `fm-index-configs.json` (IX-D4, không tự tạo trong code; `file_owners` dùng `_id`). `docker-compose.yml` dùng chung image `*minio-image` (`pgsty/minio`, override qua `MINIO_IMAGE`) cho cả `minio` và `minio-init` vì công cụ **`mc` nằm sẵn trong `pgsty/minio`**, không có image `pgsty/mc`.

## Phần D. Hệ sinh thái thực tế và Tình huống phỏng vấn

### Cloud, Self-host, CDN & Upload file lớn

- [ ] 🟡 So sánh nhanh AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob Storage và các giải pháp self-host (MinIO, SeaweedFS, Ceph RGW, Garage). · 📚 #10
  *Ý chính:* AWS S3 là chuẩn ngành (SigV4, lifecycle, tốn phí egress); Cloudflare R2 tương thích S3 và miễn phí egress; GCS dùng V4 Signed URL (cùng hỗ trợ XML S3 interop); Azure Blob dùng giao thức riêng với **SAS Token**. Self-host ngoài MinIO có SeaweedFS (mạnh cho hàng tỷ file nhỏ), Ceph RGW (enterprise, vận hành nặng), Garage (Rust, nhẹ, geo-distributed).
- [ ] 🟡 Khi nào dùng **Signed Cookies** thay cho **Presigned URL** khi đi qua CDN? · 📚 #10
  *Ý chính:* Presigned URL phù hợp tải/upload từng file lẻ (1 URL = 1 file). Khi cần phân quyền truy cập cho cả một nhóm file theo tiền tố đường dẫn (như stream video HLS/DASH gồm hàng trăm segment `.ts`/`.m4s` hoặc album nhiều ảnh private) mà vẫn giữ URL cố định để CDN cache tốt, hãy dùng Signed Cookies.
- [ ] 🔴 Hệ thống cần upload file video 3 GB qua mạng di động chập chờn. Presigned POST Policy hiện tại có đáp ứng được không và nâng cấp thế nào? · 📚 #10
  *Ý chính:* POST Policy 1 request dễ rớt giữa chừng phải gửi lại từ đầu. Cần nâng cấp lên **S3 Multipart Upload** (chia part ≥ 5 MiB upload song song, retry từng part, nhớ bật rule `AbortIncompleteMultipartUpload` tránh rác tính tiền) hoặc dùng giao thức **`tus`** (`POST`/`PATCH`/`HEAD` theo `Upload-Offset`) khi mạng quá chập chờn cần resume chính xác theo byte.

### Kể chuyện dự án

- [ ] 🔴 Hãy trả lời câu hỏi: *"Thiết kế hệ thống upload và quản lý file đính kèm cho microservices (và cách Presigned URL hoạt động)"* trong 90 giây. · 📚 #11
  *Ý chính:* Đi đúng 5 nhịp: (1) Vấn đề nghẽn Gateway/RAM/RPC khi proxy file; (2) Tách Control/Data Plane + cơ chế ký SigV4 offline của Presigned URL; (3) Luồng 3 bước `Prepare (uploads/<fileId> + POST policy) → Direct POST (fields trước, file cuối) → Confirm (lock file_owners, re-read, ETag copy, afterCommit removeStaging)`; (4) Nhất quán Read-A-Write-B & bảo mật (private bucket, anti-IDOR, `expectedUploadedBy`, cấm SVG/HTML inline, `file.limits` cho UI, cleanup xóa staging + final trước purge DB); (5) Mở rộng lên Multipart/`tus`/ClamAV khi quy mô tăng.

## Cách luyện

Mỗi ngày chọn một phần, che đáp án và nói to câu trả lời kèm ví dụ từ `w-file-management` hoặc `w-resource-management`. Với câu 🔴, luôn tự hỏi thêm: *"Nếu có 2 request chạy đan xen ngay giữa bước copy trên MinIO và commit trong MongoDB, hoặc ai đó replay POST policy, hệ thống có để lại file hỏng hay object mồ côi không?"*.
