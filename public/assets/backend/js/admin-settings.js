const CFG = window.ADMIN_SETTINGS_CFG || {};
const API_MT = CFG.apiMt || '';

function setConn(ok, extra = '') {
    $('#conn-dot').toggleClass('off', !ok);
    $('#conn-text').text(ok ? ('Terhubung' + (extra ? ' · ' + extra : '')) : ('Terputus' + (extra ? ' (' + extra + ')' : '')));
}

function mtAjax(action, data) {
    const payload = typeof data === 'string'
        ? data + '&action=' + action
        : Object.assign({ action }, data || {});
    return $.ajax({ url: API_MT, type: 'POST', dataType: 'json', timeout: 25000, data: payload });
}

function failAlert(name, xhr, status) {
    setConn(false);
    let detail = '';
    try {
        const j = xhr.responseJSON || JSON.parse(xhr.responseText || '{}');
        if (j && (j.msg || j.message)) detail = ': ' + (j.msg || j.message);
    } catch (_) {
        if (xhr.responseText) detail = ': ' + xhr.responseText.slice(0, 180);
    }
    Swal.fire('Error', 'Request ' + name + ' gagal (' + (xhr.status || status) + ')' + detail, 'error');
}

function updateClock() {
    $('#clock').text(new Date().toLocaleTimeString('id-ID', {
        timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }) + ' WIB');
}
setInterval(updateClock, 1000);
updateClock();

function togglePass() {
    const p = $('#passmik');
    p.attr('type', p.attr('type') === 'password' ? 'text' : 'password');
}

function copyLinkText(text, label) {
    const done = () => Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: label || 'Disalin!', showConfirmButton: false, timer: 1800 });
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done);
    } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        done();
    }
}

