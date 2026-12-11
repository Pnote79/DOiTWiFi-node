(function () {
    'use strict';

    const gwInput  = document.getElementById('pay_gateway');
    const cards    = document.querySelectorAll('.gw-card');
    const sections = document.querySelectorAll('.gw-section');
    const heading  = document.getElementById('panelHeading');

    const titles = {
        midtrans:    '🏦 Konfigurasi Midtrans',
        tripay:      '⚡ Konfigurasi Tripay',
        qris_static: '📱 Konfigurasi QRIS Static & Payhook'
    };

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

    function selectGateway(gw) {
        gwInput.value = gw;
        if (heading) heading.textContent = titles[gw] || '⚙️ Konfigurasi Pembayaran';

        cards.forEach(c => {
            const active = c.dataset.pick === gw;
            c.classList.toggle('selected', active);
            const badge = c.querySelector('.gw-badge');
            if (badge) badge.textContent = active ? '✔ Aktif' : 'Pilih';
        });

        sections.forEach(sec => {
            const active = sec.dataset.gateway === gw;
            sec.hidden = !active;
            sec.querySelectorAll('input, textarea, select').forEach(el => {
                el.disabled = !active;
            });
        });
    }

    cards.forEach(c => c.addEventListener('click', () => selectGateway(c.dataset.pick)));
    selectGateway(gwInput.value || 'midtrans');

    window.setTtl = function (sec) {
        document.getElementById('pay_qr_ttl').value = sec;
    };

    window.toggleEye = function (id, btn) {
        const el = document.getElementById(id);
        if (!el) return;
        const show = el.type === 'password';
        el.type = show ? 'text' : 'password';
        btn.textContent = show ? '🙈' : '👁';
    };

    window.syncMidtransUrl = function () {
        const isProd = document.getElementById('midtrans_is_prod')?.checked;
        const urlEl  = document.getElementById('midtrans_base_url');
        if (!urlEl) return;
        const val = urlEl.value.trim();
        if (!val || val === 'https://api.midtrans.com' || val === 'https://api.sandbox.midtrans.com') {
            urlEl.value = isProd ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
        }
    };

    window.genSecret = function () {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
        let out = 'whsec_';
        for (let i = 0; i < 28; i++) {
            out += chars[Math.floor(Math.random() * chars.length)];
        }
        const el = document.getElementById('payhook_webhook_secret');
        if (el) {
            el.value = out;
            el.type  = 'text';
        }
    };

    // Validasi ringan payload QRIS EMVCo (ekstrak nama merchant tag 59)
    function parseQrisMerchant(str) {
        let i = 0;
        while (i + 4 <= str.length) {
            const tag = str.slice(i, i + 2);
            const len = parseInt(str.slice(i + 2, i + 4), 10);
            if (isNaN(len) || i + 4 + len > str.length) break;
            const val = str.slice(i + 4, i + 4 + len);
            if (tag === '59') return val;
            i += 4 + len;
        }
        return '';
    }

    const qrisEl    = document.getElementById('qris_static_string');
    const qrisCheck = document.getElementById('qrisCheck');
    function checkQris() {
        if (!qrisEl || !qrisCheck) return;
        const s = qrisEl.value.trim();
        if (!s) {
            qrisCheck.innerHTML = '';
            return;
        }
        if (s.startsWith('000201') && s.length >= 40) {
            const merchant = parseQrisMerchant(s);
            qrisCheck.innerHTML = `<span class="qris-status ok">✔ Format QRIS valid${merchant ? ' · Merchant: ' + merchant.replace(/</g, '&lt;') : ''}</span>`;
        } else {
            qrisCheck.innerHTML = '<span class="qris-status warn">⚠️ Pastikan string QRIS diawali 000201...</span>';
        }
    }
    qrisEl?.addEventListener('input', checkQris);
    checkQris();
})();
