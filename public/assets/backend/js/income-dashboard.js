(function () {
    'use strict';

    const CFG          = window.INC_DASH_CFG || {};
    const labels       = CFG.labels || [];
    const voucherData  = CFG.voucherData || [];
    const monthlyData  = CFG.monthlyData || [];
    const expenseData  = CFG.expenseData || [];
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
                    { label: 'Voucher', data: voucherData, backgroundColor: 'rgba(37, 99, 235, 0.80)', borderRadius: 5, stack: 'income' },
                    { label: 'Bulanan', data: monthlyData, backgroundColor: 'rgba(124, 58, 237, 0.80)', borderRadius: 5, stack: 'income' },
                    { label: 'Pengeluaran', data: expenseData, backgroundColor: 'rgba(239, 68, 68, 0.82)', borderRadius: 5, stack: 'expense' }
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

    // Filter jenis transaksi di tabel ringkasan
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

    // Filter kategori di tabel pengeluaran
    document.querySelectorAll('[data-exp-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('[data-exp-filter]').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const f = btn.dataset.expFilter;
            document.querySelectorAll('.exp-row').forEach(tr => {
                tr.hidden = (f !== 'all' && tr.dataset.expCat !== f);
            });
        });
    });

    // Preset cepat form tambah pengeluaran
    window.fillExpensePreset = function (cat, title) {
        const catEl   = document.getElementById('exp_cat');
        const titleEl = document.getElementById('exp_title');
        const amtEl   = document.getElementById('exp_amount');
        if (catEl) catEl.value = cat;
        if (titleEl && !titleEl.value.trim()) titleEl.value = title;
        if (amtEl) amtEl.focus();
    };

    // Modal Edit Pengeluaran
    window.openEditExpenseModal = function (btn) {
        const modal = document.getElementById('editExpenseModal');
        if (!modal || !btn) return;
        document.getElementById('edit_exp_id').value     = btn.dataset.id || '';
        document.getElementById('edit_exp_date').value   = btn.dataset.date || '';
        document.getElementById('edit_exp_cat').value    = btn.dataset.category || 'lainnya';
        document.getElementById('edit_exp_title').value  = btn.dataset.title || '';
        document.getElementById('edit_exp_amount').value = btn.dataset.amount || '';
        document.getElementById('edit_exp_notes').value  = btn.dataset.notes || '';
        modal.hidden = false;
    };

    window.closeEditExpenseModal = function () {
        const modal = document.getElementById('editExpenseModal');
        if (modal) modal.hidden = true;
    };

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') window.closeEditExpenseModal();
    });

    renderChart();
})();
