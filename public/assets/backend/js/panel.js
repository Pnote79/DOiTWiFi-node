/**
 * assets/backend/js/panel.js
 * Shared backend shell helpers (sidebar toggle, real-time clock, logout).
 */
(function (w, d) {
    'use strict';

    d.addEventListener('DOMContentLoaded', function () {
        var toggleBtn = d.getElementById('sidebarToggle');
        var sidebar   = d.getElementById('sidebar-wrapper');
        var mainEl    = d.getElementById('main-content');

        if (toggleBtn && sidebar && mainEl) {
            toggleBtn.addEventListener('click', function (e) {
                e.preventDefault();
                sidebar.classList.toggle('active');
                mainEl.classList.toggle('shift');
            });
        }

        // Tandai menu aktif & buka otomatis parent collapse yang sesuai
        if (sidebar) {
            var curPath = (w.location.pathname || '').replace(/\/+$/, '');
            var curSearch = w.location.search || '';
            var links = sidebar.querySelectorAll('.sidebar-nav-container a.nav-link[href]');
            for (var li = 0; li < links.length; li++) {
                var a = links[li];
                var rawHref = a.getAttribute('href') || '';
                if (!rawHref || rawHref.charAt(0) === '#') continue;
                try {
                    var u = new URL(a.href, w.location.origin);
                    var p = (u.pathname || '').replace(/\/+$/, '');
                    if (p === curPath && (!u.search || u.search === curSearch)) {
                        a.classList.add('active');
                        var parentCollapse = a.closest('.collapse');
                        if (parentCollapse) {
                            parentCollapse.classList.add('show');
                        }
                        break;
                    }
                } catch (e) {}
            }
        }

        var timeEl = d.getElementById('timeDiv');
        if (timeEl) {
            var updateClock = function () {
                var now = new Date();
                timeEl.textContent = now.toLocaleDateString('id-ID', {
                    timeZone: 'Asia/Jakarta',
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                }) + ' WIB';
            };
            updateClock();
            w.setInterval(updateClock, 15000);
        }

        // Auto-check pembaruan GitHub di latar belakang (ringan, 0 kuota API, tiap 60 detik)
        if (w.DOIT_UPDATE_URL) {
            var badgeEl = d.getElementById('sidebar-update-badge');
            var parentBadgeEl = d.getElementById('sidebar-setting-update-badge');
            var onUpdatePage = (w.location.pathname || '').indexOf('/admin/update') !== -1;

            var showUpdateToast = function (info) {
                if (onUpdatePage || !info || !info.has_update) return;
                var dismissKey = 'doit_upd_dismiss_' + String(info.remote_version || '') + '_' + String(info.latest_short || '') + '_' + String(info.changed_count || 0);
                try {
                    if (w.sessionStorage && w.sessionStorage.getItem(dismissKey) === '1') return;
                } catch (e) {}

                var old = d.getElementById('doit-upd-toast');
                if (old) old.remove();

                var box = d.createElement('div');
                box.id = 'doit-upd-toast';
                box.style.cssText = 'position:fixed;right:16px;top:16px;z-index:9998;max-width:340px;width:calc(100% - 32px);background:linear-gradient(135deg,#0f172a,#1e3a8a);color:#fff;border-radius:14px;padding:13px 15px;box-shadow:0 16px 36px rgba(15,23,42,.42);border:1px solid rgba(147,197,253,.45);font-family:system-ui,-apple-system,sans-serif;';

                var locVer  = String(info.local_version || '').replace(/[<>&"]/g, '');
                var remVer  = String(info.remote_version || '').replace(/[<>&"]/g, '');
                var safeSha = String(info.latest_short || '').replace(/[<>&"]/g, '');
                var verLbl  = remVer ? (locVer && locVer !== remVer ? locVer + ' → ' + remVer : remVer) : safeSha;
                var safeMsg = String(info.latest_msg || 'Pembaruan sistem terbaru siap dipasang.').replace(/</g, '&lt;').replace(/>/g, '&gt;');

                box.innerHTML =
                    '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;">' +
                        '<div>' +
                            '<div style="font-size:12.5px;font-weight:800;letter-spacing:.2px;">🔔 Pembaruan GitHub Tersedia' + (verLbl ? ' (' + verLbl + ')' : '') + '</div>' +
                            '<div style="font-size:11.5px;color:#dbeafe;margin-top:3px;line-height:1.4;">' + safeMsg + '</div>' +
                        '</div>' +
                        '<button type="button" id="doit-upd-close" style="border:0;background:rgba(255,255,255,.15);color:#fff;width:24px;height:24px;border-radius:7px;cursor:pointer;font-weight:800;line-height:1;">×</button>' +
                    '</div>' +
                    '<div style="display:flex;gap:7px;margin-top:10px;">' +
                        '<a href="' + w.DOIT_UPDATE_URL + '" style="flex:1;text-align:center;background:#ffffff;color:#0f172a;text-decoration:none;font-size:12px;font-weight:800;padding:7px 10px;border-radius:8px;">🚀 Lihat &amp; Update</a>' +
                    '</div>';

                d.body.appendChild(box);
                var closeBtn = d.getElementById('doit-upd-close');
                if (closeBtn) {
                    closeBtn.addEventListener('click', function () {
                        box.remove();
                        try {
                            if (w.sessionStorage) w.sessionStorage.setItem(dismissKey, '1');
                        } catch (e) {}
                    });
                }
            };

            var runAutoCheck = function () {
                w.fetch(w.DOIT_UPDATE_URL + '?ajax=auto_check', { cache: 'no-store' })
                    .then(function (r) { return r.json(); })
                    .then(function (res) {
                        if (!res || !res.ok) return;
                        var updBadges = [badgeEl, parentBadgeEl];
                        for (var bi = 0; bi < updBadges.length; bi++) {
                            var be = updBadges[bi];
                            if (!be) continue;
                            if (res.has_update) {
                                be.textContent = res.changed_count > 0 ? String(res.changed_count) : 'NEW';
                                be.style.display = 'inline-block';
                            } else {
                                be.style.display = 'none';
                            }
                        }
                        if (res.has_update) {
                            showUpdateToast(res);
                        }
                    })
                    .catch(function () {});
            };

            w.setTimeout(runAutoCheck, 300);
            w.setInterval(function () {
                if (d.visibilityState !== 'hidden') runAutoCheck();
            }, 60000);
            d.addEventListener('visibilitychange', function () {
                if (d.visibilityState === 'visible') runAutoCheck();
            });
        }

        // Auto-backup harian cadangan (jika cron server belum dipasang, jalankan 1x per hari setelah jam jadwal 00:00 WIB)
        if (w.DOIT_BACKUP_URL) {
            var todayKey = 'doit_bkp_tick_' + (new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }));
            var runBackupTick = function () {
                try {
                    if (w.localStorage && w.localStorage.getItem(todayKey) === '1') return;
                } catch (e) {}
                w.fetch(w.DOIT_BACKUP_URL + '?ajax=auto_tick', { cache: 'no-store' })
                    .then(function (r) { return r.json(); })
                    .then(function (res) {
                        if (res && res.ok && (res.ran || res.reason === 'already_ran_today' || res.reason === 'disabled')) {
                            try { if (w.localStorage) w.localStorage.setItem(todayKey, '1'); } catch (e) {}
                        }
                    })
                    .catch(function () {});
            };
            w.setTimeout(runBackupTick, 2500);
        }

        // Notifikasi LIVE real-time untuk PSB, Trouble & Deposit (tanpa refresh browser, tiap 5 detik)
        if (w.DOIT_AGENDA_URL) {
            var agBadge    = d.getElementById('sidebar-agenda-badge');
            var agSwReg    = null;
            var agLastKey  = 'doit_ag_last_id_' + String(w.DOIT_ROUTER_ID || 1);
            var agLastId   = null;
            var agFetching = false;

            if ('serviceWorker' in navigator && w.DOIT_SW_URL) {
                navigator.serviceWorker.register(w.DOIT_SW_URL).then(function (reg) { agSwReg = reg; }).catch(function () {});
            }

            var playLiveChime = function () {
                try {
                    var Ctx = w.AudioContext || w.webkitAudioContext;
                    if (!Ctx) return;
                    var ctx = new Ctx();
                    var now = ctx.currentTime;
                    [[880, 0, 0.13], [1174.66, 0.12, 0.18], [1396.91, 0.25, 0.22]].forEach(function (n) {
                        var osc = ctx.createOscillator();
                        var g   = ctx.createGain();
                        osc.type = 'sine';
                        osc.frequency.setValueAtTime(n[0], now + n[1]);
                        g.gain.setValueAtTime(0.001, now + n[1]);
                        g.gain.exponentialRampToValueAtTime(0.15, now + n[1] + 0.02);
                        g.gain.exponentialRampToValueAtTime(0.001, now + n[1] + n[2]);
                        osc.connect(g);
                        g.connect(ctx.destination);
                        osc.start(now + n[1]);
                        osc.stop(now + n[1] + n[2] + 0.02);
                    });
                    w.setTimeout(function () { try { ctx.close(); } catch (e) {} }, 650);
                } catch (e) {}
            };

            var agEsc = function (s) {
                return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
                    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
                });
            };

            var agRp = function (n) {
                var num = Number(n) || 0;
                return num > 0 ? ('Rp ' + Math.round(num).toLocaleString('id-ID')) : '';
            };

            var pushOsNotif = function (title, body, tag) {
                if (!('Notification' in w) || Notification.permission !== 'granted') return;
                var opts = {
                    body: body,
                    tag: tag,
                    renotify: true,
                    vibrate: [200, 100, 200],
                    data: { url: w.DOIT_AGENDA_URL }
                };
                if (w.DOIT_APP_ICON) {
                    opts.icon = w.DOIT_APP_ICON;
                    opts.badge = w.DOIT_APP_ICON;
                }
                if (agSwReg && typeof agSwReg.showNotification === 'function') {
                    agSwReg.showNotification(title, opts).catch(function () {});
                    return;
                }
                try {
                    var n = new Notification(title, opts);
                    n.onclick = function () { w.focus(); n.close(); w.location.href = w.DOIT_AGENDA_URL; };
                } catch (e) {}
            };

            var showAgendaToast = function (item) {
                var stack = d.getElementById('doit-live-stack');
                if (!stack) {
                    stack = d.createElement('div');
                    stack.id = 'doit-live-stack';
                    stack.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9995;display:flex;flex-direction:column;gap:8px;max-width:350px;width:calc(100% - 32px);pointer-events:none;';
                    d.body.appendChild(stack);
                }
                var tp = String(item.type || 'psb').toLowerCase();
                var meta = tp === 'deposit'
                    ? { icon: '💰', label: 'DEPOSIT BARU', bg: 'linear-gradient(135deg,#b45309,#d97706)', border: 'rgba(253,224,71,.45)' }
                    : (tp === 'trouble'
                        ? { icon: '🛠️', label: 'TROUBLE / GANGGUAN', bg: 'linear-gradient(135deg,#991b1b,#dc2626)', border: 'rgba(252,165,165,.45)' }
                        : { icon: '🏠', label: 'PSB BARU', bg: 'linear-gradient(135deg,#065f46,#059669)', border: 'rgba(110,231,183,.45)' });

                var detail = tp === 'deposit'
                    ? (agRp(item.package_amount) + (item.description ? ' · ' + item.description : ''))
                    : ((item.package_name ? item.package_name + ' ' : '') + (agRp(item.package_amount) ? '(' + agRp(item.package_amount) + ') ' : '') + (item.description || item.address || ''));

                var card = d.createElement('div');
                card.style.cssText = 'pointer-events:auto;background:' + meta.bg + ';color:#fff;border-radius:14px;padding:12px 14px;box-shadow:0 14px 34px rgba(15,23,42,.38);border:1px solid ' + meta.border + ';font-family:system-ui,-apple-system,sans-serif;';

                var needPerm = ('Notification' in w) && Notification.permission === 'default';
                var depBtns = (tp === 'deposit' && item.id)
                    ? '<button type="button" class="doit-ag-acc" data-id="' + Number(item.id) + '" style="border:0;background:#16a34a;color:#fff;font-size:11.5px;font-weight:800;padding:6px 10px;border-radius:8px;cursor:pointer;">✅ ACC</button>' +
                      '<button type="button" class="doit-ag-rej" data-id="' + Number(item.id) + '" style="border:1px solid rgba(255,255,255,.45);background:rgba(153,27,27,.45);color:#fff;font-size:11.5px;font-weight:700;padding:6px 9px;border-radius:8px;cursor:pointer;">✖ Tolak</button>'
                    : '';
                card.innerHTML =
                    '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;">' +
                        '<div style="min-width:0;">' +
                            '<div style="font-size:11px;font-weight:800;letter-spacing:.4px;opacity:.92;">' + meta.icon + ' ' + meta.label + ' · ' + agEsc(item.ticket_no || '') + '</div>' +
                            '<div style="font-size:14px;font-weight:800;margin-top:2px;">' + agEsc(item.customer_name || '-') + '</div>' +
                            (detail ? '<div style="font-size:12px;opacity:.92;margin-top:2px;line-height:1.35;">' + agEsc(detail.slice(0, 110)) + '</div>' : '') +
                        '</div>' +
                        '<button type="button" class="doit-ag-x" style="border:0;background:rgba(255,255,255,.18);color:#fff;width:24px;height:24px;border-radius:7px;cursor:pointer;font-weight:800;flex-shrink:0;">×</button>' +
                    '</div>' +
                    '<div style="display:flex;gap:6px;margin-top:9px;flex-wrap:wrap;">' +
                        depBtns +
                        '<a href="' + w.DOIT_AGENDA_URL + '?type=' + encodeURIComponent(tp) + '&status=aktif" style="flex:1;text-align:center;background:#fff;color:#0f172a;text-decoration:none;font-size:11.5px;font-weight:800;padding:6px 9px;border-radius:8px;">📋 Buka Agenda</a>' +
                        (needPerm ? '<button type="button" class="doit-ag-perm" style="border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.15);color:#fff;font-size:11px;font-weight:700;padding:6px 8px;border-radius:8px;cursor:pointer;">🔔 Aktifkan Notif</button>' : '') +
                    '</div>';

                stack.appendChild(card);
                var xBtn = card.querySelector('.doit-ag-x');
                if (xBtn) xBtn.addEventListener('click', function () { card.remove(); });
                var bindDepAct = function (selector, actName, confirmText) {
                    var btn = card.querySelector(selector);
                    if (!btn) return;
                    btn.addEventListener('click', function () {
                        if (!w.confirm(confirmText)) return;
                        btn.disabled = true;
                        btn.textContent = '⏳...';
                        w.fetch(w.DOIT_AGENDA_URL, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ act: actName, id: Number(item.id) })
                        })
                            .then(function (r) { return r.json(); })
                            .then(function (res) {
                                if (res && res.ok) {
                                    card.style.background = actName === 'acc_deposit' ? 'linear-gradient(135deg,#065f46,#059669)' : 'linear-gradient(135deg,#475569,#334155)';
                                    card.innerHTML = '<div style="font-size:12.5px;font-weight:800;">' + (actName === 'acc_deposit' ? '✅ ' : '❌ ') + agEsc(res.message || 'Diproses.') + '</div>';
                                    w.setTimeout(function () { if (card.parentNode) card.remove(); }, 4000);
                                    pollAgendaLive();
                                } else {
                                    btn.disabled = false;
                                    btn.textContent = actName === 'acc_deposit' ? '✅ ACC' : '✖ Tolak';
                                    w.alert((res && (res.error || res.message)) || 'Gagal memproses deposit.');
                                }
                            })
                            .catch(function () {
                                btn.disabled = false;
                                btn.textContent = actName === 'acc_deposit' ? '✅ ACC' : '✖ Tolak';
                            });
                    });
                };
                bindDepAct('.doit-ag-acc', 'acc_deposit', 'ACC Deposit ' + agRp(item.package_amount) + ' untuk ' + (item.customer_name || '-') + '?');
                bindDepAct('.doit-ag-rej', 'reject_deposit', 'Tolak permintaan deposit ' + (item.ticket_no || '') + '?');
                var pBtn = card.querySelector('.doit-ag-perm');
                if (pBtn) {
                    pBtn.addEventListener('click', function () {
                        Notification.requestPermission().then(function (r) {
                            if (r === 'granted') pBtn.remove();
                        }).catch(function () {});
                    });
                }
                w.setTimeout(function () { if (card.parentNode) card.remove(); }, tp === 'deposit' ? 45000 : 18000);

                pushOsNotif(
                    meta.icon + ' ' + meta.label + ' — ' + (item.customer_name || '-'),
                    (detail || item.ticket_no || 'Tiket baru masuk'),
                    'doit-agenda-' + String(item.id || Date.now())
                );
            };

            var pollAgendaLive = function () {
                if (agFetching) return;
                agFetching = true;
                w.fetch(w.DOIT_AGENDA_URL + '?ajax=live', { cache: 'no-store' })
                    .then(function (r) { return r.json(); })
                    .then(function (res) {
                        if (!res || !res.ok || !res.summary) return;

                        if (agBadge) {
                            var openCnt = Number(res.summary.open_total || 0);
                            agBadge.textContent = String(openCnt);
                            agBadge.style.display = openCnt > 0 ? 'inline-block' : 'none';
                        }

                        var items  = Array.isArray(res.recent) ? res.recent : [];
                        var maxId  = Number(res.latest_id || 0);
                        if (agLastId === null) {
                            var stored = 0;
                            try { stored = Number(w.localStorage.getItem(agLastKey) || 0); } catch (e) {}
                            agLastId = stored > 0 ? stored : maxId;
                            if (maxId > agLastId) {
                                // Ada tiket masuk saat tab sempat ditutup
                                items.filter(function (it) { return Number(it.id || 0) > agLastId; })
                                    .slice(0, 3)
                                    .forEach(function (it) { showAgendaToast(it); });
                                playLiveChime();
                                agLastId = maxId;
                            }
                            try { w.localStorage.setItem(agLastKey, String(agLastId)); } catch (e) {}
                        } else if (maxId > agLastId) {
                            var newer = items.filter(function (it) { return Number(it.id || 0) > agLastId; });
                            agLastId = maxId;
                            try { w.localStorage.setItem(agLastKey, String(agLastId)); } catch (e) {}
                            if (newer.length) {
                                playLiveChime();
                                newer.slice(0, 3).forEach(function (it) { showAgendaToast(it); });
                            }
                        }

                        w.dispatchEvent(new CustomEvent('doit:agenda-live', { detail: res }));
                    })
                    .catch(function () {})
                    .finally(function () { agFetching = false; });
            };

            w.setTimeout(pollAgendaLive, 1200);
            w.setInterval(function () {
                if (d.visibilityState !== 'hidden') pollAgendaLive();
            }, 5000);
            d.addEventListener('visibilitychange', function () {
                if (d.visibilityState === 'visible') pollAgendaLive();
            });
        }
    });

    w.logOut = function () {
        var logoutUrl = w.DOIT_LOGOUT_URL || '/simple/logout';
        if (typeof w.Swal !== 'undefined') {
            var isLight = d.body.classList.contains('light');
            w.Swal.fire({
                title: 'Yakin ingin keluar?',
                text: 'Sesi Anda akan diakhiri.',
                icon: 'warning',
                background: isLight ? '#ffffff' : '#161b22',
                color: isLight ? '#0f172a' : '#c9d1d9',
                showCancelButton: true,
                confirmButtonColor: '#e11d48',
                cancelButtonColor: '#64748b',
                confirmButtonText: 'Ya, Logout',
                cancelButtonText: 'Batal'
            }).then(function (res) {
                if (res.isConfirmed) {
                    w.location.href = logoutUrl;
                }
            });
        } else if (w.confirm('Yakin ingin keluar?')) {
            w.location.href = logoutUrl;
        }
    };
})(window, document);
