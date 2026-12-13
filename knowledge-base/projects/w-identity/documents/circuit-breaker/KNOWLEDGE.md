# Circuit Breaker — bảo vệ hệ thống trước lỗi dây chuyền

Sổ tay về **Circuit Breaker** để học hệ thống và ôn phỏng vấn: vì sao chỉ có timeout và retry vẫn làm sập dây chuyền, ba trạng thái Closed / Open / Half-Open, cách đếm và phân loại lỗi, so sánh và ghép cùng các pattern resilience khác, vị trí đặt breaker, cách vận hành/kiểm thử, hệ sinh thái công cụ thực tế, và **cài đặt thật đang chạy trong `api-gateway`** của dự án này.

Học theo thứ tự 0–10. Mỗi ngày đọc hai chủ đề, tự nói lại trong 60–90 giây rồi luyện câu hỏi tương ứng. Trạng thái 📖 là kiến thức tổng quát/hệ sinh thái; bài 7 gắn nhãn ✅ vì mô tả đúng mã nguồn đã triển khai trong `apps/api-gateway`.

## Bảng tiến độ

| # | Chủ đề | Nhóm | Trạng thái |
|---|---|---|---|
| 0 | Circuit Breaker trong 60 giây | Nền tảng | 📖 |
| 1 | Lỗi dây chuyền, timeout và vì sao retry làm nặng hơn | Nền tảng | 📖 |
| 2 | Ba trạng thái và cơ chế đếm lỗi | Cơ chế cốt lõi | 📖 |
| 3 | Phân loại lỗi: lỗi nào tính vào breaker, lỗi nào không | Cơ chế cốt lõi | 📖 |
| 4 | So sánh với các pattern resilience và thứ tự phối hợp | Kiến trúc | 📖 |
| 5 | Fail-fast, Fallback và Idempotency với Retry | Kiến trúc | 📖 |
| 6 | Đặt breaker ở đâu, phạm vi và lưu trạng thái | Kiến trúc | 📖 |
| 7 | Thực tế trong dự án: Circuit Breaker ở api-gateway | Triển khai dự án | ✅ (đã triển khai ở api-gateway) |
| 8 | Công cụ thực tế trong ngành | Hệ sinh thái | 📖 |
| 9 | Vận hành: metrics, alert, tuning, testing và sai lầm phổ biến | Vận hành | 📖 |
| 10 | Cách nói khi phỏng vấn | Thực hành | 📖 |

## 0. Circuit Breaker trong 60 giây

**Circuit Breaker** (cầu dao ngắt mạch) là một proxy hoặc wrapper nằm trước lời gọi sang service/tài nguyên phụ thuộc (downstream). Nó đếm các lỗi hạ tầng; khi lỗi vượt ngưỡng, cầu dao **ngắt mạch (Open)** để các request tiếp theo **thất bại tức thì (fail-fast)** thay vì chờ timeout, rồi sau một khoảng hồi phục mới cho **vài request thăm dò (Half-Open)** đi qua để kiểm tra xem downstream đã sống lại chưa.

- **Mục tiêu 1 — Bảo vệ caller (upstream):** không để hàng trăm worker/thread/socket bị kẹt chờ một downstream đang chết.
- **Mục tiêu 2 — Cho downstream thở:** ngừng dội thêm request vào service hoặc DB đang quá tải để nó có cơ hội hồi phục.
- **Đánh đổi:** chấp nhận trả lỗi nhanh (`503` hoặc fallback) trong một cửa sổ ngắn thay vì cố gọi và kéo chết cả cụm.

### Ví dụ đời thường: cầu dao điện trong nhà

Khi máy lạnh bị chập mạch kéo dòng quá tải, cầu dao tự nhảy để cắt điện ngay lập tức. Nếu không có cầu dao, dây dẫn nóng dần rồi cháy cả nhà; nếu không tự thử đóng lại có kiểm soát thì chủ nhà cũng không biết lúc nào sửa xong. Trong phần mềm, cầu dao không chỉ bảo vệ "người gọi" mà còn tránh dội thêm dòng điện vào "thiết bị đang cháy".

### Ví dụ xuyên suốt: `api-gateway` gọi 2 instance `w-identity`

Trong hệ thống này, `api-gateway` định tuyến HTTP xuống các instance (`w-identity-a`, `w-identity-b`) qua TCP RPC. Giả sử `w-identity-a` mất kết nối tới MongoDB nên mọi request tới nó đều timeout 10 giây hoặc trả `500`.

| Trạng thái | Ý nghĩa | Hành vi với `w-identity-a` |
|---|---|---|
| `CLOSED` | Bình thường | Request đi qua `w-identity-a` bình thường; đếm lỗi liên tiếp |
| `OPEN` | Đã ngắt mạch | Bỏ qua `w-identity-a` tức thì trong 30 giây, dồn tải sang `w-identity-b`; nếu cả hai đều mở thì trả `503` ngay |
| `HALF-OPEN` | Thăm dò hồi phục | Hết 30 giây, chỉ cho đúng 1 request thử qua `w-identity-a`; ổn thì `CLOSED`, lỗi thì `OPEN` lại 30 giây |

**Bẫy phỏng vấn:** nói "Circuit Breaker giúp downstream hết lỗi". Sai: breaker không tự sửa DB hay code của downstream; nó chỉ **cô lập vùng hỏng**, bảo vệ caller khỏi treo tài nguyên và giảm tải để downstream tự hồi phục (hoặc chờ người/auto-scaler xử lý).

**Tự trả lời:** giải thích Circuit Breaker trong ba câu cho một bạn frontend chưa làm backend bao giờ.

## 1. Lỗi dây chuyền, timeout và vì sao retry làm nặng hơn

Không hiểu vì sao timeout và retry không đủ thì bạn sẽ không giải thích thuyết phục được tại sao hệ thống cần Circuit Breaker.

### Cascading failure (lỗi dây chuyền) diễn ra thế nào?

Giả sử luồng là `Client → API Gateway → Order Service → Payment Service → Cổng ngân hàng`.

1. Cổng ngân hàng đột ngột chậm từ 80 ms lên 15 giây (hoặc đứt gói tin, không trả `RST`).
2. `Payment Service` giữ thread/event-loop/connection pool chờ cổng ngân hàng.
3. `Order Service` giữ kết nối chờ `Payment Service` → hàng đợi của `Order` đầy.
4. `API Gateway` giữ socket mở chờ `Order` → cạn file descriptor / memory / worker.
5. Người dùng F5 liên tục, kể cả các API khác như "xem trang chủ" đi qua cùng `API Gateway` hay cùng pool kết nối cũng chết theo.

Một điểm chậm ở tầng sâu nhất đã làm **toàn bộ hệ thống sập ngược lên trên** — gọi là **cascading failure**.

### Có Timeout rồi, sao vẫn chết?

Timeout là điều kiện **cần** (không bao giờ gọi mạng mà không có timeout), nhưng **không đủ**:

- Giả sử `api-gateway` nhận **100 request/giây** cho một route đang hỏng, `rpcTimeoutMs = 10_000` (10 giây).
- Lúc nào cũng có `100 × 10 = 1.000` request đang treo đồng thời chờ đủ 10 giây mới chịu chết.
- Caller vẫn tốn 1.000 socket, RAM buffer, context chuyển mạch và đẩy backlog cho downstream suốt 10 giây.
- Trải nghiệm người dùng tệ: ai cũng phải đợi tròn 10 giây rồi mới nhận `504 Gateway Timeout`.

### Vì sao Retry đơn lẻ làm sự cố nặng hơn?

Khi service đang quá tải (CPU 100%, DB hết connection) và bắt đầu timeout hoặc trả `503`, việc client retry ngay lập tức tạo ra hai thảm họa:

