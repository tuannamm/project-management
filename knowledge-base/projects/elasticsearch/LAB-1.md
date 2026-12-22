# Thực hành Elasticsearch, bước 1

Dành cho người chưa từng dùng Elasticsearch. Làm xong, bạn tự tạo được một index tìm tiếng Việt không dấu, và hiểu vì sao `w-search` ở bước 2 được thiết kế như vậy.

- **Thời lượng:** khoảng 2 đến 3 giờ, 10 bài. Có thể chia hai buổi: bài 1–5 và bài 6–10.
- **Cách học:** mỗi bài có phần *Đoán trước*. Hãy đoán rồi mới chạy lệnh; đoán sai là lúc nhớ lâu nhất.
- **An toàn:** phòng thí nghiệm chạy riêng, không đụng tới dữ liệu hay container của project-management. Cứ thoải mái làm hỏng.

## Chuẩn bị

Cần Docker đang chạy và khoảng 3 GB RAM trống.

```bash
cd knowledge-base/projects/elasticsearch
docker compose up -d
```

Lần đầu cần khoảng 4,5 GB ổ đĩa cho hai image. Khi `docker compose ps` báo `elasticsearch` là *healthy*, chờ thêm chừng một phút cho Kibana rồi mở:

**http://localhost:5601/app/dev_tools#/console**

Đây là **Dev Tools Console**: gõ lệnh bên trái, bấm ▶ (hoặc Ctrl/Cmd + Enter), kết quả hiện bên phải. Mọi lệnh trong tài liệu đều dán vào đây.

Thử lệnh đầu tiên:

```http
GET /
```

Thấy `"number": "9.6.0"` là sẵn sàng.

> **Hai chương trình, hai việc.** *Elasticsearch* (cổng 9200) lưu và tìm dữ liệu, giao tiếp bằng HTTP + JSON. *Kibana* (cổng 5601) chỉ là giao diện web để gọi Elasticsearch cho tiện.

## Từ vựng tối thiểu

| Elasticsearch | Gần giống trong MongoDB | Ghi chú |
|---|---|---|
| index | collection | Nơi chứa các document cùng loại |
| document | document | Một bản ghi JSON, có `_id` |
| mapping | schema | Kiểu của từng field và **cách field đó được tìm** |
| shard | shard | Một phần của index; mỗi shard là một bộ máy tìm kiếm riêng |
| replica | secondary | Bản sao của shard, để dự phòng và chia tải đọc |

---

## Bài 1. Cất vào, lấy ra

**Mục tiêu:** thêm, đọc, tìm document đầu tiên.

```http
PUT /lab1/_doc/1
{ "title": "Sửa lỗi đăng nhập", "status": "todo", "priority": 3 }
```

```http
GET /lab1/_doc/1
```

Bạn chưa hề tạo index `lab1`. Elasticsearch tự tạo và **tự đoán kiểu** cho từng field. Xem nó đoán gì:

```http
GET /lab1/_mapping
```

**Quan sát:** `priority` là `long`, còn `title` là `text` và kèm một field con `title.keyword`. Hai kiểu này là trọng tâm của bài 4.

Thêm document thứ hai rồi tìm **ngay lập tức** (chọn cả hai lệnh rồi bấm ▶ một lần):

```http
PUT /lab1/_doc/2
{ "title": "Viết tài liệu API", "status": "done", "priority": 1 }

GET /lab1/_search
```

**Đoán trước:** kết quả có document số 2 chưa?

Thường là **chưa**. Chạy lại lệnh tìm sau hơn một giây thì thấy. Document mới chỉ tìm được sau một nhịp *refresh*, mặc định mỗi giây một lần. Trong khi đó `GET /lab1/_doc/2` đọc theo `_id` thì luôn thấy ngay.

> **Rút ra:** tìm kiếm trong Elasticsearch là *near real-time*. Người dùng vừa tạo task xong mà tìm chưa thấy ngay là bình thường, và giao diện phải tính tới điều đó.

---

