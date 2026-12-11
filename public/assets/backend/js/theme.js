(function (global) {
    'use strict';

    const THEMES = [
        { id: 'light',   label: 'Clean Light' },
        { id: 'dark',    label: 'Midnight Dark' },
        { id: 'ocean',   label: 'Ocean Blue' },
        { id: 'emerald', label: 'Emerald Pro' },
        { id: 'royal',   label: 'Royal Violet' }
    ];
    const VALID = THEMES.map((t) => t.id);
    const KEY = 'doit_theme';

    function savedTheme(fallback) {
        try {
            const v = localStorage.getItem(KEY) || localStorage.getItem('theme') || '';
            if (VALID.includes(v)) return v;
        } catch (_) {}
        return VALID.includes(fallback) ? fallback : 'light';
    }

    function apply(id, persist) {
        const next = VALID.includes(id) ? id : 'light';
        document.documentElement.setAttribute('data-theme', next);
        if (document.body) {
            document.body.classList.toggle('light', next === 'light');
            document.body.classList.toggle('dark', next !== 'light');
        }
        if (persist !== false) {
            try {
                localStorage.setItem(KEY, next);
                localStorage.setItem('theme', next === 'light' ? 'light' : 'dark');
            } catch (_) {}
        }
        document.querySelectorAll('.doit-theme-dot').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.th === next);
        });
        return next;
    }

    function mount(target) {
        const el = typeof target === 'string' ? document.querySelector(target) : target;
        if (!el) return;
        const cur = document.documentElement.getAttribute('data-theme') || savedTheme('light');
        el.innerHTML = '<div class="doit-theme-bar" role="group" aria-label="Pilih Tema">'
            + THEMES.map((t) => `<button type="button" class="doit-theme-dot${t.id === cur ? ' active' : ''}" data-th="${t.id}" title="${t.label}" aria-label="${t.label}"></button>`).join('')
            + '</div>';
        el.querySelectorAll('.doit-theme-dot').forEach((b) => {
            b.addEventListener('click', () => apply(b.dataset.th, true));
        });
    }

    function initAll() {
        const def = document.documentElement.getAttribute('data-default-theme') || 'light';
        apply(savedTheme(def), false);
        document.querySelectorAll('[data-theme-mount]').forEach(mount);
    }

    // Terapkan seawal mungkin sebelum render selesai agar tidak berkedip
    apply(savedTheme(document.documentElement.getAttribute('data-default-theme') || 'light'), false);

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initAll);
    } else {
        initAll();
    }

    global.DoitTheme = { themes: THEMES, set: (id) => apply(id, true), get: () => savedTheme('light'), mount };
})(window);
