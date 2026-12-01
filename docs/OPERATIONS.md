# Vận hành và khôi phục

## Xác định bản bàn giao

Chạy từ repo đã review/commit. Manifest chứa SHA256 source/migration và image
ID; không chứa `.env`, khóa hoặc cấu hình container. Một tag image có thể
thay đổi; khi đối chiếu dùng ID/digest trong manifest, không chỉ tên tag.

```sh
python3 deploy/scripts/release_manifest.py --require-clean \
  --image zt-serverops-gateway:RELEASE_TAG \
  --image zt-serverops-proxy:RELEASE_TAG \
  --image zt-serverops-wireguard:RELEASE_TAG \
  --image postgres:16-alpine --output /tmp/zt-release.json
```

`--require-clean` từ chối source chưa commit. Khi khảo sát có thể bỏ cờ này;
manifest ghi `dirty: true`, không coi commit đơn lẻ là toàn bộ bản đang chạy.
Runtime cần build từ source tương ứng; manifest tự nó không chứng minh image
đã được build từ commit ấy. Không hot-copy `dist` vào container để tạo bản
bàn giao không tái dựng được.

## Sao lưu Compose

Thực hiện trên Gateway trong repo đúng phiên bản. `keys/` phải chứa env được
chọn, khóa WireGuard/Bastion, bundle và cấu hình riêng cần giữ. Mã nguồn,
Compose/Caddy và systemd theo Git; mọi cấu hình sửa ngoài Git phải có bản riêng
trong vùng sao lưu hoặc ghi nhận đường khôi phục. Bộ cài native dùng quy trình
riêng trong `deploy/RECOVERY.md`.

Tạo thư mục cha trên ổ riêng, quyền `0700`. Không đặt backup trong repo.
Ví dụ dưới đây dùng `/media/private/zt-backups`; thay bằng ổ đã có thật:

```sh
python3 deploy/scripts/recovery.py backup --project zt_ec2 \
  --env-file keys/ec2.env --config-dir keys \
  --output /media/private/zt-backups/before-upgrade-20261116
python3 deploy/scripts/recovery.py verify \
  --backup /media/private/zt-backups/before-upgrade-20261116
```

`pg_dump` lấy snapshot DB nhất quán; không dừng Gateway hoặc xóa volume.
Backup có `database.dump`, `config.tar`, `manifest.json` với checksum. Thư mục
`0700`, archive/manifest `0600`; cấu hình khôi phục `0600` hoặc giữ `0400`
nếu nguồn là tệp chỉ đọc; từ chối symlink/ghi đè. Lệnh chỉ in kết quả an toàn, không
in cấu hình hay output lỗi PostgreSQL. **Archive chứa bí mật dạng đọc được**,
quyền file không thay thế mã hóa ổ đĩa; sao chép sang nơi bảo vệ ngoài EC2 và
kiểm checksum sau chép. Không đưa vào Git/artifact CI/chia sẻ công khai.

