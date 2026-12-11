# File Konektor MikroTik (`login.html` & `error.html`)

Folder ini berisi file konektor siap unggah ke MikroTik RouterOS untuk menghubungkan **Hotspot** dan **Web Proxy Isolir** ke server **DOiTWiFi-node**.

## Cara 1: Unduh Otomatis Per Router (Disarankan)
Buka panel **Pengaturan Umum** (`/simple/admin/settings`) atau **Router & Admin** (`/simple/admin/routers`), lalu klik tombol:
- **`⬇️ login.html`** (`/hotspot/login.php?r=<slug>&dl=1`) → otomatis terisi Brand, DNS Hotspot, Nomor WA, URL Portal Tagihan, dan API QRIS milik router tersebut.
- **`⬇️ error.html`** (`/error.php?r=<slug>&dl=1`) → ukuran `< 3 KB`, bebas karakter `$` agar diterima Web Proxy MikroTik, langsung mengarahkan pelanggan terisolir ke Portal Tagihan.

## Cara 2: Upload File Statis Manual
1. **Hotspot (`login.html`)**:
   - Edit variabel `SERVER_URL` (dan `ROUTER_SLUG` jika multi-router) di `mikrotik-files/login.html`.
   - Upload `login.html` (bersama `md5.js` jika memakai login CHAP) ke folder `hotspot/` pada MikroTik Files.
   - Tambahkan IP/Domain server DOiTWiFi-node di **IP → Hotspot → Walled Garden IP List** agar paket & QRIS dapat diakses sebelum login.
2. **Web Proxy Isolir (`error.html`)**:
   - Edit URL redirect `http://<IP-SERVER>:8000/Tagihan/index.php` di `mikrotik-files/error.html`.
   - Upload `error.html` ke folder `webproxy/` pada MikroTik Files.
   - Pastikan ukuran file tetap `< 3 KB` dan tidak mengandung karakter `$`.