| Hiện tượng | Cơ chế | Hệ quả |
|---|---|---|
| **Retry storm / Thundering herd** | 1.000 client đồng loạt fail và thử lại cùng thời điểm (hoặc sau cùng 1 khoảng cố định) | Lưu lượng tăng vọt 2×–5× đúng lúc service yếu nhất, không bao giờ ngóc đầu lên được |
| **Retry amplification** | Gateway retry 3 lần × Service A retry 3 lần × Service B retry 3 lần | 1 request ban đầu biến thành `3 × 3 × 3 = 27` request đánh xuống tầng dưới cùng |

**Cách sửa đúng:** chỉ retry khi đi kèm **exponential backoff + jitter** (trải đều thời gian thử lại), **retry budget** (giới hạn tỉ lệ % lưu lượng được phép retry, thường ~10–20% hoặc tối đa 1–2 lần mỗi hop), và đặt cùng **Circuit Breaker** để ngừng bắn khi downstream đã ngã gục.

**Bẫy phỏng vấn:** "Khi gọi service hay bị timeout, em tăng timeout lên 60 giây và retry 5 lần cho chắc." Đây là công thức tạo cascading failure nhanh nhất: giữ tài nguyên lâu gấp 6 lần và nhân lưu lượng lên gấp 5 lần.

**Tự trả lời:** một hệ thống có 3 tầng microservice, mỗi tầng cấu hình timeout 5s và retry 3 lần. Nếu tầng 3 bị treo, một request từ người dùng có thể sinh ra tối đa bao nhiêu call tới tầng 3 và mất tối đa bao lâu?

## 2. Ba trạng thái và cơ chế đếm lỗi

![Vòng đời ba trạng thái của Circuit Breaker](./circuit-breaker-states.svg)

### Chi tiết từng trạng thái

1. **CLOSED (mạch đóng — hoạt động bình thường):**
   - Mọi request đi qua downstream.
   - Breaker theo dõi kết quả (thành công hay lỗi hạ tầng; ở một số thư viện còn đo cả độ trễ).
   - Nếu vượt ngưỡng thất bại → chuyển sang **OPEN**, ghi mốc thời gian mở mạch (`retryAt = now + openMs`).
2. **OPEN (mạch mở — ngắt mạch, fail-fast):**
   - Mọi request không gọi downstream mà bị từ chối ngay tại breaker (trả `503` hoặc gọi fallback).
   - Khi hết thời gian `openMs`, request đầu tiên đi qua làm mạch chuyển sang **HALF-OPEN** (hoặc chuyển tự động theo timer ở một số cài đặt — chuyển theo request đến gọi là lazy transition, gọn hơn vì không cần timer nền cho hàng trăm breaker).
3. **HALF-OPEN (bán mở — thăm dò hồi phục):**
   - Chỉ cho **số lượng giới hạn** request thăm dò (probe — trong `api-gateway` là đúng **1 request**; Resilience4j mặc định `permittedNumberOfCallsInHalfOpenState = 10` rồi đánh giá tỉ lệ).
   - Các request khác đến trong lúc probe đang chạy **phải bị từ chối ngay**, không được chen vào downstream.
   - Nếu probe thành công → reset bộ đếm lỗi, chuyển về **CLOSED**.
   - Nếu probe thất bại → gia hạn `retryAt = now + openMs`, quay lại **OPEN**.

### Các cách đếm lỗi và điều kiện mở mạch

| Chiến lược | Cách tính | Ưu điểm | Nhược điểm |
|---|---|---|---|
| **Consecutive failures** (lỗi liên tiếp) | N lỗi hạ tầng liên tiếp (VD 5); 1 lần thành công reset về 0 | Code cực gọn, bộ nhớ O(1), phản ứng nhanh khi instance chết hẳn | Nhạy cảm kém với lỗi chập chờn (VD hỏng 50% nhưng cứ 4 lỗi lại lọt 1 request thành công → không mở mạch) |
| **Count-based sliding window** | Tỉ lệ lỗi trên N request gần nhất (VD >50% trong 100 call) | Bắt được lỗi chập chờn (flaky/partial degradation) | Tốn ring buffer N phần tử; traffic thấp thì cửa sổ chứa dữ liệu quá cũ |
| **Time-based sliding window** | Tỉ lệ lỗi trong T giây gần nhất (chia thành các bucket 1s) | Phản ánh đúng sức khỏe hiện tại theo thời gian thực | Phức tạp hơn (quản lý bucket theo giây); vẫn cần ngưỡng tối thiểu |
| **Slow call rate** | % request chậm hơn ngưỡng (VD >2s) vượt mức cho phép | Mở mạch *trước* khi request chạm timeout hoặc nghẽn toàn bộ | Cần chọn ngưỡng chậm sát với SLA từng endpoint |

### Minimum throughput và Half-Open probe limit

- **Minimum throughput (`minimumNumberOfCalls` / `volumeThreshold`):** bắt buộc khi dùng sliding window. Nếu chưa có tham số này, ngay đầu ngày có đúng 1 request gọi vào và bị lỗi mạng → tỉ lệ lỗi = **100%** → mạch mở oan dù chỉ có 1 lỗi! Đặt ngưỡng tối thiểu (ví dụ ít nhất 10 hoặc 20 request trong cửa sổ) đảm bảo mẫu đủ lớn về mặt thống kê. (Với đếm lỗi liên tiếp, chính `failureThreshold` đã đóng vai trò số tối thiểu rồi.)
- **Giới hạn probe ở Half-Open:** nếu downstream vừa khởi động lại sau OOM và đang làm nóng cache/connection pool, thả đồng loạt 500 request/giây ngay khi hết `openMs` sẽ đánh sập nó lần hai. Chỉ cho 1 (hoặc vài) probe đi qua trước khi mở khóa toàn bộ là bắt buộc.

**Bẫy phỏng vấn:** nhầm rằng hết `openMs` là breaker quay thẳng về `CLOSED`. Thiếu bước `HALF-OPEN` sẽ gây thundering herd ngay lập tức khi downstream chưa thực sự khỏe hoặc đang warm-up.

**Tự trả lời:** so sánh đếm 5 lỗi liên tiếp với sliding window 50% trên 20 request gần nhất — trường hợp nào cái trước hơn, trường hợp nào cái sau hơn?

## 3. Phân loại lỗi: lỗi nào tính vào breaker, lỗi nào không

Đây là một trong những điểm dễ cấu hình sai nhất trong thực tế. Nguyên tắc vàng:

> **Circuit Breaker đo sức khỏe hạ tầng của downstream, không đo lỗi dữ liệu hay quyền của người dùng.**

| Nhóm phản hồi | Ví dụ cụ thể | Tính vào breaker? | Vì sao? |
|---|---|---|---|
| **Thành công `2xx`** | `200`, `201`, `204` | **Không** (healthy) | Downstream xử lý tốt, reset chuỗi lỗi liên tiếp |
| **Lỗi nghiệp vụ / client `4xx`** | `400` Bad Request, `401` Unauthorized, `403` Forbidden, `404` Not Found, `409` Conflict, `422` Validation | **Không** (healthy) | Downstream đã nhận request, chạy validate/DB bình thường và trả lỗi đúng hợp đồng. Nó đang rất khỏe! |
| **Timeout** | `RpcTimeoutError` (`504`), connect/read timeout | **Có** (unhealthy) | Downstream bị treo, quá tải hoặc mạng nghẽn |
| **Lỗi kết nối** | `ECONNREFUSED`, `ECONNRESET`, socket đóng giữa chừng (`RpcConnectionError`) | **Có** (unhealthy) | Process downstream chết, crash hoặc đường truyền đứt |
| **Lỗi máy chủ `5xx`** | `500`, `502`, `503`, `504` | **Có** (unhealthy) | DB của downstream mất, bug crash, dependency bên dưới hỏng |
| **Lỗi cấu hình / hợp đồng RPC** | `RpcPatternNotHandledError`, lỗi service ném không đúng chuẩn (`Internal server error` không có `statusCode`) | **Có** (unhealthy) | Instance bị lệch bản deploy hoặc văng unhandled exception |

