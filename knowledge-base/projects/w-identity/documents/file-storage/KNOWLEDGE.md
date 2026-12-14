# File Storage & Presigned URL — tải file trực tiếp với Object Storage

Sổ tay về **lưu trữ file, Object Storage và Presigned URL** để học hệ thống từ nền tảng và ôn phỏng vấn: vì sao không đẩy file qua API Gateway hay RPC, cấu trúc Object Storage (Bucket, Key, `xl.meta` của MinIO), cơ chế ký **SigV4 offline** và xác minh phía storage, **Presigned PUT vs Presigned POST Policy** kèm **staging key `uploads/<fileId>`**, tải file an toàn chống stored XSS, thiết kế service dùng lại được (`w-file-management`), xử lý nhất quán giữa MongoDB và MinIO qua khóa `file_owners` (quy tắc **Read-A-Write-B**), các race condition đã xử lý, bảo mật, vận hành và bức tranh công cụ thực tế (S3, R2, GCS, Azure SAS, SeaweedFS, Ceph, Garage, tus).

Các bài 3–9 phản ánh **mã nguồn hoàn chỉnh** trong `apps/w-file-management`, `apps/w-resource-management`, `apps/u-project-management`, `apps/api-gateway` và `docker-compose.yml` (theo quyết định FM-D1..FM-D10 và các bản vá Revision 2 qua 3 vòng review/verify đối kháng).

Học theo thứ tự 0–11. Mỗi ngày đọc hai chủ đề, tự giải thích thành tiếng trong 60–90 giây rồi luyện câu hỏi tương ứng. Trạng thái 📖 là kiến thức nền tảng/hệ sinh thái; ✅ là phần bám sát mã nguồn đã triển khai và kiểm chứng trong dự án.

## Bảng tiến độ

| # | Chủ đề | Nhóm | Trạng thái |
|---|---|---|---|
| 0 | Bài toán lưu file: vì sao không đẩy qua API & chọn nơi lưu trữ | Nền tảng | 📖 |
| 1 | Object Storage từ gốc: Bucket, Key, Metadata, S3 API và MinIO | Nền tảng | 📖 |
| 2 | Presigned URL chuyên sâu: cơ chế ký SigV4 không cần gọi mạng | Presigned URL | 📖 |
| 3 | Presigned PUT vs Presigned POST Policy (và staging key chống replay) | Presigned URL | ✅ (đã triển khai) |
| 4 | Luồng upload đầy đủ trong dự án: Prepare → Staging POST → Confirm | Triển khai dự án | ✅ (đã triển khai) |
| 5 | Tải về và xem trước an toàn: Presigned GET, Content-Disposition & chống XSS | Triển khai dự án | ✅ (đã triển khai) |
| 6 | Thiết kế service dùng lại được (Cách 1): w-file-management chỉ nhận RPC | Kiến trúc dự án | ✅ (đã triển khai) |
| 7 | Nhất quán, khóa file_owners, các race condition & dọn rác tự động | Độ tin cậy | ✅ (đã triển khai) |
| 8 | Checklist bảo mật lưu trữ file | Bảo mật | ✅ (đã triển khai) |
| 9 | Vận hành: MinIO Console, Readiness, ILM, Index, Endpoint & Docker Image | Vận hành | ✅ (đã triển khai) |
| 10 | Bức tranh thực tế trong ngành: Cloud, Self-host, CDN & Multipart | Hệ sinh thái | 📖 |
| 11 | Cách nói khi phỏng vấn | Thực hành | 📖 |

## 0. Bài toán lưu file: vì sao không đẩy qua API & chọn nơi lưu trữ

Trên ứng dụng monolith nhỏ, người mới thường làm endpoint `POST /upload` nhận `multipart/form-data`, đọc buffer vào RAM rồi ghi xuống thư mục `./uploads` hoặc lưu thẳng vào database. Cách đó vỡ rất nhanh khi hệ thống chạy nhiều container hoặc theo kiến trúc microservices.

### Vì sao KHÔNG cho file đi qua API Gateway và các service?

Trong hệ thống microservices của dự án, đường đi của một request thông thường là `Trình duyệt → api-gateway (HTTP/Fastify) → w-resource-management (TCP RPC) → w-file-management (TCP RPC) → Storage`. Nếu đẩy file 25 MB qua đường này, bạn gặp bốn nút thắt ngay lập tức:

1. **Giới hạn body ở Gateway:** `apps/api-gateway/src/gateway/config.ts` đặt `DEFAULT_BODY_LIMIT = 1024 * 1024` (1 MB); request lớn hơn bị từ chối với `413 Payload Too Large`. Mở limit lên 25–100 MB khiến gateway dễ thành mục tiêu cạn kiệt bộ nhớ khi nhiều client upload chậm cùng lúc.
2. **Tốn RAM nhân theo số chặng (hop):** mỗi chặng proxy nếu buffer hoặc parse payload sẽ giữ bản sao dữ liệu trên heap/buffer. 100 người cùng upload file 25 MB nghĩa là tốn khoảng **2,5 GB RAM tại mỗi tầng** chỉ để trung chuyển byte, kéo theo GC pause và OOMKill.
3. **Nghẽn TCP RPC và timeout:** giao tiếp nội bộ dùng NestJS TCP transport (gửi gói JSON) với `DEFAULT_RPC_TIMEOUT_MS = 10_000` (10 giây ở gateway). Để nhét dữ liệu nhị phân vào JSON phải mã hóa Base64 — kích thước phình thêm **~33%**, block event loop khi `JSON.stringify`/`JSON.parse`, và mạng di động upload chậm quá 10 giây sẽ rớt timeout.
4. **Scale lệch nhu cầu:** API Gateway và business service cần CPU/RAM tối ưu cho JSON ngắn hàng nghìn req/s, còn truyền file lại tốn băng thông và kết nối kéo dài (long-lived I/O). Gộp chung làm một service upload chậm có thể kéo sập tài nguyên của API đăng nhập hay tạo task.

**Nguyên tắc cốt lõi:** tách **Control Plane** (kiểm quyền, validate metadata, lưu DB, cấp chữ ký — nhẹ, vài trăm byte JSON) khỏi **Data Plane** (truyền byte file trực tiếp giữa trình duyệt và Object Storage).

### So sánh các nơi lưu trữ file

| Nơi lưu trữ | Cách hoạt động | Ưu điểm | Nhược điểm | Khi nào phù hợp |
|---|---|---|---|---|
| **Database BLOB / MongoDB GridFS** | Lưu byte thẳng vào cột `BLOB`/`BYTEA`, hoặc MongoDB GridFS chia nhỏ thành `fs.files` + `fs.chunks` (vượt ngưỡng document 16 MB của BSON) | Sao lưu đồng bộ với DB, tận dụng transaction (với SQL BLOB) | Tốn RAM/IOPS đắt đỏ của DB; làm phình backup, replication lag; khó gắn CDN | Hệ thống rất nhỏ, file vài KB cần transaction chặt, hoặc legacy đã có sẵn |
| **Local Disk / Docker Volume / NFS** | Ghi file ra filesystem của server hoặc mount network filesystem dùng chung | Đơn giản nhất khi bắt đầu, độ trễ đọc cục bộ thấp | Container scale 2–3 replica thì file nằm ở máy A, máy B không thấy (`404`); NFS dễ thành điểm nghẽn I/O và SPOF; không có presigned URL gốc | File tạm để xử lý cục bộ (convert ảnh/video xong rồi xóa), công cụ nội bộ 1 node |
| **Object Storage (S3 / MinIO / R2 / GCS)** | Lưu blob bất biến theo khóa (key) qua HTTP API, tách hẳn metadata sang DB nghiệp vụ | Scale gần như vô hạn, chi phí thấp, tách khỏi API, hỗ trợ native Presigned URL và CDN | Phải xử lý nhất quán giữa DB metadata và object; không hỗ trợ sửa 1 byte giữa file (chỉ ghi đè cả object) | Hầu hết hệ thống web/mobile/microservices: đính kèm, avatar, media, backup, log |

**Bẫy phỏng vấn:** nói "lưu file vào MongoDB bằng GridFS để không phải cài thêm service". GridFS vẫn chiếm dung lượng, bộ nhớ cache (WiredTiger) và băng thông replica set của database chính — khi dữ liệu phình to, chi phí nâng cấp cluster MongoDB cao hơn rất nhiều so với Object Storage chuyên dụng.

**Tự trả lời:** Nếu sếp hỏi vì sao không tăng `GATEWAY_BODY_LIMIT` lên `26214400` để đẩy file thẳng qua `api-gateway`, bạn nêu ba lý do kỹ thuật nào?

## 1. Object Storage từ gốc: Bucket, Key, Metadata, S3 API và MinIO

**Object Storage** không phải hệ thống thư mục phân cấp (hierarchical filesystem như NTFS, ext4) mà là một **kho khóa–giá trị phẳng (flat key-value store)** tối ưu cho dữ liệu nhị phân kích thước lớn qua giao thức HTTP.

### Ba khái niệm cốt lõi

- **Bucket:** thùng chứa cấp cao nhất (tương đương một namespace hoặc ổ đĩa logic), ví dụ `pm-files` trong dự án. Trên AWS S3, tên bucket phải **duy nhất toàn cầu** (global namespace); trên MinIO tự host, tên bucket duy nhất trong cụm của bạn và tuân theo quy tắc đặt tên (3–63 ký tự thường, số, dấu gạch ngang `-` như regex ở `domain/file.ts`).
- **Object Key:** chuỗi định danh duy nhất của object trong bucket, ví dụ `task/9f1c.../a3b2...` (khóa cuối cùng) hoặc `uploads/a3b2...` (khóa tạm staging). Object không bị "sửa một phần"; ghi vào cùng một key sẽ thay thế nguyên vẹn object cũ (atomic overwrite).
- **Metadata:** thông tin đi kèm object, gồm **system metadata** (`Content-Type`, `Content-Length`, `ETag`, `Last-Modified`) và **user metadata** (`x-amz-meta-*`).

### Vì sao "thư mục" thực chất chỉ là tiền tố của key?

Khi bạn thấy `task/123/abc.png` trên giao diện MinIO Console hay AWS S3 Console, thực chất **không có thư mục `task` hay `123` nào tồn tại**. Dấu `/` chỉ là một ký tự bình thường nằm trong chuỗi key.

Khi gọi API liệt kê (`ListObjectsV2`) với `prefix="task/123/"` và `delimiter="/"`, storage chỉ quét bảng chỉ mục key theo thứ tự từ điển (lexicographical) và gom nhóm phần trước dấu `/` để **giả lập** cảm giác cây thư mục. Vì vậy:

- Tạo "thư mục rỗng" trên console thực ra là tạo một object 0 byte có key kết thúc bằng `/`.
- "Đổi tên thư mục" chứa 10.000 file không phải thao tác $O(1)$ như `mv` trên Linux, mà buộc phải **copy 10.000 object sang key mới rồi xóa 10.000 object cũ**.

### S3 API — chuẩn giao tiếp chung của ngành

Amazon S3 đặt ra chuẩn REST API (dùng phương thức `GET`/`PUT`/`POST`/`DELETE`/`HEAD`, phản hồi XML/header và cơ chế ký **AWS Signature Version 4 — SigV4**). Ngày nay S3 API trở thành chuẩn mặc định (de facto standard): hầu hết các nền tảng self-host và cloud khác (MinIO, Cloudflare R2, SeaweedFS, Garage, Ceph RGW, DigitalOcean Spaces) đều hỗ trợ S3 API. Nhờ vậy code dùng SDK S3/MinIO chỉ cần đổi endpoint và credential qua biến môi trường là chuyển được hạ tầng.

### Cách MinIO lưu trữ thực tế trên ổ đĩa (`xl.meta`)

Người mới chạy Docker MinIO thường vào container hoặc mount volume `/data` rồi thắc mắc: *"Sao mở `/data/pm-files/task/...` không thấy file ảnh `.png` để mở xem trực tiếp?"*

Ở chế độ hiện đại **SNSD (Single-Node Single-Drive)**, MinIO **không lưu object thành file POSIX thông thường** trên đĩa:

- Mỗi object được lưu dưới một thư mục ứng với key, bên trong chứa file **`xl.meta`** (định dạng metadata nhị phân của MinIO, dùng cho erasure coding và phát hiện bit-rot).
- Các file nhỏ (inline data) có thể được nhúng thẳng vào trong `xl.meta`; file lớn hơn được tách thành các khối dữ liệu (`part.1`, ...) kèm checksum bên cạnh `xl.meta`.
- **Quy tắc vận hành:** tuyệt đối không đọc/copy/sửa tay các file bên trong volume `/data` của MinIO; mọi thao tác đọc, backup, kiểm tra đều phải đi qua **S3 API** hoặc công cụ **`mc` (MinIO Client)**.

