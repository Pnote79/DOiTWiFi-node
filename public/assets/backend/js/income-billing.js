(function () {
    'use strict';

    const CFG              = window.INC_BILLING_CFG || {};
    const DEFAULT_PARENT   = CFG.defaultParent || 'none';
    const DEFAULT_DUE_DATE = CFG.defaultDueDate || '';
    const AUTO_OPEN        = CFG.autoOpen || '';

    let activeStatus  = CFG.filterStatus || 'semua';
    const searchInput = document.getElementById('q');
    const rows        = Array.from(document.querySelectorAll('.income-data-row'));
    const emptyRow    = document.getElementById('incomeEmptyRow');
    let field2Touched = false;

    function applyTheme(mode) {
        const dark = mode === 'dark';
        document.body.classList.toggle('light', !dark);
        const btn = document.getElementById('btn-theme');
        if (btn) btn.textContent = dark ? '☀️ Terang' : '🌙 Gelap';
    }

    window.toggleIncTheme = function () {
        const next = document.body.classList.contains('light') ? 'dark' : 'light';
        localStorage.setItem('theme', next);
        applyTheme(next);
    };

    window.setStatusFilter = function (st) {
        activeStatus = st;
        document.querySelectorAll('[data-st]').forEach(b =>
            b.classList.toggle('active', b.dataset.st === st)
        );
        applyFilters();
    };

    function applyFilters() {
        const q = (searchInput?.value || '').trim().toLocaleLowerCase();
        let visible = 0;

        rows.forEach(row => {
            const text = [row.dataset.name, row.dataset.target, row.dataset.parent, row.dataset.phone].join(' ').toLocaleLowerCase();
            const okQ  = !q || text.includes(q);
            const okS  = activeStatus === 'semua' || row.dataset.status === activeStatus;
            const show = okQ && okS;
            row.hidden = !show;
            if (show) visible++;
        });

        if (emptyRow) emptyRow.style.display = visible === 0 ? '' : 'none';
    }

    document.querySelectorAll('[data-st]').forEach(b =>
        b.addEventListener('click', () => window.setStatusFilter(b.dataset.st))
    );
    searchInput?.addEventListener('input', applyFilters);

    /* ---------- MODAL HELPERS ---------- */
    window.closeModal = function (id) {
        const el = document.getElementById(id);
        if (el) el.classList.remove('open');
    };

    document.querySelectorAll('.inc-modal-backdrop').forEach(bd => {
        bd.addEventListener('click', (e) => {
            if (e.target === bd) bd.classList.remove('open');
        });
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            document.querySelectorAll('.inc-modal-backdrop.open').forEach(el => el.classList.remove('open'));
        }
    });

    window.setVal = function (id, val) {
        const el = document.getElementById(id);
        if (el) {
            el.value = val;
            el.focus();
        }
    };

    function toThousands(v) {
        const n = parseInt(String(v || '').replace(/\D+/g, ''), 10) || 0;
        if (n > 0 && n < 1000) return n;
        return Math.round(n / 1000);
    }

    window.updateCommentPreview = function () {
        const f1     = toThousands(document.getElementById('custAmount')?.value);
        const f2Raw  = document.getElementById('custField2')?.value;
        const f2     = f2Raw ? toThousands(f2Raw) : f1;
        const due    = document.getElementById('custDate')?.value || DEFAULT_DUE_DATE;
        const status = document.getElementById('custStatus')?.value || 'b';
        const note   = (document.getElementById('custNote')?.value || '0').replace(/\|/g, ' ').trim() || '0';
        const phone  = (document.getElementById('custPhone')?.value || '').replace(/\|/g, ' ').trim();
        const prev   = document.getElementById('commentPreviewText');
        if (prev) {
            prev.textContent = `${f1} | ${f2} | ${due} | ${status} | ${note} | ${phone}`;
        }
    };

    window.syncField2AndPreview = function () {
        const amt = document.getElementById('custAmount')?.value || '';
        const f2  = document.getElementById('custField2');
        if (f2 && !field2Touched) {
            f2.value = amt;
        }
        window.updateCommentPreview();
    };

    document.getElementById('custField2')?.addEventListener('input', () => {
        field2Touched = true;
    });

    window.setAmountPreset = function (val) {
        const a = document.getElementById('custAmount');
        const b = document.getElementById('custField2');
        if (a) a.value = String(val);
        if (b && !field2Touched) b.value = String(val);
        window.updateCommentPreview();
    };

    window.applyMemberProfile = function (amount, rateLimit) {
        if (amount > 0) window.setAmountPreset(amount);
        if (rateLimit) {
            const r = document.getElementById('custMaxLimit');
            if (r) r.value = rateLimit;
        }
    };

    function ensureSelectOption(selectEl, value) {
        if (!selectEl || !value) return;
        const exists = Array.from(selectEl.options).some(o => o.value === value);
        if (!exists) {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = value;
            selectEl.appendChild(opt);
        }
        selectEl.value = value;
    }

    window.openCustomerModal = function () {
        field2Touched = false;
        document.getElementById('custAction').value = 'add_customer';
        document.getElementById('custQueueId').value = '';
        document.getElementById('custModalTitle').textContent = '➕ Tambah Pelanggan Bulanan';
        document.getElementById('btnSaveCust').textContent = '💾 Tambah Pelanggan';
        document.getElementById('btnDeleteCust').style.display = 'none';

        document.getElementById('custName').value = '';
        document.getElementById('custTarget').value = '';
        ensureSelectOption(document.getElementById('custParent'), DEFAULT_PARENT || 'none');
        document.getElementById('custMaxLimit').value = '';
        document.getElementById('custAmount').value = '100000';
        document.getElementById('custField2').value = '100000';
        document.getElementById('custDate').value = DEFAULT_DUE_DATE;
        document.getElementById('custStatus').value = 'b';
        document.getElementById('custNote').value = '0';
        document.getElementById('custPhone').value = '';

        window.updateCommentPreview();
        document.getElementById('customerModal').classList.add('open');
        setTimeout(() => document.getElementById('custName')?.focus(), 120);
    };

    window.openEditCustomer = function (btn) {
        const d = btn.dataset;
        field2Touched = (d.field2 && d.amount && d.field2 !== d.amount);

        document.getElementById('custAction').value = 'edit_customer';
        document.getElementById('custQueueId').value = d.id || '';
        document.getElementById('delCustQueueId').value = d.id || '';
        document.getElementById('custModalTitle').textContent = '✏️ Edit Pelanggan — ' + (d.name || '');
        document.getElementById('btnSaveCust').textContent = '💾 Simpan Perubahan';
        document.getElementById('btnDeleteCust').style.display = '';

        document.getElementById('custName').value = d.name || '';
        document.getElementById('custTarget').value = d.target || '';
        ensureSelectOption(document.getElementById('custParent'), d.parent || 'none');
        document.getElementById('custMaxLimit').value = d.maxLimit || '';
        document.getElementById('custAmount').value = d.amount || '100000';
        document.getElementById('custField2').value = d.field2 || d.amount || '100000';
        document.getElementById('custDate').value = (d.date && /^\d{4}-\d{2}-\d{2}/.test(d.date)) ? d.date.slice(0, 10) : DEFAULT_DUE_DATE;
        document.getElementById('custStatus').value = ['l', 'b', 'i'].includes((d.status || '').toLowerCase()) ? d.status.toLowerCase() : 'b';
        document.getElementById('custNote').value = d.note || '0';
        document.getElementById('custPhone').value = d.phone || '';

        window.updateCommentPreview();
        document.getElementById('customerModal').classList.add('open');
    };

    window.confirmDeleteCustomer = function () {
        const name = document.getElementById('custName')?.value || 'pelanggan ini';
        const form = document.getElementById('deleteCustomerForm');
        if (!form) return;

        if (typeof Swal !== 'undefined') {
            Swal.fire({
                title: 'Hapus Pelanggan?',
                html: `Simple Queue <b>${name}</b> akan dihapus permanen dari MikroTik.`,
                icon: 'warning',
                showCancelButton: true,
                confirmButtonColor: '#ef4444',
                confirmButtonText: 'Ya, Hapus',
                cancelButtonText: 'Batal'
            }).then(r => { if (r.isConfirmed) form.submit(); });
        } else if (confirm(`Hapus Simple Queue ${name} dari MikroTik?`)) {
            form.submit();
        }
    };

    /* ---------- PARENT QUEUE MODAL ---------- */
    window.resetParentForm = function () {
        document.getElementById('parentAction').value = 'add_parent';
        document.getElementById('parentDbId').value = '0';
        document.getElementById('parentMtId').value = '';
        document.getElementById('oldParentName').value = '';
        document.getElementById('parentFormTitle').textContent = '➕ Tambah Parent Queue Baru (Simpan ke DB & MikroTik)';
        document.getElementById('btnSaveParent').textContent = '💾 Simpan Parent Queue';
        document.getElementById('btnResetParentForm').style.display = 'none';
        document.getElementById('parentName').value = '';
        document.getElementById('parentTarget').value = '0.0.0.0/0';
        document.getElementById('parentMaxLimit').value = '';
        document.getElementById('parentComment').value = '';
        document.getElementById('parentSyncMt').checked = true;
        document.getElementById('parentMakeDefault').checked = false;
    };

    window.openParentModal = function () {
        window.resetParentForm();
        document.getElementById('parentModal').classList.add('open');
    };

    window.fillEditParent = function (btn) {
        const d = btn.dataset;
        document.getElementById('parentAction').value = 'edit_parent';
        document.getElementById('parentDbId').value = d.dbId || '0';
        document.getElementById('parentMtId').value = d.mtId || '';
        document.getElementById('oldParentName').value = d.name || '';
        document.getElementById('parentFormTitle').textContent = '✏️ Edit Parent Queue — ' + (d.name || '');
        document.getElementById('btnSaveParent').textContent = '💾 Simpan Perubahan (DB & MT)';
        document.getElementById('btnResetParentForm').style.display = '';
        document.getElementById('parentName').value = d.name || '';
        document.getElementById('parentTarget').value = d.target || '0.0.0.0/0';
        document.getElementById('parentMaxLimit').value = d.maxLimit || '';
        document.getElementById('parentComment').value = d.comment || '';
        document.getElementById('parentSyncMt').checked = true;
        document.getElementById('parentMakeDefault').checked = d.default === '1';
        document.getElementById('parentName').focus();
    };

    window.confirmDeleteParent = function (dbId, mtId, name, childCount) {
        const form = document.getElementById('deleteParentForm');
        document.getElementById('delParentDbId').value = String(dbId || 0);
        document.getElementById('delParentMtId').value = mtId || '';
        document.getElementById('delParentName').value = name || '';

        if (mtId && childCount > 0) {
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title: 'Parent Masih Punya Pelanggan',
                    html: `Parent <b>${name}</b> masih memiliki <b>${childCount} pelanggan</b> di MikroTik.<br>Anda hanya bisa menghapus catatannya dari Database (queue di MikroTik tetap aman).`,
                    icon: 'warning',
                    showCancelButton: true,
                    confirmButtonColor: '#ef4444',
                    confirmButtonText: 'Hapus dari DB Saja',
                    cancelButtonText: 'Batal'
                }).then(r => {
                    if (r.isConfirmed) {
                        document.getElementById('delParentAlsoMt').value = '0';
                        form.submit();
                    }
                });
            } else if (confirm(`Parent "${name}" punya ${childCount} client di MikroTik. Hapus dari Database saja?`)) {
                document.getElementById('delParentAlsoMt').value = '0';
                form.submit();
            }
            return;
        }

        document.getElementById('delParentAlsoMt').value = mtId ? '1' : '0';
        if (typeof Swal !== 'undefined') {
            Swal.fire({
                title: 'Hapus Parent Queue?',
                html: mtId
                    ? `Parent <b>${name}</b> akan dihapus dari Database &amp; MikroTik.`
                    : `Parent <b>${name}</b> akan dihapus dari Database.`,
                icon: 'warning',
                showCancelButton: true,
                confirmButtonColor: '#ef4444',
                confirmButtonText: 'Ya, Hapus',
                cancelButtonText: 'Batal'
            }).then(r => { if (r.isConfirmed) form.submit(); });
        } else if (confirm(`Hapus Parent Queue ${name}?`)) {
            form.submit();
        }
    };

    // Konfirmasi bayar pakai SweetAlert2
    document.querySelectorAll('.pay-form').forEach(form => {
        form.addEventListener('submit', (e) => {
            if (form.dataset.confirmed === '1') return;
            e.preventDefault();
            const client = form.dataset.client || 'pelanggan ini';
            const amt    = form.dataset.amt || '';
            if (typeof Swal !== 'undefined') {
                Swal.fire({
                    title: 'Konfirmasi Pembayaran',
                    html: `Tandai <b>${client}</b> (${amt}) sudah lunas dan buka isolir?`,
                    icon: 'question',
                    showCancelButton: true,
                    confirmButtonColor: '#16a34a',
                    confirmButtonText: 'Ya, Tandai Lunas',
                    cancelButtonText: 'Batal'
                }).then(r => {
                    if (r.isConfirmed) {
                        form.dataset.confirmed = '1';
                        form.submit();
                    }
                });
            } else if (confirm(`Tandai ${client} (${amt}) sudah lunas?`)) {
                form.dataset.confirmed = '1';
                form.submit();
            }
        });
    });

    // Kirim Invoice/Kwitansi PDF ke WhatsApp
    window.sendWaInvoicePdf = async function (btn) {
        const pdfUrl  = btn.dataset.pdfUrl || '';
        const pdfName = btn.dataset.pdfName || 'Invoice.pdf';
        let   phone   = btn.dataset.wa || '';
        const msg     = btn.dataset.msg || '';
        const client  = btn.dataset.client || 'Pelanggan';

        try {
            if (navigator.canShare && navigator.share && pdfUrl) {
                const resp = await fetch(pdfUrl);
                if (resp.ok) {
                    const blob = await resp.blob();
                    const file = new File([blob], pdfName, { type: 'application/pdf' });
                    if (navigator.canShare({ files: [file] })) {
                        await navigator.share({ title: pdfName, text: msg, files: [file] });
                        return;
                    }
                }
            }
        } catch (err) {
            if (err && err.name === 'AbortError') return;
        }

        if (!phone) {
            let inputPhone = '';
            if (typeof Swal !== 'undefined') {
                const res = await Swal.fire({
                    title: `Kirim PDF ke ${client}`,
                    input: 'tel',
                    inputLabel: 'Nomor WhatsApp belum tercatat di Queue. Masukkan nomor tujuan:',
                    inputPlaceholder: 'Contoh: 081234567890',
                    showCancelButton: true,
                    confirmButtonColor: '#16a34a',
                    confirmButtonText: 'Unduh PDF & Buka WA',
                    cancelButtonText: 'Batal'
                });
                if (!res.isConfirmed || !res.value) return;
                inputPhone = String(res.value);
            } else {
                inputPhone = prompt(`Masukkan No. WhatsApp untuk ${client}:`, '') || '';
                if (!inputPhone) return;
            }
            phone = inputPhone.replace(/\D+/g, '');
            if (phone.startsWith('0')) phone = '62' + phone.slice(1);
            else if (phone && !phone.startsWith('62')) phone = '62' + phone;
        }

        if (pdfUrl) {
            const a = document.createElement('a');
            a.href = pdfUrl;
            a.download = pdfName;
            document.body.appendChild(a);
            a.click();
            a.remove();
        }

        const waUrl = phone
            ? `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`
            : `https://wa.me/?text=${encodeURIComponent(msg)}`;
        window.open(waUrl, '_blank', 'noopener');

        if (typeof Swal !== 'undefined') {
            Swal.fire({
                toast: true,
                position: 'bottom-end',
                icon: 'success',
                title: `PDF "${pdfName}" terunduh — tinggal lampirkan di WhatsApp`,
                showConfirmButton: false,
                timer: 4200
            });
        }
    };

    applyFilters();

    if (AUTO_OPEN === 'add') {
        window.openCustomerModal('add');
    } else if (AUTO_OPEN === 'parent') {
        window.openParentModal();
    }
})();
