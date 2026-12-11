(function () {
    'use strict';

    let activeStatus = (window.MK_STATIC_CFG && window.MK_STATIC_CFG.initialFilter) || 'all';
    let autoTimer    = null;
    const searchEl   = document.getElementById('q');
    const rows       = Array.from(document.querySelectorAll('.nw-row'));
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
        const next = localStorage.getItem('nw_auto') !== '1';
        localStorage.setItem('nw_auto', next ? '1' : '0');
        applyAutoState(next);
    };
    applyAutoState(localStorage.getItem('nw_auto') === '1');

    window.copyText = function (txt, btn) {
        if (!navigator.clipboard) return;
        navigator.clipboard.writeText(txt).then(() => {
            const old = btn.textContent;
            btn.textContent = '✓';
            setTimeout(() => btn.textContent = old, 1200);
        });
    };

    window.setStatusFilter = function (st) {
        activeStatus = st;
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
            if (activeStatus === 'up')     okS = row.dataset.status === 'up';
            if (activeStatus === 'down')   okS = row.dataset.status === 'down';
            if (activeStatus === 'isolir') okS = row.dataset.isolir === 'yes';
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okQ;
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