**Bẫy thực tế:** lưu trực tiếp tên file người dùng vào `objectKey` như `task/123/bao_cao.pdf`. Nếu hai người cùng upload file tên `bao_cao.pdf`, file sau ghi đè mất file trước, đồng thời ký tự đặc biệt hay `../` trong tên file dễ gây lỗi encoding hoặc path traversal. Dự án này luôn sinh `objectKey = ${ownerType}/${ownerId}/${fileId}` bằng UUIDv4, còn `originalName` lưu trong MongoDB.

**Tự trả lời:** Một người bạn nói "MinIO cũng chỉ ghi file ra thư mục `/data` thôi mà, sao không mount chung volume đó vào API service để đọc cho nhanh?". Bạn giải thích điều gì?

## 2. Presigned URL chuyên sâu: cơ chế ký SigV4 không cần gọi mạng

### Hình dung đơn giản: "phiếu ủy quyền có chữ ký & hạn giờ"

Hãy tưởng tượng một kho hàng bảo mật (MinIO) có bảo vệ gác cửa, chỉ cho người giữ chìa khóa tổng (`MINIO_SECRET_KEY`) hoặc người cầm **phiếu ủy quyền hợp lệ** bước vào:

1. Bạn (Trình duyệt) muốn gửi hoặc lấy một kiện hàng. Bạn đến bàn lễ tân (`w-resource-management` + `w-file-management`).
2. Lễ tân kiểm tra thẻ nhân viên và quyền hạn của bạn (JWT + quyền trong project). Hợp lệ, lễ tân viết ra một tờ phiếu ghi rõ: *"Cho phép người cầm phiếu này ĐẶT kiện vào ô tạm `uploads/<fileId>` (hết hạn 300s)"* hoặc *"LẤY đúng kiện `task/t1/f1` (hết hạn 60s)"*, rồi đóng dấu mật bằng công thức bí mật mà chỉ lễ tân và bảo vệ kho biết.
3. Bạn cầm tờ phiếu đó đi thẳng tới cửa kho MinIO. Bảo vệ kho **không cần gọi điện hỏi lại lễ tân**: bảo vệ nhìn thời gian trên phiếu, tự bấm lại công thức mật bằng khóa mình giữ — nếu khớp dấu thì cho qua ngay, nếu bạn tự sửa số `60 giây` thành `6000 giây` hay đổi sang mã kiện khác thì dấu không khớp và bị đuổi về (`403`).

Tờ phiếu đó chính là **Presigned URL** (hoặc **Presigned POST Policy**).

![Luồng ký offline và xác minh Presigned URL](./presigned-url-sequence.svg)

### Giải phẫu một Presigned GET URL thật (ký bằng `minio@8.0.5`)

Khi `MinioObjects.download()` ký cho bucket `pm-files`, key `task/t1/f1` với `MINIO_PUBLIC_URL=http://localhost:9000`, `MINIO_REGION=us-east-1`, hạn `60` giây, URL sinh ra có dạng thật như sau (đã xuống dòng từng query param để dễ đọc):

```text
http://localhost:9000/pm-files/task/t1/f1
  ?response-content-disposition=attachment%3B%20filename%2A%3DUTF-8%27%27bao%2520cao.pdf
  &response-content-type=application%2Fpdf
  &X-Amz-Algorithm=AWS4-HMAC-SHA256
  &X-Amz-Credential=pm-files%2F20261214%2Fus-east-1%2Fs3%2Faws4_request
  &X-Amz-Date=20261214T073532Z
  &X-Amz-Expires=60
  &X-Amz-SignedHeaders=host
  &X-Amz-Signature=72154d8ae8ea5f9347ba1d7d0fa1477ca5b5fbd23821d3094225706c7fbe4ca8
```

| Thành phần query string | Ý nghĩa |
|---|---|
| `X-Amz-Algorithm` | Thuật toán ký chuẩn SigV4: luôn là `AWS4-HMAC-SHA256`. |
| `X-Amz-Credential` | Định danh công khai gồm `<AccessKey>/<YYYYMMDD>/<region>/s3/aws4_request`. Ở đây `pm-files` là access key (không phải secret), `us-east-1` là region. |
| `X-Amz-Date` | Thời điểm ký theo chuẩn UTC (`ISO 8601 basic`: `20261214T073532Z`). Mọi tính toán hết hạn đều neo vào mốc này. |
| `X-Amz-Expires` | Thời lượng hiệu lực tính bằng giây (`60` giây). Chuẩn SigV4 giới hạn tối đa 7 ngày (`604800` giây). |
| `X-Amz-SignedHeaders` | Danh sách HTTP header được niêm phong vào chữ ký (thường tối thiểu là `host`). Header `Host` khi client gửi lên phải khớp chính xác giá trị lúc ký. |
| `X-Amz-Signature` | Mã HMAC-SHA256 dài 64 ký tự hex — toàn bộ tính toàn vẹn của URL phụ thuộc vào chuỗi này. |
| `response-content-*` | Các tham số điều khiển header trả về khi tải (`Content-Disposition`, `Content-Type`), cũng nằm trong chuỗi được ký nên client không tự sửa được. |

### Cơ chế ký offline (0 lời gọi mạng tới MinIO)

Service `w-file-management` tính chữ ký hoàn toàn trên CPU trong **vài phần nghìn giây** mà không gửi bất kỳ HTTP request nào sang MinIO:

1. **Tạo Canonical Request:** ghép HTTP Method (`GET`), URI path (`/pm-files/task/t1/f1`), Query String đã sắp xếp theo alphabet (trừ `X-Amz-Signature`), các header đã liệt kê trong `X-Amz-SignedHeaders` (ví dụ `host:localhost:9000`), và hằng số `UNSIGNED-PAYLOAD` (vì khi ký chưa biết nội dung body).
2. **Tạo String-to-Sign:** gồm tên thuật toán (`AWS4-HMAC-SHA256`), `X-Amz-Date`, scope (`20261214/us-east-1/s3/aws4_request`), và SHA-256 của `CanonicalRequest`.
3. **Sinh khóa ký dẫn xuất 4 tầng (Signing Key):** không ký thẳng bằng `MINIO_SECRET_KEY`, mà băm dây chuyền qua 4 bước HMAC-SHA256:
   `kDate = HMAC("AWS4" + SecretKey, "20261214")` → `kRegion = HMAC(kDate, "us-east-1")` → `kService = HMAC(kRegion, "s3")` → `kSigning = HMAC(kService, "aws4_request")`.
4. **Tính chữ ký:** `X-Amz-Signature = hex(HMAC-SHA256(kSigning, StringToSign))`. Gắn vào cuối URL là xong!

### Cơ chế xác minh phía MinIO/S3 và điều gì xảy ra khi bị sửa trộm

Khi trình duyệt gửi `GET` lên `http://localhost:9000/pm-files/task/t1/f1?...`:

1. MinIO đọc `AccessKey` (`pm-files`) từ `X-Amz-Credential` để tra ra `SecretKey` tương ứng trong hệ thống IAM của mình (và kiểm tra user `pm-files` có quyền `s3:GetObject` trên bucket `pm-files` hay không).
2. Kiểm tra đồng hồ: nếu `now > X-Amz-Date + X-Amz-Expires`, từ chối ngay (**`403 AccessDenied` / `Request has expired`**).
3. Tự dựng lại `CanonicalRequest` từ **request thực tế đang nhận được** (method thật, path thật, query thật, header `Host` thật) rồi tự tính `X-Amz-Signature`.
4. So sánh chữ ký tính được với `X-Amz-Signature` client gửi lên (so sánh constant-time).

**Điều gì xảy ra nếu kẻ tấn công chỉnh sửa URL?**
- Đổi `X-Amz-Expires=60` thành `6000` → `CanonicalRequest` thay đổi → chữ ký lệch → **`403 SignatureDoesNotMatch`**.
- Đổi `task/t1/f1` sang `task/t2/f9` → URI path thay đổi → **`403 SignatureDoesNotMatch`**.
- Đổi `response-content-disposition=attachment...` thành `inline` → Query String thay đổi → **`403 SignatureDoesNotMatch`**.
- Dùng URL đó nhưng sửa header `Host` từ `localhost:9000` thành `minio:9000` → SignedHeader `host` thay đổi → **`403 SignatureDoesNotMatch`**.
- Dùng URL ký cho `GET` để gửi method `PUT` → Method thay đổi → **`403 SignatureDoesNotMatch`**.

**Bẫy phỏng vấn:** nói "khi tạo Presigned URL, backend phải gọi API sang S3/MinIO để đăng ký một token tạm vào bộ nhớ của S3". Sai hoàn toàn! Presigned URL là **stateless** đối với storage server: backend tự ký offline bằng `SecretKey`, còn storage chỉ xác minh lại chữ ký toán học khi client gọi tới. (Lưu ý phân biệt: trường hợp dùng STS temporary credentials `x-amz-security-token` thì có gọi STS lấy token tạm trước, nhưng quá trình presign URL sau đó vẫn tính toán cục bộ.)

**Tự trả lời:** Vì sao nếu đồng hồ (system clock) trên server `w-file-management` bị lệch 20 phút so với container MinIO thì mọi Presigned URL đều có nguy cơ lỗi ngay lúc vừa cấp?

## 3. Presigned PUT vs Presigned POST Policy (và staging key chống replay)

Để cho phép trình duyệt upload trực tiếp lên Object Storage, S3/MinIO có hai cơ chế chính: **Presigned PUT URL** và **Presigned POST Policy**. Dự án này chọn **Presigned POST Policy** (FM-D4) kết hợp **staging key `uploads/<fileId>`** (Revision 2).

### So sánh trực tiếp

| Tiêu chí | Presigned PUT URL | Presigned POST Policy (dự án dùng) |
|---|---|---|
| **HTTP Method & Body** | `PUT` thẳng binary file làm request body | `POST` chuẩn `multipart/form-data` (giống form HTML truyền thống) |
| **Cách ký** | Ký URL query string (`X-Amz-*`) | Ký một JSON **Policy document** mã hóa Base64 gửi kèm trong field ẩn `policy` + `x-amz-signature` |
| **Ép kích thước file** | Yếu: nếu không ký `Content-Length` vào `SignedHeaders`, client có thể upload file **10 GB** dù khai báo 1 MB. Nếu ép `Content-Length` chính xác từng byte, chỉ cần lệch 1 byte là hỏng | Mạnh: hỗ trợ điều kiện **`["content-length-range", min, max]`**, chính MinIO/S3 tự ngắt luồng ngay nếu payload vượt ngưỡng `max` |
| **Ép `Content-Type`** | Chỉ ép được nếu đưa `content-type` vào `SignedHeaders` | Hỗ trợ `["eq", "$Content-Type", "..."]` hoặc `["starts-with", "$Content-Type", "image/"]` trực tiếp trong policy |
| **Giới hạn kích thước 1 lần** | Tối đa 5 GiB (giới hạn chung single-request của S3) | Tối đa 5 GiB |
| **Lưu ý phía client** | Cần set đúng `Content-Type` header trùng lúc ký; không gửi thêm metadata form field dễ như POST | **Thứ tự field trong `FormData` bắt buộc đúng**: mọi `fields` đã ký trước, `file` phải nằm **cuối cùng** |

### Bên trong một Presigned POST Policy thật của dự án

**Trong code:** `apps/w-file-management/src/infrastructure/minio.ts` luôn ký POST policy cho **staging key `uploads/<fileId>`**, không bao giờ ký vào final key `${ownerType}/${ownerId}/${fileId}`:

```ts
const staging = (f: StoredFile) => 'uploads/' + f.fileId;

async upload(f: StoredFile) {
  const policy = this.signer.newPostPolicy();
  policy.setExpires(f.uploadExpiresAt);
  policy.setBucket(f.bucket);
  policy.setKey(staging(f));
  policy.setContentLengthRange(1, f.sizeBytes);
  policy.setContentType(f.mimeType);
  const { postURL, formData } = await this.signer.presignedPostPolicy(policy);
  return { url: postURL, fields: formData };
}
```

Khi decode trường `fields.policy` (Base64) sinh ra từ `minio@8.0.5`, nội dung JSON thật mà MinIO kiểm tra là:

