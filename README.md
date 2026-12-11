# DOiTWiFi Node.js (MikroTik Container Edition — Phase 1)

Konversi ringan & hemat memori dari `DOiTWIFi` (PHP) ke **Node.js 22 Alpine** menggunakan SQLite bawaan (`node:sqlite`), pure-JS RouterOS API client, dan hanya **1 dependensi** (`bcryptjs`).

## Fitur Phase 1 (Aktif)
- **Auth & Multi-Router Session**: `/simple/login`, `/simple/do-login`, `/simple/logout`, rate-limit 5 percobaan, switcher router Super Admin.
- **Portal Tagihan & Shop QRIS**: `/Tagihan/index.php`, `/shop/api.php` (`config`, `get_paket`, `search`, `pay`, `buy`, `status`, `refresh`, `ticket`).
- **PayHook Webhook & Atomic Settlement**: `POST /shop/webhook.php` (verifikasi HMAC-SHA256 opsional, auto-match nominal unik QRIS, atomic claim, auto-lunas queue / generate voucher / topup saldo seller).
- **PPP Auto-Invoice & Voucher Redeem**: `/shop/ppp.php`.
- **Internal Admin RPC**: `/simple/rpc/sessions`, `/simple/rpc/mikrotik`.
- **Admin Core Panels**:
  - Dashboard Monitoring Pro (`/simple/admin`)
  - Pengaturan Umum (`/simple/admin/settings`)
  - Agenda & Deposit Live (`/simple/admin/agenda`)
  - Hotspot Active / Users / Profiles / Hosts / IP Bindings (`/simple/admin/hotspot/*`)
  - PPPoE Secrets (`/simple/admin/pppoe`), Static/AP Netwatch (`/simple/admin/static`), ACS (`/simple/admin/acs`)
  - Income (`/simple/admin/income`), Tagihan Bulanan (`/simple/admin/billing`), Public HMAC Invoice (`/simple/invoice`)
  - Orders (`/simple/admin/orders`), Payment Gateway (`/simple/admin/gateway`), QRIS Converter (`/simple/admin/qris`)
  - Seller CRUD & Topup (`/simple/admin/sellers`), Router list (`/simple/admin/routers`), About (`/simple/admin/about`)
- **Seller Portal**: `/simple/seller` & `/simple/seller/api`.
- **Telegram Bot (Dual Mode)**: Webhook `POST /simple/bot/webhook` & opsional Long-Polling (`ENABLE_BOT=true`, `telegram_bot_mode=polling`).
- **Healthcheck**: `/health`.

## Environment Variables
| Variabel | Default | Keterangan |
|---|---|---|
| `PORT` | `3000` | Port HTTP server |
| `TZ` | `Asia/Jakarta` | Zona waktu WIB |
| `STORAGE_DIR` | `/app/storage` | Lokasi `app.sqlite` & `order.sqlite` |
| `ENABLE_BOT` | `true` | Aktifkan loop polling saat mode bot = `polling` |

## Migrasi Database Produksi di MikroTik
Saat siap memakai data produksi penuh, Anda cukup menyalin (atau me-mount) `/KWHotspot/storage/app.sqlite` & `order.sqlite` ke `/container/doitwifi-node-app/storage/`.