## Bài 2. Bảng tra ngược và analyzer

**Mục tiêu:** hiểu vì sao tìm được, và vì sao có lúc không.

Khi lưu một field `text`, Elasticsearch chạy nó qua **analyzer** để cắt thành các **token**, rồi ghi vào bảng tra ngược (*inverted index*): token nào nằm ở document nào. Xem trực tiếp:

```http
POST /_analyze
{ "analyzer": "standard", "text": "Sửa lỗi ĐĂNG NHẬP, gấp!" }
```

**Quan sát:** ra 5 token `sửa`, `lỗi`, `đăng`, `nhập`, `gấp`. Chữ hoa thành chữ thường, dấu câu biến mất.

Câu tìm kiếm cũng đi qua đúng analyzer đó, rồi mới tra bảng:

```http
GET /lab1/_search
{ "query": { "match": { "title": "Đăng Nhập" } } }
```

Tìm thấy task 1. Giờ gõ không dấu:

```http
GET /lab1/_search
{ "query": { "match": { "title": "dang nhap" } } }
```

**Đoán trước:** ra mấy kết quả? **Không có gì.** Trong bảng chỉ có `đăng`, không có `dang`; với máy, đó là hai chuỗi khác nhau.

> **Rút ra:** Elasticsearch không "hiểu" chữ. Nó chỉ so token với token. Muốn tìm kiểu gì thì phải cắt chữ đúng kiểu đó, **lúc lưu và lúc tìm**.

---

## Bài 3. Dạy nó tiếng Việt không dấu

**Mục tiêu:** tự viết analyzer và mapping.

Bộ lọc có sẵn `asciifolding` bỏ dấu, kể cả `đ` thành `d`. Tạo index mới, lần này tự khai báo thay vì để nó đoán:

```http
PUT /tasks_v1
{
  "settings": {
    "number_of_shards": 1,
    "number_of_replicas": 0,
    "analysis": {
      "analyzer": {
        "vi_folded": {
          "tokenizer": "standard",
          "filter": ["lowercase", "asciifolding"]
        }
      }
    }
  },
  "mappings": {
    "dynamic": "strict",
    "properties": {
      "key":       { "type": "keyword" },
      "title":     { "type": "text", "analyzer": "vi_folded" },
      "body":      { "type": "text", "analyzer": "vi_folded" },
      "status":    { "type": "keyword" },
      "projectId": { "type": "keyword" },
      "assignee":  { "type": "keyword" },
      "dueDate":   { "type": "date" }
    }
  }
}
```

```http
POST /tasks_v1/_analyze
{ "analyzer": "vi_folded", "text": "Sửa lỗi ĐĂNG NHẬP" }
```

**Quan sát:** `sua`, `loi`, `dang`, `nhap`.

Hai dòng đáng chú ý:

- `"dynamic": "strict"`: gửi field lạ thì báo lỗi, không tự đoán nữa. Thử cho biết:

  ```http
  POST /tasks_v1/_doc
  { "title": "Thử", "mau": "đỏ" }
  ```

  Bị từ chối với lỗi `strict_dynamic_mapping_exception`.
- `"number_of_replicas": 0`: chỉ có một máy, nên không có chỗ đặt bản sao. Nếu để mặc định là 1, index luôn ở trạng thái *yellow* (chạy được, nhưng thiếu dự phòng). So sánh cột `health` của `lab1` và `tasks_v1`:

  ```http
  GET /_cat/indices/lab1,tasks_v1?v
  ```

Giờ nạp 12 task. `_bulk` gửi nhiều document trong một request: một dòng hành động, một dòng dữ liệu, xen kẽ nhau.