```json
{
  "conditions": [
    ["eq", "$bucket", "pm-files"],
    ["eq", "$key", "uploads/f1"],
    ["content-length-range", 1, 1024],
    ["eq", "$Content-Type", "image/png"],
    ["eq", "$x-amz-date", "20261214T073532Z"],
    ["eq", "$x-amz-algorithm", "AWS4-HMAC-SHA256"],
    ["eq", "$x-amz-credential", "pm-files/20261214/us-east-1/s3/aws4_request"]
  ],
  "expiration": "2026-12-14T12:05:00.000Z"
}
```

Chú ý một điểm tinh tế trong code: `setContentLengthRange(1, f.sizeBytes)` dùng đúng `f.sizeBytes` (đã được kiểm tra `<= FILE_MAX_SIZE_BYTES`) làm **cận trên**, chứ không chỉ chặn ở mức `26214400`. Nhờ vậy:
- Nếu user khai báo file 1 KB nhưng cố tình đẩy file 20 MB lên MinIO bằng URL đó → **MinIO chặn ngay** theo `content-length-range`, không tốn đĩa lưu 20 MB rác.
- Nếu user khai báo 1024 byte nhưng thực tế chỉ đẩy 100 byte (vẫn lọt `[1, 1024]`) → bước `confirm_upload` tiếp theo kiểm tra `stat.size === f.sizeBytes` phát hiện sai lệch, xóa staging object và trả `409 FILE_UPLOAD_MISSING`.

### Vì sao ký vào staging key `uploads/<fileId>` thay vì final key?

Một Presigned POST Policy **không thể bị hủy** trên MinIO/S3 sau khi đã cấp: **ai giữ `{ url, fields }` đều có thể replay (gửi POST lại nhiều lần) cho tới khi hết hạn 300 giây**, kể cả sau khi file đã `confirm` hoặc đã bị `delete`/`cleanup`.

Nếu bạn ký POST policy thẳng vào **final key** (`task/<taskId>/<fileId>`), hai lỗ hổng nghiêm trọng sẽ xảy ra:
1. **Ghi đè sau khi đã duyệt (`post-confirm overwrite`):** user upload file hợp lệ, gọi `confirm` thành công, rồi replay POST policy cũ với cùng kích thước và `Content-Type` để **tráo đổi nội dung byte khác** ngay trên final key sau lưng bước kiểm tra của backend!
2. **Tạo rác mồ côi sau khi xóa (`post-delete orphan`):** sau khi file bị xóa và dọn sạch khỏi DB lẫn MinIO, nếu POST policy vẫn trong 300 giây, kẻ giữ policy chỉ cần POST lại một lần nữa → **tái tạo một object không hề có metadata trong MongoDB**, tồn tại vĩnh viễn trên ổ đĩa!

**Giải pháp (Revision 2):**
- `prepare` chỉ cho phép browser ghi vào **`uploads/<fileId>`** (staging key).
- `confirm` xác minh `statObject` trên staging key, rồi thực hiện **server-side copy có điều kiện ETag (`setMatchETag`)** sang **final key** `${ownerType}/${ownerId}/${fileId}`, sau đó mới xóa staging key sau khi DB commit.
- Mọi thao tác **download chỉ đọc từ final key**.
- Nếu kẻ giữ policy replay POST sau khi confirm hay delete, dữ liệu ghi đè **chỉ rơi vào `uploads/<fileId>`**, hoàn toàn không chạm tới file đã confirm và sẽ bị **luật ILM 1 ngày trên tiền tố `uploads/`** của MinIO tự động dọn sạch (bài 9). Để bảo toàn tiền tố này, `ownerType: "uploads"` bị **cấm tuyệt đối** (`domain/file.ts`).

### Luật bất thành văn: Thứ tự field trong `multipart/form-data`

Khi trình duyệt gửi `POST multipart/form-data` lên S3/MinIO, server đọc stream tuần tự từ trên xuống dưới để vừa kiểm tra policy vừa stream file vào bộ nhớ/đĩa mà không phải buffer cả file 5 GB vào RAM. Ngay khi parser chạm tới phần **`file`**, S3/MinIO **ngừng đọc các form field tiếp theo** cho mục đích xác thực policy.

Vì vậy: **tất cả các `fields` (policy, key, Content-Type, x-amz-signature...) PHẢI được append trước, và `file` BẮT BUỘC là field cuối cùng**.

**Trong code:** `apps/u-project-management/src/pages/resource/task/TaskAttachments.tsx` (dòng 15–17):

```ts
const body = new FormData();
Object.entries(fields).forEach(([key, value]) => body.append(key, value));
body.append('file', file);
```

**Bẫy thực tế:** nếu bạn dùng một helper build `FormData` tự động sắp xếp key theo alphabet, key `"file"` có thể bị đẩy lên trước `"policy"` hoặc `"x-amz-signature"`! Khi đó MinIO sẽ báo lỗi kiểu `Bucket POST must contain a field named 'policy'` dù tất cả giá trị đều đúng 100%.

**Tự trả lời:** Vì sao một POST policy đã dùng để confirm thành công vẫn có thể gây hại nếu ký trực tiếp vào final key, và mô hình staging key + ETag copy giải quyết triệt để điều đó thế nào?

## 4. Luồng upload đầy đủ trong dự án: Prepare → Staging POST → Confirm

Một sai lầm kinh điển khi làm Presigned URL là chỉ làm 1 API xin URL rồi giả định người dùng chắc chắn sẽ upload xong. Trong thực tế, người dùng có thể tắt tab giữa chừng, rớt mạng, replay policy, hoặc cạnh tranh với thao tác xóa. Dự án dùng mô hình **3 bước với staging key, ETag-conditional copy và transaction khóa `file_owners`**.

![Luồng upload và vòng đời file trong dự án](./upload-lifecycle-flow.svg)

### Chi tiết từng bước trong mã nguồn hiện tại

#### Bước 0: UI lấy giới hạn động từ API (không hardcode)
Trong `TaskAttachments.tsx`, khi mở task, UI gọi `GET /tasks/{taskId}/attachments`, nhận về `{ items, limits }` (từ `file.list` và `file.limits` của `w-file-management`). Khi người dùng chọn file, UI kiểm tra theo `limits.maxSizeBytes`, `limits.allowedMimeTypes`, và hiển thị hạn mức thực tế từ backend. Nếu `limits` chưa tải xong, nút chọn file chưa hiển thị.

#### Bước 1: Prepare (`POST /tasks/{taskId}/attachments` → `file.prepare_upload`)
1. `api-gateway` xác thực JWT và chuyển TCP RPC `resource.tasks.attachments.prepare` tới `w-resource-management`.
2. `TaskAttachmentHandler.prepare` (ở `apps/w-resource-management/src/application/attachments/task-attachment.handler.ts`) kiểm tra quyền nghiệp vụ: `loadTask` (user phải nhìn thấy project và task chưa xóa) → `requireActive(project)` (từ chối nếu `archived`/`submitted`/`completed`) → `requireTaskEditor` (manager, `projects:manage-all`, assignee hoặc reporter).
3. `w-rm` gọi `DiscoveredFileStorageClient.prepareUpload` (`file.prepare_upload`) sang `w-file-management` với `ownerType: "task"`, `ownerId: task.id`, `actorId: actor.userId`, `fileName`, `mimeType`, `sizeBytes`.
4. `Files.prepare` (ở `apps/w-file-management/src/application/files.ts`):
   - Validate `ownerType` (từ chối `uploads`), `ownerId`, `actorId`, và kiểm tra `fileName` theo **quy tắc chung 1–255 byte UTF-8** (bài 5).
   - Kiểm tra `mimeType` nằm trong `FILE_ALLOWED_MIME_TYPES` (`422 FILE_TYPE_NOT_ALLOWED`) và `sizeBytes <= FILE_MAX_SIZE_BYTES` (`422 FILE_TOO_LARGE`).
   - Sinh `fileId = randomUUID()`, `expiresAt = now + 300_000` (5 phút), gán `objectKey = "${ownerType}/${ownerId}/${fileId}"` (final key), đặt `status: 'pending'`.
   - Ký offline POST policy (`this.objects.upload(f)`) trỏ vào **staging key `uploads/${fileId}`**.
   - Chạy `this.repo.withOwner(owner, () => this.repo.reserve(f, p.maxFilesPerOwner))`: khóa bản ghi `file_owners` trong MongoDB transaction (nếu owner đã có tombstone `deletedAt` → `409 FILE_OWNER_DELETED`), đếm số file active (`ready` + `pending` còn hạn) **trước** khi `insertOne` (`>= max` → `422 FILE_LIMIT_REACHED`).
5. Trả về HTTP `201`: `{ fileId, upload: { url, fields }, expiresAt }`.

#### Bước 2: Direct POST tới Staging (`TaskAttachments.tsx`)
UI dùng **`XMLHttpRequest` (`XHR`)** chứ không dùng `fetch()` khi upload, vì `fetch` chuẩn trên trình duyệt chưa có sự kiện tiến độ upload (`xhr.upload.onprogress`), còn `XHR` cập nhật `<progress>` mượt mà từ 0–100%. Request `POST` mang `FormData` (`fields` trước, `file` cuối) đi thẳng tới `MINIO_PUBLIC_URL` và ghi dữ liệu vào **`uploads/<fileId>`**.

#### Bước 3: Confirm (`POST /tasks/{taskId}/attachments/{fileId}/confirm` → `file.confirm_upload`)
Ngay sau khi MinIO trả HTTP `2xx`, UI gọi API confirm. `w-rm` kiểm quyền y như `prepare`, rồi gọi RPC `file.confirm_upload` vào `Files.confirm` (`apps/w-file-management/src/application/files.ts:113-160`).

**Thứ tự bắt buộc trong `confirm`: `Lock → Re-read → ETag Copy → Commit → Remove Staging After Commit`**

```ts
async confirm(i: Input) {
  const owner = this.scope(i, true);
  let attempted: StoredFile | undefined;
  try {
    return await this.repo.withOwner(owner, async () => {     // 1. LOCK file_owners
      const { f } = await this.find(i);                        // 2. RE-READ trong session
      if (f.status === 'ready') return view(f);                // idempotent
      if (f.status === 'deleted') throw new FileError('FILE_NOT_FOUND');
      if (f.uploadExpiresAt.getTime() <= Date.now())
        throw new FileError('FILE_UPLOAD_EXPIRED');            // 410 nếu quá 5 phút
      if (
        f.sizeBytes > this.config.maxSizeBytes ||
        !this.config.allowedMimeTypes.includes(f.mimeType)
      ) {
        await this.objects.remove(f);
        throw new FileError('FILE_UPLOAD_MISSING');
      }
      attempted = f;
      if (!(await this.objects.promote(f)))                    // 3. STAT + ETag COPY
        throw new FileError('FILE_UPLOAD_MISSING');
      const ready = await this.repo.ready(f);                  // 4. pending -> ready (trước COMMIT)
      if (!ready) throw new FileError('FILE_NOT_FOUND');
      this.repo.afterCommit(() =>                              // 5. XÓA STAGING SAU COMMIT
        this.objects.removeStaging(f).catch(() => undefined),
      );
      return view(ready);
    });
  } catch (error) {
    if (attempted)                                             // 6. ROLLBACK BÙ CÓ BẢO VỆ
      await this.discardUncommitted(owner, attempted).catch(() => undefined);
    throw error;
  }
}
```

Các chi tiết then chốt bên trong bước `confirm`:
- **ETag-conditional copy (`MinioObjects.promote`):** gọi `statObject(bucket, 'uploads/' + f.fileId)` kiểm tra tồn tại, đúng `sizeBytes` và `content-type`. Nếu sai lệch → xóa staging (`removeStaging`) và trả `409 FILE_UPLOAD_MISSING`. Nếu khớp → gắn `CopyConditions().setMatchETag(stat.etag)` khi gọi `copyObject` từ `uploads/<fileId>` sang **final key** `${ownerType}/${ownerId}/${fileId}`. Nếu giữa lúc vừa `statObject` xong mà kẻ xấu kịp replay POST đè staging bằng nội dung khác, ETag đổi → MinIO trả `PreconditionFailed`, `promote` bắt lỗi và trả `409 FILE_UPLOAD_MISSING` (tuyệt đối không copy nhầm dữ liệu bị tráo).
- **Xóa staging SAU khi commit (`afterCommit`):** nếu transaction bị abort hoặc gặp `WriteConflict` cần retry, `withOwner` sẽ chạy lại callback; vì staging chưa bị xóa trước khi commit, lần retry tự thực hiện `promote(f)` lại mà **không bắt trình duyệt upload lại** (đã được kiểm chứng trong `files.integration.spec.ts`!). Nếu xóa staging sau commit bị lỗi mạng, rule ILM 1 ngày trên `uploads/` sẽ dọn hộ.
- **Rollback bù có re-check (`discardUncommitted`):** nếu lỗi xảy ra sau `promote` (trước khi transaction commit xong), không được xóa mù quáng final key vì có thể một request `confirm` song song khác đã thắng cuộc và commit `ready`! Do đó `discardUncommitted` **khóa lại `withOwner` và đọc lại DB**: chỉ gọi `removeFinal(f)` khi `status !== 'ready'` (hoặc khi `withOwner` báo `FILE_OWNER_DELETED`, vì owner đã tombstone thì không bao giờ có confirm nào thắng sau đó). *Lưu ý:* giữa MongoDB và MinIO không có giao dịch 2PC nên đây là cơ chế bù trừ best-effort; nếu quá trình sập hẳn, `file.cleanup` giữ lại metadata `pending`/`deleted` cho tới khi xóa object thành công.

