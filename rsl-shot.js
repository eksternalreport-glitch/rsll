'use strict';

// ============================================================
// Screenshot halaman RSL (DataPilot) lalu kirim ke Telegram.
//
// Alur:
//   1. buka halaman RSL,
//   2. login CAS (#username / #password / #loginButton) bila diminta,
//   3. isi query (tiket / hostname) dan submit,
//   4. tunggu tabel hasil muncul,
//   5. screenshot elemen hasil (fallback: full page),
//   6. kirim ke Telegram lewat sendPhoto (fallback: sendDocument).
//
// Env wajib:
//   RSL_USER, RSL_PASS, RSL_QUERY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
// Env opsional:
//   RSL_URL   (default halaman RSL Query tenant 1057)
//   RSL_QUERY_TYPE = ticket | hostname | order
//   CAPTURE_MODE   = page (default) | full | sides | slices | both
//   CAPTURE_SLICE_PX = tinggi potongan gambar saat mode slices (default 1300)
//   REPLY_TO_MESSAGE_ID = ID pesan induk; foto dikirim sebagai reply (opsional)
// ============================================================

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const RSL_URL = process.env.RSL_URL || (
  'https://1057-sg.teleows.com/adc-static/static/procodeComp/1057/' +
  'rslquery/rslquery/rsl_query/latest/dist/index.html'
);

const QUERY = String(process.env.RSL_QUERY || '').trim();
const QUERY_TYPE = String(process.env.RSL_QUERY_TYPE || '').trim().toLowerCase();
const CAPTURE_MODE = String(process.env.CAPTURE_MODE || 'page').trim().toLowerCase();
const SLICE_PX = Math.max(600, Number(process.env.CAPTURE_SLICE_PX || 1300) || 1300);
const REPLY_TO = Math.max(0, Number(process.env.REPLY_TO_MESSAGE_ID || 0) || 0);
const ART = path.join(process.cwd(), 'artifacts');

// Pantau balasan API RSL (rslquery_*) selama halaman berjalan. Kalau OWS
// membalas 5xx terus-menerus, worker berhenti lebih cepat dengan pesan jelas
// daripada menunggu 5 menit lalu "hasil tidak muncul".
const apiState = { lastError: null, first5xxAt: 0 };

function noteApiResponse(res) {
  try {
    const url = String((res && res.url && res.url()) || '');
    if (!/rslquery/i.test(url)) return;
    const status = Number((res && res.status && res.status()) || 0);
    if (status >= 400) {
      const m = url.match(/rslquery\/rslquery\/([A-Za-z0-9_]+)/);
      const svc = m ? m[1] : url.split('?')[0].split('/').slice(-1)[0].slice(0, 60);
      apiState.lastError = { status: status, service: svc, at: Date.now() };
      if (status >= 500 && !apiState.first5xxAt) apiState.first5xxAt = Date.now();
      log('API RSL ' + svc + ' -> HTTP ' + status);
    } else if (status >= 200 && status < 300) {
      // Ada respons sukses lagi -> rangkaian 5xx sebelumnya sudah pulih.
      apiState.first5xxAt = 0;
    }
  } catch (e) {}
}

// Cari pesan error yang tampil di halaman (toast/alert/modal) atau teks error
// standar di body. Mengembalikan string pesan atau '' bila tidak ada.
function detectPageError(info) {
  const alertErrRe = /(error|gagal|internal server error|server error|bad gateway|service unavailable|gateway timeout|request failed|failed to fetch|network error|status code\s*5\d\d|http\s*5\d\d|terjadi kesalahan|tidak dapat terhubung)/i;
  const alerts = (info && info.alerts) || [];
  for (let i = 0; i < alerts.length; i++) {
    if (alertErrRe.test(alerts[i])) {
      return String(alerts[i]).replace(/\s+/g, ' ').slice(0, 180);
    }
  }
  const body = String((info && info.body) || '');
  const bodyRe = /(Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Request failed with status code\s*\d+|Failed to fetch|Network Error|ERR_CONNECTION_\w+|ERR_FAILED)/i;
  if (bodyRe.test(body)) {
    const lines = body.split(/\n+/).map(function (x) { return x.replace(/\s+/g, ' ').trim(); }).filter(Boolean);
    const hit = lines.find(function (l) { return bodyRe.test(l); });
    return String(hit || bodyRe.exec(body)[0]).slice(0, 180);
  }
  return '';
}

const T0 = Date.now();
function secs() {
  return ((Date.now() - T0) / 1000).toFixed(1) + 's';
}

function log() {
  const args = Array.prototype.slice.call(arguments);
  console.log('[' + new Date().toISOString() + ' +' + secs() + ']', args.join(' '));
}

function env(name) {
  const v = String(process.env[name] || '').trim();
  if (!v) throw new Error('Env ' + name + ' belum diisi.');
  return v;
}

function ensureArt() {
  fs.mkdirSync(ART, { recursive: true });
}

