# Hải Đăng: hướng dẫn triển khai

Ứng dụng nhắn tin và gọi điện mã hoá đầu-cuối, chạy dạng PWA (cài ra màn hình chính của iPhone/iPad). Toàn bộ dữ liệu nằm trên tài khoản Supabase của bạn, và máy chủ chỉ lưu bản đã mã hoá.

## Cấu trúc thư mục

| Tệp | Vai trò |
|---|---|
| `index.html` | Toàn bộ ứng dụng (giao diện, mã hoá, nhắn tin, gọi điện). Phần **CẤU HÌNH** nằm ở đầu tệp |
| `sw.js` | Service worker: lưu giao diện để mở nhanh, nhận thông báo đẩy |
| `manifest.webmanifest`, `icons/` | Tên app và biểu tượng trên màn hình chính |
| `vendor/supabase.js` | Thư viện Supabase (đóng gói sẵn, không cần CDN) |
| `supabase/schema.sql` | Bảng dữ liệu và phân quyền (RLS) |
| `supabase/functions/*` | Mã nguồn các hàm máy chủ (đã triển khai) |
| `vercel.json` | Cấu hình Vercel (cache service worker, bảo mật) |

## Đã triển khai sẵn

| Thành phần | Nơi chạy |
|---|---|
| Giao diện (PWA) | Vercel, tự động triển khai lại mỗi lần đẩy code lên nhánh `main` của GitHub |
| Cơ sở dữ liệu | Supabase project `khao-sat-hai-dang`, các bảng có tiền tố `hd_` |
| Hàm máy chủ | `hd-signup` (tạo tài khoản), `hd-recover` (quên mật khẩu), `hd-notify` (thông báo đẩy) |
| Khoá VAPID | Bảng `hd_config` (chỉ máy chủ đọc được, không nằm trên GitHub) |

### Bật khôi phục mật khẩu qua email (tuỳ chọn)
1. Đăng ký miễn phí tại https://resend.com, rồi tạo API key.
2. Trong Supabase → SQL Editor, chạy:
   ```sql
   insert into hd_config(key,value) values ('resend_api_key','re_xxx...')
   on conflict (key) do update set value = excluded.value;
   ```
3. Nếu chưa xác minh tên miền riêng, Resend chỉ gửi được tới email đăng ký Resend. Muốn gửi cho mọi người, hãy xác minh tên miền trong Resend, rồi cập nhật `mail_from` (vd `Hải Đăng <no-reply@tenmien.vn>`).

## Cài lên iPhone / iPad

1. Mở link bằng **Safari**, nhấn nút **Chia sẻ**, chọn **Thêm vào MH chính**.
2. Mở app từ biểu tượng Hải Đăng, rồi **Tạo tài khoản** bằng tên người dùng và mật khẩu.
3. Vào **Cài đặt (bánh răng) → Thông báo đẩy**, rồi chọn **Cho phép**.
4. Nhắn tin: nhấn nút bút, gõ tên người dùng của người kia.

> Thông báo đẩy trên iPhone chỉ hoạt động khi mở app từ màn hình chính (iOS 16.4 trở lên).

## Nên làm: máy chủ TURN cho cuộc gọi

Không có TURN, cuộc gọi vẫn chạy trên cùng Wi-Fi hoặc phần lớn mạng nhà, nhưng có thể không kết nối được qua 4G hay mạng công ty. Đăng ký gói miễn phí tại https://www.metered.ca/stun-turn (hoặc Cloudflare Calls TURN), rồi điền vào `TURN` trong `HD_CONFIG`:

```js
TURN: [{ urls: 'turn:global.relay.metered.ca:443?transport=tcp', username: '...', credential: '...' }],
```

## Bảo mật hoạt động thế nào

- Mỗi tài khoản có một cặp khoá **ECDH P-256** tạo trên thiết bị. Mỗi cuộc trò chuyện dùng khoá **AES-256-GCM** suy ra từ hai khoá của hai người, nên máy chủ không thể đọc nội dung.
- Khoá riêng được mã hoá bằng mật khẩu (PBKDF2, 310.000 vòng) trước khi lưu dự phòng, nhờ đó đăng nhập máy mới vẫn đọc được tin cũ. Máy chủ **không bao giờ nhận mật khẩu gốc**.
- **Quên mật khẩu:** nếu đã đặt câu hỏi bảo mật, trả lời đúng là lấy lại được cả mật khẩu lẫn tin nhắn cũ (khoá riêng còn được mã hoá thêm một bản bằng câu trả lời). Nếu chỉ dùng email, bạn lấy lại được tài khoản, nhưng tin nhắn cũ sẽ không đọc lại được. Sai 5 lần thì tạm khoá khôi phục 15 phút.
- Tín hiệu cuộc gọi cũng được mã hoá; cuộc gọi WebRTC tự mã hoá DTLS-SRTP.
- Thông báo đẩy không chứa nội dung tin nhắn. Có thể bật "Ẩn tên người gửi".
- Khoá app: mở bằng mật khẩu tài khoản hoặc Face ID / Touch ID / vân tay; chọn tự khoá ngay, sau 1 phút hoặc 5 phút.
- Tin nhắn tự huỷ (1 giờ / 1 ngày / 7 ngày) và **mã an toàn** để xác minh người đối diện.

## Tính năng giống iMessage và FaceTime

**Nhắn tin**
- Gửi ảnh, video và tệp tối đa 25 MB (nút **+**, kéo thả hoặc dán). Ảnh được thu nhỏ để gửi nhanh, chạm vào để xem toàn màn hình, lưu hoặc chia sẻ. Tệp được mã hoá trên máy trước khi tải lên bucket riêng `hd-files`.
- Tin nhắn thoại: chạm micro để ghi, tối đa 2 phút.
- Nhấn giữ một tin nhắn để thả cảm xúc (❤️ 👍 👎 😂 ‼️ ❓), trả lời trích dẫn, sao chép, lưu tệp, sửa (trong 15 phút) hoặc thu hồi (trong 2 phút).
- Hiện "đang soạn tin…", đánh dấu "Đã xem", biểu tượng cảm xúc phóng to, link bấm được.

**Gọi điện**
- Bật camera giữa cuộc gọi thoại để chuyển sang gọi video.
- Chạm khung hình nhỏ để đổi khung chính và khung phụ, kéo khung nhỏ sang bất kỳ góc nào.
- Trong cuộc gọi video, chạm màn hình để ẩn/hiện các nút (tự ẩn sau 5 giây).

## Giới hạn của bản PWA

- Cuộc gọi đến khi app đang tắt chỉ hiện **thông báo** (không đổ chuông toàn màn hình như FaceTime). Nhấn vào thông báo trong vòng 45 giây để bắt máy.
- Hiện hỗ trợ trò chuyện 1-1, chưa có nhóm chat. Tệp đính kèm của tin nhắn tự huỷ vẫn còn trong bucket (đã mã hoá) cho tới khi được dọn.
- Đổi mật khẩu, đổi câu hỏi bảo mật hay email sau khi đã tạo tài khoản chưa có trong bản này.

---
Powered by **Hải Đăng**