```http
POST /tasks_v1/_bulk?refresh=true
{"index":{"_id":"1"}}
{"key":"WEB-1","title":"Sửa lỗi đăng nhập","body":"Người dùng nhập đúng mật khẩu vẫn bị báo sai","status":"in_progress","projectId":"web","assignee":"nam","dueDate":"2026-12-24"}
{"index":{"_id":"2"}}
{"key":"WEB-2","title":"Thiết kế màn hình đăng ký","body":"Gồm email, mật khẩu và xác nhận","status":"todo","projectId":"web","assignee":"lan","dueDate":"2026-12-28"}
{"index":{"_id":"3"}}
{"key":"WEB-3","title":"Tối ưu tốc độ trang chủ","body":"Trang tải chậm trên điện thoại","status":"todo","projectId":"web","assignee":"nam","dueDate":"2027-01-05"}
{"index":{"_id":"4"}}
{"key":"WEB-4","title":"Viết tài liệu hướng dẫn","body":"Có phần đăng nhập bằng Google và xử lý lỗi thường gặp","status":"done","projectId":"web","assignee":"lan","dueDate":"2026-12-15"}
{"index":{"_id":"5"}}
{"key":"PAY-1","title":"Tích hợp cổng thanh toán","body":"Hỗ trợ thẻ và ví điện tử","status":"in_progress","projectId":"pay","assignee":"minh","dueDate":"2026-12-30"}
{"index":{"_id":"6"}}
{"key":"PAY-2","title":"Sửa lỗi làm tròn tiền","body":"Sai lệch một đồng khi chia hoá đơn","status":"todo","projectId":"pay","assignee":"minh","dueDate":"2026-12-23"}
{"index":{"_id":"7"}}
{"key":"PAY-3","title":"Ghi nhật ký giao dịch","body":"Lưu lại mọi lần đăng nhập vào trang quản trị","status":"done","projectId":"pay","assignee":"hoa","dueDate":"2026-12-10"}
{"index":{"_id":"8"}}
{"key":"PAY-4","title":"Đối soát cuối ngày","body":"So khớp với ngân hàng","status":"in_review","projectId":"pay","assignee":"hoa","dueDate":"2026-12-27"}
{"index":{"_id":"9"}}
{"key":"APP-1","title":"Thông báo đẩy trên điện thoại","body":"Gửi khi có bình luận mới","status":"todo","projectId":"app","assignee":"nam","dueDate":"2027-01-10"}
{"index":{"_id":"10"}}
{"key":"APP-2","title":"Đăng nhập bằng vân tay","body":"Dùng Face ID khi máy hỗ trợ","status":"todo","projectId":"app","assignee":"lan","dueDate":"2027-01-15"}
{"index":{"_id":"11"}}
{"key":"APP-3","title":"Sửa lỗi văng ứng dụng","body":"Xảy ra khi mở ảnh lớn","status":"in_progress","projectId":"app","assignee":"minh","dueDate":"2026-12-22"}
{"index":{"_id":"12"}}
{"key":"APP-4","title":"Chế độ tối","body":"Theo cài đặt của hệ thống","status":"done","projectId":"app","assignee":"hoa","dueDate":"2026-12-12"}
```

Kiểm tra `"errors": false` trong kết quả, rồi tìm lại:

```http
GET /tasks_v1/_search
{ "_source": ["key", "title"], "query": { "match": { "title": "dang nhap" } } }
```

**Đoán trước:** ngoài `WEB-1` và `APP-2` còn gì nữa? Có cả `WEB-2` "Thiết kế màn hình **đăng** ký", nhưng đứng cuối. Mặc định `match` chỉ cần **một** token khớp; khớp càng nhiều token thì điểm càng cao. Muốn phải khớp đủ:

```http
GET /tasks_v1/_search
{ "_source": ["key", "title"], "query": { "match": { "title": { "query": "dang nhap", "operator": "and" } } } }
```

> **Rút ra:** analyzer và mapping là phần thiết kế quan trọng nhất. Mapping của field đã có dữ liệu thì **không đổi kiểu được**; muốn đổi phải tạo index mới (bài 9).

---

## Bài 4. `text` và `keyword`: cái bẫy kinh điển

**Mục tiêu:** phân biệt tìm trong văn bản và so khớp chính xác.