### Vòng đời trạng thái của một bản ghi file

| Trạng thái | Key tồn tại trên MinIO | Có hiện ở `file.list`? | Tải được? | Bước tiếp theo |
|---|---|---|---|---|
| `pending` | Staging `uploads/<fileId>` (sau khi UI POST) | Không | Không (`404`) | `confirm` → `ready`; `file.delete` / `task.deleted` → `deleted`; quá 1h sau hạn → cleanup xóa |
| `ready` | Final `${ownerType}/${ownerId}/${fileId}` (tải chỉ từ đây) | Có (mới nhất trước, tối đa 50) | Có (presigned GET 60s) | `file.delete` hoặc `task.deleted` → `deleted` |
| `deleted` | Tạm còn trước khi cleanup quét | Không | Không (`404`) | Job `file.cleanup` (02:00) xóa cả staging + final key rồi purge DB |

**Bẫy phỏng vấn:** "Tại sao không xóa `uploads/<fileId>` ngay bên trong `promote()` cho gọn code mà phải đợi `afterCommit`?". Vì nếu MongoDB trả `WriteConflict` và `UnitOfWork` retry transaction, lần retry thứ hai gọi `promote()` sẽ gặp `NoSuchKey` trên staging và báo lỗi `409` oan cho người dùng dù họ đã upload thành công!

**Tự trả lời:** Giải thích vai trò của `CopyConditions.setMatchETag(stat.etag)` trong `MinioObjects.promote()` và chuyện gì xảy ra nếu `discardUncommitted()` bỏ qua bước khóa + đọc lại DB trước khi gọi `removeFinal()`.

## 5. Tải về và xem trước an toàn: Presigned GET, Content-Disposition & chống XSS

### Luồng lấy URL tải / xem trước

1. UI gọi `GET /tasks/{taskId}/attachments/{fileId}/url?disposition=attachment` (hoặc `inline` khi bấm xem trước ảnh).
2. `w-rm` (`TaskAttachmentHandler.downloadUrl`) gọi `loadTask(projects, tasks, taskId, actor)` — chỉ cần actor **được phép xem project của task** là tải được, kể cả khi project đang ở trạng thái `archived`, `submitted` hay `completed` (được test rõ trong `task-attachment.handler.spec.ts`).
3. `w-file-management` (`Files.download`) kiểm tra `f.status === 'ready'` (nếu `pending` hoặc `deleted` → `404 FILE_NOT_FOUND`), rồi gọi `MinioObjects.download(f, header)` ký presigned GET URL có hạn **60 giây**.
4. **Chỉ đọc từ final key:** `MinioObjects.download` luôn ký cho `f.objectKey` (`${ownerType}/${ownerId}/${fileId}`), tuyệt đối không bao giờ đọc từ `uploads/<fileId>`. Khi ký, backend ép `response-content-disposition` và `response-content-type: f.mimeType` để MinIO chèn vào HTTP response.

### `attachment` vs `inline`: ranh giới chống Stored XSS

- `Content-Disposition: attachment` bắt buộc trình duyệt lưu file về máy (hộp thoại download / thư mục Downloads), **không** render nội dung bên trong tab trình duyệt.
- `Content-Disposition: inline` cho phép trình duyệt tự hiển thị trực tiếp nội dung (ví dụ ảnh `<img src={url}>` trong modal xem trước của `TaskAttachments.tsx`, hoặc mở file ở tab mới).

**Vì sao CHỈ cho ảnh raster (`png`, `jpeg`, `gif`, `webp`) dùng `inline`, tuyệt đối CẤM `SVG` và `HTML`?**

- File **SVG** về bản chất là tài liệu XML có khả năng nhúng thẳng thẻ `<script>` và thuộc tính sự kiện như `<svg onload="alert(document.cookie)">`.
- File **HTML** hiển nhiên thực thi mọi đoạn JavaScript bên trong.
- Nếu trình duyệt mở trực tiếp một presigned URL trả `Content-Type: image/svg+xml` (hoặc `text/html`) với `Content-Disposition: inline` trong tab mới, đoạn mã độc sẽ chạy ngay dưới **origin của storage server** (`http://localhost:9000` hoặc `https://files.example.com`) — đây là lỗ hổng **Stored XSS**. Kẻ tấn công có thể gửi link xem trước cho nạn nhân để giả mạo giao diện, đánh cắp dữ liệu trên origin đó hoặc nhảy sang các lỗ hổng khác nếu storage dùng chung domain với app.

**Phòng thủ 2 lớp trong code (`apps/w-file-management/src/domain/file.ts`):**

1. **Chặn ngay lúc khởi động service (`limits()`):** `FILE_INLINE_MIME_TYPES` bắt buộc là tập con của `FILE_ALLOWED_MIME_TYPES`, và **bất kỳ loại nào khớp `/(svg|html)/i` đều làm service fail-fast không khởi động được**!
2. **Hạ cấp âm thầm lúc chạy (`disposition()`):** kể cả khi client gửi `?disposition=inline` cho file `.pdf` hay `.txt`, server **không** báo lỗi mà âm thầm chuyển header thành `attachment; filename*=UTF-8''...` (và UI ở `TaskAttachments.tsx` chỉ hiện nút xem trước khi `limits?.inlineMimeTypes.includes(item.mimeType)`).

```ts
export function disposition(p: Limits, f: StoredFile, mode: string) {
  return mode === 'inline' && p.inlineMimeTypes.includes(f.mimeType)
    ? 'inline'
    : "attachment; filename*=UTF-8''" +
        encodeURIComponent(f.originalName).replace(
          /['()*]/g,
          (c) => '%' + c.charCodeAt(0).toString(16),
        );
}
```

### Quy tắc tên file dùng chung (1–255 byte UTF-8) và chuẩn RFC 5987 (`filename*`)

Tên file gốc do người dùng đặt chứa rất nhiều rủi ro: ký tự xuống dòng `\r\n` (header injection), byte NUL `\0`, ký tự điều khiển Unicode đảo chiều chữ (BIDI override giả mạo đuôi `.exe` thành `.txt`), đường dẫn `../../etc/passwd`, hoặc dấu ngoặc kép `"` phá vỡ cú pháp `Content-Disposition`.

Sau vòng review đối kháng, cả **3 tầng** (`apps/api-gateway/specs/identity/openapi.yml:1994`, `apps/w-resource-management/src/presentation/tcp/dto/task-attachment.dto.ts:18` `IsValidFileName`, và `apps/w-file-management/src/domain/file.ts:103`) áp dụng **cùng một quy tắc thống nhất**:

```ts
// apps/w-file-management/src/domain/file.ts
export function filename(name: string) {
  const clean = typeof name === 'string' && name.trim();
  if (
    !clean ||
    /[\p{C}\\/]/u.test(name) ||
    clean === '.' ||
    clean === '..' ||
    Buffer.byteLength(clean) > 255
  )
    throw new FileError('VALIDATION_ERROR');
  return clean;
}
```

Điểm quan trọng của quy tắc thống nhất này:
- **Không âm thầm cắt sửa đường dẫn (no rewriting):** nếu chuỗi chứa `/` hoặc `\` hoặc ký tự điều khiển (`/\p{C}/u`) → **từ chối thẳng (`400 VALIDATION_ERROR`)** ở cả OpenAPI, DTO của `w-rm` và domain của `w-file-management`.
- **Trim khoảng trắng đầu/cuối**, từ chối chuỗi rỗng, `.` và `..` (nhưng tên `'...'` hợp lệ).
- **Giới hạn `1..255` byte UTF-8 (`Buffer.byteLength(clean, 'utf8')`):** vì ký tự tiếng Việt có dấu chiếm 2–3 byte trong UTF-8, đếm theo `.length` (UTF-16) như trước đây có thể cho lọt chuỗi vượt 255 byte ở Gateway/DTO rồi bị `w-file-management` từ chối. Nay cả `w-rm` lẫn `w-file-management` đều kiểm tra `Buffer.byteLength`! (Ví dụ trong `files.spec.ts`: `'é'.repeat(127) + 'a'` = 255 byte hợp lệ, `'é'.repeat(128)` = 256 byte bị chặn.)
- Khi xuất ra `Content-Disposition`, `disposition()` dùng chuẩn **RFC 5987** (`filename*=UTF-8''...`) kết hợp `encodeURIComponent` (và encode thêm `'`, `(`, `)`, `*`), giúp trình duyệt hiển thị đúng tên file tiếng Việt có dấu (như `Báo cáo quý 4.pdf`) khi tải về an toàn.

**Bẫy phỏng vấn:** "Thẻ `<img src="evil.svg">` vẫn an toàn mà, sao phải cấm SVG?". Đúng là trình duyệt hiện đại **không** chạy `<script>` bên trong SVG khi nhúng qua thẻ `<img>`, nhưng chỉ cần kẻ tấn công gửi thẳng presigned URL đó (mở trực tiếp trong tab hoặc qua `<iframe>`/`<object>`) với `Content-Disposition: inline`, script bên trong SVG **vẫn thực thi bình thường**. Do đó không bao giờ cho phép `inline` đối với SVG trên presigned URL.

**Tự trả lời:** Vì sao cả OpenAPI, `w-resource-management` và `w-file-management` đều phải đo độ dài tên file bằng **UTF-8 bytes** (`Buffer.byteLength`) thay vì `string.length`, và vì sao dự án chọn từ chối tên file chứa `/ \ \p{C}` thay vì tự cắt bỏ?

## 6. Thiết kế service dùng lại được (Cách 1): w-file-management chỉ nhận RPC

Khi thiết kế service file dùng chung cho nhiều nghiệp vụ (hôm nay là đính kèm task, ngày mai là avatar user, tài liệu project...), có ba hướng kiến trúc. Dự án chọn **Cách 1** (FM-D1, FM-D3, FM-D5).

### Cách 1: Service file chỉ nhận RPC nội bộ, service sở hữu tự kiểm quyền

- **`w-file-management` KHÔNG mở bất kỳ route HTTP nào trên `api-gateway`**. Nó chỉ mở **6 `@MessagePattern`** qua TCP RPC (đăng ký vào `service-discovery`, cổng HTTP health `9014`, TCP mặc định `4014`): `file.limits`, `file.prepare_upload`, `file.confirm_upload`, `file.list`, `file.download_url`, `file.delete`.
- **Service sở hữu (`w-resource-management`)** giữ 5 route HTTP qua OpenAPI (`POST /tasks/{taskId}/attachments`, `.../confirm`, `GET ...`, `GET .../url`, `DELETE ...`), tự kiểm tra toàn bộ **quyền nghiệp vụ** rồi mới ủy quyền thao tác sang `w-file-management` qua `DiscoveredFileStorageClient` (`ServiceRpcClient`).

#### Phân chia ranh giới trách nhiệm

| Lớp / Service | Trách nhiệm | Ví dụ cụ thể trong code |
|---|---|---|
| **Service sở hữu (`w-resource-management`)** | Kiểm tra ngữ cảnh & quyền nghiệp vụ (FM-D9) | `loadTask` (thấy project → đọc/tải); `requireActive` + `requireTaskEditor` (prepare/confirm); `canManageProject` hoặc người upload còn quyền sửa task (`delete`). Gửi `{ ownerType: 'task', ownerId: task.id }`. |
| **Adapter (`DiscoveredFileStorageClient`)** | Gọi RPC qua discovery & chuyển tiếp lỗi | Lỗi nghiệp vụ từ `w-file-management` (`ServiceRpcRemoteError`, VD `422 FILE_TOO_LARGE`, `409 FILE_UPLOAD_MISSING`, `409 FILE_OWNER_DELETED`, `410 FILE_UPLOAD_EXPIRED`) được giữ nguyên status/code ra HTTP; lỗi mạng/mất service đổi thành `503 SERVICE_UNAVAILABLE`. |
| **Service dùng chung (`w-file-management`)** | Vòng đời object, ký URL, giới hạn kỹ thuật & cô lập theo owner | Mọi truy vấn theo `fileId` (`FileRepository.get`) luôn kèm `{ ownerType, ownerId, _id: id }`, đồng bộ bằng khóa `file_owners`. |