### Vì sao đếm `4xx` là thảm họa (Self-inflicted DoS)?

Hãy tưởng tượng 1 client viết bug gửi liên tiếp 5 request `GET /users/khong-ton-tai` (`404`) hoặc `POST /tasks` thiếu trường (`400`). Nếu breaker tính `4xx` là lỗi:

1. Breaker mở mạch cho instance (hoặc tệ hơn, cả service).
2. Mọi người dùng hợp lệ khác bỗng nhận `503 SERVICE_UNAVAILABLE` dù server đang chạy bình thường ở 5% CPU.
3. Kẻ xấu cố tình spam request sai token (`401`) hoặc sai validate (`400`) có thể **chủ động làm DoS toàn hệ thống** chỉ bằng vài chục request/giây.

### Hai trường hợp "xám" hay bị hỏi vặn khi phỏng vấn

- **`429 Too Many Requests`:** về kỹ thuật là `4xx`, nhưng mang nghĩa downstream đang quá tải hoặc client chạm quota. Nếu đếm `429` vào breaker dùng chung cho mọi user, một khách hàng vượt quota có thể mở mạch làm tất cả khách hàng khác cũng chết lây; tốt hơn là đọc header `Retry-After` để rate-limit/backoff ở phía gọi, hoặc chỉ cô lập theo tenant.
- **`408 Request Timeout`:** nếu do client gửi body quá chậm thì là lỗi client, không mở mạch cho server; nhưng nếu downstream proxy trả 408 bất thường hàng loạt thì cần xem log cụ thể.

**Bẫy thực tế:** dùng thư viện HTTP client (như `axios` mặc định throw cho mọi status ngoài `2xx`) rồi đưa thẳng vào circuit breaker mà không viết predicate lọc lỗi — toàn bộ `400`/`404` biến thành trigger mở mạch!

**Tự trả lời:** nếu service `w-identity` trả `403 Forbidden` vì user không có quyền, breaker ở `api-gateway` phải coi kết quả đó là `healthy` hay `unhealthy`? Giải thích vì sao.

## 4. So sánh với các pattern resilience và thứ tự phối hợp

Circuit Breaker hiếm khi đứng một mình. Người phỏng vấn senior thường hỏi: "Khác gì Rate Limiting?", "Khác gì Bulkhead?", và "Em ghép chúng theo thứ tự nào?".

### Bảng so sánh 7 cơ chế bảo vệ

| Pattern | Đặt ở đâu | Mục tiêu chính | Kích hoạt khi | Khác gì Circuit Breaker? |
|---|---|---|---|---|
| **Circuit Breaker** | Phía gọi (gateway / client / mesh) | Ngừng gọi downstream đang hỏng, fail-fast & tự thăm dò hồi phục | Lỗi hạ tầng vượt ngưỡng | Phản ứng theo **lỗi từ downstream** và có vòng đời đóng/mở/bán mở |
| **Timeout** | Mọi lời gọi mạng / DB | Giới hạn thời gian chờ tối đa cho một lần gọi | Quá `T` ms chưa có phản hồi | Chỉ chặn độ trễ từng request; không nhớ lịch sử lỗi giữa các request |
| **Retry (backoff + jitter)** | Phía gọi | Vượt qua nhiễu mạng thoáng qua (glitch) | Lỗi tạm thời trên thao tác idempotent | **Thử lại** khi gặp lỗi; Circuit Breaker thì **ngừng thử** khi lỗi kéo dài |
| **Rate Limiting** | Phía nhận (hoặc client tự tiết lưu theo quota) | Giới hạn tần suất để chống lạm dụng, bảo vệ quota / SLA theo user/IP/key | Vượt `N` req / cửa sổ thời gian | Giới hạn **tốc độ đầu vào bất kể server đang khỏe hay yếu**; CB chỉ ngắt khi downstream yếu |
| **Bulkhead** | Phía gọi hoặc bên trong service | Cô lập pool (thread pool / connection pool / semaphore) cho từng dependency | Pool dành riêng cho dependency X đầy | Ngăn dependency A chậm nuốt sạch pool của dependency B ngay từ request đầu, trước cả khi CB kịp mở |
| **Outlier Detection** | Load balancer / Service mesh (Envoy) | Tự động loại tạm một pod/instance bất thường khỏi danh sách cân bằng tải | Pod đó có lỗi/5xx liên tiếp cao hơn cụm | Về bản chất chính là **per-instance Circuit Breaker** ở tầng L4/L7 của load balancer/sidecar |
| **Load Shedding** | Phía nhận (server / gateway) | Chủ động vứt bỏ request độ ưu tiên thấp khi server sắp cạn tài nguyên | CPU / queue depth / độ trễ nội bộ vượt ngưỡng | Server **tự bảo vệ chính mình** bằng cách trả `503` sớm thay vì nhận vào rồi chết tập thể |

### Thứ tự phối hợp: `Timeout → Retry (backoff) → Circuit Breaker → Fallback`

Khi giải thích luồng xử lý một lời gọi từ phía caller, đặt các lớp theo trình tự:

```text
Request
  └─► Fallback (trả 503 + Retry-After, hoặc cache cũ / degraded UI)
        └─► Retry với exponential backoff + jitter (chỉ cho lỗi tạm thời & thao tác an toàn)
              └─► Circuit Breaker (kiểm tra CLOSED / HALF-OPEN; chặn ngay nếu OPEN)
                    └─► Timeout (giới hạn thời gian cho MỖI attempt)
                          └─► Network / Downstream
```

**Vì sao sắp theo chiều bọc này?**

- **Timeout nằm trong cùng (sát mạng):** mỗi lần thử đều bị kẹp thời gian; quá hạn thì biến thành `TimeoutError` để breaker và retry biết mà xử lý. (Ngoài cùng có thể thêm một **overall timeout** cho toàn bộ các lần retry để tổng thời gian không đội lên vô hạn.)
- **Circuit Breaker nằm giữa Retry và Timeout:** nếu attempt 1 hoặc các request song song vừa làm mạch nhảy sang **OPEN**, attempt retry thứ 2 của vòng `Retry` đi qua breaker sẽ bị chặn tức thì thay vì cố đâm đầu vào tường thêm lần nữa. Đồng thời mỗi attempt thất bại đều cộng vào bộ đếm của breaker.
- **Retry nằm ngoài Breaker:** chỉ retry khi thao tác an toàn/idempotent và có backoff + jitter; nếu breaker đã OPEN hoặc ném `SERVICE_UNAVAILABLE`, cấu hình retry nên **dừng ngay** (không retry tiếp lỗi từ chối của chính breaker, hoặc chuyển sang instance khác nếu dùng per-instance breaker như `api-gateway`).
- **Fallback nằm ngoài cùng:** hứng lỗi cuối cùng (kể cả khi mạch OPEN hay hết số lần retry) để trả kết quả xuống cấp có kiểm soát hoặc `503` sạch sẽ cho người dùng.

*(Ghi chú mở rộng cho phỏng vấn: một số kiến trúc cố ý đảo ngược đặt Breaker bọc ngoài toàn bộ vòng Retry khi muốn 1 cụm retry ngắn che giấu nhiễu mạng, chỉ mở mạch nếu cả cụm retry đều fail. Cách đó giảm nhạy cảm với nhiễu lẻ, nhưng dễ che giấu tình trạng downstream đang hấp hối và làm tổng thời gian phản hồi phình to.)*