async function saveDebug(page, tag) {
  if (!page) return;
  ensureArt();
  try {
    fs.writeFileSync(path.join(ART, tag + '.html'), await page.content());
  } catch (e) {}
  try {
    await page.screenshot({ path: path.join(ART, tag + '-full.png'), fullPage: true });
  } catch (e) {}
  try {
    const info = await page.evaluate(function () {
      function vis(el) {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      }
      const inputs = Array.prototype.slice.call(document.querySelectorAll('input'))
        .filter(vis).map(function (el) {
          return { id: el.id, name: el.name, type: el.type, placeholder: el.placeholder };
        });
      const buttons = Array.prototype.slice.call(document.querySelectorAll('button, input[type="submit"], [role="button"]'))
        .filter(vis).map(function (el) {
          return { tag: el.tagName, text: (el.innerText || el.value || '').trim().slice(0, 80) };
        });
      const selects = Array.prototype.slice.call(document.querySelectorAll('select'))
        .filter(vis).map(function (el) {
          return {
            id: el.id,
            options: Array.prototype.slice.call(el.options).map(function (o) { return o.text; })
          };
        });
      return { url: location.href, title: document.title, inputs: inputs, buttons: buttons, selects: selects };
    });
    fs.writeFileSync(path.join(ART, tag + '-fields.json'), JSON.stringify(info, null, 2));
  } catch (e) {}
  log('Debug disimpan di artifacts/' + tag + '.*');
}

// CAS tenant 1057 menampilkan halaman perantara "Expiration Notification"
// (form POST dengan _eventId=approve + tombol Next) sebelum redirect ke SPA.
// Tanpa submit form ini, login tidak pernah tuntas.
async function handleCasIntermediates(page) {
  for (let step = 0; step < 3; step++) {
    const approveForm = page.locator('form:has(input[name="_eventId"][value="approve"])').first();
    const count = await approveForm.count().catch(function () { return 0; });
    if (!count) return false;
    const visible = await approveForm.isVisible().catch(function () { return false; });
    if (!visible) return false;

    log('Halaman perantara CAS (Expiration Notification) terdeteksi, klik Next...');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 90000 }).catch(function () { return null; }),
      approveForm.evaluate(function (f) { f.submit(); })
    ]);
    await page.waitForLoadState('domcontentloaded').catch(function () {});
    log('Setelah approve, URL:', page.url());
  }
  const left = await page.locator('form:has(input[name="_eventId"][value="approve"])').count().catch(function () { return 0; });
  if (left) throw new Error('Halaman perantara CAS (Expiration Notification) masih muncul setelah approve.');
  return true;
}

function isRslAppUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (/\/dspcas\//i.test(u.pathname)) return false;
    return /rsl_query|rslquery/i.test(u.pathname);
  } catch (e) {
    return /rsl_query|rslquery/i.test(String(url || '')) && !/\/dspcas\//i.test(String(url || ''));
  }
}

async function loginIfNeeded(page, user, pass) {
  const userInput = page.locator('#username, input[name="username"]').first();
  if (!(await userInput.count())) return false;
  if (!(await userInput.isVisible().catch(function () { return false; }))) return false;

  log('Halaman login CAS terdeteksi.');
  await userInput.fill(user);
  await page.locator('#password, input[name="password"]').first().fill(pass);

  const btn = page.locator('#loginButton, input[type="submit"], button[type="submit"]').first();
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 90000 }).catch(function () { return null; }),
    btn.click()
  ]);
  await page.waitForLoadState('domcontentloaded').catch(function () {});
  log('Setelah login, URL:', page.url());

  // Selesaikan halaman perantara CAS bila ada.
  await handleCasIntermediates(page);

  const still = page.locator('#username, input[name="username"]').first();
  const stillCount = await still.count();
  const stillVisible = stillCount ? await still.isVisible().catch(function () { return false; }) : false;
  if (stillVisible) {
    // Ambil pesan error yang tampil di halaman login supaya penyebabnya kelihatan
    // di log/Telegram (captcha, password salah/kedaluwarsa, akun terkunci, dll).
    let detail = '';
    try {
      detail = await page.evaluate(function () {
        const sel = '.alert, .alert-danger, .error, .errors, .login-error, .form-error, ' +
          '.text-danger, .help-block, .validation-message, [role="alert"], #msg, #error, ' +
          '.notification, .banner, .cas-error, .cmat-card, .pficon-error-circle-o';
        const out = [];
        document.querySelectorAll(sel).forEach(function (el) {
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (t && t.length > 1 && out.indexOf(t) === -1) out.push(t);
        });
        if (out.length) return out.slice(0, 3).join(' | ').slice(0, 400);
        const bodyTxt = (document.body && document.body.innerText) || '';
        const lines = bodyTxt.split(/\n+/).map(function (x) { return x.replace(/\s+/g, ' ').trim(); })
          .filter(function (x) {
            return x.length > 2 && !/^(Sign In|Login|Username|Password|Remember|Forgot|Reset)/i.test(x);
          });
        return lines.slice(0, 6).join(' | ').slice(0, 400);
      });
    } catch (e) {}
    log('Pesan halaman login:', detail || '(kosong)');
    await saveDebug(page, 'login-gagal');
    throw new Error(
      'Login gagal. Cek RSL_USER / RSL_PASS. Bila akun memakai OTP SMS atau captcha, ' +
      'login otomatis dari cloud tidak bisa dipakai.' +
      (detail ? ' Pesan halaman: ' + detail : '')
    );
  }
  return true;
}

