# Câu hỏi phỏng vấn Circuit Breaker

Che đáp án, nói thành tiếng 60–90 giây: định nghĩa → cơ chế / đánh đổi → ví dụ thật từ `api-gateway`. Chỉ đánh dấu đã thuộc khi trả lời được cả phần bẫy.

## Phần A. Nền tảng và trạng thái

### Vấn đề lỗi dây chuyền

- [ ] 🟢 Circuit Breaker là gì và giải quyết vấn đề gì? · 📚 #0
  *Ý chính:* Là cơ chế bọc lời gọi downstream, đếm lỗi hạ tầng và tự ngắt mạch (`OPEN`) để fail-fast khi vượt ngưỡng, bảo vệ caller khỏi treo tài nguyên và cho downstream thời gian hồi phục. **Bẫy cần tránh:** nói Circuit Breaker "tự sửa" lỗi cho downstream; nó chỉ cô lập lỗi và chặn tải thừa.
- [ ] 🟢 Cascading failure (lỗi dây chuyền) là gì? Cho một ví dụ. · 📚 #1
  *Ý chính:* Một dependency tầng sâu chậm hoặc treo làm các service phía trên giữ socket/thread/pool chờ tới khi cạn tài nguyên và sập ngược lên tới API gateway. **Bẫy cần tránh:** nhầm cascading failure với chỉ một request chậm đơn lẻ.
- [ ] 🟡 Hệ thống đã đặt timeout cho mọi cuộc gọi mạng rồi, vì sao vẫn cần Circuit Breaker? · 📚 #1
  *Ý chính:* Timeout chỉ chặn thời gian chờ tối đa cho từng request; với 100 req/s và timeout 10s vẫn có 1.000 request treo đồng thời đốt RAM/socket và bắt mọi user đợi 10s mới nhận `504`. Breaker nhớ trạng thái giữa các request để trả `503` tức thì. **Bẫy cần tránh:** cho rằng giảm timeout xuống thật nhỏ là thay thế được breaker (sẽ giết nhầm request hợp lệ chậm nhẹ).
- [ ] 🟡 Vì sao retry đơn lẻ khi downstream lỗi lại làm sự cố nặng hơn? · 📚 #1
  *Ý chính:* Retry ngay lập tức gây retry storm / thundering herd và retry amplification qua nhiều tầng (3 tầng × 3 lần thử = 27× tải dội xuống tầng cuối đúng lúc nó yếu nhất). Cần backoff + jitter + retry budget + circuit breaker. **Bẫy cần tránh:** cấu hình retry cố định (fixed delay) không jitter và không dừng khi breaker đã mở.

### Ba trạng thái và đếm lỗi

- [ ] 🟢 Kể tên ba trạng thái của Circuit Breaker và điều kiện chuyển giữa chúng. · 📚 #2
  *Ý chính:* `CLOSED` (đi qua bình thường, đếm lỗi) → `OPEN` (vượt ngưỡng lỗi hạ tầng, từ chối nhanh trong `openMs`) → `HALF-OPEN` (hết `openMs`, cho số ít probe thử; probe đạt thì về `CLOSED`, lỗi thì quay lại `OPEN`). **Bẫy cần tránh:** quên trạng thái `HALF-OPEN` và cho rằng hết `openMs` là mở toàn bộ traffic ngay.
- [ ] 🟡 Vì sao phải giới hạn số request thăm dò (probe) ở trạng thái Half-Open? · 📚 #2
  *Ý chính:* Khi service vừa gượng dậy (cache nguội, pool chưa đầy), nếu thả toàn bộ traffic sau 30s sẽ đánh sập nó lần hai (thundering herd). Chỉ cho 1 (hoặc một số nhỏ) probe đi qua và từ chối mọi request song song khác. **Bẫy cần tránh:** để 100 request đồng thời đều thấy `retryAt <= now` và cùng chui qua `HALF-OPEN`.
- [ ] 🟡 So sánh đếm lỗi liên tiếp (consecutive failures) và cửa sổ trượt (sliding window). · 📚 #2
  *Ý chính:* Lỗi liên tiếp cực gọn O(1), bắt nhanh khi downstream chết hẳn nhưng bị reset bởi 1 lần thành công xen kẽ nên bỏ sót lỗi chập chờn 50%. Sliding window (count/time-based) bắt được tỉ lệ lỗi chập chờn nhưng tốn bộ nhớ hơn và cần `minimumNumberOfCalls`. **Bẫy cần tránh:** dùng sliding window mà quên minimum throughput khiến 1 lỗi duy nhất lúc ít tải làm tỉ lệ lỗi thành 100%.