**Bẫy phỏng vấn:** đặt `Retry` không giới hạn bên trong `Circuit Breaker` (tức retry 5 lần mới báo kết quả cho breaker). Nếu service đang chết, mỗi request kẹt rất lâu trước khi breaker kịp thấy 1 lỗi, và lưu lượng vẫn bị nhân lên gấp 5.

**Tự trả lời:** vì sao nên kết hợp cả **Bulkhead** lẫn **Circuit Breaker** thay vì chỉ dùng một thứ?

## 5. Fail-fast, Fallback và Idempotency với Retry

### Fail-fast đúng chuẩn HTTP (`503 + Retry-After`)

Khi breaker ở trạng thái `OPEN` (hoặc toàn bộ instance đều không sẵn sàng), gateway cần trả lỗi nhanh, rõ ràng và thân thiện với client:

- **Status code:** `503 Service Unavailable` (tạm thời không sẵn sàng — **không** dùng `500` vì `500` hàm ý bug nội bộ, dễ gây hiểu nhầm khi điều tra và làm Prometheus alert sai).
- **Content-Type:** `application/problem+json` theo RFC 9457 (trong dự án dùng `code: "SERVICE_UNAVAILABLE"`).
- **Header `Retry-After`:** số giây ước tính đến thời điểm thử lại sớm nhất (ít nhất `1` giây, làm tròn lên). Client hoặc mobile app biết nên chờ bao lâu thay vì spam ngay lập tức.

### Bốn chiến lược Fallback (và ranh giới bảo mật)

| Chiến lược | Khi nào hợp lý | Ví dụ |
|---|---|---|
| **Dữ liệu cache cũ (Stale cache)** | Dữ liệu đọc chậm thay đổi, chấp nhận lệch nhẹ | Trả bảng giá/danh mục từ Redis kèm cờ `stale: true` |
| **Chức năng xuống cấp (Graceful degradation)** | Thành phần phụ không bắt buộc | Service gợi ý sản phẩm lỗi → ẩn khung "Có thể bạn thích", trang chính vẫn mua hàng bình thường |
| **Fail-fast (`503`)** | Nghiệp vụ cốt lõi, ghi dữ liệu, giao dịch tài chính | Không thể giả vờ "tạo đơn thành công" khi DB hoặc service thanh toán đang mở mạch |
| **Fail-closed (từ chối tuyệt đối)** | **Xác thực & phân quyền (AuthN / AuthZ)** | `w-authorization` không gọi được → trả `503`, **tuyệt đối không** fallback sang "cho phép tạm" |

### Idempotency khi kết hợp Retry / Failover

Khi circuit breaker hoạt động theo từng instance (như `api-gateway`), nếu instance A bị lỗi ở lần thử đầu, có nên tự động chuyển sang instance B không? **Phụ thuộc hoàn toàn vào việc request đã tới tay instance A hay chưa và thao tác có idempotent không:**

1. **Chắc chắn chưa giao gói tin (`delivered === false`, VD `ECONNREFUSED` khi mở kết nối):** instance A chưa hề nhận được request → chuyển sang instance B hoàn toàn an toàn, **kể cả `POST` tạo mới**.
2. **Không chắc chắn (`RpcTimeoutError` hoặc mất kết nối sau khi đã gửi, `delivered === true`):** instance A **có thể đã ghi DB xong** nhưng chết ngay trước khi gửi reply!
   - Nếu thao tác là chỉ đọc hoặc tự nhiên idempotent (`GET`, `authorization.access.resolve`, `PUT` set trạng thái tuyệt đối): thử instance B an toàn.
   - Nếu thao tác ghi không idempotent (`POST /orders`, `POST /payments`): **cấm failover mù** (trừ khi đã có `Idempotency-Key` được service kiểm tra atomically trong DB). Thà trả `504`/`502` và ghi nhận lỗi vào breaker của instance A còn hơn tạo hai đơn hàng hoặc trừ tiền hai lần.

**Bẫy phỏng vấn:** cho rằng "retry / failover ở gateway luôn an toàn miễn là có circuit breaker". Không có idempotency hoặc không phân biệt `delivered === false`, failover sau timeout sẽ nhân đôi dữ liệu ghi trong production.

**Tự trả lời:** khi `api-gateway` gọi `POST /projects` tới `w-resource-management` bị `RpcTimeoutError` sau 10s, gateway có được phép failover sang instance thứ hai không? Vì sao?

## 6. Đặt breaker ở đâu, phạm vi và lưu trạng thái

### Đặt ở đâu: Client library, API Gateway hay Service Mesh?

| Vị trí | Cách triển khai | Ưu điểm | Nhược điểm |
|---|---|---|---|
| **Trong app (Client library)** | Resilience4j, Polly, cockatiel bọc quanh HTTP/RPC client của service gọi | Hiểu sâu ngữ cảnh nghiệp vụ, làm được **fallback thông minh** (stale cache, giá trị mặc định) | Mỗi ngôn ngữ/framework một thư viện; dễ cấu hình lệch giữa các team |
| **API Gateway** | Như `api-gateway` trong dự án: bọc mọi route HTTP → RPC | Bảo vệ tập trung ở biên hệ thống, bảo vệ mọi client (web/mobile), giảm tải đồng bộ xuống các service | Không bảo vệ được lưu lượng **service-to-service** đi thẳng bên trong nếu không đi qua gateway |
| **Service Mesh (Sidecar)** | Envoy / Istio / Linkerd gắn cạnh mỗi pod | Không phụ thuộc ngôn ngữ, cấu hình đồng nhất toàn cụm, không sửa code app | Chỉ làm được fail-fast/eject instance; **không** tự viết fallback nghiệp vụ theo từng domain |

Thực tế các hệ thống lớn hay kết hợp: **Service Mesh** lo outlier detection ở tầng hạ tầng cho mọi giao tiếp nội bộ, **API Gateway** lo bảo vệ biên và `503 + Retry-After`, còn **Client library** chỉ dùng ở nơi cần fallback nghiệp vụ đặc thù.

### Phạm vi của một breaker (Granularity)

- **Per-instance (`instance.id`):** mỗi pod/container một breaker riêng. Một pod bị rò rỉ bộ nhớ hoặc đứt kết nối DB chỉ bị ngắt riêng lẻ; lưu lượng vẫn chảy mượt qua các pod còn khỏe. *(Cách `api-gateway` đang làm.)*
- **Per-service:** mọi instance dùng chung một breaker. Đơn giản khi phía sau chỉ là một VIP/ALB không tách pod, hoặc khi toàn bộ cụm phụ thuộc chung một DB đang chết. Nhược điểm: 1 pod hỏng kéo chết cả các pod khỏe.
- **Per-endpoint / per-operation:** tách endpoint nặng (VD `POST /reports/export`) khỏi endpoint nhẹ (VD `GET /users/me`). Tránh báo cáo nặng làm ngắt mạch luôn chức năng đăng nhập, nhưng tăng số lượng breaker và làm thưa mẫu đếm ở các route ít traffic.

### Lưu trạng thái: In-memory mỗi node vs Shared state (Redis)

- **In-memory per node (mặc định hầu hết hệ thống, gồm `api-gateway`):**
  - Nhanh O(1) (vài nanosecond), không thêm cuộc gọi mạng, không phụ thuộc Redis sống/chết.
  - Đánh đổi: nếu có **K** node `api-gateway` chạy song song sau Load Balancer, mỗi node giữ bộ đếm riêng → cần tối đa khoảng `K × failureThreshold` lỗi mới mở mạch trên mọi node, và khi hết `openMs` có thể có tối đa **K** probe đi qua cùng lúc (mỗi node thử 1 lần).
