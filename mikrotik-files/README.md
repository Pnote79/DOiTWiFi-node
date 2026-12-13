# File Konektor MikroTik (`hotspot.zip`, `login.html` & `error.html`)

Folder ini berisi file konektor siap unggah ke MikroTik RouterOS untuk menghubungkan **Hotspot** dan **Web Proxy Isolir** ke server **DOiTWiFi-node**.

## Cara 1: Unduh Otomatis Per Router / Slug Portal (Disarankan)
Buka panel **Pengaturan Umum** (`/simple/admin/settings`) atau **Router & Admin** (`/simple/admin/routers` → kolom **Slug Portal**), lalu klik tombol:
- **`📦 hotspot.zip`** (`/hotspot/download.zip?r=<slug>`) → mengunduh arsip `hotspot-<slug>.zip` berisi folder lengkap `hotspot/` (HTML, CSS, JS, font, gambar, XML) yang sudah otomatis terisi Brand, Slug Router, DNS Hotspot, Nomor WA, URL Portal Tagihan, dan API QRIS milik router tersebut. Ekstrak lalu unggah folder `hotspot/` ke MikroTik Files.
- **`⬇️ login.html`** (`/hotspot/login.php?r=<slug>&dl=1`) → file `login.html` tunggal (standalone) siap pakai untuk router tersebut.
- **`⬇️ error.html`** (`/error.php?r=<slug>&dl=1`) → ukuran `< 3 KB`, bebas karakter `$` agar diterima Web Proxy MikroTik, langsung mengarahkan pelanggan terisolir ke Portal Tagihan.

## Cara 2: Unduh File Statis Manual
1. **Folder Hotspot Lengkap (`mikrotik-files/hotspot.zip`)**:
   - Arsip ZIP siap unduh berisi folder `hotspot/` lengkap dari template `public/hotspot/`.
   - Ekstrak lalu sesuaikan konfigurasi `window.HOTSPOT_CONFIG` di `hotspot/login.html` (jika tidak memakai unduhan otomatis per slug), lalu unggah folder `hotspot/` ke MikroTik Files.
2. **Hotspot (`login.html`)**:
   - Edit variabel `SERVER_URL` (dan `ROUTER_SLUG` jika multi-router) di `mikrotik-files/login.html`.
   - Upload `login.html` (bersama `md5.js` jika memakai login CHAP) ke folder `hotspot/` pada MikroTik Files.
   - Tambahkan IP/Domain server DOiTWiFi-node di **IP → Hotspot → Walled Garden IP List** agar paket & QRIS dapat diakses sebelum login.
3. **Web Proxy Isolir (`error.html`)**:
   - Edit URL redirect `http://<IP-SERVER>:8000/Tagihan/index.php` di `mikrotik-files/error.html`.
   - Upload `error.html` ke folder `webproxy/` pada MikroTik Files.
   - Pastikan ukuran file tetap `< 3 KB` dan tidak mengandung karakter `$`.
