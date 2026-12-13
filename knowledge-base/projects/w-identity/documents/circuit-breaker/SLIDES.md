# Circuit Breaker

Bảo vệ hệ thống khỏi lỗi dây chuyền: ngắt mạch nhanh, cho downstream thở và tự thăm dò hồi phục.

Áp dụng thực tế trong `api-gateway` (kết hợp kiến thức hệ thống & công cụ ngành).

Note: Nhấn rõ ranh giới: phần `api-gateway` là code chạy thật có unit + integration test; các phần về công cụ ngoài (Resilience4j, Envoy...) là kiến thức tham chiếu ngành.

---

## Vấn đề: Lỗi dây chuyền

1 downstream chậm → caller giữ socket / worker chờ → cạn tài nguyên → sập ngược lên tới API gateway.

Timeout chặn chờ vô hạn, **nhưng không chặn treo đồng thời** (100 req/s × 10s = 1.000 request kẹt).

Retry mù tạo **retry storm** và **retry amplification** (3 tầng × 3 lần = 27× tải).

Note: Nhấn mạnh: timeout là điều kiện cần, không đủ. Retry cần đi kèm backoff + jitter + circuit breaker.

---

## Ý tưởng & Ba trạng thái

![Vòng đời ba trạng thái của Circuit Breaker](./circuit-breaker-states.svg)

Note: Giải thích vai trò sống còn của HALF-OPEN và giới hạn 1 probe để tránh thundering herd khi service vừa khởi động lại.

---

## Đếm lỗi: Liên tiếp vs Cửa sổ trượt

| Cơ chế | Ưu điểm | Đánh đổi |
|---|---|---|
| **Consecutive failures** | Gọn O(1), bắt nhanh khi chết hẳn | 1 request thành công xen giữa làm reset bộ đếm |
| **Sliding window (count/time)** | Bắt lỗi chập chờn theo % | Cần **minimum throughput** tránh 1/1 = 100% lúc ít tải |
| **Slow call rate** | Ngắt trước khi chạm timeout | Cần đo baseline P95/P99 từng route |

Note: `api-gateway` chọn 5 lỗi liên tiếp (CB-D2) để giữ gọn, khớp với yêu cầu đơn giản ban đầu và dễ thay thế sau này.

---

## Phân loại lỗi: Quy tắc vàng

- **Tính vào breaker (unhealthy):** `RpcTimeoutError`, `RpcConnectionError`, `5xx`, `RpcPatternNotHandledError`, lỗi không đúng hợp đồng.
- **KHÔNG tính (healthy):** `2xx` và **lỗi nghiệp vụ `4xx`** (`400`, `401`, `403`, `404`, `409`).
- Đếm `4xx` = **self-inflicted DoS** (5 request sai input khóa luôn toàn bộ hệ thống).

Note: Nhắc vùng xám `429 Too Many Requests`: ưu tiên tôn trọng `Retry-After` / quota theo tenant thay vì đóng mạch chung cho mọi user.

---

## Phối hợp các pattern resilience

```text
Fallback (503 + Retry-After, cache cũ, fail-closed cho auth)
  └─► Retry (exponential backoff + jitter, chỉ khi idempotent)
        └─► Circuit Breaker (chặn ngay khi OPEN)
              └─► Timeout (giới hạn cho mỗi attempt)
```

- **Bulkhead:** cô lập pool theo dependency ngay từ request đầu.
- **Rate Limit / Load Shedding:** bảo vệ phía nhận; **CB / Outlier Detection:** bảo vệ ở phía gọi.

Note: Nhấn mạnh chiều bọc: nếu retry nằm dưới timeout hoặc retry không kiểm tra mạch OPEN thì vẫn gây retry storm.

---

## Fail-fast, Fallback và Idempotency