// Pilih tipe query (Ticket / Hostname / Order ID).
// Halaman asli memakai tombol tab: HOSTNAME | TROUBLETICKET | ORDER ID.
async function pickQueryType(page, isTicket) {
  const wanted = QUERY_TYPE === 'hostname' ? /^HOSTNAME$/i
    : QUERY_TYPE === 'order' ? /^ORDER\s*ID$/i
      : isTicket ? /^TROUBLE\s*TICKET$/i : /^HOSTNAME$/i;

  const btns = page.locator('button, [role="button"]');
  const bn = await btns.count();
  for (let i = 0; i < bn; i++) {
    const el = btns.nth(i);
    if (!(await el.isVisible().catch(function () { return false; }))) continue;
    const t = ((await el.innerText().catch(function () { return ''; })) || '').trim();
    if (wanted.test(t)) {
      await el.click().catch(function () {});
      log('Tipe query via tombol:', t);
      await page.waitForTimeout(250);
      return true;
    }
  }

  const want = isTicket ? /ticket/i : /host/i;
  const selects = page.locator('select');
  const sn = await selects.count();
  for (let i = 0; i < sn; i++) {
    const sel = selects.nth(i);
    if (!(await sel.isVisible().catch(function () { return false; }))) continue;
    const options = await sel.locator('option').allTextContents().catch(function () { return []; });
    const idx = options.findIndex(function (t) { return want.test(t); });
    if (idx >= 0) {
      await sel.selectOption({ index: idx }).catch(function () {});
      log('Tipe query via select:', options[idx]);
      return true;
    }
  }

  const labels = page.locator('label, .el-radio, .ant-radio-wrapper, [role="radio"], .el-radio-button');
  const ln = await labels.count();
  for (let i = 0; i < ln; i++) {
    const el = labels.nth(i);
    if (!(await el.isVisible().catch(function () { return false; }))) continue;
    const t = (await el.innerText().catch(function () { return ''; })) || '';
    if (want.test(t)) {
      await el.click().catch(function () {});
      log('Tipe query via label:', t.trim().slice(0, 60));
      return true;
    }
  }
  return false;
}

async function findQueryInput(page) {
  const all = page.locator('input[type="text"], input:not([type])');
  const n = await all.count();
  let fallback = null;

  for (let i = 0; i < n; i++) {
    const el = all.nth(i);
    if (!(await el.isVisible().catch(function () { return false; }))) continue;

    const id = (await el.getAttribute('id').catch(function () { return ''; })) || '';
    if (/username|password|captcha|sms|otp/i.test(id)) continue;

    const ph = ((await el.getAttribute('placeholder').catch(function () { return ''; })) || '').toLowerCase();
    const aria = ((await el.getAttribute('aria-label').catch(function () { return ''; })) || '').toLowerCase();
    const hay = ph + ' ' + aria + ' ' + id.toLowerCase();

    if (/ticket|host|input|enter|please|search|query|nomor|kode/.test(hay)) return el;
    if (!fallback) fallback = el;
  }
  return fallback;
}

// Halaman RSL memakai tab HOSTNAME | TROUBLETICKET | ORDER ID lalu tombol GO.
async function submitQuery(page, input) {
  const go = page.getByRole('button', { name: /^GO$/i }).first();
  const hasGo = await go.count().catch(function () { return 0; });
  if (hasGo && await go.isVisible().catch(function () { return false; })) {
    await go.click().catch(function () {});
    log('Tombol GO diklik.');
    return;
  }
  await input.press('Enter').catch(function () {});
  log('Enter ditekan (tombol GO tidak ditemukan).');
}