- [ ] 🟡 Slow call rate dùng để làm gì trong Circuit Breaker? · 📚 #2
  *Ý chính:* Cho phép mở mạch khi tỉ lệ request chậm hơn ngưỡng (VD >2s) vượt mức quy định, chặn đứng tình trạng downstream "sống dở chết dở" trước cả khi request chạm timeout. **Bẫy cần tránh:** đặt ngưỡng slow call thấp hơn độ trễ P95 bình thường của endpoint làm mạch mở liên tục.

## Phần B. Phân loại lỗi, phối hợp và fallback

### Phân loại lỗi

- [ ] 🟢 Lỗi nào nên tính vào Circuit Breaker và lỗi nào tuyệt đối không? · 📚 #3
  *Ý chính:* Chỉ tính lỗi hạ tầng: timeout, lỗi kết nối (`ECONNREFUSED`, đứt socket), `5xx`, lỗi hợp đồng RPC. Không tính lỗi nghiệp vụ/client `4xx` (`400`, `401`, `403`, `404`, `409`) vì downstream vẫn chạy đúng logic và trả lời hợp lệ. **Bẫy cần tránh:** dùng HTTP client mặc định throw cho mọi status ngoài `2xx` và đưa thẳng vào breaker, biến 5 request `404` thành sự cố DoS cho toàn hệ thống.
- [ ] 🔴 Downstream trả về `429 Too Many Requests` thì có nên tính vào Circuit Breaker không? · 📚 #3
  *Ý chính:* Đây là vùng xám: `429` báo hiệu vượt quota/rate limit chứ chưa hẳn server chết. Nếu mở breaker chung cho cả service vì 1 tenant vượt quota sẽ làm mọi tenant khác mất dịch vụ oan; ưu tiên tôn trọng `Retry-After` / backoff hoặc tách hạn mức theo tenant. **Bẫy cần tránh:** gộp `429` thẳng vào lỗi `5xx` chung cho mọi người dùng mà không đánh giá phạm vi ảnh hưởng.

### Phối hợp pattern, Fallback và Idempotency

- [ ] 🟡 Phân biệt Circuit Breaker với Rate Limiting và Load Shedding. · 📚 #4
  *Ý chính:* Rate Limiting bảo vệ phía nhận theo quota tốc độ bất kể server khỏe hay yếu; Load Shedding do server tự vứt bớt request ưu tiên thấp khi bản thân quá tải; Circuit Breaker đặt ở phía gọi để ngừng bắn khi **downstream** đang hỏng. **Bẫy cần tránh:** dùng Circuit Breaker thay Rate Limiter để chống DDoS/spam user.
- [ ] 🟡 Phân biệt Circuit Breaker với Bulkhead và Outlier Detection. · 📚 #4, #8
  *Ý chính:* Bulkhead chia riêng pool (thread/connection/semaphore) để một dependency chậm không nuốt sạch tài nguyên của dependency khác ngay từ đầu. Outlier Detection ở load balancer/mesh chính là một dạng per-instance Circuit Breaker loại tạm pod lỗi khỏi vòng quay. **Bẫy cần tránh:** tưởng bật `circuit_breakers` trong Envoy là có CB đóng/mở theo 5xx (trong Envoy đó là bulkhead giới hạn kết nối, còn loại pod lỗi là `outlier_detection`).
- [ ] 🔴 Khi kết hợp Timeout, Retry (backoff), Circuit Breaker và Fallback, bạn sắp xếp thứ tự thế nào và vì sao? · 📚 #4
  *Ý chính:* Chiều bọc từ trong ra ngoài: `Timeout (mỗi attempt) → Circuit Breaker → Retry (backoff + jitter) → Fallback` (nghĩa là Retry gọi qua Breaker, Breaker bọc quanh từng Timeout). Như vậy mỗi attempt fail đều cộng lỗi cho breaker, và nếu mạch vừa mở thì vòng retry tiếp theo bị chặn ngay; ngoài cùng Fallback hứng kết quả cuối. **Bẫy cần tránh:** đặt Retry vô tư bên trong Breaker mà không có giới hạn tổng thời gian, khiến một request treo rất lâu và nhân tải trước khi breaker kịp thấy 1 lỗi.
