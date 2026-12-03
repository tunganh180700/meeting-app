# meeting-app

Ứng dụng họp trực tuyến đơn giản bằng WebRTC, cho phép người dùng tạo phòng họp và mời người khác tham gia qua liên kết chia sẻ.

## Chức năng chính

### Tạo phòng họp
- Người dùng mở trang chủ và nhấn **Create & join** để tạo một phòng họp mới.
- Hệ thống tự sinh một **mã phòng ngẫu nhiên** (room id) và thêm vào URL dưới dạng `#<room-id>`.
- Người tạo phòng trở thành **chủ phòng (host)**.

### Tham gia phòng họp
- Người được mời chỉ cần mở liên kết chia sẻ (URL có chứa mã phòng).
- Màn hình hiển thị **Join meeting** cùng với mã phòng đã được mời.
- Nhập tên hiển thị rồi nhấn **Join** để vào phòng.

### Kiểm tra thiết bị trước khi vào phòng
- Trước khi tham gia, người dùng có thể **xem trước camera**, **kiểm tra micro** bằng thanh đo mức âm thanh, và **nhập tên hiển thị**.
- Có thể bật/tắt camera và micro ngay tại màn hình chờ; lựa chọn này được giữ lại khi vào phòng.
- Mặc định **camera tắt** khi vừa vào phòng để bảo vệ quyền riêng tư.

### Trong phòng họp
- Hiển thị video và âm thanh của tất cả thành viên theo dạng lưới (mesh WebRTC).
- Nút điều khiển: **tắt/bật micro**, **tắt/bật camera**, **rời phòng**.
- Nút **Copy** để sao chép liên kết phòng và mời thêm người.

### Rời phòng và kết thúc phòng
- Khi một thành viên rời phòng, những người còn lại vẫn tiếp tục cuộc họp.
- Khi **chủ phòng rời phòng**, toàn bộ thành viên sẽ nhận được thông báo **"The host ended the meeting."** và tự động bị đưa ra khỏi phòng.
- Mã phòng được **xóa khỏi URL** sau khi rời, tránh việc tái sử dụng phòng đã kết thúc.

## Công nghệ sử dụng
- **Node.js** + **Express** cho máy chủ HTTP tĩnh.
- **Socket.IO** làm kênh báo hiệu (signaling) giữa các trình duyệt.
- **WebRTC** (mesh, perfect negotiation pattern) để truyền video/âm thanh ngang hàng.

## Chạy dự án
```bash
npm install
npm start
```
Mở trình duyệt tại `http://localhost:3000`.

## Deploy lên Vercel
Dự án đã có sẵn cấu hình Vercel:
- `public/` được phục vụ làm static site.
- `api/socket.js` là Vercel Function export một HTTP server chạy Socket.IO (cần bật **Fluid compute**; chỉ dùng transport **websocket**).
- `vercel.json` rewrite `/api/socket/*` tới function trên.
- Kết nối WebSocket bị ngắt khi function đạt `maxDuration` (300 giây).

Chỉ cần `git push` lên repo đã kết nối với Vercel, hoặc chạy `vercel --prod`.

**Lưu ý quan trọng:** Vercel dùng serverless nên mỗi instance giữ `rooms` riêng trong bộ nhớ. Nếu lưu lượng tăng và Vercel chạy nhiều instance song song, hai người dùng cùng phòng có thể rơi vào instance khác nhau và không thấy nhau. Với ứng dụng production thực sự, nên deploy `server.js` lên nền tảng có Node persistent (Render, Railway, Fly.io...) thay vì Vercel.
