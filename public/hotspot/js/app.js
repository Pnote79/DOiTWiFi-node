"use strict";

const HS_CFG = (typeof window !== "undefined" && window.HOTSPOT_CONFIG && typeof window.HOTSPOT_CONFIG === "object")
    ? window.HOTSPOT_CONFIG
    : {};

const API_ENDPOINT = (function () {
    const raw = HS_CFG.apiEndpoint ? String(HS_CFG.apiEndpoint).trim() : "";
    if (raw !== "" && raw.indexOf("{{") === -1) {
        return raw;
    }
    try {
        if (window.location && /^https?:$/i.test(window.location.protocol)) {
            const sp = new URLSearchParams(window.location.search || "");
            const r = sp.get("r") || sp.get("router") || "";
            const base = window.location.origin + "/shop/api.php";
            return r ? (base + "?r=" + encodeURIComponent(r)) : base;
        }
    } catch (_) {}
    return "/shop/api.php";
})();

const HS_BRAND_NAME = (function () {
    const raw = HS_CFG.brandName ? String(HS_CFG.brandName).trim() : "";
    return (raw !== "" && raw.indexOf("{{") === -1) ? raw : "DOiTWiFi";
})();

function buildApiUrl(queryString) {
    const sep = API_ENDPOINT.indexOf("?") >= 0 ? "&" : "?";
    return API_ENDPOINT + sep + queryString;
}

let selectedPackage = null;
let checkStatusInterval = null;

function getElement(id) {
    return document.getElementById(id);
}

function formatRupiah(value) {
    const amount = Number(value);

    if (!Number.isFinite(amount)) {
        return "Rp 0";
    }

    return "Rp " + amount.toLocaleString("id-ID");
}

async function parseResponse(response) {
    const text = await response.text();
    let data;

    try {
        data = JSON.parse(text);
    } catch {
        throw new Error(
            "Respons API bukan JSON: " + (text || "(kosong)").slice(0, 250)
        );
    }

    if (!response.ok) {
        throw new Error(data.message || "HTTP " + response.status);
    }

    return data;
}

/**
 * Menyamakan password dengan username voucher.
 */
function voucher() {
    const username = getElement("username");
    const password = getElement("password");

    if (username && password) {
        password.type = "hidden";
        password.value = username.value;

        if (!username.dataset.voucherSyncBound) {
            username.addEventListener("input", function () {
                password.value = username.value;
            });

            username.dataset.voucherSyncBound = "true";
        }
    }

    const infoAtas = getElement("Info-atas");
    const infoBawah1 = getElement("Info-bawah1");
    const infoBawah2 = getElement("Info-bawah2");

    if (infoAtas) {
        infoAtas.textContent = "Masukkan Kode Voucher";
    }

    if (infoBawah1) {
        infoBawah1.style.display = "block";
    }

    if (infoBawah2) {
        infoBawah2.style.display = "none";
    }
}

/**
 * Dipanggil oleh onsubmit="return kodevoucher();" di form login.
 */
function kodevoucher() {
    const form = document.forms.login;

    if (!form) {
        return false;
    }

    const username = form.elements.namedItem("username");
    const password = form.elements.namedItem("password");

    if (!username || !password) {
        return false;
    }

    const code = username.value.trim();

    if (!code) {
        username.focus();
        return false;
    }

    username.value = code;
    password.value = code;

    const rawAct = (form.getAttribute("action") || "").trim();
    if (!rawAct || rawAct === "#" || rawAct.indexOf("$(link-login-only)") !== -1) {
        const params = new URLSearchParams(window.location.search || "");
        const qUrl = params.get("login_url") || params.get("link_login") || params.get("link-login-only") || "";
        if (qUrl) {
            form.action = qUrl;
        } else {
            const mtDns = HS_CFG.mtDns && String(HS_CFG.mtDns).indexOf("{{") === -1
                ? String(HS_CFG.mtDns).trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "")
                : "hotspot.local";
            form.action = "http://" + mtDns + "/login";
        }
    }

    return true;
}

