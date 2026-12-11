(function () {
    'use strict';

    function applyTheme(mode) {
        const dark = mode === 'dark';
        document.body.classList.toggle('light', !dark);
        const btn = document.getElementById('btn-theme');
        if (btn) btn.textContent = dark ? '☀️ Terang' : '🌙 Gelap';
    }
    window.togglePayTheme = function () {
        const next = document.body.classList.contains('light') ? 'dark' : 'light';
        localStorage.setItem('theme', next);
        applyTheme(next);
    };

    window.openOrderDetail = function (d) {
        document.getElementById('mdOid').textContent    = d.order_id || '-';
        document.getElementById('mdSt').textContent     = d.status || '-';
        document.getElementById('mdAmt').textContent    = d.total || '-';
        document.getElementById('mdWa').textContent     = d.wa || '-';
        document.getElementById('mdClient').textContent = d.client || '-';
        document.getElementById('mdGw').textContent     = d.gateway || '-';
        document.getElementById('mdVc').textContent     = d.voucher || '-';
        document.getElementById('mdCre').textContent    = d.created_at || '-';
        document.getElementById('mdPaid').textContent   = d.paid_at || '-';
        document.getElementById('mdKind').textContent   = d.kind || '-';
        document.getElementById('mdSrc').textContent    = d.settle_source || '-';
        const errWrap = document.getElementById('mdErrWrap');
        if (d.error) {
            document.getElementById('mdErr').textContent = d.error;
            errWrap.style.display = '';
        } else {
            errWrap.style.display = 'none';
        }
        $('#orderModal').modal('show');
    };

    document.querySelectorAll('.act-form').forEach(form => {
        form.addEventListener('submit', e => {
            if (form.dataset.ok === '1') return;
            e.preventDefault();
            const title = form.dataset.title || 'Konfirmasi';
            const text  = form.dataset.text || 'Lanjutkan?';
            const btn   = form.dataset.confirm || 'Ya';
            const color = form.dataset.color || '#16a34a';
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
