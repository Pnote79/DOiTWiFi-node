(function () {
    'use strict';

    const CFG          = window.INC_DASH_CFG || {};
    const labels       = CFG.labels || [];
    const voucherData  = CFG.voucherData || [];
    const monthlyData  = CFG.monthlyData || [];
    let chartInst      = null;

    if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(() => { renderChart(); })
            .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }

    function renderChart() {
        const canvas = document.getElementById('incomeDailyChart');
        if (!canvas || typeof Chart === 'undefined') return;
        if (chartInst) chartInst.destroy();

        const dark = (document.documentElement.getAttribute('data-theme') || 'light') !== 'light';
        const grid = dark ? '#26303d' : '#e2e8f0';
        const tick = dark ? '#94a3b8' : '#64748b';

        chartInst = new Chart(canvas.getContext('2d'), {
            type: 'bar',
            data: {
                labels,
                datasets: [
                    { label: 'Voucher', data: voucherData, backgroundColor: 'rgba(37, 99, 235, 0.80)', borderRadius: 5 },
                    { label: 'Bulanan', data: monthlyData, backgroundColor: 'rgba(124, 58, 237, 0.80)', borderRadius: 5 }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: { stacked: true, grid: { display: false }, ticks: { color: tick, font: { size: 10 } } },
                    y: {
                        stacked: true,
                        beginAtZero: true,
                        grid: { color: grid },
                        ticks: { color: tick, font: { size: 10 }, callback: v => 'Rp ' + Number(v).toLocaleString('id-ID') }
                    }
                },
                plugins: {
                    legend: { labels: { color: tick } },
                    tooltip: { callbacks: { label: c => `${c.dataset.label}: Rp ${Number(c.parsed.y || 0).toLocaleString('id-ID')}` } }
                }
            }
        });
    }

    // Filter jenis transaksi di tabel
    document.querySelectorAll('[data-type-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('[data-type-filter]').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const f = btn.dataset.typeFilter;
            document.querySelectorAll('.tx-row').forEach(tr => {
                tr.hidden = (f !== 'all' && tr.dataset.type !== f);
            });
        });
    });

    renderChart();
})();