- **Shared state (Redis / centralized store):**
  - Đồng bộ trạng thái `OPEN` tức thì cho mọi node gateway.
  - Đánh đổi: tốn thêm round-trip Redis cho mọi request bình thường và tạo câu hỏi hóc búa: **"Nếu chính Redis bị chậm hoặc mất kết nối, Circuit Breaker xử lý sao?"** Thường người ta chấp nhận in-memory và giữ `K` hợp lý trừ khi chi phí 1 request lọt qua downstream cực đắt.

**Bẫy phỏng vấn:** đề xuất mặc định "lưu state Circuit Breaker vào Redis để các gateway đồng bộ". Nghe có vẻ hợp lý nhưng lại biến một cơ chế bảo vệ cục bộ tốc độ nanosecond thành phụ thuộc mạng vào Redis trên đường nóng (hot path) của mọi request.

**Tự trả lời:** khi chạy 3 pod `api-gateway` dùng breaker in-memory với ngưỡng 5 lỗi và `openMs = 30s`, điều gì xảy ra nếu `w-identity-a` bắt đầu trả `500` liên tục?

## 7. Thực tế trong dự án: Circuit Breaker ở api-gateway

![Luồng Circuit Breaker trong api-gateway](./gateway-cb-flow.svg)

Phần này mô tả đúng cài đặt đang có trong `apps/api-gateway` (chốt theo thiết kế **CB-D1..CB-D3**).

### Ba quyết định thiết kế (CB-D1..CB-D3)

- **CB-D1:** Triển khai ở **`api-gateway`** trước; giao tiếp RPC trực tiếp giữa các service worker để giai đoạn sau.
- **CB-D2:** Mặc định **5 lỗi hạ tầng liên tiếp** → mở mạch **30 giây (`30_000 ms`)** → chuyển `half-open` cho đúng **1 request thăm dò**.
- **CB-D3:** Tự viết gọn trong nội bộ `api-gateway`, không thêm thư viện ngoài, để khớp trực tiếp với `RoundRobinBalancer`, cơ chế failover (`delivered === false`), `GatewayError` RFC 9457 và OpenTelemetry `meter`.

### Cấu trúc mã nguồn và luồng chạy từng bước

**1. Máy trạng thái & đồng hồ đơn điệu — `apps/api-gateway/src/gateway/circuit-breaker.ts`:**

- `CircuitBreaker` có 3 trạng thái: `stateValues = { closed: 0, 'half-open': 1, open: 2 }`.
- Dùng **đồng hồ đơn điệu (`performance.now()`)** mặc định thay vì `Date.now()` (tiêm hàm `now` trong test), nên **miễn nhiễm với lệch giờ hệ thống / NTP jump** (nếu giờ hệ thống bị lùi, breaker không bị kẹt ở `OPEN` mãi).
- Chống stale callback bằng biến **`generation` + `settled`**: mỗi lần chuyển trạng thái (`change()`), `generation++`. Một request chậm từ trước lúc mở mạch khi về muộn sẽ thấy `generation !== this.generation` nên bị bỏ qua hoàn toàn, không làm đổi trạng thái mới.
- Tính `retryMs`: `0` khi `closed`; `1_000` khi đang có probe chạy trong `half-open`; `Math.max(0, retryAt - now())` khi `open`. Hàm `retryAfterSeconds(retryMs)` quy đổi ra chuỗi giây làm tròn lên và luôn tối thiểu `'1'`, đồng thời an toàn nếu nhận `Infinity`/`NaN`.

```ts
// apps/api-gateway/src/gateway/circuit-breaker.ts
acquire(): ((healthy: boolean) => void) | undefined {
  if (this.state === 'half-open') return undefined;
  if (this.state === 'open') {
    if (this.retryMs > 0) return undefined;
    this.change('half-open');
  }
  const generation = this.generation;
  let settled = false;
  return (healthy) => {
    if (settled || generation !== this.generation) return;
    settled = true;
    if (healthy) {
      this.failures = 0;
      if (this.state === 'half-open') { this.retryAt = 0; this.change('closed'); }
    } else if (this.state === 'half-open' || ++this.failures >= this.config.failureThreshold) {
      this.retryAt = this.now() + this.config.openMs;
      this.change('open');
    }
  };
}
```

**2. Quản lý vòng đời theo Discovery — `CircuitRegistry` & `bootstrap.ts`:**

- Key của `Map` là **`instance.id`**. Nếu `instance.id` bị tái sử dụng cho service hoặc `host:port` khác (`endpoint`), `CircuitRegistry.get()` tạo breaker mới thay vì kế thừa lịch sử cũ.
- `bootstrap.ts` gắn `discovery.onChange(() => circuits.retainInstances(discovery.instanceIds()))` (và gọi ngay sau `discovery.start()`): khi instance biến khỏi Service Registry, breaker tương ứng bị xóa khỏi RAM (tránh memory leak khi scale up/down pod), đồng thời lưu `activeIds` để các request đang chạy dở trên snapshot cũ không tái tạo breaker mồ côi vào map.

**3. Tích hợp vào Data Plane & giải phóng probe trong `finally` — `gateway-handler.ts`:**

- `sendWithFailover()` lấy danh sách đã xoay vòng từ `RoundRobinBalancer.order(pattern, instances)`.
- Với mỗi `instance`: gọi `breaker.acquire()`. Nếu trả `undefined` (đang `OPEN` hoặc đang có probe ở `HALF-OPEN`), cập nhật `retryMs = Math.min(retryMs, breaker.retryMs)` rồi chuyển qua instance kế.
- Gọi `transport.send()` bọc trong `try / catch / finally` và luôn gọi **`finish(healthy)` trong `finally`**: đảm bảo kể cả khi `parsePermissions()` hay bất kỳ exception bất ngờ nào ném lỗi, probe `half-open` vẫn được kết thúc sạch sẽ, **không bao giờ kẹt vĩnh viễn ở `half-open`**.
- **Phân loại lỗi trong `catch`:** `RpcRemoteError` hợp lệ (`asRemoteError(error.payload)`) có `statusCode < 500` (tức `4xx` nghiệp vụ) → `healthy = true`; mọi `RpcTimeoutError`, `RpcConnectionError`, `RpcPatternNotHandledError`, `RpcRemoteError` `5xx` hoặc payload sai hợp đồng → `healthy = false`.
- **Failover:** chỉ thử instance tiếp theo khi lỗi là `RpcConnectionError` với `delivered === false` (tối đa `maxAttempts`, mặc định 3).
- **Khi mọi instance đều bị breaker từ chối:** tăng `circuits.recordRejected(service)` và ném `GatewayError(503, 'SERVICE_UNAVAILABLE', 'All service instances are temporarily unavailable', { 'retry-after': retryAfterSeconds(retryMs) })` (trả `application/problem+json`, không hề gọi `transport.send()`).

```ts
// apps/api-gateway/src/gateway/gateway-handler.ts (rút gọn từ sendWithFailover)
let healthy = false;
try {
  const result = await this.options.transport.send(instance, pattern, payload, this.options.rpcTimeoutMs);
  healthy = true;
  return result;
} catch (error) {
  const remote = error instanceof RpcRemoteError ? asRemoteError(error.payload) : undefined;
  healthy = remote !== undefined && remote.statusCode < 500;
  if (!(error instanceof RpcConnectionError) || error.delivered) throw error;
  failed.push(instance.id);
  lastError = error;
  if (failed.length >= this.options.maxAttempts) break;
} finally {
  finish(healthy);
}
```

**4. Đường phân quyền `authorization.access.resolve` cũng đi qua cùng `CircuitRegistry`:**