#### `file.limits` & UI đọc giới hạn từ API

Ban đầu UI `TaskAttachments.tsx` tự hardcode số `26214400` và danh sách 15 MIME type. Sau Revision 2:
- `w-file-management` mở RPC **`file.limits`** trả `{ maxSizeBytes, maxFilesPerOwner, allowedMimeTypes, inlineMimeTypes }` lấy trực tiếp từ env đã validate.
- `GET /tasks/{taskId}/attachments` (`TaskAttachmentHandler.list`) gọi song song `Promise.all([files.list(...), files.limits()])` và trả về `{ items, limits }`.
- `TaskAttachments.tsx` dùng hoàn toàn `limits` nhận từ API để kiểm tra kích thước/MIME trước khi upload, hiển thị giới hạn số lượng/dung lượng, và quyết định file nào được hiện nút xem trước (`limits?.inlineMimeTypes.includes(item.mimeType)`). Sửa biến môi trường ở backend là UI tự cập nhật theo mà không cần sửa code frontend!

#### Xóa file với `expectedUploadedBy` & idempotent delete

Trước Revision 2, để kiểm tra người upload (`uploadedBy === actor.userId`), `w-resource-management` phải gọi `file.list` trước rồi mới gọi `file.delete` — làm người upload không xóa được file đang `pending` và bị lỗi `404` khi bấm xóa lần thứ hai.

Ở mã nguồn hiện tại (`apps/w-file-management/src/application/files.ts:180-191` & `task-attachment.handler.ts:105-122`):
- `file.delete` nhận thêm tham số tùy chọn **`expectedUploadedBy?: string`**.
- `w-resource-management` **không còn gọi `file.list`** khi xóa: nếu `canManageProject(actor, project)` là `true` thì gọi `file.delete` không truyền `expectedUploadedBy`; ngược lại (task editor) thì kiểm `requireTaskEditor` rồi truyền `expectedUploadedBy: actor.userId`.
- Bên trong `w-file-management`, `Files.delete` giữ khóa `withOwner`, tìm bản ghi `f` (kể cả đang `pending`, `ready`, hay đã `deleted`), nếu `expectedUploadedBy !== undefined && expectedUploadedBy !== f.uploadedBy` thì trả `404 FILE_NOT_FOUND` (giấu thông tin), ngược lại gọi `repo.remove(owner, fileId)` và trả về `null` (`204`).
- Nhờ vậy cả **uploader lẫn manager đều xóa được file `pending` và `ready`**, và gọi xóa lặp lại đều **idempotent (`204`)** suốt thời gian bản ghi `deleted` còn nằm trong DB (trước khi job cleanup xóa hẳn).

#### Chống IDOR & giữ chỗ `ownerType = "uploads"`

Nhờ `FileRepository.get(owner, id)` luôn lọc `{ ownerType, ownerId, _id: id }`, mọi `fileId` của task khác nhận **`404 FILE_NOT_FOUND`**. Ngoài ra, `validOwnerType` (`domain/file.ts:29-32`) khớp `^[a-z][a-z0-9-]{0,39}$` và **cấm riêng giá trị `'uploads'`** (`value !== 'uploads'`), vì tiền tố `uploads/` đã được dành riêng cho staging key và gắn luật tự xóa sau 1 ngày (ILM).

### Không có file `purposes` — giới hạn toàn cục từ biến môi trường (`FM-D5`)

Dự án **không dùng file `purposes.json`** (và cũng gỡ bỏ mount `./config` khỏi container `w-file-management` với `volumes: []`). Toàn bộ giới hạn kỹ thuật đọc từ **6 biến môi trường** (fail-fast lúc khởi động trong `limits()`):

| Biến môi trường | Giá trị dev (`w-file-management.env`) | Ý nghĩa |
|---|---|---|
| `FILE_BUCKET` | `pm-files` | Tên bucket dùng chung trong hệ thống |
| `FILE_MAX_SIZE_BYTES` | `26214400` (25 MB) | Kích thước tối đa một file |
| `FILE_MAX_FILES_PER_OWNER` | `50` | Số file (`ready` + `pending` còn hạn) tối đa mỗi `ownerType + ownerId` |
| `FILE_ALLOWED_MIME_TYPES` | 15 MIME (png, jpeg, gif, webp, pdf, doc/docx, xls/xlsx, ppt/pptx, txt, csv, zip) | Allowlist MIME được phép upload |
| `FILE_INLINE_MIME_TYPES` | `image/png,image/jpeg,image/gif,image/webp` | Tập con của allowed; **cấm** mọi giá trị chứa `svg` hoặc `html` |
| `FILE_OWNER_DELETED_EVENTS` | `task.deleted=task:taskId` | Danh sách `<eventType>=<ownerType>:<idField>` để lắng nghe xóa mềm |

Khi dự án thêm tính năng **avatar người dùng** hoặc **tài liệu dự án**, consumer mới chỉ cần truyền `ownerType` riêng (ví dụ `"user-avatar"`), **không cần sửa code hay thêm file config trong `w-file-management`**. Muốn siết chặt hơn (ví dụ avatar tối đa 2 MB), service sở hữu tự kiểm tra trước khi gọi RPC.

### So sánh 3 phương án thiết kế service file

| Phương án | Cách hoạt động | Ưu điểm | Nhược điểm | Khi nào chọn |
|---|---|---|---|---|
| **Cách 1: Service file chỉ nhận RPC (dự án chọn)** | Service sở hữu mở route HTTP, kiểm quyền, gọi RPC sang file service lấy URL ký sẵn | Tách bạch quyền nghiệp vụ sạch sẽ; không tạo phụ thuộc vòng tròn giữa file service và các service khác; ít thành phần cần vận hành | Các metadata API nhỏ phải qua thêm 1 chặng RPC từ service sở hữu sang file service (byte file vẫn đi thẳng MinIO) | Microservices nội bộ có số lượng consumer vừa phải, ưu tiên đơn giản và tách domain rõ |
| **Cách 2: File service tự mở route HTTP & gọi ngược về service sở hữu hỏi quyền** | Client gọi thẳng `POST /files/prepare` ở file service; file service tra `ownerType` rồi gọi HTTP/RPC hỏi lại `w-rm` xem actor có quyền không | Không phải định nghĩa route HTTP đính kèm lặp lại ở từng service sở hữu | Tạo coupling ngược & nguy cơ phụ thuộc vòng tròn; file service phải biết đường gọi mọi owner service | Khi có rất nhiều loại `ownerType` giống hệt nhau về UI/API và có một AuthZ gateway chung |
| **Cách 3: Signed Grant Token (Capability JWT)** | Service sở hữu kiểm quyền rồi cấp cho client một token ngắn hạn chứa `{ ownerType, ownerId, actions, exp }` có chữ ký; client mang token gọi thẳng HTTP của file service | Không cần gọi ngược kiểm quyền lúc runtime, vừa giảm được hop proxy vừa tách được service file thành một HTTP microservice độc lập | Phải quản lý cặp khóa ký/xác thực riêng, xoay khóa và chuẩn hóa schema grant token giữa nhiều team | Hệ thống quy mô lớn có đội Platform Media/Files tách riêng phục vụ hàng chục team sản phẩm |

**Tự trả lời:** Vì sao `validOwnerType` phải cấm riêng giá trị `"uploads"`, và `expectedUploadedBy` giúp `TaskAttachmentHandler.delete()` bỏ được bước nào?

## 7. Nhất quán, khóa file_owners, các race condition & dọn rác tự động

Trong hệ thống này, **metadata nằm ở MongoDB (`files`, `file_owners`)** còn **binary object nằm ở MinIO**. Đó là **hai hệ thống độc lập, không có distributed transaction chung** (tương tự bài toán dual-write ở `#outbox` và `#saga`). Đồng thời, giữa nhiều request đồng thời trên cùng một task (`prepare`, `confirm`, `delete`, `task.deleted`, `cleanup`) có thể đan xen gây sai dữ liệu nếu không tuần tự hóa đúng.

### Khóa & tombstone `file_owners` và quy tắc **Read-A-Write-B**

Dưới **Snapshot Isolation** của MongoDB multi-document transaction, hai transaction chạy song song nếu đọc từ tập hợp A (ví dụ đếm ở `files`, hoặc kiểm `deletedAt`) rồi ghi vào các document khác nhau ở tập hợp B (chèn 2 `fileId` khác nhau, hoặc transaction 1 ghi `files` còn transaction 2 cũng cập nhật trạng thái khác) **sẽ KHÔNG tự động gây xung đột (`WriteConflict`)** — đây là hiện tượng kinh điển gọi là **Write Skew (quy tắc Read-A-Write-B)**.

Để tuần tự hóa mọi thao tác thay đổi trên cùng một chủ sở hữu (`ownerType + ownerId`), dự án tạo collection **`file_owners`**:

```text
file_owners: { _id: "${ownerType}:${ownerId}", ownerType, ownerId, deletedAt: Date | null, lockSeq: number }
```

**Cơ chế trong `FileRepository.withOwner` (`apps/w-file-management/src/infrastructure/file.repository.ts:31-53`):**

```ts
async withOwner<T>(owner: Owner, work: () => Promise<T>) {
  return this.uow.run(async () => {
    const _id = owner.ownerType + ':' + owner.ownerId;
    try {
      await this.owners.updateOne(
        { _id, deletedAt: null },
        { $setOnInsert: { ...owner, deletedAt: null }, $inc: { lockSeq: 1 } },
        { upsert: true, session: this.uow.currentSession() },
      );
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const existing = await this.owners.findOne({ _id });
        if (existing?.deletedAt) throw new FileError('FILE_OWNER_DELETED');
        // Hai prepare đầu tiên của cùng owner cùng upsert lúc chưa có doc -> gán label để UoW retry
        (error as { addErrorLabel: (label: string) => void }).addErrorLabel(
          'TransientTransactionError',
        );
      }
      throw error;
    }
    return work();
  });
}
```

- Mọi thao tác **`prepare`**, **`confirm`**, **`delete` (cá nhân)**, và **`remove(owner)` (khi nhận event `task.deleted`)** đều **cùng ghi (`$inc: { lockSeq: 1 }`) lên đúng một document `file_owners` của owner đó** trong MongoDB transaction.
- Hai transaction đồng thời ghi vào cùng một document `file_owners` buộc MongoDB ném **`WriteConflict` (`TransientTransactionError`)** cho bên thua; `UnitOfWork.run()` bắt lỗi đó và **tự động retry** tuần tự sau khi bên kia commit xong!
- Khi `task.deleted` tới, `FileRepository.remove(owner)` (trong cùng transaction của `event_inbox`) upsert `file_owners` với `$set: { deletedAt }` và `$inc: { lockSeq: 1 }`. Từ thời điểm đó, `file_owners` mang **tombstone (`deletedAt !== null`)** — mọi `prepare` hay `confirm` đến trễ sẽ đụng điều kiện `{ _id, deletedAt: null }` và văng **`409 FILE_OWNER_DELETED`** (với `11000` được kiểm chứng rõ!).

### 4 race condition phát hiện qua review đối kháng & cách sửa

Đây là phần cực kỳ đắt giá khi kể trong phỏng vấn — cho thấy cách tìm lỗi đan xen (interleaving) và chứng minh bằng test:

