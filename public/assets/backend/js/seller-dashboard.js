(function () {
    'use strict';

    const BOOT = window.SELLER_BOOT || {};

    let state = {
        balance:         Number(BOOT.balance) || 0,
        packages:        Array.isArray(BOOT.packages) ? BOOT.packages : [],
        stats:           BOOT.stats || {},
        vouchers:        Array.isArray(BOOT.vouchers) ? BOOT.vouchers : [],
        mtVouchers:      null,
        mtCounts:        { all: 0, belum_terpakai: 0, aktif: 0, tidak_aktif: 0 },
        mtLoaded:        false,
        statusFilter:    'all',
        showAllVouchers: false,
        showAllTopups:   false,
        topups:          Array.isArray(BOOT.topups) ? BOOT.topups : [],
        billings:        Array.isArray(BOOT.billings) ? BOOT.billings : [],
        billResults:     [],
        activeReceipt:   null,
        unread:          Number(BOOT.unread) || 0,
        selectedPkgId:   null,
        qty:             1,
        lastGenerated:   null,
        activeDetail:    null
    };

    let sellerChart = null;
    let toastTimer  = null;

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    function rp(n) {
        return 'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
    }

    function showToast(msg, type = 'info') {
        const el = $('toast');
        if (!el) return;
        clearTimeout(toastTimer);
        el.textContent = msg;
        el.className = `toast ${type} show`;
        toastTimer = setTimeout(() => el.classList.remove('show'), 3800);
    }

    window.openModal = (id) => $(id)?.classList.add('show');
    window.closeModal = (id) => $(id)?.classList.remove('show');

    /* Sinkronkan grafik saat tema global DoitTheme berubah */
    if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(() => {
            if (sellerChart) renderChart();
        }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    /* ---------- TABS ---------- */
    window.switchTab = function switchTab(tabName) {
        document.querySelectorAll('.tab-btn, .b-tab').forEach(b =>
            b.classList.toggle('active', b.dataset.tab === tabName)
        );
        document.querySelectorAll('.panel-section').forEach(s =>
            s.classList.toggle('active', s.id === 'sec-' + tabName)
        );
        if (tabName === 'stats') renderChart();
        if (tabName === 'vouchers' && !state.mtLoaded) window.loadMikrotikVouchers(false);
    };

    document.querySelectorAll('.tab-btn, .b-tab').forEach(b =>
        b.addEventListener('click', () => {
            window.switchTab(b.dataset.tab);
            if (b.classList.contains('b-tab')) {
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
        })
    );

    /* ---------- RENDER BALANCE & KPI ---------- */
    function renderHeaderStats() {
        $('balance-display').textContent  = rp(state.balance);
        $('kpi-today-count').textContent  = `${state.stats.today_count || 0} pcs`;
        $('kpi-today-omset').textContent  = `Omset: ${rp(state.stats.today_omset)}`;
        $('kpi-today-profit').textContent = rp(state.stats.today_profit);
        $('kpi-month-omset').textContent  = rp(state.stats.month_omset);
        $('kpi-month-count').textContent  = `${state.stats.month_count || 0} voucher terjual`;
        $('kpi-month-profit').textContent = rp(state.stats.month_profit);

        const badge = $('notif-badge');
        if (badge) {
            if (state.unread > 0) {
                badge.textContent = String(state.unread);
                badge.style.display = 'inline-flex';
            } else {
                badge.style.display = 'none';
            }
        }
    }

    const VOUCHER_GRADIENTS = [
        'linear-gradient(135deg, #1d4ed8 0%, #0284c7 100%)',
        'linear-gradient(135deg, #ea580c 0%, #dc2626 100%)',
        'linear-gradient(135deg, #059669 0%, #047857 100%)',
        'linear-gradient(135deg, #7c3aed 0%, #5b21b6 100%)',
        'linear-gradient(135deg, #db2777 0%, #be123c 100%)',
        'linear-gradient(135deg, #0d9488 0%, #0369a1 100%)',
        'linear-gradient(135deg, #4f46e5 0%, #3730a3 100%)',
        'linear-gradient(135deg, #e11d48 0%, #9f1239 100%)',
        'linear-gradient(135deg, #d97706 0%, #b45309 100%)',
        'linear-gradient(135deg, #2563eb 0%, #0891b2 100%)',
        'linear-gradient(135deg, #9333ea 0%, #c026d3 100%)',
        'linear-gradient(135deg, #15803d 0%, #0f766e 100%)'
    ];

    function shuffleGradients() {
        const arr = VOUCHER_GRADIENTS.slice();
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }

    const SHUFFLED_GRADIENTS = shuffleGradients();

    function getSelectedPkg() {
        return state.packages.find(p => Number(p.id) === Number(state.selectedPkgId)) || null;
    }

    function renderPackages() {
        const grid = $('pkg-grid');
        if (!grid) return;

        if (!state.packages.length) {
            grid.innerHTML = '<p style="color:var(--muted);font-size:13px;margin:0;">Belum ada paket hotspot di tabel profiles.</p>';
            updateCalculator();
            return;
        }

        if (!getSelectedPkg()) {
            state.selectedPkgId = state.packages[0].id;
        }

        grid.innerHTML = state.packages.map((p, idx) => {
            const selected = Number(p.id) === Number(state.selectedPkgId);
            const enough   = state.balance >= Number(p.cost);
            const bgGrad   = SHUFFLED_GRADIENTS[idx % SHUFFLED_GRADIENTS.length];
            const metaParts = [];
            if (p.validity) metaParts.push(p.validity);
            if (p.limit_bytes > 0) metaParts.push(`${p.limit_bytes} GB`);
            const meta = metaParts.join(' · ') || p.profile;

            return `
            <button type="button" class="pkg-card${selected ? ' selected' : ''}${enough ? '' : ' insufficient'}" style="--vc-bg:${bgGrad};" data-pkg-id="${esc(p.id)}">
                <div class="pkg-top">
                    <div>
                        <span class="pkg-tag">🎟️ VOUCHER</span>
                        <div class="pkg-name">${esc(p.name)}</div>
                        <div class="pkg-meta">${esc(meta)}</div>
                    </div>
                    ${enough
                        ? (p.profit > 0 ? `<span class="profit-pill">+${rp(p.profit)}</span>` : '')
                        : `<span class="warn-pill">Saldo Kurang</span>`}
                </div>
                <div class="pkg-prices">
                    <div>
                        <span class="pkg-cost-label">Potong Saldo</span>
                        <span class="pkg-cost">${rp(p.cost)}</span>
                    </div>
                    <div class="pkg-sell">
                        <span class="pkg-cost-label">Jual</span>
                        ${rp(p.amount)}
                    </div>
                </div>
            </button>`;
        }).join('');

        grid.querySelectorAll('[data-pkg-id]').forEach(btn => {
            btn.addEventListener('click', () => {
                state.selectedPkgId = Number(btn.dataset.pkgId);
                state.qty = 1;
                if ($('qty-input')) $('qty-input').value = '1';
                renderPackages();
                updateCalculator();
                window.openModal('generate-modal');
            });
        });

        updateCalculator();
    }

    function updateCalculator() {
        const pkg = getSelectedPkg();
        const btn = $('btn-generate');
        const warn = $('saldo-warn');

        if (!pkg) {
            $('sel-pkg-sub').textContent    = 'Belum ada paket dipilih';
            $('calc-pkg').textContent       = '-';
            $('calc-sell').textContent      = 'Rp 0';
            $('calc-profit').textContent    = '+Rp 0';
            $('calc-cost').textContent      = 'Rp 0';
            $('calc-remaining').textContent = rp(state.balance);
            btn.disabled = true;
            warn.classList.remove('show');
            return;
        }

        const qty       = Math.max(1, Math.min(20, Number(state.qty) || 1));
        const totalSell = Number(pkg.amount) * qty;
        const totalCost = Number(pkg.cost) * qty;
        const profit    = Number(pkg.profit) * qty;
        const remaining = state.balance - totalCost;
        const enough    = remaining >= 0;

        $('sel-pkg-sub').textContent    = `Profile: ${pkg.profile}${pkg.limit_bytes > 0 ? ` · Kuota ${pkg.limit_bytes} GB` : ''}`;
        $('calc-pkg').textContent       = `${pkg.name} × ${qty}`;
        $('calc-sell').textContent      = rp(totalSell);
        $('calc-profit').textContent    = `+${rp(profit)}`;
        $('calc-cost').textContent      = rp(totalCost);
        $('calc-remaining').textContent = enough ? rp(remaining) : `Kurang ${rp(Math.abs(remaining))}`;
        $('calc-rem-row').classList.toggle('danger', !enough);

        btn.disabled = !enough;
        btn.textContent = enough
            ? `⚡ Generate ${qty} Voucher (${rp(totalCost)})`
            : '⚠️ Saldo Tidak Mencukupi';
        warn.classList.toggle('show', !enough);

        document.querySelectorAll('.qty-chip').forEach(c =>
            c.classList.toggle('active', Number(c.dataset.qty) === qty)
        );
    }

    function setQty(n) {
        state.qty = Math.max(1, Math.min(20, Number(n) || 1));
        $('qty-input').value = String(state.qty);
        updateCalculator();
    }

    $('qty-dec').addEventListener('click', () => setQty(state.qty - 1));
    $('qty-inc').addEventListener('click', () => setQty(state.qty + 1));
    $('qty-input').addEventListener('input', (e) => setQty(e.target.value));
    document.querySelectorAll('.qty-chip').forEach(c =>
        c.addEventListener('click', () => setQty(c.dataset.qty))
    );

    /* ---------- GENERATE LANGSUNG VIA AJAX ---------- */
    $('btn-generate').addEventListener('click', async () => {
        const pkg = getSelectedPkg();
        if (!pkg) return;

        const btn = $('btn-generate');
        const totalCost = Number(pkg.cost) * state.qty;
        if (state.balance < totalCost) {
            showToast('Saldo tidak cukup untuk generate paket ini.', 'error');
            return;
        }

        btn.disabled = true;
        btn.textContent = '⏳ Menghubungi MikroTik & Membuat Voucher...';

        try {
            const res = await fetch(`${BOOT.api_url}?action=generate`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-CSRF-Token': BOOT.csrf
                },
                body: JSON.stringify({
                    action: 'generate',
                    csrf: BOOT.csrf,
                    profile_id: pkg.id,
                    quantity: state.qty
                })
            });

            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                if (typeof data.balance === 'number') {
                    state.balance = data.balance;
                    renderHeaderStats();
                    renderPackages();
                }
                throw new Error(data.message || 'Gagal generate voucher.');
            }

            // Update state lokal secara instan
            state.balance       = Number(data.balance_after);
            state.stats         = data.stats || state.stats;
            state.vouchers      = Array.isArray(data.vouchers) ? data.vouchers : state.vouchers;
            state.lastGenerated = data;

            renderHeaderStats();
            renderPackages();
            renderVoucherTables();
            window.loadMikrotikVouchers(false);
            window.closeModal('generate-modal');
            showGeneratedModal(data);
            showToast(data.message || 'Voucher berhasil dibuat!', 'success');
        } catch (err) {
            showToast(err.message || 'Terjadi kesalahan.', 'error');
            updateCalculator();
        }
    });

    function getBrandName() {
        return String(BOOT.brand || 'KWHotspot').replace(/@+/g, '').trim() || 'KWHotspot';
    }

    function getLoginDns() {
        const raw = String(BOOT.dns || 'hotspot.local').trim();
        return raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || 'hotspot.local';
    }

    function getLoginUrl() {
        return 'http://' + getLoginDns();
    }

    function formatBrandHtml(brand) {
        const s = String(brand || getBrandName()).trim();
        if (s.includes('@')) {
            const i = s.indexOf('@');
            return `<span style="color:#ef4444;">${esc(s.slice(0, i).trim())}</span><span style="color:#ffffff;">${esc(s.slice(i + 1).trim())}</span>`;
        }
        if (BOOT.brand_dn) {
            return `<span style="color:#ef4444;">${esc(BOOT.brand_dn)}</span><span style="color:#ffffff;">${esc(BOOT.brand_ns || '')}</span>`;
        }
        if (s.length > 3) {
            return `<span style="color:#ef4444;">${esc(s.slice(0, 3))}</span><span style="color:#ffffff;">${esc(s.slice(3))}</span>`;
        }
        return `<span style="color:#ffffff;">${esc(s)}</span>`;
    }

    function currentPeriodId() {
        const months = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
        const d = new Date();
        return `${months[d.getMonth()]} ${d.getFullYear()}`;
    }

    function runThermalPrint(htmlContent) {
        const area = $('thermal-print-area');
        if (!area) return;
        area.innerHTML = htmlContent;

        let styleEl = document.getElementById('thermal-page-style');
        if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = 'thermal-page-style';
            document.head.appendChild(styleEl);
        }
        styleEl.textContent = '@media print { @page { size: 58mm auto; margin: 0; } }';

        document.body.classList.remove('print-receipt', 'print-voucher');
        document.body.classList.add('print-thermal');

        const cleanup = () => {
            document.body.classList.remove('print-thermal');
            if (styleEl) styleEl.textContent = '';
        };
        window.addEventListener('afterprint', cleanup, { once: true });
        window.print();
        setTimeout(cleanup, 1200);
    }

    function getVoucherTpl() {
        const vt = (BOOT.voucher_tpl && typeof BOOT.voucher_tpl === 'object') ? BOOT.voucher_tpl : {};
        const th = (vt.theme && typeof vt.theme === 'object') ? vt.theme : {};
        const acc = th.vc_accent || th.paid_color || '#0f172a';
        const soft = th.vc_soft || th.paid_soft || '#f1f5f9';
        return {
            hd_bg:          th.hd_bg || 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
            hd_text:        th.hd_text || '#ffffff',
            hd_sub:         th.hd_sub || '#cbd5e1',
            brand_accent:   th.brand_accent || '#ef4444',
            vc_accent:      acc,
            vc_soft:        soft,
            paid_color:     acc,
            paid_soft:      soft,
            subtitle:       vt.subtitle || 'Voucher Wi-Fi Hotspot',
            code_label:     vt.code_label || 'Kode Voucher',
            footer_tip:     vt.footer_tip || 'Login Hotspot: {dns}',
            thermal_footer: vt.thermal_footer || 'Terima kasih · Selamat berselancar'
        };
    }

    function resolveVoucherTip(tplStr) {
        return String(tplStr || 'Login Hotspot: {dns}')
            .replace(/\{dns\}/g, getLoginUrl())
            .replace(/\{brand\}/g, getBrandName());
    }

    function buildThermalVoucherBlock(v) {
        const brand    = getBrandName();
        const loginUrl = getLoginUrl();
        const vt       = getVoucherTpl();
        return `
        <div class="th-ticket">
            <div class="th-center th-title">${esc(brand)}</div>
            <div class="th-center th-sub">${esc(vt.subtitle.toUpperCase())}</div>
            <div class="th-hr"></div>
            <div class="th-center th-lbl">${esc(vt.code_label.toUpperCase())}</div>
            <div class="th-center th-code">${esc(v.code || '-')}</div>
            <div class="th-hr"></div>
            <div class="th-kv"><span>Paket</span><span>${esc(v.paket || '-')}</span></div>
            ${v.validity ? `<div class="th-kv"><span>Aktif</span><span>${esc(v.validity)}</span></div>` : ''}
            ${v.quota ? `<div class="th-kv"><span>Kuota</span><span>${esc(v.quota)}</span></div>` : ''}
            ${v.price > 0 ? `<div class="th-kv"><span>Harga</span><span>${esc(rp(v.price))}</span></div>` : ''}
            <div class="th-kv"><span>Seller</span><span>${esc(v.seller || BOOT.username || '-')}</span></div>
            <div class="th-kv"><span>Waktu</span><span>${esc(v.time || '-')}</span></div>
            <div class="th-hr"></div>
            <div class="th-center th-foot">Login Hotspot:</div>
            <div class="th-center th-url">${esc(loginUrl)}</div>
            <div class="th-center th-sub">${esc(vt.thermal_footer)}</div>
        </div>`;
    }

    function buildWaUrl(code, pkgName, sellPrice, limitBytes) {
        const lines = [
            `*VOUCHER ${getBrandName()}*`,
            `Kode: *${code}*`,
            `Paket: *${pkgName}*`,
            limitBytes > 0 ? `Kuota: *${limitBytes} GB*` : null,
            `Harga: *${rp(sellPrice)}*`,
            `Login: ${getLoginUrl()}`
        ].filter(Boolean).join('\n');
        return `https://wa.me/?text=${encodeURIComponent(lines)}`;
    }

    function showGeneratedModal(data) {
        const pkg = data.package || {};
        const vt  = getVoucherTpl();
        const tipText = resolveVoucherTip(vt.footer_tip);
        $('res-summary').innerHTML =
            `Berhasil membuat <b>${data.count} voucher ${esc(pkg.name)}</b> · ` +
            `Potong saldo <b>${rp(data.total_cost)}</b> · ` +
            `Sisa saldo <b style="color:var(--green);">${rp(data.balance_after)}</b>`;

        const list = $('res-tickets');
        list.innerHTML = (data.codes || []).map(code => {
            const waUrl = buildWaUrl(code, pkg.name, pkg.amount, pkg.limit_bytes);
            return `
            <div class="ticket" style="border-color:${esc(vt.vc_accent)};">
                <div class="ticket-price" style="background:${esc(vt.hd_bg)};color:${esc(vt.hd_text)};border-right:3px solid ${esc(vt.vc_accent)};">${rp(pkg.amount)}</div>
                <div class="ticket-body">
                    <div class="ticket-brand">
                        <span>${esc(getBrandName())} · ${esc(vt.subtitle)}</span>
                    </div>
                    <div class="ticket-code" style="color:${esc(vt.vc_accent)};background:${esc(vt.vc_soft)};border:1.5px dashed ${esc(vt.vc_accent)};border-radius:10px;padding:6px 10px;text-align:center;">${esc(code)}</div>
                    <div class="ticket-info">
                        Paket: <b>${esc(pkg.name)}</b>
                        ${pkg.limit_bytes > 0 ? ` · Kuota: <b>${pkg.limit_bytes} GB</b>` : ''}
                        ${pkg.validity ? ` · Aktif: <b>${esc(pkg.validity)}</b>` : ''}
                        <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">${esc(tipText)}</div>
                    </div>
                    <div class="ticket-actions no-print">
                        <button type="button" class="btn-copy" onclick="copyText('${esc(code)}')">📋 Salin Kode</button>
                        <a class="btn-wa" href="${waUrl}" target="_blank" rel="noopener noreferrer">💬 Kirim WA</a>
                    </div>
                </div>
            </div>`;
        }).join('');

        window.openModal('result-modal');
    }

    window.copyText = async function (text) {
        try {
            await navigator.clipboard.writeText(text);
            showToast(`Disalin: ${text}`, 'success');
        } catch {
            showToast('Gagal menyalin otomatis. Salin manual.', 'error');
        }
    };

    window.copyAllGenerated = async function () {
        if (!state.lastGenerated || !state.lastGenerated.codes) return;
        const pkg = state.lastGenerated.package || {};
        const txt = state.lastGenerated.codes.map((c, i) =>
            `${i + 1}. ${c} (${pkg.name} - ${rp(pkg.amount)})`
        ).join('\n');
        await window.copyText(txt);
    };

    window.printVoucherResult = function () {
        document.body.classList.remove('print-receipt', 'print-thermal');
        document.body.classList.add('print-voucher');
        window.print();
        setTimeout(() => document.body.classList.remove('print-voucher'), 600);
    };

    window.printVoucherThermal = function () {
        const gen = state.lastGenerated;
        if (!gen || !Array.isArray(gen.codes) || !gen.codes.length) {
            showToast('Tidak ada voucher untuk dicetak thermal.', 'error');
            return;
        }
        const pkg = gen.package || {};
        const html = gen.codes.map((code, idx) => {
            const blk = buildThermalVoucherBlock({
                code:     code,
                paket:    pkg.name || pkg.profile || '-',
                validity: pkg.validity || '',
                quota:    Number(pkg.limit_bytes) > 0 ? `${pkg.limit_bytes} GB` : '',
                price:    Number(pkg.amount) || 0,
                seller:   BOOT.username || '-',
                time:     gen.created_at || new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
            });
            return idx < gen.codes.length - 1 ? blk + '<div class="th-cut">- - - - - - - - - - - - - - - -</div>' : blk;
        }).join('');
        runThermalPrint(html);
    };

    window.printSingleVoucherThermal = function (v) {
        if (!v || !v.voucher_code) return;
        const html = buildThermalVoucherBlock({
            code:     v.voucher_code,
            paket:    v.profile_name || v.profile_code || '-',
            validity: v.validity || '',
            quota:    v.quota && v.quota !== '-' ? v.quota : '',
            price:    Number(v.sell_price) || 0,
            seller:   v.seller_name || BOOT.username || '-',
            time:     v.generate_date || v.created_at || '-'
        });
        runThermalPrint(html);
    };

    /* ---------- CEK & BAYAR TAGIHAN BULANAN (POTONG SALDO) + KWITANSI ---------- */
    function renderBillResults() {
        const box = $('bill-results');
        if (!box) return;

        if (!state.billResults.length) {
            box.innerHTML = '<div class="bill-empty">Pelanggan tidak ditemukan. Coba masukkan ID (mis. 015), nama, No. WA, atau IP.</div>';
            return;
        }

        box.innerHTML = state.billResults.map((item) => {
            const isPaid   = !!item.paid;
            const amount   = Number(item.amount_rp) || 0;
            const priceRp  = Number(item.price_rp) || amount;
            const enough   = state.balance >= amount;
            const remain   = state.balance - amount;
            const stCls    = isPaid ? 'paid' : (item.status === 'i' ? 'isolir' : 'unpaid');
            const stText   = isPaid ? '✅ LUNAS' : (item.status === 'i' ? '🚫 ISOLIR' : '⏳ BELUM BAYAR');
            const qidEsc   = esc(item.queue_id);

            let paySection = '';
            if (isPaid) {
                paySection = `
                <div class="bill-pay-bar paid">
                    <div class="bill-pay-note">Tagihan bulan ini sudah lunas. Jatuh tempo: <b>${esc(item.due_date || '-')}</b></div>
                    <div class="bill-pay-btns">
                        <button type="button" class="btn-secondary" onclick="openPaidBillReceipt('${qidEsc}')">🧾 Lihat Kwitansi</button>
                    </div>
                </div>`;
            } else if (enough) {
                paySection = `
                <div class="bill-pay-bar">
                    <div class="bill-pay-note">
                        Potong Saldo: <b>${rp(amount)}</b> · Sisa Saldo: <b style="color:var(--green);">${rp(remain)}</b>
                    </div>
                    <div class="bill-pay-btns">
                        <button type="button" class="btn-secondary" onclick="openPaidBillReceipt('${qidEsc}')">📄 Invoice</button>
                        <button type="button" class="btn-pay-bill" data-pay-qid="${qidEsc}" onclick="payMonthlyBill('${qidEsc}', this)">
                            💳 Bayar Potong Saldo (${rp(amount)})
                        </button>
                    </div>
                </div>`;
            } else {
                paySection = `
                <div class="bill-pay-bar danger">
                    <div class="bill-pay-note">
                        ⚠️ Saldo tidak mencukupi (Kurang <b>${rp(Math.abs(remain))}</b>). Saldo Anda: <b>${rp(state.balance)}</b>
                    </div>
                    <div class="bill-pay-btns">
                        <button type="button" class="btn-secondary" onclick="openPaidBillReceipt('${qidEsc}')">📄 Invoice</button>
                        <button type="button" class="btn-secondary" onclick="openDepositModal()">📥 Request Deposit</button>
                    </div>
                </div>`;
            }

            return `
            <div class="bill-card">
                <div class="bill-head">
                    <div>
                        <div class="bill-name">${esc(item.display_name || item.queue_name)}</div>
                        <div class="bill-sub">
                            ${item.customer_id ? `ID: <b>${esc(item.customer_id)}</b> · ` : ''}
                            IP: <span class="mono">${esc(item.host || item.target || '-')}</span>
                            ${item.phone ? ` · 📱 ${esc(item.phone)}` : ''}
                        </div>
                    </div>
                    <span class="bill-status ${stCls}">${stText}</span>
                </div>

                <div class="bill-meta-grid">
                    <div class="bill-meta">
                        <span>Paket Bulanan</span>
                        <strong>${rp(priceRp)}</strong>
                    </div>
                    <div class="bill-meta">
                        <span>Total Tagihan</span>
                        <strong class="${isPaid ? 'text-green' : 'text-blue'}">${rp(isPaid ? priceRp : amount)}</strong>
                    </div>
                    <div class="bill-meta">
                        <span>Jatuh Tempo</span>
                        <strong>${esc(item.due_date || '-')}</strong>
                    </div>
                    <div class="bill-meta">
                        <span>Speed / Parent</span>
                        <strong>${esc(item.max_limit || item.parent || '-')}</strong>
                    </div>
                </div>

                ${paySection}
            </div>`;
        }).join('');
    }

    async function searchMonthlyBills(query) {
        const q   = String(query || '').trim();
        const btn = $('btn-bill-search');
        const box = $('bill-results');
        if (!q) {
            showToast('Masukkan ID, nama, No. WA, atau IP pelanggan.', 'error');
            return;
        }
        if (btn) { btn.disabled = true; btn.textContent = '⏳ Mencari...'; }
        if (box) { box.innerHTML = '<div class="bill-empty">⏳ Memeriksa tagihan di MikroTik...</div>'; }

        try {
            const res  = await fetch(`${BOOT.api_url}?action=bill_search&q=${encodeURIComponent(q)}`, { cache: 'no-store' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                throw new Error(data.message || 'Gagal mencari tagihan.');
            }
            if (typeof data.balance === 'number') {
                state.balance = data.balance;
                renderHeaderStats();
            }
            state.billResults = Array.isArray(data.items) ? data.items : [];
            renderBillResults();
            if (!state.billResults.length) {
                showToast('Data tagihan pelanggan tidak ditemukan.', 'info');
            }
        } catch (err) {
            if (box) box.innerHTML = `<div class="bill-empty" style="color:var(--red);">⚠️ ${esc(err.message || 'Gagal memuat tagihan.')}</div>`;
            showToast(err.message || 'Gagal mengecek tagihan.', 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '🔍 Cek Tagihan'; }
        }
    }

    if ($('bill-search-form')) {
        $('bill-search-form').addEventListener('submit', (e) => {
            e.preventDefault();
            searchMonthlyBills($('bill-query')?.value || '');
        });
    }

    window.payMonthlyBill = async function (queueId, btnEl) {
        const item = state.billResults.find(x => String(x.queue_id) === String(queueId));
        if (!item) return;

        const amount = Number(item.amount_rp) || 0;
        if (state.balance < amount) {
            showToast('Saldo seller tidak mencukupi untuk membayar tagihan ini.', 'error');
            return;
        }

        const label = item.display_name || item.queue_name;
        if (!confirm(`Bayar tagihan ${label} sebesar ${rp(amount)} dengan potong saldo seller?`)) {
            return;
        }

        const origText = btnEl ? btnEl.textContent : '';
        if (btnEl) {
            btnEl.disabled = true;
            btnEl.textContent = '⏳ Memproses Pembayaran...';
        }

        try {
            const res = await fetch(`${BOOT.api_url}?action=bill_pay`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-CSRF-Token': BOOT.csrf
                },
                body: JSON.stringify({
                    action: 'bill_pay',
                    csrf: BOOT.csrf,
                    queue_id: queueId
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                if (typeof data.balance === 'number') {
                    state.balance = data.balance;
                    renderHeaderStats();
                    renderPackages();
                    renderBillResults();
                }
                throw new Error(data.message || 'Pembayaran tagihan gagal.');
            }

            state.balance  = Number(data.balance_after);
            state.billings = Array.isArray(data.billings) ? data.billings : state.billings;

            // Perbarui item di hasil pencarian agar langsung berubah ke status LUNAS
            const rc = data.receipt || {};
            state.billResults = state.billResults.map(x => {
                if (String(x.queue_id) !== String(queueId)) return x;
                return Object.assign({}, x, {
                    paid: true,
                    status: 'l',
                    status_label: 'LUNAS',
                    due_date: rc.due_date_new || x.due_date,
                    invoice_url: rc.invoice_url || x.invoice_url,
                    invoice_pdf: rc.invoice_pdf || x.invoice_pdf,
                    wa_digits: rc.wa_digits || x.wa_digits,
                    wa_msg: rc.wa_msg || x.wa_msg,
                    receipt_no: rc.receipt_no || ''
                });
            });

            renderHeaderStats();
            renderPackages();
            renderBillResults();
            renderBillingHistory();

            // Otomatis munculkan modal Kwitansi
            window.openReceiptModal(rc);
            showToast(data.message || 'Pembayaran berhasil! Kwitansi terbit.', 'success');
        } catch (err) {
            showToast(err.message || 'Gagal membayar tagihan.', 'error');
            if (btnEl) {
                btnEl.disabled = false;
                btnEl.textContent = origText;
            }
        }
    };

    window.openPaidBillReceipt = function (queueId) {
        const item = state.billResults.find(x => String(x.queue_id) === String(queueId));
        if (!item) return;
        const isPaid = !!item.paid;
        window.openReceiptModal({
            receipt_no:    item.receipt_no || ((isPaid ? 'KWT-' : 'INV-') + (item.customer_id || '000')),
            display_name:  item.display_name || item.queue_name,
            customer_name: item.queue_name,
            customer_id:   item.customer_id || '',
            target_ip:     item.host || item.target || '-',
            phone:         item.phone || '',
            amount:        isPaid ? (Number(item.price_rp) || Number(item.amount_rp) || 0) : (Number(item.amount_rp) || 0),
            price_rp:      Number(item.price_rp) || Number(item.amount_rp) || 0,
            paid:          isPaid,
            due_date_new:  item.due_date || '-',
            seller_name:   BOOT.username || '-',
            brand:         getBrandName(),
            created_at:    new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
            invoice_url:   item.invoice_url || '',
            invoice_pdf:   item.invoice_pdf || '',
            wa_digits:     item.wa_digits || '',
            wa_msg:        item.wa_msg || ''
        });
    };

    window.openBillingLogReceipt = function (id) {
        const row = state.billings.find(b => Number(b.id) === Number(id));
        if (!row) return;
        const cleanDigits = String(row.phone || '').replace(/\D+/g, '');
        let waDigits = '';
        if (cleanDigits.length >= 8) {
            waDigits = cleanDigits.startsWith('0') ? ('62' + cleanDigits.slice(1)) : (cleanDigits.startsWith('62') ? cleanDigits : ('62' + cleanDigits));
        }
        const brand = getBrandName();
        const waMsg = [
            `*KWITANSI PEMBAYARAN LUNAS - ${brand}*`,
            `No. Kwitansi: ${row.receipt_no}`,
            `Pelanggan: ${row.customer_name}${row.customer_id ? ` (ID: ${row.customer_id})` : ''}`,
            `Nominal: *${rp(row.amount)}*`,
            `Status: *LUNAS*`,
            `Jatuh Tempo Baru: ${row.due_date_new || '-'}`,
            `Loket / Seller: ${row.seller_name || BOOT.username || '-'}`,
            `Waktu Bayar: ${row.created_at || '-'}`,
            '',
            'Terima kasih atas pembayaran Anda. Layanan internet aktif.'
        ].join('\n');

        window.openReceiptModal({
            receipt_no:     row.receipt_no,
            display_name:   row.customer_name,
            customer_name:  row.customer_name,
            customer_id:    row.customer_id || '',
            target_ip:      row.target_ip || '-',
            phone:          row.phone || '',
            amount:         Number(row.amount) || 0,
            price_rp:       Number(row.amount) || 0,
            paid:           true,
            due_date_new:   row.due_date_new || '-',
            seller_name:    row.seller_name || BOOT.username || '-',
            brand:          brand,
            created_at:     row.created_at || '-',
            balance_after:  row.balance_after,
            invoice_url:    row.invoice_url || '',
            invoice_pdf:    row.invoice_pdf || '',
            wa_digits:      waDigits,
            wa_msg:         waMsg
        });
    };

    window.openReceiptModal = function (rc) {
        if (!rc) return;
        const isPaid = rc.paid !== false;
        state.activeReceipt = rc;

        const titleEl = $('rc-modal-title');
        if (titleEl) {
            titleEl.textContent = isPaid
                ? `🧾 Kwitansi Pembayaran (${rc.receipt_no || 'LUNAS'})`
                : `📄 Invoice Tagihan (${rc.receipt_no || 'BELUM BAYAR'})`;
        }

        const balRow = $('rc-bal-row');
        if (isPaid && (typeof rc.balance_after === 'number' || (rc.balance_after !== undefined && rc.balance_after !== null && rc.balance_after !== ''))) {
            $('rc-balance-after').textContent = rp(rc.balance_after);
            if (balRow) balRow.style.display = 'inline-flex';
        } else if (balRow) {
            balRow.style.display = 'none';
        }

        const frame = $('rc-frame');
        const baseUrl = String(rc.invoice_url || '').trim();
        if (frame && baseUrl) {
            const sep = baseUrl.includes('?') ? '&' : '?';
            frame.src = baseUrl + sep + 'embed=1';
        } else if (frame) {
            frame.src = 'about:blank';
        }

        window.openModal('receipt-modal');
    };

    function renderBillingHistory() {
        const el = $('bill-history-tbody');
        if (!el) return;
        const rows = Array.isArray(state.billings) ? state.billings : [];
        el.innerHTML = rows.length
            ? rows.map(b => `
                <tr>
                    <td><span class="code-pill">${esc(b.receipt_no)}</span></td>
                    <td>
                        <b>${esc(b.customer_name)}</b>
                        ${b.customer_id ? `<div style="font-size:10.5px;color:var(--muted);">ID: ${esc(b.customer_id)} · ${esc(b.target_ip || '-')}</div>` : ''}
                    </td>
                    <td style="font-weight:800;color:var(--green);white-space:nowrap;">${rp(b.amount)}</td>
                    <td style="white-space:nowrap;">${esc(b.due_date_new || '-')}</td>
                    <td style="color:var(--muted);white-space:nowrap;">${esc(b.created_at || '-')}</td>
                    <td>
                        <button type="button" class="btn-copy" onclick="openBillingLogReceipt(${Number(b.id)})">🧾 Kwitansi</button>
                    </td>
                </tr>`).join('')
            : '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:16px;">Belum ada riwayat pembayaran tagihan bulanan.</td></tr>';
    }

    /* ---------- TABEL RIWAYAT VOUCHER (LIVE MIKROTIK + DETAIL POPUP) ---------- */
    function getActiveVoucherList() {
        if (Array.isArray(state.mtVouchers)) {
            return state.mtVouchers;
        }
        return state.vouchers.map(v => ({
            voucher_code:   v.voucher_code || '-',
            profile_code:   v.profile_code || v.profile_name || '-',
            profile_name:   v.profile_name || v.profile_code || '-',
            seller_name:    BOOT.username || '-',
            status:         'belum_terpakai',
            status_group:   'belum_terpakai',
            status_label:   'Tersimpan',
            sell_price:     Number(v.sell_price) || 0,
            cost_price:     Number(v.cost_price) || 0,
            profit:         Number(v.profit) || 0,
            limit_bytes:    Number(v.limit_bytes) || 0,
            validity:       v.validity || '',
            uptime:         '-',
            generate_date:  v.created_at || '-',
            exp_date:       'Memuat dari MikroTik...',
            first_login:    '-',
            first_login_at: '-',
            ip_address:     '-',
            mac_address:    '-',
            device:         '-',
            quota:          Number(v.limit_bytes) > 0 ? `${v.limit_bytes} GB` : 'Unlimited',
            location:       '-',
            created_at:     v.created_at || '-'
        }));
    }

    function buildDetailWaText(v) {
        const isUnused = v.status === 'belum_terpakai';
        const brand    = getBrandName();
        if (isUnused) {
            return [
                `*VOUCHER ${brand}*`,
                `Kode: *${v.voucher_code}*`,
                `Status: *${v.status_label}*`,
                `Profil: *${v.profile_code}*`,
                v.quota && v.quota !== '-' ? `Kuota: *${v.quota}*` : null,
                v.sell_price > 0 ? `Harga: *${rp(v.sell_price)}*` : null,
                `Generate: ${v.generate_date || '-'}`,
                `Seller: ${v.seller_name || BOOT.username || '-'}`,
                `Login: ${getLoginUrl()}`
            ].filter(Boolean).join('\n');
        }
        return [
            `*DETAIL VOUCHER ${brand}*`,
            `Kode: *${v.voucher_code}*`,
            `Status: *${v.status_label}*`,
            `Profil: *${v.profile_code}*`,
            `Seller: *${v.seller_name || BOOT.username || '-'}*`,
            `Uptime: ${v.uptime || '-'}`,
            `Generate: ${v.generate_date || '-'}`,
            `Masa Aktif / Exp: ${v.exp_date || '-'}`,
            `Login Pertama: ${v.first_login || '-'}${v.first_login_at && v.first_login_at !== '-' ? ' (' + v.first_login_at + ')' : ''}`,
            `MAC Address: ${v.mac_address || '-'}`,
            `Perangkat: ${v.device || '-'}`,
            `Kuota: ${v.quota || '-'}`,
            `Lokasi: ${v.location || '-'}`,
            `Login: ${getLoginUrl()}`
        ].join('\n');
    }

    window.openVoucherDetailByCode = function (code) {
        const list = getActiveVoucherList();
        const v = list.find(item => String(item.voucher_code) === String(code));
        if (!v) return;
        state.activeDetail = v;

        $('vd-code').textContent        = v.voucher_code || '-';
        const stEl = $('vd-status-badge');
        stEl.textContent = v.status_label || '-';
        stEl.className   = `vc-status-badge ${v.status || 'belum_terpakai'}`;

        $('vd-profile').textContent        = v.profile_code || v.profile_name || '-';
        $('vd-seller').textContent         = v.seller_name || BOOT.username || '-';
        $('vd-uptime').textContent         = v.uptime || '-';
        $('vd-generate').textContent       = v.generate_date || '-';
        $('vd-exp').textContent            = v.exp_date || '-';
        $('vd-first-login').textContent    = v.first_login || '-';
        $('vd-first-login-at').textContent = (v.first_login_at && v.first_login_at !== '-') ? v.first_login_at : '';
        $('vd-mac').textContent            = v.mac_address || '-';
        $('vd-device').textContent         = v.device || '-';
        $('vd-quota').textContent          = v.quota || '-';
        $('vd-location').textContent       = v.location || '-';

        const waText = buildDetailWaText(v);
        $('vd-btn-wa').href = `https://wa.me/?text=${encodeURIComponent(waText)}`;
        $('vd-btn-copy-code').onclick   = () => window.copyText(v.voucher_code || '');
        $('vd-btn-copy-detail').onclick = () => window.copyText(waText);
        if ($('vd-btn-thermal')) $('vd-btn-thermal').onclick = () => window.printSingleVoucherThermal(v);

        window.openModal('voucher-detail-modal');
    };

    function updateStatusCounts() {
        const list = getActiveVoucherList();
        const c = { all: list.length, belum_terpakai: 0, aktif: 0, tidak_aktif: 0 };
        list.forEach(v => {
            if (v.status_group === 'belum_terpakai') c.belum_terpakai++;
            else if (v.status_group === 'aktif') c.aktif++;
            else if (v.status_group === 'tidak_aktif') c.tidak_aktif++;
        });
        state.mtCounts = c;
        if ($('cnt-all'))      $('cnt-all').textContent      = String(c.all);
        if ($('cnt-belum'))    $('cnt-belum').textContent    = String(c.belum_terpakai);
        if ($('cnt-aktif'))    $('cnt-aktif').textContent    = String(c.aktif);
        if ($('cnt-nonaktif')) $('cnt-nonaktif').textContent = String(c.tidak_aktif);
    }

    document.querySelectorAll('#vc-filter-bar [data-vst]').forEach(btn => {
        btn.addEventListener('click', () => {
            state.statusFilter = btn.dataset.vst || 'all';
            state.showAllVouchers = false;
            document.querySelectorAll('#vc-filter-bar [data-vst]').forEach(b =>
                b.classList.toggle('active', b.dataset.vst === state.statusFilter)
            );
            window.renderVoucherTables();
        });
    });

    window.toggleShowAllVouchers = function () {
        state.showAllVouchers = !state.showAllVouchers;
        window.renderVoucherTables();
    };

    window.toggleShowAllTopups = function () {
        state.showAllTopups = !state.showAllTopups;
        renderTopupTable();
    };

    window.loadMikrotikVouchers = async function loadMikrotikVouchers(manual = false) {
        const btn  = $('btn-sync-mt');
        const note = $('vc-source-note');
        if (btn) {
            btn.disabled = true;
            btn.textContent = '⏳ Memuat...';
        }
        try {
            const res  = await fetch(`${BOOT.api_url}?action=mt_vouchers`, { cache: 'no-store' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                throw new Error(data.message || 'Gagal membaca data MikroTik.');
            }
            state.mtVouchers = Array.isArray(data.vouchers) ? data.vouchers : [];
            state.mtLoaded   = true;
            if (note) {
                note.innerHTML = `Sumber live MikroTik (<b>${esc(data.seller || BOOT.username)}</b>): ` +
                    `<b>${state.mtVouchers.length}</b> voucher · Klik baris untuk detail &amp; kirim WA`;
            }
            window.renderVoucherTables();
            if (manual) showToast(`Riwayat MikroTik diperbarui (${state.mtVouchers.length} voucher).`, 'success');
        } catch (err) {
            if (note) {
                note.textContent = `⚠️ MikroTik offline (${err.message || 'tidak terjangkau'}) — menampilkan data lokal.`;
            }
            if (manual) showToast(err.message || 'Gagal memuat riwayat MikroTik.', 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = '🔄 Sinkron MikroTik';
            }
        }
    };

    window.renderVoucherTables = function renderVoucherTables() {
        updateStatusCounts();

        const list = getActiveVoucherList();
        const q    = ($('voucher-search')?.value || '').trim().toLowerCase();
        const stF  = state.statusFilter || 'all';

        const filtered = list.filter(v => {
            if (stF !== 'all' && v.status_group !== stF) return false;
            if (!q) return true;
            return String(v.voucher_code || '').toLowerCase().includes(q)
                || String(v.profile_code || '').toLowerCase().includes(q)
                || String(v.profile_name || '').toLowerCase().includes(q)
                || String(v.mac_address || '').toLowerCase().includes(q)
                || String(v.device || '').toLowerCase().includes(q)
                || String(v.location || '').toLowerCase().includes(q)
                || String(v.first_login || '').toLowerCase().includes(q)
                || String(v.generate_date || '').toLowerCase().includes(q);
        });

        const recentEl = $('recent-tbody');
        const allEl    = $('all-vouchers-tbody');

        const makeActions = (v) => {
            const waUrl = `https://wa.me/?text=${encodeURIComponent(buildDetailWaText(v))}`;
            return `<div style="display:flex;gap:5px;flex-wrap:nowrap;" onclick="event.stopPropagation();">
                <button type="button" class="btn-copy" title="Detail Voucher" onclick="openVoucherDetailByCode('${esc(v.voucher_code)}')">👁</button>
                <button type="button" class="btn-copy" title="Salin Kode" onclick="copyText('${esc(v.voucher_code)}')">📋</button>
                <a class="btn-wa" href="${waUrl}" target="_blank" rel="noopener noreferrer">WA</a>
            </div>`;
        };

        if (recentEl) {
            const top5 = list.slice(0, 5);
            recentEl.innerHTML = top5.length
                ? top5.map(v => `
                    <tr class="vc-row" onclick="openVoucherDetailByCode('${esc(v.voucher_code)}')">
                        <td><span class="code-pill">${esc(v.voucher_code)}</span></td>
                        <td><span class="vc-status-badge ${esc(v.status)}">${esc(v.status_label)}</span></td>
                        <td><b>${esc(v.profile_code)}</b></td>
                        <td style="white-space:nowrap;">${v.sell_price > 0 ? rp(v.sell_price) : '-'}</td>
                        <td style="color:var(--muted);white-space:nowrap;">${esc(v.created_at)}</td>
                        <td>${makeActions(v)}</td>
                    </tr>`).join('')
                : '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:16px;">Belum ada data voucher ditemukan.</td></tr>';
        }

        if (allEl) {
            const limitRows = (q !== '' || state.showAllVouchers) ? filtered : filtered.slice(0, 5);
            allEl.innerHTML = limitRows.length
                ? limitRows.map(v => `
                    <tr class="vc-row" onclick="openVoucherDetailByCode('${esc(v.voucher_code)}')">
                        <td><span class="code-pill">${esc(v.voucher_code)}</span></td>
                        <td><span class="vc-status-badge ${esc(v.status)}">${esc(v.status_label)}</span></td>
                        <td><b>${esc(v.profile_code)}</b></td>
                        <td style="color:var(--muted);white-space:nowrap;">${esc(v.generate_date)}</td>
                        <td style="white-space:nowrap;">
                            <div>${esc(v.exp_date)}</div>
                            ${v.first_login && v.first_login !== '-' ? `<div style="color:var(--muted);font-size:10px;">${esc(v.first_login)}</div>` : ''}
                        </td>
                        <td>
                            <div>${esc(v.device)}</div>
                            ${v.location && v.location !== '-' ? `<div style="color:var(--muted);font-size:10px;">📍 ${esc(v.location)}</div>` : ''}
                        </td>
                        <td style="white-space:nowrap;">${esc(v.quota)}</td>
                        <td>${makeActions(v)}</td>
                    </tr>`).join('')
                : '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:16px;">Tidak ada data voucher ditemukan.</td></tr>';

            const moreBar = $('all-vouchers-more');
            if (moreBar) {
                if (q === '' && filtered.length > 5) {
                    moreBar.hidden = false;
                    moreBar.innerHTML = `<button type="button" class="btn-more-toggle" onclick="toggleShowAllVouchers()">${
                        state.showAllVouchers
                            ? '▲ Ringkas (5 Terbaru)'
                            : `▼ Tampilkan Semua (${filtered.length} voucher)`
                    }</button>`;
                } else {
                    moreBar.hidden = true;
                    moreBar.innerHTML = '';
                }
            }
        }
    };

    function renderTopupTable() {
        const el = $('topup-tbody');
        if (!el) return;
        const rows = state.showAllTopups ? state.topups : state.topups.slice(0, 5);
        el.innerHTML = rows.length
            ? rows.map(t => `
                <tr>
                    <td style="color:var(--green);font-weight:800;white-space:nowrap;">+${rp(t.amount)}</td>
                    <td style="white-space:nowrap;"><b>${rp(t.balance_after)}</b></td>
                    <td>${esc(t.message || 'Top Up Saldo')}</td>
                    <td style="color:var(--muted);white-space:nowrap;">${esc(t.created_at)}</td>
                </tr>`).join('')
            : '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:16px;">Belum ada riwayat top up saldo.</td></tr>';

        const moreBar = $('topup-more');
        if (moreBar) {
            if (state.topups.length > 5) {
                moreBar.hidden = false;
                moreBar.innerHTML = `<button type="button" class="btn-more-toggle" onclick="toggleShowAllTopups()">${
                    state.showAllTopups
                        ? '▲ Ringkas (5 Terbaru)'
                        : `▼ Tampilkan Semua (${state.topups.length} top up)`
                }</button>`;
            } else {
                moreBar.hidden = true;
                moreBar.innerHTML = '';
            }
        }
    }

    /* ---------- CHART 7 HARI ---------- */
    function renderChart() {
        const canvas = $('sellerChart');
        if (!canvas || typeof Chart === 'undefined') return;
        if (sellerChart) sellerChart.destroy();

        const dark = (document.documentElement.getAttribute('data-theme') || 'light') !== 'light';
        const grid = dark ? '#1f2937' : '#e2e8f0';
        const tick = dark ? '#94a3b8' : '#64748b';

        sellerChart = new Chart(canvas.getContext('2d'), {
            type: 'bar',
            data: {
                labels: state.stats.chart_labels || [],
                datasets: [
                    { label: 'Omset',  data: state.stats.chart_omset  || [], backgroundColor: 'rgba(37, 99, 235, 0.72)', borderRadius: 6 },
                    { label: 'Profit', data: state.stats.chart_profit || [], backgroundColor: 'rgba(22, 163, 74, 0.85)', borderRadius: 6 }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    y: { beginAtZero: true, grid: { color: grid }, ticks: { color: tick, callback: v => rp(v) } },
                    x: { grid: { display: false }, ticks: { color: tick } }
                },
                plugins: {
                    legend: {
                        labels: {
                            color: tick,
                            boxWidth: 10,
                            padding: 10,
                            font: { size: 11, weight: '600' }
                        }
                    }
                }
            }
        });
    }

    /* ---------- NOTIFIKASI WINDOWS & ANDROID (SERVICE WORKER + WEB AUDIO) ---------- */
    let swRegistration = null;
    const NOTIF_LAST_KEY = `seller_last_topup_id_${BOOT.username || 'u'}`;
    const NOTIF_DISMISS_KEY = 'seller_notif_dismissed';

    function getStoredLastTopupId() {
        const raw = Number(localStorage.getItem(NOTIF_LAST_KEY) || 0);
        if (raw > 0) return raw;
        // Inisialisasi dari topup terbaca agar tidak spam riwayat lama saat pertama kali buka
        const maxRead = (state.topups || [])
            .filter(t => Number(t.is_read) === 1)
            .reduce((m, t) => Math.max(m, Number(t.id) || 0), 0);
        if (maxRead > 0) {
            try { localStorage.setItem(NOTIF_LAST_KEY, String(maxRead)); } catch (_) {}
        }
        return maxRead;
    }

    function setStoredLastTopupId(id) {
        const n = Number(id) || 0;
        if (n > 0) {
            try { localStorage.setItem(NOTIF_LAST_KEY, String(n)); } catch (_) {}
        }
    }

    function playNotifSound() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            const ctx = new Ctx();
            const now = ctx.currentTime;
            [[880, 0, 0.14], [1174.66, 0.13, 0.22]].forEach(([freq, start, dur]) => {
                const osc  = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(freq, now + start);
                gain.gain.setValueAtTime(0.001, now + start);
                gain.gain.exponentialRampToValueAtTime(0.16, now + start + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now + start);
                osc.stop(now + start + dur + 0.02);
            });
            setTimeout(() => { try { ctx.close(); } catch (_) {} }, 500);
        } catch (_) {}
    }

    async function registerNotifWorker() {
        if (!('serviceWorker' in navigator) || !BOOT.sw_url) return null;
        try {
            const reg = await navigator.serviceWorker.register(BOOT.sw_url);
            swRegistration = reg;
            return reg;
        } catch (_) {
            return null;
        }
    }

    function refreshNotifUI() {
        const bar    = $('notif-perm-bar');
        const stEl   = $('notif-perm-status');
        const actBtn = $('btn-notif-action');
        const tstBtn = $('btn-notif-test');
        const supported = ('Notification' in window);
        const perm = supported ? Notification.permission : 'unsupported';

        if (bar) {
            const dismissed = localStorage.getItem(NOTIF_DISMISS_KEY) === '1';
            bar.hidden = !(supported && perm === 'default' && !dismissed);
        }
        if (stEl) {
            if (!supported) {
                stEl.textContent = 'ℹ️ Browser tidak mendukung notifikasi perangkat.';
            } else if (perm === 'granted') {
                stEl.textContent = '✅ Notif Windows & Android aktif';
            } else if (perm === 'denied') {
                stEl.textContent = '🚫 Notif diblokir di pengaturan browser.';
            } else {
                stEl.textContent = '⚠️ Notif Windows & Android belum aktif';
            }
        }
        if (actBtn) actBtn.hidden = (!supported || perm === 'granted' || perm === 'denied');
        if (tstBtn) tstBtn.hidden = !(supported && perm === 'granted');
    }

    async function pushDeviceNotification(title, body, tag = 'seller-notif') {
        playNotifSound();
        if (!('Notification' in window) || Notification.permission !== 'granted') return false;

        const icon = BOOT.app_icon || '';
        const opts = {
            body: body,
            tag: tag,
            renotify: true,
            vibrate: [200, 100, 200],
            data: { url: window.location.href }
        };
        if (icon) {
            opts.icon  = icon;
            opts.badge = icon;
        }

        try {
            const reg = swRegistration || (await registerNotifWorker()) || (await navigator.serviceWorker?.ready);
            if (reg && typeof reg.showNotification === 'function') {
                await reg.showNotification(title, opts);
                return true;
            }
        } catch (_) {}

        try {
            const n = new Notification(title, opts);
            n.onclick = () => {
                window.focus();
                n.close();
                window.openNotifModal();
            };
            return true;
        } catch (_) {
            return false;
        }
    }

    window.enableDeviceNotifications = async function () {
        if (!('Notification' in window)) {
            showToast('Browser Anda belum mendukung notifikasi perangkat.', 'error');
            return;
        }
        if (window.isSecureContext === false && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
            showToast('Notifikasi Windows/Android memerlukan akses HTTPS.', 'error');
            return;
        }
        try {
            await registerNotifWorker();
            const res = await Notification.requestPermission();
            refreshNotifUI();
            if (res === 'granted') {
                showToast('🔔 Notifikasi Windows & Android berhasil diaktifkan!', 'success');
                pushDeviceNotification(
                    `🔔 Notifikasi Aktif — ${getBrandName()}`,
                    'Notifikasi saldo masuk & top up QRIS akan tampil otomatis di perangkat Anda.',
                    'seller-notif-welcome'
                );
            } else if (res === 'denied') {
                showToast('Izin notifikasi ditolak. Aktifkan lewat pengaturan izin situs di browser.', 'error');
            }
        } catch (err) {
            showToast('Gagal mengaktifkan notifikasi: ' + (err.message || err), 'error');
        }
    };

    window.dismissNotifBanner = function () {
        try { localStorage.setItem(NOTIF_DISMISS_KEY, '1'); } catch (_) {}
        refreshNotifUI();
    };

    window.testDeviceNotification = function () {
        pushDeviceNotification(
            `🔔 Tes Notifikasi — ${getBrandName()}`,
            `Notifikasi Windows & Android berfungsi normal · Saldo saat ini: ${rp(state.balance)}`,
            'seller-notif-test-' + Date.now()
        );
        showToast('Notifikasi tes dikirim ke perangkat Anda.', 'info');
    };

    function notifyNewTopups(topups, balanceDelta) {
        const lastId = getStoredLastTopupId();
        const newest = (Array.isArray(topups) ? topups : [])
            .filter(t => (Number(t.id) || 0) > lastId)
            .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

        if (newest.length) {
            const maxId = newest.reduce((m, t) => Math.max(m, Number(t.id) || 0), lastId);
            setStoredLastTopupId(maxId);
            const latest = newest[newest.length - 1];
            const title  = newest.length > 1
                ? `💰 ${newest.length} Notif Saldo Baru — ${getBrandName()}`
                : `💰 Saldo Masuk +${rp(latest.amount)} — ${getBrandName()}`;
            const body   = `${latest.message || 'Top Up Saldo Seller'} · Saldo: ${rp(latest.balance_after)}`;
            pushDeviceNotification(title, body, `seller-topup-${latest.id}`);
            return true;
        }
        if (balanceDelta > 0) {
            pushDeviceNotification(
                `💰 Saldo Masuk +${rp(balanceDelta)} — ${getBrandName()}`,
                `Saldo seller Anda sekarang: ${rp(state.balance)}`,
                `seller-bal-${Date.now()}`
            );
            return true;
        }
        return false;
    }

    /* ---------- SYNC REAL-TIME SALDO ---------- */
    window.syncState = async function syncState(manual = false) {
        try {
            const res  = await fetch(`${BOOT.api_url}?action=state`, { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok || !data.ok) return;

            const oldBal = state.balance;
            state.balance  = Number(data.balance);
            state.stats    = data.stats || state.stats;
            state.vouchers = Array.isArray(data.vouchers) ? data.vouchers : state.vouchers;
            state.topups   = Array.isArray(data.topups) ? data.topups : state.topups;
            state.billings = Array.isArray(data.billings) ? data.billings : state.billings;
            state.unread   = Number(data.unread) || 0;
            if (data.voucher_tpl && typeof data.voucher_tpl === 'object') {
                BOOT.voucher_tpl = data.voucher_tpl;
            }

            renderHeaderStats();
            renderPackages();
            renderVoucherTables();
            renderTopupTable();
            renderBillingHistory();
            if (state.billResults.length) renderBillResults();

            const delta = state.balance - oldBal;
            const alerted = notifyNewTopups(state.topups, delta);

            if (delta > 0) {
                showToast(`💰 Saldo masuk! +${rp(delta)}`, 'success');
            } else if (alerted) {
                showToast('🔔 Ada notifikasi saldo baru!', 'success');
            } else if (manual) {
                showToast('Saldo & data berhasil diperbarui.', 'info');
            }
        } catch {
            if (manual) showToast('Gagal menyegarkan data.', 'error');
        }
    };

    /* ---------- TOP UP QRIS OTOMATIS, DEPOSIT & NOTIFIKASI ---------- */
    const qrisState = {
        orderId: '',
        baseAmount: 0,
        total: 0,
        expiresTs: 0,
        pollTimer: null,
        tickTimer: null
    };

    function stopTopUpTimers() {
        if (qrisState.pollTimer) { clearInterval(qrisState.pollTimer); qrisState.pollTimer = null; }
        if (qrisState.tickTimer) { clearInterval(qrisState.tickTimer); qrisState.tickTimer = null; }
    }

    function updateTopUpCountdown() {
        const el = $('tu-qris-timer');
        if (!el || !qrisState.expiresTs) return;
        const left = Math.max(0, Math.floor((qrisState.expiresTs - Date.now()) / 1000));
        const mm = String(Math.floor(left / 60)).padStart(2, '0');
        const ss = String(left % 60).padStart(2, '0');
        el.textContent = left > 0 ? `⏳ ${mm}:${ss}` : '⌛ Kedaluwarsa';
        if (left <= 0) {
            const stEl = $('tu-qris-status');
            if (stEl) {
                stEl.textContent = '⌛ Waktu pembayaran habis. Silakan buat QRIS baru.';
                stEl.classList.add('expired');
            }
            stopTopUpTimers();
        }
    }

    window.switchTopUpMode = function (mode) {
        const isQris = mode !== 'manual';
        document.querySelectorAll('.tu-mode-btn').forEach(b =>
            b.classList.toggle('active', b.dataset.tuMode === (isQris ? 'qris' : 'manual'))
        );
        if ($('tu-pane-qris'))   $('tu-pane-qris').hidden   = !isQris;
        if ($('tu-pane-manual')) $('tu-pane-manual').hidden = isQris;
    };

    window.pickTopUpAmount = function (amt) {
        const val = Math.max(10000, Number(amt) || 50000);
        if ($('tu-qris-amount')) $('tu-qris-amount').value = String(val);
        document.querySelectorAll('.tu-chip').forEach(c =>
            c.classList.toggle('active', Number(c.dataset.amt) === val)
        );
    };

    if ($('tu-qris-amount')) {
        $('tu-qris-amount').addEventListener('input', () => {
            const val = Number($('tu-qris-amount').value) || 0;
            document.querySelectorAll('.tu-chip').forEach(c =>
                c.classList.toggle('active', Number(c.dataset.amt) === val)
            );
        });
    }

    window.resetTopUpQris = function () {
        stopTopUpTimers();
        qrisState.orderId   = '';
        qrisState.expiresTs = 0;
        if ($('tu-qris-form'))  $('tu-qris-form').hidden  = false;
        if ($('tu-qris-stage')) $('tu-qris-stage').hidden = true;
        if ($('tu-qris-done'))  $('tu-qris-done').hidden  = true;
        const errEl = $('tu-qris-err');
        if (errEl) { errEl.textContent = ''; errEl.classList.remove('show'); }
    };

    window.openTopUpModal = function () {
        window.switchTopUpMode('qris');
        if (qrisState.orderId && qrisState.expiresTs > Date.now()) {
            if ($('tu-qris-form'))  $('tu-qris-form').hidden  = true;
            if ($('tu-qris-stage')) $('tu-qris-stage').hidden = false;
            if ($('tu-qris-done'))  $('tu-qris-done').hidden  = true;
            if (!qrisState.pollTimer) {
                qrisState.pollTimer = setInterval(() => window.checkTopUpQrisStatus(false), 3000);
            }
            if (!qrisState.tickTimer) {
                qrisState.tickTimer = setInterval(updateTopUpCountdown, 1000);
            }
        } else {
            window.resetTopUpQris();
        }
        window.openModal('topup-modal');
    };

    window.closeTopUpModal = function () {
        if ($('tu-qris-done') && !$('tu-qris-done').hidden) {
            window.resetTopUpQris();
        } else {
            stopTopUpTimers();
        }
        window.closeModal('topup-modal');
    };

    window.copyTopUpUniqueAmount = function () {
        if (!qrisState.total) return;
        window.copyText(String(qrisState.total));
    };

    window.createTopUpQris = async function () {
        const amt   = Math.round(Number($('tu-qris-amount')?.value || 0));
        const errEl = $('tu-qris-err');
        const btn   = $('btn-create-qris');
        if (errEl) { errEl.textContent = ''; errEl.classList.remove('show'); }

        if (amt < 10000) {
            if (errEl) { errEl.textContent = '⚠️ Minimal Top Up QRIS adalah Rp 10.000.'; errEl.classList.add('show'); }
            return;
        }

        btn.disabled = true;
        btn.textContent = '⏳ Membuat QRIS...';
        try {
            const res = await fetch(`${BOOT.api_url}?action=topup_qris`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': BOOT.csrf },
                body: JSON.stringify({ action: 'topup_qris', csrf: BOOT.csrf, amount: amt })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                throw new Error(data.message || `Gagal membuat QRIS (HTTP ${res.status}).`);
            }

            qrisState.orderId    = data.order_id;
            qrisState.baseAmount = Number(data.base_amount) || amt;
            qrisState.total      = Number(data.total) || amt;
            qrisState.expiresTs  = Date.now() + ((Number(data.ttl_seconds) || 900) * 1000);

            if ($('tu-qris-merchant')) $('tu-qris-merchant').textContent = `QRIS · ${data.merchant || getBrandName()}`;
            if ($('tu-qris-img'))      $('tu-qris-img').src              = data.qr_image || '';
            if ($('btn-dl-qris'))      $('btn-dl-qris').href             = data.qr_image || '#';
            if ($('tu-qris-total'))    $('tu-qris-total').textContent    = rp(qrisState.total);
            if ($('tu-qris-base'))     $('tu-qris-base').textContent     = rp(qrisState.baseAmount);
            if ($('tu-qris-oid'))      $('tu-qris-oid').textContent      = qrisState.orderId;

            const stEl = $('tu-qris-status');
            if (stEl) {
                stEl.textContent = '🔄 Menunggu pembayaran otomatis...';
                stEl.classList.remove('expired');
            }

            $('tu-qris-form').hidden  = true;
            $('tu-qris-stage').hidden = false;
            $('tu-qris-done').hidden  = true;

            stopTopUpTimers();
            updateTopUpCountdown();
            qrisState.tickTimer = setInterval(updateTopUpCountdown, 1000);
            qrisState.pollTimer = setInterval(() => window.checkTopUpQrisStatus(false), 3000);
            showToast('QRIS siap! Scan & bayar sesuai nominal unik.', 'info');
        } catch (err) {
            if (errEl) { errEl.textContent = '⚠️ ' + (err.message || 'Gagal membuat QRIS.'); errEl.classList.add('show'); }
            showToast(err.message || 'Gagal membuat QRIS.', 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '⚡ Buat QRIS Pembayaran';
        }
    };

    window.checkTopUpQrisStatus = async function (manual = false) {
        if (!qrisState.orderId) return;
        const btn = $('btn-check-qris');
        if (manual && btn) { btn.disabled = true; btn.textContent = '⏳ Mengecek...'; }
        try {
            const res  = await fetch(`${BOOT.api_url}?action=topup_qris_status&order_id=${encodeURIComponent(qrisState.orderId)}`, { cache: 'no-store' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) return;

            if (data.status === 'paid') {
                stopTopUpTimers();
                const credit = Number(data.base_amount) || qrisState.baseAmount;
                if (typeof data.balance === 'number') state.balance = data.balance;
                if (data.stats) state.stats = data.stats;
                if (Array.isArray(data.topups)) state.topups = data.topups;
                if (typeof data.unread === 'number') state.unread = data.unread;

                renderHeaderStats();
                renderPackages();
                renderTopupTable();

                if ($('tu-qris-done-msg')) {
                    $('tu-qris-done-msg').innerHTML =
                        `Saldo <b>+${rp(credit)}</b> berhasil masuk otomatis.<br>Saldo sekarang: <b>${rp(state.balance)}</b>`;
                }
                $('tu-qris-form').hidden  = true;
                $('tu-qris-stage').hidden = true;
                $('tu-qris-done').hidden  = false;

                notifyNewTopups(state.topups, credit);
                showToast(`✅ Top Up QRIS +${rp(credit)} berhasil!`, 'success');
                qrisState.orderId = '';
            } else if (data.status === 'expired' || data.status === 'failed') {
                stopTopUpTimers();
                const stEl = $('tu-qris-status');
                if (stEl) {
                    stEl.textContent = '⌛ Tagihan QRIS kedaluwarsa. Silakan buat QRIS baru.';
                    stEl.classList.add('expired');
                }
                if (manual) showToast('Tagihan QRIS sudah kedaluwarsa.', 'error');
            } else if (manual) {
                showToast('Pembayaran belum terdeteksi. Pastikan nominal unik sesuai.', 'info');
            }
        } catch {
            if (manual) showToast('Gagal mengecek status pembayaran.', 'error');
        } finally {
            if (manual && btn) { btn.disabled = false; btn.textContent = '🔄 Cek Status'; }
        }
    };

    window.openDepositModal = () => {
        const errBox = $('dep-error');
        if (errBox) { errBox.textContent = ''; errBox.classList.remove('show'); }
        if ($('btn-dep-wa')) $('btn-dep-wa').style.display = 'none';
        window.openModal('deposit-modal');
    };

    window.sendDepositWA = function () {
        const amt = $('dep-amount').value;
        const msg = ($('dep-msg').value || '').trim();
        const text = `Halo Admin, saya ingin Request Deposit Saldo Seller.\nUsername: ${BOOT.username}\nNominal: ${rp(amt)}\nCatatan: ${msg || '-'}`;
        window.open(`https://wa.me/6281328969125?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
        window.closeModal('deposit-modal');
    };

    window.sendTopUpWA = function () {
        const amt = $('tu-amount').value;
        const met = $('tu-method').value;
        const msg = `Halo Admin, saya ingin konfirmasi Top Up Saldo Seller.\nUsername: ${BOOT.username}\nNominal: ${rp(amt)}\nTujuan: ${met}`;
        window.open(`https://wa.me/6281328969125?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
        window.closeModal('topup-modal');
    };

    $('deposit-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn    = $('btn-send-dep');
        const errBox = $('dep-error');
        if (errBox) { errBox.textContent = ''; errBox.classList.remove('show'); }
        btn.disabled = true;
        btn.textContent = 'Mengirim...';
        try {
            const res = await fetch(`${BOOT.api_url}?action=deposit`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': BOOT.csrf },
                body: JSON.stringify({
                    action: 'deposit',
                    csrf: BOOT.csrf,
                    amount: $('dep-amount').value,
                    message: $('dep-msg').value.trim()
                })
            });
            const rawText = await res.text();
            let data = {};
            try { data = JSON.parse(rawText); } catch { /* non-JSON */ }
            if (!res.ok || !data.ok) {
                console.error('Deposit Telegram error:', res.status, data, rawText);
                throw new Error(data.message || `Gagal mengirim deposit (HTTP ${res.status}).`);
            }
            showToast(data.message, 'success');
            $('dep-msg').value = '';
            window.closeModal('deposit-modal');
        } catch (err) {
            if (errBox) {
                errBox.textContent = '⚠️ ' + err.message;
                errBox.classList.add('show');
            }
            if ($('btn-dep-wa')) $('btn-dep-wa').style.display = 'inline-flex';
            showToast(err.message, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '📤 Kirim Permintaan Deposit';
        }
    });

    window.openNotifModal = async function () {
        refreshNotifUI();
        const list = $('notif-list');
        list.innerHTML = state.topups.length
            ? state.topups.slice(0, 10).map(t => `
                <div style="padding:12px;border-radius:12px;background:var(--surface-soft);border:1px solid var(--line);">
                    <div style="font-weight:800;color:var(--green);">+${rp(t.amount)} · Saldo: ${rp(t.balance_after)}</div>
                    <div style="font-size:12.5px;margin-top:3px;">${esc(t.message || 'Top Up Saldo Seller')}</div>
                    <div style="font-size:11px;color:var(--muted);margin-top:4px;">${esc(t.created_at)}</div>
                </div>`).join('')
            : '<p style="color:var(--muted);font-size:13px;text-align:center;">Belum ada notifikasi saldo masuk.</p>';

        window.openModal('notif-modal');

        if (state.unread > 0) {
            state.unread = 0;
            renderHeaderStats();
            fetch(`${BOOT.api_url}?action=mark_read`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': BOOT.csrf },
                body: JSON.stringify({ action: 'mark_read', csrf: BOOT.csrf })
            }).catch(() => {});
        }
    };

    /* ---------- PROFIL & LOGOUT ---------- */
    $('profile-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('btn-save-profile');
        btn.disabled = true;
        btn.textContent = 'Menyimpan...';
        try {
            const res = await fetch(`${BOOT.api_url}?action=update_profile`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': BOOT.csrf },
                body: JSON.stringify({
                    action: 'update_profile',
                    csrf: BOOT.csrf,
                    phone: $('prof-phone').value.trim(),
                    password: $('prof-pass').value
                })
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.message || 'Gagal menyimpan profil.');
            $('prof-pass').value = '';
            showToast(data.message, 'success');
        } catch (err) {
            showToast(err.message, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '💾 Simpan Perubahan';
        }
    });

    window.doLogout = function () {
        if (confirm('Yakin ingin keluar dari Seller Dashboard?')) {
            window.location.href = BOOT.logout_url;
        }
    };

    document.querySelectorAll('.modal-overlay').forEach(ov =>
        ov.addEventListener('click', (e) => {
            if (e.target === ov) {
                if (ov.id === 'topup-modal') window.closeTopUpModal();
                else ov.classList.remove('show');
            }
        })
    );
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            stopTopUpTimers();
            document.querySelectorAll('.modal-overlay.show').forEach(m => m.classList.remove('show'));
        }
    });

    /* ---------- START ---------- */
    renderHeaderStats();
    renderPackages();
    renderVoucherTables();
    renderTopupTable();
    renderBillingHistory();
    window.switchTab(BOOT.initialTab || 'generate');
    window.loadMikrotikVouchers(false);

    registerNotifWorker();
    refreshNotifUI();
    notifyNewTopups(state.topups, 0);

    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (ev) => {
            if (ev.data && ev.data.type === 'doit_notif_click') {
                window.openNotifModal();
            }
        });
    }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            window.syncState(false);
            if (qrisState.orderId) window.checkTopUpQrisStatus(false);
        }
    });

    window.addEventListener('afterprint', () => {
        document.body.classList.remove('print-receipt', 'print-voucher', 'print-thermal');
    });

    setInterval(() => window.syncState(false), 15000);
})();
