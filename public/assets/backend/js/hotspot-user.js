(function () {
    'use strict';

    const ALL_USERS = window.HS_USER_CFG ? (window.HS_USER_CFG.users || []) : [];
    const PAGE_SIZE = 50;

    let statusFilter = '';
    let currentPage  = 1;
    let filtered     = ALL_USERS;
    let selectedUser = null;

    const tbody    = document.getElementById('vcBody');
    const searchEl = document.getElementById('q');
    const sellerEl = document.getElementById('filterSeller');
    const profEl   = document.getElementById('filterProfile');

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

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

    window.toggleCreateMode = function () {
        const isAuto = document.getElementById('createMode').value === 'auto';
        document.getElementById('manualFields').style.display = isAuto ? 'none' : '';
        document.getElementById('autoFields').style.display   = isAuto ? '' : 'none';
    };

    window.setStatusFilter = function (st) {
        statusFilter = st;
        document.querySelectorAll('[data-st]').forEach(b =>
            b.classList.toggle('active', b.dataset.st === st)
        );
        currentPage = 1;
        applyFilters();
    };

    function applyFilters() {
        const q  = (searchEl?.value || '').trim().toLowerCase();
        const sl = sellerEl ? sellerEl.value : '';
        const pf = profEl ? profEl.value : '';

        filtered = ALL_USERS.filter(u => {
            if (statusFilter && u.status !== statusFilter) return false;
            if (sl && u.seller !== sl) return false;
            if (pf && u.profile !== pf) return false;
            if (q) {
                const hay = (u.name + ' ' + u.profile + ' ' + u.seller + ' ' + u.mac + ' ' + u.ip + ' ' + u.comment).toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        renderTable();
    }

    function renderTable() {
        const total      = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        if (currentPage > totalPages) currentPage = totalPages;

        const start = (currentPage - 1) * PAGE_SIZE;
        const slice = filtered.slice(start, start + PAGE_SIZE);

        if (slice.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">Tidak ada user/voucher yang sesuai filter.</td></tr>';
        } else {
            tbody.innerHTML = slice.map((u, idx) => `
                <tr onclick="openDetail(${start + idx})">
                    <td>
                        <span class="vc-code">${esc(u.name)}</span>
                        <span class="u-meta">${u.mac !== '-' ? esc(u.mac) : (u.generated !== '-' ? 'Dibuat: ' + esc(u.generated) : 'Siap pakai')}</span>
                    </td>
                    <td><span class="st-pill ${esc(u.status)}">${esc(u.status)}</span></td>
                    <td><span class="prof-tag">${esc(u.profile)}</span></td>
                    <td>
                        <span style="font-weight:700;display:block;">${esc(u.seller)}</span>
                        <span class="u-meta">${esc(u.hostname !== '-' ? u.hostname : (u.ip !== '-' ? u.ip : '-'))}</span>
                    </td>
                    <td style="white-space:nowrap;">
                        <span style="font-weight:700;display:block;">⏱ ${esc(u.uptime)}</span>
                        <span class="u-meta">${esc(u.used_fmt)}</span>
                    </td>
                    <td>
                        <button type="button" class="btn-detail" onclick="event.stopPropagation(); openDetail(${start + idx})">⚙️ Kelola</button>
                    </td>
                </tr>
            `).join('');
        }

        const from = total === 0 ? 0 : start + 1;
        const to   = Math.min(start + PAGE_SIZE, total);
        document.getElementById('pagerInfo').textContent = `Menampilkan ${from}–${to} dari ${total} user (total router: ${ALL_USERS.length})`;
        document.getElementById('pageNum').textContent   = `${currentPage} / ${totalPages}`;
        document.getElementById('btnPrev').disabled      = currentPage <= 1;
        document.getElementById('btnNext').disabled      = currentPage >= totalPages;
    }

    window.changePage = function (delta) {
        currentPage += delta;
        renderTable();
    };

    window.openDetail = function (idx) {
        const u = filtered[idx];
        if (!u) return;
        selectedUser = u;

        document.getElementById('dtCode').textContent = u.name;
        const badge = document.getElementById('dtStatusBadge');
        badge.className = 'st-pill ' + u.status;
        badge.textContent = u.status;

        document.getElementById('dtProfile').textContent = u.profile;
        document.getElementById('dtSeller').textContent  = u.seller;
        document.getElementById('dtUptime').textContent  = u.uptime;
        document.getElementById('dtExp').textContent     = u.exp;
        document.getElementById('dtIp').textContent      = u.ip;
        document.getElementById('dtMac').textContent     = u.mac;
        document.getElementById('dtHost').textContent    = u.hostname;
        document.getElementById('dtSisa').textContent    = u.sisa;
        document.getElementById('dtComment').textContent = u.comment || '-';

        const togBtn = document.getElementById('btnToggleDis');
        togBtn.textContent = u.status === 'Disabled' ? '✅ Enable' : '⛔ Disable';

        $('#modalDetail').modal('show');
    };

    window.copyDetailCode = function () {
        if (!selectedUser || !navigator.clipboard) return;
        navigator.clipboard.writeText(selectedUser.name).then(() => {
            const btn = document.getElementById('btnCopyCode');
            btn.textContent = '✓ Tersalin';
            setTimeout(() => btn.textContent = '📋 Salin Kode', 1300);
        });
    };

    window.toggleSelectedUser = function () {
        if (!selectedUser) return;
        if (selectedUser.status === 'Disabled') {
            window.runUserAction('enable', 'Aktifkan Voucher?', `Aktifkan kembali user ${selectedUser.name}?`);
        } else {
            window.runUserAction('disable', 'Nonaktifkan Voucher?', `User ${selectedUser.name} akan di-disable dan sesi aktifnya diputus.`);
        }
    };

    window.runUserAction = function (act, title, text) {
        if (!selectedUser) return;
        const submitNow = () => {
            document.getElementById('actName').value  = act;
            document.getElementById('actUid').value   = selectedUser.id;
            document.getElementById('actAid').value   = selectedUser.active_id || '';
            document.getElementById('actUname').value = selectedUser.name;
            document.getElementById('userActionForm').submit();
        };

        if (typeof Swal !== 'undefined') {
            Swal.fire({
                title,
                text,
                icon: act === 'delete' ? 'warning' : 'question',
                showCancelButton: true,
                confirmButtonColor: act === 'delete' ? '#e11d48' : '#2563eb',
                confirmButtonText: 'Ya, Lanjutkan',
                cancelButtonText: 'Batal'
            }).then(r => { if (r.isConfirmed) submitNow(); });
        } else if (confirm(text)) {
            submitNow();
        }
    };

    document.querySelectorAll('[data-st]').forEach(b =>
        b.addEventListener('click', () => window.setStatusFilter(b.dataset.st))
    );
    searchEl?.addEventListener('input', () => { currentPage = 1; applyFilters(); });
    sellerEl?.addEventListener('change', () => { currentPage = 1; applyFilters(); });
    profEl?.addEventListener('change', () => { currentPage = 1; applyFilters(); });

    applyFilters();
})();
