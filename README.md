# ZT-ServerOps

Đồ án cơ sở ngành này xây dựng hệ thống giám sát máy chủ đa nền tảng, gửi cảnh báo qua Telegram và hỗ trợ Web SSH qua mạng riêng WireGuard.
Hệ thống gồm Agent viết bằng Go, Gateway dùng Fastify và TypeScript, giao diện React và cơ sở dữ liệu PostgreSQL.

Chạy thử từ thư mục gốc với Docker Compose và Python 3

```bash
python3 deploy/scripts/demo.py up
```

Tài liệu chi tiết trong [Nhom_09_ĐACSN.docx](Nhom_09_ĐACSN.docx).
