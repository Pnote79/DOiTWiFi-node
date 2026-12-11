(function () {
    'use strict';

    let activeFilter = (window.HS_BIND_CFG && window.HS_BIND_CFG.initialFilter) || 'all';
    const searchEl   = document.getElementById('q');
    const rows       = Array.from(document.querySelectorAll('.bind-row'));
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

    window.openAddBinding = function () {
        document.getElementById('bindModalTitle').textContent = '➕ Tambah IP Binding Baru';
        document.getElementById('b_id').value      = '';
        document.getElementById('b_mac').value     = '';
        document.getElementById('b_addr').value    = '';
        document.getElementById('b_to').value      = '';
        document.getElementById('b_type').value    = 'bypassed';
        document.getElementById('b_server').value  = 'all';
        document.getElementById('b_comment').value = '';
        $('#modalBinding').modal('show');
    };

    window.openEditBinding = function (b) {
        document.getElementById('bindModalTitle').textContent = '✏️ Edit IP Binding';
        document.getElementById('b_id').value      = b.id || '';
        document.getElementById('b_mac').value     = b.mac || '';
        document.getElementById('b_addr').value    = b.address || '';
        document.getElementById('b_to').value      = b.to_address || '';
        document.getElementById('b_type').value    = b.type || 'bypassed';
        const srvSel = document.getElementById('b_server');
        const srvVal = b.server || 'all';
        if (!Array.from(srvSel.options).some(o => o.value === srvVal)) {
            srvSel.add(new Option(srvVal, srvVal));
        }
        srvSel.value = srvVal;
        document.getElementById('b_comment').value = b.comment || '';
        $('#modalBinding').modal('show');
    };

    window.setBindFilter = function (bf) {
        activeFilter = bf;
        document.querySelectorAll('[data-bf]').forEach(b =>
            b.classList.toggle('active', b.dataset.bf === bf)
        );
        applyFilters();
    };

    function applyFilters() {
        const q = (searchEl?.value || '').trim().toLowerCase();
        let visible = 0;

        rows.forEach(row => {
            let okS = true;
            const isDis = row.dataset.disabled === 'yes';
            if (activeFilter === 'disabled') okS = isDis;
            else if (activeFilter !== 'all') okS = !isDis && row.dataset.type === activeFilter;
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okQ;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
        if (infoEl) infoEl.textContent = `Menampilkan ${visible} dari ${rows.length} aturan`;
    }

    document.querySelectorAll('[data-bf]').forEach(b =>
        b.addEventListener('click', () => window.setBindFilter(b.dataset.bf))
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