- [ ] 🟡 Khi mạch đang Open, HTTP API nên trả gì và fallback thế nào? · 📚 #5
  *Ý chính:* Trả `503 Service Unavailable` (RFC 9457 `application/problem+json`) kèm header `Retry-After` (giây còn lại tới lúc thử lại, tối thiểu 1s). Fallback dùng stale cache hoặc ẩn tính năng phụ (degraded UX) với dữ liệu đọc không nhạy cảm; thao tác ghi thì fail-fast; AuthN/AuthZ bắt buộc **fail-closed (`503`)**. **Bẫy cần tránh:** trả `500` khi breaker mở (làm sai metric/alert bug code) hoặc fallback "cho phép" khi service phân quyền chết.
- [ ] 🔴 Gateway có per-instance Circuit Breaker và tính năng failover: khi instance A bị timeout, có được tự động retry/failover sang instance B không? · 📚 #5, #7
  *Ý chính:* Phụ thuộc thao tác có idempotent và request đã tới instance A chưa. Chỉ an toàn tuyệt đối kể cả với `POST` khi lỗi kết nối chứng minh chưa gửi được gói tin (`delivered === false`, VD `ECONNREFUSED`). Sau timeout (`RpcTimeoutError`) hoặc `delivered === true`, instance A có thể đã ghi DB rồi nên **không** failover mù với mutation thiếu `Idempotency-Key`; chỉ retry read-only (`GET`, `authorization.access.resolve`). **Bẫy cần tránh:** mặc định mọi timeout đều failover sang instance B để "tăng tỉ lệ thành công" nhưng lại tạo trùng đơn/trùng thanh toán.

## Phần C. Kiến trúc, phạm vi và cài đặt trong `api-gateway`

### Vị trí đặt và lưu trạng thái

- [ ] 🟡 Đặt Circuit Breaker ở Client library, API Gateway hay Service Mesh? Khác nhau thế nào? · 📚 #6
  *Ý chính:* Client library làm được fallback nghiệp vụ theo domain nhưng tốn công đồng bộ nhiều ngôn ngữ; API Gateway bảo vệ tập trung ở biên và trả `503 + Retry-After` thống nhất nhưng không che giao tiếp nội bộ giữa các service; Service Mesh (Envoy/Istio) đồng nhất đa ngôn ngữ ở L4/L7 nhưng không làm fallback nghiệp vụ. **Bẫy cần tránh:** nghĩ đặt ở API Gateway là đã bảo vệ toàn bộ giao tiếp service-to-service bên trong.
- [ ] 🟡 Nên chia Circuit Breaker theo per-instance, per-service hay per-endpoint? · 📚 #6
  *Ý chính:* Per-instance cô lập từng pod lỗi để traffic tiếp tục qua các pod khỏe; per-service đơn giản khi dùng chung DB/VIP nhưng 1 pod hỏng kéo cả cụm; per-endpoint tách route nặng khỏi route nhẹ nhưng làm thưa mẫu đếm và tăng số breaker. **Bẫy cần tránh:** dùng 1 breaker chung cho mọi route của một service lớn khiến endpoint xuất báo cáo chậm làm đơ cả trang login.
- [ ] 🔴 Tại sao hầu hết Circuit Breaker giữ state in-memory theo từng node thay vì lưu chung trong Redis? · 📚 #6
  *Ý chính:* In-memory đạt tốc độ nanosecond và không biến Redis thành điểm lỗi vòng tròn trên hot path của mọi request. Đánh đổi với K node gateway thì ngưỡng mở thực tế xấp xỉ K × threshold và có tối đa K probe lúc half-open — chấp nhận được hơn là thêm round-trip mạng cho mọi request khỏe. **Bẫy cần tránh:** đưa state breaker vào Redis mà chưa trả lời được "khi Redis chậm/sập thì breaker làm gì?".

### Cài đặt thật trong api-gateway