- `text`: bị cắt thành token. Dùng cho nội dung người ta gõ tìm: tiêu đề, mô tả.
- `keyword`: giữ nguyên cả chuỗi. Dùng để lọc, sắp xếp, đếm: trạng thái, mã dự án.

`term` so khớp y nguyên và **không** chạy analyzer lên từ bạn gõ:

```http
GET /tasks_v1/_search
{ "_source": ["key", "status"], "query": { "term": { "status": "done" } } }
```

Ra 3 task: `WEB-4`, `PAY-3`, `APP-4`. Giờ dùng `term` với field `text`:

```http
GET /tasks_v1/_search
{ "query": { "term": { "title": "Sửa lỗi đăng nhập" } } }
```

**Đoán trước:** task có đúng y tiêu đề đó, vậy ra mấy kết quả? **0.** Trong bảng chỉ có các token `sua`, `loi`, `dang`, `nhap`, không có nguyên câu.

> **Rút ra:** `match` cho `text`, `term` cho `keyword`. Tìm bằng `term` trên field `text` mà ra rỗng là lỗi gần như ai cũng gặp một lần.

---

## Bài 5. Tìm và lọc là hai việc khác nhau

**Mục tiêu:** dùng `bool`, và hiểu vì sao phân quyền phải nằm trong `filter`.

- **query** trả lời *"liên quan tới mức nào?"* nên có tính điểm.
- **filter** trả lời *"có hay không?"* nên không tính điểm, và kết quả lọc có thể được cache.

```http
GET /tasks_v1/_search
{
  "_source": ["key", "title", "status", "projectId"],
  "query": {
    "bool": {
      "must":   [ { "match": { "title": "sua loi" } } ],
      "filter": [
        { "terms": { "projectId": ["web", "pay"] } },
        { "term":  { "status": "todo" } }
      ]
    }
  }
}
```

Chỉ còn `PAY-2`.

Hãy hình dung `["web", "pay"]` là **danh sách dự án mà người đang tìm được phép xem**, do server lấy từ hệ thống phân quyền. `APP-3` cũng có "sửa lỗi" nhưng không bao giờ lọt ra.

> **Rút ra:** quyền xem phải lọc **bên trong** câu truy vấn. Nếu tìm xong mới bỏ bớt ở code, số lượng kết quả và phân trang sẽ sai, và con số đếm có thể để lộ dữ liệu người ta không được biết.

**Tự làm:** tìm các task có hạn trước 25/12/2026 và chưa xong. Gợi ý: `{ "range": { "dueDate": { "lt": "2026-12-25" } } }` và `must_not`.

<details><summary>Đáp án</summary>

```http
GET /tasks_v1/_search
{
  "_source": ["key", "status", "dueDate"],
  "query": {
    "bool": {
      "filter":   [ { "range": { "dueDate": { "lt": "2026-12-25" } } } ],
      "must_not": [ { "term": { "status": "done" } } ]
    }
  },
  "sort": [ { "dueDate": "asc" } ]
}
```

Ra `APP-3`, `PAY-2`, `WEB-1`.

</details>

---

## Bài 6. Xếp hạng, gõ sai, tô sáng

**Mục tiêu:** làm cho kết quả "đúng ý" hơn.

Tìm ở cả tiêu đề lẫn nội dung:

```http
GET /tasks_v1/_search
{
  "_source": ["key", "title"],
  "query": {
    "multi_match": {
      "query": "dang nhap",
      "fields": ["title^3", "body"],
      "operator": "and"
    }
  },
  "highlight": { "fields": { "title": {}, "body": {} } }
}
```

**Quan sát:**

- `title^3`: khớp ở tiêu đề được nhân điểm 3, nên `WEB-1` và `APP-2` đứng trên `WEB-4` và `PAY-3` (chỉ có trong nội dung).
- `highlight`: trả về đoạn chữ **còn nguyên dấu**, từ khớp nằm trong thẻ `<em>`.

Điểm được tính theo **BM25**. Nhớ ba ý là đủ:

