(function () {
    'use strict';

    /* ======================================================================
     * TEMA GELAP / TERANG (sinkron dengan localStorage panel)
     * ====================================================================== */
    function applyTheme(mode) {
        const dark = mode === 'dark';
        document.body.classList.toggle('light', !dark);
        const btn = document.getElementById('btn-theme');
        if (btn) btn.textContent = dark ? '☀️ Terang' : '🌙 Gelap';
    }
    window.toggleQrisTheme = function () {
        const next = document.body.classList.contains('light') ? 'dark' : 'light';
        localStorage.setItem('theme', next);
        applyTheme(next);
    };

    /* ======================================================================
     * UTILITAS EMVCo QRIS (CRC16 CCITT-FALSE, PARSER TLV, KONVERTER DINAMIS)
     * ====================================================================== */
    function calcCrc16(payload) {
        let crc = 0xFFFF;
        for (let i = 0; i < payload.length; i++) {
            crc ^= (payload.charCodeAt(i) << 8);
            for (let j = 0; j < 8; j++) {
                crc = (crc & 0x8000) !== 0
                    ? (((crc << 1) ^ 0x1021) & 0xFFFF)
                    : ((crc << 1) & 0xFFFF);
            }
        }
        return crc.toString(16).toUpperCase().padStart(4, '0');
    }

    function parseTlv(str) {
        const out = {};
        let i = 0;
        while (i + 4 <= str.length) {
            const tag = str.slice(i, i + 2);
            const lenStr = str.slice(i + 2, i + 4);
            if (!/^\d{2}$/.test(lenStr)) break;
            const len = parseInt(lenStr, 10);
            if (i + 4 + len > str.length) break;
            out[tag] = str.slice(i + 4, i + 4 + len);
            i += 4 + len;
        }
        return out;
    }

    function parseQrisInfo(raw) {
        const str = (raw || '').trim();
        if (!str) return null;

        const isEmv    = str.startsWith('000201');
        const has6304  = str.length >= 12 && str.slice(-8, -4) === '6304';
        const givenCrc = has6304 ? str.slice(-4).toUpperCase() : '';
        const calcCrc  = has6304 ? calcCrc16(str.slice(0, -4)) : '';
        const crcValid = has6304 && givenCrc === calcCrc;

        const tlv = isEmv ? parseTlv(str) : {};
        const initMethod = tlv['01'] || '';
        const modeLabel = initMethod === '11'
            ? 'Statis (010211)'
            : (initMethod === '12' ? 'Dinamis (010212)' : (initMethod || '-'));

        let provider = '-';
        for (let t = 26; t <= 51; t++) {
            const k = String(t).padStart(2, '0');
            if (tlv[k]) {
                const sub = parseTlv(tlv[k]);
                if (sub['00'] && sub['00'] !== 'ID.CO.QRIS.WWW') {
                    provider = sub['00'];
                    break;
                }
            }
        }
        let nmid = '';
        if (tlv['51']) {
            const sub51 = parseTlv(tlv['51']);
            if (sub51['02']) nmid = sub51['02'];
        }

        const amountNum = tlv['54'] ? parseFloat(tlv['54']) : 0;

        return {
            raw: str,
            isEmv,
            has6304,
            crcValid,
            givenCrc,
            calcCrc,
            modeLabel,
            merchant: tlv['59'] || '-',
            city: tlv['60'] || '-',
            postal: tlv['61'] || '',
            amount: Number.isFinite(amountNum) && amountNum > 0 ? amountNum : 0,
            provider,
            nmid,
        };
    }

    function makeDynamicQris(staticStr, amount) {
        const q = (staticStr || '').trim();
        const amt = Math.round(Number(amount) || 0);
        if (amt <= 0) return q;
        if (!q.startsWith('000201') || q.slice(-8, -4) !== '6304') {
            return q;
        }

        let body = q.slice(0, -8);
        const tag01 = body.slice(6, 12);
        if (tag01 === '010211') {
            body = body.slice(0, 6) + '010212' + body.slice(12);
        }

        const pos58 = body.indexOf('5802ID');
        if (pos58 === -1) return q;

        let before58 = body.slice(0, pos58);
        const after58 = body.slice(pos58);
        // Hapus tag 54 lama jika sudah ada tepat sebelum 5802ID
        const old54 = before58.match(/54(\d{2})(\d+(?:\.\d+)?)$/);
        if (old54 && parseInt(old54[1], 10) === old54[2].length) {
            before58 = before58.slice(0, -old54[0].length);
        }

        const amtStr = String(amt);
        const tag54  = '54' + String(amtStr.length).padStart(2, '0') + amtStr;
        const withTag = before58 + tag54 + after58 + '6304';
        return withTag + calcCrc16(withTag);
    }

    function escHtml(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function renderMetaGrid(container, info) {
        if (!container) return;
        if (!info || !info.isEmv) {
            container.hidden = true;
            container.innerHTML = '';
            return;
        }

        const items = [
            {
                k: 'Status CRC16',
                v: info.crcValid ? `✔ Valid (${info.givenCrc})` : `✖ Tidak Valid (${info.givenCrc || 'tanpa CRC'})`,
                cls: info.crcValid ? 'ok' : 'err',
            },
            { k: 'Tipe QRIS', v: info.modeLabel },
            { k: 'Merchant', v: info.merchant + (info.city && info.city !== '-' ? ` · ${info.city}` : '') },
            {
                k: info.amount > 0 ? 'Nominal Terkunci' : 'Acquirer / Provider',
                v: info.amount > 0
                    ? 'Rp ' + info.amount.toLocaleString('id-ID')
                    : (info.provider + (info.nmid ? ` (${info.nmid})` : '')),
            },
        ];

        container.innerHTML = items.map(it =>
            `<div class="qris-meta-item">
                <span class="qris-meta-k">${escHtml(it.k)}</span>
                <span class="qris-meta-v ${it.cls || ''}">${escHtml(it.v)}</span>
            </div>`
        ).join('');
        container.hidden = false;
    }

    function toast(title, icon = 'success') {
        if (typeof Swal !== 'undefined') {
            Swal.fire({
                toast: true,
                position: 'top-end',
                icon,
                title,
                showConfirmButton: false,
                timer: 2000,
                timerProgressBar: true,
            });
        }
    }

    async function copyText(text, okMsg) {
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
            } else {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.left = '-9999px';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
            }
            toast(okMsg || 'Berhasil disalin!');
        } catch {
            toast('Gagal menyalin teks', 'error');
        }
    }

    /* ======================================================================
     * PANEL 1: GAMBAR QRIS -> STRING (MULTI-PASS DECODER)
     * ====================================================================== */
    const dropzone         = document.getElementById('dropzone');
    const fileInput        = document.getElementById('qrisFileInput');
    const dzEmpty          = document.getElementById('dzEmpty');
    const dzPreview        = document.getElementById('dzPreview');
    const dzPreviewImg     = document.getElementById('dzPreviewImg');
    const dzFileName       = document.getElementById('dzFileName');
    const btnResetUpload   = document.getElementById('btnResetUpload');
    const decodeStatus     = document.getElementById('decodeStatus');
    const decodedStringEl  = document.getElementById('decodedString');
    const decodedLenEl     = document.getElementById('decodedLen');
    const decodedMetaEl    = document.getElementById('decodedMeta');
    const btnCopyDecoded   = document.getElementById('btnCopyDecoded');
    const btnSendToEncoder = document.getElementById('btnSendToEncoder');
    const btnSaveGateway   = document.getElementById('btnSaveGateway');
    const saveQrisInput    = document.getElementById('saveQrisInput');

    function setDecodeStatus(type, text) {
        if (!decodeStatus) return;
        decodeStatus.className = 'qris-status ' + type;
        decodeStatus.textContent = text;
        decodeStatus.hidden = false;
    }

    function applyDecodedResult(str) {
        const clean = (str || '').trim();
        decodedStringEl.value = clean;
        decodedLenEl.textContent = `${clean.length} karakter`;

        const info = parseQrisInfo(clean);
        renderMetaGrid(decodedMetaEl, info);

        const hasStr = clean.length > 0;
        btnCopyDecoded.disabled   = !hasStr;
        btnSendToEncoder.disabled = !hasStr;

        const canSave = Boolean(info && info.isEmv && info.has6304);
        btnSaveGateway.disabled = !canSave;
        saveQrisInput.value     = canSave ? clean : '';
    }

    function tryJsQrOnCanvas(canvas) {
        if (typeof window.jsQR !== 'function') return null;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const res = window.jsQR(imgData.data, imgData.width, imgData.height, {
            inversionAttempts: 'attemptBoth',
        });
        return res && res.data ? res.data : null;
    }

    function makeCanvasFromImage(img, maxDim, cropRect, binarize) {
        const sx = cropRect ? cropRect.x : 0;
        const sy = cropRect ? cropRect.y : 0;
        const sw = cropRect ? cropRect.w : img.naturalWidth;
        const sh = cropRect ? cropRect.h : img.naturalHeight;

        const scale = Math.min(1, maxDim / Math.max(sw, sh));
        const cw = Math.max(1, Math.round(sw * scale));
        const ch = Math.max(1, Math.round(sh * scale));

        const c = document.createElement('canvas');
        c.width  = cw;
        c.height = ch;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);

        if (binarize) {
            const id = ctx.getImageData(0, 0, cw, ch);
            const d  = id.data;
            let sum  = 0;
            for (let i = 0; i < d.length; i += 4) {
                sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            }
            const avg = sum / (d.length / 4);
            const thr = Math.min(200, Math.max(85, avg * 0.88));
            for (let i = 0; i < d.length; i += 4) {
                const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                const v = gray < thr ? 0 : 255;
                d[i] = d[i + 1] = d[i + 2] = v;
                d[i + 3] = 255;
            }
            ctx.putImageData(id, 0, 0);
        }
        return c;
    }

    async function decodeQrImage(img) {
        // Pass 0: Native BarcodeDetector jika tersedia di browser
        if ('BarcodeDetector' in window) {
            try {
                const det = new window.BarcodeDetector({ formats: ['qr_code'] });
                const found = await det.detect(img);
                if (Array.isArray(found) && found.length > 0 && found[0].rawValue) {
                    return found[0].rawValue;
                }
            } catch {
                // lanjut ke jsQR
            }
        }

        const w = img.naturalWidth;
        const h = img.naturalHeight;

        const passes = [
            { maxDim: 1400, crop: null, bin: false },
            { maxDim: 800,  crop: null, bin: false },
            { maxDim: 1200, crop: null, bin: true  },
            // Crop tengah (umum pada poster standee QRIS berbentuk vertikal)
            { maxDim: 1000, crop: { x: w * 0.1, y: h * 0.18, w: w * 0.8, h: h * 0.68 }, bin: false },
            { maxDim: 1000, crop: { x: w * 0.1, y: h * 0.18, w: w * 0.8, h: h * 0.68 }, bin: true  },
            { maxDim: 1000, crop: { x: w * 0.15, y: h * 0.25, w: w * 0.7, h: h * 0.6 }, bin: false },
        ];

        for (const p of passes) {
            const canvas = makeCanvasFromImage(img, p.maxDim, p.crop, p.bin);
            const data = tryJsQrOnCanvas(canvas);
            if (data) return data;
        }
        return null;
    }

    function handleImageFile(file) {
        if (!file || !file.type.startsWith('image/')) {
            setDecodeStatus('err', 'File yang dipilih bukan gambar (PNG/JPG/WEBP).');
            return;
        }

        const reader = new FileReader();
        reader.onload = function (ev) {
            const dataUrl = ev.target.result;
            dzPreviewImg.onload = async function () {
                dzEmpty.hidden   = true;
                dzPreview.hidden = false;
                dzFileName.textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
                setDecodeStatus('warn', '⏳ Membaca kode QR dari gambar...');

                const result = await decodeQrImage(dzPreviewImg);
                if (result) {
                    applyDecodedResult(result);
                    const info = parseQrisInfo(result);
                    if (info && info.isEmv && info.crcValid) {
                        setDecodeStatus('ok', `✅ QRIS berhasil diterjemahkan (${info.merchant} · CRC Valid).`);
                    } else if (info && info.isEmv) {
                        setDecodeStatus('warn', '⚠️ QRIS terbaca, namun checksum CRC16 tidak cocok.');
                    } else {
                        setDecodeStatus('ok', '✅ QR Code terbaca (bukan format standar QRIS EMVCo).');
                    }
                } else {
                    applyDecodedResult('');
                    setDecodeStatus('err', '❌ QR Code tidak terdeteksi di gambar ini. Coba potong (crop) lebih dekat ke kotak QR-nya atau gunakan gambar yang lebih jelas.');
                }
            };
            dzPreviewImg.src = dataUrl;
        };
        reader.readAsDataURL(file);
    }

    dropzone?.addEventListener('click', (e) => {
        if (e.target.closest('#btnResetUpload')) return;
        fileInput?.click();
    });
    dropzone?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput?.click();
        }
    });
    fileInput?.addEventListener('change', () => {
        if (fileInput.files && fileInput.files[0]) {
            handleImageFile(fileInput.files[0]);
        }
    });

    ['dragenter', 'dragover'].forEach(evt => {
        dropzone?.addEventListener(evt, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.add('dragover');
        });
    });
    ['dragleave', 'drop'].forEach(evt => {
        dropzone?.addEventListener(evt, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove('dragover');
        });
    });
    dropzone?.addEventListener('drop', (e) => {
        const files = e.dataTransfer?.files;
        if (files && files[0]) {
            handleImageFile(files[0]);
        }
    });

    // Dukungan tempel gambar langsung dari clipboard (Ctrl+V)
    document.addEventListener('paste', (e) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const it of items) {
            if (it.type && it.type.startsWith('image/')) {
                const blob = it.getAsFile();
                if (blob) {
                    handleImageFile(new File([blob], 'clipboard-qris.png', { type: blob.type }));
                    e.preventDefault();
                    break;
                }
            }
        }
    });

    btnResetUpload?.addEventListener('click', (e) => {
        e.stopPropagation();
        fileInput.value  = '';
        dzPreview.hidden = true;
        dzEmpty.hidden   = false;
        decodeStatus.hidden = true;
        applyDecodedResult('');
    });

    btnCopyDecoded?.addEventListener('click', () => {
        if (decodedStringEl.value) copyText(decodedStringEl.value, 'String QRIS disalin!');
    });

    btnSendToEncoder?.addEventListener('click', () => {
        if (!decodedStringEl.value) return;
        encodeInput.value = decodedStringEl.value;
        renderQrOutput();
        encodeInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        toast('String dipindahkan ke panel String → Gambar');
    });

    /* ======================================================================
     * PANEL 2: STRING -> GAMBAR QRIS (LIVE CANVAS RENDER + POSTER + DOWNLOAD)
     * ====================================================================== */
    const encodeInput       = document.getElementById('encodeInput');
    const dynamicAmountEl   = document.getElementById('dynamicAmount');
    const qrStyleEl         = document.getElementById('qrStyle');
    const qrSizeEl          = document.getElementById('qrSize');
    const encodeMetaEl      = document.getElementById('encodeMeta');
    const qrEmptyHint       = document.getElementById('qrEmptyHint');
    const qrOutputCanvas    = document.getElementById('qrOutputCanvas');
    const qrScratch         = document.getElementById('qrScratch');
    const btnDownloadPng    = document.getElementById('btnDownloadPng');
    const btnCopyImg        = document.getElementById('btnCopyImg');
    const btnCopyEncodedStr = document.getElementById('btnCopyEncodedStr');
    const btnClearEncode    = document.getElementById('btnClearEncode');
    const btnLoadSaved      = document.getElementById('btnLoadSaved');

    let lastFinalPayload = '';
    let lastMetaInfo     = null;

    function buildFinalPayload() {
        const raw = (encodeInput?.value || '').trim();
        if (!raw) return '';
        const amt = parseInt(dynamicAmountEl?.value || '0', 10) || 0;
        return amt > 0 ? makeDynamicQris(raw, amt) : raw;
    }

    function drawPosterCanvas(sourceCanvas, payload, info, qrPx, styleMode) {
        const ctx = qrOutputCanvas.getContext('2d');
        if (!ctx) return;

        if (styleMode === 'plain') {
            const pad = Math.round(qrPx * 0.08);
            qrOutputCanvas.width  = qrPx + pad * 2;
            qrOutputCanvas.height = qrPx + pad * 2;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, qrOutputCanvas.width, qrOutputCanvas.height);
            ctx.drawImage(sourceCanvas, pad, pad, qrPx, qrPx);
            return;
        }

        // Mode Poster Kartu QRIS
        const padX      = Math.round(qrPx * 0.11);
        const headerH   = Math.round(qrPx * 0.25);
        const footerH   = info && info.amount > 0 ? Math.round(qrPx * 0.22) : Math.round(qrPx * 0.14);
        const totalW    = qrPx + padX * 2;
        const totalH    = headerH + qrPx + footerH + Math.round(qrPx * 0.08);

        qrOutputCanvas.width  = totalW;
        qrOutputCanvas.height = totalH;

        // Background putih bersih
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, totalW, totalH);

        // Strip atas merah-biru khas QRIS modern
        const barH = Math.max(8, Math.round(qrPx * 0.024));
        const grad = ctx.createLinearGradient(0, 0, totalW, 0);
        grad.addColorStop(0, '#e11d48');
        grad.addColorStop(0.5, '#2563eb');
        grad.addColorStop(1, '#0ea5e9');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, totalW, barH);

        // Label QRIS + Merchant
        const merchant = (info && info.merchant && info.merchant !== '-') ? info.merchant : 'QRIS PAYMENT';
        const subCity  = (info && info.city && info.city !== '-') ? info.city : (info && info.isEmv ? 'EMVCo Standard' : 'QR Code');

        ctx.textAlign = 'center';
        ctx.fillStyle = '#e11d48';
        ctx.font = `900 ${Math.round(qrPx * 0.068)}px system-ui, -apple-system, sans-serif`;
        ctx.fillText('QRIS', totalW / 2, barH + Math.round(qrPx * 0.085));

        ctx.fillStyle = '#0f172a';
        ctx.font = `800 ${Math.round(qrPx * 0.052)}px system-ui, -apple-system, sans-serif`;
        ctx.fillText(merchant.slice(0, 34), totalW / 2, barH + Math.round(qrPx * 0.155));

        ctx.fillStyle = '#64748b';
        ctx.font = `600 ${Math.round(qrPx * 0.036)}px system-ui, -apple-system, sans-serif`;
        ctx.fillText(subCity.slice(0, 40), totalW / 2, barH + Math.round(qrPx * 0.205));

        // Kotak tipis sekitar QR
        const qrX = padX;
        const qrY = headerH;
        const boxPad = Math.round(qrPx * 0.03);
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = 2;
        ctx.strokeRect(qrX - boxPad, qrY - boxPad, qrPx + boxPad * 2, qrPx + boxPad * 2);

        // Gambar QR utama
        ctx.drawImage(sourceCanvas, qrX, qrY, qrPx, qrPx);

        // Footer Nominal / NMID
        let footY = qrY + qrPx + Math.round(qrPx * 0.095);
        if (info && info.amount > 0) {
            ctx.fillStyle = '#16a34a';
            ctx.font = `900 ${Math.round(qrPx * 0.065)}px system-ui, -apple-system, sans-serif`;
            ctx.fillText('Rp ' + info.amount.toLocaleString('id-ID'), totalW / 2, footY);
            footY += Math.round(qrPx * 0.068);
        }

        ctx.fillStyle = '#64748b';
        ctx.font = `600 ${Math.round(qrPx * 0.033)}px system-ui, -apple-system, sans-serif`;
        const footNote = (info && info.nmid)
            ? `NMID: ${info.nmid}`
            : (info && info.isEmv ? 'Scan dengan semua e-Wallet & Mobile Banking' : 'Generated by DOiTWiFi');
        ctx.fillText(footNote, totalW / 2, footY);
    }

    function renderQrOutput() {
        const payload = buildFinalPayload();
        lastFinalPayload = payload;

        if (!payload) {
            qrOutputCanvas.hidden     = true;
            qrEmptyHint.hidden        = false;
            encodeMetaEl.hidden       = true;
            btnDownloadPng.disabled   = true;
            btnCopyImg.disabled       = true;
            btnCopyEncodedStr.disabled = true;
            return;
        }

        const info = parseQrisInfo(payload);
        lastMetaInfo = info;
        renderMetaGrid(encodeMetaEl, info);

        if (typeof window.QRCode !== 'function') {
            return;
        }

        const qrPx = Math.max(240, Math.min(800, parseInt(qrSizeEl?.value || '440', 10) || 440));
        const styleMode = qrStyleEl?.value || 'poster';

        qrScratch.innerHTML = '';
        try {
            new window.QRCode(qrScratch, {
                text: payload,
                width: qrPx,
                height: qrPx,
                colorDark: '#000000',
                colorLight: '#ffffff',
                correctLevel: window.QRCode.CorrectLevel.M,
            });
        } catch (err) {
            qrOutputCanvas.hidden = true;
            qrEmptyHint.hidden    = false;
            toast('String terlalu panjang untuk dibuat QR Code', 'error');
            return;
        }

        // QRCode.js menghasilkan <canvas> (atau fallback <img>) di dalam qrScratch
        const finishDraw = () => {
            const c = qrScratch.querySelector('canvas');
            const im = qrScratch.querySelector('img');
            if (c) {
                drawPosterCanvas(c, payload, info, qrPx, styleMode);
                qrOutputCanvas.hidden      = false;
                qrEmptyHint.hidden         = true;
                btnDownloadPng.disabled    = false;
                btnCopyImg.disabled        = !(navigator.clipboard && window.ClipboardItem);
                btnCopyEncodedStr.disabled = false;
            } else if (im && im.complete) {
                drawPosterCanvas(im, payload, info, qrPx, styleMode);
                qrOutputCanvas.hidden      = false;
                qrEmptyHint.hidden         = true;
                btnDownloadPng.disabled    = false;
                btnCopyImg.disabled        = !(navigator.clipboard && window.ClipboardItem);
                btnCopyEncodedStr.disabled = false;
            }
        };
        setTimeout(finishDraw, 25);
    }

    let renderTimer = null;
    function scheduleRender() {
        clearTimeout(renderTimer);
        renderTimer = setTimeout(renderQrOutput, 120);
    }

    encodeInput?.addEventListener('input', scheduleRender);
    dynamicAmountEl?.addEventListener('input', scheduleRender);
    qrStyleEl?.addEventListener('change', renderQrOutput);
    qrSizeEl?.addEventListener('change', renderQrOutput);

    document.querySelectorAll('[data-amt]').forEach(btn => {
        btn.addEventListener('click', () => {
            const val = parseInt(btn.dataset.amt || '0', 10) || 0;
            dynamicAmountEl.value = val > 0 ? String(val) : '';
            renderQrOutput();
        });
    });

    btnClearEncode?.addEventListener('click', () => {
        encodeInput.value     = '';
        dynamicAmountEl.value = '';
        renderQrOutput();
    });

    btnLoadSaved?.addEventListener('click', () => {
        const saved = (window.QRIS_TOOL_CFG && window.QRIS_TOOL_CFG.savedQris) || '';
        if (!saved) return;
        encodeInput.value     = saved;
        dynamicAmountEl.value = '';
        renderQrOutput();
        toast('QRIS tersimpan dimuat!');
    });

    btnCopyEncodedStr?.addEventListener('click', () => {
        if (lastFinalPayload) copyText(lastFinalPayload, 'String QRIS hasil disalin!');
    });

    btnDownloadPng?.addEventListener('click', () => {
        if (!lastFinalPayload || qrOutputCanvas.hidden) return;
        const merch = (lastMetaInfo && lastMetaInfo.merchant && lastMetaInfo.merchant !== '-')
            ? lastMetaInfo.merchant.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')
            : 'QRIS';
        const suffix = (lastMetaInfo && lastMetaInfo.amount > 0) ? ('Rp' + lastMetaInfo.amount) : 'Statis';
        const link = document.createElement('a');
        link.download = `QRIS_${merch}_${suffix}.png`;
        link.href = qrOutputCanvas.toDataURL('image/png');
        link.click();
        toast('Gambar QRIS PNG diunduh!');
    });

    btnCopyImg?.addEventListener('click', async () => {
        if (qrOutputCanvas.hidden) return;
        try {
            const blob = await new Promise(resolve => qrOutputCanvas.toBlob(resolve, 'image/png'));
            if (!blob) throw new Error('no blob');
            await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
            toast('Gambar QRIS disalin ke clipboard!');
        } catch {
            toast('Browser tidak mendukung salin gambar langsung, gunakan Unduh PNG.', 'info');
        }
    });

    // Render awal jika ada QRIS tersimpan dari app_settings
    window.addEventListener('load', () => {
        if ((encodeInput?.value || '').trim() !== '') {
            renderQrOutput();
        }
    });
})();