- Ngắt mạch trả **`503 SERVICE_UNAVAILABLE`** (`application/problem+json`) + **`Retry-After`**.
- **AuthN / AuthZ luôn fail-closed (`503`)**, không bao giờ fallback sang "cho phép".
- **Failover / Retry với mutation (`POST`):** chỉ an toàn khi **`delivered === false`** (`ECONNREFUSED`) hoặc có **`Idempotency-Key`**. Timeout thì **không** failover mù!

Note: Giải thích sự khác nhau giữa `RpcConnectionError` (`delivered === false`) và `RpcTimeoutError` trong `api-gateway`.

---

## Vị trí đặt, Phạm vi & Trạng thái

- **Vị trí:** Client library (fallback nghiệp vụ) vs API Gateway (bảo vệ biên) vs Service Mesh (đồng bộ đa ngôn ngữ L4/L7).
- **Phạm vi:** `per-instance` cô lập từng pod hỏng; `per-endpoint` tách route nặng/nhẹ; `per-service` dễ kéo chết chùm.
- **Trạng thái:** **In-memory mỗi node** nhanh O(1), không thêm phụ thuộc Redis vào đường nóng.

Note: Nêu rõ đánh đổi in-memory trên K node gateway: ngưỡng tổng ~ K × threshold và tối đa K probe lúc half-open.

---

## Cài đặt thật trong `api-gateway`

![Luồng Circuit Breaker trong api-gateway](./gateway-cb-flow.svg)

Note: Chỉ rõ: cùng một `CircuitRegistry` bọc cả HTTP route lẫn `authorization.access.resolve`, dùng `performance.now()`, `generation`, `finally { finish(healthy) }` và `retainInstances()`.

---

## Công cụ thực tế trong ngành

| Hệ sinh thái | Công cụ | Ghi chú chính |
|---|---|---|
| **Java / Spring** | **Resilience4j**, Spring Cloud CB, Sentinel | Thay thế Netflix Hystrix (maintenance mode từ 2018) |
| **.NET / Go** | **Polly**, **sony/gobreaker** | Polly ghép pipeline; gobreaker gọn nhẹ theo state machine |
| **Node.js / TS** | **opossum**, **cockatiel** | `opossum` sliding window + Prometheus; `cockatiel` kiểu Polly |
| **Mesh / Gateway** | **Envoy / Istio**, Linkerd, Kong, APISIX | Envoy tách `circuit_breakers` (bulkhead) và **`outlier_detection`** (CB per-instance) |

Note: Nhắc bẫy AWS API Gateway không có circuit breaker tự động tích hợp sẵn như Resilience4j.

---

## Vận hành & Kiểm thử

- **Metrics:** `pm_circuit_state`, `pm_circuit_transitions_total` (bắt flapping), `pm_circuit_rejected_total` (đo tác động `503`).
- **Alert:** không page vì 1 instance mở tạm; page khi toàn service mở hoặc flapping kéo dài.
- **Test:** Unit với đồng hồ giả (`now` / `jest.useFakeTimers()`) + Integration qua TCP thật (`circuit-breaker.integration.spec.ts`).

Note: Nhấn mạnh không gắn `userId` / `requestId` vào label Prometheus và luôn gọi `finish` trong `finally`.

---

## Khung trả lời phỏng vấn 90 giây

1. **Vấn đề (15s):** Cascading failure + vì sao timeout và retry đơn lẻ không đủ.
2. **Ba trạng thái (20s):** Closed / Open / Half-Open (kèm giới hạn probe).
3. **Điểm Senior (25s):** Lỗi hạ tầng vs `4xx`, thứ tự `Timeout → Retry → CB → Fallback`, idempotency.
4. **Dự án thật (30s):** Per-instance breaker trong `api-gateway` (5 lỗi / 30s / 1 probe, `performance.now()`, authz path, OTel + Grafana) và giới hạn in-memory / đếm liên tiếp.

Note: Kết thúc bằng 1 câu hỏi ngược lại cho người phỏng vấn về vị trí đặt breaker hoặc xử lý mutation timeout trong hệ thống của họ.