function updateIpScopeBadge() {
    const el = document.getElementById('ipScopeBadge');
    if (!el) return;
    const v = ($('#ipmik').val() || '').trim().replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
    if (!v) {
        el.className = 'badge badge-secondary';
        el.textContent = 'Belum diisi';
        return;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
    if (ipv4) {
        const a = Number(ipv4[1]), b = Number(ipv4[2]);
        const isPriv = (a === 10) || (a === 127) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
        el.className = isPriv ? 'badge badge-info' : 'badge badge-success';
        el.textContent = isPriv ? '🏠 IP Lokal / VPN' : '🌐 IP Publik';
    } else {
        el.className = 'badge badge-primary';
        el.textContent = '🔗 Domain / DDNS';
    }
}
$('#ipmik').on('input change', updateIpScopeBadge);

$('#pingBtn').on('click', function () {
    const host = ($('#ipmik').val() || '').trim();
    const port = $('input[name="port"]').val() || 8728;
    if (!host) return Swal.fire('Info', 'Isi IP MikroTik dulu.', 'warning');
    Swal.fire({ title: 'Sedang Ping...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('ping', { host, port })
        .done(res => {
            setConn(res.ok);
            Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Ping OK' : 'Ping Gagal', text: res.msg + (res.latency_ms !== undefined ? ` (${res.latency_ms} ms)` : '') });
        })
        .fail((xhr, s) => failAlert('ping', xhr, s));
});

$('#formMikrotik').on('submit', function (e) {
    e.preventDefault();
    Swal.fire({ title: 'Menyimpan...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('save', $(this).serialize())
        .done(res => {
            if (res.id) $('#formMikrotik').attr('data-id', res.id).find('input[name="id"]').val(res.id);
            Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Tersimpan' : 'Gagal', text: res.msg });
        })
        .fail((xhr, s) => failAlert('save', xhr, s));
});

$('#testKirimBtn').on('click', function () {
    const id = $('#formMikrotik').attr('data-id');
    if (!id || id === '0') return Swal.fire('Info', 'Simpan konfigurasi dulu sebelum test API.', 'info');
    Swal.fire({ title: 'Menguji API...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('test_kirim', { id })
        .done(res => {
            setConn(res.ok);
            Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Test API OK' : 'Test API Gagal', html: '<pre class="ping-out ' + (res.ok ? '' : 'err') + '"></pre>' });
            Swal.getHtmlContainer().querySelector('pre').textContent = res.ok ? JSON.stringify(res.data, null, 2) : res.msg;
        })
        .fail((xhr, s) => failAlert('test_kirim', xhr, s));
});

$('#formAdmin').on('submit', function (e) {
    e.preventDefault();
    Swal.fire({ title: 'Memperbarui akun...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('update_admin', $(this).serialize())
        .done(res => {
            if (res.ok) $('input[name="adminpass"]').val('');
            Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Berhasil' : 'Gagal', text: res.msg });
        })
        .fail((xhr, s) => failAlert('update_admin', xhr, s));
});

$('#formNotifChannel').on('submit', function (e) {
    e.preventDefault();
    Swal.fire({ title: 'Menyimpan kontak...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('save_notif_channel', $(this).serialize())
        .done(res => Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Tersimpan' : 'Gagal', text: res.msg }))
        .fail((xhr, s) => failAlert('save_notif_channel', xhr, s));
});

function testEmailNotif() {
    const admin_email = ($('#notifEmail').val() || '').trim();
    Swal.fire({ title: 'Mengirim test Email...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('test_email', { admin_email })
        .done(res => Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Email OK' : 'Email Gagal', text: res.msg }))
        .fail((xhr, s) => failAlert('test_email', xhr, s));
}

$('#formTelegram').on('submit', function (e) {
    e.preventDefault();
    Swal.fire({ title: 'Menyimpan Telegram...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('save_telegram', $(this).serialize())
        .done(res => Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Tersimpan' : 'Gagal', text: res.msg }))
        .fail((xhr, s) => failAlert('save_telegram', xhr, s));
});

function testTelegram() {
    const teletoken        = ($('#teletoken').val() || '').trim();
    const chat_id          = ($('#telechatid').val() || '').trim();
    const telegram_api_url = ($('#teleapiurl').val() || '').trim();
    Swal.fire({ title: 'Mengirim pesan test...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('test_telegram', { teletoken, chat_id, telegram_api_url })
        .done(res => Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Telegram OK' : 'Telegram Gagal', text: res.msg }))
        .fail((xhr, s) => failAlert('test_telegram', xhr, s));
}

function sendBotMenu() {
    const teletoken = ($('#teletoken').val() || '').trim();
    const chat_id   = ($('#telechatid').val() || '').trim();
    Swal.fire({ title: 'Mengirim Menu Bot...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('bot_send_menu', { teletoken, chat_id })
        .done(res => Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Menu Terkirim!' : 'Gagal', text: res.msg }))
        .fail((xhr, s) => failAlert('bot_send_menu', xhr, s));
}

function updateBotModeBadge(mode) {
    const el = document.getElementById('botModeBadge');
    if (el) {
        el.textContent = mode === 'polling' ? '🟢 Long-Polling' : '🌐 Webhook';
        el.className = 'badge ' + (mode === 'polling' ? 'badge-success' : 'badge-primary');
    }
}

function setBotWebhook() {
    const teletoken        = ($('#teletoken').val() || '').trim();
    const telegram_api_url = ($('#teleapiurl').val() || '').trim();
    const webhook_url      = ($('#botWebhookUrl').val() || '').trim();
    Swal.fire({ title: 'Mengaktifkan Webhook...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('bot_set_webhook', { teletoken, telegram_api_url, webhook_url })
        .done(res => {
            if (res.ok) updateBotModeBadge('webhook');
            Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Webhook Aktif' : 'Gagal Set Webhook', text: res.msg });
        })
        .fail((xhr, s) => failAlert('bot_set_webhook', xhr, s));
}

function disableBotWebhook() {
    const teletoken        = ($('#teletoken').val() || '').trim();
    const telegram_api_url = ($('#teleapiurl').val() || '').trim();
    Swal.fire({ title: 'Menghapus Webhook...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('bot_delete_webhook', { teletoken, telegram_api_url })
        .done(res => {
            if (res.ok) updateBotModeBadge('polling');
            Swal.fire({ icon: res.ok ? 'success' : 'error', title: res.ok ? 'Mode Long-Polling Siap' : 'Gagal', text: res.msg });
        })
        .fail((xhr, s) => failAlert('bot_delete_webhook', xhr, s));
}

function checkBotStatus() {
    const teletoken        = ($('#teletoken').val() || '').trim();
    const telegram_api_url = ($('#teleapiurl').val() || '').trim();
    Swal.fire({ title: 'Memeriksa status bot...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('bot_webhook_info', { teletoken, telegram_api_url })
        .done(res => {
            if (res.ok && res.mode) updateBotModeBadge(res.mode);
            if (res.ok) {
                const rt = res.runtime || {};
                const html = `<div style="text-align:left;font-size:.86rem;line-height:1.7;">
                    <b>Bot:</b> ${res.bot || '-'}<br>
                    <b>Mode:</b> ${res.mode_label || '-'}<br>
                    <b>Polling Loop:</b> ${rt.polling_active ? '🟢 Aktif' : '⚪ Standby'} ${rt.last_poll_at ? `(${rt.last_poll_at})` : ''}<br>
                    <b>Webhook:</b> <code>${res.url || '(kosong / polling)'}</code><br>
                    <b>Pending:</b> ${res.pending ?? 0}<br>
                    ${res.last_error ? `<b>Error:</b> <span style="color:#ef4444;">${res.last_error}</span>` : '<b>Error:</b> Tidak ada ✅'}
                </div>`;
                Swal.fire({ icon: 'info', title: 'Status Bot Telegram', html });
            } else {
                Swal.fire({ icon: 'error', title: 'Gagal Cek Status', text: res.msg });
            }
        })
        .fail((xhr, s) => failAlert('bot_webhook_info', xhr, s));
}

function goHome() {
    Swal.fire({ title: 'Menghubungkan...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    mtAjax('konek_home')
        .done(res => {
            if (res.ok) {
                setConn(true);
                window.location.href = CFG.homeUrl || '';
            } else {
                setConn(false);
                Swal.fire({ icon: 'error', title: 'Koneksi Gagal', text: res.msg });
            }
        })
        .fail((xhr, s) => failAlert('konek_home', xhr, s));
}

$(function () {
    updateIpScopeBadge();
    const host = ($('#ipmik').val() || '').trim();
    const port = $('input[name="port"]').val() || 8728;
    if (!host) { setConn(false, 'Host kosong'); return; }
    mtAjax('ping', { host, port })
        .done(res => setConn(!!(res && res.ok), res && res.ok ? (res.latency_ms !== undefined ? `${res.latency_ms} ms` : '') : (res && res.msg ? res.msg : 'Offline')))
        .fail(xhr => setConn(false, 'HTTP ' + (xhr.status || 'err')));
});