function paketIcon(paket) {
    if (paket.icon) {
        return String(paket.icon);
    }

    const name = String(paket.name || "").toLowerCase();
    const amount = Number(paket.amount || 0);

    if (/harian|1\s?hari|24\s?jam|day/i.test(name)) return "⏱️";
    if (/mingguan|6\s?hari|week/i.test(name)) return "📶";
    if (/hemat|13\s?hari/i.test(name)) return "🔥";
    if (/30\s?hari|bulan|monthly/i.test(name)) return "👑";
    if (amount >= 200000) return "💎";
    if (amount >= 150000) return "🚀";
    if (amount >= 100000) return "⚡";

    return "🎫";
}

function paketBadge(paket, index, total) {
    if (paket.badge) {
        return String(paket.badge);
    }

    if (total >= 3 && index === 1) return "Populer";
    if (Number(paket.amount || 0) >= 200000) return "Premium";
    if (total >= 3 && index === total - 1) return "Terbaik";

    return "";
}

function badgeClassName(label) {
    const normalized = String(label).toLowerCase();

    if (normalized.includes("populer")) return "badge-populer";
    if (normalized.includes("premium")) return "badge-premium";
    if (normalized.includes("terbaik")) return "badge-terbaik";
    if (normalized.includes("hemat")) return "badge-hemat";

    return "badge-default";
}

function showPackageError(message) {
    const grid = getElement("paket-grid");

    if (!grid) return;

    const error = document.createElement("p");
    error.className = "paket-loading";
    error.textContent = message;
    grid.replaceChildren(error);
}

function renderPaket(paketList) {
    const grid = getElement("paket-grid");

    if (!grid) return;

    grid.replaceChildren();

    if (!Array.isArray(paketList) || paketList.length === 0) {
        showPackageError("Belum ada paket yang tersedia.");
        return;
    }

    paketList.forEach(function (paket, index) {
        const card = document.createElement("article");
        card.className = "paket-card";

        const badgeText = paketBadge(paket, index, paketList.length);

        if (badgeText) {
            const badge = document.createElement("span");
            badge.className = "paket-badge " + badgeClassName(badgeText);
            badge.textContent = badgeText;
            card.appendChild(badge);

            const normalizedBadge = badgeText.toLowerCase();

            if (normalizedBadge.includes("populer")) {
                card.classList.add("populer");
            } else if (normalizedBadge.includes("terbaik")) {
                card.classList.add("terbaik");
            }
        }

        const icon = document.createElement("div");
        icon.className = "paket-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = paketIcon(paket);

        const title = document.createElement("h3");
        title.className = "paket-title";
        title.textContent = paket.name || "Paket Voucher";

        card.append(icon, title);

        const masaAktifText =
            paket.masa_aktif ||
            paket.masaAktif ||
            paket.duration ||
            paket.validity ||
            "";

        if (masaAktifText) {
            const masaAktif = document.createElement("div");
            masaAktif.className = "paket-masa-aktif";
            masaAktif.textContent = "Masa aktif: " + masaAktifText;
            card.appendChild(masaAktif);
        }

        const price = document.createElement("p");
        price.className = "paket-harga";
        price.textContent = formatRupiah(paket.amount);

        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn-buy";
        button.textContent = "🛒 Beli Paket";
        button.addEventListener("click", function () {
            openBuyModal(paket);
        });

        card.append(price, button);
        grid.appendChild(card);
    });
}

async function loadPaket() {
    const grid = getElement("paket-grid");

    if (!grid) return;

    try {
        const response = await fetch(
            buildApiUrl("action=get_paket&jenis=hotspot"),
            {
                method: "GET",
                headers: {
                    Accept: "application/json"
                }
            }
        );

        const data = await parseResponse(response);

        if (!Array.isArray(data)) {
            throw new Error(
                (data && data.message) || "Format daftar paket tidak valid."
            );
        }

        renderPaket(data);
    } catch (error) {
        console.error("Gagal memuat paket:", error);
        showPackageError("Paket gagal dimuat. Silakan muat ulang halaman.");
    }
}