1. Từ xuất hiện nhiều lần trong document thì điểm cao hơn, nhưng tăng chậm dần.
2. Từ càng **hiếm** trong cả index càng đáng giá.
3. Khớp trong field **ngắn** đáng giá hơn trong field dài.

Muốn xem nó tính thế nào, dùng `_explain`:

```http
GET /tasks_v1/_explain/1
{ "query": { "match": { "title": "nhap" } } }
```

Giờ gõ sai chính tả, "thnah toan":

```http
GET /tasks_v1/_search
{ "_source": ["key", "title"], "query": { "match": { "title": { "query": "thnah toan", "operator": "and", "fuzziness": "AUTO" } } } }
```

Vẫn ra "Tích hợp cổng thanh toán". `AUTO` cho phép sai 0 ký tự với từ dài 1–2, sai 1 với từ dài 3–5, sai 2 với từ dài hơn; đổi chỗ hai ký tự cạnh nhau chỉ tính là một lỗi.

> **Lưu ý với tiếng Việt:** từ tiếng Việt rất ngắn, bỏ dấu rồi lại càng dễ trùng, nên cho phép gõ sai hay kéo theo kết quả lạ. Thử `"query": "loi", "fuzziness": "AUTO"`: ngoài ba task "Sửa lỗi…", nó kéo cả "Chế độ **tối**", "**Đối** soát cuối ngày" và "**Tối** ưu tốc độ trang chủ", vì `toi`, `doi` chỉ khác `loi` một chữ cái. Vì vậy thường tìm chính xác trước, ít kết quả quá mới nới lỏng.

---

## Bài 7. Đếm theo nhóm

**Mục tiêu:** làm bộ lọc kiểu "Đang làm (3)".

```http
GET /tasks_v1/_search
{
  "size": 0,
  "query": { "terms": { "projectId": ["web", "pay"] } },
  "aggs": {
    "theo_trang_thai": { "terms": { "field": "status" } },
    "theo_du_an": {
      "terms": { "field": "projectId" },
      "aggs": { "han_gan_nhat": { "min": { "field": "dueDate" } } }
    }
  }
}
```

**Quan sát:** `"size": 0` nghĩa là không cần danh sách, chỉ cần số đếm. Đếm chạy trên đúng tập đã lọc quyền, nên không đếm dự án `app`.

> **Rút ra:** đây là *aggregation*, gần giống `$group` của MongoDB. Chỉ nên đếm trên `keyword`, số, ngày; đếm trên `text` sẽ báo lỗi.

---

## Bài 8. Dữ liệu đến sai thứ tự

**Mục tiêu:** hiểu vấn đề khó nhất của `w-search`.

`w-search` sẽ nhận sự kiện từ RabbitMQ rồi cập nhật index. Sự kiện có thể **đến trễ, đến hai lần, hoặc đảo thứ tự**. Nếu bản cũ ghi đè bản mới, kết quả tìm kiếm sẽ sai mãi.

Mỗi task của dự án đã có số `version` tăng dần. Đưa số đó cho Elasticsearch giữ hộ:

```http
PUT /lab8/_doc/task-1?version=5&version_type=external
{ "title": "Tiêu đề MỚI, version 5" }
```

Sự kiện cũ, version 4, giờ mới tới:

```http
PUT /lab8/_doc/task-1?version=4&version_type=external
{ "title": "Tiêu đề CŨ, version 4" }
```

**Quan sát:** lỗi **409** `version_conflict_engine_exception`. Bản cũ bị chặn, dữ liệu vẫn là version 5:

```http
GET /lab8/_doc/task-1
```

Gửi lại đúng version 5 cũng ra 409, tức là gửi trùng cũng vô hại.

> **Rút ra:** với một bản sao đồng bộ qua sự kiện, 409 ở đây **không phải lỗi**. Nó có nghĩa "tôi đã có bản mới hơn", nên consumer coi như xử lý xong, không retry.

