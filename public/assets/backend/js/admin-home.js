(function () {
    'use strict';

    const CFG          = window.ADMIN_HOME_CFG || {};
    const API_URL      = CFG.apiUrl || '';
    const SESSIONS_URL = CFG.sessionsUrl || '';

    let currentIface = '';
    let allLogs      = [];
    let rxHistory    = [];
    let txHistory    = [];
    let peakBps      = 0;
    let trafficChart = null;

    const inFlight = {
        quick:    false,
        resource: false,
        traffic:  false,
        logs:     false
    };

    /* ---------- TEMA (dikendalikan penuh oleh DoitTheme di theme.js) ---------- */
    function isDarkMode() {
        return (document.documentElement.getAttribute('data-theme') || 'light') !== 'light';
    }

    if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(() => { updateChartTheme(); })
            .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    /* ---------- HELPERS ---------- */
    function formatRupiah(n) {
        const num = Math.round(Number(n) || 0);
        return 'Rp ' + num.toLocaleString('id-ID');
    }

    function formatBps(bps) {
        bps = Number(bps) || 0;
        if (bps >= 1e9) return (bps / 1e9).toFixed(2) + ' Gbps';
        if (bps >= 1e6) return (bps / 1e6).toFixed(2) + ' Mbps';
        if (bps >= 1e3) return (bps / 1e3).toFixed(2) + ' Kbps';
        return Math.round(bps) + ' bps';
    }

    function formatUptime(uptime) {
        if (!uptime || uptime === '-') return '-';
        const w = parseInt(uptime.match(/(\d+)w/)?.[1] || '0', 10);
        const d = parseInt(uptime.match(/(\d+)d/)?.[1] || '0', 10);
        const h = parseInt(uptime.match(/(\d+)h/)?.[1] || '0', 10);
        const m = parseInt(uptime.match(/(\d+)m/)?.[1] || '0', 10);
        const s = parseInt(uptime.match(/(\d+)s/)?.[1] || '0', 10);
        const totalDays = (w * 7) + d;
        if (totalDays > 0) return `${totalDays} hari ${h} jam`;
        if (h > 0) return `${h} jam ${m} mnt`;
        if (m > 0) return `${m} mnt ${s} dtk`;
        return `${s} dtk`;
    }

    function escapeHtml(s) {
        return $('<div>').text(s ?? '').html();
    }

    function setConn(ok, msg = '') {
        $('#conn-dot').toggleClass('off', !ok);
        $('#conn-text').text(ok ? 'Terhubung' : 'Terputus');
        const alertBox = $('#conn-alert');
        if (ok) {
            alertBox.removeClass('show');
        } else {
            if (msg) $('#conn-alert-msg').text(msg);
            alertBox.addClass('show');
        }
    }

    function handleFail(name, xhr, status, err) {
        let msg = `Gagal terhubung ke router MikroTik (${name}: HTTP ${xhr.status || status}).`;
        try {
            const j = xhr.responseJSON || JSON.parse(xhr.responseText || '{}');
            if (j && (j.error || j.msg)) msg = j.error || j.msg;
        } catch { /* abaikan */ }
        console.error(`[Dashboard] ${name} gagal:`, status, err, xhr.status, msg);
        setConn(false, msg);
    }

    function ringColor(pct, color) {
        const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
        return `conic-gradient(${color} ${clamped}%, var(--border) ${clamped}%)`;
    }

    /* ---------- CLOCK (langsung tampil saat load) ---------- */
    function tickClock() {
        $('#clock').text(new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' WIB');
    }
    tickClock();
    setInterval(tickClock, 1000);

    /* ---------- CHART ---------- */
    function initChart() {
        const canvas = document.getElementById('trafficChart');
        if (!canvas || typeof Chart === 'undefined') return;

        const dark    = isDarkMode();
        const grid    = dark ? '#2c3440' : '#e2e8f0';
        const tick    = dark ? '#94a3b8' : '#64748b';
        const rxColor = '#ef4444';
        const txColor = '#22c55e';

        trafficChart = new Chart(canvas.getContext('2d'), {
            type: 'line',
            data: {
                labels: [],
                datasets: [
                    { label: 'RX (Down)', data: [], borderColor: rxColor, backgroundColor: 'rgba(239,68,68,.12)', borderWidth: 2, fill: true, tension: .38 },
                    { label: 'TX (Up)',   data: [], borderColor: txColor, backgroundColor: 'rgba(34,197,94,.12)', borderWidth: 2, fill: true, tension: .38 }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                elements: { point: { radius: 0 } },
                interaction: { mode: 'index', intersect: false },
                scales: {
                    y: { beginAtZero: true, grid: { color: grid }, ticks: { color: tick, font: { size: 10 }, callback: v => formatBps(v) } },
                    x: { grid: { display: false }, ticks: { color: tick, font: { size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } }
                },
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: { label: c => `${c.dataset.label}: ${formatBps(c.parsed.y)}` } }
                }
            }
        });
    }

    function updateChartTheme() {
        if (!trafficChart) return;
        const dark = isDarkMode();
        const grid = dark ? '#2c3440' : '#e2e8f0';
        const tick = dark ? '#94a3b8' : '#64748b';
        trafficChart.options.scales.y.grid.color  = grid;
        trafficChart.options.scales.y.ticks.color = tick;
        trafficChart.options.scales.x.ticks.color = tick;
        trafficChart.update('none');
    }

    function updateTrafficStats(curRx = 0, curTx = 0) {
        const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
        $('#cur-rx').text(formatBps(curRx));
        $('#cur-tx').text(formatBps(curTx));
        $('#avg-rx').text(formatBps(avg(rxHistory)));
        $('#avg-tx').text(formatBps(avg(txHistory)));
        $('#peak').text(formatBps(peakBps));
    }

    window.changeInterface = function changeInterface() {
        currentIface = String($('#interfaceSelect').val() || '');
        if (currentIface) localStorage.setItem('mt_iface', currentIface);
        rxHistory = [];
        txHistory = [];
        peakBps   = 0;
        if (trafficChart) {
            trafficChart.data.labels = [];
            trafficChart.data.datasets[0].data = [];
            trafficChart.data.datasets[1].data = [];
            trafficChart.update('none');
        }
        updateTrafficStats(0, 0);
        updateTraffic();
    };

    /* ---------- LOAD DAFTAR INTERFACE DARI MIKROTIK ---------- */
    function loadInterfaces() {
        return $.getJSON(SESSIONS_URL, { type: 'ifaces' })
            .done(list => {
                if (!Array.isArray(list) || !list.length) return;
                const saved = localStorage.getItem('mt_iface') || '';
                const sel   = $('#interfaceSelect');
                sel.empty();

                list.forEach(it => {
                    const name  = String(it.name || '');
                    const label = (it.running ? '● ' : '○ ') + name + (it.type ? ` (${it.type})` : '');
                    sel.append($('<option>').val(name).text(label));
                });

                const names = list.map(it => String(it.name || ''));
                const pick  = (saved && names.includes(saved)) ? saved
                    : names.includes('vlan1-INTERNET') ? 'vlan1-INTERNET'
                    : (list.find(it => it.running)?.name || names[0] || 'ether1');

                sel.val(pick);
                currentIface = String(sel.val() || pick);
            })
            .fail(() => {
                currentIface = String($('#interfaceSelect').val() || 'ether1');
            });
    }

    /* ---------- QUICK STATS ---------- */
    function updateQuickStats() {
        if (inFlight.quick) return;
        inFlight.quick = true;
        $.getJSON(SESSIONS_URL, { type: 'quick', _t: Date.now() })
            .done(d => {
                setConn(true);
                $('#h-active').text(d.userActive || 0);
                $('#h-total').text(`${d.userCount || 0} Vouchers`);
                $('#p-active').text(d.ppoeActive || 0);
                $('#n-up').text(`${d.netwatchUp || 0} AP Online`);
                $('#i-month').text(formatRupiah(d.sumMonth));
                $('#i-today').text(`Hari ini: ${formatRupiah(d.sumDaily)}`);
            })
            .fail((xhr, s, e) => handleFail('quick', xhr, s, e))
            .always(() => { inFlight.quick = false; });
    }

    /* ---------- RESOURCES ---------- */
    function updateResources() {
        if (inFlight.resource) return;
        inFlight.resource = true;
        $.getJSON(SESSIONS_URL, { type: 'resource' })
            .done(d => {
                setConn(true);
                const cpu = Math.max(0, Math.min(100, Number(d.cpu_load) || 0));
                $('#cpu-ring').css('background', ringColor(cpu, 'var(--red)'));
                $('#cpu-text').text(cpu + '%');

                const total = Number(d.ram_total) || 1;
                const free  = Number(d.ram_free)  || 0;
                const used  = Math.max(0, total - free);
                const mem   = Math.round((used / total) * 100);
                $('#mem-ring').css('background', ringColor(mem, 'var(--blue)'));
                $('#mem-text').text(mem + '%');
                $('#mem-sub').text(`${Math.round(used / 1048576)} / ${Math.round(total / 1048576)} MB`);

                $('#router-identity, #kpi-identity').text(d.identity || 'MikroTik');
                $('#uptime, #kpi-uptime').text(formatUptime(d.uptime));
                $('#board').text(d.board || '-');
                $('#version').text(d.version || '-');
            })
            .fail((xhr, s, e) => handleFail('resource', xhr, s, e))
            .always(() => { inFlight.resource = false; });
    }

    /* ---------- TRAFFIC ---------- */
    function updateTraffic() {
        if (inFlight.traffic || !currentIface) return;
        inFlight.traffic = true;
        $.getJSON(SESSIONS_URL, { type: 'traffic', iface: currentIface })
            .done(d => {
                setConn(true);
                if (!trafficChart) return;
                const rx  = Number(d.rx) || 0;
                const tx  = Number(d.tx) || 0;
                const now = new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit' });

                if (trafficChart.data.labels.length >= 30) {
                    trafficChart.data.labels.shift();
                    trafficChart.data.datasets[0].data.shift();
                    trafficChart.data.datasets[1].data.shift();
                }
                trafficChart.data.labels.push(now);
                trafficChart.data.datasets[0].data.push(rx);
                trafficChart.data.datasets[1].data.push(tx);
                trafficChart.update('none');

                rxHistory.push(rx);
                txHistory.push(tx);
                if (rxHistory.length > 300) { rxHistory.shift(); txHistory.shift(); }
                peakBps = Math.max(peakBps, rx, tx);
                updateTrafficStats(rx, tx);
            })
            .fail((xhr, s, e) => handleFail('traffic', xhr, s, e))
            .always(() => { inFlight.traffic = false; });
    }

    /* ---------- LOGS ---------- */
    function logCategory(msg) {
        const l = String(msg || '').toLowerCase();
        if (l.includes('failed') || l.includes('error') || l.includes('invalid')) return 'err';
        if (l.includes('logged in'))  return 'in';
        if (l.includes('logged out')) return 'out';
        return 'other';
    }

    window.renderLogs = function renderLogs() {
        const q = String($('#logSearch').val() || '').toLowerCase();
        const f = String($('#logFilter').val() || 'all');

        const filtered = allLogs.filter(log => {
            const msg = String(log.message || '').toLowerCase();
            const cat = logCategory(log.message || '');
            return (!q || msg.includes(q)) && (f === 'all' || cat === f);
        });

        $('#log-count').text(`${filtered.length} entri`);

        if (!filtered.length) {
            $('#logTableBody').html('<tr><td colspan="3" class="text-center muted py-3">Tidak ada log ditemukan</td></tr>');
            return;
        }

        const badges = {
            in:    '<span class="badge-soft badge-in">LOGIN</span>',
            out:   '<span class="badge-soft badge-out">LOGOUT</span>',
            err:   '<span class="badge-soft badge-err">ERROR</span>',
            other: '<span class="badge-soft badge-info">INFO</span>'
        };

        const rows = filtered.slice(0, 60).map(log => {
            const msg = log.message || '-';
            const cat = logCategory(msg);
            return `<tr>
                <td class="pl-3 text-nowrap muted">${escapeHtml(log.time || '-')}</td>
                <td>${badges[cat]}</td>
                <td class="pr-3">${escapeHtml(msg)}</td>
            </tr>`;
        }).join('');

        $('#logTableBody').html(rows);
    };

    function updateLogs() {
        if (inFlight.logs) return;
        inFlight.logs = true;
        $.getJSON(SESSIONS_URL, { type: 'logs' })
            .done(data => {
                allLogs = Array.isArray(data) ? data : [];
                window.renderLogs();
            })
            .fail((xhr, s, e) => handleFail('logs', xhr, s, e))
            .always(() => { inFlight.logs = false; });
    }

    window.refreshAll = function refreshAll() {
        updateResources();
        updateQuickStats();
        updateTraffic();
        updateLogs();
    };

    /* ---------- INIT ---------- */
    $(function () {
        initChart();
        loadInterfaces().always(() => {
            if (!currentIface) currentIface = String($('#interfaceSelect').val() || 'ether1');
            window.refreshAll();
        });

        setInterval(updateResources,  5000);
        setInterval(updateTraffic,    2000);
        setInterval(updateQuickStats, 5000);
        setInterval(updateLogs,       6000);
    });
})();
