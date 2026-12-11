(function () {
    'use strict';

    let activeStatus = (window.HS_HOST_CFG && window.HS_HOST_CFG.initialFilter) || 'all';
    let autoTimer    = null;
    const searchEl   = document.getElementById('q');
    const srvEl      = document.getElementById('serverFilter');
    const rows       = Array.from(document.querySelectorAll('.host-row'));
    const emptyRow   = document.getElementById('emptyRow');
    const infoEl     = document.getElementById('visibleInfo');

    function applyTheme(mode) {
        const dark = mode === 'dark';
        document.body.classList.toggle('light', !dark);
        const btn = document.getElementById('btn-theme');
        if (btn) btn.textContent = dark ? '☀️ Terang' : '🌙 Gelap';
    }
    window.toggleHsTheme = function () {
        const next = document.body.classList.contains('light') ? 'dark' : 'light';
        localStorage.setItem('theme', next);
        applyTheme(next);
    };

    function applyAutoState(enabled) {
        const btn = document.getElementById('btn-auto');
        if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
        if (enabled) {
            autoTimer = setInterval(() => location.reload(), 30000);
            if (btn) { btn.classList.add('auto-on'); btn.textContent = '⏱ Auto: ON'; }
        } else {
            if (btn) { btn.classList.remove('auto-on'); btn.textContent = '⏱ Auto 30s'; }
        }
    }
    window.toggleAutoRefresh = function () {
        const next = localStorage.getItem('hs_host_auto') !== '1';
        localStorage.setItem('hs_host_auto', next ? '1' : '0');
        applyAutoState(next);
    };
    applyAutoState(localStorage.getItem('hs_host_auto') === '1');

    window.openBindModal = function (d) {
        document.getElementById('bmMac').value     = d.mac || '';
        document.getElementById('bmAddr').value    = d.address || '';
        document.getElementById('bmToAddr').value  = d.to_address || '';
        document.getElementById('bmServer').value  = d.server || 'all';
        document.getElementById('bmType').value    = 'bypassed';
        document.getElementById('bmComment').value = d.comment || '';
        $('#bindModal').modal('show');
    };

    window.setStatusFilter = function (st) {
        activeStatus = st;
        document.querySelectorAll('[data-st]').forEach(b =>
            b.classList.toggle('active', b.dataset.st === st)
        );
        applyFilters();
    };

    function applyFilters() {
        const q  = (searchEl?.value || '').trim().toLowerCase();
        const sv = srvEl ? srvEl.value : '';
        let visible = 0;

        rows.forEach(row => {
            const okS = activeStatus === 'all' || row.dataset.status === activeStatus;
            const okV = !sv || row.dataset.server === sv;
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okV && okQ;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
        if (infoEl) infoEl.textContent = `Menampilkan ${visible} dari ${rows.length} host`;
    }

    document.querySelectorAll('[data-st]').forEach(b =>
        b.addEventListener('click', () => window.setStatusFilter(b.dataset.st))
    );
    searchEl?.addEventListener('input', applyFilters);
    srvEl?.addEventListener('change', applyFilters);

    document.querySelectorAll('.rm-form').forEach(form => {
        form.addEventListener('submit', e => {
            if (form.dataset.ok === '1') return;
            e.preventDefault();
            const lbl = form.dataset.label || 'host ini';
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title: 'Hapus Host?',
                    text: `Host ${lbl} akan dihapus dari tabel Hotspot Host (sesi aktifnya ikut terputus).`,
                    icon: 'warning',
                    showCancelButton: true,
                    confirmButtonColor: '#e11d48',
                    confirmButtonText: 'Ya, Hapus',
                    cancelButtonText: 'Batal'
                }).then(r => {
                    if (r.isConfirmed) {
                        form.dataset.ok = '1';
                        form.submit();
                    }
                });
            } else if (confirm(`Hapus host ${lbl}?`)) {
                form.dataset.ok = '1';
                form.submit();
            }
        });
    });

    applyFilters();
})();