**Nghĩ thêm:** task bị xoá ở version 6, rồi sự kiện cập nhật version 5 mới tới. Elasticsearch chỉ nhớ version của document đã xoá trong một thời gian ngắn (`index.gc_deletes`, mặc định 60 giây). Sau đó bản version 5 có thể làm task "sống lại". Bạn sẽ chặn thế nào? Bước 2 sẽ quay lại câu hỏi này.

---

## Bài 9. Đổi cấu trúc mà người dùng không biết

**Mục tiêu:** dùng alias để thay index không gián đoạn.

Ứng dụng không nên gọi thẳng `tasks_v1`, mà gọi một tên cố định, là **alias**:

```http
POST /_aliases
{ "actions": [ { "add": { "index": "tasks_v1", "alias": "tasks" } } ] }

GET /tasks/_count
```

Giờ cần thêm một cách tìm tiêu đề **giữ dấu**, để ưu tiên người gõ có dấu. Tạo index mới với mapping mới:

```http
PUT /tasks_v2
{
  "settings": {
    "number_of_shards": 1,
    "number_of_replicas": 0,
    "analysis": {
      "analyzer": {
        "vi_folded": { "tokenizer": "standard", "filter": ["lowercase", "asciifolding"] }
      }
    }
  },
  "mappings": {
    "dynamic": "strict",
    "properties": {
      "key":       { "type": "keyword" },
      "title":     { "type": "text", "analyzer": "vi_folded", "fields": { "exact": { "type": "text", "analyzer": "standard" } } },
      "body":      { "type": "text", "analyzer": "vi_folded" },
      "status":    { "type": "keyword" },
      "projectId": { "type": "keyword" },
      "assignee":  { "type": "keyword" },
      "dueDate":   { "type": "date" }
    }
  }
}
```

`fields` cho phép **một giá trị được lưu theo hai cách**: `title` không dấu và `title.exact` còn dấu. Dữ liệu gửi vào không phải đổi gì.

Chép dữ liệu, rồi chuyển alias trong **một** request:

```http
POST /_reindex?refresh=true
{ "source": { "index": "tasks_v1" }, "dest": { "index": "tasks_v2" } }

POST /_aliases
{
  "actions": [
    { "remove": { "index": "tasks_v1", "alias": "tasks" } },
    { "add":    { "index": "tasks_v2", "alias": "tasks" } }
  ]
}

GET /_cat/aliases/tasks?v
```

Hai hành động được áp dụng cùng lúc, nên không có khoảnh khắc nào `tasks` trỏ vào khoảng không. Thấy có gì sai thì đổi ngược lại, vì `tasks_v1` vẫn còn.

> **Rút ra:** đặt tên index có số phiên bản và luôn đi qua alias ngay từ ngày đầu. Đây cũng là câu trả lời cho câu hỏi phỏng vấn "đổi mapping trên production thế nào?".

**Nghĩ thêm:** trong lúc `_reindex` đang chạy mà có task được sửa thì bản sửa nằm ở đâu? Với `w-search`, dữ liệu gốc ở MongoDB, nên ta sẽ dựng lại từ nguồn thay vì chép từ index cũ.

---

## Bài 10. Bài tập tổng hợp

Viết **một** câu truy vấn trên alias `tasks` cho ô tìm kiếm toàn cục:

1. Người dùng gõ `đăng nhập`, chỉ được xem dự án `web` và `app`.
2. Tìm trong tiêu đề (quan trọng hơn) và nội dung, gõ có dấu hay không dấu đều ra.
3. Tiêu đề khớp cả dấu được cộng thêm điểm.
4. Tô sáng từ khớp, tối đa 5 kết quả.
5. Kèm số lượng theo trạng thái.

<details><summary>Đáp án tham khảo</summary>

```http
GET /tasks/_search
{
  "size": 5,
  "_source": ["key", "title", "status", "projectId"],
  "query": {
    "bool": {
      "must": [
        { "multi_match": { "query": "đăng nhập", "fields": ["title^3", "body"], "operator": "and" } }
      ],
      "should": [
        { "match": { "title.exact": { "query": "đăng nhập", "operator": "and" } } }
      ],
      "filter": [ { "terms": { "projectId": ["web", "app"] } } ]
    }
  },
  "highlight": { "fields": { "title": {}, "body": {} } },
  "aggs": { "theo_trang_thai": { "terms": { "field": "status" } } }
}
```