function openBuyModal(paket) {
    if (!paket) return;

    selectedPackage = paket;

    const modal = getElement("modalBuy");
    const selectedPackageText = getElement("selectedPackage");
    const buyerForm = getElement("buyerForm");
    const qrisContainer = getElement("qrisContainer");
    const errorBox = getElement("buyError");
    const qrWrapper = getElement("qrImageWrapper");

    if (!modal) {
        console.error("Elemen modalBuy tidak ditemukan.");
        return;
    }

    if (selectedPackageText) {
        selectedPackageText.textContent =
            (paket.name || "Paket Voucher") +
            " — " +
            formatRupiah(paket.amount);
    }

    if (buyerForm) buyerForm.style.display = "block";
    if (qrisContainer) qrisContainer.style.display = "none";

    if (errorBox) {
        errorBox.style.display = "none";
        errorBox.textContent = "";
    }

    if (qrWrapper) {
        qrWrapper.replaceChildren();
    }

    const status = getElement("payStatus");

    if (status) {
        status.textContent = "Menunggu pembayaran...";
        status.style.background = "";
        status.style.color = "";
    }

    const button = getElement("confirmBuy");

    if (button) {
        button.disabled = false;
        button.textContent = "Lanjutkan Pembayaran";
    }

    modal.classList.add("active");
    modal.setAttribute("aria-hidden", "false");
}

function closeBuyModal() {
    const modal = getElement("modalBuy");

    if (modal) {
        modal.classList.remove("active");
        modal.setAttribute("aria-hidden", "true");
    }

    if (checkStatusInterval) {
        clearInterval(checkStatusInterval);
        checkStatusInterval = null;
    }
}

function showBuyError(message) {
    const errorBox = getElement("buyError");

    if (!errorBox) {
        console.error(message);
        return;
    }

    errorBox.textContent = message;
    errorBox.style.display = "block";
}

async function copyVoucherLogin(code, button) {
    const loginText = `Kode Voucher: ${code}`;
    const originalText = button.textContent;

    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(loginText);
        } else {
            const textarea = document.createElement("textarea");
            textarea.value = loginText;
            textarea.style.position = "fixed";
            textarea.style.left = "-9999px";
            textarea.setAttribute("readonly", "");
            document.body.appendChild(textarea);
            textarea.select();

            const copied = document.execCommand("copy");
            textarea.remove();

            if (!copied) {
                throw new Error("Browser tidak dapat menyalin teks.");
            }
        }

        button.textContent = "Tersalin!";
    } catch (error) {
        console.error("Gagal menyalin voucher:", error);
        button.textContent = "Gagal menyalin";
    }

    setTimeout(function () {
        button.textContent = originalText;
    }, 2000);
}

