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

    // =========================================================================
    // Pengaturan Nilai Unik (Live Preview & Preset)
    // =========================================================================
    const uniqEnabled = document.getElementById('pay_unique_enabled');
    const uniqFloor   = document.getElementById('pay_unique_min_amount');
    const uniqWrap    = document.getElementById('uniqueRulesWrap');
    const uniqCards   = document.querySelectorAll('.uniq-card[data-unique-group]');

    function formatRp(n) {
        return 'Rp ' + Math.round(n).toLocaleString('id-ID');
    }

    function updateUniquePreview() {
        const masterOn = !uniqEnabled || uniqEnabled.checked;
        const floor    = Math.max(100, parseInt(uniqFloor?.value || '1000', 10) || 1000);

        if (uniqWrap) {
            uniqWrap.classList.toggle('is-disabled', !masterOn);
        }

        uniqCards.forEach(card => {
            const key    = card.dataset.uniqueGroup;
            const sample = parseInt(card.dataset.sample || '10000', 10) || 10000;
            const modeEl = document.getElementById(`pay_unique_${key}_mode`);
            const minEl  = document.getElementById(`pay_unique_${key}_min`);
            const maxEl  = document.getElementById(`pay_unique_${key}_max`);
            const prevEl = document.getElementById(`uniqPrev_${key}`);
            if (!modeEl || !minEl || !maxEl || !prevEl) return;

            const mode = modeEl.value;
            let low    = Math.max(1, parseInt(minEl.value || '1', 10) || 1);
            let high   = Math.max(1, parseInt(maxEl.value || '999', 10) || 999);
            if (low > high) [low, high] = [high, low];

            const rangeDisabled = !masterOn || mode === 'none';
            minEl.disabled = !masterOn || mode === 'none';
            maxEl.disabled = !masterOn || mode === 'none';
            card.classList.toggle('is-off', rangeDisabled);

            if (!masterOn || mode === 'none') {
                prevEl.textContent = `${formatRp(sample)} → ${formatRp(sample)} (pas)`;
            } else if (mode === 'sub') {
                const maxDelta = Math.max(0, sample - floor);
                const effLow   = Math.min(low, maxDelta);
                const effHigh  = Math.min(high, maxDelta);
                const a = Math.max(floor, sample - effHigh);
                const b = Math.max(floor, sample - effLow);
                prevEl.textContent = `${formatRp(sample)} → ${formatRp(a)} – ${formatRp(b)}`;
            } else {
                prevEl.textContent = `${formatRp(sample)} → ${formatRp(sample + low)} – ${formatRp(sample + high)}`;
            }
        });
    }

    window.setFloorAmount = function (val) {
        if (uniqFloor) {
            uniqFloor.value = val;
            updateUniquePreview();
        }
    };

    window.setUniqueRange = function (key, min, max) {
        const minEl = document.getElementById(`pay_unique_${key}_min`);
        const maxEl = document.getElementById(`pay_unique_${key}_max`);
        if (minEl) minEl.value = min;
        if (maxEl) maxEl.value = max;
        updateUniquePreview();
    };

    uniqEnabled?.addEventListener('change', updateUniquePreview);
    uniqFloor?.addEventListener('input', updateUniquePreview);
    uniqCards.forEach(card => {
        const key = card.dataset.uniqueGroup;
        document.getElementById(`pay_unique_${key}_mode`)?.addEventListener('change', updateUniquePreview);
        document.getElementById(`pay_unique_${key}_min`)?.addEventListener('input', updateUniquePreview);
        document.getElementById(`pay_unique_${key}_max`)?.addEventListener('input', updateUniquePreview);
    });
    updateUniquePreview();
})();
