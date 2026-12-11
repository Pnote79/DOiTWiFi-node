(function () {
    'use strict';

    let autoTimer  = null;
    const searchEl = document.getElementById('q');
    const profEl   = document.getElementById('profileFilter');
    const srvEl    = document.getElementById('serverFilter');
    const rows     = Array.from(document.querySelectorAll('.active-row'));
    const emptyRow = document.getElementById('emptyRow');
    const infoEl   = document.getElementById('visibleInfo');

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
        const next = localStorage.getItem('hs_active_auto') !== '1';
        localStorage.setItem('hs_active_auto', next ? '1' : '0');
        applyAutoState(next);
    };
    applyAutoState(localStorage.getItem('hs_active_auto') === '1');

    function applyFilters() {
        const q  = (searchEl?.value || '').trim().toLowerCase();
        const pf = profEl ? profEl.value : '';
        const sv = srvEl ? srvEl.value : '';
        let visible = 0;

        rows.forEach(row => {
            const okQ = !q || (row.dataset.search || '').includes(q);
            const okP = !pf || row.dataset.profile === pf;
            const okS = !sv || row.dataset.server === sv;
            const show = okQ && okP && okS;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
        if (infoEl) infoEl.textContent = `Menampilkan ${visible} dari ${rows.length} sesi aktif`;
    }

    searchEl?.addEventListener('input', applyFilters);
    profEl?.addEventListener('change', applyFilters);
    srvEl?.addEventListener('change', applyFilters);

    document.querySelectorAll('.kick-form').forEach(form => {
        form.addEventListener('submit', e => {
            if (form.dataset.ok === '1') return;
            e.preventDefault();
            const user = form.dataset.user || 'user ini';
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title: 'Putuskan Koneksi?',
                    text: `Sesi aktif hotspot "${user}" akan diputus sekarang.`,
                    icon: 'warning',
                    showCancelButton: true,
                    confirmButtonColor: '#e11d48',
                    confirmButtonText: 'Ya, Kick',
                    cancelButtonText: 'Batal'
                }).then(r => {
                    if (r.isConfirmed) {
                        form.dataset.ok = '1';
                        form.submit();
                    }
                });
            } else if (confirm(`Putuskan koneksi ${user}?`)) {
                form.dataset.ok = '1';
                form.submit();
            }
        });
    });
})();