// ============================================================
// HOSTNAME PAIR — UI BARU: NEAR END / FAR END (vue-multiselect)
// ============================================================
async function multiselectPick(page, inputId, value) {
  const safe = String(value || '').trim();
  if (!safe) throw new Error('Hostname kosong untuk ' + inputId);

  const input = page.locator('#' + inputId).first();
  const wrap = page.locator('.multiselect').filter({ has: page.locator('#' + inputId) }).first();

  // Klik wrapper untuk membuka dropdown (atau fokus ke input).
  try { await wrap.click({ force: true }); }
  catch (eOpen) { await input.click({ force: true }); }
  await page.waitForTimeout(200);

  await input.waitFor({ state: 'attached', timeout: 10000 });
  await input.evaluate(function (el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await input.fill(safe);
  await page.waitForTimeout(700);

  // Cari opsi yang benar-benar cocok dengan hostname. Jangan asal pilih opsi
  // pertama (dulu itu bikin query jalan dengan host yang salah / error).
  const esc = safe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const opt = page.locator('.multiselect__option').filter({ hasText: new RegExp(esc, 'i') }).first();
  let optCount = 0;
  let optVisible = false;
  for (let tries = 0; tries < 16; tries++) {
    optCount = await opt.count().catch(function () { return 0; });
    if (optCount > 0) {
      optVisible = await opt.isVisible().catch(function () { return false; });
      if (optVisible) break;
    }
    await page.waitForTimeout(400);
  }
  if (!optCount || !optVisible) {
    let daftar = '';
    try {
      const all = await page.locator('.multiselect__option').allInnerTexts();
      const clean = (all || []).map(function (x) { return String(x || '').replace(/\s+/g, ' ').trim(); })
        .filter(Boolean).slice(0, 6);
      if (clean.length) daftar = ' Pilihan yang tersedia: ' + clean.join(' | ');
    } catch (eList) {}
    throw new Error('Hostname "' + safe + '" tidak ditemukan di pilihan RSL (' + inputId + ').' + daftar);
  }
  await opt.click();
  const label = await opt.innerText().catch(function () { return safe; });
  log('Dipilih ' + inputId + ':', String(label || safe).trim());
  await page.waitForTimeout(150);
}

async function queryHostnamePair(page, query) {
  // Pisahkan hanya dengan spasi / koma / titik-koma. JANGAN pakai "/" karena
  // hostname gaya OTN mengandung "/" di dalam kurung, mis.
  // 13SUB0026_CIPEUNDEY_TB(03SUB007/060242).
  const parts = String(query || '').trim().split(/[\s,;]+/).filter(function (p) {
    return p && ['-', '\u2013', '<->', '<>', 'vs', '&', '&&'].indexOf(p.toLowerCase()) === -1;
  });
  if (parts.length === 0) throw new Error('Query hostname kosong.');
  if (parts.length < 2) {
    throw new Error('Mode hostname butuh DUA hostname (near end & far end), contoh: HOST-A HOST-B');
  }
  const near = parts[0];
  const far = parts[1];
  log('NEAR END:', near, '| FAR END:', far);

  await multiselectPick(page, 'single-near-end', near);
  await page.waitForTimeout(250);
  await multiselectPick(page, 'single-far-end', far);

  const go = page.getByRole('button', { name: /^GO$/i }).first();
  const hasGo = await go.count().catch(function () { return 0; });
  if (hasGo > 0) {
    await go.click();
    log('Tombol GO diklik.');
  } else {
    await page.locator('button:has-text("GO")').first().click();
    log('Tombol GO (fallback) diklik.');
  }
}

async function waitForResult(page) {
  const started = Date.now();
  let lastAttempt = '';

  // Query RSL bisa lama (Attempt n/30). Tunggu sampai judul laporan muncul.
  while (Date.now() - started < 300000) {
    const h1 = page.locator('h1', { hasText: /Link Hygiene Report/i }).first();
    if (await h1.count().catch(function () { return 0; })) {
      if (await h1.isVisible().catch(function () { return false; })) {
        // Beri waktu komponen selesai render (detail tetap ditunggu waitForDetail).
        await page.waitForTimeout(400);
        log('Laporan RSL muncul setelah', ((Date.now() - started) / 1000).toFixed(1), 'detik.');
        return true;
      }
    }

    const info = await page.evaluate(function () {
      const bodyTxt = (document.body && document.body.innerText) || '';
      const picks = [];
      const sel = '[role="alert"], .el-message, .el-notification, .ant-message, .ant-notification, ' +
        '.toast, .Toastify__toast, .swal2-popup, .modal, .alert, [class*="error"], [class*="Error"]';
      const els = document.querySelectorAll(sel);
      for (let i = 0; i < els.length && picks.length < 6; i++) {
        const el = els[i];
        const r = el.getBoundingClientRect();
        const st = window.getComputedStyle(el);
        if (r.width <= 0 || r.height <= 0 || st.display === 'none' ||
            st.visibility === 'hidden' || st.opacity === '0') continue;
        const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && t.length >= 4 && t.length <= 300 && picks.indexOf(t) === -1) picks.push(t);
      }
      return { body: bodyTxt, alerts: picks };
    }).catch(function () { return { body: '', alerts: [] }; });
    const body = info.body || '';

    // Judul laporan mungkin tidak lagi memakai tag <h1>; anggap hasil sudah
    // muncul bila teks judul + salah satu bagian detail benar-benar ada.
    if (/Link Hygiene Report/i.test(body) &&
        /(Near\s+End|Far\s+End|RSL\s+Information\s+Lane|Active\s+Alarms)/i.test(body)) {
      log('Laporan RSL muncul (terdeteksi dari teks halaman) setelah',
        ((Date.now() - started) / 1000).toFixed(1), 'detik.');
      await page.waitForTimeout(400);
      return true;
    }

    const attempt = /Attempt\s+(\d+)\s*\/\s*(\d+)/i.exec(body);
    if (attempt) {
      const tag = attempt[1] + '/' + attempt[2];
      if (tag !== lastAttempt) {
        lastAttempt = tag;
        log('Masih memuat, attempt', tag);
      }
    }

    if (/ticket\s+not\s+found|no\s+data|data\s+tidak\s+ditemukan|invalid/i.test(body)) {
      throw new Error('Query tidak menemukan data: ' + QUERY);
    }

    // Halaman menampilkan pesan error (mis. Internal Server Error / toast
    // axios 500) -> gagalkan cepat dengan pesan aslinya.
    const pageErr = detectPageError(info);
    if (pageErr) {
      throw new Error('Halaman RSL menampilkan error: ' + pageErr);
    }

    // API RSL membalas 5xx terus-menerus tanpa respons sukses -> gagalkan
    // cepat (45 dtk) daripada menunggu batas 5 menit penuh.
    if (apiState.lastError && apiState.lastError.status >= 500 && apiState.first5xxAt) {
      const downFor = Date.now() - apiState.first5xxAt;
      const sinceLast = Date.now() - apiState.lastError.at;
      if (downFor >= 45000 && sinceLast >= 5000) {
        throw new Error('Server RSL membalas HTTP ' + apiState.lastError.status +
          ' (' + apiState.lastError.service + '). Coba lagi beberapa menit.');
      }
    }

    await page.waitForTimeout(500);
  }
  return false;
}

// Paksa elemen tersembunyi/lazy muncul (tanpa mengubah tinggi/overflow).
async function forceVisibleLazy(page) {
  await page.addStyleTag({ content: '* { content-visibility: visible !important; contain: none !important; } img, iframe { loading: eager !important; }' });
  await page.evaluate(function () {
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const s = window.getComputedStyle(el);
      if (s.display === 'none') el.style.display = '';
      if (s.visibility === 'hidden') el.style.visibility = 'visible';
      if (s.opacity === '0') el.style.opacity = '1';
    }
  });
}

