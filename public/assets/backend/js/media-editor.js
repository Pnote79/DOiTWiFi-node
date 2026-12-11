/* ==========================================================================
 * media-editor.js — Interaksi Studio Editor Icon, Banner & Galeri Media
 * Path            : assets/backend/js/media-editor.js
 * ========================================================================== */
(function () {
    'use strict';

    const BOOT = window.DOIT_MEDIA_BOOT || {};
    const API_URL = BOOT.apiUrl || window.location.pathname;
    const CSRF    = BOOT.csrf || '';

    let state = {
        settings: BOOT.settings || {},
        resolved: BOOT.resolved || {},
        gallery:  Array.isArray(BOOT.gallery) ? BOOT.gallery : [],
        filterCat: 'all',
        search: '',
        previewSlideIdx: 0,
        pickerCallback: null,
        replaceTarget: ''
    };

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function toast(msg, icon = 'success') {
        if (window.Swal) {
            window.Swal.fire({
                toast: true,
                position: 'top-end',
                icon,
                title: msg,
                showConfirmButton: false,
                timer: 2600,
                timerProgressBar: true
            });
        } else {
            alert(msg);
        }
    }

    async function apiPost(action, formDataOrObj) {
        let fd;
        if (formDataOrObj instanceof FormData) {
            fd = formDataOrObj;
        } else {
            fd = new FormData();
            Object.entries(formDataOrObj || {}).forEach(([k, v]) => {
                if (v !== undefined && v !== null) fd.append(k, String(v));
            });
        }
        fd.append('csrf', CSRF);
        fd.append('ajax', action);

        const res = await fetch(API_URL, {
            method: 'POST',
            body: fd,
            cache: 'no-store',
            credentials: 'same-origin'
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
            throw new Error(data.message || 'Permintaan gagal.');
        }
        if (data.state) {
            state.settings = data.state.settings || state.settings;
            state.resolved = data.state.resolved || state.resolved;
            state.gallery  = Array.isArray(data.state.gallery) ? data.state.gallery : state.gallery;
            renderAll();
        }
        return data;
    }

    /* ==================== TABS ==================== */
    document.querySelectorAll('.me-tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            document.querySelectorAll('.me-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
            document.querySelectorAll('.me-tab-pane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + tab));
        });
    });

    /* ==================== RENDER STATS & SLOTS ==================== */
    function renderStats() {
        const banners = Array.isArray(state.settings.banners) ? state.settings.banners : [];
        const activeBanners = banners.filter((b) => b.active).length;
        if ($('stat-gallery-cnt')) $('stat-gallery-cnt').textContent = String(state.gallery.length);
        if ($('stat-banner-cnt'))  $('stat-banner-cnt').textContent  = `${activeBanners}/${banners.length}`;
        if ($('stat-brand-status')) {
            const hasLogo = !!(state.resolved.logo || state.resolved.favicon);
            $('stat-brand-status').textContent = hasLogo ? 'Kustom Aktif' : 'Default';
        }
    }

    function renderSlot(slotKey, previewId, urlInputId, emptyText) {
        const box = $(previewId);
        const inp = $(urlInputId);
        const raw = state.settings[slotKey] || '';
        const url = state.resolved[slotKey] || '';
        if (inp) inp.value = raw;
        if (!box) return;
        if (url) {
            box.innerHTML = `<img src="${esc(url)}" alt="${esc(slotKey)}">`;
        } else {
            box.innerHTML = `<div class="me-empty-note">${esc(emptyText)}</div>`;
        }
    }

    function renderSlots() {
        renderSlot('favicon',  'prev-favicon',  'inp-favicon',  'Menggunakan Favicon Default');
        renderSlot('logo',     'prev-logo',     'inp-logo',     'Menggunakan Icon Wi-Fi Default');
        renderSlot('login_bg', 'prev-login-bg', 'inp-login-bg', 'Menggunakan Background Gradasi Default');

        // Live preview tab browser favicon
        const tabFav = $('mock-tab-favicon');
        if (tabFav) {
            tabFav.src = state.resolved.favicon || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230f172a'/%3E%3Cpath d='M18 28a20 20 0 0 1 28 0M24 36a12 12 0 0 1 16 0' stroke='%2338bdf8' stroke-width='4.5' stroke-linecap='round' fill='none'/%3E%3Ccircle cx='32' cy='45' r='4' fill='%2322c55e'/%3E%3C/svg%3E";
        }
        // Live update browser tab favicon halaman admin ini juga
        if (state.resolved.favicon) {
            const link = document.querySelector('link[rel="icon"]');
            if (link) link.href = state.resolved.favicon;
        }
        // Live preview logo di mockup HP
        const phLogo = $('phone-logo-slot');
        if (phLogo) {
            if (state.resolved.logo) {
                phLogo.innerHTML = `<img src="${esc(state.resolved.logo)}" alt="Logo">`;
            } else {
                phLogo.textContent = '📶';
            }
        }
    }

    /* ==================== RENDER BANNERS & PHONE PREVIEW ==================== */
    function renderBanners() {
        const listEl = $('me-banner-list');
        const banners = Array.isArray(state.settings.banners) ? state.settings.banners : [];

        if ($('sel-hero-mode')) $('sel-hero-mode').value = state.settings.hero_mode || 'both';
        if ($('inp-autoplay'))  $('inp-autoplay').value  = String(state.settings.autoplay ?? 5);

        if (listEl) {
            if (!banners.length) {
                listEl.innerHTML = `
                    <div class="text-center py-4 text-muted">
                        <div style="font-size:32px;">🖼️</div>
                        <div class="font-weight-bold mt-1">Belum ada banner promo</div>
                        <div class="small">Klik <b>+ Tambah Banner</b> di atas untuk menambahkan banner gambar ke Portal Tagihan &amp; Promo.</div>
                    </div>`;
            } else {
                listEl.innerHTML = banners.map((b, idx) => {
                    const imgUrl = b.resolved_url || b.image;
                    const badge  = b.active
                        ? '<span class="badge badge-success">Aktif</span>'
                        : '<span class="badge badge-secondary">Nonaktif</span>';
                    return `
                        <div class="me-banner-item ${b.active ? '' : 'is-off'}">
                            <img class="me-banner-thumb" src="${esc(imgUrl)}" alt="Banner ${idx + 1}">
                            <div class="me-banner-meta">
                                <h6>#${idx + 1} ${esc(b.title || '(Tanpa Judul)')} ${badge}</h6>
                                <p>${esc(b.subtitle || 'Tidak ada subjudul')}</p>
                                <div class="small text-muted">${b.link ? '🔗 ' + esc(b.link) : 'Tanpa tautan klik'}</div>
                            </div>
                            <div class="me-banner-actions">
                                <button type="button" class="me-mini-btn" data-bnr-act="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Naikkan">⬆️</button>
                                <button type="button" class="me-mini-btn" data-bnr-act="down" data-idx="${idx}" ${idx === banners.length - 1 ? 'disabled' : ''} title="Turunkan">⬇️</button>
                                <button type="button" class="me-mini-btn pri" data-bnr-act="edit" data-idx="${idx}">✏️ Edit</button>
                                <button type="button" class="me-mini-btn" data-bnr-act="toggle" data-idx="${idx}">${b.active ? '🙈 Off' : '👁️ On'}</button>
                                <button type="button" class="me-mini-btn del" data-bnr-act="delete" data-idx="${idx}">🗑️</button>
                            </div>
                        </div>`;
                }).join('');
            }
        }

        renderPhonePreview();
    }

    function renderPhonePreview() {
        const active = (state.settings.banners || []).filter((b) => b.active);
        const mode   = state.settings.hero_mode || 'both';
        const slideBox = $('phone-banner-wrap');
        const heroBox  = $('phone-hero-card');
        if (!slideBox || !heroBox) return;

        if (!active.length) {
            slideBox.style.display = 'none';
            heroBox.style.display  = 'block';
            heroBox.style.backgroundImage = '';
            return;
        }

        if (state.previewSlideIdx >= active.length) state.previewSlideIdx = 0;
        const cur = active[state.previewSlideIdx];
        const img = cur.resolved_url || cur.image;

        if (mode === 'overlay') {
            slideBox.style.display = 'none';
            heroBox.style.display  = 'block';
            heroBox.style.backgroundImage = `linear-gradient(135deg, rgba(15,23,42,.72), rgba(37,99,235,.55)), url('${img.replace(/'/g, '%27')}')`;
            heroBox.style.backgroundSize = 'cover';
            heroBox.style.backgroundPosition = 'center';
            return;
        }

        heroBox.style.backgroundImage = '';
        heroBox.style.display = (mode === 'replace') ? 'none' : 'block';
        slideBox.style.display = 'block';

        const capHtml = (cur.title || cur.subtitle)
            ? `<div class="me-phone-cap">
                    ${cur.title ? `<strong>${esc(cur.title)}</strong>` : ''}
                    ${cur.subtitle ? `<span>${esc(cur.subtitle)}</span>` : ''}
               </div>`
            : '';
        const dotsHtml = active.length > 1
            ? `<div class="me-phone-dots">${active.map((_, i) => `<i class="${i === state.previewSlideIdx ? 'on' : ''}" data-pdot="${i}"></i>`).join('')}</div>`
            : '';

        slideBox.innerHTML = `
            <div class="me-phone-slide">
                <img src="${esc(img)}" alt="Preview Banner">
                ${capHtml}
            </div>
            ${dotsHtml}`;

        slideBox.querySelectorAll('[data-pdot]').forEach((d) => {
            d.addEventListener('click', () => {
                state.previewSlideIdx = Number(d.dataset.pdot) || 0;
                renderPhonePreview();
            });
        });
    }

    /* ==================== RENDER GALLERY ==================== */
    function renderGallery() {
        const grid = $('me-gallery-grid');
        if (!grid) return;

        const q = state.search.trim().toLowerCase();
        const items = state.gallery.filter((it) => {
            if (state.filterCat !== 'all' && it.category !== state.filterCat) return false;
            if (q && !(it.label.toLowerCase().includes(q) || it.filename.toLowerCase().includes(q))) return false;
            return true;
        });

        if (!items.length) {
            grid.innerHTML = `<div class="col-12 text-center text-muted py-4">Belum ada gambar di kategori ini. Unggah icon, banner, atau gambar di area upload di atas.</div>`;
            return;
        }

        grid.innerHTML = items.map((it) => {
            const dim = (it.width && it.height) ? `${it.width}×${it.height}px · ` : '';
            const catLabel = it.category === 'icon' ? 'Icon' : (it.category === 'banner' ? 'Banner' : 'Img');
            return `
                <div class="me-gal-item">
                    <div class="me-gal-thumb">
                        <span class="me-gal-cat ${esc(it.category)}">${catLabel}</span>
                        <img src="${esc(it.url)}" alt="${esc(it.label)}" loading="lazy">
                    </div>
                    <div class="me-gal-body">
                        <div class="me-gal-name" title="${esc(it.filename)}">${esc(it.label)}</div>
                        <div class="me-gal-info">${dim}${esc(it.size_human)} · ${esc(it.ext.toUpperCase())}</div>
                        <div class="me-gal-btns">
                            <button type="button" class="me-mini-btn pri" data-gal-act="set_logo" data-path="${esc(it.path)}" title="Jadikan Logo Brand">🎯 Logo</button>
                            <button type="button" class="me-mini-btn pri" data-gal-act="set_fav" data-path="${esc(it.path)}" title="Jadikan Favicon Tab">⭐ Fav</button>
                            <button type="button" class="me-mini-btn pri" data-gal-act="add_banner" data-path="${esc(it.path)}" data-label="${esc(it.label)}" title="Tambahkan ke Banner Portal">🖼️ +Banner</button>
                            <button type="button" class="me-mini-btn" data-gal-act="replace" data-file="${esc(it.filename)}" data-cat="${esc(it.category)}" data-label="${esc(it.label)}" title="Ganti File Gambar">🔄 Ganti</button>
                            <button type="button" class="me-mini-btn" data-gal-act="meta" data-file="${esc(it.filename)}" data-cat="${esc(it.category)}" data-label="${esc(it.label)}" title="Edit Nama & Kategori">✏️ Edit</button>
                            <button type="button" class="me-mini-btn" data-gal-act="copy" data-url="${esc(it.url)}" title="Salin URL Gambar">📋 URL</button>
                            <button type="button" class="me-mini-btn del" data-gal-act="delete" data-file="${esc(it.filename)}" title="Hapus Permanen">🗑️</button>
                        </div>
                    </div>
                </div>`;
        }).join('');
    }

    function renderAll() {
        renderStats();
        renderSlots();
        renderBanners();
        renderGallery();
    }

    /* ==================== SLOT ACTIONS (FAVICON / LOGO / LOGIN BG) ==================== */
    document.querySelectorAll('[data-slot-upload]').forEach((inp) => {
        inp.addEventListener('change', async () => {
            const file = inp.files && inp.files[0];
            if (!file) return;
            const slot = inp.dataset.slotUpload;
            const cat  = slot === 'login_bg' ? 'banner' : 'icon';
            try {
                const fd = new FormData();
                fd.append('file', file);
                fd.append('category', cat);
                fd.append('assign_slot', slot);
                await apiPost('upload', fd);
                toast('Gambar berhasil diunggah & langsung aktif!');
            } catch (err) {
                toast(err.message, 'error');
            } finally {
                inp.value = '';
            }
        });
    });

    document.querySelectorAll('[data-slot-save]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const slot = btn.dataset.slotSave;
            const inp  = $(btn.dataset.input);
            const val  = inp ? inp.value.trim() : '';
            try {
                await apiPost('set_slot', { slot, value: val });
                toast('Pengaturan gambar disimpan!');
            } catch (err) {
                toast(err.message, 'error');
            }
        });
    });

    document.querySelectorAll('[data-slot-reset]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const slot = btn.dataset.slotReset;
            try {
                await apiPost('set_slot', { slot, value: '' });
                toast('Dikembalikan ke default.');
            } catch (err) {
                toast(err.message, 'error');
            }
        });
    });

    document.querySelectorAll('[data-slot-pick]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const slot = btn.dataset.slotPick;
            openGalleryPicker(async (item) => {
                try {
                    await apiPost('set_slot', { slot, value: item.path });
                    toast('Gambar dipilih & diaktifkan!');
                } catch (err) {
                    toast(err.message, 'error');
                }
            });
        });
    });

    /* ==================== GALLERY PICKER MODAL ==================== */
    function openGalleryPicker(onSelect) {
        state.pickerCallback = onSelect;
        const grid = $('me-picker-grid');
        if (!grid) return;
        if (!state.gallery.length) {
            grid.innerHTML = '<div class="text-muted text-center py-3 w-100">Galeri masih kosong. Unggah gambar terlebih dahulu.</div>';
        } else {
            grid.innerHTML = state.gallery.map((it, idx) => `
                <div class="me-picker-tile" data-pick-idx="${idx}">
                    <img src="${esc(it.url)}" alt="${esc(it.label)}">
                    <span>${esc(it.label)}</span>
                </div>`).join('');
            grid.querySelectorAll('[data-pick-idx]').forEach((tile) => {
                tile.addEventListener('click', () => {
                    const item = state.gallery[Number(tile.dataset.pickIdx)];
                    if (window.jQuery) window.jQuery('#modalGalleryPicker').modal('hide');
                    if (item && typeof state.pickerCallback === 'function') {
                        state.pickerCallback(item);
                    }
                });
            });
        }
        if (window.jQuery) window.jQuery('#modalGalleryPicker').modal('show');
    }

    /* ==================== BANNER CRUD ==================== */
    function openBannerModal(idx = -1, prefillPath = '', prefillTitle = '') {
        const banners = state.settings.banners || [];
        const isEdit  = idx >= 0 && banners[idx];
        const b       = isEdit ? banners[idx] : { id: '', image: prefillPath, title: prefillTitle, subtitle: '', link: '', active: true };

        $('bnr-modal-title').textContent = isEdit ? `Edit Banner #${idx + 1}` : 'Tambah Banner Promo Baru';
        $('bnr-edit-idx').value  = String(idx);
        $('bnr-id').value        = b.id || '';
        $('bnr-image').value     = b.image || '';
        $('bnr-title').value     = b.title || '';
        $('bnr-subtitle').value  = b.subtitle || '';
        $('bnr-link').value      = b.link || '';
        $('bnr-active').checked  = b.active !== false;
        updateBannerModalPreview(b.resolved_url || b.image || '');

        if (window.jQuery) window.jQuery('#modalBannerEditor').modal('show');
    }

    function updateBannerModalPreview(src) {
        const box = $('bnr-modal-preview');
        if (!box) return;
        if (src) {
            box.innerHTML = `<img src="${esc(src)}" alt="Banner Preview">`;
        } else {
            box.innerHTML = '<div class="me-empty-note">Pilih atau unggah gambar banner (rekomendasi rasio 16:8 / 1200×600px)</div>';
        }
    }

    $('btn-add-banner')?.addEventListener('click', () => openBannerModal(-1));

    $('bnr-file-upload')?.addEventListener('change', async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        try {
            const fd = new FormData();
            fd.append('file', file);
            fd.append('category', 'banner');
            const res = await apiPost('upload', fd);
            $('bnr-image').value = res.path || '';
            updateBannerModalPreview(res.url || '');
            toast('Gambar banner terunggah!');
        } catch (err) {
            toast(err.message, 'error');
        } finally {
            e.target.value = '';
        }
    });

    $('btn-bnr-pick-gal')?.addEventListener('click', () => {
        openGalleryPicker((item) => {
            $('bnr-image').value = item.path;
            updateBannerModalPreview(item.url);
        });
    });

    $('bnr-image')?.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        if (/^https?:\/\//i.test(val)) {
            updateBannerModalPreview(val);
        }
    });

    $('form-banner-editor')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const image = $('bnr-image').value.trim();
        if (!image) {
            toast('Gambar banner wajib diisi (unggah atau pilih dari galeri).', 'warning');
            return;
        }
        try {
            await apiPost('save_banner', {
                index:    $('bnr-edit-idx').value,
                id:       $('bnr-id').value,
                image,
                title:    $('bnr-title').value.trim(),
                subtitle: $('bnr-subtitle').value.trim(),
                link:     $('bnr-link').value.trim(),
                active:   $('bnr-active').checked ? '1' : '0'
            });
            if (window.jQuery) window.jQuery('#modalBannerEditor').modal('hide');
            toast('Banner promo berhasil disimpan!');
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    $('btn-save-banner-opts')?.addEventListener('click', async () => {
        try {
            await apiPost('save_banner_options', {
                hero_mode: $('sel-hero-mode').value,
                autoplay:  $('inp-autoplay').value
            });
            toast('Mode tampilan banner diperbarui!');
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    $('me-banner-list')?.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-bnr-act]');
        if (!btn) return;
        const act = btn.dataset.bnrAct;
        const idx = Number(btn.dataset.idx);
        if (act === 'edit') {
            openBannerModal(idx);
            return;
        }
        if (act === 'delete') {
            if (!confirm('Hapus banner ini dari tampilan Portal? (File gambar tetap aman di Galeri)')) return;
        }
        try {
            await apiPost('banner_action', { sub: act, index: idx });
            toast('Daftar banner diperbarui!');
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    /* ==================== GALLERY UPLOAD & ACTIONS ==================== */
    const dropzone = $('me-dropzone');
    const galFile  = $('me-gal-file');

    async function handleMultiUpload(files) {
        if (!files || !files.length) return;
        const cat = $('me-upload-cat')?.value || 'img';
        let okCount = 0;
        for (const file of Array.from(files)) {
            const fd = new FormData();
            fd.append('file', file);
            fd.append('category', cat);
            try {
                await apiPost('upload', fd);
                okCount++;
            } catch (err) {
                toast(`${file.name}: ${err.message}`, 'error');
            }
        }
        if (okCount > 0) {
            toast(`${okCount} gambar berhasil ditambahkan ke Galeri!`);
        }
    }

    if (dropzone && galFile) {
        dropzone.addEventListener('click', () => galFile.click());
        dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
        dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
        dropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropzone.classList.remove('dragover');
            handleMultiUpload(e.dataTransfer.files);
        });
        galFile.addEventListener('change', () => {
            handleMultiUpload(galFile.files);
            galFile.value = '';
        });
    }

    // Filter & search gallery
    document.querySelectorAll('[data-gal-filter]').forEach((b) => {
        b.addEventListener('click', () => {
            state.filterCat = b.dataset.galFilter;
            document.querySelectorAll('[data-gal-filter]').forEach((x) => {
                x.classList.toggle('btn-primary', x === b);
                x.classList.toggle('btn-outline-secondary', x !== b);
            });
            renderGallery();
        });
    });
    $('me-gal-search')?.addEventListener('input', (e) => {
        state.search = e.target.value || '';
        renderGallery();
    });

    // Replace file in-place input
    const replaceInput = $('me-replace-file');
    replaceInput?.addEventListener('change', async () => {
        const file = replaceInput.files && replaceInput.files[0];
        if (!file || !state.replaceTarget) return;
        try {
            const fd = new FormData();
            fd.append('file', file);
            fd.append('replace_filename', state.replaceTarget);
            fd.append('category', replaceInput.dataset.cat || 'img');
            fd.append('label', replaceInput.dataset.label || '');
            await apiPost('upload', fd);
            toast('File gambar berhasil diganti!');
        } catch (err) {
            toast(err.message, 'error');
        } finally {
            replaceInput.value = '';
            state.replaceTarget = '';
        }
    });

    $('me-gallery-grid')?.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-gal-act]');
        if (!btn) return;
        const act = btn.dataset.galAct;
        try {
            if (act === 'set_logo') {
                await apiPost('set_slot', { slot: 'logo', value: btn.dataset.path });
                toast('Berhasil dijadikan Logo Brand utama!');
            } else if (act === 'set_fav') {
                await apiPost('set_slot', { slot: 'favicon', value: btn.dataset.path });
                toast('Berhasil dijadikan Favicon tab browser!');
            } else if (act === 'add_banner') {
                openBannerModal(-1, btn.dataset.path, btn.dataset.label || '');
            } else if (act === 'replace') {
                state.replaceTarget = btn.dataset.file || '';
                replaceInput.dataset.cat   = btn.dataset.cat || 'img';
                replaceInput.dataset.label = btn.dataset.label || '';
                replaceInput.click();
            } else if (act === 'meta') {
                const newLabel = prompt('Ubah nama/label gambar:', btn.dataset.label || '');
                if (newLabel === null) return;
                const newCat = prompt('Kategori (ketik: icon, banner, atau img):', btn.dataset.cat || 'img');
                if (newCat === null) return;
                await apiPost('update_meta', {
                    filename: btn.dataset.file,
                    label: newLabel.trim(),
                    category: newCat.trim().toLowerCase()
                });
                toast('Info gambar diperbarui!');
            } else if (act === 'copy') {
                const fullUrl = new URL(btn.dataset.url, window.location.href).href;
                await navigator.clipboard.writeText(fullUrl);
                toast('URL gambar disalin ke clipboard!');
            } else if (act === 'delete') {
                if (!confirm('Hapus gambar ini secara permanen dari server?')) return;
                await apiPost('delete_file', { filename: btn.dataset.file });
                toast('Gambar dihapus.');
            }
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    renderAll();
})();
