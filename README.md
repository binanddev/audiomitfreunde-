# Audio mit Freunde

Phòng nghe MP3 đồng bộ trên trình duyệt. Nhập biệt danh, tạo phòng, tải các tệp MP3 rồi gửi liên kết cho bạn bè. Danh sách thành viên cập nhật khi có người vào hoặc rời phòng. Mỗi người bấm **Bật âm thanh** để bắt đầu nghe. Người vào giữa bài sẽ bắt kịp vị trí phát hiện tại.

Mọi thành viên có thể chọn một bài trong danh sách, phát, tạm dừng, tua và gỡ bài khỏi phòng. Mỗi phòng hỗ trợ tối đa 12 người, 10 tệp MP3 và 200 MB mỗi tệp. Có thể chọn nhiều tệp cùng lúc. Ứng dụng tải từng tệp theo thứ tự và hiển thị tiến độ. Không giới hạn thời lượng MP3.

## Chạy local

Cần Node.js 24. Từ thư mục dự án, chạy:

```sh
node server.js
```

Mở [http://localhost:3000](http://localhost:3000). Nếu Terminal chưa tìm thấy `node` và bạn dùng Node đi kèm ứng dụng Codex trên máy này, chạy `/usr/lib/chatgpt/resources/node server.js`.

## Triển khai lên Render Free

1. Đưa các tệp dự án lên kho Git mà Render có thể truy cập.
2. Trên Render, chọn **New → Blueprint** và kết nối kho chứa `render.yaml`. Blueprint dùng gói **Free** tại Singapore.
3. Sau khi deploy xong, mở URL `onrender.com` và thử một phòng trên hai thiết bị.

Nếu tạo Web Service thủ công, chọn runtime **Node**, gói **Free**, lệnh build `npm ci`, lệnh chạy `npm start` và health check `/health`. Ứng dụng tự dùng biến `PORT` của Render. [Cấu hình Blueprint](https://render.com/docs/blueprint-spec)

Render Free có thể ngủ sau 15 phút không có lưu lượng đến. Lần truy cập để đánh thức dịch vụ có thể mất khoảng một phút. Phòng và MP3 được lưu tạm và sẽ mất khi dịch vụ khởi động lại. [Giới hạn Render Free](https://render.com/docs/free)

## Kiến trúc

- Máy chủ ghi luồng tải lên vào đĩa tạm và phục vụ các khoảng byte bằng HTTP Range. Mỗi trình duyệt đệm, giải mã và phát bài đang chọn bằng trình phát HTML5. Người tải tệp có thể rời phòng sau khi tải xong. Cách trình duyệt đệm dữ liệu và vị trí tua quyết định lượng MP3 thực tế được tải xuống.
- Server-Sent Events mang thông tin thành viên, danh sách bài và trạng thái phát. Trình duyệt ước lượng độ lệch đồng hồ với máy chủ. Lệnh phát, dừng và tua dùng mốc chung từ 220 đến 710 ms sau khi máy chủ nhận, tùy độ trễ mạng của các thành viên. Trình phát tự hiệu chỉnh khi bị lệch. Độ lệch âm thanh thực tế phụ thuộc mạng, thiết bị và đường ra âm thanh.
- Máy chủ giữ tối đa 20 phòng, dọn phòng trống sau khoảng 30 phút và dùng tối đa 2 GiB cho MP3 trên toàn máy chủ. Dung lượng này bao gồm tệp đang tải lên. Ai có liên kết hoặc mã đều có thể vào phòng.
