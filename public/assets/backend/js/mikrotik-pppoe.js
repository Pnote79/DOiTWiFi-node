(function () {
    'use strict';

    let activeStatus = (window.MK_PPPOE_CFG && window.MK_PPPOE_CFG.initialFilter) || 'all';
    const searchEl   = document.getElementById('q');
    const profileEl  = document.getElementById('profileFilter');
    const rows       = Array.from(document.querySelectorAll('.pppoe-row'));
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

    window.setStatusFilter = function (st) {
        activeStatus = st;
        document.querySelectorAll('[data-st]').forEach(b =>
            b.classList.toggle('active', b.dataset.st === st)
        );
        applyFilters();
    };

    function applyFilters() {
        const q  = (searchEl?.value || '').trim().toLowerCase();
        const pf = profileEl ? profileEl.value : '';
        let visible = 0;

        rows.forEach(row => {
            const okS = activeStatus === 'all' || row.dataset.status === activeStatus;
            const okP = !pf || row.dataset.profile === pf;
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okP && okQ;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
        if (infoEl) infoEl.textContent = `Menampilkan ${visible} dari ${rows.length} akun`;
    }

    document.querySelectorAll('[data-st]').forEach(b =>
        b.addEventListener('click', () => window.setStatusFilter(b.dataset.st))
    );
    searchEl?.addEventListener('input', applyFilters);
    profileEl?.addEventListener('change', applyFilters);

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