| # | Race condition (mức độ) | Chuyện gì xảy ra nếu không sửa | Cách dự án sửa trong mã nguồn |
|---|---|---|---|
| 1 | **POST Policy Replay sau confirm / cleanup** (High) | Kẻ giữ POST policy cũ trong hạn 300s gửi POST lại → ghi đè nội dung file đã duyệt hoặc tái tạo orphan object tại final key sau khi xóa | Ký POST policy vào **staging key `uploads/<fileId>`**, `confirm` copy sang final key bằng **`setMatchETag`**, download chỉ đọc final key, MinIO chạy rule **ILM 1 ngày** cho `uploads/` |
| 2 | **`task.deleted` chạy đua với `prepare` / `confirm`** (High) | `w-rm` vừa kiểm thấy task còn active, ngay sau đó task bị xóa và event `task.deleted` chạy xong trước khi `w-file-management` kịp lưu `pending` → file lọt qua event xóa và `confirm` thành `ready` trên task đã xóa | Tất cả (`prepare`, `confirm`, `task.deleted`) cùng ghi vào document **`file_owners`** (`lockSeq` + tombstone `deletedAt`). Nếu `task.deleted` thắng, `prepare`/`confirm` đụng `deletedAt !== null` và nhận `409 FILE_OWNER_DELETED` |
| 3 | **Quota 50 file khi upload đồng thời** (Low) | Kiểm tra trước khi chèn dễ lọt thành 51 file; chèn trước rồi đếm lại có thể làm cả 2 request tranh slot thứ 50 cùng bị từ chối oan | Nhờ **`withOwner`** tuần tự hóa transaction, `reserve()` đếm `countDocuments(active, { limit: max, session }) >= max` **trước** `insertOne(..., { session })` → số đếm chính xác tuyệt đối, không lọt 51 và không từ chối oan cả hai |
| 4 | **Individual `delete` + `cleanup` chạy đua với `confirm` đang copy** (High) | `confirm` đã copy xong final key nhưng chưa kịp commit DB; lúc đó individual `delete` (nếu không lấy khóa `file_owners`) xóa mềm bản ghi `pending` → `cleanup` xóa final key chưa tồn tại và purge luôn metadata → `confirm` fail/retry mất dấu, để lại **final key mồ côi vĩnh viễn** nằm ngoài `uploads/` | Bọc **`Files.delete`** trong **`repo.withOwner`** để tuần tự hóa với `confirm`, đồng thời dùng **`discardUncommitted`** khóa lại `withOwner` & re-read DB trước khi xóa bù final key (đã test bằng barrier hook + 10 vòng đồng thời trong `files.integration.spec.ts`) |

### Xử lý xóa task bằng Event + Inbox (`task.deleted`)

Khi một task bị xóa, `w-resource-management` phát event `task.deleted` lên RabbitMQ exchange `pm.events`.
- **Hạ tầng RabbitMQ (`docker/rabbitmq-init.mjs`):** queue `w-file-management` được bind với routing key `task.deleted`.
- **Consumer (`Messages.event` trong `controllers.ts`):** dùng decorator `@ConsumedAnyEvent()` của `EventConsumeModule`. Khi event tới, hạ tầng mở transaction của `UnitOfWork`, lưu `eventId` vào collection **`event_inbox`** (chặn at-least-once duplicate) và trong cùng transaction đó gọi `repo.remove({ ownerType, ownerId })` đặt tombstone `file_owners.deletedAt` rồi chuyển toàn bộ file chưa xóa (`pending` và `ready`) sang `deleted`.

### Dọn rác vật lý định kỳ (`file.cleanup`)

Job `file-cleanup` (`fm-cleanup-job.json`) được `w-job-scheduler` lập lịch chạy lúc **02:00 sáng hàng ngày (`0 2 * * *`, múi giờ `Asia/Ho_Chi_Minh`)**, đẩy command `file.cleanup` vào queue `w-file-management`.

```ts
async cleanup() {
  const cutoff = new Date(Date.now() - 3600000); // giữ thêm 1 giờ ân hạn sau khi hết hạn upload
  for (;;) {
    const batch = await this.repo.batch(cutoff);   // tối đa 100 bản ghi/lượt: 'deleted' hoặc 'pending' quá hạn > 1h
    if (!batch.length) return;
    for (const f of batch) {
      await this.objects.remove(f);                // BƯỚC 1: xóa CẢ staging (uploads/) và final key TRƯỚC
      await this.repo.purge(f.fileId);             // BƯỚC 2: xóa hẳn document trong MongoDB SAU
    }
  }
}
```

**Vì sao bắt buộc gọi `objects.remove(f)` TRƯỚC rồi mới `repo.purge(f.fileId)` SAU?**
Nếu xóa MongoDB trước mà container crash trước khi kịp xóa trên MinIO, bạn mất vĩnh viễn `objectKey` trong DB và tạo orphan object không bao giờ dọn được. Ngược lại, gọi `objects.remove(f)` trước (xóa cả `uploads/<fileId>` lẫn `${ownerType}/${ownerId}/${fileId}` — trong S3/MinIO xóa key không tồn tại vẫn thành công idempotent), rồi mới gọi `repo.purge(f.fileId)` (kèm điều kiện bảo vệ `status: { $ne: 'ready' }`). Nếu crash giữa chừng, lần cleanup sau quét lại chính bản ghi DB đó và hoàn tất sạch sẽ.

**Bẫy phỏng vấn:** "Tôi dùng MongoDB multi-document transaction rồi thì có cần document khóa `file_owners` nữa không?". **Cần!** Vì MongoDB dùng Snapshot Isolation: đọc `countDocuments` ở `files` rồi chèn `fileId` mới không tạo xung đột với transaction khác cũng làm tương tự (**Read-A-Write-B**). Phải cùng ghi (`$inc: { lockSeq: 1 }`) lên một document chung (`file_owners`) mới ép được `WriteConflict` để tuần tự hóa.

**Tự trả lời:** Hãy vẽ trên giấy trình tự đan xen của Race #4 (giữa `confirm`, `delete` và `cleanup`) và giải thích vì sao chỉ cần thêm `withOwner` vào `Files.delete` cộng thêm `discardUncommitted` là chặn được final orphan object.

## 8. Checklist bảo mật lưu trữ file

Tải file do người dùng gửi lên luôn là một trong những bề mặt tấn công nguy hiểm nhất của ứng dụng web. Dưới đây là 11 điểm kiểm soát trong thiết kế hiện tại:

| # | Hạng mục bảo mật | Cách dự án áp dụng / xử lý thực tế |
|---|---|---|
| 1 | **Private bucket** | `minio-init` trong `docker-compose.yml` chạy `mc anonymous set none "local/pm-files"`. Tuyệt đối không mở public read hay cho phép liệt kê bucket. |
| 2 | **Cô lập credential** | `MINIO_ACCESS_KEY` và `MINIO_SECRET_KEY` **chỉ tồn tại** trong `docker/env/w-file-management.env`. Trình duyệt, `api-gateway`, và `w-resource-management` không biết khóa MinIO. |
| 3 | **Tài khoản MinIO tối thiểu quyền (Least Privilege)** | `minio-init` không đưa `MINIO_ROOT_USER` cho app, mà tạo riêng user `pm-files` gắn policy `pm-files-rw`: chỉ cho `ListBucket`, `GetBucketLocation` trên đúng bucket `pm-files` và `GetObject`, `PutObject`, `DeleteObject` trên `arn:aws:s3:::pm-files/*`. |
| 4 | **Staging key + ETag-conditional copy** | POST policy chỉ ghi vào `uploads/<fileId>`; `confirm` kiểm tra `statObject` và copy sang final key với `setMatchETag(stat.etag)`. Chặn hoàn toàn việc replay POST policy để tráo byte sau khi confirm hoặc tạo rác ở final key sau khi xóa. |
| 5 | **Server tự sinh `objectKey` & giữ chỗ `uploads`** | `objectKey = ${ownerType}/${ownerId}/${fileId}` (UUIDv4), không bao giờ dùng tên file user làm đường dẫn; `validOwnerType` từ chối `'uploads'` để không ai ghi đè vào vùng staging. |
| 6 | **Quy tắc tên file thống nhất & kiểm size/MIME 3 tầng** | Tên file bị từ chối ở cả OpenAPI, `w-rm` và `w-file-management` nếu chứa `/ \ \p{C}`, `.`, `..` hoặc vượt 255 byte UTF-8. Size và MIME được kiểm ở `prepare` → MinIO POST policy (`content-length-range` + `eq $Content-Type`) → `confirm` (`statObject` + ETag copy). |
| 7 | **Khóa phạm vi sở hữu & `expectedUploadedBy` (Anti-IDOR)** | Mọi RPC đều lọc theo `ownerType + ownerId + fileId`, và xóa cá nhân kiểm `expectedUploadedBy` ngay trong `w-file-management`. Lệch owner hoặc người upload → `404 FILE_NOT_FOUND`. |
| 8 | **CORS siết theo origin & gỡ volume `./config`** | `MINIO_API_CORS_ALLOW_ORIGIN=http://localhost:3002` trên `minio`; container `w-file-management` đặt `volumes: []` để không lộ file config dùng chung của các service khác. |
| 9 | **Giới hạn thời gian sống & rủi ro lộ URL** | Upload `300s`, Download `60s`. Vì Presigned URL là một **bearer token** (ai nhặt được URL còn hạn đều dùng được, không hỏi lại JWT), phải dùng **HTTPS** ở production, không lưu cache URL ở `localStorage`/CDN dùng chung, và không ghi nguyên văn query string có `X-Amz-Signature` vào access log dài hạn. |
| 10 | **Giới hạn của kiểm tra MIME (MIME spoofing)** | `file.type` do trình duyệt đoán theo đuôi file, còn `Content-Type` cũng do người gửi tự khai báo: kẻ xấu vẫn có thể đổi tên file `.exe` hay script thành `anh.png` và khai `image/png`. Phòng vệ hiện tại: luôn trả về `attachment` trừ 4 loại ảnh raster, chặn `svg`/`html` lúc startup và runtime; nếu cần chống polyglot sâu hơn có thể đọc **magic bytes** header nhị phân hoặc serve storage trên domain riêng biệt + `X-Content-Type-Options: nosniff`. |
| 11 | **Quét virus / mã độc (ClamAV) — đang hoãn** | Dự án **chưa cài quét virus** ở giai đoạn này (đã ghi rõ trong phạm vi thiết kế). Lý do thực tế: chạy ClamAV daemon tốn thêm ~1–2 GB RAM cho bộ signature, và cần luồng cách ly bất đồng bộ (Quarantine → quét xong mới promote sang `ready`), làm tăng độ trễ UX. |

**Bẫy phỏng vấn:** "MinIO POST Policy đã kiểm tra `eq $Content-Type image/png` rồi, vậy chắc chắn file đó là ảnh PNG thật đúng không?". **Không!** Điều kiện `eq $Content-Type` chỉ kiểm tra chuỗi metadata `Content-Type` mà client gửi lên trong form field, nó **không mở ruột binary** của file để xem magic bytes có đúng header PNG (`89 50 4E 47`) hay không. Vì thế không bao giờ dùng kết quả này làm căn cứ duy nhất để cho phép thực thi hay render HTML/SVG.

**Tự trả lời:** Vì sao nếu mở khóa `MINIO_PUBLIC_URL` qua một domain riêng (ví dụ `files.example.com`) tách biệt với domain app (`app.example.com`) lại quan trọng hơn việc gắn chung path `/storage` trên cùng origin?

## 9. Vận hành: MinIO Console, Readiness, ILM, Index, Endpoint & Docker Image

### Cổng dịch vụ, Console và Readiness Check

- **MinIO (`docker-compose.yml`):**
  - Cổng `:9000` phục vụ S3 API và endpoint kiểm sống `/minio/health/live`.
  - Cổng `:9001` là **MinIO Web Console** (`--console-address :9001`), giúp dev mở trình duyệt xem bucket `pm-files`, kiểm tra cả tiền tố `uploads/` lẫn final key, dung lượng, IAM policy `pm-files-rw` và rule ILM.
- **`w-file-management`:**
  - Giao tiếp RPC trên cổng TCP `:4014`.
  - Health endpoint HTTP trên cổng `:9014` (`/health/ready` trong `app.module.ts`) kiểm tra đủ **3 thành phần phụ thuộc**:
    1. **MongoDB** (`createDatabaseIndicator`),
    2. **MinIO** (`objects.ready(rules.bucket)` gọi `this.storage.bucketExists(bucket)` với timeout mặc định 2 giây của thư viện health),
    3. **RabbitMQ** (`rabbit.isReady`).
  - `volumes: []` trong `docker-compose.yml`: service chỉ đọc giới hạn từ env, không mount `./config`.

### Luật vòng đời 1 ngày trên `uploads/` (`mc ilm import`)

Trong `docker-compose.yml` (dòng 286), container `minio-init` cài đặt luật tự động xóa cho tiền tố staging:

```sh
echo '{"Rules":[{"ID":"expire-staged-uploads","Status":"Enabled","Filter":{"Prefix":"uploads/"},"Expiration":{"Days":1}}]}' | mc ilm import "local/$$MINIO_BUCKET"
```

