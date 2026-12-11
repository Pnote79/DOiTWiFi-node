(function () {
    'use strict';

    let sellerFilter = 'all';
    let tpCurrentBal = 0;

    const searchEl = document.getElementById('q');
    const rows     = Array.from(document.querySelectorAll('.sl-row'));
    const emptyRow = document.getElementById('emptyRow');

    function rp(n) {
        return 'Rp ' + Number(n || 0).toLocaleString('id-ID');
    }

    function applyTheme(mode) {
        const dark = mode === 'dark';
        document.body.classList.toggle('light', !dark);
        const btn = document.getElementById('btn-theme');
        if (btn) btn.textContent = dark ? '☀️ Terang' : '🌙 Gelap';
    }
    window.toggleSlTheme = function () {
        const next = document.body.classList.contains('light') ? 'dark' : 'light';
        localStorage.setItem('theme', next);
        applyTheme(next);
    };

    window.switchTab = function (tab) {
        const isSellers = tab === 'sellers';
        document.getElementById('paneSellers').hidden = !isSellers;
        document.getElementById('paneLogs').hidden    = isSellers;
        document.getElementById('tabBtnSellers').classList.toggle('active', isSellers);
        document.getElementById('tabBtnLogs').classList.toggle('active', !isSellers);
    };

    window.openAddModal = function () {
        $('#modalAdd').modal('show');
    };

    window.openEditModal = function (s) {
        document.getElementById('edit-id').value       = s.id;
        document.getElementById('edit-username').value = s.username || '';
        document.getElementById('edit-phone').value    = s.phone || '';
        document.getElementById('edit-telegram').value = s.telegram || '';
        document.getElementById('edit-chatid').value   = s.chat_id || '';
        document.getElementById('edit-active').value   = String(s.is_active ?? 1);
        document.getElementById('edit-password').value = '';
        $('#modalEdit').modal('show');
    };

    window.openTopupModal = function (id, username, curBalance) {
        tpCurrentBal = Number(curBalance || 0);
        document.getElementById('tp-id').value          = id;
        document.getElementById('tp-name').textContent  = username;
        document.getElementById('tp-mode').value        = 'add';
        document.getElementById('tp-amount').value      = '50000';
        document.getElementById('tp-message').value     = '';
        updateTopupPreview();
        $('#modalTopup').modal('show');
    };

    window.setTopupAmt = function (val) {
        document.getElementById('tp-amount').value = val;
        updateTopupPreview();
    };

    window.updateTopupPreview = function () {
        const mode   = document.getElementById('tp-mode').value;
        const amt    = parseInt(document.getElementById('tp-amount').value || '0', 10) || 0;
        const after  = mode === 'deduct' ? (tpCurrentBal - amt) : (tpCurrentBal + amt);
        const box    = document.getElementById('tpPreview');
        document.getElementById('tpCur').textContent   = rp(tpCurrentBal);
        document.getElementById('tpAfter').textContent = rp(after);
        box.classList.toggle('deduct', mode === 'deduct' || after < 0);
    };

    window.setSellerFilter = function (sf) {
        sellerFilter = sf;
        document.querySelectorAll('[data-sf]').forEach(b =>
            b.classList.toggle('active', b.dataset.sf === sf)
        );
        applyFilters();
    };

    function applyFilters() {
        const q = (searchEl?.value || '').trim().toLowerCase();
        let visible = 0;

        rows.forEach(row => {
            let okS = true;
            if (sellerFilter === 'active')   okS = row.dataset.active === 'yes';
            if (sellerFilter === 'inactive') okS = row.dataset.active === 'no';
            if (sellerFilter === 'low')      okS = row.dataset.low === 'yes';
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okQ;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
    }

    document.querySelectorAll('[data-sf]').forEach(b =>
        b.addEventListener('click', () => window.setSellerFilter(b.dataset.sf))
    );
    searchEl?.addEventListener('input', applyFilters);

    document.querySelectorAll('.act-form').forEach(form => {
        form.addEventListener('submit', e => {
            if (form.dataset.ok === '1') return;
            e.preventDefault();
            const title = form.dataset.title || 'Konfirmasi';
            const text  = form.dataset.text || 'Lanjutkan?';
            const btn   = form.dataset.confirm || 'Ya';
            const color = form.dataset.color || '#2563eb';
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title, text, icon: 'question',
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
})();
