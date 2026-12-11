/**
 * ==========================================================================
 * netmap.js — Engine Peta Jaringan Interaktif DOiTWiFi (Leaflet)
 * Fitur:
 *  - Mapping Server/OLT, ODC, ODP (slot port), Tiang/JC, AP Hotspot, Pelanggan
 *  - Gambar jalur kabel multi-titik (Backbone, Distribusi, Dropcore, Wireless) + hitung meter
 *  - Drag marker untuk koreksi GPS, Ambil Lokasi GPS HP, Navigasi Google Maps
 *  - Import pelanggan langsung dari MikroTik (PPPoE / Simple Queue)
 *  - Bisa dipanggil dari Admin Map (/simple/admin/map) maupun Dashboard Teknisi (/simple/teknisi)
 * ==========================================================================
 */
(function (global) {
    'use strict';

    const TYPE_META = {
        server:    { label: 'Server / OLT', ico: '🖥️', color: '#0f172a' },
        odc:       { label: 'ODC',          ico: '🗄️', color: '#7c3aed' },
        odp:       { label: 'ODP',          ico: '📡', color: '#2563eb' },
        tiang:     { label: 'Tiang / JC',   ico: '🗼', color: '#d97706' },
        ap:        { label: 'AP Hotspot',   ico: '📶', color: '#0891b2' },
        pelanggan: { label: 'Pelanggan',    ico: '🏠', color: '#16a34a' }
    };

    const LINK_META = {
        backbone:   { label: 'Backbone (Server→ODC)', color: '#dc2626', weight: 5, dash: null },
        distribusi: { label: 'Distribusi (ODC→ODP)',  color: '#2563eb', weight: 4, dash: null },
        dropcore:   { label: 'Dropcore (ODP→Rumah)',  color: '#16a34a', weight: 2.5, dash: null },
        wireless:   { label: 'Wireless / PtP',        color: '#f59e0b', weight: 3, dash: '7, 7' }
    };

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
        ));
    }

    function haversineMeters(points) {
        if (!Array.isArray(points) || points.length < 2) return 0;
        const R = 6371000;
        let tot = 0;
        for (let i = 1; i < points.length; i++) {
            const p1 = points[i - 1], p2 = points[i];
            const dLat = (p2[0] - p1[0]) * Math.PI / 180;
            const dLon = (p2[1] - p1[1]) * Math.PI / 180;
            const a = Math.sin(dLat / 2) ** 2
                + Math.cos(p1[0] * Math.PI / 180) * Math.cos(p2[0] * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
            tot += R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
        }
        return Math.round(tot * 10) / 10;
    }

    function fmtMeters(m) {
        const v = Number(m) || 0;
        return v >= 1000 ? `${(v / 1000).toFixed(2)} km` : `${Math.round(v)} m`;
    }

    function buildPinIcon(node, liveInfo, isMoving = false) {
        const meta = TYPE_META[node.type] || TYPE_META.odp;
        const effStatus = liveInfo ? liveInfo.live_state : (node.status || 'aktif');
        const stCls = effStatus && effStatus !== 'aktif' ? ` s-${effStatus}` : '';
        const mvCls = isMoving ? ' is-moving' : '';
        let tag = '';
        if (isMoving) {
            tag = '<span class="nm-pin-tag" style="background:#f59e0b;color:#fff;">GESER</span>';
        } else if ((node.type === 'odp' || node.type === 'odc') && Number(node.capacity) > 0) {
            const capOffCls = effStatus === 'gangguan' ? ' live-off' : '';
            tag = `<span class="nm-pin-tag${capOffCls}">${Number(node.used_ports) || 0}/${Number(node.capacity)}</span>`;
        } else if (liveInfo) {
            if (liveInfo.live_state === 'aktif') {
                tag = `<span class="nm-pin-tag live-on">${liveInfo.source === 'netwatch' ? 'UP' : 'ON'}</span>`;
            } else if (liveInfo.live_state === 'gangguan') {
                tag = `<span class="nm-pin-tag live-off">${liveInfo.source === 'netwatch' ? 'DOWN' : 'OFF'}</span>`;
            }
        } else if (effStatus === 'gangguan') {
            tag = '<span class="nm-pin-tag live-off">OFF</span>';
        }
        return L.divIcon({
            className: 'nm-pin-wrap',
            html: `<div class="nm-pin t-${esc(node.type)}${stCls}${mvCls}"><span class="ico">${meta.ico}</span>${tag}</div>`,
            iconSize: [34, 34],
            iconAnchor: [17, 34],
            popupAnchor: [0, -34]
        });
    }

    function createController(cfg) {
        const root = typeof cfg.container === 'string' ? document.querySelector(cfg.container) : cfg.container;
        if (!root) return null;
        root.classList.add('nm-fs-root');

        const apiUrl = cfg.apiUrl;
        const csrf   = cfg.csrf || '';
        const defaultCenter = cfg.defaultCenter || [-6.9175, 107.6191];
        const defaultZoom   = cfg.defaultZoom || 15;

        let savedAutoSec = 15;
        try {
            const rawSec = localStorage.getItem('doit_netmap_auto_sec');
            if (rawSec !== null && !Number.isNaN(Number(rawSec))) {
                savedAutoSec = Math.max(0, Number(rawSec));
            }
        } catch (e) {}

        const state = {
            nodes: [],
            links: [],
            summary: {},
            mode: 'view', // 'view' | 'add_node' | 'draw_link' | 'move_node'
            addType: 'odp',
            drawType: 'distribusi',
            drawPoints: [],
            drawFromId: null,
            drawToId: null,
            movingNodeId: 0,
            movingDraft: null,
            pendingPrefill: null,
            filters: { server: true, odc: true, odp: true, tiang: true, ap: true, pelanggan: true, links: true },
            listTab: 'nodes',
            search: '',
            mtClients: [],
            mtCounts: {},
            mtSource: 'all',
            mtUnmappedOnly: false,
            qpSource: 'all',
            liveByNode: {},
            liveSummary: null,
            liveCheckedAt: '',
            hasFitted: false,
            autoSec: savedAutoSec,
            lastAutoSec: savedAutoSec > 0 ? savedAutoSec : 15,
            isFullscreen: false
        };

        root.innerHTML = `
        <div class="nm-wrap">
            <div class="nm-kpi-grid">
                <div class="nm-kpi"><div class="nm-kpi-lbl">🖥️ Server / OLT</div><div class="nm-kpi-val" data-kpi="server">0</div><div class="nm-kpi-sub">POP &amp; ODC: <b data-kpi="odc">0</b></div></div>
                <div class="nm-kpi"><div class="nm-kpi-lbl">📡 Total ODP</div><div class="nm-kpi-val" data-kpi="odp">0</div><div class="nm-kpi-sub">Port: <b data-kpi="odp_ports">0/0</b></div></div>
                <div class="nm-kpi"><div class="nm-kpi-lbl">🏠 Pelanggan</div><div class="nm-kpi-val" data-kpi="pelanggan">0</div><div class="nm-kpi-sub">Tiang/AP: <b data-kpi="tiang_ap">0</b></div></div>
                <div class="nm-kpi"><div class="nm-kpi-lbl">🧵 Jalur Kabel</div><div class="nm-kpi-val" data-kpi="links">0</div><div class="nm-kpi-sub">Total: <b data-kpi="length">0 m</b></div></div>
                <div class="nm-kpi"><div class="nm-kpi-lbl">⚠️ Gangguan</div><div class="nm-kpi-val" style="color:#dc2626;" data-kpi="gangguan">0</div><div class="nm-kpi-sub">Perlu penanganan</div></div>
                <div class="nm-kpi"><div class="nm-kpi-lbl">🛰️ GPS Lapangan</div><div class="nm-kpi-val" style="font-size:14px;margin-top:6px;"><button type="button" class="nm-btn nm-btn-primary" style="width:100%;" data-act="gps">📍 Lokasi Saya</button></div></div>
            </div>

            <div class="nm-toolbar">
                <div class="nm-tool-group">
                    <button type="button" class="nm-btn active" data-mode="view">👆 Lihat / Edit</button>
                    <select class="nm-select" data-el="add-type" title="Jenis titik yang akan ditambahkan">
                        <option value="server">🖥️ Server / OLT</option>
                        <option value="odc">🗄️ ODC</option>
                        <option value="odp" selected>📡 ODP</option>
                        <option value="tiang">🗼 Tiang / JC</option>
                        <option value="ap">📶 AP Hotspot</option>
                        <option value="pelanggan">🏠 Pelanggan</option>
                    </select>
                    <button type="button" class="nm-btn nm-btn-primary" data-mode="add_node">➕ Tambah Titik</button>
                    <select class="nm-select" data-el="draw-type" title="Jenis jalur kabel">
                        <option value="backbone">🔴 Backbone</option>
                        <option value="distribusi" selected>🔵 Distribusi</option>
                        <option value="dropcore">🟢 Dropcore</option>
                        <option value="wireless">🟠 Wireless</option>
                    </select>
                    <button type="button" class="nm-btn nm-btn-success" data-mode="draw_link">〰️ Gambar Jalur</button>
                </div>
                <div class="nm-tool-group">
                    <button type="button" class="nm-btn nm-btn-warn" data-act="import-mt">⚡ PPPoE &amp; Netwatch</button>
                    <button type="button" class="nm-btn" data-act="live-sync" title="Cek status online/offline PPPoE Active &amp; Netwatch">📡 Cek Live</button>
                    <div class="nm-auto-wrap" title="Auto refresh status peta &amp; MikroTik otomatis">
                        <button type="button" class="nm-btn nm-auto-btn" data-act="auto-toggle"><span class="nm-auto-dot"></span>Auto</button>
                        <select class="nm-select nm-auto-sel" data-el="auto-interval" title="Interval auto refresh">
                            <option value="0">Mati</option>
                            <option value="10">10d</option>
                            <option value="15">15d</option>
                            <option value="30">30d</option>
                            <option value="60">60d</option>
                        </select>
                    </div>
                    <span class="nm-live-pill" data-el="live-pill">📡 Menunggu cek live...</span>
                    <button type="button" class="nm-btn" data-act="fit">🎯 Fit</button>
                    <button type="button" class="nm-btn" data-act="fullscreen" title="Layar Penuh (Esc untuk keluar)">⛶ Layar Penuh</button>
                    <button type="button" class="nm-btn" data-act="reload" title="Muat ulang data peta">🔄</button>
                </div>
            </div>

            <div class="nm-mode-banner" data-el="banner">
                <span data-el="banner-text"></span>
                <div class="nm-tool-group" data-el="banner-actions"></div>
            </div>

            <div class="nm-main-grid">
                <div class="nm-canvas-card">
                    <div class="nm-map-el" data-el="map"></div>
                    <button type="button" class="nm-fs-fab" data-act="fullscreen-fab" title="Layar Penuh (Esc untuk keluar)">⛶</button>
                </div>
                <aside class="nm-side-panel">
                    <input type="text" class="nm-input" placeholder="🔍 Cari ODP, Server, Pelanggan, IP..." data-el="search">
                    <div class="nm-filter-chips" data-el="filters">
                        <span class="nm-chip on" data-f="server"><span class="dot" style="background:#0f172a"></span>Server</span>
                        <span class="nm-chip on" data-f="odc"><span class="dot" style="background:#7c3aed"></span>ODC</span>
                        <span class="nm-chip on" data-f="odp"><span class="dot" style="background:#2563eb"></span>ODP</span>
                        <span class="nm-chip on" data-f="tiang"><span class="dot" style="background:#d97706"></span>Tiang</span>
                        <span class="nm-chip on" data-f="ap"><span class="dot" style="background:#0891b2"></span>AP</span>
                        <span class="nm-chip on" data-f="pelanggan"><span class="dot" style="background:#16a34a"></span>Plg</span>
                        <span class="nm-chip on" data-f="links"><span class="dot" style="background:#ef4444"></span>Jalur</span>
                    </div>
                    <div class="nm-list-tabs">
                        <button type="button" class="nm-list-tab active" data-ltab="nodes">📍 Titik (<span data-cnt="nodes">0</span>)</button>
                        <button type="button" class="nm-list-tab" data-ltab="links">〰️ Jalur (<span data-cnt="links">0</span>)</button>
                    </div>
                    <div class="nm-list-scroll" data-el="list"></div>
                </aside>
            </div>
        </div>

        <!-- MODAL TAMBAH / EDIT TITIK -->
        <div class="nm-modal-bg" data-modal="node">
            <div class="nm-modal">
                <div class="nm-modal-hd">
                    <h3 data-el="node-modal-title">📍 Tambah Titik Jaringan</h3>
                    <button type="button" class="nm-close" data-close="node">×</button>
                </div>
                <form data-form="node">
                    <input type="hidden" name="id" value="0">
                    <div class="nm-quick-pick" data-el="quick-pick-box">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
                            <strong style="font-size:12.5px;color:#1e3a8a;">⚡ Isi Cepat dari PPPoE Secret (Name) / Netwatch (Comment)</strong>
                            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                <div class="nm-qp-tabs" data-el="qp-tabs">
                                    <button type="button" class="nm-qp-tab active" data-qpsrc="all">Semua</button>
                                    <button type="button" class="nm-qp-tab" data-qpsrc="pppoe">🔑 PPPoE</button>
                                    <button type="button" class="nm-qp-tab" data-qpsrc="netwatch">📡 Netwatch</button>
                                    <button type="button" class="nm-qp-tab" data-qpsrc="queue">📋 Queue</button>
                                </div>
                                <button type="button" class="nm-btn" style="padding:4px 9px;font-size:11.5px;" data-act="qp-load">🔄 Muat</button>
                            </div>
                        </div>
                        <div class="nm-qp-controls">
                            <div class="nm-qp-search-row">
                                <input type="text" class="nm-input" placeholder="🔍 Cari Name PPPoE, Comment Netwatch, IP Address, atau Profil..." data-el="qp-filter" autocomplete="off">
                            </div>
                            <select class="nm-qp-select" data-el="qp-select">
                                <option value="">— Pilih PPPoE Secret (Name) atau Host Netwatch (Comment) —</option>
                            </select>
                        </div>
                    </div>
                    <div class="nm-form-grid">
                        <div class="nm-fg">
                            <label>Jenis Titik</label>
                            <select name="type">
                                <option value="server">🖥️ Server / POP / OLT</option>
                                <option value="odc">🗄️ ODC (Splitter Utama)</option>
                                <option value="odp">📡 ODP (Optical Distribution Point)</option>
                                <option value="tiang">🗼 Tiang / Joint Closure</option>
                                <option value="ap">📶 Access Point / Hotspot</option>
                                <option value="pelanggan">🏠 Pelanggan / ONT</option>
                            </select>
                        </div>
                        <div class="nm-fg">
                            <label>Kode (kosong = otomatis)</label>
                            <input type="text" name="code" placeholder="Mis. ODP-01 / PLG-015">
                        </div>
                        <div class="nm-fg full">
                            <label>Nama Titik / Pelanggan *</label>
                            <input type="text" name="name" required placeholder="Contoh: ODP RT 03 Masjid / Budi Santoso">
                        </div>
                        <div class="nm-fg">
                            <label>Uplink / Induk (Server / ODC / ODP)</label>
                            <select name="parent_id"></select>
                        </div>
                        <div class="nm-fg">
                            <label>Status</label>
                            <select name="status">
                                <option value="aktif">🟢 Aktif / Normal</option>
                                <option value="gangguan">🔴 Gangguan / LOS</option>
                                <option value="maintenance">🟡 Maintenance</option>
                                <option value="nonaktif">⚪ Nonaktif</option>
                            </select>
                        </div>
                        <div class="nm-fg">
                            <label>Kapasitas Port (ODC/ODP)</label>
                            <input type="number" name="capacity" min="0" max="512" value="8">
                        </div>
                        <div class="nm-fg">
                            <label>No. Port ODP / Splitter</label>
                            <div style="display:grid;grid-template-columns:80px 1fr;gap:6px;">
                                <input type="number" name="port_no" min="0" max="512" placeholder="Port">
                                <input type="text" name="splitter" placeholder="1:8 / 1:16">
                            </div>
                        </div>
                        <div class="nm-fg">
                            <label>Latitude *</label>
                            <input type="text" name="lat" required>
                        </div>
                        <div class="nm-fg">
                            <label>Longitude *</label>
                            <div style="display:flex;gap:5px;">
                                <input type="text" name="lng" required>
                                <button type="button" class="nm-btn" data-act="fill-gps" title="Ambil GPS HP">📍</button>
                            </div>
                        </div>
                        <div class="nm-fg">
                            <label>No. WhatsApp (Pelanggan/PIC)</label>
                            <input type="text" name="phone" placeholder="0812xxxx">
                        </div>
                        <div class="nm-fg">
                            <label>IP / Username PPPoE</label>
                            <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;">
                                <input type="text" name="ip_address" placeholder="IP">
                                <input type="text" name="pppoe_user" placeholder="User">
                            </div>
                        </div>
                        <div class="nm-fg">
                            <label>Redaman Rx (dBm)</label>
                            <input type="text" name="optical_rx" placeholder="Mis. -19.2 dBm">
                        </div>
                        <div class="nm-fg">
                            <label>Alamat / Patokan Lokasi</label>
                            <input type="text" name="address" placeholder="Gang / RT / RW / Patokan">
                        </div>
                        <div class="nm-fg full">
                            <label>Catatan Teknis</label>
                            <textarea name="notes" rows="2" placeholder="Info tiang, jenis ONT, catatan kabel, dll."></textarea>
                        </div>
                        <div class="nm-fg full" data-el="auto-link-row">
                            <label style="display:flex;align-items:center;gap:7px;cursor:pointer;">
                                <input type="checkbox" name="auto_link" value="1" checked style="width:auto;">
                                <span>Otomatis tarik garis jalur kabel ke Induk (Uplink) bila dipilih</span>
                            </label>
                        </div>
                    </div>
                    <div class="nm-modal-ft">
                        <button type="button" class="nm-btn" data-act="start-move-node" style="margin-right:auto;background:#fef3c7;border-color:#f59e0b;color:#92400e;display:none;" title="Buka kunci pin & geser posisi titik ini di peta">✋ Geser Titik di Peta</button>
                        <button type="button" class="nm-btn" data-close="node">Batal</button>
                        <button type="submit" class="nm-btn nm-btn-primary">💾 Simpan Titik</button>
                    </div>
                </form>
            </div>
        </div>

        <!-- MODAL SIMPAN / EDIT JALUR KABEL -->
        <div class="nm-modal-bg" data-modal="link">
            <div class="nm-modal">
                <div class="nm-modal-hd">
                    <h3 data-el="link-modal-title">〰️ Simpan Jalur Kabel</h3>
                    <button type="button" class="nm-close" data-close="link">×</button>
                </div>
                <form data-form="link">
                    <input type="hidden" name="id" value="0">
                    <div class="nm-form-grid">
                        <div class="nm-fg full">
                            <label>Nama Jalur *</label>
                            <input type="text" name="name" required placeholder="Contoh: Jalur Distribusi ODC-01 → ODP-04">
                        </div>
                        <div class="nm-fg">
                            <label>Jenis Jalur</label>
                            <select name="link_type">
                                <option value="backbone">🔴 Backbone (Server ↔ ODC)</option>
                                <option value="distribusi">🔵 Distribusi (ODC ↔ ODP)</option>
                                <option value="dropcore">🟢 Dropcore (ODP ↔ Pelanggan)</option>
                                <option value="wireless">🟠 Wireless / PtP</option>
                            </select>
                        </div>
                        <div class="nm-fg">
                            <label>Status Jalur</label>
                            <select name="status">
                                <option value="aktif">🟢 Aktif</option>
                                <option value="gangguan">🔴 Putus / Gangguan</option>
                                <option value="maintenance">🟡 Maintenance</option>
                            </select>
                        </div>
                        <div class="nm-fg">
                            <label>Titik Awal (opsional)</label>
                            <select name="from_node_id"></select>
                        </div>
                        <div class="nm-fg">
                            <label>Titik Tujuan (opsional)</label>
                            <select name="to_node_id"></select>
                        </div>
                        <div class="nm-fg">
                            <label>Info Core / Kabel</label>
                            <input type="text" name="core_info" placeholder="Mis. 12C Tube Biru Core 2">
                        </div>
                        <div class="nm-fg">
                            <label>Warna Garis &amp; Panjang</label>
                            <div style="display:flex;align-items:center;gap:8px;">
                                <input type="color" name="color" value="#2563eb" style="width:46px;height:36px;padding:2px;">
                                <span data-el="link-len-preview" style="font-size:12.5px;font-weight:800;color:#0f172a;">0 m</span>
                            </div>
                        </div>
                        <div class="nm-fg full">
                            <label>Catatan Jalur</label>
                            <textarea name="notes" rows="2" placeholder="Lewat tiang PLN, belokan gang, dll."></textarea>
                        </div>
                    </div>
                    <div class="nm-modal-ft">
                        <button type="button" class="nm-btn" data-close="link">Batal</button>
                        <button type="submit" class="nm-btn nm-btn-success">💾 Simpan Jalur</button>
                    </div>
                </form>
            </div>
        </div>

        <!-- MODAL IMPORT PELANGGAN PPPOE & NETWATCH MIKROTIK -->
        <div class="nm-modal-bg" data-modal="mt">
            <div class="nm-modal" style="max-width:760px;">
                <div class="nm-modal-hd">
                    <h3>⚡ Tambah dari PPPoE Secret &amp; Tool Netwatch</h3>
                    <button type="button" class="nm-close" data-close="mt">×</button>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <input type="text" class="nm-input" style="flex:1;min-width:180px;" placeholder="Cari nama, username PPPoE, IP Netwatch, profile..." data-el="mt-search">
                    <button type="button" class="nm-btn nm-btn-primary" data-act="mt-refresh">🔍 Muat / Cari</button>
                </div>
                <div class="nm-mt-tabs" data-el="mt-tabs">
                    <button type="button" class="nm-mt-tab active" data-mtsrc="all">Semua</button>
                    <button type="button" class="nm-mt-tab" data-mtsrc="pppoe">🔑 PPPoE Secret</button>
                    <button type="button" class="nm-mt-tab" data-mtsrc="netwatch">📡 Netwatch</button>
                    <button type="button" class="nm-mt-tab" data-mtsrc="queue">📋 Simple Queue</button>
                    <label style="margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:700;color:#334155;cursor:pointer;">
                        <input type="checkbox" data-el="mt-unmapped"> Belum di Peta saja
                    </label>
                </div>
                <div style="font-size:11.5px;color:#64748b;margin-top:6px;" data-el="mt-info">Memuat daftar PPPoE Secret &amp; Netwatch dari MikroTik...</div>
                <div class="nm-mt-list" data-el="mt-list" style="max-height:340px;"></div>
                <div class="nm-modal-ft">
                    <button type="button" class="nm-btn" data-close="mt">Tutup</button>
                </div>
            </div>
        </div>

        <div class="nm-toast" data-el="toast"></div>
        `;

        const q = (sel) => root.querySelector(sel);
        const toastEl = q('[data-el="toast"]');
        let toastTimer = null;
        function toast(msg, type = 'ok') {
            toastEl.textContent = msg;
            toastEl.className = 'nm-toast ' + (type === 'err' ? 'err' : 'ok');
            toastEl.style.display = 'block';
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, 3600);
        }

        // Init Leaflet Map + Tile Switcher (Default: Satelit Esri)
        const satLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
            maxNativeZoom: 18, maxZoom: 20, attribution: '&copy; Esri World Imagery'
        });
        const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 20, attribution: '&copy; OpenStreetMap'
        });
        const darkLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
            maxZoom: 20, attribution: '&copy; CartoDB'
        });

        const map = L.map(q('[data-el="map"]'), {
            center: defaultCenter,
            zoom: defaultZoom,
            layers: [satLayer]
        });
        L.control.layers({
            '🛰️ Satelit (Esri)': satLayer,
            '🗺️ Jalan (OSM)': osmLayer,
            '🌙 Gelap (Dark)': darkLayer
        }, null, { position: 'topright' }).addTo(map);

        const nodeLayer = L.layerGroup().addTo(map);
        const linkLayer = L.layerGroup().addTo(map);
        const drawLayer = L.layerGroup().addTo(map);
        const gpsLayer  = L.layerGroup().addTo(map);

        let editingLinkPoints = [];
        let activeMovingMarker = null;
        let activeMovingAttached = [];
        let renderedLinksRef = [];
        const nodeMarkers = new Map();
        let openPopupNodeId = 0;
        let autoRefreshTimer = null;
        let liveBusy = false;
        let lastLiveSyncAt = 0;

        async function apiCall(action, method = 'GET', body = null) {
            const url = `${apiUrl}${apiUrl.includes('?') ? '&' : '?'}action=${encodeURIComponent(action)}`;
            const opts = { method, cache: 'no-store', headers: { 'Accept': 'application/json' } };
            if (method === 'POST') {
                opts.headers['Content-Type'] = 'application/json';
                if (csrf) opts.headers['X-CSRF-Token'] = csrf;
                opts.body = JSON.stringify(Object.assign({ csrf }, body || {}));
            }
            const res = await fetch(url, opts);
            const data = await res.json().catch(() => ({ ok: false, message: 'Respons server tidak valid.' }));
            if (!res.ok || !data.ok) {
                throw new Error(data.message || 'Gagal memproses permintaan.');
            }
            return data;
        }

        function setMode(mode) {
            state.mode = mode;
            root.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
            const banner = q('[data-el="banner"]');
            const bText  = q('[data-el="banner-text"]');
            const bActs  = q('[data-el="banner-actions"]');

            if (mode !== 'draw_link') {
                state.drawPoints = [];
                state.drawFromId = null;
                state.drawToId   = null;
                drawLayer.clearLayers();
            }

            if (mode !== 'move_node' && state.movingNodeId > 0) {
                state.movingNodeId = 0;
                state.movingDraft  = null;
                activeMovingMarker = null;
                activeMovingAttached = [];
                renderAll();
            }

            if (mode === 'add_node') {
                const tm = TYPE_META[state.addType] || TYPE_META.odp;
                const extra = state.pendingPrefill && state.pendingPrefill.name
                    ? ` untuk <b>${esc(state.pendingPrefill.name)}</b>`
                    : '';
                banner.className = 'nm-mode-banner show';
                bText.innerHTML = `📍 Mode Tambah <b>${esc(tm.label)}</b>${extra} — Klik lokasi di peta atau tekan tombol GPS.`;
                bActs.innerHTML = `
                    <button type="button" class="nm-btn nm-btn-primary" data-bact="gps-add">📍 Pakai GPS Saya</button>
                    <button type="button" class="nm-btn" data-bact="cancel">✖ Batal</button>
                `;
                q('[data-el="map"]').style.cursor = 'crosshair';
            } else if (mode === 'draw_link') {
                const lm = LINK_META[state.drawType] || LINK_META.distribusi;
                const len = fmtMeters(haversineMeters(state.drawPoints));
                banner.className = 'nm-mode-banner show draw';
                bText.innerHTML = `〰️ Mode Gambar <b>${esc(lm.label)}</b> — Klik titik berurutan mengikuti jalan/tiang (${state.drawPoints.length} titik · <b>${len}</b>).`;
                bActs.innerHTML = `
                    <button type="button" class="nm-btn" data-bact="undo">↩ Undo</button>
                    <button type="button" class="nm-btn nm-btn-success" data-bact="finish-link">✅ Selesai &amp; Simpan</button>
                    <button type="button" class="nm-btn" data-bact="cancel">✖ Batal</button>
                `;
                q('[data-el="map"]').style.cursor = 'crosshair';
            } else if (mode === 'move_node') {
                const mvNode = state.nodes.find((x) => Number(x.id) === Number(state.movingNodeId));
                const coordTxt = state.movingDraft
                    ? ` (<code>${state.movingDraft[0].toFixed(6)}, ${state.movingDraft[1].toFixed(6)}</code>)`
                    : '';
                banner.className = 'nm-mode-banner show move';
                bText.innerHTML = `✋ Mode Geser Titik: <b>${esc(mvNode ? mvNode.name : '')}</b>${coordTxt} — Seret pin kuning atau klik lokasi baru di peta. Jalur kabel otomatis ikut bergeser.`;
                bActs.innerHTML = `
                    <button type="button" class="nm-btn nm-btn-primary" data-bact="gps-move">📍 GPS Saya</button>
                    <button type="button" class="nm-btn nm-btn-success" data-bact="save-move">💾 Simpan Posisi</button>
                    <button type="button" class="nm-btn" data-bact="cancel">✖ Batal</button>
                `;
                q('[data-el="map"]').style.cursor = 'crosshair';
            } else {
                state.pendingPrefill = null;
                banner.className = 'nm-mode-banner';
                q('[data-el="map"]').style.cursor = '';
            }
        }

        function redrawTempLine() {
            drawLayer.clearLayers();
            if (!state.drawPoints.length) return;
            const lm = LINK_META[state.drawType] || LINK_META.distribusi;
            L.polyline(state.drawPoints, {
                color: lm.color,
                weight: lm.weight,
                dashArray: lm.dash || '6, 6'
            }).addTo(drawLayer);
            state.drawPoints.forEach((pt, idx) => {
                L.circleMarker(pt, {
                    radius: idx === 0 ? 6 : 4.5,
                    color: '#ffffff',
                    weight: 2,
                    fillColor: lm.color,
                    fillOpacity: 1
                }).addTo(drawLayer);
            });
            setMode('draw_link');
        }

        function populateNodeSelects(selectEl, includeEmptyLabel, excludeId = 0) {
            if (!selectEl) return;
            const opts = [`<option value="">${esc(includeEmptyLabel)}</option>`];
            state.nodes.forEach((n) => {
                if (excludeId && Number(n.id) === Number(excludeId)) return;
                const tm = TYPE_META[n.type] || TYPE_META.odp;
                const portInfo = (n.type === 'odp' || n.type === 'odc') && n.capacity > 0
                    ? ` [${n.used_ports}/${n.capacity}]`
                    : '';
                opts.push(`<option value="${n.id}">${tm.ico} ${esc(n.name)}${n.code ? ' (' + esc(n.code) + ')' : ''}${portInfo}</option>`);
            });
            selectEl.innerHTML = opts.join('');
        }

        function openNodeModal(data = {}) {
            const modal = q('[data-modal="node"]');
            const form  = q('[data-form="node"]');
            const isEdit = Number(data.id) > 0;
            q('[data-el="node-modal-title"]').textContent = isEdit ? '✏️ Edit Titik Jaringan' : '📍 Tambah Titik Jaringan';
            populateNodeSelects(form.elements.parent_id, '— Tidak ada / Induk Utama —', data.id || 0);

            form.elements.id.value         = String(data.id || 0);
            form.elements.type.value       = data.type || state.addType || 'odp';
            form.elements.code.value       = data.code || '';
            form.elements.name.value       = data.name || '';
            form.elements.parent_id.value  = data.parent_id ? String(data.parent_id) : '';
            form.elements.status.value     = data.status || 'aktif';
            form.elements.capacity.value   = data.capacity != null ? String(data.capacity) : (form.elements.type.value === 'odp' ? '8' : (form.elements.type.value === 'odc' ? '16' : '0'));
            form.elements.port_no.value    = data.port_no ? String(data.port_no) : '';
            form.elements.splitter.value   = data.splitter || '';
            form.elements.lat.value        = data.lat != null ? String(Number(data.lat).toFixed(7)) : '';
            form.elements.lng.value        = data.lng != null ? String(Number(data.lng).toFixed(7)) : '';
            form.elements.phone.value      = data.phone || '';
            form.elements.ip_address.value = data.ip_address || '';
            form.elements.pppoe_user.value = data.pppoe_user || '';
            form.elements.optical_rx.value = data.optical_rx || '';
            form.elements.address.value    = data.address || '';
            form.elements.notes.value      = data.notes || '';

            const autoRow = q('[data-el="auto-link-row"]');
            if (autoRow) autoRow.style.display = isEdit ? 'none' : '';

            const moveBtn = q('[data-act="start-move-node"]');
            if (moveBtn) moveBtn.style.display = isEdit ? '' : 'none';

            const qpFilterEl = q('[data-el="qp-filter"]');
            if (qpFilterEl) qpFilterEl.value = '';
            populateQuickPicker();
            if (!state.mtClients.length) {
                fetchMikrotikSnapshotList('', false);
            }

            modal.classList.add('open');
        }

        function openLinkModal(data = {}) {
            const modal = q('[data-modal="link"]');
            const form  = q('[data-form="link"]');
            const isEdit = Number(data.id) > 0;
            editingLinkPoints = Array.isArray(data.points) ? data.points.slice() : state.drawPoints.slice();

            q('[data-el="link-modal-title"]').textContent = isEdit ? '✏️ Edit Jalur Kabel' : '〰️ Simpan Jalur Kabel';
            populateNodeSelects(form.elements.from_node_id, '— Pilih Titik Awal —');
            populateNodeSelects(form.elements.to_node_id, '— Pilih Titik Tujuan —');

            const lt = data.link_type || state.drawType || 'distribusi';
            const lm = LINK_META[lt] || LINK_META.distribusi;

            form.elements.id.value           = String(data.id || 0);
            form.elements.name.value         = data.name || '';
            form.elements.link_type.value    = lt;
            form.elements.status.value       = data.status || 'aktif';
            form.elements.from_node_id.value = data.from_node_id ? String(data.from_node_id) : (state.drawFromId ? String(state.drawFromId) : '');
            form.elements.to_node_id.value   = data.to_node_id ? String(data.to_node_id) : (state.drawToId ? String(state.drawToId) : '');
            form.elements.core_info.value    = data.core_info || '';
            form.elements.color.value        = data.color || lm.color;
            form.elements.notes.value        = data.notes || '';
            q('[data-el="link-len-preview"]').textContent = `${fmtMeters(haversineMeters(editingLinkPoints))} (${editingLinkPoints.length} titik)`;

            if (!form.elements.name.value) {
                const fn = state.nodes.find((n) => String(n.id) === form.elements.from_node_id.value);
                const tn = state.nodes.find((n) => String(n.id) === form.elements.to_node_id.value);
                if (fn && tn) form.elements.name.value = `${fn.name} → ${tn.name}`;
                else if (fn)  form.elements.name.value = `${lm.label.split(' ')[0]} dari ${fn.name}`;
            }

            modal.classList.add('open');
        }

        function buildNodePopupHtml(n, pos, lv, effStatus) {
            const tm = TYPE_META[n.type] || TYPE_META.odp;
            const gmapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${pos[0]},${pos[1]}`;
            const waDigits = String(n.phone || '').replace(/\D+/g, '').replace(/^0/, '62');
            let liveBox = '';
            if (lv) {
                const lbCls = lv.live_state === 'aktif' ? '' : (lv.live_state === 'gangguan' ? ' down' : ' muted');
                const srcIco = lv.source === 'netwatch' ? '📡' : '🔑';
                const det = [];
                if (lv.ip) det.push(`IP: <b>${esc(lv.ip)}</b>`);
                if (lv.uptime) det.push(`Uptime: <b>${esc(lv.uptime)}</b>`);
                if (lv.since) det.push(`Sejak: <b>${esc(lv.since)}</b>`);
                if (lv.profile) det.push(`Profil: <b>${esc(lv.profile)}</b>`);
                if (lv.caller_id) det.push(`MAC: <code>${esc(lv.caller_id)}</code>`);
                if (lv.live_state === 'gangguan' && lv.last_logout) det.push(`Last logout: <b>${esc(lv.last_logout)}</b>`);
                liveBox = `<div class="nm-live-box${lbCls}">
                    <strong>${srcIco} ${esc(lv.label)}</strong>${state.liveCheckedAt ? ` <small>(${esc(state.liveCheckedAt)})</small>` : ''}
                    ${det.length ? `<br>${det.join(' · ')}` : ''}
                </div>`;
            }
            return `
                <div class="nm-popup">
                    <h4>${tm.ico} ${esc(n.name)} ${n.code ? `<small style="color:#64748b">(${esc(n.code)})</small>` : ''}</h4>
                    ${liveBox}
                    <div class="meta">
                        Tipe: <b>${esc(tm.label)}</b> · <span class="nm-badge ${esc(effStatus)}">${esc(lv ? lv.label : effStatus)}</span>
                        ${n.parent_name ? `<br>Uplink: <b>${esc(n.parent_name)}</b>${n.port_no ? ` (Port #${n.port_no})` : ''}` : ''}
                        ${(n.type === 'odp' || n.type === 'odc') && n.capacity > 0 ? `<br>Slot Port: <b>${n.used_ports} / ${n.capacity}</b> ${n.splitter ? `(${esc(n.splitter)})` : ''}` : ''}
                        ${n.optical_rx ? `<br>Redaman Rx: <b>${esc(n.optical_rx)}</b>` : ''}
                        ${n.ip_address || n.pppoe_user ? `<br>IP/User: <code>${esc(n.ip_address || '-')}</code> / <code>${esc(n.pppoe_user || '-')}</code>` : ''}
                        ${n.address ? `<br>Alamat: ${esc(n.address)}` : ''}
                        ${n.notes ? `<br>Catatan: ${esc(n.notes)}` : ''}
                    </div>
                    <div class="acts">
                        <a class="pbtn grn" href="${gmapsUrl}" target="_blank" rel="noopener">🧭 Maps</a>
                        ${waDigits.length >= 9 ? `<a class="pbtn grn" href="https://wa.me/${waDigits}" target="_blank" rel="noopener">💬 WA</a>` : ''}
                        <button type="button" class="pbtn" data-cable-from="${n.id}">〰️ Tarik Kabel</button>
                        <button type="button" class="pbtn pri" data-edit-node="${n.id}">✏️ Edit</button>
                        <button type="button" class="pbtn red" data-del-node="${n.id}">🗑️ Hapus</button>
                    </div>
                </div>`;
        }

        function updateGangguanKpi() {
            let liveDownCount = 0;
            state.nodes.forEach((n) => {
                const lv = state.liveByNode[String(n.id)] || null;
                const eff = lv ? lv.live_state : n.status;
                if (eff === 'gangguan') liveDownCount++;
            });
            const el = q('[data-kpi="gangguan"]');
            if (el) el.textContent = String(liveDownCount);
        }

        function nodePinSignature(n, lv, isMoving) {
            const eff = lv ? lv.live_state : (n.status || 'aktif');
            const src = lv ? lv.source : '';
            return `${n.type}|${eff}|${src}|${n.used_ports || 0}/${n.capacity || 0}|${isMoving ? 1 : 0}`;
        }

        function bindNodePopupButtons(pe, n, pos) {
            if (!pe) return;
            const eb = pe.querySelector('[data-edit-node]');
            const db = pe.querySelector('[data-del-node]');
            const cb = pe.querySelector('[data-cable-from]');
            if (eb) eb.onclick = () => { map.closePopup(); openNodeModal(n); };
            if (db) db.onclick = () => deleteNode(n);
            if (cb) cb.onclick = () => {
                map.closePopup();
                state.drawType = n.type === 'server' ? 'backbone' : (n.type === 'odc' ? 'distribusi' : 'dropcore');
                q('[data-el="draw-type"]').value = state.drawType;
                state.drawPoints = [pos];
                state.drawFromId = n.id;
                state.drawToId   = null;
                setMode('draw_link');
                redrawTempLine();
            };
        }

        function syncLiveMarkersInPlace() {
            updateGangguanKpi();
            if (!nodeMarkers.size && state.nodes.length > 0) {
                renderAll();
                return;
            }
            state.nodes.forEach((n) => {
                const rec = nodeMarkers.get(String(n.id));
                if (!rec) return;
                const isMoving = state.mode === 'move_node' && Number(state.movingNodeId) === Number(n.id);
                const lv = state.liveByNode[String(n.id)] || null;
                const effStatus = lv ? lv.live_state : (n.status || 'aktif');
                const sig = nodePinSignature(n, lv, isMoving);
                if (rec.sig !== sig) {
                    rec.sig = sig;
                    rec.marker.setIcon(buildPinIcon(n, lv, isMoving));
                    rec.marker.setZIndexOffset(isMoving ? 1000 : (effStatus === 'gangguan' ? 500 : 0));
                }
                const pos = [Number(n.lat), Number(n.lng)];
                const popHtml = buildNodePopupHtml(n, pos, lv, effStatus);
                rec.marker.setPopupContent(popHtml);
                if (rec.marker.isPopupOpen()) {
                    const pop = rec.marker.getPopup();
                    bindNodePopupButtons(pop && pop.getElement ? pop.getElement() : null, n, pos);
                }
            });
            renderSideList();
        }

        function renderAll() {
            const s = state.summary || {};
            const setKpi = (k, v) => { const el = q(`[data-kpi="${k}"]`); if (el) el.textContent = v; };
            setKpi('server', String(s.server || 0));
            setKpi('odc', String(s.odc || 0));
            setKpi('odp', String(s.odp || 0));
            setKpi('odp_ports', `${s.odp_ports_used || 0}/${s.odp_ports_total || 0}`);
            setKpi('pelanggan', String(s.pelanggan || 0));
            setKpi('tiang_ap', String((s.tiang || 0) + (s.ap || 0)));
            setKpi('links', String(s.links_count || 0));
            setKpi('length', fmtMeters(s.total_length_m || 0));
            updateGangguanKpi();

            q('[data-cnt="nodes"]').textContent = String(state.nodes.length);
            q('[data-cnt="links"]').textContent = String(state.links.length);

            nodeLayer.clearLayers();
            linkLayer.clearLayers();
            nodeMarkers.clear();

            const bounds = [];
            const renderedLinks = [];
            activeMovingMarker = null;
            activeMovingAttached = [];

            // Render Jalur Kabel
            if (state.filters.links) {
                state.links.forEach((lk) => {
                    if (!Array.isArray(lk.points) || lk.points.length < 2) return;
                    const lm = LINK_META[lk.link_type] || LINK_META.distribusi;
                    const col = lk.status === 'gangguan' ? '#dc2626' : (lk.color || lm.color);
                    const poly = L.polyline(lk.points, {
                        color: col,
                        weight: lm.weight,
                        opacity: 0.9,
                        dashArray: lk.status === 'gangguan' ? '8, 6' : lm.dash
                    }).addTo(linkLayer);
                    renderedLinks.push({ lk, poly });
                    lk.points.forEach((pt) => bounds.push(pt));

                    const popHtml = `
                        <div class="nm-popup">
                            <h4>〰️ ${esc(lk.name)}</h4>
                            <div class="meta">
                                Jenis: <b>${esc(lm.label)}</b><br>
                                Panjang: <b>${esc(fmtMeters(lk.length_m))}</b> · Status: <span class="nm-badge ${esc(lk.status)}">${esc(lk.status)}</span>
                                ${lk.core_info ? `<br>Core: <b>${esc(lk.core_info)}</b>` : ''}
                                ${lk.notes ? `<br>Catatan: ${esc(lk.notes)}` : ''}
                            </div>
                            <div class="acts">
                                <button type="button" class="pbtn pri" data-edit-link="${lk.id}">✏️ Edit</button>
                                <button type="button" class="pbtn red" data-del-link="${lk.id}">🗑️ Hapus</button>
                            </div>
                        </div>`;
                    poly.bindPopup(popHtml);
                    poly.on('popupopen', (ev) => {
                        const pe = ev.popup.getElement();
                        if (!pe) return;
                        const eb = pe.querySelector('[data-edit-link]');
                        const db = pe.querySelector('[data-del-link]');
                        if (eb) eb.onclick = () => { map.closePopup(); openLinkModal(lk); };
                        if (db) db.onclick = () => deleteLink(lk);
                    });
                });
            }

            // Render Titik / Marker
            renderedLinksRef = renderedLinks;
            function collectAttachedLinks(nodeObj) {
                const oldLat = Number(nodeObj.lat);
                const oldLng = Number(nodeObj.lng);
                const tol = 0.00003;
                const list = [];
                renderedLinks.forEach(({ lk, poly }) => {
                    if (!Array.isArray(lk.points) || lk.points.length < 2) return;
                    const lastIdx = lk.points.length - 1;
                    const fromId = Number(lk.from_node_id || 0);
                    const toId   = Number(lk.to_node_id || 0);
                    const firstNear = Math.abs(Number(lk.points[0][0]) - oldLat) <= tol
                        && Math.abs(Number(lk.points[0][1]) - oldLng) <= tol;
                    const lastNear = Math.abs(Number(lk.points[lastIdx][0]) - oldLat) <= tol
                        && Math.abs(Number(lk.points[lastIdx][1]) - oldLng) <= tol;
                    const moveStart = (fromId === Number(nodeObj.id)) || (fromId === 0 && firstNear);
                    const moveEnd   = (toId === Number(nodeObj.id)) || (toId === 0 && lastNear);
                    if (moveStart || moveEnd) {
                        list.push({
                            poly,
                            moveStart,
                            moveEnd,
                            pts: lk.points.map((p) => [Number(p[0]), Number(p[1])])
                        });
                    }
                });
                return list;
            }

            state.nodes.forEach((n) => {
                if (!state.filters[n.type]) return;
                const isMoving = state.mode === 'move_node' && Number(state.movingNodeId) === Number(n.id);
                const pos = (isMoving && state.movingDraft)
                    ? [Number(state.movingDraft[0]), Number(state.movingDraft[1])]
                    : [Number(n.lat), Number(n.lng)];
                bounds.push(pos);
                const tm = TYPE_META[n.type] || TYPE_META.odp;
                const lv = state.liveByNode[String(n.id)] || null;
                const effStatus = lv ? lv.live_state : (n.status || 'aktif');
                // Pin terkunci (draggable: false) secara default agar tidak tergeser tanpa sengaja;
                // hanya titik yang dipilih dari menu Edit (Mode Geser) yang bisa diseret.
                const mk = L.marker(pos, {
                    icon: buildPinIcon(n, lv, isMoving),
                    draggable: isMoving,
                    zIndexOffset: isMoving ? 1000 : (effStatus === 'gangguan' ? 500 : 0)
                }).addTo(nodeLayer);
                nodeMarkers.set(String(n.id), {
                    marker: mk,
                    node: n,
                    sig: nodePinSignature(n, lv, isMoving)
                });

                if (isMoving) {
                    activeMovingMarker = mk;
                    activeMovingAttached = collectAttachedLinks(n);
                    if (state.movingDraft) {
                        activeMovingAttached.forEach((item) => {
                            if (item.moveStart) item.pts[0] = pos;
                            if (item.moveEnd)   item.pts[item.pts.length - 1] = pos;
                            item.poly.setLatLngs(item.pts);
                        });
                    }
                }

                mk.on('click', () => {
                    if (state.mode === 'draw_link') {
                        if (!state.drawPoints.length) state.drawFromId = n.id;
                        else state.drawToId = n.id;
                        state.drawPoints.push(pos);
                        redrawTempLine();
                    }
                });

                if (isMoving) {
                    mk.on('drag', (ev) => {
                        const ll = ev.target.getLatLng();
                        const curPt = [ll.lat, ll.lng];
                        state.movingDraft = curPt;
                        activeMovingAttached.forEach((item) => {
                            if (item.moveStart) item.pts[0] = curPt;
                            if (item.moveEnd)   item.pts[item.pts.length - 1] = curPt;
                            item.poly.setLatLngs(item.pts);
                        });
                    });

                    mk.on('dragend', (ev) => {
                        const ll = ev.target.getLatLng();
                        state.movingDraft = [ll.lat, ll.lng];
                        setMode('move_node');
                    });
                }

                const popHtml = buildNodePopupHtml(n, pos, lv, effStatus);
                mk.bindPopup(popHtml);
                mk.on('popupopen', (ev) => {
                    openPopupNodeId = Number(n.id);
                    bindNodePopupButtons(ev.popup.getElement(), n, pos);
                });
                mk.on('popupclose', () => {
                    if (openPopupNodeId === Number(n.id)) openPopupNodeId = 0;
                });
            });

            if (!state.hasFitted && bounds.length > 0) {
                state.hasFitted = true;
                map.fitBounds(L.latLngBounds(bounds).pad(0.18), { maxZoom: 17 });
            }

            renderSideList();
        }

        function renderSideList() {
            const box = q('[data-el="list"]');
            const kw  = state.search.toLowerCase();

            if (state.listTab === 'links') {
                const rows = state.links.filter((l) => !kw || `${l.name} ${l.link_type} ${l.core_info} ${l.notes}`.toLowerCase().includes(kw));
                if (!rows.length) {
                    box.innerHTML = '<div style="text-align:center;color:#94a3b8;font-size:12px;padding:18px;">Belum ada jalur kabel.<br>Klik <b>〰️ Gambar Jalur</b> untuk mulai memetakan kabel.</div>';
                    return;
                }
                box.innerHTML = rows.map((l) => {
                    const lm = LINK_META[l.link_type] || LINK_META.distribusi;
                    return `<div class="nm-item" data-focus-link="${l.id}">
                        <div class="nm-item-top">
                            <span class="nm-item-name" style="color:${esc(l.color || lm.color)};">〰️ ${esc(l.name)}</span>
                            <span class="nm-badge ${esc(l.status)}">${esc(fmtMeters(l.length_m))}</span>
                        </div>
                        <div class="nm-item-meta">${esc(lm.label)}${l.core_info ? ' · ' + esc(l.core_info) : ''}</div>
                    </div>`;
                }).join('');
                box.querySelectorAll('[data-focus-link]').forEach((el) => {
                    el.onclick = () => {
                        const lk = state.links.find((x) => String(x.id) === el.dataset.focusLink);
                        if (lk && lk.points && lk.points.length >= 2) {
                            map.fitBounds(L.latLngBounds(lk.points).pad(0.25), { maxZoom: 18 });
                        }
                    };
                });
                return;
            }

            const rows = state.nodes.filter((n) => {
                if (!state.filters[n.type]) return false;
                if (!kw) return true;
                return `${n.code} ${n.name} ${n.type} ${n.address} ${n.ip_address} ${n.pppoe_user} ${n.phone} ${n.parent_name}`.toLowerCase().includes(kw);
            });
            if (!rows.length) {
                box.innerHTML = '<div style="text-align:center;color:#94a3b8;font-size:12px;padding:18px;">Belum ada titik lokasi.<br>Klik <b>➕ Tambah Titik</b> lalu klik di peta atau tekan <b>📍 Lokasi Saya</b>.</div>';
                return;
            }
            box.innerHTML = rows.map((n) => {
                const tm = TYPE_META[n.type] || TYPE_META.odp;
                const lv = state.liveByNode[String(n.id)] || null;
                const effStatus = lv ? lv.live_state : (n.status || 'aktif');
                const stText = lv ? (lv.live_state === 'aktif' ? (lv.source === 'netwatch' ? 'UP' : 'ONLINE') : (lv.source === 'netwatch' ? 'DOWN' : 'OFFLINE')) : n.status;
                const portTxt = (n.type === 'odp' || n.type === 'odc') && n.capacity > 0
                    ? ` · Port ${n.used_ports}/${n.capacity}`
                    : (n.parent_name ? ` · ${n.parent_name}` : '');
                const liveExtra = lv && (lv.uptime || lv.since) ? ` · ${lv.uptime || lv.since}` : '';
                return `<div class="nm-item" data-focus-node="${n.id}">
                    <div class="nm-item-top">
                        <span class="nm-item-name">${tm.ico} ${esc(n.name)}</span>
                        <span class="nm-badge ${esc(effStatus)}">${esc(stText)}</span>
                    </div>
                    <div class="nm-item-meta">${esc(n.code || tm.label)}${esc(portTxt)}${n.optical_rx ? ' · ' + esc(n.optical_rx) : ''}${esc(liveExtra)}</div>
                </div>`;
            }).join('');
            box.querySelectorAll('[data-focus-node]').forEach((el) => {
                el.onclick = () => {
                    const n = state.nodes.find((x) => String(x.id) === el.dataset.focusNode);
                    if (n) {
                        map.setView([Number(n.lat), Number(n.lng)], 18);
                        nodeLayer.eachLayer((m) => {
                            const ll = m.getLatLng && m.getLatLng();
                            if (ll && Math.abs(ll.lat - Number(n.lat)) < 1e-6 && Math.abs(ll.lng - Number(n.lng)) < 1e-6) {
                                m.openPopup();
                            }
                        });
                    }
                };
            });
        }

        function applyMapData(res) {
            state.nodes   = Array.isArray(res.nodes) ? res.nodes : [];
            state.links   = Array.isArray(res.links) ? res.links : [];
            state.summary = res.summary || {};
            renderAll();
            if (typeof cfg.onSummary === 'function') {
                cfg.onSummary(state.summary);
            }
        }

        async function loadLiveStatus(showNotice = false) {
            if (liveBusy && !showNotice) return;
            liveBusy = true;
            const pill = q('[data-el="live-pill"]');
            if (pill && (showNotice || !state.liveCheckedAt)) {
                pill.textContent = '📡 Mengecek PPPoE & Netwatch...';
            }
            try {
                const res = await apiCall('live_status', 'GET');
                lastLiveSyncAt = Date.now();
                if (!res.online) {
                    if (pill) pill.textContent = '⚠️ Router Offline';
                    if (showNotice) toast(res.error || 'Router MikroTik tidak terjangkau.', 'err');
                    return;
                }
                state.liveByNode    = res.by_node_id || {};
                state.liveSummary   = res.summary || {};
                state.liveCheckedAt = res.checked_at || '';
                const s = state.liveSummary;
                if (pill) {
                    pill.innerHTML = s.tracked > 0
                        ? `🟢 <b>${s.online}</b> · 🔴 <b>${s.offline}</b> <small style="color:#64748b;">(${esc(state.liveCheckedAt)})</small>`
                        : `📡 Terhubung (${esc(state.liveCheckedAt)})`;
                }
                syncLiveMarkersInPlace();
                if (showNotice) {
                    toast(`Status live diperbarui: ${s.online} online, ${s.offline} offline (${s.tracked} terpantau).`);
                }
            } catch (err) {
                if (pill) pill.textContent = '⚠️ Gagal cek live';
                if (showNotice) toast(err.message, 'err');
            } finally {
                liveBusy = false;
            }
        }

        async function runAutoRefreshTick() {
            if (state.autoSec <= 0) return;
            if (document.hidden || state.mode !== 'view' || root.querySelector('.nm-modal-bg.open')) return;
            if (liveBusy) return;
            try {
                if (!openPopupNodeId) {
                    const res = await apiCall('map_data', 'GET');
                    const prevCount = state.nodes.length + ':' + state.links.length;
                    const newNodes = Array.isArray(res.nodes) ? res.nodes : [];
                    const newLinks = Array.isArray(res.links) ? res.links : [];
                    const changedStruct = (newNodes.length + ':' + newLinks.length) !== prevCount
                        || JSON.stringify(newNodes.map((x) => `${x.id}:${x.status}:${x.lat}:${x.lng}`))
                            !== JSON.stringify(state.nodes.map((x) => `${x.id}:${x.status}:${x.lat}:${x.lng}`));
                    state.nodes   = newNodes;
                    state.links   = newLinks;
                    state.summary = res.summary || {};
                    if (changedStruct) {
                        renderAll();
                    }
                    if (typeof cfg.onSummary === 'function') {
                        cfg.onSummary(state.summary);
                    }
                }
            } catch (e) {}
            await loadLiveStatus(false);
        }

        function syncAutoRefreshUi() {
            const btn = q('[data-act="auto-toggle"]');
            const sel = q('[data-el="auto-interval"]');
            const isOn = state.autoSec > 0;
            if (btn) {
                btn.classList.toggle('is-on', isOn);
                btn.innerHTML = `<span class="nm-auto-dot"></span>${isOn ? 'Auto' : 'Mati'}`;
            }
            if (sel) {
                const optVal = String(state.autoSec);
                if (Array.from(sel.options).some((o) => o.value === optVal)) {
                    sel.value = optVal;
                } else {
                    sel.value = isOn ? '15' : '0';
                }
            }
        }

        function setAutoRefreshSec(sec, notify = false) {
            const val = Math.max(0, Number(sec) || 0);
            state.autoSec = val;
            if (val > 0) state.lastAutoSec = val;
            try { localStorage.setItem('doit_netmap_auto_sec', String(val)); } catch (e) {}
            if (autoRefreshTimer) {
                clearInterval(autoRefreshTimer);
                autoRefreshTimer = null;
            }
            if (val > 0) {
                autoRefreshTimer = setInterval(runAutoRefreshTick, val * 1000);
            }
            syncAutoRefreshUi();
            if (notify) {
                toast(val > 0 ? `Auto refresh aktif setiap ${val} detik.` : 'Auto refresh dimatikan.');
            }
        }

        function syncFullscreenUi() {
            const nativeFs = (document.fullscreenElement === root || document.webkitFullscreenElement === root);
            const active = nativeFs || state.isFullscreen;
            state.isFullscreen = active;
            root.classList.toggle('nm-is-fullscreen', active);
            document.body.classList.toggle('nm-fs-lock', active);

            const tbBtn  = q('[data-act="fullscreen"]');
            const fabBtn = q('[data-act="fullscreen-fab"]');
            if (tbBtn) {
                tbBtn.classList.toggle('active', active);
                tbBtn.textContent = active ? '✕ Keluar' : '⛶ Layar Penuh';
            }
            if (fabBtn) {
                fabBtn.textContent = active ? '✕' : '⛶';
                fabBtn.title = active ? 'Keluar Layar Penuh (Esc)' : 'Layar Penuh (Esc untuk keluar)';
            }
            setTimeout(() => map.invalidateSize(), 60);
            setTimeout(() => map.invalidateSize(), 280);
        }

        function toggleFullscreen() {
            const nativeFs = (document.fullscreenElement === root || document.webkitFullscreenElement === root);
            const isFsNow  = nativeFs || state.isFullscreen;
            if (isFsNow) {
                state.isFullscreen = false;
                if (nativeFs) {
                    const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
                    if (exitFn) {
                        try { exitFn.call(document); } catch (e) {}
                    }
                }
                syncFullscreenUi();
            } else {
                state.isFullscreen = true;
                syncFullscreenUi();
                const reqFn = root.requestFullscreen || root.webkitRequestFullscreen;
                if (reqFn) {
                    try {
                        const pr = reqFn.call(root);
                        if (pr && typeof pr.catch === 'function') pr.catch(() => {});
                    } catch (e) {}
                }
            }
        }

        async function loadData(fit = false) {
            try {
                if (fit) state.hasFitted = false;
                const res = await apiCall('map_data', 'GET');
                applyMapData(res);
                loadLiveStatus(false);
            } catch (err) {
                toast(err.message, 'err');
            }
        }

        async function deleteNode(n) {
            if (!confirm(`Hapus titik "${n.name}" beserta jalur kabel yang terhubung?`)) return;
            try {
                const res = await apiCall('delete_node', 'POST', { id: n.id });
                applyMapData(res);
                toast(res.message || 'Titik dihapus.');
            } catch (err) {
                toast(err.message, 'err');
            }
        }

        async function deleteLink(lk) {
            if (!confirm(`Hapus jalur kabel "${lk.name}"?`)) return;
            try {
                const res = await apiCall('delete_link', 'POST', { id: lk.id });
                applyMapData(res);
                toast(res.message || 'Jalur dihapus.');
            } catch (err) {
                toast(err.message, 'err');
            }
        }

        function locateMe(cb) {
            if (!navigator.geolocation) {
                toast('Browser tidak mendukung GPS.', 'err');
                return;
            }
            toast('Mengambil lokasi GPS...');
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    const lat = pos.coords.latitude;
                    const lng = pos.coords.longitude;
                    gpsLayer.clearLayers();
                    L.circleMarker([lat, lng], {
                        radius: 8, color: '#ffffff', weight: 3, fillColor: '#2563eb', fillOpacity: 1
                    }).addTo(gpsLayer).bindPopup('📍 Posisi Anda saat ini').openPopup();
                    map.setView([lat, lng], 18);
                    if (typeof cb === 'function') cb(lat, lng);
                },
                (err) => {
                    toast('Gagal membaca GPS: ' + (err.message || 'Izin lokasi ditolak.'), 'err');
                },
                { enableHighAccuracy: true, timeout: 12000 }
            );
        }

        function updateMovingPreview(lat, lng) {
            const pt = [Number(lat), Number(lng)];
            state.movingDraft = pt;
            if (activeMovingMarker) {
                activeMovingMarker.setLatLng(pt);
            }
            activeMovingAttached.forEach((item) => {
                if (item.moveStart) item.pts[0] = pt;
                if (item.moveEnd)   item.pts[item.pts.length - 1] = pt;
                item.poly.setLatLngs(item.pts);
            });
            setMode('move_node');
        }

        function startMoveNodeById(nodeId) {
            const target = state.nodes.find((x) => Number(x.id) === Number(nodeId));
            if (!target) return;
            q('[data-modal="node"]').classList.remove('open');
            map.closePopup();
            state.movingNodeId = Number(target.id);
            state.movingDraft  = [Number(target.lat), Number(target.lng)];
            setMode('move_node');
            renderAll();
            map.panTo([Number(target.lat), Number(target.lng)]);
            toast(`Pin "${target.name}" dibuka. Seret pin kuning atau klik lokasi baru, lalu klik Simpan Posisi.`);
        }

        // Map Click Listener
        map.on('click', (ev) => {
            if (state.mode === 'add_node') {
                const pre = Object.assign({ type: state.addType, lat: ev.latlng.lat, lng: ev.latlng.lng }, state.pendingPrefill || {});
                openNodeModal(pre);
            } else if (state.mode === 'draw_link') {
                state.drawPoints.push([Number(ev.latlng.lat.toFixed(7)), Number(ev.latlng.lng.toFixed(7))]);
                redrawTempLine();
            } else if (state.mode === 'move_node' && state.movingNodeId > 0) {
                updateMovingPreview(ev.latlng.lat, ev.latlng.lng);
            }
        });

        // Event bindings
        root.querySelectorAll('[data-mode]').forEach((btn) => {
            btn.addEventListener('click', () => setMode(btn.dataset.mode));
        });
        q('[data-el="add-type"]').addEventListener('change', (e) => {
            state.addType = e.target.value;
            if (state.mode === 'add_node') setMode('add_node');
        });
        q('[data-el="draw-type"]').addEventListener('change', (e) => {
            state.drawType = e.target.value;
            if (state.mode === 'draw_link') redrawTempLine();
        });
        q('[data-act="gps"]').addEventListener('click', () => locateMe());
        q('[data-act="reload"]').addEventListener('click', () => loadData(false));
        q('[data-act="live-sync"]').addEventListener('click', () => loadLiveStatus(true));
        q('[data-act="fullscreen"]').addEventListener('click', () => toggleFullscreen());
        q('[data-act="fullscreen-fab"]').addEventListener('click', () => toggleFullscreen());
        q('[data-act="auto-toggle"]').addEventListener('click', () => {
            setAutoRefreshSec(state.autoSec > 0 ? 0 : (state.lastAutoSec || 15), true);
        });
        q('[data-el="auto-interval"]').addEventListener('change', (e) => {
            setAutoRefreshSec(Number(e.target.value), true);
        });
        document.addEventListener('fullscreenchange', () => {
            if (!document.fullscreenElement && state.isFullscreen) {
                state.isFullscreen = false;
            }
            syncFullscreenUi();
        });
        document.addEventListener('webkitfullscreenchange', () => {
            if (!document.webkitFullscreenElement && state.isFullscreen) {
                state.isFullscreen = false;
            }
            syncFullscreenUi();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && state.isFullscreen && !root.querySelector('.nm-modal-bg.open')) {
                toggleFullscreen();
            }
        });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && state.autoSec > 0 && (Date.now() - lastLiveSyncAt) >= state.autoSec * 1000) {
                runAutoRefreshTick();
            }
        });
        q('[data-act="fit"]').addEventListener('click', () => {
            const pts = [];
            state.nodes.forEach((n) => pts.push([Number(n.lat), Number(n.lng)]));
            state.links.forEach((l) => (l.points || []).forEach((p) => pts.push(p)));
            if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.18), { maxZoom: 17 });
            else toast('Belum ada titik di peta.', 'err');
        });

        q('[data-el="banner-actions"]').addEventListener('click', async (e) => {
            const act = e.target.closest('[data-bact]')?.dataset.bact;
            if (!act) return;
            if (act === 'cancel') setMode('view');
            if (act === 'undo') {
                state.drawPoints.pop();
                redrawTempLine();
            }
            if (act === 'finish-link') {
                if (state.drawPoints.length < 2) {
                    toast('Minimal klik 2 titik di peta untuk menyimpan jalur.', 'err');
                    return;
                }
                openLinkModal({ link_type: state.drawType, points: state.drawPoints.slice() });
            }
            if (act === 'gps-add') {
                locateMe((lat, lng) => {
                    const pre = Object.assign({ type: state.addType, lat, lng }, state.pendingPrefill || {});
                    openNodeModal(pre);
                });
            }
            if (act === 'gps-move') {
                locateMe((lat, lng) => {
                    updateMovingPreview(lat, lng);
                });
            }
            if (act === 'save-move') {
                if (state.movingNodeId <= 0 || !state.movingDraft) return;
                const mvNode = state.nodes.find((x) => Number(x.id) === Number(state.movingNodeId));
                try {
                    const res = await apiCall('move_node', 'POST', {
                        id: state.movingNodeId,
                        lat: state.movingDraft[0],
                        lng: state.movingDraft[1]
                    });
                    state.movingNodeId = 0;
                    state.movingDraft  = null;
                    activeMovingMarker = null;
                    activeMovingAttached = [];
                    setMode('view');
                    applyMapData(res);
                    toast(`Posisi ${mvNode ? mvNode.name : 'titik'} & jalur kabel berhasil disimpan.`);
                } catch (err) {
                    toast(err.message, 'err');
                }
            }
        });

        q('[data-el="search"]').addEventListener('input', (e) => {
            state.search = e.target.value.trim();
            renderSideList();
        });

        root.querySelectorAll('[data-f]').forEach((chip) => {
            chip.addEventListener('click', () => {
                const k = chip.dataset.f;
                state.filters[k] = !state.filters[k];
                chip.classList.toggle('on', state.filters[k]);
                renderAll();
            });
        });

        root.querySelectorAll('[data-ltab]').forEach((t) => {
            t.addEventListener('click', () => {
                state.listTab = t.dataset.ltab;
                root.querySelectorAll('[data-ltab]').forEach((x) => x.classList.toggle('active', x.dataset.ltab === state.listTab));
                renderSideList();
            });
        });

        root.querySelectorAll('[data-close]').forEach((btn) => {
            btn.addEventListener('click', () => q(`[data-modal="${btn.dataset.close}"]`).classList.remove('open'));
        });

        q('[data-act="start-move-node"]').addEventListener('click', () => {
            const form = q('[data-form="node"]');
            const nid  = Number(form.elements.id.value || 0);
            if (nid > 0) startMoveNodeById(nid);
        });

        q('[data-act="fill-gps"]').addEventListener('click', () => {
            locateMe((lat, lng) => {
                const form = q('[data-form="node"]');
                form.elements.lat.value = lat.toFixed(7);
                form.elements.lng.value = lng.toFixed(7);
            });
        });

        // Submit Node
        q('[data-form="node"]').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            const payload = Object.fromEntries(fd.entries());
            payload.auto_link = e.target.elements.auto_link?.checked ? 1 : 0;
            try {
                const res = await apiCall('save_node', 'POST', payload);
                q('[data-modal="node"]').classList.remove('open');
                setMode('view');
                applyMapData(res);
                toast(res.message || 'Titik disimpan.');
            } catch (err) {
                toast(err.message, 'err');
            }
        });

        // Submit Link
        q('[data-form="link"]').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            const payload = Object.fromEntries(fd.entries());
            payload.points = editingLinkPoints;
            try {
                const res = await apiCall('save_link', 'POST', payload);
                q('[data-modal="link"]').classList.remove('open');
                setMode('view');
                applyMapData(res);
                toast(res.message || 'Jalur kabel disimpan.');
            } catch (err) {
                toast(err.message, 'err');
            }
        });

        // Import & Quick Picker PPPoE Secret + Netwatch + Simple Queue
        function buildNotesFromClient(c) {
            const parts = [];
            if (c.source === 'pppoe') {
                parts.push('PPPoE Secret' + (c.profile ? ' · Profil: ' + c.profile : ''));
                if (c.caller_id) parts.push('MAC: ' + c.caller_id);
                if (c.comment && c.comment !== c.name) parts.push(c.comment);
            } else if (c.source === 'netwatch') {
                parts.push('Monitor Netwatch' + (c.profile ? ' (' + c.profile + ')' : ''));
                if (c.since) parts.push('Sejak: ' + c.since);
            } else if (c.profile) {
                parts.push('Limit: ' + c.profile);
            }
            return parts.join(' | ');
        }

        function getClientDisplayLabel(c) {
            if (c.source === 'pppoe') {
                return (c.username || c.name || '').trim();
            }
            if (c.source === 'netwatch') {
                return (c.comment || c.name || c.ip || '').trim();
            }
            return (c.name || c.username || c.ip || '').trim();
        }

        function populateQuickPicker() {
            const sel = q('[data-el="qp-select"]');
            if (!sel) return;
            const flt = (q('[data-el="qp-filter"]')?.value || '').trim().toLowerCase();
            const matched = [];
            state.mtClients.forEach((c, idx) => {
                if (state.qpSource !== 'all' && c.source !== state.qpSource) return;
                const hay = `${c.name} ${c.username} ${c.ip} ${c.source} ${c.profile} ${c.comment}`.toLowerCase();
                if (flt && !hay.includes(flt)) return;
                matched.push({ c, idx });
            });
            const opts = [`<option value="">— Pilih dari ${matched.length} data PPPoE (Name) / Netwatch (Comment) —</option>`];
            matched.forEach(({ c, idx }) => {
                const srcTag = c.source === 'pppoe' ? 'PPPoE' : (c.source === 'netwatch' ? 'Netwatch' : 'Queue');
                const stDot  = c.is_active ? '🟢' : (c.status === 'nonaktif' ? '⚪' : '🔴');
                const mapTag = c.mapped ? ' [Di Peta]' : '';
                const lbl    = getClientDisplayLabel(c);
                const extra  = c.source === 'pppoe'
                    ? (c.ip ? ` · IP ${c.ip}` : '') + (c.profile ? ` · ${c.profile}` : '')
                    : (c.source === 'netwatch'
                        ? (c.ip && c.ip !== lbl ? ` · IP ${c.ip}` : '')
                        : (c.ip ? ` · IP ${c.ip}` : ''));
                opts.push(`<option value="${idx}">${stDot} [${srcTag}] ${esc(lbl)}${esc(extra)}${mapTag}</option>`);
            });
            sel.innerHTML = opts.join('');
        }

        async function fetchMikrotikSnapshotList(query = '', renderModal = true) {
            const info = q('[data-el="mt-info"]');
            const list = q('[data-el="mt-list"]');
            if (renderModal && info) info.textContent = 'Menghubungi MikroTik (PPPoE Secret + Active & Tool Netwatch)...';
            if (renderModal && list) list.innerHTML = '';
            try {
                const url = `${apiUrl}${apiUrl.includes('?') ? '&' : '?'}action=mikrotik_clients&q=${encodeURIComponent(query)}`;
                const res = await fetch(url, { cache: 'no-store' });
                const data = await res.json();
                if (!data.ok) throw new Error(data.message || 'Gagal memuat data MikroTik.');
                state.mtClients = data.clients || [];
                state.mtCounts  = data.counts || {};
                populateQuickPicker();
                if (renderModal) renderMtModalList(data.online, data.error);
            } catch (err) {
                if (renderModal && info) info.textContent = 'Gagal: ' + err.message;
            }
        }

        function renderMtModalList(isOnline = true, errText = '') {
            const info = q('[data-el="mt-info"]');
            const list = q('[data-el="mt-list"]');
            if (!info || !list) return;
            if (!isOnline) {
                info.textContent = errText || 'Router MikroTik sedang tidak terjangkau.';
                list.innerHTML = '<div style="text-align:center;color:#94a3b8;font-size:12px;padding:16px;">Router MikroTik tidak terjangkau.</div>';
                return;
            }
            const cnt = state.mtCounts || {};
            const kw  = (q('[data-el="mt-search"]')?.value || '').trim().toLowerCase();
            const rows = state.mtClients
                .map((c, origIdx) => ({ c, origIdx }))
                .filter(({ c }) => {
                    if (state.mtSource !== 'all' && c.source !== state.mtSource) return false;
                    if (state.mtUnmappedOnly && c.mapped) return false;
                    if (kw) {
                        const hay = `${c.name} ${c.username} ${c.ip} ${c.phone} ${c.profile} ${c.comment} ${c.source}`.toLowerCase();
                        if (!hay.includes(kw)) return false;
                    }
                    return true;
                });

            info.innerHTML = `PPPoE: <b>${cnt.pppoe_online || 0}</b> online / <b>${cnt.pppoe_offline || 0}</b> offline (total ${cnt.pppoe_total || 0}) · Netwatch: <b>${cnt.netwatch_up || 0}</b> up / <b>${cnt.netwatch_down || 0}</b> down · Ditampilkan: <b>${rows.length}</b>`;
            if (!rows.length) {
                list.innerHTML = '<div style="text-align:center;color:#94a3b8;font-size:12px;padding:16px;">Tidak ada data yang cocok pada filter ini.</div>';
                return;
            }
            list.innerHTML = rows.map(({ c, origIdx }) => {
                const badgeCls = c.is_active ? 'aktif' : (c.status === 'nonaktif' ? 'nonaktif' : 'gangguan');
                const srcLabel = c.source === 'pppoe' ? '🔑 PPPoE' : (c.source === 'netwatch' ? '📡 NETWATCH' : '📋 QUEUE');
                const stLabel  = c.source === 'pppoe'
                    ? (c.is_active ? 'AKTIF (ONLINE)' : (c.status === 'nonaktif' ? 'DISABLED' : 'OFFLINE'))
                    : (c.source === 'netwatch' ? (c.is_active ? 'UP' : (c.status === 'nonaktif' ? 'DISABLED' : 'DOWN')) : c.status.toUpperCase());
                const detailParts = [];
                const displayLbl = getClientDisplayLabel(c);
                if (c.source === 'pppoe' && c.username) detailParts.push(`Name PPPoE: <code>${esc(c.username)}</code>`);
                if (c.source === 'netwatch') detailParts.push(`Comment: <b>${esc(c.comment || '(tanpa comment)')}</b>`);
                if (c.ip) detailParts.push(`IP: <code>${esc(c.ip)}</code>`);
                if (c.source === 'queue' && c.username) detailParts.push(`Queue: <code>${esc(c.username)}</code>`);
                if (c.profile) detailParts.push(`Profil: <b>${esc(c.profile)}</b>`);
                if (c.uptime) detailParts.push(`Uptime: <b>${esc(c.uptime)}</b>`);
                if (c.since) detailParts.push(`Sejak: <b>${esc(c.since)}</b>`);
                if (!c.is_active && c.last_logout) detailParts.push(`Last logout: ${esc(c.last_logout)}`);
                if (c.caller_id) detailParts.push(`MAC: <code>${esc(c.caller_id)}</code>`);
                if (c.source === 'pppoe' && c.comment && c.comment !== c.username) detailParts.push(`Comment: ${esc(c.comment)}`);

                return `
                <div class="nm-mt-row${c.mapped ? ' is-mapped' : ''}">
                    <div style="min-width:0;">
                        <div style="font-weight:800;font-size:12.5px;color:#0f172a;display:flex;flex-wrap:wrap;align-items:center;gap:5px;">
                            <span>${esc(displayLbl)}</span>
                            <span class="nm-badge ${badgeCls}">${srcLabel} · ${esc(stLabel)}</span>
                            ${c.mapped ? '<span class="nm-badge aktif">✅ Di Peta</span>' : ''}
                        </div>
                        <div style="font-size:11px;color:#64748b;margin-top:2px;line-height:1.45;">${detailParts.join(' · ') || '-'}</div>
                    </div>
                    <div style="display:flex;gap:5px;flex-shrink:0;">
                        ${c.mapped ? `<button type="button" class="nm-btn" data-jump-node="${c.mapped_node_id}">🎯 Lihat</button>` : ''}
                        <button type="button" class="nm-btn nm-btn-primary" data-pick-mt="${origIdx}">📍 Pin</button>
                    </div>
                </div>`;
            }).join('');

            list.querySelectorAll('[data-jump-node]').forEach((b) => {
                b.onclick = () => {
                    const target = state.nodes.find((x) => String(x.id) === b.dataset.jumpNode);
                    q('[data-modal="mt"]').classList.remove('open');
                    if (target) {
                        map.setView([Number(target.lat), Number(target.lng)], 18);
                        nodeLayer.eachLayer((m) => {
                            const ll = m.getLatLng && m.getLatLng();
                            if (ll && Math.abs(ll.lat - Number(target.lat)) < 1e-6 && Math.abs(ll.lng - Number(target.lng)) < 1e-6) {
                                m.openPopup();
                            }
                        });
                    }
                };
            });

            list.querySelectorAll('[data-pick-mt]').forEach((b) => {
                b.onclick = () => {
                    const c = state.mtClients[Number(b.dataset.pickMt)];
                    if (!c) return;
                    q('[data-modal="mt"]').classList.remove('open');
                    const chosenType = c.suggested_type || 'pelanggan';
                    state.addType = chosenType;
                    q('[data-el="add-type"]').value = chosenType;
                    const displayLbl = getClientDisplayLabel(c);
                    state.pendingPrefill = {
                        type: chosenType,
                        name: displayLbl,
                        ip_address: c.ip || '',
                        pppoe_user: c.username || '',
                        phone: c.phone || '',
                        status: c.map_status || 'aktif',
                        notes: buildNotesFromClient(c)
                    };
                    setMode('add_node');
                    toast(`Klik lokasi di peta atau tekan "Pakai GPS Saya" untuk ${displayLbl}.`);
                };
            });
        }

        q('[data-act="import-mt"]').addEventListener('click', () => {
            q('[data-modal="mt"]').classList.add('open');
            fetchMikrotikSnapshotList('', true);
        });
        q('[data-act="mt-refresh"]').addEventListener('click', () => {
            fetchMikrotikSnapshotList('', true);
        });
        q('[data-el="mt-search"]').addEventListener('input', () => {
            renderMtModalList(true, '');
        });
        q('[data-el="mt-unmapped"]').addEventListener('change', (e) => {
            state.mtUnmappedOnly = e.target.checked;
            renderMtModalList(true, '');
        });
        root.querySelectorAll('[data-mtsrc]').forEach((tab) => {
            tab.addEventListener('click', () => {
                state.mtSource = tab.dataset.mtsrc;
                root.querySelectorAll('[data-mtsrc]').forEach((x) => x.classList.toggle('active', x.dataset.mtsrc === state.mtSource));
                renderMtModalList(true, '');
            });
        });

        // Quick Picker di dalam Modal Tambah / Edit Titik
        q('[data-act="qp-load"]').addEventListener('click', () => fetchMikrotikSnapshotList('', false));
        q('[data-el="qp-filter"]').addEventListener('input', populateQuickPicker);
        root.querySelectorAll('[data-qpsrc]').forEach((tab) => {
            tab.addEventListener('click', () => {
                state.qpSource = tab.dataset.qpsrc;
                root.querySelectorAll('[data-qpsrc]').forEach((x) => x.classList.toggle('active', x.dataset.qpsrc === state.qpSource));
                populateQuickPicker();
            });
        });
        q('[data-el="qp-select"]').addEventListener('change', (e) => {
            const idx = e.target.value;
            if (idx === '') return;
            const c = state.mtClients[Number(idx)];
            if (!c) return;
            const displayLbl = getClientDisplayLabel(c);
            const form = q('[data-form="node"]');
            form.elements.type.value       = c.suggested_type || 'pelanggan';
            form.elements.name.value       = displayLbl;
            form.elements.pppoe_user.value = c.username || '';
            form.elements.ip_address.value = c.ip || '';
            form.elements.status.value     = c.map_status || 'aktif';
            if (c.phone) form.elements.phone.value = c.phone;
            form.elements.notes.value      = buildNotesFromClient(c);
            toast(`Data ${displayLbl} diisi otomatis (${c.source.toUpperCase()}).`);
        });

        function startPinCustomer(prefill = {}) {
            state.addType = 'pelanggan';
            q('[data-el="add-type"]').value = 'pelanggan';
            state.pendingPrefill = Object.assign({ type: 'pelanggan' }, prefill);
            setMode('add_node');
            toast(`Klik lokasi di peta atau tekan "Pakai GPS Saya" untuk ${prefill.name || 'pelanggan'}.`);
        }

        loadData(true);
        setAutoRefreshSec(state.autoSec, false);

        return {
            map,
            reload: () => loadData(false),
            toggleFullscreen,
            setAutoRefreshSec,
            invalidateSize: () => setTimeout(() => map.invalidateSize(), 120),
            startPinCustomer
        };
    }

    global.DoitNetMap = { init: createController };
})(window);