- [ ] 🟢 Mô tả cấu hình và hành vi mặc định của Circuit Breaker trong `api-gateway`. · 📚 #7
  *Ý chính:* Per-instance theo `instance.id` ở `GatewayHandler` và `RpcPermissionResolver` (chung `CircuitRegistry` tạo trong `bootstrap.ts`); mặc định `GATEWAY_CB_FAILURE_THRESHOLD = 5` (giới hạn `1..100`), `GATEWAY_CB_OPEN_MS = 30000` (giới hạn `1_000..600_000`), `half-open` cho 1 probe; toàn bộ mở thì trả `503 SERVICE_UNAVAILABLE` (`application/problem+json`) + `Retry-After`. **Bẫy cần tránh:** trả lời chung chung kiểu sách vở mà không nêu đúng key `instance.id`, biến env và ngưỡng chặn trong `config.ts`.
- [ ] 🔴 `CircuitBreaker` trong `api-gateway` dùng đồng hồ nào và biến `generation` để giải quyết hai bug kinh điển gì? · 📚 #7
  *Ý chính:* Dùng đồng hồ đơn điệu `performance.now()` (tiêm `now` để test) để tránh NTP/giờ hệ thống lùi làm breaker kẹt `OPEN` mãi. Dùng `generation` tăng mỗi lần chuyển trạng thái (kèm `settled`) để callback về muộn của request từ trước khi mở mạch không ghi đè làm hỏng trạng thái mới. **Bẫy cần tránh:** dùng `Date.now()` hoặc chỉ kiểm tra `settled` mà quên `generation`.
- [ ] 🔴 Đường gọi phân quyền `authorization.access.resolve` đi qua Circuit Breaker như thế nào và vì sao cần `finally { finish(healthy); }`? · 📚 #7
  *Ý chính:* `bootstrap.ts` truyền chung `CircuitRegistry` cho cả `GatewayHandler` và `RpcPermissionResolver`. Khi cache Redis miss, `resolveAccess()` kiểm tra breaker của từng instance `w-authorization` (với `finally { finish?.(healthy); }`) và failover tới `maxAttempts` vì là đọc quyền; nếu mọi instance đều mở thì ném `503 SERVICE_UNAVAILABLE` + `Retry-After` (fail-closed). Luôn gọi `finish` trong `finally` để nếu `parsePermissions()` hay lỗi bất ngờ ném exception, probe `half-open` vẫn được giải phóng chứ không kẹt vĩnh viễn. **Bẫy cần tránh:** tưởng chỉ HTTP route mới có breaker còn đường authz nội bộ gọi thẳng transport không qua breaker.
- [ ] 🟡 Khi một instance bị xóa khỏi Service Registry hoặc đổi địa chỉ, `api-gateway` dọn Circuit Breaker ra sao? · 📚 #7
  *Ý chính:* `discovery.onChange` gọi `circuits.retainInstances(discovery.instanceIds())` để xóa breaker khỏi Map và giữ `activeIds` ngăn snapshot cũ tạo lại breaker mồ côi. `CircuitRegistry.get()` cũng đối chiếu `service` và `endpoint` (`host:port`) để tạo breaker mới nếu `instance.id` bị tái sử dụng cho đích khác. **Bẫy cần tránh:** không xóa breaker trong `Map` theo vòng đời discovery gây memory leak khi container/pod thay đổi liên tục.
- [ ] 🟡 Kể những giới hạn hiện tại của Circuit Breaker trong `api-gateway` mà bạn sẵn sàng thừa nhận khi phỏng vấn. · 📚 #7
  *Ý chính:* (1) Lưu in-memory theo từng node `api-gateway`, chưa chia sẻ state giữa nhiều replica; (2) Đếm lỗi liên tiếp chưa có sliding window nên lỗi chập chờn 50% xen `200`/`404` sẽ reset bộ đếm; (3) Theo CB-D1, mới áp dụng ở `api-gateway` (kể cả `authorization.access.resolve`), chưa bọc cho RPC trực tiếp giữa các service worker. **Bẫy cần tránh:** tô hồng cài đặt hiện tại như đã có sliding window hay đồng bộ toàn cụm.

## Phần D. Công cụ, vận hành và phỏng vấn

### Công cụ trong ngành

- [ ] 🟢 Kể tên các thư viện Circuit Breaker phổ biến theo hệ sinh thái Java, .NET, Go và Node.js/TypeScript. · 📚 #8
  *Ý chính:* Java: Resilience4j (chuẩn hiện đại thay Netflix Hystrix đã maintenance mode từ 2018), Spring Cloud Circuit Breaker, Alibaba Sentinel; .NET: Polly; Go: `sony/gobreaker`; Node.js/TS: `opossum` và `cockatiel`. **Bẫy cần tránh:** đề xuất dựng hệ thống Java mới bằng Netflix Hystrix mà không biết nó đã ngừng phát triển tính năng mới.
