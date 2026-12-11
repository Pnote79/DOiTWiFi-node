(function () {
    'use strict';

    var userEl  = document.getElementById('mtUsername');
    var passEl  = document.getElementById('mtPassword');
    var formEl  = document.getElementById('loginForm');
    var btnEl   = document.getElementById('btnSubmit');
    var lblEl   = document.getElementById('btnLabel');
    var loadEl  = document.getElementById('loadingBar');
    var textEl  = document.getElementById('loadText');
    var eyeBtn  = document.getElementById('togglePassword');
    var eyeIcon = document.getElementById('eyeIcon');

    var SVG_EYE = '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>';
    var SVG_OFF = '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>';

    var savedUser = localStorage.getItem('doit_last_user') || localStorage.getItem('sell') || '';
    if (savedUser && userEl && !userEl.value) {
        userEl.value = savedUser;
        if (passEl) passEl.focus();
    }
    localStorage.removeItem('pass');

    if (eyeBtn && passEl) {
        eyeBtn.addEventListener('click', function () {
            var show = passEl.type === 'password';
            passEl.type = show ? 'text' : 'password';
            if (eyeIcon) eyeIcon.innerHTML = show ? SVG_OFF : SVG_EYE;
        });
    }

    if (formEl) {
        formEl.addEventListener('submit', function () {
            if (userEl && userEl.value.trim()) {
                localStorage.setItem('doit_last_user', userEl.value.trim());
            }
            if (loadEl) loadEl.classList.add('show');
            if (textEl) textEl.textContent = 'Memverifikasi akun...';
            if (btnEl) btnEl.disabled = true;
            if (lblEl) lblEl.textContent = 'Memproses...';
        });
    }

    window.manualReset = function () {
        if (!confirm('Hapus data akun tersimpan dan bersihkan sesi?')) return;
        localStorage.removeItem('doit_last_user');
        localStorage.removeItem('sell');
        localStorage.removeItem('pass');
        if (userEl) userEl.value = '';
        if (passEl) passEl.value = '';
        window.location.href = (window.LOGIN_CFG && window.LOGIN_CFG.loginUrl) || window.location.pathname;
    };
})();