**Lưu ý vận hành cực kỳ quan trọng về `mc ilm import`:**
- Lệnh `mc ilm import` sẽ **thay thế toàn bộ (replace all)** danh sách lifecycle rule hiện có trên bucket bằng JSON mới nhập vào (khác với thao tác thêm từng rule riêng lẻ).
- Trong dự án này, cách dùng `mc ilm import` là **chấp nhận được vì bucket `pm-files` là bucket dùng riêng (dedicated bucket)** do một mình `w-file-management` quản lý, không chứa rule lưu trữ/retention nào khác cần giữ lại.
- Ngược lại, nếu triển khai trên một bucket dùng chung có sẵn các rule archival/retention của hệ thống khác, chạy `mc ilm import` một rule đơn lẻ sẽ **xóa sạch mọi rule cũ** — cần hết sức cẩn thận khi đưa vào hệ thống production thực tế.

### Index MongoDB qua `index_configs` (IX-D4 / FM-D10)

Service **tuyệt đối không tự tạo index lúc khởi động**. Ba index của collection `files` (database `project-management`) được khai báo trong `fm-index-configs.json`:

| Tên index | Trường | Phục vụ truy vấn nào |
|---|---|---|
| `files_owner_list` | `{ ownerType: 1, ownerId: 1, status: 1, createdAt: -1 }` | `file.list` (lấy file `ready` của 1 owner sắp mới nhất trước) VÀ `reserve` (đếm file active trong transaction) |
| `files_cleanup` | `{ status: 1, uploadExpiresAt: 1 }` | `file.cleanup` quét các bản ghi `pending` quá hạn |
| `files_deleted` | `{ status: 1, deletedAt: 1 }` | `file.cleanup` quét các bản ghi `deleted` |

Collection **`file_owners`** truy vấn trực tiếp theo khóa chính `_id` (`"${ownerType}:${ownerId}"`) nên tận dụng ngay unique `_id` index mặc định của MongoDB, không cần thêm index phụ.

### Metrics và Observability

Service cấu hình OpenTelemetry qua `OTEL_SERVICE_NAME=w-file-management` và `JsonLogger` chuẩn hóa log. Trong `Messages.cleanup` (`controllers.ts`) đã gắn counter **`pm_file_cleanup_runs_total`** để đếm số lần job dọn rác chạy thành công. Khi vận hành production, nên theo dõi thêm:
- Tỷ lệ `prepare_upload` so với `confirm_upload` và số lượt hết hạn 5 phút.
- Số lần `WriteConflict` / retry của `withOwner` (để phát hiện nếu một owner bị spam upload/delete quá gắt).
- Số lượng bản ghi `pending`/`deleted` bị `file.cleanup` xóa mỗi đêm và dung lượng vùng `uploads/` trước khi ILM dọn.

### Bài toán Public vs Internal Endpoint (`MINIO_PUBLIC_URL` vs `MINIO_ENDPOINT`)

Đây là lỗi kinh điển nhất khi chạy Docker Compose hoặc Kubernetes:

- **Bên trong mạng Docker**, service `w-file-management` gọi tới MinIO qua tên container **`http://minio:9000`** (`MINIO_ENDPOINT`).
- **Bên ngoài trên máy người dùng**, trình duyệt **không phân giải được** hostname `minio`! Trình duyệt phải gọi **`http://localhost:9000`** (`MINIO_PUBLIC_URL`, hoặc `https://files.example.com` ở production).

**Vì sao KHÔNG thể ký bằng `http://minio:9000` rồi dùng `.replace('minio:9000', 'localhost:9000')`?**
`X-Amz-SignedHeaders=host` niêm phong chính xác giá trị header `Host` vào `X-Amz-Signature`. Chữ ký tính cho `Host: minio:9000` khác hoàn toàn chữ ký cho `Host: localhost:9000`. Nếu tự thay đổi chuỗi URL sau khi ký, trình duyệt gửi lên `localhost:9000` sẽ bị MinIO trả về **`403 SignatureDoesNotMatch`**!

**Giải pháp trong code (`apps/w-file-management/src/infrastructure/minio.ts`):** khởi tạo **hai instance `minio.Client` tách biệt**:

```ts
export class MinioObjects implements Objects {
  private signer = client(process.env.MINIO_PUBLIC_URL!); // Chỉ dùng để ký offline cho trình duyệt
  private storage = client(process.env.MINIO_ENDPOINT!);  // Chỉ dùng gọi bucketExists/stat/copy/remove nội bộ
```

### Vì sao phải đặt cố định `MINIO_REGION=us-east-1`?

Nếu khởi tạo `new Minio.Client(...)` mà **bỏ trống `region`**, thư viện JS sẽ âm thầm gọi mạng **`GET /<bucket>?location` (`GetBucketLocation`)** tới `endPoint` trước khi ký! Với `this.signer` trỏ vào `http://localhost:9000` bên trong container `w-file-management`, lời gọi này sẽ sập với lỗi `ECONNREFUSED` vì không có MinIO nào lắng nghe trên `localhost:9000` của container app. Đặt tường minh `region: process.env.MINIO_REGION || 'us-east-1'` giúp quá trình ký chạy **100% offline**.

### Tình hình Docker Image cộng đồng của MinIO & `mc` đi kèm

- Công ty MinIO Inc. đã chuyển trọng tâm sang sản phẩm thương mại (AIStor) và **ngừng phát hành đều đặn các Docker image cộng đồng chính thức mới trên Docker Hub/Quay** như trước đây.
- Vì vậy, trong `docker-compose.yml`, dự án dùng anchor `x-minio-image: &minio-image ${MINIO_IMAGE:-pgsty/minio:RELEASE.2026-08-04T00-00-00Z}` (có thể ghi đè qua biến môi trường **`MINIO_IMAGE`**).
- Cả service `minio` lẫn job khởi tạo **`minio-init`** đều dùng chung image `*minio-image`, bởi vì công cụ dòng lệnh **`mc` đã được đóng gói sẵn bên trong `pgsty/minio` — không có image `pgsty/mc` riêng**.
- Nhờ giao tiếp hoàn toàn qua chuẩn **S3 API**, nếu sau này chuyển sang AWS S3, Cloudflare R2 hay SeaweedFS/Garage, bạn chỉ cần thay endpoint/credential chứ không phải viết lại kiến trúc.

**Tự trả lời:** Vì sao chạy `mc ilm import` lại an toàn với bucket `pm-files` của dự án nhưng có thể gây sự cố nghiêm trọng nếu áp dụng nguyên văn lên một bucket dùng chung?

## 10. Bức tranh thực tế trong ngành: Cloud, Self-host, CDN & Multipart

### So sánh các nền tảng Object Storage phổ biến

*(Lưu ý: giá cước và hạn mức cụ thể của các hãng cloud thay đổi theo thời gian, cần kiểm tra tài liệu nhà cung cấp trước khi chốt hạ tầng thực tế.)*

| Nền tảng | Nhóm | Chuẩn API & Cấp quyền tạm | Điểm nổi bật & khi nào chọn |
|---|---|---|---|
| **AWS S3** | Cloud managed | S3 API gốc; **Presigned URL (SigV4)** | Chuẩn vàng của ngành: độ bền 11 số 9, nhiều Storage Class (Standard → Glacier), Lifecycle Policy, EventBridge. Điểm trừ chính: phí **data egress** (tải dữ liệu ra internet) khá đắt nếu lưu lượng lớn. |
| **Cloudflare R2** | Cloud managed | S3-compatible; **Presigned URL (SigV4)** | Nổi bật với **miễn phí egress**, tích hợp sẵn mạng edge của Cloudflare Workers/CDN. Phù hợp lưu media, file đính kèm đọc tải nhiều mà không sợ hóa đơn băng thông. |
| **Google Cloud Storage (GCS)** | Cloud managed | Hỗ trợ XML S3 interop & JSON API riêng; **V4 Signed URLs** | Khái niệm ký V4 tương đồng S3 (dùng HMAC key hoặc Service Account RSA/IAM SignBlob API). Tích hợp sâu hệ sinh thái GCP/BigQuery/Cloud CDN. |
| **Azure Blob Storage** | Cloud managed | REST API riêng (không dùng S3 native); **SAS Token** (Shared Access Signature) | Dùng **SAS Token** (User Delegation SAS, Service SAS, Account SAS) gắn vào query string để ủy quyền theo container/blob và khoảng thời gian. |
| **MinIO** | Self-hosted | S3 API; **Presigned URL / POST Policy** | Viết bằng Go, hiệu năng cao, API tương thích S3 rất tốt để dev local và self-host. Cần lưu ý thay đổi về giấy phép AGPLv3 và việc ngừng cập nhật community Docker image chính thức. |
| **SeaweedFS** | Self-hosted | Filer HTTP + **S3 API gateway** | Viết bằng Go (Apache-2.0), lấy cảm hứng từ kiến trúc Facebook Haystack; xử lý cực tốt hàng tỷ file nhỏ với độ trễ O(1) seek đĩa. |
| **Ceph RGW (RADOS Gateway)** | Self-hosted | S3 & Swift API | Viết bằng C++, chạy trên cụm lưu trữ phân tán Ceph (hỗ trợ cả Block, File và Object). Rất mạnh ở quy mô lớn enterprise/on-prem nhưng **vận hành phức tạp**, đòi hỏi đội infra có kinh nghiệm. |
| **Garage** | Self-hosted | S3 API | Viết bằng Rust (AGPL-3.0), nhẹ và tối ưu cho cụm self-host nhỏ/vừa phân tán qua nhiều địa điểm (geo-distributed) bằng CRDT, ít tốn tài nguyên hơn Ceph. |

### CDN và khi nào dùng Signed Cookies thay cho Presigned URL

Đặt một lớp **CDN** (CloudFront, Cloudflare) trước Object Storage giúp cache file gần người dùng, giảm tải cho storage và tiết kiệm chi phí egress. Nhưng với file **private**, Presigned URL có hai nhược điểm:
1. Mỗi request sinh ra một chữ ký query string khác nhau nên CDN khó cache dùng chung cho nhiều người có cùng quyền.
2. Nếu một trang web hiển thị 50 ảnh trong một album riêng tư, hoặc phát **video HLS/DASH** gồm 500 đoạn nhỏ `.ts`/`.m4s`, việc phải gọi API để ký 500 URL riêng lẻ là bất khả thi.

Lúc này người ta dùng **Signed Cookies** (ví dụ CloudFront Signed Cookies): backend kiểm tra quyền 1 lần rồi set cookie đã ký cho phép truy cập cả tiền tố đường dẫn `/projects/123/video/*` trong thời hạn nhất định. Trình duyệt tự gửi cookie kèm mọi request con, giữ nguyên URL sạch để CDN cache hiệu quả. Ngược lại, với việc **download 1 file lẻ** hoặc **upload từng file** như trong dự án này, Presigned URL đơn giản và an toàn hơn (mỗi URL chỉ mở khóa đúng 1 file).

### Upload file lớn & mạng chập chờn: S3 Multipart Upload vs `tus`

Presigned POST Policy / PUT thông thường chỉ gửi 1 HTTP request duy nhất (tối đa 5 GiB trên S3): nếu upload file 2 GB tới 90% bị rớt mạng 4G, người dùng phải upload lại từ 0%. Khi đó có hai hướng chuẩn:

1. **S3 Multipart Upload (cho phép tới 5 TiB):**
   - Quy trình: Server gọi `CreateMultipartUpload` lấy `uploadId` → chia file thành nhiều phần (**mỗi phần từ 5 MiB đến 5 GiB**, trừ phần cuối được phép nhỏ hơn) → server ký danh sách Presigned `PUT` URL cho từng part (`UploadPart`) → client upload song song nhiều part và chỉ retry những part bị rớt → cuối cùng gọi `CompleteMultipartUpload` kèm `ETag` của từng part để S3 ghép thành 1 object hoàn chỉnh.
   - **Bẫy tốn tiền thật:** nếu user upload dở 10 part rồi tắt trình duyệt, các part rác không hiển thị như object bình thường nhưng **vẫn bị tính tiền lưu trữ hàng tháng**! Bắt buộc phải cấu hình S3 Lifecycle Rule **`AbortIncompleteMultipartUpload`** (ví dụ tự động hủy sau 1–7 ngày).
2. **Giao thức `tus` (Resumable Upload Protocol):**
   - Giao thức mở dựa trên HTTP (`POST` tạo phiên upload → `PATCH` gửi từng chunk kèm header `Upload-Offset` → nếu rớt mạng gửi `HEAD` hỏi server đã nhận tới byte thứ bao nhiêu để nối tiếp chính xác từ byte đó).
   - Rất mạnh cho app di động mạng yếu (được dùng bởi Cloudflare Stream, Supabase Storage, `tusd`, thư viện UI Uppy). Điểm đánh đổi là cần vận hành một server/proxy `tus` đứng trước Object Storage (chuyển tiếp dữ liệu sang S3 Multipart ở phía sau) thay vì trình duyệt bắn thẳng lên S3 như Presigned POST.