- [ ] 🟡 Công cụ nào trong Envoy/Istio, Linkerd, Kong, Apache APISIX và AWS API Gateway xử lý circuit breaking? · 📚 #8
  *Ý chính:* Envoy/Istio tách `circuit_breakers`/`connectionPool` (giới hạn kết nối kiểu bulkhead) và **Outlier Detection** (loại pod lỗi kiểu per-instance CB); Linkerd dùng **failure accrual**; Apache APISIX có sẵn plugin `api-breaker`; Kong chủ yếu dùng health checks trên `Upstream` (hoặc plugin ngoài); AWS API Gateway không có CB tích hợp sẵn (phải xử lý ở phía caller hoặc service mesh/Service Connect). **Bẫy cần tránh:** khẳng định AWS API Gateway tự động ngắt mạch như Resilience4j.

### Vận hành và kiểm thử

- [ ] 🟡 Cần theo dõi những metric nào cho Circuit Breaker và đặt cảnh báo thế nào để tránh alert fatigue? · 📚 #7, #9
  *Ý chính:* Theo dõi state gauge (`pm_circuit_state`), transition counter (`pm_circuit_transitions_total`) để bắt flapping, và rejected counter (`pm_circuit_rejected_total`) để đo số `503`. Không page on-call chỉ vì 1/N instance mở tạm nếu cụm vẫn gánh tải bình thường; chỉ page khi toàn bộ service mở (`503` tăng) hoặc flapping kéo dài. Nhãn metric không được chứa `userId`/`requestId`. **Bẫy cần tránh:** log ERROR trên từng request bị từ chối khi đang `OPEN` hoặc đặt `instance`/`requestId` không kiểm soát làm nổ cardinality metric.
- [ ] 🟡 Bạn viết unit test và integration test cho Circuit Breaker thế nào mà không phải `sleep(30s)`? · 📚 #9
  *Ý chính:* Tiêm hàm `now` hoặc dùng `jest.useFakeTimers()` để đẩy đồng hồ qua `openMs` tức thì (như `gateway-handler.spec.ts` kiểm tra 5 lỗi mở, `404` reset, `Retry-After`, 2 request song song chỉ 1 probe qua); kết hợp integration test với 2 TCP server thật (`circuit-breaker.integration.spec.ts`) để kiểm chứng failover, hồi phục và `retainInstances()`. **Bẫy cần tránh:** dùng `setTimeout` chờ 30 giây thật làm bộ test chậm và flaky.
- [ ] 🔴 Kể 4 sai lầm hay gặp nhất khi triển khai Circuit Breaker ngoài thực tế. · 📚 #9
  *Ý chính:* (1) Tính `4xx` vào lỗi mở mạch; (2) Dùng 1 breaker toàn cục cho mọi endpoint/instance; (3) Không giới hạn half-open probe gây thundering herd; (4) Quên giải phóng probe trong `finally` hoặc dùng `Date.now()` thay monotonic clock (kèm retry không backoff và fallback fail-open cho auth). **Bẫy cần tránh:** chỉ nêu lý thuyết chung mà không gắn với hậu quả cụ thể trong production.

### Trả lời phỏng vấn

- [ ] 🟢 Trình bày "Circuit Breaker là gì?" trong 90 giây theo góc nhìn hệ thống thực tế. · 📚 #10
  *Ý chính:* Vấn đề cascading failure & retry storm (15s) → Định nghĩa + 3 trạng thái Closed/Open/Half-Open (20s) → Điểm senior: không đếm `4xx`, thứ tự `Timeout → Retry → CB → Fallback`, probe limit, idempotency (25s) → Ví dụ cài đặt thật ở `api-gateway` kèm giới hạn in-memory & consecutive failures (30s). **Bẫy cần tránh:** dành hết 90 giây chỉ để định nghĩa 3 trạng thái cơ bản mà quên cách phân loại lỗi và trải nghiệm vận hành.

## Cách luyện

Mỗi ngày chọn một phần, tự nói to đáp án trong 60–90 giây trước khi bấm **Hiện ý chính**. Với câu 🔴, luôn gắn kèm ví dụ thật trong `api-gateway` (`circuit-breaker.ts`, `gateway-handler.ts`, `permission-resolver.ts`) hoặc kịch bản sự cố cụ thể.