// Paksa SEMUA konten ter-render penuh: elemen lazy ditampilkan dan container
// yang punya scroll internal / tinggi tetap dibuka supaya fullPage screenshot
// tidak terpotong (sama seperti perilaku workflow lama).
async function forceFullRender(page) {
  await page.addStyleTag({ content: '* { content-visibility: visible !important; contain: none !important; } img, iframe { loading: eager !important; } [hidden] { display: block !important; }' }).catch(function () {});
  await page.evaluate(function () {
    const all = document.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const s = window.getComputedStyle(el);
      if (s.display === 'none') el.style.display = '';
      if (s.visibility === 'hidden') el.style.visibility = 'visible';
      if (s.opacity === '0') el.style.opacity = '1';
      el.style.contentVisibility = 'visible';
      el.style.contain = 'none';
      el.style.height = 'auto';
      el.style.maxHeight = 'none';
      el.style.overflow = 'visible';
      el.style.transform = 'none';
    }
  }).catch(function () {});
}

// Halaman RSL memuat beberapa bagian (RSL Information Lane) secara lazy.
// Paksa konten lazy tampil lalu scroll cepat ke bawah & ke atas.
async function triggerLazyLoad(page) {
  try {
    await forceVisibleLazy(page);
    await page.waitForTimeout(600);
    await page.evaluate(function () {
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    await page.waitForTimeout(2000);
    await page.evaluate(function () { window.scrollTo(0, 0); });
    await page.waitForTimeout(200);
    log('Lazy-load dipicu (konten dipaksa tampil + scroll).');
  } catch (e) {
    log('Gagal memicu lazy-load:', e && e.message ? e.message : e);
  }
}

// Status konten halaman yang dipakai untuk menunggu detail RSL siap.
async function pageFlags(page) {
  return await page.evaluate(function () {
    const txt = (document.body && document.body.innerText) || '';
    const dbm = txt.match(/[-+]?\d+(?:[.,]\d+)?\s*dBm/gi) || [];
    return {
      hasLane: /Lane/i.test(txt),
      hasLaneInfo: /RSL\s+Information\s+Lane/i.test(txt),
      hasAlarm: /Active Alarms/i.test(txt),
      hasCrc: /CRC/i.test(txt),
      hasRx: /\bRX\b|Receive/i.test(txt),
      hasDbm: /dBm/i.test(txt),
      dbmCount: dbm.length,
      loading: /Loading RSL Query Result/i.test(txt),
      len: txt.length
    };
  }).catch(function () {
    return { hasLane: false, hasLaneInfo: false, hasAlarm: false, hasCrc: false, hasRx: false, hasDbm: false, dbmCount: 0, loading: false, len: 0 };
  });
}

// Setelah judul muncul, detail per lane (RSL Information Lane / hasil ukur RX)
// masih menyusul. Tunggu sampai section itu benar-benar ter-render & stabil.
async function waitForDetail(page) {
  // Jangan blokir lama di networkidle (halaman kadang masih polling).
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(function () {});
  const started = Date.now();
  let okStreak = 0;
  let lastNudge = Date.now();
  while (Date.now() - started < 90000) {
    const st = await pageFlags(page);
    const enough = st.hasLane && st.hasLaneInfo && st.hasAlarm && st.hasCrc && !st.loading;
    if (enough) {
      okStreak++;
      if (okStreak >= 3) {
        log('Detail lane siap (' + ((Date.now() - started) / 1000).toFixed(1) + ' detik, dBm=' + st.dbmCount + ').');
        await page.waitForTimeout(600);
        return true;
      }
    } else {
      okStreak = 0;
    }
    // Tiap ~3 detik picu ulang lazy-load + scroll agar data RX yang datang
    // belakangan ikut ter-render (bukan cuma judul section-nya).
    if (Date.now() - lastNudge > 3000) {
      lastNudge = Date.now();
      await forceVisibleLazy(page).catch(function () {});
      await page.evaluate(function () { window.scrollTo(0, document.documentElement.scrollHeight); }).catch(function () {});
      await page.waitForTimeout(350);
      await page.evaluate(function () { window.scrollTo(0, 0); }).catch(function () {});
    }
    await page.waitForTimeout(450);
  }
  log('Peringatan: detail lane/RSL Information Lane belum lengkap, capture tetap dilanjutkan.');
  return false;
}

// ---------- Pengambilan gambar ----------

async function findResultRoot(page) {
  const h1 = page.locator('h1', { hasText: /Link Hygiene Report/i }).first();
  if (!(await h1.count().catch(function () { return 0; }))) return null;
  const root = h1.locator('xpath=../..').first();
  if (await root.count().catch(function () { return 0; })) return root;
  return null;
}

// Kartu Near End / Far End pada halaman asli.
async function findPanels(page) {
  const cards = page.locator('div.rounded-2xl.border.border-cyan-500');
  const n = await cards.count().catch(function () { return 0; });
  const out = [];
  for (let i = 0; i < n; i++) {
    const el = cards.nth(i);
    if (!(await el.isVisible().catch(function () { return false; }))) continue;
    const box = await el.boundingBox().catch(function () { return null; });
    if (!box || box.height < 100) continue;
    const txt = await el.innerText().catch(function () { return ''; });
    if (/^\s*Near End/i.test(txt)) out.push({ el: el, label: 'Near End' });
    else if (/^\s*Far End/i.test(txt)) out.push({ el: el, label: 'Far End' });
  }
  if (out.length === 2) {
    // Pastikan urutan: Near dulu, lalu Far.
    out.sort(function (a, b) { return a.label === 'Near End' ? -1 : 1; });
  }
  return out;
}

async function shotElement(el, file) {
  await el.scrollIntoViewIfNeeded().catch(function () {});
  await el.screenshot({ path: file });
  return file;
}

// Potong elemen tinggi jadi beberapa gambar agar teks tetap terbaca di Telegram.
async function shotSlices(page, el, prefix, slicePx) {
  const doc = await el.evaluate(function (e) {
    const r = e.getBoundingClientRect();
    return {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      width: r.width,
      height: r.height
    };
  });

  const files = [];
  const total = Math.ceil(doc.height / slicePx);
  for (let i = 0; i < total; i++) {
    const off = i * slicePx;
    const height = Math.min(slicePx, doc.height - off);
    if (height < 40) continue;
    const file = path.join(ART, prefix + '-' + (i + 1) + '.png');
    await page.screenshot({
      clip: { x: doc.x, y: doc.y + off, width: doc.width, height: height }
    }).catch(function () {});
    if (fs.existsSync(file)) files.push(file);
  }
  return files;
}

// Hasil: array of { file, label }.
async function captureResult(page, query) {
  ensureArt();
  await page.waitForTimeout(800);

  const shots = [];
  const root = await findResultRoot(page);
  const panels = await findPanels(page);
  const mode = CAPTURE_MODE;

  const label = function (suffix) {
    return 'RSL ' + query + (suffix ? ' · ' + suffix : '');
  };

  if (mode === 'slices') {
    const target = root || page.locator('body');
    const files = await shotSlices(page, target, 'rsl-slice', SLICE_PX);
    files.forEach(function (f, i) {
      shots.push({ file: f, label: label('bagian ' + (i + 1) + '/' + files.length) });
    });
  } else if (mode === 'page') {
    // Konten lazy sudah dipicu di triggerLazyLoad. Di sini paksa lagi semua
    // elemen (termasuk container scroll internal) terbuka penuh supaya
    // fullPage screenshot mencakup seluruh laporan Near End + Far End + alarm.
    await forceFullRender(page);
    await page.evaluate(function () { window.scrollTo(0, 0); }).catch(function () {});
    await page.waitForTimeout(600);

    // Pastikan hasil ukur RX (baris dBm di RSL Information Lane) sudah ada
    // sebelum screenshot; kalau belum, tunggu & picu ulang lazy-load (maks 15 dtk).
    let flags = await pageFlags(page);
    if (flags.dbmCount < 1) {
      log('Nilai RX (dBm) belum terlihat, menunggu data lane...');
      const tRx = Date.now();
      while (Date.now() - tRx < 15000) {
        await page.waitForTimeout(500);
        await forceVisibleLazy(page).catch(function () {});
        await page.evaluate(function () { window.scrollTo(0, document.documentElement.scrollHeight); }).catch(function () {});
        await page.waitForTimeout(400);
        await page.evaluate(function () { window.scrollTo(0, 0); }).catch(function () {});
        flags = await pageFlags(page);
        if (flags.dbmCount >= 1) break;
      }
      await forceFullRender(page).catch(function () {});
      await page.evaluate(function () { window.scrollTo(0, 0); }).catch(function () {});
      await page.waitForTimeout(500);
      flags = await pageFlags(page);
    }
    log('Cek sebelum screenshot: Lane=' + flags.hasLane + ' LaneInfo=' + flags.hasLaneInfo + ' RX=' + flags.hasRx + ' dBm=' + flags.dbmCount + ' Alarm=' + flags.hasAlarm + ' CRC=' + flags.hasCrc + ' loading=' + flags.loading);

    const out = path.join(ART, 'rsl-page.jpg');
    log('Screenshot full page (JPEG)...');
    await page.screenshot({ path: out, fullPage: true, type: 'jpeg', quality: 86 });
    const txt = await page.evaluate(function () {
      return (document.body && document.body.innerText) || '';
    }).catch(function () { return ''; });
    const hasLane = /Lane/i.test(txt);
    const hasCrc = /CRC/i.test(txt);
    const hasAlarm = /Active Alarms/i.test(txt);
    const hasRx = /RX/i.test(txt);
    const hasDbm = /dBm/i.test(txt);
    const hasSfp = /SFP/i.test(txt);
    const hasOptical = /Optical/i.test(txt);
    log('Teks terdeteksi: Lane=' + hasLane + ' CRC=' + hasCrc + ' Alarm=' + hasAlarm + ' RX=' + hasRx + ' dBm=' + hasDbm + ' SFP=' + hasSfp + ' Optical=' + hasOptical);
    shots.push({ file: out, label: label(hasLane ? '' : ' (lane tidak terdeteksi)') });
  } else if (mode === 'full') {
    const out = path.join(ART, 'rsl-full.png');
    if (root) await shotElement(root, out).catch(function () {});
    if (!fs.existsSync(out)) {
      await page.screenshot({ path: out, fullPage: true }).catch(function () {});
    }
    shots.push({ file: out, label: label('') });
  } else if (mode === 'both') {
    const out = path.join(ART, 'rsl-full.png');
    if (root) await shotElement(root, out).catch(function () {});
    if (fs.existsSync(out)) shots.push({ file: out, label: label('') });
  } else {
    // default: sides
    for (let i = 0; i < panels.length; i++) {
      const p = panels[i];
      const out = path.join(ART, 'rsl-' + (p.label === 'Near End' ? 'near' : 'far') + '.png');
      await shotElement(p.el, out).catch(function () {});
      if (fs.existsSync(out)) shots.push({ file: out, label: label(p.label) });
    }
  }

  if (!shots.length) {
    // Fallback terakhir: seluruh halaman hasil.
    const out = path.join(ART, 'rsl-full.png');
    if (root) await shotElement(root, out).catch(function () {});
    if (!fs.existsSync(out)) await page.screenshot({ path: out, fullPage: true }).catch(function () {});
    shots.push({ file: out, label: label('') });
  }

  log('Gambar diambil:', shots.map(function (s) { return path.basename(s.file); }).join(', '));
  return shots;
}

async function telegramSend(token, method, chatId, file, caption) {
  const buf = fs.readFileSync(file);
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  if (caption) fd.append('caption', String(caption).slice(0, 1000));
  if (REPLY_TO > 0) {
    fd.append('reply_parameters', JSON.stringify({
      message_id: REPLY_TO,
      allow_sending_without_reply: true
    }));
  }
  const field = method === 'sendPhoto' ? 'photo' : 'document';
  // Kirim dengan ekstensi + MIME sesuai file asli (JPEG lebih kecil & cepat).
  const ext = (path.extname(file) || '.png').toLowerCase();
  const isJpg = ext === '.jpg' || ext === '.jpeg';
  fd.append(field, new Blob([buf], { type: isJpg ? 'image/jpeg' : 'image/png' }), 'rsl-result' + ext);

  const res = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST',
    body: fd
  });
  const text = await res.text();
  if (!res.ok) throw new Error('Telegram ' + method + ' HTTP ' + res.status + ': ' + text.slice(0, 300));
  log('Terkirim via ' + method + '.');
}