DB và cấu hình là hai lượt đọc, không phải snapshot nguyên tử chung: tránh
đăng ký/đổi khóa, thu hồi Worker hoặc cập nhật cấu hình trong lúc sao lưu. Xem hướng
dẫn thu hồi và gỡ máy an toàn tại [deploy/automation/README.md](file:///home/mowftee/Projects/trust-me-bro/deploy/automation/README.md). Không cam kết RPO
nếu chưa có lịch sao lưu và kiểm bản sao ngoài máy.

## Diễn tập khôi phục, không ghi vào DB đang chạy

```sh
python3 deploy/scripts/recovery.py restore \
  --backup /media/private/zt-backups/before-upgrade-20261116 \
  --output-config /media/private/zt-backups/restored-check-20261116
```

Công cụ tạo PostgreSQL **mới**, network `none`, không publish port; xác minh
restore thành công và đếm các bảng users/nodes/alerts/audit/schema migrations.
Container kiểm tra được xóa cùng volume sau khi xong. Config được phục hồi
vào thư mục mới `0700`, không ghi đè thư mục đang dùng. `RESTORE-RESULT.json`
ghi loại bằng chứng; kiểm DB không đồng nghĩa đã đăng nhập Dashboard/Web SSH.

Tùy chọn `--container zt_recovery_demo --keep-container` giữ DB lab để xem
thêm. Tên bắt buộc có prefix `zt_recovery_`, container tồn tại bị từ chối.
PG tạm dùng trust chỉ trong namespace cô lập; không expose/network-connect
container này. Đóng nó bằng `docker rm -fv zt_recovery_demo` sau khi kiểm.

## Khôi phục dịch vụ sau mất máy

1. Chuẩn bị máy mới, checkout đúng commit và kiểm image ID/migration manifest.
   Giữ Gateway cũ tắt trong bước chuyển danh tính; không chạy hai Gateway với
   cùng khóa/IP một cách tùy tiện.
2. Chép backup riêng tư, chạy `verify` rồi diễn tập `restore` ở trên; đối chiếu
   số bảng, danh tính node và cấu hình cần thiết. Không đưa secrets vào log.
3. Khôi phục keys/env vào vị trí mới, giữ mode `0700/0600` và Bastion private
   key `0400` với đúng owner mà Gateway đọc được. Chọn Compose project và volume
   mới; không `down -v` dự án đang dùng.
4. Với cutover thật, tạo DB mới của Compose rồi dùng `pg_restore --exit-on-error`
   từ dump đã kiểm; phải có các role `zt_admin`, `zt_app`, `zt_maintenance` trước
   khi restore ACL. Dùng DB owner; không chạy restore bằng role ứng dụng.
   Công cụ diễn tập cố ý không cung cấp lệnh ghi đè DB có sẵn.
5. Chạy provisioner bình thường để cấp lại mật khẩu role từ env riêng; role
   app/maintenance của diễn tập là `NOLOGIN`, không có mật khẩu trong dump role.
   Chạy migrator đúng image nếu có migration mới, rồi Gateway **và WireGuard
   helper cùng nhau** để namespace khớp; Caddy/Postgres giữ đúng cấu hình.
6. Kiểm health, pin/handshake, đăng nhập mới, Admin/Viewer, Web SSH, telemetry
   và kiểm service tự chạy. JWT/phiên cũ trong snapshot có thể cần thu hồi;
   quyết định rõ trước khi mở truy cập. Chuyển endpoint/DNS chỉ theo phạm vi
   được duyệt; không tự đổi Cloudflare trong đợt cải thiện này.
7. Ghi kết quả, giữ backup trước cutover. Nếu lỗi, dừng bản mới và quay lại
   image/config/DB cũ đã bảo toàn; không trộn schema mới với image cũ.

Bước cutover cần thực hiện và kiểm riêng trên máy mới; diễn tập DB không tự
xác nhận toàn bộ hệ thống đã khôi phục.

## Quy trình nâng cấp EC2 (hỗ trợ migration 017 và hai chế độ)

Áp dụng khi nâng cấp Gateway đang vận hành (ví dụ cụm `zt_ec2` với `keys/ec2.env`); **không** chạy lên TV Box đang hoạt động. Thực hiện theo đúng thứ tự:

1. **Kiểm tra phiên bản & trạng thái nguồn**:
   - Xác minh commit sạch trên máy build và tạo manifest đối chiếu (`python3 deploy/scripts/release_manifest.py --require-clean ...`).
   - Ghi nhận trạng thái các nút đang chạy hiện tại (`ACTIVE / HEALTHY`).
2. **Sao lưu PostgreSQL và cấu hình trước nâng cấp**:
   ```sh
   python3 deploy/scripts/recovery.py backup --project zt_ec2 \
     --env-file keys/ec2.env --config-dir keys \
     --output /media/private/zt-backups/before-017-YYYYMMDD
   python3 deploy/scripts/recovery.py verify \
     --backup /media/private/zt-backups/before-017-YYYYMMDD
   ```
3. **Cập nhật Gateway & áp dụng migration `017`**:
   - Build/nạp image mới cho `gateway` và `proxy` (không xóa volume `zt_postgres_data`).
   - Chạy `migrator` để áp dụng `017_node_access_mode.sql` và `provisioner` để giữ quyền `zt_app` / `zt_maintenance`.
   - Recreate `gateway` (và `wireguard_gateway` nếu cần gắn lại `network_mode: service:gateway`).
4. **Đối chiếu nút cũ & TV Box**:
   - Kiểm tra `/readyz` trả HTTP 200, Dashboard hiển thị đầy đủ nút cũ với IP WireGuard, định danh, lịch sử và mặc định `REMOTE_MANAGE`.
   - Kiểm tra TV Box từ Gateway (chỉ đối chiếu trạng thái `HEALTHY` và heartbeat trên Dashboard/API, không SSH hay can thiệp vào TV Box).
   - Thử mở Web SSH với `ADMIN` trên một nút `REMOTE_MANAGE` cũ để xác nhận không hồi quy.
5. **Thử một nút mới theo chế độ mới**:
   - Tạo một lời mời thử `--access-mode MONITOR_ONLY`, ghép một nút lab riêng, xác nhận gửi telemetry bình thường và Gateway chặn `POST /api/bastion/ticket` (`403 NODE_MONITOR_ONLY`).
6. **Tiêu chí tiếp tục hoặc quay lại (Rollback)**:
   - **Tiếp tục**: `/readyz` 200, toàn bộ nút cũ giữ nguyên trạng thái `HEALTHY`, nút thử nghiệm hoạt động đúng chế độ.
   - **Quay lại**:
     - Nếu **chưa** phát hành lời mời hoặc đăng ký nút `MONITOR_ONLY`, có thể hạ cấp image Gateway về bản trước (vì hàm SQL 8 tham số và mặc định `REMOTE_MANAGE` vẫn tương thích).
     - Nếu **đã** phát hành lời mời hoặc đăng ký nút `MONITOR_ONLY` (tồn tại bản ghi `ssh_username IS NULL` hoặc `host_key_fingerprint IS NULL`), **KHÔNG** hạ cấp mỗi mã nguồn Gateway về bản cũ; bắt buộc phải thu hồi/gỡ sạch mọi bản ghi `MONITOR_ONLY` hoặc khôi phục lại snapshot PostgreSQL từ bước 2 (lưu ý dữ liệu telemetry/audit phát sinh sau thời điểm sao lưu sẽ mất theo snapshot).