- `bootstrap.ts` truyền **cùng một `CircuitRegistry`** cho cả `GatewayHandler` và `RpcPermissionResolver` (`apps/api-gateway/src/gateway/auth/permission-resolver.ts`).
- Khi Redis cache miss (hoặc không bật `REDIS_URI`), `RpcPermissionResolver.resolveAccess()` gọi `authorization.access.resolve` qua từng instance đã qua `RoundRobinBalancer` và `circuits.get(instance)`, cũng chốt `finish?.(healthy)` trong `finally`. Vì đọc quyền là thao tác chỉ đọc, nó thử sang instance kế tới `maxAttempts`; nếu mọi instance của `w-authorization` đều mở mạch, nó ném `503 SERVICE_UNAVAILABLE` + `Retry-After` (và `GatewayHandler.authorize()` giữ nguyên `GatewayError` này — **fail-closed** đúng nguyên tắc bảo mật).

**5. Cấu hình môi trường (`config.ts` & `docker/env/api-gateway.env`):**

| Biến môi trường | Mặc định | Giới hạn hợp lệ (`ConfigError` fail-fast) | Ý nghĩa |
|---|---|---|---|
| `GATEWAY_CB_FAILURE_THRESHOLD` | `5` | Số nguyên `1 .. 100` | Số lỗi hạ tầng liên tiếp để mở mạch |
| `GATEWAY_CB_OPEN_MS` | `30000` (30s) | Số nguyên `1_000 .. 600_000` (1s – 10 phút) | Thời gian giữ trạng thái `OPEN` |

**6. Quan sát & Grafana (`circuit-breaker.ts` + `docker/observability/grafana/dashboards/service-overview.json`):**

- OpenTelemetry meter `'api-gateway'` phát 3 metric (nhãn sạch, **không** chứa `userId` hay `requestId`):
  - `pm_circuit_state{service, instance}` (ObservableGauge: `0` closed, `1` half-open, `2` open).
  - `pm_circuit_transitions_total{service, to}` (Counter mỗi lần chuyển trạng thái).
  - `pm_circuit_rejected_total{service}` (Counter số lần toàn bộ instance đều mở nên bị gateway chặn nhanh `503`).
- Log JSON mỗi khi chuyển trạng thái: `{"event":"circuit_transition","service":"...","instance":"...","from":"...","to":"..."}`.
- Dashboard Grafana **"Tổng quan service"** có panel #10 *"Gateway circuits (0 closed, 1 half-open, 2 open) and events per second"* vẽ `pm_circuit_state`, `sum by (service, to) (rate(pm_circuit_transitions_total[5m]))`, và `sum by (service) (rate(pm_circuit_rejected_total[5m]))`.

### Giới hạn hiện tại (nói thẳng khi phỏng vấn)

1. **In-memory trên từng instance gateway:** chạy nhiều bản sao `api-gateway` thì mỗi bản sao tự đếm riêng.
2. **Đếm lỗi liên tiếp, chưa có sliding window theo tỉ lệ %:** một request `200` hay `404` xen giữa sẽ reset bộ đếm `failures` về `0`, nên chưa bắt được lỗi chập chờn kiểu hỏng 40–50%.
3. **Chưa có giữa các service worker với nhau:** theo quyết định CB-D1, mới đặt ở `api-gateway` (gồm cả đường `authorization.access.resolve`).

**Tự trả lời:** trong `api-gateway`, vì sao `CircuitBreaker` phải dùng biến `generation` cùng cờ `settled`? Nếu bỏ `generation` đi thì lỗi gì có thể xảy ra?

## 8. Công cụ thực tế trong ngành

Khi đi phỏng vấn, bạn cần biết ngoài đời người ta không tự viết lại mãi — họ dùng công cụ có sẵn ở đúng tầng phù hợp.

| Công cụ | Ngôn ngữ / Lớp | Cơ chế thật sự làm gì | Khi nào chọn |
|---|---|---|---|
| **Netflix Hystrix** | Java (Client lib) | Mở đường cho mô hình CB + thread-pool/semaphore bulkhead; **đã vào maintenance mode từ 2018** | Không dùng cho dự án mới; hiểu lịch sử để đọc hệ thống cũ |
| **Resilience4j** | Java (Client lib) | Gọn, không kéo nhiều phụ thuộc; count & time sliding window, `minimumNumberOfCalls`, slow-call rate; tách module Retry/Bulkhead/RateLimiter/TimeLimiter | Lựa chọn mặc định cho Java/Spring hiện đại |
| **Spring Cloud Circuit Breaker** | Java / Spring (Abstraction) | Cung cấp interface chung `CircuitBreakerFactory`, thường gắn implementation **Resilience4j** bên dưới | Khi muốn tách code nghiệp vụ khỏi API của thư viện cụ thể |
| **Polly** | .NET (Client lib) | Thư viện chuẩn của hệ sinh thái .NET (tích hợp sâu trong `Microsoft.Extensions.Resilience`), ghép pipeline Breaker + Retry + Timeout + Hedging + RateLimiter | Mọi ứng dụng .NET / ASP.NET Core |
| **Alibaba Sentinel** | Java (có bản Go/C++) | Tập trung Flow Control (QPS/concurrency) + Circuit Breaking theo slow-request ratio, error ratio và error count + adaptive load protection | Hệ thống traffic lớn cần kết hợp cả flow control lẫn degrade |
| **sony/gobreaker** | Go (Client lib) | State machine Closed/Open/Half-Open cực gọn; tuỳ biến hàm `ReadyToTrip(counts)`, `MaxRequests` lúc Half-Open | Dịch vụ Go cần circuit breaker thuần nhẹ, dễ kiểm soát |
| **opossum** & **cockatiel** | Node.js / TypeScript | `opossum` chuyên bọc Promise/async với `errorThresholdPercentage`, `volumeThreshold`, `resetTimeout`, hỗ trợ metric Prometheus; `cockatiel` thiết kế theo kiểu Polly cho TS, có sẵn `ConsecutiveBreaker` và `SamplingBreaker` ghép với retry/timeout/bulkhead/fallback | Service Node.js/TS không muốn tự viết tay logic sliding window và fallback |
| **Envoy / Istio** | Service Mesh (Sidecar L4/L7) | **Cực kỳ hay bị nhầm:** mục `circuit_breakers` (Envoy) / `connectionPool` (Istio) là **bulkhead giới hạn kết nối/pending requests/retries**, còn **Outlier Detection** (`consecutive_5xx`, `base_ejection_time`, `max_ejection_percent`) mới là cơ chế ngắt tạm từng pod lỗi (per-instance CB) | Hệ thống Kubernetes đa ngôn ngữ cần cô lập pod hỏng ở tầng mesh |
| **Linkerd** | Service Mesh (Sidecar) | Dùng **failure accrual** (trên HTTP/gRPC route, có từ các bản 2.13+ tùy cấu hình) để tạm đẩy endpoint lỗi liên tiếp ra khỏi load balancer EWMA; cấu hình chi tiết phụ thuộc phiên bản Linkerd | Cần service mesh nhẹ (Rust proxy) với cấu hình tối giản hơn Istio |
| **Kong** & **Apache APISIX** | API Gateway | **Kong** có active/passive health checks trên `Upstream` để loại target hỏng (tương tự outlier detection), còn breaker theo route/fallback thường cần plugin mở rộng hoặc ghép health-check + retry; **Apache APISIX** có sẵn plugin `api-breaker` (đếm status lỗi, `max_breaker_sec`, ngưỡng unhealthy/healthy) cùng upstream health checks | Bảo vệ biên API khi dùng sẵn Kong hoặc APISIX |
| **AWS API Gateway / App Mesh** | Managed Gateway & Mesh | **AWS API Gateway** không có circuit breaker tự động tích hợp sẵn (chủ yếu dùng throttling/rate limit, timeout 29s mặc định với REST/HTTP integration và alarm); **AWS App Mesh** chạy Envoy nên thừa hưởng Envoy Outlier Detection & connection pool (lưu ý AWS hiện định hướng chuyển workload mới sang Amazon VPC Lattice / ECS Service Connect thay vì đầu tư tính năng mới cho App Mesh) | Khi trả lời thiết kế trên AWS: nêu rõ không tự có sẵn ở API Gateway, phải xử lý ở service/ECS Service Connect/mesh hoặc tự bọc phía caller |