Ra `WEB-1`, `APP-2`, `WEB-4`. `PAY-3` cũng có "đăng nhập" trong nội dung nhưng bị lọc vì thuộc dự án `pay`. `should` không bắt buộc phải khớp, chỉ cộng điểm.

</details>

---

## Tự kiểm tra

Trả lời thành lời, mỗi câu khoảng một phút, rồi mới mở đáp án.

1. Vì sao Elasticsearch tìm chữ nhanh hơn duyệt từng document?
2. Vì sao gõ `dang nhap` lúc đầu không ra, sau lại ra?
3. `match` khác `term`, `text` khác `keyword` thế nào?
4. Vì sao phân quyền nằm trong `filter`?
5. Người dùng vừa tạo task mà tìm chưa thấy. Vì sao?
6. Vì sao không dùng Elasticsearch thay luôn MongoDB?
7. Khi nào **không** nên dùng Elasticsearch?

<details><summary>Đáp án</summary>

1. Nó tra bảng ngược từ token ra danh sách document, thay vì đọc nội dung từng document.
2. Lúc đầu index chỉ có token `đăng`. Analyzer `vi_folded` bỏ dấu cả lúc lưu lẫn lúc tìm, nên hai bên gặp nhau ở `dang`.
3. `match` chạy analyzer lên từ khoá, `term` thì không. `text` bị cắt thành token để tìm, `keyword` giữ nguyên để lọc, sắp xếp, đếm.
4. Lọc là câu hỏi có/không, không cần điểm; và phải lọc trước khi đếm, phân trang thì số liệu mới đúng và không lộ dữ liệu.
5. Document chỉ tìm được sau lần refresh kế tiếp, mặc định khoảng một giây. Với `w-search` còn cộng thêm thời gian sự kiện đi qua RabbitMQ.
6. Nó không có transaction nhiều document như MongoDB, và tìm kiếm luôn trễ một nhịp. Nó hợp làm bản sao phục vụ tìm kiếm, dựng lại được từ dữ liệu gốc.
7. Dữ liệu ít, chỉ cần lọc theo field hoặc tìm đơn giản: index của MongoDB là đủ, đỡ phải vận hành và đồng bộ thêm một hệ thống.

</details>

## Những gì bạn vừa học sẽ nằm ở đâu trong `w-search`

| Bài | Trong `w-search` (bước 2) |
|---|---|
| 2, 3 | Analyzer không dấu cho task, dự án, bình luận |
| 5 | Lọc theo dự án mà người dùng được xem |
| 6, 10 | Ô tìm kiếm Ctrl/Cmd + K, có tô sáng |
| 7 | Bộ lọc kèm số lượng |
| 8 | Consumer sự kiện, chống ghi đè bằng version |
| 9 | Dựng lại index không gián đoạn |

## Dọn dẹp

```bash
docker compose stop      # tạm dừng, giữ dữ liệu
docker compose up -d     # chạy lại
docker compose down -v   # xoá sạch phòng thí nghiệm, kể cả dữ liệu
```

Chạy các lệnh này trong thư mục `knowledge-base/projects/elasticsearch`. Chúng chỉ tác động tới `es-lab`.

## Gặp trục trặc

| Hiện tượng | Cách xử lý |
|---|---|
| Kibana báo *server is not ready yet* | Chờ thêm một phút; vẫn vậy thì xem `docker compose logs kibana` |
| `elasticsearch` tự tắt, exit code 137 | Docker hết RAM; tắt bớt container khác |
| `resource_already_exists_exception` | Index đã có từ lần trước. Xoá: `DELETE /tasks_v1` rồi làm lại |
| Muốn làm lại từ đầu | `docker compose down -v` rồi `docker compose up -d` |
