(function () {
    'use strict';

    let syncFilter = 'all';
    const searchEl = document.getElementById('q');
    const rows     = Array.from(document.querySelectorAll('.prof-row'));
    const emptyRow = document.getElementById('emptyRow');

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

    function updateProfitPreview() {
        const sell = parseInt(document.getElementById('f_price').value || '0', 10);
        const cost = parseInt(document.getElementById('f_margin').value || '0', 10);
        const diff = (sell > 0 && cost > 0) ? Math.max(0, sell - cost) : 0;
        document.getElementById('profitVal').textContent = 'Rp ' + diff.toLocaleString('id-ID');
        updateOnLoginPreview();
    }

    function updateOnLoginPreview() {
        const box = document.getElementById('onLoginPreview');
        if (!box) return;
        const write = document.getElementById('f_write_onlogin')?.checked;
        const exp   = document.getElementById('f_expmode')?.value || 'remc';
        if (!write || exp === '0') {
            box.textContent = write ? 'on-login akan dikosongkan & scheduler MON-profile dihapus (mode 0).' : 'Script on-login & scheduler MikroTik tidak diubah.';
            return;
        }
        const prof = (document.getElementById('f_profile')?.value || 'NAMA-PROFILE').replace(/\s+/g, '');
        const val  = (document.getElementById('f_validity')?.value || '1d').trim() || '1d';
        const sell = parseInt(document.getElementById('f_price')?.value || '0', 10) || 0;
        const cost = parseInt(document.getElementById('f_margin')?.value || '0', 10) || 0;
        const net  = cost > 0 ? cost : sell;
        const lock = document.getElementById('f_lockmac')?.value || 'Enable';
        box.textContent = `:put ",${exp},${sell},${val},${net},,${lock},"; … | Scheduler: name/comment="MON-${prof}" (00:05:00) → profile="${prof}"`;
    }

    document.getElementById('f_price')?.addEventListener('input', updateProfitPreview);
    document.getElementById('f_margin')?.addEventListener('input', updateProfitPreview);
    ['f_profile', 'f_validity', 'f_expmode', 'f_lockmac', 'f_write_onlogin'].forEach(id => {
        document.getElementById(id)?.addEventListener('input', updateOnLoginPreview);
        document.getElementById(id)?.addEventListener('change', updateOnLoginPreview);
    });

    window.openAddProfile = function () {
        document.getElementById('modalTitle').textContent = '➕ Tambah Profil Paket Baru';
        document.getElementById('f_db_id').value   = '0';
        document.getElementById('f_mt_id').value   = '';
        document.getElementById('f_name').value    = '';
        document.getElementById('f_profile').value = '';
        document.getElementById('f_profile').readOnly = false;
        document.getElementById('f_simple').value  = '';
        document.getElementById('f_validity').value = '1d';
        document.getElementById('f_shared').value  = '1';
        document.getElementById('f_pool').value    = 'none';
        document.getElementById('f_price').value   = '5000';
        document.getElementById('f_margin').value  = '4000';
        document.getElementById('f_limitb').value  = '0';
        document.getElementById('f_length').value  = '6';
        document.getElementById('f_prefix').value  = '';
        if (document.getElementById('f_expmode')) document.getElementById('f_expmode').value = 'remc';
        if (document.getElementById('f_lockmac')) document.getElementById('f_lockmac').value = 'Enable';
        if (document.getElementById('f_write_onlogin')) document.getElementById('f_write_onlogin').checked = true;
        updateProfitPreview();
        $('#modalProfile').modal('show');
    };

    window.openEditProfile = function (p) {
        document.getElementById('modalTitle').textContent = '✏️ Edit Profil: ' + (p.profile || '');
        document.getElementById('f_db_id').value   = String(p.db_id || 0);
        document.getElementById('f_mt_id').value   = String(p.mt_id || '');
        document.getElementById('f_name').value    = p.display_name || p.profile || '';
        document.getElementById('f_profile').value = p.profile || '';
        document.getElementById('f_profile').readOnly = Boolean(p.mt_id);
        document.getElementById('f_simple').value  = p.rate_limit || '';
        document.getElementById('f_validity').value = p.validity && p.validity !== 'Unlimited' ? p.validity : '1d';
        document.getElementById('f_shared').value  = String(p.shared_users || 1);
        const poolSel = document.getElementById('f_pool');
        const poolVal = p.address_pool || 'none';
        if (!Array.from(poolSel.options).some(o => o.value === poolVal)) {
            const opt = new Option(poolVal, poolVal);
            poolSel.add(opt);
        }
        poolSel.value = poolVal;
        document.getElementById('f_price').value   = String(p.amount || 0);
        document.getElementById('f_margin').value  = String(p.margin || 0);
        document.getElementById('f_limitb').value  = String(p.limit_bytes || 0);
        document.getElementById('f_length').value  = String(p.length || 6);
        document.getElementById('f_prefix').value  = p.comment_prefix || '';
        if (document.getElementById('f_expmode')) document.getElementById('f_expmode').value = p.exp_mode || 'remc';
        if (document.getElementById('f_lockmac')) document.getElementById('f_lockmac').value = p.lock_mac || 'Enable';
        if (document.getElementById('f_write_onlogin')) document.getElementById('f_write_onlogin').checked = true;
        updateProfitPreview();
        $('#modalProfile').modal('show');
    };

    window.setSyncFilter = function (sf) {
        syncFilter = sf;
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
            if (syncFilter === 'synced')   okS = row.dataset.sync === 'synced';
            if (syncFilter === 'unsynced') okS = row.dataset.sync !== 'synced';
            if (syncFilter === 'priced')   okS = row.dataset.priced === 'yes';
            const okQ = !q || (row.dataset.search || '').includes(q);
            const show = okS && okQ;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
    }

    document.querySelectorAll('[data-sf]').forEach(b =>
        b.addEventListener('click', () => window.setSyncFilter(b.dataset.sf))
    );
    searchEl?.addEventListener('input', applyFilters);

    document.querySelectorAll('.del-form').forEach(form => {
        form.addEventListener('submit', e => {
            if (form.dataset.ok === '1') return;
            e.preventDefault();
            const nm = form.dataset.name || 'profil ini';
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title: 'Hapus Profil?',
                    text: `Profil ${nm} akan dihapus dari Database & MikroTik.`,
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
            } else if (confirm(`Hapus profil ${nm}?`)) {
                form.dataset.ok = '1';
                form.submit();
            }
        });
    });
})();