async function sendToTelegram(token, chatId, file, caption) {
  try {
    await telegramSend(token, 'sendPhoto', chatId, file, caption);
  } catch (e) {
    log('sendPhoto gagal, coba sendDocument:', e.message);
    await telegramSend(token, 'sendDocument', chatId, file, caption);
  }
}

// Pakai Chromium bawaan Playwright (sudah di-cache workflow). Bila tidak ada,
// jatuh ke Chrome/Chromium yang terpasang di runner.
async function launchBrowser() {
  const base = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--no-first-run'
    ]
  };
  const candidates = [
    {},
    { channel: 'chrome' },
    { executablePath: '/usr/bin/google-chrome' },
    { executablePath: '/usr/bin/google-chrome-stable' },
    { executablePath: '/opt/google/chrome/chrome' },
    { executablePath: '/usr/bin/chromium' },
    { executablePath: '/usr/bin/chromium-browser' }
  ];
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const opts = Object.assign({}, base, candidates[i]);
    try {
      const b = await chromium.launch(opts);
      log('Browser dipakai:', candidates[i].channel || candidates[i].executablePath || 'bundled playwright');
      return b;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Tidak ada browser yang bisa dijalankan.');
}

async function main() {
  const user = env('RSL_USER');
  const pass = env('RSL_PASS');
  const botToken = env('TELEGRAM_BOT_TOKEN');
  const chatId = env('TELEGRAM_CHAT_ID');
  if (!QUERY) throw new Error('RSL_QUERY kosong. Isi tiket (INC-...) atau hostname.');

  log('Query:', QUERY);
  const browser = await launchBrowser();

  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1.5,
    locale: 'en-US',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  page.on('requestfailed', function (req) {
    const f = req.failure();
    log('REQUEST GAGAL:', req.url().slice(0, 160), f && f.errorText);
  });
  page.on('response', function (res) { noteApiResponse(res); });

  try {
    log('Buka halaman RSL...');
    await page.goto(RSL_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });

    await loginIfNeeded(page, user, pass);

    // Pastikan benar-benar di aplikasi RSL, bukan portal/login CAS.
    // Catatan: URL login CAS memuat parameter service=...rslquery..., jadi
    // pengecekan harus lewat pathname, bukan seluruh URL.
    if (!isRslAppUrl(page.url())) {
      log('Kembali ke URL RSL:', RSL_URL);
      await page.goto(RSL_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await loginIfNeeded(page, user, pass);
    }

    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(function () {});
    await page.waitForTimeout(500);

    const loginStill = page.locator('#username, input[name="username"]').first();
    const loginStillCount = await loginStill.count().catch(function () { return 0; });
    if (loginStillCount && await loginStill.isVisible().catch(function () { return false; })) {
      await saveDebug(page, 'login-belum-selesai');
      throw new Error('Login RSL belum selesai (masih di halaman login CAS). Lihat artifacts/login-belum-selesai.*');
    }

    const isTicket = QUERY_TYPE
      ? QUERY_TYPE === 'ticket'
      : /^INC[-_ ]?/i.test(QUERY);

    await pickQueryType(page, isTicket).catch(function () {});

    const isHostnameMode = (QUERY_TYPE === 'hostname') || ((!QUERY_TYPE) && !isTicket);
    const hasPairUI = await page.locator('#single-near-end').count().catch(function () { return 0; });

    if (isHostnameMode && hasPairUI) {
      try {
        await queryHostnamePair(page, QUERY);
      } catch (ePair) {
        log('Hostname pair gagal:', ePair && ePair.message ? ePair.message : ePair);
        await saveDebug(page, 'hostname-pair-gagal');
        throw ePair;
      }
    } else {
      let input = await findQueryInput(page);
      if (!input) {
        await saveDebug(page, 'input-tidak-ditemukan');
        throw new Error('Kolom input query tidak ditemukan. Lihat artifacts/input-tidak-ditemukan.*');
      }

      log('Isi query ke kolom input...');
      await input.click().catch(function () {});
      await input.fill('');
      await input.fill(QUERY);
      await submitQuery(page, input);
    }

    log('Menunggu hasil query (mode capture: ' + CAPTURE_MODE + ')...');
    const ok = await waitForResult(page);
    if (!ok) {
      await saveDebug(page, 'hasil-tidak-muncul');
      throw new Error('Hasil query tidak muncul dalam batas waktu. Lihat artifacts/hasil-tidak-muncul.*');
    }

    await triggerLazyLoad(page);
    await waitForDetail(page);

    const shots = await captureResult(page, QUERY);
    for (let i = 0; i < shots.length; i++) {
      await sendToTelegram(botToken, chatId, shots[i].file, shots[i].label);
      log('Foto ' + (i + 1) + '/' + shots.length + ' terkirim (' + secs() + ').');
      if (i < shots.length - 1) await page.waitForTimeout(600);
    }
    log('SELESAI. ' + shots.length + ' gambar terkirim (' + secs() + ').');
  } catch (err) {
    const msgErr = err && err.message ? err.message : String(err || 'Gagal tanpa pesan');
    log('GAGAL:', msgErr);
    await saveDebug(page, 'gagal');
    try {
      const tgRes = await fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: 'RSL gagal: ' + msgErr.slice(0, 350),
          reply_parameters: REPLY_TO > 0 ? { message_id: REPLY_TO, allow_sending_without_reply: true } : undefined
        })
      });
      const tgBody = await tgRes.text();
      log('Notifikasi Telegram terkirim:', tgRes.status, tgBody.slice(0, 300));
    } catch (eNotify) {
      log('Notifikasi Telegram gagal:', eNotify && eNotify.message ? eNotify.message : eNotify);
    }
    process.exitCode = 1;
  } finally {
    await browser.close().catch(function () {});
  }
}

main();