*(Ghi chú độ chính xác: thông số chi tiết của từng phiên bản plugin Kong/Linkerd/AWS thay đổi theo bản phát hành; luôn kiểm tra tài liệu chính thức của đúng version dự án đang dùng thay vì đoán mặc định.)*

**Bẫy phỏng vấn:** nói "Em bật `circuit_breakers` trong Envoy là đã có circuit breaker đóng/mở theo 50% lỗi như Hystrix". Trong Envoy, `circuit_breakers` chỉ đặt trần `max_connections` / `max_pending_requests` / `max_requests` (tức bulkhead + load shedding); cơ chế theo dõi `5xx` liên tiếp và ngắt tạm pod lỗi là **`outlier_detection`**.

**Tự trả lời:** trong một cụm Kubernetes có cả service viết bằng Go, Java và Node.js, bạn chọn đặt cơ chế ngắt pod lỗi ở Envoy/Istio Outlier Detection hay viết lại trong từng app? Khi nào vẫn cần thư viện trong app?

## 9. Vận hành: metrics, alert, tuning, testing và sai lầm phổ biến

### 1. Metrics và Logging đúng cách

Ba nhóm số liệu tối thiểu phải có trên dashboard (như `api-gateway` đã làm):

- **Trạng thái hiện tại (`pm_circuit_state`):** biết ngay lúc này instance nào đang `open (2)` hay `half-open (1)`.
- **Tốc độ chuyển trạng thái (`pm_circuit_transitions_total`):** phát hiện hiện tượng **flapping** (đóng → mở → đóng liên tục).
- **Lưu lượng bị chặn nhanh (`pm_circuit_rejected_total`):** đo tác động trực tiếp lên người dùng cuối (`503 SERVICE_UNAVAILABLE`).

**Nguyên tắc nhãn & log:** tuyệt đối **không** gắn `userId` hay `requestId` vào nhãn Prometheus metric (gây cardinality explosion làm sập Prometheus). Chỉ log JSON **khi chuyển trạng thái**, không log mỗi request bị từ chối khi đang `OPEN` (sẽ tạo bão log làm nghẽn ổ đĩa).

### 2. Alerting (cảnh báo không báo giả)

- **Không page (đánh thức) on-call** chỉ vì 1 trong 4 instance vừa chuyển `OPEN` trong 30 giây nếu traffic vẫn sang 3 instance kia bình thường (ghi log/event để theo dõi).
- **Page / Alert mức cao** khi:
  - Toàn bộ instance của một service đều `OPEN` hoặc `rate(pm_circuit_rejected_total[5m]) > 0` kéo dài.
  - Một breaker **flapping** nhiều chu kỳ liên tiếp (dấu hiệu downstream hồi phục nửa vời hoặc `openMs` quá ngắn).

### 3. Tinh chỉnh ngưỡng (Tuning)

- **Đo baseline trước:** xem lưu lượng thật (req/s), độ trễ P95/P99 và tỉ lệ lỗi bình thường của route trong 1–2 tuần trước khi đặt ngưỡng cứng.
- **Đừng đặt `failureThreshold` quá nhỏ:** 1–2 lỗi lẻ do deploy/rolling restart đã ngắt mạch. Ngược lại, quá lớn (VD 100 lỗi với timeout 10s) làm tốn quá nhiều tài nguyên trước khi ngắt.
- **Đừng đặt `openMs` quá ngắn hoặc quá dài:** quá ngắn (2s) không đủ cho pod khởi động lại hay DB hạ tải → flapping; quá dài (10 phút) giữ service ngoài vòng chiến quá lâu dù nó đã hồi phục từ giây thứ 20.
- **Nhớ mối quan hệ `rpcTimeoutMs × failureThreshold`:** nếu timeout 10s và ngưỡng 5 lỗi tuần tự, mất tới **50 giây** mạch mới mở ở một request stream đơn; với tải đồng thời cao thì 5 lỗi timeout chạm ngưỡng ngay sau 10s đầu tiên.

### 4. Kiểm thử Circuit Breaker

| Mức kiểm thử | Cách làm thực tế (đối chiếu `apps/api-gateway`) |
|---|---|
| **Unit test với đồng hồ giả** | Tiêm hàm `now` hoặc `jest.useFakeTimers()` (như `gateway-handler.spec.ts`): kiểm tra 5 lỗi hạ tầng (`RpcTimeoutError`, `RpcConnectionError`, `RpcRemoteError` 500 hoặc payload thô) mới mở; `404` và `200` xen giữa reset bộ đếm; trong 30s trả `503` + `Retry-After` chính xác (`29`, `30`) và **không gọi transport**; hết 30s bắn 2 request đồng thời (`Promise.all`) chỉ đúng **1 probe** đi qua, cái còn lại nhận `503`; probe thành công thì mở lại bình thường. |
| **Integration test qua mạng thật** | Khởi chạy 2 TCP server thật (`circuit-breaker.integration.spec.ts`): làm instance A lỗi liên tiếp → mọi request sau tự chuyển hết sang instance B; tăng đồng hồ giả 30s → A nhận đúng 1 probe hồi phục và quay lại vòng round-robin; cả 2 lỗi → trả `503` ngay tại gateway; xóa A bằng `retainInstances` → dọn sạch breaker cũ. |
| **Chaos / Fault Injection (staging/canary)** | Tiêm độ trễ vượt `rpcTimeoutMs` hoặc trả `503` nhân tạo trên một pod cụ thể để xác nhận dashboard Grafana bật màu, alert bắn đúng và không rò rỉ tài nguyên gateway. |

### 5. Tám sai lầm phổ biến

| Sai lầm | Hậu quả | Cách tránh |
|---|---|---|
| Đếm `4xx` vào breaker | User gửi sai input làm sập mạch cho tất cả mọi người | Chỉ tính timeout, connection, `5xx`, lỗi hợp đồng |
| 1 breaker toàn cục cho mọi service/endpoint | Lỗi một route phụ đánh sập luôn đăng nhập | Tách theo `instance.id` hoặc theo service/endpoint |
| Không giới hạn Half-Open probe | Hết `openMs`, hàng trăm request ập vào làm chết lại pod vừa lên | Giới hạn 1 (hoặc N nhỏ) probe; từ chối request đồng thời |
| Retry không có backoff + không dừng khi mạch OPEN | Tạo retry storm gấp bội lưu lượng lên hệ thống | Exponential backoff + jitter + retry budget + tôn trọng `OPEN` |
| Dùng `Date.now()` tính `retryAt` | Máy đổi giờ NTP lùi lại khiến mạch kẹt `OPEN` hàng giờ | Dùng đồng hồ đơn điệu (`performance.now()` / `process.hrtime`) |
| Quên giải phóng probe khi ném exception (`finally`) | Breaker kẹt vĩnh viễn ở `HALF-OPEN`, chặn toàn bộ request sau đó | Luôn chốt `finish(healthy)` trong khối `finally` |
| Không dọn breaker khi pod scale down / biến mất | Rò rỉ RAM vô hạn theo thời gian khi container đổi IP/ID liên tục | Đồng bộ xóa với Service Discovery (`retainInstances`) |
| Fallback `fail-open` cho xác thực / phân quyền | Lỗi `w-authorization` thành lỗ hổng cho phép mọi user truy cập | Đường auth luôn **fail-closed (`503`)** |

