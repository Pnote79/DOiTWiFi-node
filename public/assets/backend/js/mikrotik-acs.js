(function () {
    'use strict';

    let activeFilter = (window.MK_ACS_CFG && window.MK_ACS_CFG.initialFilter) || 'all';
    const searchEl   = document.getElementById('q');
    const rows       = Array.from(document.querySelectorAll('.acs-row'));
    const emptyRow   = document.getElementById('emptyRow');
    const infoEl     = document.getElementById('visibleInfo');

    function applyTheme(mode) {
        const dark = mode === 'dark';
        document.body.classList.toggle('light', !dark);
        const btn = document.getElementById('btn-theme');
        if (btn) btn.textContent = dark ? '☀️ Terang' : '🌙 Gelap';
    }
    window.toggleMkTheme = function () {
        const next = document.body.classList.contains('light') ? 'dark' : 'light';
        localStorage.setItem('theme', next);
        applyTheme(next);
    };

    window.openWifiModal = function (id, serial, ssid) {
        document.getElementById('wfDeviceId').value = id;
        document.getElementById('wfDeviceLabel').textContent = serial || id;
        document.getElementById('wfSsid').value = ssid || '';
        document.getElementById('wfPass').value = '';
        if (typeof $ !== 'undefined' && $.fn.modal) {
            $('#wifiModal').modal('show');
        }
    };

    window.resetAcsServerForm = function () {
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        set('acsSrvId', '0');
        set('acsSrvName', '');
        set('acsSrvUrl', '');
        set('acsSrvUser', '');
        set('acsSrvPass', '');
        set('acsSrvToken', '');
        set('acsSrvNotes', '');
        const act = document.getElementById('acsSrvActive');
        if (act) act.checked = true;
        const hd = document.getElementById('acsFormHeading');
        if (hd) hd.textContent = '➕ Tambah Server ACS Baru';
        const tr = document.getElementById('acsTestResult');
        if (tr) tr.textContent = '';
    };

    window.openAcsServersModal = function (resetForm) {
        if (resetForm) window.resetAcsServerForm();
        if (typeof $ !== 'undefined' && $.fn.modal) {
            $('#acsServersModal').modal('show');
        }
    };

    window.editAcsServer = function (id, name, url, user, notes, isActive) {
        const set = (elId, v) => { const el = document.getElementById(elId); if (el) el.value = v; };
        set('acsSrvId', String(id));
        set('acsSrvName', name || '');
        set('acsSrvUrl', url || '');
        set('acsSrvUser', user || '');
        set('acsSrvPass', '');
        set('acsSrvToken', '');
        set('acsSrvNotes', notes || '');
        const act = document.getElementById('acsSrvActive');
        if (act) act.checked = !!isActive;
        const hd = document.getElementById('acsFormHeading');
        if (hd) hd.textContent = '✏️ Edit Server ACS #' + id;
        const tr = document.getElementById('acsTestResult');
        if (tr) tr.textContent = '';
        document.getElementById('acsSrvName')?.focus();
    };

    async function runAcsTest(payload, btn) {
        const cfg = window.MK_ACS_CFG || {};
        const tr  = document.getElementById('acsTestResult');
        const oldTxt = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '⏳...'; }
        if (tr)  { tr.style.color = '#64748b'; tr.textContent = 'Menguji koneksi GenieACS...'; }
        try {
            const fd = new FormData();
            fd.append('ajax', 'test_acs_server');
            fd.append('csrf_token', cfg.csrfToken || '');
            Object.entries(payload).forEach(([k, v]) => fd.append(k, String(v ?? '')));
            const res = await fetch(cfg.acsUrl || window.location.pathname, {
                method: 'POST',
                body: fd,
                cache: 'no-store',
                credentials: 'same-origin'
            });
            const data = await res.json();
            if (tr) {
                tr.style.color = data.ok ? '#16a34a' : '#dc2626';
                tr.textContent = (data.ok ? '✅ ' : '❌ ') + (data.message || '');
            }
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    toast: true,
                    position: 'top-end',
                    icon: data.ok ? 'success' : 'error',
                    title: data.message || (data.ok ? 'Terhubung' : 'Gagal terhubung'),
                    showConfirmButton: false,
                    timer: 3200
                });
            }
        } catch (err) {
            if (tr) { tr.style.color = '#dc2626'; tr.textContent = '❌ Gagal menghubungi endpoint tes.'; }
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = oldTxt; }
        }
    }

    window.testAcsServer = function (id, btn) {
        runAcsTest({ server_id: id }, btn);
    };

    window.testAcsForm = function (btn) {
        runAcsTest({
            server_id: document.getElementById('acsSrvId')?.value || '0',
            url:       document.getElementById('acsSrvUrl')?.value || '',
            username:  document.getElementById('acsSrvUser')?.value || '',
            password:  document.getElementById('acsSrvPass')?.value || '',
            api_token: document.getElementById('acsSrvToken')?.value || ''
        }, btn);
    };

    window.setAcsFilter = function (st) {
        activeFilter = st;
        document.querySelectorAll('[data-st]').forEach(b =>
            b.classList.toggle('active', b.dataset.st === st)
        );
        applyFilters();
    };

    function applyFilters() {
        const q = (searchEl?.value || '').trim().toLowerCase();
        let visible = 0;

        rows.forEach(row => {
            let okS = true;
            if (activeFilter === 'online')  okS = row.dataset.online === 'yes';
            if (activeFilter === 'offline') okS = row.dataset.online === 'no';
            if (activeFilter === 'lowrx')   okS = row.dataset.lowrx === 'yes';
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okQ;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
        if (infoEl) infoEl.textContent = `Menampilkan ${visible} dari ${rows.length} perangkat`;
    }

    document.querySelectorAll('[data-st]').forEach(b =>
        b.addEventListener('click', () => window.setAcsFilter(b.dataset.st))
    );
    searchEl?.addEventListener('input', applyFilters);

    document.querySelectorAll('.act-form').forEach(form => {
        form.addEventListener('submit', e => {
            if (form.dataset.ok === '1') return;
            e.preventDefault();
            const title = form.dataset.title || 'Konfirmasi';
            const text  = form.dataset.text || 'Lanjutkan aksi ini?';
            const btn   = form.dataset.confirm || 'Ya';
            const color = form.dataset.color || '#2563eb';
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title,
                    text,
                    icon: 'question',
                    showCancelButton: true,
                    confirmButtonColor: color,
                    confirmButtonText: btn,
                    cancelButtonText: 'Batal'
                }).then(r => {
                    if (r.isConfirmed) {
                        form.dataset.ok = '1';
                        form.submit();
                    }
                });
            } else if (confirm(text)) {
                form.dataset.ok = '1';
                form.submit();
            }
        });
    });

    applyFilters();
})();