function downloadVoucher(code) {
    const text = [
        HS_BRAND_NAME + " - Voucher WiFi",
        "========================",
        `Kode Voucher: ${code}`,
        "",
        "Untuk login, masukkan kode voucher pada halaman login hotspot."
    ].join("\n");

    const blob = new Blob([text], {
        type: "text/plain;charset=utf-8"
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const safeCode = String(code).replace(/[^a-z0-9_-]/gi, "_");

    link.href = url;
    link.download = `voucher-${safeCode || "wifi"}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(function () {
        URL.revokeObjectURL(url);
    }, 1000);
}

let autoLoginTimer = null;
let countdownInterval = null;

function showVoucherPopup(code) {
    const popup = getElement("voucherPopup");
    const codeElement = getElement("voucherPopupCode");

    if (!popup || !codeElement) {
        console.error("Elemen pop-up voucher tidak ditemukan.");
        return;
    }

    codeElement.textContent = code;
    popup.classList.add("active");
    popup.setAttribute("aria-hidden", "false");

    // Bersihkan timer atau interval sebelumnya jika ada.
    if (autoLoginTimer) {
        clearTimeout(autoLoginTimer);
        autoLoginTimer = null;
    }
    if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
    }

    let timeLeft = 10;
    const countdownEl = getElement("countdownText");

    if (countdownEl) {
        countdownEl.textContent = `Auto-login dalam ${timeLeft} detik...`;
    }

    // Interval hitung mundur per 1 detik
    countdownInterval = setInterval(function () {
        timeLeft--;
        if (countdownEl) {
            countdownEl.textContent = timeLeft > 0 ? `Auto-login dalam ${timeLeft} detik...` : "Sedang login...";
        }
        if (timeLeft <= 0) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
    }, 1000);

    // Login otomatis setelah 10 detik.
    autoLoginTimer = setTimeout(function () {
        autoLoginTimer = null;
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        autoLogin(code);
    }, 10000);
}

function closeVoucherPopup() {
    const popup = getElement("voucherPopup");

    if (popup) {
        popup.classList.remove("active");
        popup.setAttribute("aria-hidden", "true");
    }

    // Hentikan timer dan hitung mundur jika pop-up ditutup secara manual.
    if (autoLoginTimer) {
        clearTimeout(autoLoginTimer);
        autoLoginTimer = null;
    }
    if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
    }
}

async function submitPurchase(event) {
    if (event) {
        event.preventDefault();
    }

    if (!selectedPackage || !selectedPackage.id) {
        showBuyError("Paket belum dipilih atau ID paket tidak tersedia.");
        return;
    }

    const nameInput = getElement("buyerName");
    const phoneInput = getElement("buyerPhone");

    if (!nameInput || !phoneInput) {
        showBuyError("Form nama atau nomor WhatsApp tidak ditemukan.");
        return;
    }

    const nama = nameInput.value.trim();
    const normalizedPhone = phoneInput.value
        .trim()
        .replace(/[\s\-()]/g, "");

    if (nama.length < 2) {
        showBuyError("Nama wajib diisi, minimal 2 karakter.");
        nameInput.focus();
        return;
    }

    if (!/^\+?[0-9]{8,15}$/.test(normalizedPhone)) {
        showBuyError("Masukkan nomor WhatsApp yang valid.");
        phoneInput.focus();
        return;
    }

    const button = getElement("confirmBuy");

    if (button) {
        button.disabled = true;
        button.textContent = "Memproses...";
    }

    const errorBox = getElement("buyError");
    if (errorBox) errorBox.style.display = "none";

    try {
        const response = await fetch(buildApiUrl("action=buy"), {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json"
            },
            body: JSON.stringify({
                nama: nama,
                wa: normalizedPhone,
                paket: selectedPackage.id
            })
        });

        const data = await parseResponse(response);

        if (data.ok !== true) {
            throw new Error(data.message || "API gagal membuat pembayaran.");
        }

        const buyerForm = getElement("buyerForm");
        const qrisContainer = getElement("qrisContainer");
        const status = getElement("payStatus");
        const total = getElement("payTotal");
        const qrWrapper = getElement("qrImageWrapper");

        if (buyerForm) buyerForm.style.display = "none";
        if (qrisContainer) qrisContainer.style.display = "block";

        if (status) {
            status.textContent = "Menunggu pembayaran...";
        }

        if (total) {
            total.textContent = "Total: " + formatRupiah(data.total);
        }

        if (!qrWrapper) {
            throw new Error("Elemen QRIS tidak ditemukan.");
        }

        qrWrapper.replaceChildren();

        const img = document.createElement("img");
        img.alt = "QRIS pembayaran";
        img.width = 250;
        img.height = 250;

        if (data.qr_image) {
            img.src = data.qr_image;
        } else if (data.qr_string) {
            img.src =
                "https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=" +
                encodeURIComponent(data.qr_string);
        } else {
            throw new Error("Respons API tidak menyertakan QRIS.");
        }

        img.onerror = function () {
            showBuyError("Gambar QRIS gagal dimuat. Silakan coba kembali.");
        };

        qrWrapper.appendChild(img);

        if (data.order_id) {
            startCheckingStatus(data.order_id);
        } else {
            showBuyError(
                "Order berhasil dibuat, tetapi order_id tidak tersedia."
            );
        }
    } catch (error) {
        console.error("Pembelian gagal:", error);
        showBuyError("Pembelian gagal: " + error.message);
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = "Lanjutkan Pembayaran";
        }
    }
}

function startCheckingStatus(orderId) {
    if (checkStatusInterval) {
        clearInterval(checkStatusInterval);
    }

    checkStatusInterval = setInterval(async function () {
        try {
            const url = buildApiUrl(
                "action=status&order_id=" + encodeURIComponent(orderId)
            );

            const response = await fetch(url, {
                method: "GET",
                headers: {
                    Accept: "application/json"
                }
            });

            const data = await parseResponse(response);

            if (data.status === "paid" || data.paid === true) {
                clearInterval(checkStatusInterval);
                checkStatusInterval = null;

                const voucherCode = String(data.voucher || "").trim();

                if (voucherCode) {
                    // Langsung tutup modal & hilangkan gambar QRIS begitu pembayaran lunas
                    const qrWrapper = getElement("qrImageWrapper");
                    const qrisContainer = getElement("qrisContainer");
                    if (qrWrapper) qrWrapper.replaceChildren();
                    if (qrisContainer) qrisContainer.style.display = "none";
                    closeBuyModal();
                    showVoucherPopup(voucherCode);
                } else {
                    const status = getElement("payStatus");
                    if (status) {
                        status.textContent = "LUNAS!";
                        status.style.background = "#dff6e6";
                        status.style.color = "#14753a";
                    }
                    showBuyError(
                        "Pembayaran lunas, tetapi kode voucher belum tersedia. Hubungi pengelola hotspot."
                    );
                }
            } else if (
                ["expired", "failed", "cancelled"].includes(data.status)
            ) {
                clearInterval(checkStatusInterval);
                checkStatusInterval = null;

                const status = getElement("payStatus");

                if (status) {
                    status.textContent =
                        "Pembayaran " + String(data.status).toLowerCase();
                }
            }
        } catch (error) {
            console.error("Gagal memeriksa status:", error);
        }
    }, 3000);
}

/**
 * Mengisi username dan password lalu mengirim form login MikroTik.
 */
function autoLogin(code) {
    if (autoLoginTimer) {
        clearTimeout(autoLoginTimer);
        autoLoginTimer = null;
    }
    if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
    }

    const voucherCode = String(code || "").trim();
    if (!voucherCode) {
        showBuyError("Kode voucher kosong.");
        return;
    }

    closeVoucherPopup();
    closeBuyModal();

    // Jika form CHAP MikroTik aktif (sendin + doChapLogin + hexMD5), gunakan login CHAP
    const hotspotForm = document.forms.login;
    if (hotspotForm) {
        const uEl = hotspotForm.elements.namedItem("username");
        const pEl = hotspotForm.elements.namedItem("password");
        if (uEl && pEl) {
            uEl.value = voucherCode;
            pEl.value = voucherCode;
            if (typeof window.doChapLogin === "function" && typeof window.hexMD5 === "function" && document.forms.sendin) {
                const sAct = document.forms.sendin.getAttribute("action") || "";
                if (sAct && sAct.indexOf("$(link-login-only)") === -1) {
                    window.doChapLogin();
                    return;
                }
            }
        }
    }

    // Ambil parameter login_url dari URL browser atau action form hotspot / MT_DNS
    const params = new URLSearchParams(window.location.search);
    let loginUrl = params.get("login_url") || params.get("link_login") || params.get("link-login-only") || "";

    if (!loginUrl) {
        const rawAct = hotspotForm ? (hotspotForm.getAttribute("action") || "").trim() : "";
        if (rawAct && rawAct !== "#" && rawAct.indexOf("$(link-login-only)") === -1) {
            loginUrl = rawAct;
        } else {
            const mtDns = HS_CFG.mtDns && String(HS_CFG.mtDns).indexOf("{{") === -1
                ? String(HS_CFG.mtDns).trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "")
                : "hotspot.local";
            loginUrl = "http://" + mtDns + "/login";
        }
    }

    let targetUrl;
    try {
        targetUrl = new URL(loginUrl, window.location.href);
    } catch (error) {
        showBuyError("URL login hotspot tidak valid.");
        console.error(error);
        return;
    }

    const form = document.createElement("form");
    form.method = "post";
    form.action = targetUrl.href;

    const fields = {
        username: voucherCode,
        password: voucherCode,
        dst: params.get("dst") || "",
        popup: "false"
    };

    Object.entries(fields).forEach(([name, value]) => {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.appendChild(input);
    });

    document.body.appendChild(form);
    form.submit();
}

function doLogin() {
    if (typeof window.doChapLogin === "function") {
        return kodevoucher() && window.doChapLogin();
    }
    return kodevoucher();
}

function initializePage() {
    voucher();

    document.title = "Login Hotspot - " + (HS_BRAND_NAME || window.location.hostname);

    loadPaket();

    const buyerForm = getElement("buyerForm");
    if (buyerForm) {
        buyerForm.addEventListener("submit", submitPurchase);
    }

    const closeBuyButton = getElement("closeBuyButton");
    if (closeBuyButton) {
        closeBuyButton.addEventListener("click", closeBuyModal);
    }

    const modal = getElement("modalBuy");
    if (modal) {
        modal.addEventListener("click", function (event) {
            if (event.target === modal) {
                closeBuyModal();
            }
        });
    }

    const voucherPopup = getElement("voucherPopup");
    if (voucherPopup) {
        voucherPopup.addEventListener("click", function (event) {
            if (event.target === voucherPopup) {
                closeVoucherPopup();
            }
        });
    }

    const closeVoucherButton = getElement("closeVoucherPopup");
    if (closeVoucherButton) {
        closeVoucherButton.addEventListener("click", closeVoucherPopup);
    }

    const copyButton = getElement("copyVoucherButton");
    if (copyButton) {
        copyButton.addEventListener("click", function () {
            const code = getElement("voucherPopupCode")?.textContent.trim();
            if (code) copyVoucherLogin(code, copyButton);
        });
    }

    const downloadButton = getElement("downloadVoucherButton");
    if (downloadButton) {
        downloadButton.addEventListener("click", function () {
            const code = getElement("voucherPopupCode")?.textContent.trim();
            if (code) downloadVoucher(code);
        });
    }

    const loginButton = getElement("loginVoucherButton");
    if (loginButton) {
        loginButton.addEventListener("click", function () {
            const code = getElement("voucherPopupCode")?.textContent.trim();
            if (code) autoLogin(code);
        });
    }

    document.addEventListener("keydown", function (event) {
        if (event.key === "Escape") {
            closeBuyModal();
            closeVoucherPopup();
        }
    });
}

document.addEventListener("DOMContentLoaded", initializePage);

// Fungsi yang dipanggil langsung dari atribut HTML.
window.voucher = voucher;
window.kodevoucher = kodevoucher;
window.openBuyModal = openBuyModal;
window.closeBuyModal = closeBuyModal;
window.closeVoucherPopup = closeVoucherPopup;
window.submitPurchase = submitPurchase;
window.autoLogin = autoLogin;
window.doLogin = doLogin;