**Bẫy phỏng vấn:** "Em test circuit breaker bằng cách gọi thật và `sleep(30s)` trong unit test." Cách đó làm CI chậm và flaky; luôn thiết kế nhận clock interface (`now: () => number`) để test chạy trong vài mili-giây.

**Tự trả lời:** một service có 2 pod chạy sau `api-gateway`. Hôm qua team bật cảnh báo PageDuty mỗi lần `pm_circuit_state == 2`, kết quả trực đêm bị đánh thức 15 lần dù không có user nào gặp `503`. Bạn sửa rule alert thế nào?

## 10. Cách nói khi phỏng vấn

### Khung trả lời 90 giây cho "Circuit Breaker là gì?"

1. **Vấn đề (15 giây):** Khi một downstream chậm hoặc chết, chỉ có timeout và retry không đủ — worker/socket vẫn bị giữ chờ gây **cascading failure**, còn retry dồn dập tạo **retry storm** làm service đang yếu càng chết nhanh hơn.
2. **Định nghĩa & 3 trạng thái (20 giây):** Circuit Breaker giám sát lỗi hạ tầng ở phía gọi và chạy qua 3 trạng thái: **Closed** (cho đi qua và đếm lỗi), **Open** (ngắt mạch fail-fast trả `503`/fallback, cho downstream thở), và **Half-Open** (hết cooldown chỉ cho số ít probe thử trước khi đóng mạch lại).
3. **Điểm phân biệt Junior và Senior (25 giây):** Chỉ đếm **lỗi hạ tầng** (timeout, connection, 5xx), **tuyệt đối không đếm `4xx` nghiệp vụ** để tránh self-DoS; phân biệt với **Bulkhead** (cô lập pool) và **Rate Limit**; ghép theo thứ tự **Timeout → Retry (backoff + jitter) → Circuit Breaker → Fallback**; chú ý idempotency và half-open probe limit để tránh thundering herd.
4. **Ví dụ thật trong dự án (30 giây):** *"Ở `api-gateway` dự án của em, em cài per-instance circuit breaker theo `instance.id` ở bước load balancing (dùng chung `CircuitRegistry` cho cả route HTTP lẫn RPC phân quyền `authorization.access.resolve`). Ngưỡng mặc định 5 lỗi liên tiếp mở 30 giây, half-open đúng 1 probe giải phóng trong `finally`, dùng đồng hồ đơn điệu `performance.now()`, trả `503` problem+json kèm `Retry-After` và xuất 3 metric OTel lên Grafana. Em cũng nắm rõ giới hạn hiện tại là lưu in-memory theo từng node gateway và đếm lỗi liên tiếp chưa phải sliding window."*

### Các câu hỏi xoáy hay gặp & ý trả lời sắc bén

| Câu hỏi xoáy | Ý trả lời ghi điểm |
|---|---|
| "Vì sao đặt theo `instance.id` thay vì theo `service`?" | Khi có 2+ instance và DB không chết chung, 1 instance lỗi bị cô lập ngay, request chuyển qua instance còn lại mà user không thấy gián đoạn; chỉ khi tất cả đều mở mới trả `503` |
| "Thế khi nào breaker theo `instance.id` vô dụng?" | Khi lỗi nằm ở tài nguyên dùng chung phía sau mọi pod (DB chính chết, chứng chỉ hết hạn) — lúc đó cả 2 instance nhanh chóng mở hết và gateway trả `503` nhanh |
| "Sao không dùng luôn thư viện ngoài trong `api-gateway`?" | Logic state machine cốt lõi ~120 dòng, tích hợp trực tiếp với quy tắc failover `delivered === false` của `TcpTransport`, `RoundRobinBalancer`, `RegistryDiscovery.retainInstances` và OTel `meter` sẵn có; đổi sang sliding window sau này giữ nguyên interface `CircuitRegistry` |
| "Nếu `Half-Open` bị kẹt thì sao?" | Phải bọc lời gọi trong `try / finally` để chắc chắn nhả probe, và dùng biến `generation` để response chậm từ thời trước khi mở mạch không làm hỏng state mới |

### Câu hỏi nên hỏi lại người phỏng vấn

- "Ở hệ thống bên anh/chị, Circuit Breaker đang đặt ở client library trong service, ở API gateway, hay dùng Outlier Detection của service mesh (Envoy/Istio)?"
- "Team mình phân loại `429` hoặc timeout trên mutation (`POST`) với retry và idempotency thế nào để không tạo trùng dữ liệu?"

**Tài liệu nên đọc:** Michael T. Nygard, *Release It!* (chương Stability Patterns — tác phẩm phổ biến Circuit Breaker & Bulkhead); Martin Fowler, [*CircuitBreaker*](https://martinfowler.com/bliki/CircuitBreaker.html); Chris Richardson, *Microservices Patterns*; tài liệu chính thức của Resilience4j và Envoy Outlier Detection.

## Từ điển nhanh

| Thuật ngữ | Nghĩa |
|---|---|
| Circuit Breaker | Cơ chế giám sát lỗi hạ tầng và tự ngắt mạch để tránh lỗi dây chuyền |
| Cascading failure | Lỗi dây chuyền: một dependency chậm/hỏng làm kẹt tài nguyên và đánh sập các tầng gọi phía trên |
| Fail-fast | Trả lỗi tức thì (`503`) khi biết chắc downstream đang hỏng, không tốn thời gian chờ timeout |
| Closed (`0`) | Trạng thái bình thường: request đi qua và được đếm lỗi |
| Open (`2`) | Trạng thái ngắt mạch: từ chối ngay request, chờ hết `openMs` |
| Half-Open (`1`) | Trạng thái thăm dò: chỉ cho số lượng probe giới hạn đi qua để kiểm tra hồi phục |
| Half-open probe | Request thăm dò duy nhất (hoặc số lượng nhỏ) được phép đi qua khi hết thời gian mở mạch |
| Consecutive failures | Đếm số lỗi hạ tầng liên tiếp; 1 thành công hoặc `4xx` reset bộ đếm về 0 |
| Sliding window | Cửa sổ trượt theo số lượng call hoặc theo thời gian để tính tỉ lệ lỗi |
| Minimum throughput | Số request tối thiểu trước khi đánh giá tỉ lệ lỗi, tránh mở mạch oan lúc ít tải |
| Retry storm / Thundering herd | Bão retry hoặc đàn sấm dậy: hàng loạt request thử lại dồn dập cùng lúc đánh sập service vừa gượng dậy |
| Backoff & Jitter | Tăng thời gian chờ theo cấp số nhân giữa các lần retry kèm độ lệch ngẫu nhiên để dàn trải tải |
| Bulkhead | Cô lập thread/connection pool theo từng dependency để một bên chậm không nuốt sạch tài nguyên bên khác |
| Outlier detection | Cơ chế ở load balancer/mesh (như Envoy) tự loại tạm một instance lỗi khỏi vòng quay |
| Load shedding | Phía server chủ động từ chối bớt request khi sắp quá tải để giữ phần lõi sống sót |
| `Retry-After` | Header HTTP báo số giây client nên chờ trước khi gọi lại sau `503` hoặc `429` |
| Monotonic clock | Đồng hồ tăng đơn điệu (`performance.now()`), không bị ảnh hưởng khi chỉnh giờ hệ thống/NTP |
| Fail-closed | Khi hệ thống kiểm tra (AuthN/AuthZ) lỗi thì từ chối mặc định (`503`), không cho đi qua lậu |
| Flapping | Hiện tượng mạch đóng → mở → đóng lặp đi lặp lại liên tục do ngưỡng hoặc `openMs` chưa phù hợp |