**Tự trả lời:** Nếu dự án sau này mở rộng cho upload video cuộc họp nặng 3 GB trên mạng 4G chập chờn, bạn giữ nguyên Presigned POST Policy hiện tại được không? Nếu đổi thì chọn hướng nào?

## 11. Cách nói khi phỏng vấn

### Khung trả lời 90 giây: *"Thiết kế hệ thống upload/download file trong microservices (và Presigned URL hoạt động thế nào)?"*

1. **Vấn đề (15 giây):** Nếu đẩy file qua API Gateway và các service nội bộ, bạn vướng giới hạn body của gateway (`1 MB` ở dự án này), tốn RAM nhân theo từng tầng, làm nghẽn RPC và rất khó scale. Do đó cần tách Control Plane và Data Plane.
2. **Kiến trúc & Presigned URL (20 giây):** Toàn bộ byte file đi thẳng giữa trình duyệt và Object Storage (MinIO/S3). Service file dùng chung (`w-file-management`) chỉ nhận TCP RPC (Cách 1), giữ `SecretKey` để tính chữ ký **SigV4 offline bằng HMAC-SHA256** sau khi owner service (`w-resource-management`) kiểm quyền — không tốn lời gọi mạng nào tới storage lúc ký.
3. **Luồng 3 bước với Staging Key (25 giây):** Dùng luồng `Prepare → Direct POST tới staging → Confirm`. `Prepare` ký **Presigned POST Policy** vào tiền tố tạm **`uploads/<fileId>`** (chặn replay ghi đè final key sau confirm/delete), nhớ xếp `fields` trước `file` cuối cùng. `Confirm` khóa `file_owners`, đọc lại DB, kiểm `statObject` rồi thực hiện **ETag-conditional copy (`setMatchETag`)** sang final key, commit `ready`, và xóa staging **sau khi commit** (`afterCommit`).
4. **Nhất quán & Bảo mật (20 giây):** Vì MongoDB Snapshot Isolation không chặn Write Skew (**Read-A-Write-B**), mọi thao tác (`prepare`, `confirm`, `delete`, `task.deleted`) cùng ghi vào document `file_owners` để ép `WriteConflict` tuần tự hóa, chặn race quota, race xóa task và race cleanup/confirm. Bucket private, chỉ cho `inline` 4 loại ảnh raster (cấm SVG/HTML), đồng nhất quy tắc tên file 255 byte UTF-8, `file.limits` cấp cho UI, và cleanup xóa cả staging + final key trước khi purge DB.
5. **Mở rộng thực tế (10 giây):** Khi file lớn hàng trăm MB/GB có thể nâng cấp lên S3 Multipart Upload (kèm `AbortIncompleteMultipartUpload`) hoặc `tus`, và thêm quét malware qua quarantine bucket nếu bảo mật yêu cầu.

### Bảng các lỗi thiết kế thường gặp khi đi làm & phỏng vấn

| Lỗi hay mắc | Hậu quả | Cách làm đúng |
|---|---|---|
| Đẩy file qua `api-gateway` rồi RPC sang service | Tốn RAM, nghẽn TCP, chạm body limit `1 MB` và timeout | Tách Control/Data plane bằng Presigned URL |
| Ký Presigned POST Policy thẳng vào final key | Ai giữ policy replay được tới khi hết hạn 300s để tráo byte sau confirm hoặc tạo orphan sau delete | Ký vào staging `uploads/<fileId>`, confirm copy bằng `setMatchETag`, bật ILM 1 ngày cho `uploads/` |
| Xóa staging object trước khi transaction DB commit | Transaction retry khi `WriteConflict` mất staging object, bắt client upload lại | Chỉ xóa staging trong `afterCommit` |
| Dùng MongoDB transaction mà không có lock document chung | Lỗi Write Skew (**Read-A-Write-B**) giữa `prepare`, `confirm`, `delete` và `task.deleted` | Dùng collection `file_owners` (`$inc: { lockSeq: 1 }`) để ép `WriteConflict` tuần tự hóa |
| Đặt `file` lên trước `fields` trong `FormData` | MinIO/S3 ngừng đọc policy trước khi thấy chữ ký → lỗi upload | Luôn append toàn bộ `fields` trước, `file` ở cuối cùng |
| Cho mở `inline` cả SVG hoặc HTML | Stored XSS ngay trên origin của storage | Chỉ `inline` cho ảnh raster; còn lại ép `attachment` + validate lúc startup |
| Ký URL bằng `minio:9000` rồi replace chuỗi sang `localhost:9000` | Header `Host` đổi làm hỏng chữ ký SigV4 → `403 SignatureDoesNotMatch` | Dùng 2 client tách riêng (`MINIO_PUBLIC_URL` để ký, `MINIO_ENDPOINT` để thao tác) + cố định `MINIO_REGION` |
| Purge metadata trong MongoDB trước khi xóa object trên MinIO | Crash giữa chừng tạo orphan object vĩnh viễn không ai tìm ra | Luôn xóa cả staging + final key trên MinIO **trước**, purge DB **sau** |

### Mẫu kể dự án theo khung STAR

**Mẫu trả lời:**
- **Situation / Task:** Khi xây dựng tính năng đính kèm file cho task (25 MB/file, 50 file/task) trên kiến trúc microservices có `api-gateway` giới hạn body 1 MB và nhiều service giao tiếp TCP RPC, cần một giải pháp upload/tải an toàn, dùng lại được cho nhiều loại đối tượng và chịu được các tương tác đồng thời.
- **Action:** Tách `w-file-management` thành service RPC dùng chung (Cách 1) với 6 pattern (gồm `file.limits` để UI không hardcode và `file.delete` hỗ trợ `expectedUploadedBy` idempotent), giới hạn cấu hình qua env và cô lập quyền ở `w-resource-management`. Thiết kế luồng upload 3 bước ký POST policy vào **staging key `uploads/<fileId>`** kết hợp **ETag-conditional copy** sang final key khi `confirm` để chống replay policy; đồng thời dùng collection khóa & tombstone **`file_owners`** ép `WriteConflict` dưới MongoDB transaction nhằm tuần tự hóa `prepare`, `confirm`, `delete` và sự kiện `task.deleted`, kèm xóa bù có re-check (`discardUncommitted`), `afterCommit` xóa staging, rule ILM 1 ngày cho `uploads/`, MinIO readiness probe, và `file.cleanup` dọn cả staging + final key trước khi purge DB.
- **Result:** Loại bỏ hoàn toàn file byte khỏi API Gateway và RPC; qua 3 vòng kiểm thử đối kháng, hệ thống xử lý sạch các kịch bản POST replay, race giữa xóa task/xóa file với upload/confirm đang chạy và vượt đầy đủ bộ unit, integration test (kèm barrier giả lập race) và E2E.

### Câu hỏi nên hỏi lại người phỏng vấn

- *"Hệ thống bên anh/chị có dùng staging prefix + copy khi confirm để chặn replay POST policy không, hay dùng cơ chế nào kiểm toàn vẹn nội dung sau khi upload?"*
- *"Khi nhiều thao tác trên cùng một thực thể chạm vào cả database lẫn S3, team mình giải quyết xung đột giữa xóa cha/xóa file với request upload đang dở bằng lock ở DB hay theo hướng eventual cleanup?"*

**Tài liệu nên đọc thêm:** AWS S3 Docs (*Authenticating Requests: Using Query Parameters — SigV4*, *Browser-Based Uploads Using POST*), RFC 5987 (*Character Set and Language Encoding for Header Field Parameters*), OWASP *File Upload Cheat Sheet*, Martin Kleppmann *Designing Data-Intensive Applications* (chương Snapshot Isolation & Write Skew), và đặc tả *tus resumable upload protocol* (`tus.io`).

## Từ điển nhanh

| Thuật ngữ | Nghĩa |
|---|---|
| Object Storage | Kho lưu trữ dữ liệu nhị phân phẳng theo cặp bucket + object key qua HTTP API, thay vì cây thư mục POSIX |
| Bucket | Thùng chứa cấp cao nhất chứa các object và gắn chính sách quyền (ví dụ `pm-files`) |
| Object Key | Chuỗi định danh duy nhất của một object trong bucket (final key `${ownerType}/${ownerId}/${fileId}`, staging `uploads/${fileId}`) |
| `xl.meta` | File định dạng lưu trữ nội bộ của MinIO (chứa metadata, erasure coding, inline small data) — không đọc trực tiếp ngoài đĩa |
| Presigned URL | URL chứa chữ ký HMAC-SHA256 và thời hạn dùng tạm để client truy cập trực tiếp Object Storage không cần credential |
| SigV4 | Chuẩn chữ ký AWS Signature Version 4 dùng dẫn xuất khóa 4 tầng và `CanonicalRequest` để ký/xác minh offline |
| Presigned POST Policy | Cơ chế upload qua `POST multipart/form-data` kèm JSON policy đã ký để storage tự ép điều kiện kích thước và `Content-Type` |
| `content-length-range` | Điều kiện trong POST Policy chặn payload nhỏ hơn min hoặc lớn hơn max ngay tại storage server |
| Staging Key (`uploads/<fileId>`) | Key tạm nơi POST policy ghi vào; tránh replay policy làm hỏng final key hoặc tạo orphan sau khi xóa |
| ETag-conditional Copy | Server-side `copyObject` kèm `setMatchETag(stat.etag)` để chắc chắn bản sao sang final key khớp đúng bản đã kiểm tra |
| Control Plane / Data Plane | Tách luồng điều phối/kiểm quyền/ký (nhẹ, qua API/RPC) khỏi luồng truyền byte file trực tiếp lên storage |
| Prepare–Upload–Confirm | Quy trình upload 3 bước qua staging key, ETag copy và `file_owners` lock trước khi công bố file `ready` |
| `file_owners` (Lock & Tombstone) | Collection giữ `_id = ${ownerType}:${ownerId}`, `lockSeq` và `deletedAt` để tuần tự hóa thao tác trên cùng owner |
| Read-A-Write-B / `WriteConflict` | Quy tắc tránh Write Skew dưới Snapshot Isolation: mọi transaction cùng ghi một doc chung để ép xung đột và retry tuần tự |
| `Content-Disposition` | Header điều khiển trình duyệt lưu file về máy (`attachment`) hay mở hiển thị trực tiếp (`inline`) |
| RFC 5987 (`filename*`) | Chuẩn mã hóa tên file UTF-8 trong `Content-Disposition` (`filename*=UTF-8''...`) giữ nguyên dấu tiếng Việt an toàn |
| Stored XSS (SVG/HTML) | Lỗi bảo mật khi cho mở `inline` file SVG/HTML, khiến script nhúng bên trong chạy trên origin của storage |
| IDOR | Lỗ hổng truy cập chéo đối tượng bằng cách đoán/đổi ID; chặn bằng khớp `ownerType + ownerId + fileId` và `expectedUploadedBy` |
| Orphan Object | Object nằm trên MinIO không còn bản ghi `ready` tương ứng trong DB (do upload dở, replay policy, hoặc lỗi đồng bộ) |
| Soft Delete / Hard Delete | Đánh dấu `status = 'deleted'` nhanh trong DB trước, sau đó job cleanup xóa staging + final key rồi mới purge DB |
| ILM Lifecycle Rule (`mc ilm import`) | Luật tự xóa theo tiền tố `uploads/` sau 1 ngày trên bucket riêng của MinIO (thay thế toàn bộ rule hiện có của bucket) |
| `MINIO_PUBLIC_URL` vs `MINIO_ENDPOINT` | Tách địa chỉ public cho trình duyệt ký SigV4 đúng `Host` và địa chỉ nội bộ cho service gọi `bucketExists`/`stat`/`copy`/`remove` |
| Signed Cookies | Cookie đã ký cho phép truy cập cả một nhóm path trên CDN (video HLS, album ảnh) mà không cần ký từng URL |
| S3 Multipart Upload | Cơ chế chia file lớn thành nhiều part (≥ 5 MiB) tải song song rồi ghép lại; cần rule `AbortIncompleteMultipartUpload` |
| `tus` protocol | Giao thức HTTP chuẩn mở cho phép upload tiếp tục đúng từ offset bị ngắt trên mạng chập chờn |
| SAS Token | Shared Access Signature — cơ chế cấp quyền truy cập tạm thời đặc trưng của Azure Blob Storage |
| `file.limits` | RPC trả giới hạn env (`maxSizeBytes`, `maxFilesPerOwner`, `allowedMimeTypes`, `inlineMimeTypes`) cho UI dùng động không hardcode |
