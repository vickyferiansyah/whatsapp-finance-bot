// src/bot.js
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { User, Transaction } = require('./database');
const geminiService = require('./gemini');

// --- PERKAKAS BARU UNTUK GOOGLE SHEETS ---
const { GoogleSpreadsheet } = require('google-spreadsheet');
const { JWT } = require('google-auth-library');
const creds = require('../credentials.json'); // Mengimpor kunci akses bot

/* === Helper: parsing bulan dari teks (ID/EN, panjang/pendek, 03/25, dll.) === */
const MONTH_MAP = (() => {
  const id = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
  const en = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const m = new Map();
  id.forEach((n,i)=> m.set(n.toLowerCase(), i));
  en.forEach((n,i)=> m.set(n.toLowerCase(), i));
  ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].forEach((n,i)=> m.set(n.toLowerCase(), i));
  ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'].forEach((n,i)=> m.set(n.toLowerCase(), i));
  return m;
})();
function parseMonthYearFromText(txt) {
  if (!txt) return null;
  const t = txt.replace(/\s+/g, ' ').trim().toLowerCase();
  // cari nama bulan (id/en/abbr)
  for (const name of MONTH_MAP.keys()) {
    const idx = t.indexOf(name);
    if (idx >= 0) {
      const yr = (t.slice(idx + name.length).match(/(\d{2,4})/) || [])[1];
      // === Jika tidak ada tahun → pakai tahun berjalan ===
      let year;
      if (yr) {
        year = parseInt(yr, 10);
        if (year < 100) year += 2000;
      } else {
        year = new Date().getFullYear();
      }
      return { month: MONTH_MAP.get(name), year };
    }
  }
  // format numerik mm/yy atau mm-yyyy
  const m2 = t.match(/(\d{1,2})[\/\-](\d{2,4})/);
  if (m2) {
    let mm = parseInt(m2[1], 10) - 1;
    let year = parseInt(m2[2], 10);
    if (year < 100) year += 2000;
    return { month: mm, year };
  }
  return null;
}

/* === Helper: deteksi eksplisit perintah ekspor ke Google Sheets (override AI) === */
function wantsExportToSheets(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  const hasVerb   = /(kirim(?:kan)?|ekspor|export)/.test(t);
  const hasSheets = /(ke\s*)?(google\s*)?sheet?s/.test(t);
  return hasVerb && hasSheets;
}

/* === Helper Timezone (JAM REALTIME SESUAI JARINGAN) ===
   Ambil zona waktu dari env jika tersedia; default Asia/Jakarta */
const TZ = process.env.USER_TZ || process.env.TZ || 'Asia/Jakarta';
// Paksa Node berjalan dengan timezone ini, agar konsisten di server/cloud
if (process.env.TZ !== TZ) process.env.TZ = TZ;

// Konversi "identity": jangan geser waktu lagi (hindari double-conversion +7h)
function toTZ(d) {
  return new Date(d);
}
function dateFromMessageOrNow(message) {
  if (message && typeof message.timestamp === 'number') {
    return new Date(message.timestamp * 1000);
  }
  return new Date();
}

// Helper: year-month di TZ untuk pembanding "bulan berjalan"
function _ymInTZ(d){
  const parts = new Intl.DateTimeFormat('en-GB',{ timeZone: TZ, year:'numeric', month:'2-digit'}).formatToParts(d);
  let y=null,m=null;
  for (const p of parts){ if(p.type==='year') y = parseInt(p.value,10); if(p.type==='month') m = parseInt(p.value,10)-1; }
  return {y,m};
}

/* === NEW: Deteksi frasa "hari ini / tadi / barusan / sekarang" === */
function _hasRelativeTodayWords(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  return /(hari ini|barusan|baru saja|tadi|sekarang|pagi ini|siang ini|sore ini|malam ini)/.test(t);
}

/* === NEW: Gabungkan tanggal dari AI (sering tanpa jam) dengan jam dari timestamp WA === */
function _combineDateWithMessageTime(dateOnly, message) {
  const msgLocal = dateFromMessageOrNow(message);
  const d = new Date(dateOnly);
  const looksMidnightOrShift =
    (d.getHours() === 0 && d.getMinutes() === 0) ||
    (d.getHours() === 7 && d.getMinutes() === 0);
  if (looksMidnightOrShift) {
    d.setHours(msgLocal.getHours(), msgLocal.getMinutes(), msgLocal.getSeconds(), 0);
  }
  return d;
}

/* === NEW: Parsing jam eksplisit dari teks user === */
function parseExplicitTimeFromText(text) {
  if (!text) return null;
  const t = text.toLowerCase();
  const reWord  = /(jam|pukul|pkl)\s*(\d{1,2})(?:[:.\s](\d{1,2}))?\s*(pagi|siang|sore|malam|am|pm)?/i;
  const rePlain = /\b(\d{1,2})[:.](\d{2})\s*(wib|wita|wit|am|pm)?\b/i;
  const m1 = t.match(reWord);
  const m2 = t.match(rePlain);
  let hour, minute, mer;
  if (m1) {
    hour = parseInt(m1[2], 10);
    minute = m1[3] ? parseInt(m1[3], 10) : 0;
    mer = m1[4];
  } else if (m2) {
    hour = parseInt(m2[1], 10);
    minute = parseInt(m2[2], 10);
    mer = m2[3];
  } else {
    return null;
  }
  if (mer) {
    const mm = mer.toLowerCase();
    if (mm === 'pagi' || mm === 'am') {
      if (hour === 12) hour = 0;
    } else if (mm === 'siang' || mm === 'sore' || mm === 'malam' || mm === 'pm') {
      if (hour < 12) hour += 12;
    }
  }
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/* === Helper: util layout untuk kolom === */
function _safeStr(v){ return (v === null || v === undefined) ? '' : String(v); }

// Set lebar kolom + wrap kolom Keterangan. (Kolom 0 = "No." dibuat kecil)
async function _fixColumnLayout(sheet, headers, wrapColIndex) {
  const widths = {
    0: 42,  1: 110, 2: 110, 3: 120, 4: 320, 5: 130, 6: 130,
  };
  for (let c = 0; c < headers.length; c++) {
    const w = widths[c] || 120;
    if (typeof sheet.setColumnWidth === 'function') {
      try { await sheet.setColumnWidth(c, w); } catch(_) {}
    }
  }
  if (wrapColIndex !== undefined && wrapColIndex !== null) {
    const endRow = Math.min(2000, sheet.rowCount);
    try {
      await sheet.loadCells({ startRowIndex: 0, endRowIndex: endRow, startColumnIndex: wrapColIndex, endColumnIndex: wrapColIndex + 1 });
      for (let r = 1; r < endRow; r++) {
        const cell = sheet.getCell(r, wrapColIndex);
        if (!cell) break;
        cell.wrapStrategy = 'WRAP';
      }
      await sheet.saveUpdatedCells();
    } catch(_) {}
  }
}

// SUSUTKAN kolom berikutnya agar tidak ada area abu-abu.
async function _shrinkNextEmptyColumn(sheet, headersLength) {
  if (typeof sheet.setColumnWidth === 'function') {
    try { await sheet.setColumnWidth(headersLength, 1); } catch (_) {}
  }
}

// Bold + format angka di baris total
async function _formatTotalsRobust(sheet, colKeteranganIndex, colJumlahIndex, scanFromRow = 1, scanToRow = null) {
  const targets = new Set(['Total Pemasukan','Total Pengeluaran','Saldo Akhir']);
  const endRow = scanToRow || sheet.rowCount;

  await sheet.loadCells({
    startRowIndex: 0,
    endRowIndex: endRow,
    startColumnIndex: Math.min(colKeteranganIndex, colJumlahIndex),
    endColumnIndex: Math.max(colKeteranganIndex, colJumlahIndex) + 1,
  });

  for (let r = scanFromRow; r < endRow; r++) {
    const ketCell = sheet.getCell(r, colKeteranganIndex);
    const text = (ketCell?.value || '').toString();
    if (targets.has(text)) {
      ketCell.textFormat = { bold: true };
      const jmlCell = sheet.getCell(r, colJumlahIndex);
      jmlCell.textFormat = { bold: true };
      jmlCell.numberFormat = { type: 'CURRENCY', pattern: '"Rp"#,##0' };
    }
  }
  await sheet.saveUpdatedCells();
}

/* === NEW: Center semua header (No., Tanggal, dst.) === */
async function _centerHeaders(sheet, headerLen) {
  await sheet.loadCells({ startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: headerLen });
  for (let c = 0; c < headerLen; c++) {
    const cell = sheet.getCell(0, c);
    cell.horizontalAlignment = 'CENTER';
    cell.verticalAlignment   = 'MIDDLE';
    cell.textFormat = { bold: true };
  }
  await sheet.saveUpdatedCells();
}

/* === NEW: Format & center kolom "No." (A2..An) agar tidak jadi tanggal === */
async function _formatNoColumn(sheet, dataRowCount) {
  if (dataRowCount <= 0) return;
  const startRow = 2;
  const endRow   = 1 + dataRowCount;
  await sheet.loadCells({ startRowIndex: startRow-1, endRowIndex: endRow, startColumnIndex: 0, endColumnIndex: 1 });
  for (let r = startRow-1; r < endRow; r++) {
    const aCell = sheet.getCell(r, 0);
    aCell.numberFormat = { type: 'NUMBER', pattern: '0' };
    aCell.horizontalAlignment = 'CENTER';
  }
  await sheet.saveUpdatedCells();
}

/* === NEW: Merge "Saldo Akhir" === */
async function _mergeSaldoAkhir(sheet, dataRowCount, isCurrentMonth) {
  const saldoRow = isCurrentMonth ? (1 + dataRowCount + 3) : (1 + dataRowCount + 4);
  const labelEnd = isCurrentMonth ? 'F' : 'E';
  const valueCol = isCurrentMonth ? 6 : 5; // G/F (0-based)
  const ketCol   = isCurrentMonth ? 5 : 4; // F/E

  try {
    await sheet.mergeCells(`B${saldoRow}:${labelEnd}${saldoRow}`);
    await sheet.loadCells({ startRowIndex: saldoRow-1, endRowIndex: saldoRow, startColumnIndex: 0, endColumnIndex: valueCol+1 });
    const bCell   = sheet.getCell(saldoRow-1, 1);
    const ketCell = sheet.getCell(saldoRow-1, ketCol);
    const valCell = sheet.getCell(saldoRow-1, valueCol);
    bCell.value = 'Saldo Akhir';
    bCell.textFormat = { bold: true };
    bCell.horizontalAlignment = 'CENTER';
    ketCell.value = '';
    valCell.textFormat = { bold: true };
    valCell.numberFormat = { type: 'CURRENCY', pattern: '"Rp"#,##0' };
    await sheet.saveUpdatedCells();
  } catch (_) {}
}

/* ============================================================
   NEW FEATURE: Auto "Convert to table"
   - Freeze header, Basic Filter untuk area data, zebra banding
   ============================================================ */
async function _autoConvertToTable(sheet, headerLen, dataRowCount) {
  try {
    await sheet.updateProperties({ gridProperties: { frozenRowCount: 1 } });
  } catch (_) {}

  try {
    if (typeof sheet.setBasicFilter === 'function') {
      await sheet.setBasicFilter({
        range: {
          sheetId: sheet.sheetId,
          startRowIndex: 0,
          endRowIndex: 1 + dataRowCount,
          startColumnIndex: 0,
          endColumnIndex: headerLen,
        }
      });
    }
  } catch (_) {}

  try {
    if (dataRowCount > 0) {
      await sheet.loadCells({ startRowIndex: 1, endRowIndex: 1 + dataRowCount, startColumnIndex: 0, endColumnIndex: headerLen });
      for (let r = 1; r <= dataRowCount; r++) {
        const even = (r % 2 === 0);
        for (let c = 0; c < headerLen; c++) {
          const cell = sheet.getCell(r, c);
          if (even) cell.backgroundColorStyle = { rgbColor: { red: 0.98, green: 0.985, blue: 0.995 } };
          else      cell.backgroundColorStyle = { rgbColor: { red: 1,    green: 1,     blue: 1     } };
        }
      }
      await sheet.saveUpdatedCells();
    }
  } catch (_) {}
}

/* ============================================================
   Tambahan: parser nominal & infer kategori/tanggal dari teks
   ============================================================ */
function parseAmountFromTextID(text) {
  if (!text) return null;
  const t = text.toLowerCase().replace(/\s+/g,' ').trim();

  // 1) Rp 1.200.000 / Rp 1,200,000
  const rp = t.match(/rp\.?\s*([\d.,]+)/i);
  if (rp) {
    const n = rp[1].replace(/\./g,'').replace(/,/g,'');
    const val = parseInt(n, 10);
    if (!Number.isNaN(val) && val >= 1000) return val;
  }
  // 2) 1.2jt / 120rb / 120k / 1,2jt
  const u = t.match(/([\d.,]+)\s*(k|rb|ribu|jt|juta|m|mio|milyar|miliar)\b/i);
  if (u) {
    const base = parseFloat(u[1].replace(/\./g,'').replace(/,/g,'.'));
    const suf  = u[2].toLowerCase();
    const mul  = (['k','rb','ribu'].includes(suf)) ? 1_000
                : (['jt','juta'].includes(suf))     ? 1_000_000
                :                                     1_000_000_000;
    const val = Math.round(base * mul);
    if (!Number.isNaN(val) && val >= 1000) return val;
  }
  // 3) 120.000 atau 120000 (hindari angka kecil)
  const many = [...t.matchAll(/\b\d{1,3}(?:[.,]\d{3})+\b|\b\d{4,}\b/g)].map(m => m[0]);
  if (many.length) {
    const nums = many.map(s => parseInt(s.replace(/[.,]/g,''),10)).filter(n => n >= 1000);
    if (nums.length) return Math.max(...nums);
  }
  return null;
}

function inferCategoryFromText(text, type) {
  if (!text) return null;
  const t = text.toLowerCase();
  if (/lembur/.test(t)) return 'Lembur';
  if (/makan|makanan|kuliner/.test(t)) return 'Makanan';
  if (/transport|grab|gojek|bus|bts|mrt|taksi/.test(t)) return 'Transport';
  if (/belanja|shop|shopee|tokopedia|lazada/.test(t)) return 'Belanja';
  if (/tagihan|listrik|internet|wifi|pulsa|sewa/.test(t)) return 'Tagihan';
  const m = t.match(/(?:dari|untuk|buat|karena)\s+([a-z0-9 \-]{2,})/i);
  if (m) {
    const words = m[1].trim().split(/\s+/).slice(0,3).join(' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return null;
}

function inferTargetDateFromText(text, message) {
  if (!text) return null;
  let changed = false;
  let d = dateFromMessageOrNow(message);
  const my = parseMonthYearFromText(text);
  if (my) { d = new Date(my.year, my.month, d.getDate()); changed = true; }
  const dm = text.toLowerCase().match(/(?:tgl|tanggal)\s*(\d{1,2})/i);
  if (dm) { d.setDate(parseInt(dm[1],10)); changed = true; }
  return changed ? d : null;
}

/* === NEW: quick edit intent & batch delete indices === */
function parseQuickEditIntent(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  const out = { action: null, amount: null, category: null, description: null, wantsDelete: false };
  if (/(hapus|delete|remove)\b/.test(lower)) { out.wantsDelete = true; out.action = 'delete'; return out; }

  if (/(edit|ubah|ganti|jadi|set)\b/.test(lower)) out.action = 'edit';

  const amt = parseAmountFromTextID(text);
  if (amt) out.amount = amt;

  const mCat = text.match(/(?:kategori|category)\s*[:\-]?\s*([a-z0-9 \-]{2,})/i);
  if (mCat) out.category = mCat[1].trim().split(/\s+/).slice(0,3).join(' ');

  const mDesc = text.match(/(?:keterangan|ket|desc|deskripsi)\s*[:\-]\s*(.+)$/i);
  if (mDesc) out.description = mDesc[1].trim();

  if (!out.action && (out.amount || out.category || out.description)) out.action = 'edit';
  return out.action ? out : null;
}

function parseDeleteIndices(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (!/(hapus|delete|remove)\b/.test(lower)) return null;
  const matches = [...lower.matchAll(/(\d+)(?:\s*-\s*(\d+))?/g)];
  if (!matches.length) return null;
  const set = new Set();
  for (const m of matches) {
    const a = parseInt(m[1],10);
    const b = m[2] ? parseInt(m[2],10) : a;
    const start = Math.min(a,b), end = Math.max(a,b);
    for (let i=start;i<=end;i++) set.add(i);
  }
  return Array.from(set).sort((x,y)=>x-y);
}

/* === NEW: ambil semua nominal dalam satu kalimat (20rb dan 40rb) === */
function extractAllAmounts(text) {
  const res = [];
  const s = text.toLowerCase();

  // Rp …
  for (const m of s.matchAll(/rp\.?\s*([\d.,]+)/gi)) {
    const n = parseInt(m[1].replace(/\./g,'').replace(/,/g,''), 10);
    if (!Number.isNaN(n)) res.push(n);
  }
  // 120rb / 1.2jt / 3,5jt / 2m
  for (const m of s.matchAll(/([\d.,]+)\s*(k|rb|ribu|jt|juta|m|mio|milyar|miliar)\b/gi)) {
    const base = parseFloat(m[1].replace(/\./g,'').replace(/,/g,'.'));
    const suf  = m[2].toLowerCase();
    const mul  = (['k','rb','ribu'].includes(suf)) ? 1_000
                : (['jt','juta'].includes(suf))     ? 1_000_000
                :                                     1_000_000_000;
    const val = Math.round(base * mul);
    if (!Number.isNaN(val)) res.push(val);
  }
  return res;
}

/* === NEW: ekstrak semua jam dari kalimat (01:30am, 09:20, 21.15, dst.) === */
function extractAllTimes(text){
  const res = [];
  const rx = /(?:(?:jam|pukul|pkl)\s*)?(\d{1,2})[:.](\d{2})\s*(am|pm|a\.m\.|p\.m\.|pagi|siang|sore|malam|wib|wita|wit)?/gi;
  for (const m of text.matchAll(rx)){
    let h = parseInt(m[1],10);
    let min = parseInt(m[2],10);
    const merRaw = (m[3]||'').toLowerCase();
    if (['am','a.m.','pagi'].includes(merRaw)) { if (h===12) h=0; }
    if (['pm','p.m.','siang','sore','malam'].includes(merRaw)) { if (h<12) h+=12; }
    if (h>=0 && h<=23 && min>=0 && min<=59) res.push({hour:h,minute:min});
  }
  return res;
}

/* === NEW: parser batch edit "edit no 2 dan 3, masing ... 20rb dan 40rb" + jam === */
function parseBatchEditCommand(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (!/(edit|ubah|ganti)\b/.test(lower)) return null;

  // cari daftar nomor setelah kata "no"/"nomor"
  const mNo = lower.match(/(?:no|nomor)\s*([0-9 ,dan\-]+)/i);
  let indices = [];
  if (mNo) {
    indices = [...mNo[1].matchAll(/\d+/g)].map(m => parseInt(m[0],10)).filter(Boolean);
  } else {
    // fallback: jika bentuk "2=20rb, 3=40rb" → ambil angka sebelum '=' sebagai indeks
    const pairs = [...lower.matchAll(/(\d+)\s*=\s*([^\s,;]+)/g)];
    if (pairs.length) {
      return {
        indices: pairs.map(p => parseInt(p[1],10)),
        amounts: pairs.map(p => parseAmountFromTextID(p[2])),
        times: extractAllTimes(lower)
      };
    }
  }
  if (!indices.length) return null;

  // ambil semua nominal & jam di kalimat
  const amounts = extractAllAmounts(lower);
  const times = extractAllTimes(lower);
  return { indices, amounts, times };
}

class FinanceBot {
  constructor() {
    this.client = new Client({
      authStrategy: new LocalAuth({ dataPath: './data/session' }),
      puppeteer: {
        headless: true,
        args: [
          '--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas','--no-first-run','--no-zygote','--disable-gpu'
        ]
      }
    });

    // NEW: simpan state input nominal yang belum diisi (multi-turn)
    this._pendingInput = new Map(); // key: message.from → { type, base, originalText }
    // NEW: simpan mapping laporan terakhir (untuk batch hapus / batch edit)
    this._lastReportMap = new Map(); // key: chatId → { ids: [txId...], isFullReport, targetDate, userId, reportMessageId }

    this.setupEventHandlers();
  }

  setupEventHandlers() {
    this.client.on('qr', (qr) => {
      console.log('📱 Scan QR Code:');
      qrcode.generate(qr, { small: true });
    });

    this.client.on('ready', () => {
      console.log('🤖 Finance Bot is ready! (100% FREE)');
    });

    this.client.on('message', async (message) => {
      if (message.from === 'status@broadcast' || message.body.startsWith('!')) return;

      const phoneNumber = message.from.replace('@c.us', '');
      const messageBody = message.body.trim();

      // Jika ada pending nominal → proses dulu
      if (this._pendingInput.has(message.from)) {
        const pend = this._pendingInput.get(message.from);
        const amt = parseAmountFromTextID(messageBody);
        if (!amt) {
          await message.reply('❓ Nominal belum terbaca. Balas angka saja, contoh: *120000* / *120 rb* / *1.2 jt*.');
          return;
        }
        const aiData = {
          action: 'add_' + pend.type,
          amount: amt,
          category: pend.base.category || inferCategoryFromText(pend.originalText, pend.type) || 'Lainnya',
          description: pend.base.description || '',
          targetDate: pend.base.targetDate || inferTargetDateFromText(pend.originalText, message) || undefined,
        };
        this._pendingInput.delete(message.from);
        const user = await this.registerUser(phoneNumber);
        await this.executeAction(user, aiData, message);
        return;
      }

      // NEW: Batch hapus dari laporan terakhir (tanpa reply)
      const idxList = parseDeleteIndices(messageBody);
      if (idxList && this._lastReportMap.has(message.from)) {
        const user = await this.registerUser(phoneNumber);
        await this._handleBatchDeleteFromReport(user._id, message, idxList);
        return;
      }

      // NEW: Batch edit dari laporan terakhir (tanpa reply)
      const be = parseBatchEditCommand(messageBody);
      if (be && this._lastReportMap.has(message.from)) {
        const user = await this.registerUser(phoneNumber);
        await this._handleBatchEditFromReport(user._id, message, be);
        return;
      }

      if (message.hasQuotedMsg) {
        await this.handleQuotedMessage(message);
      } else {
        await this.handleRegularMessage(message);
      }
    });

    this.client.on('disconnected', (reason) => {
      console.log('❌ Bot disconnected:', reason);
      console.log('Attempting to reconnect...');
      this.start();
    });
  }

  async handleRegularMessage(message) {
    const phoneNumber = message.from.replace('@c.us', '');
    const messageBody = message.body.trim();
    console.log(`💬 Pesan dari ${phoneNumber}: ${messageBody}`);

    try {
      const user = await this.registerUser(phoneNumber);
      if (!user) throw new Error('Gagal mendaftarkan user.');

      // OVERRIDE: perintah ekspor langsung
      if (wantsExportToSheets(messageBody)) {
        const parsed = parseMonthYearFromText(messageBody);
        const aiData = {
          action: 'export_to_sheets',
          targetDate: parsed ? new Date(parsed.year, parsed.month, 1) : undefined,
        };
        await this.executeAction(user, aiData, message);
        return;
      }

      // Lanjut normal via Gemini
      const aiResponses = await geminiService.analyzeMessage(messageBody);
      console.log('🧠 Analisis Gemini (Array):', aiResponses);

      if (aiResponses && Array.isArray(aiResponses) && aiResponses.length > 0) {
        for (const aiData of aiResponses) {
          await this.executeAction(user, aiData, message);
        }
      } else {
        await this.sendHelpMessage(message);
      }
    } catch (error) {
      console.error('❌ Handle Regular Message Error:', error);
      await message.reply('❌ Terjadi kesalahan sistem. Coba lagi ya!');
    }
  }

  async handleQuotedMessage(message) {
    try {
      const phoneNumber = message.from.replace('@c.us', '');
      const user = await this.registerUser(phoneNumber);
      const quotedMsg = await message.getQuotedMessage();
      const newText = message.body.trim();

      if (wantsExportToSheets(newText)) {
        await this.exportToSheets(user._id, message, { action: 'export_to_sheets' });
        return;
      }

      // === Jika reply ke pesan LAPORAN ⇒ izinkan batch edit / hapus ===
      const ctx = this._lastReportMap.get(message.from);
      if (ctx && quotedMsg && ctx.reportMessageId === quotedMsg.id._serialized) {
        const idxList = parseDeleteIndices(newText);
        if (idxList) {
          await this._handleBatchDeleteFromReport(user._id, message, idxList);
          return;
        }
        const be = parseBatchEditCommand(newText);
        if (be) {
          await this._handleBatchEditFromReport(user._id, message, be);
          return;
        }
      }

      // === EDIT/HAPUS transaksi dengan cara reply pesan transaksi ===
      const transaction = await Transaction.findOne({ messageId: quotedMsg.id._serialized, userId: user._id });
      if (transaction) {
        const intent = parseQuickEditIntent(newText);

        // HAPUS
        if (intent && intent.wantsDelete) {
          await Transaction.deleteOne({ _id: transaction._id, userId: user._id });
          const typeText = transaction.type === 'income' ? 'Pemasukan' : 'Pengeluaran';
          const amt = `Rp${transaction.amount.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;
          const d = toTZ(transaction.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ });
          await message.reply(`🗑️ ${typeText} "${transaction.category}" sebesar ${amt} tanggal ${d} sudah *dihapus*.`);
          return;
        }

        // EDIT: amount / kategori / keterangan / tanggal/jam
        if (intent && intent.action === 'edit') {
          const update = {};
          if (intent.amount) update.amount = intent.amount;
          if (intent.category) update.category = intent.category;
          if (intent.description) update.description = intent.description;

          // tanggal/jam dari teks
          const newTarget = inferTargetDateFromText(newText, message);
          const newTime   = parseExplicitTimeFromText(newText);
          if (newTarget || newTime) {
            const base = newTarget ? new Date(newTarget) : new Date(transaction.createdAt);
            if (newTime) base.setHours(newTime.hour, newTime.minute, 0, 0);
            update.createdAt = base;
            update.date      = base;
          }

          if (Object.keys(update).length === 0) {
            await message.reply('ℹ️ Tulis yang ingin diubah. Contoh: "edit jadi 200rb", "edit kategori Minuman", atau "edit jam 09:20".');
            return;
          }

          await Transaction.findByIdAndUpdate(transaction._id, update, { new: false });
          const tx = await Transaction.findById(transaction._id);

          const typeText = tx.type === 'income' ? 'Pemasukan' : 'Pengeluaran';
          const formattedAmount = `Rp${tx.amount.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;
          const monthYearHeader = toTZ(tx.createdAt).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: TZ }).toUpperCase();
          const formattedDate = toTZ(tx.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ });
          const formattedTime = toTZ(tx.createdAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TZ });
          const now = dateFromMessageOrNow(message);
          const {y:cy,m:cm} = _ymInTZ(tx.createdAt);
          const {y:ny,m:nm} = _ymInTZ(now);
          const isCurrentMonth = (cy===ny && cm===nm);
          const ts = isCurrentMonth ? `${formattedDate} (${formattedTime})` : `${formattedDate}`;

          const reply = await message.reply(`*(${monthYearHeader})*\n✅ *${typeText} berhasil diupdate!*\n🗓️ *Tanggal:* ${ts}\n💰 *Jumlah:* ${formattedAmount}\n📂 *Kategori:* ${tx.category}\n📝 *Keterangan:* ${tx.description || '-'}`);
          tx.messageId = reply.id._serialized;
          await tx.save();
          return;
        }

        // fallback lama → update keterangan via Gemini
        const updateIntent = await geminiService.analyzeUpdateMessage(newText);
        console.log('🧠 Analisis Update Gemini:', updateIntent);
        if (updateIntent.action === 'update_description' && updateIntent.description) {
          await Transaction.findByIdAndUpdate(transaction._id, { description: updateIntent.description });
          await message.reply(`✅ Berhasil! Keterangan telah diupdate menjadi: "${updateIntent.description}"`);
        } else {
          await message.reply('🤔 Maaf, saya tidak mengerti instruksi updatenya. Coba balas dengan "keterangan: [isi]" atau "edit jam 09:20".');
        }
        return;
      }

      // Jika reply bukan ke transaksi → teruskan ke handler biasa
      await this.handleRegularMessage(message);

    } catch (error) {
      console.error('❌ Handle Quoted Message Error:', error);
      await message.reply('❌ Gagal memproses balasan pesan.');
    }
  }

  async registerUser(phoneNumber) {
    try {
      const user = await User.findOneAndUpdate(
        { phoneNumber },
        { $set: { phoneNumber, name: `User-${phoneNumber.slice(-4)}` } },
        { upsert: true, new: true }
      );
      console.log(`👤 User terdaftar/update: ${phoneNumber}`);
      return user;
    } catch (error) {
      console.error('❌ Register User Error:', error);
      return null;
    }
  }

  async executeAction(user, aiData, message) {
    switch (aiData.action) {
      case 'add_income':
      case 'add_expense':
        await this.addTransaction(user._id, aiData.action.replace('add_', ''), aiData, message);
        break;
      case 'get_balance':
        await this.sendBalance(user._id, message);
        break;
      case 'get_report':
      case 'get_full_report':
        await this.sendReport(user._id, message, aiData);
        break;
      case 'export_to_sheets':
        await this.exportToSheets(user._id, message, aiData);
        break;
      default:
        await this.sendHelpMessage(message);
    }
  }

  async exportToSheets(userId, message, aiData) {
    await message.reply('⏳ Sedang memproses... Laporan Anda akan diekspor ke Google Sheets.');
    try {
      // Ambil bulan dari pesan yang dibalas / pesan sekarang / targetDate dari AI
      let inferred = null;
      try {
        const quoted = await message.getQuotedMessage();
        if (quoted?.body) inferred = parseMonthYearFromText(quoted.body);
      } catch {}
      if (!inferred) inferred = parseMonthYearFromText(message.body);

      const targetDate = inferred
        ? new Date(inferred.year, inferred.month, 1)
        : aiData?.targetDate
          ? new Date(aiData.targetDate)
          : dateFromMessageOrNow(message);

      const nowForExport = dateFromMessageOrNow(message);
      const {y:ty,m:tm} = _ymInTZ(targetDate);
      const {y:ny,m:nm} = _ymInTZ(nowForExport);
      const isCurrentMonthExport = (ty===ny && tm===nm);

      const startDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
      const endDate   = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0);

      const transactions = await Transaction.find({
        userId,
        createdAt: { $gte: startDate, $lte: endDate }
      }).sort({ createdAt: 'asc' });

      if (transactions.length === 0) {
        const monthName = targetDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: TZ });
        await message.reply(`📖 Tidak ada transaksi yang ditemukan untuk periode ${monthName}.`);
        return;
      }

      const serviceAccountAuth = new JWT({
        email: creds.client_email,
        key: creds.private_key.replace(/\\n/g, '\n'),
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
      });

      const doc = new GoogleSpreadsheet(process.env.GOOGLE_SHEET_ID, serviceAccountAuth);
      await doc.loadInfo();

      const month = String(targetDate.getMonth() + 1).padStart(2, '0');
      const year  = String(targetDate.getFullYear()).slice(-2);
      const sheetTitle = `Laporan Keuanganku ${month}/${year}`;

      let sheet = doc.sheetsByTitle[sheetTitle];
      if (!sheet) {
        sheet = await doc.addSheet({ title: sheetTitle });

        // Urutkan tab secara kronologis
        const allSheetTitles = Object.keys(doc.sheetsByTitle);
        let desiredIndex = 0;
        for (const title of allSheetTitles) {
          const m = title.match(/(\d{2})\/(\d{2})$/);
          if (m) {
            const mm = parseInt(m[1], 10) - 1;
            const yy = parseInt(m[2], 10) + 2000;
            if (yy < targetDate.getFullYear() || (yy === targetDate.getFullYear() && mm < targetDate.getMonth())) {
              desiredIndex++;
            }
          }
        }
        await sheet.updateProperties({ index: desiredIndex });
      }

      /* ===================== selain bulan berjalan ===================== */
      if (!isCurrentMonthExport) {
        await sheet.clear();

        const headerValues = ['No.','Tanggal', 'Tipe', 'Kategori', 'Keterangan', 'Jumlah'];
        await sheet.setHeaderRow(headerValues);

        const rows = transactions.map((tx, idx) => ({
          'No.': idx + 1,
          'Tanggal':  toTZ(tx.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ }),
          'Tipe':      tx.type === 'income' ? 'Pemasukan' : 'Pengeluaran',
          'Kategori':  tx.category,
          'Keterangan':tx.description,
          'Jumlah':    Number(tx.amount)
        }));
        await sheet.addRows(rows);

        // Auto “Convert to table” untuk data transaksi saja
        await _autoConvertToTable(sheet, headerValues.length, rows.length);

        const totalIncome  = transactions.filter(t => t.type === 'income' ).reduce((s, t) => s + t.amount, 0);
        const totalExpense = transactions.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
        const balance      = totalIncome - totalExpense;

        await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'',                  'Jumlah':'' });
        await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'Total Pemasukan',  'Jumlah': Number(totalIncome)  });
        await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'Total Pengeluaran','Jumlah': Number(totalExpense) });
        await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'Saldo Akhir',      'Jumlah': Number(balance)      });

        await sheet.loadCells(`A1:F${rows.length + 6}`);
        const headerColors = ['#d9ead3', '#fce5cd', '#fff2cc', '#d9d2e9', '#f4cccc', '#cfe2f3'];
        for (let i = 0; i < headerValues.length; i++) {
          const cell = sheet.getCell(0, i);
          cell.textFormat = { bold: true };
          cell.backgroundColorStyle = { rgbColor: this._hexToRgb(headerColors[i]) };
        }
        await _centerHeaders(sheet, headerValues.length);

        for (let r = 1; r <= rows.length; r++) sheet.getCell(r, 1).horizontalAlignment = 'LEFT';
        for (let r = 1; r <= rows.length; r++) sheet.getCell(r, 5).numberFormat = { type: 'CURRENCY', pattern: '"Rp"#,##0' };

        const borderStyle = { style: 'SOLID', width: 1, colorStyle: { rgbColor: { red: 0.8, green: 0.8, blue: 0.8 } } };
        for (let i = 0; i < rows.length + 6; i++) {
          for (let j = 0; j < headerValues.length; j++) {
            const cell = sheet.getCell(i, j);
            cell.borders = { top: borderStyle, bottom: borderStyle, left: borderStyle, right: borderStyle };
          }
        }
        await sheet.saveUpdatedCells();

        await _formatNoColumn(sheet, rows.length);
        await _fixColumnLayout(sheet, headerValues, 4);
        await _formatTotalsRobust(sheet, 4, 5, 1, rows.length + 8);
        await _shrinkNextEmptyColumn(sheet, headerValues.length);
        await _mergeSaldoAkhir(sheet, rows.length, false);

        const sheetLink = `https://docs.google.com/spreadsheets/d/${process.env.GOOGLE_SHEET_ID}`;
        await message.reply(`✅ Berhasil! ${rows.length} transaksi telah diekspor ke tab "${sheetTitle}".\n\nLihat di sini:\n${sheetLink}`);
        return;
      }

      /* ===================== bulan berjalan ===================== */
      await sheet.clear();
      const headerValues = ['No.','Tanggal', 'Jam', 'Tipe', 'Kategori', 'Keterangan', 'Jumlah'];
      await sheet.setHeaderRow(headerValues);

      const rows = transactions.map((tx, idx) => ({
        'No.': idx + 1,
        'Tanggal':  toTZ(tx.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ }),
        'Jam':      toTZ(tx.createdAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TZ }),
        'Tipe':     tx.type === 'income' ? 'Pemasukan' : 'Pengeluaran',
        'Kategori': tx.category,
        'Keterangan': tx.description,
        'Jumlah':    Number(tx.amount)
      }));
      await sheet.addRows(rows);

      // Auto “Convert to table”
      await _autoConvertToTable(sheet, headerValues.length, rows.length);

      const totalIncome  = transactions.filter(t => t.type === 'income' ).reduce((sum, t) => sum + t.amount, 0);
      const totalExpense = transactions.filter(t => t.type === 'expense').reduce((sum, t) => sum + t.amount, 0);
      const balance = totalIncome - totalExpense;

      await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Jam':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'Total Pemasukan',  'Jumlah': Number(totalIncome)  });
      await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Jam':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'Total Pengeluaran','Jumlah': Number(totalExpense) });
      await sheet.addRow({ 'No.':'', 'Tanggal':'', 'Jam':'', 'Tipe':'', 'Kategori':'', 'Keterangan':'Saldo Akhir',      'Jumlah': Number(balance)      });

      await sheet.loadCells(`A1:G${rows.length + 5}`);

      const headerColors2 = ['#d9ead3', '#fce5cd', '#c9daf8', '#fff2cc', '#d9d2e9', '#f4cccc', '#cfe2f3'];
      for (let i = 0; i < headerValues.length; i++) {
        const cell = sheet.getCell(0, i);
        cell.textFormat = { bold: true };
        cell.backgroundColorStyle = { rgbColor: this._hexToRgb(headerColors2[i]) };
      }
      await _centerHeaders(sheet, headerValues.length);

      for (let r = 1; r <= rows.length; r++) sheet.getCell(r, 1).horizontalAlignment = 'LEFT';
      for (let r = 1; r <= rows.length; r++) sheet.getCell(r, 6).numberFormat = { type: 'CURRENCY', pattern: '"Rp"#,##0' };

      const borderStyle2 = { style: 'SOLID', width: 1, colorStyle: { rgbColor: { red: 0.8, green: 0.8, blue: 0.8 } } };
      for (let i = 0; i < rows.length + 5; i++) {
        for (let j = 0; j < headerValues.length; j++) {
          const cell = sheet.getCell(i, j);
          cell.borders = { top: borderStyle2, bottom: borderStyle2, left: borderStyle2, right: borderStyle2 };
        }
      }
      await sheet.saveUpdatedCells();

      await _formatNoColumn(sheet, rows.length);
      await _fixColumnLayout(sheet, headerValues, 5);
      await _formatTotalsRobust(sheet, 5, 6, 1, rows.length + 8);
      await _shrinkNextEmptyColumn(sheet, headerValues.length);
      await _mergeSaldoAkhir(sheet, rows.length, true);

      const sheetLink = `https://docs.google.com/spreadsheets/d/${process.env.GOOGLE_SHEET_ID}`;
      await message.reply(`✅ Berhasil! ${rows.length} transaksi telah diekspor ke tab "${sheetTitle}".\n\nLihat di sini:\n${sheetLink}`);

    } catch (error) {
      console.error("❌ Google Sheets Export Error:", error);
      await message.reply("❌ Gagal mengekspor. Pastikan ID Sheet & setup kredensial sudah benar.");
    }
  }

  _hexToRgb(hex) {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    return result ? {
      red: parseInt(result[1], 16) / 255,
      green: parseInt(result[2], 16) / 255,
      blue: parseInt(result[3], 16) / 255,
    } : null;
  }

  async addTransaction(userId, type, data, message) {
    // === NEW: Auto-isi dari teks + fallback multi-turn ===
    if (!data.targetDate) {
      const autoDate = inferTargetDateFromText(message.body, message);
      if (autoDate) data.targetDate = autoDate;
    }
    if (!data.amount) {
      const autoAmt = parseAmountFromTextID(message.body);
      if (autoAmt) data.amount = autoAmt;
    }
    if (!data.category) {
      const autoCat = inferCategoryFromText(message.body, type);
      data.category = autoCat || 'Lainnya';
    }
    if (!data.amount) {
      this._pendingInput.set(message.from, {
        type,
        originalText: message.body,
        base: {
          category: data.category || null,
          description: data.description || '',
          targetDate: data.targetDate || null
        }
      });
      await message.reply('ℹ️ Oke, tanggal & kategori sudah dicatat. Balas *nominalnya saja*, contoh: 120rb / 1.2jt / 120000.');
      return;
    }

    // --- VALIDASI LAMA (dipertahankan) ---
    if (!data.amount || !data.category) {
      await message.reply('❌ Format tidak lengkap. Contoh: "Pemasukan 100000 gaji"');
      return;
    }

    try {
      // FIX jam: gabungkan tanggal AI dengan jam pesan, & dukung jam eksplisit
      let transactionDate;
      if (data.targetDate) {
        const base = _combineDateWithMessageTime(data.targetDate, message);
        if (_hasRelativeTodayWords(message.body)) {
          const msgLocal = dateFromMessageOrNow(message);
          base.setHours(msgLocal.getHours(), msgLocal.getMinutes(), msgLocal.getSeconds(), 0);
        }
        transactionDate = base;
      } else {
        transactionDate = dateFromMessageOrNow(message);
      }
      const explicitTime = parseExplicitTimeFromText(message.body);
      if (explicitTime) {
        transactionDate.setHours(explicitTime.hour, explicitTime.minute, 0, 0);
      }

      const transaction = new Transaction({
        userId, type,
        amount: data.amount,
        category: data.category,
        description: data.description || '',
        createdAt: transactionDate,
        date: transactionDate
      });
      await transaction.save();

      const typeText = type === 'income' ? 'Pemasukan' : 'Pengeluaran';
      const formattedAmount = `Rp${data.amount.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;

      const monthYearHeader = transactionDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: TZ }).toUpperCase();
      const formattedDate = transactionDate.toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ });
      const formattedTime = transactionDate.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TZ });
      const timestamp = `${formattedDate} (${formattedTime})`;

      const now = dateFromMessageOrNow(message);
      const {y:ty,m:tm} = _ymInTZ(transactionDate);
      const {y:ny,m:nm} = _ymInTZ(now);
      const isCurrentMonth = (ty===ny && tm===nm);

      let responseText = `*(${monthYearHeader})*
✅ *${typeText} berhasil dicatat!*
🗓️ *Tanggal:* ${timestamp}
💰 *Jumlah:* ${formattedAmount}
📂 *Kategori:* ${data.category}
📝 *Keterangan:* ${data.description || '-'}`;

      if (!isCurrentMonth) {
        responseText = responseText.replace(` (${formattedTime})`, '');
      }

      const replyMessage = await message.reply(responseText);
      transaction.messageId = replyMessage.id._serialized;
      await transaction.save();

    } catch (error) {
      console.error('❌ Add Transaction Error:', error);
      await message.reply('❌ Gagal menyimpan transaksi. Coba lagi!');
    }
  }

  async sendBalance(userId, message) {
    try {
      const incomeResult = await Transaction.aggregate([
        { $match: { userId, type: 'income' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]);
      const expenseResult = await Transaction.aggregate([
        { $match: { userId, type: 'expense' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]);
      const totalIncome  = incomeResult[0]?.total || 0;
      const totalExpense = expenseResult[0]?.total || 0;
      const balance = totalIncome - totalExpense;

      const formattedIncome  = `Rp${totalIncome.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;
      const formattedExpense = `Rp${totalExpense.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;
      const formattedBalance = `Rp${balance.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;

      const response = `*📊 RINGKASAN KEUANGAN ANDA*
📈 *Total Pemasukan:* ${formattedIncome}
📉 *Total Pengeluaran:* ${formattedExpense}
---------------------------------
💳 *Saldo Akhir:* ${formattedBalance}
${balance < 0 ? '⚠️ *Awas! Saldo minus.*' : '✅ *Keuangan Anda sehat.*'}`;
      await message.reply(response);
    } catch (error) {
      console.error('❌ Send Balance Error:', error);
      await message.reply('❌ Gagal mengambil data saldo.');
    }
  }

  async sendReport(userId, message, aiData) {
    try {
      const targetDate = aiData.targetDate ? new Date(aiData.targetDate) : dateFromMessageOrNow(message);

      const startDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
      const endDate   = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0);

      const query = Transaction.find({
        userId,
        createdAt: { $gte: startDate, $lte: endDate }
      }).sort({ createdAt: -1 });

      const now = dateFromMessageOrNow(message);
      const {y:ty,m:tm} = _ymInTZ(targetDate);
      const {y:ny,m:nm} = _ymInTZ(now);
      const isCurrentMonth = (ty===ny && tm===nm);
      const isFullReportRequest = aiData.action === 'get_full_report';
      const isFullReport = isFullReportRequest || !isCurrentMonth;

      if (!isFullReport) query.limit(10);

      const transactions = await query;

      if (transactions.length === 0) {
        await message.reply('📖 Tidak ada transaksi yang ditemukan untuk periode tersebut.');
        return;
      }

      const monthYearHeader = targetDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: TZ }).toUpperCase();
      const title = isFullReport ? `*📜 SEMUA TRANSAKSI ANDA BULAN ${monthYearHeader}*` : `*📜 10 TRANSAKSI TERAKHIR BULAN ${monthYearHeader}*`;
      let report = `${title}\n\n`;

      transactions.forEach((tx, index) => {
        const emoji = tx.type === 'income' ? '🟢' : '🔴';
        const dLocal = toTZ(tx.createdAt);
        const date = dLocal.toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ });
        const time = dLocal.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TZ });
        const timestamp = isFullReport ? `(${date})` : `(${date} - ${time})`;
        const formattedAmount = `Rp${tx.amount.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;
        report += `${index + 1}. ${emoji} *${tx.category}* - ${formattedAmount}\n_Desc: ${tx.description || '-'}_ ${timestamp}\n\n`;
      });

      const MAX_LENGTH = 4096;
      let repMsg;
      if (report.length > MAX_LENGTH) {
        await message.reply(`${title}\n\nLaporan Anda terlalu panjang dan akan dikirim dalam beberapa bagian.`);
        for (let i = 0; i < report.length; i += MAX_LENGTH) {
          const chunk = report.substring(i, i + MAX_LENGTH);
          repMsg = await this.client.sendMessage(message.from, chunk);
        }
      } else {
        repMsg = await message.reply(report);
      }

      // NEW: simpan mapping laporan terakhir (untuk batch hapus / edit)
      this._lastReportMap.set(message.from, {
        ids: transactions.map(t => t._id.toString()),
        isFullReport,
        targetDate: targetDate.toISOString(),
        userId,
        reportMessageId: repMsg?.id?._serialized || null,
      });

    } catch (error) {
      console.error('❌ Send Report Error:', error);
      await message.reply('❌ Gagal membuat laporan.');
    }
  }

  // NEW: batch hapus berdasarkan nomor di laporan terakhir
  async _handleBatchDeleteFromReport(userId, message, indices) {
    const ctx = this._lastReportMap.get(message.from);
    if (!ctx || !ctx.ids || !ctx.ids.length) {
      await message.reply('ℹ️ Tidak ada konteks laporan terakhir. Minta laporan dulu, lalu ketik: "hapus no 1,3,6".');
      return;
    }
    const toDeleteIds = [];
    const invalid = [];
    indices.forEach(i => {
      const idx = i - 1;
      if (idx >= 0 && idx < ctx.ids.length) toDeleteIds.push(ctx.ids[idx]);
      else invalid.push(i);
    });
    if (!toDeleteIds.length) {
      await message.reply('❌ Nomor yang dipilih tidak valid untuk laporan terakhir.');
      return;
    }

    await Transaction.deleteMany({ _id: { $in: toDeleteIds }, userId });

    let note = `🗑️ Berhasil menghapus ${toDeleteIds.length} transaksi`;
    if (invalid.length) note += ` (abaikan nomor tidak valid: ${invalid.join(', ')})`;
    await message.reply(note + '. Mengirim laporan terbaru…');

    // kirim ulang laporan terbaru dengan konteks yang sama
    await this.sendReport(userId, message, {
      action: ctx.isFullReport ? 'get_full_report' : 'get_report',
      targetDate: ctx.targetDate
    });
  }

  // NEW: batch edit berdasarkan nomor di laporan terakhir (nominal & jam)
  async _handleBatchEditFromReport(userId, message, be) {
    const ctx = this._lastReportMap.get(message.from);
    if (!ctx || !ctx.ids || !ctx.ids.length) {
      await message.reply('ℹ️ Tidak ada konteks laporan terakhir. Minta laporan dulu, lalu ketik: "edit no 2 jadi 200rb" atau "edit no 2 dan 3, masing 01:30 dan 09:20".');
      return;
    }
    const indices = be.indices || [];
    if (!indices.length) {
      await message.reply('❌ Tidak ada nomor yang terdeteksi untuk diedit.');
      return;
    }

    const amounts = (be.amounts || []).filter(a => typeof a === 'number' && !Number.isNaN(a));
    const times   = (be.times   || []).filter(t => t && typeof t.hour==='number' && typeof t.minute==='number');

    const updates = [];

    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i] - 1;
      if (idx < 0 || idx >= ctx.ids.length) continue;
      const txId = ctx.ids[idx];

      const update = {};
      const amt = amounts[i] ?? amounts[0] ?? null;
      if (amt) update.amount = amt;

      const tim = times[i] ?? times[0] ?? null;
      if (tim) {
        const txNow = await Transaction.findById(txId);
        const base = new Date(txNow.createdAt);
        base.setHours(tim.hour, tim.minute, 0, 0);
        update.createdAt = base;
        update.date = base;
      }

      if (Object.keys(update).length === 0) continue;

      await Transaction.findByIdAndUpdate(txId, update);
      const tx = await Transaction.findById(txId);

      const typeText = tx.type === 'income' ? 'Pemasukan' : 'Pengeluaran';
      const formattedAmount = `Rp${tx.amount.toLocaleString('id-ID').replace(/Rp\s/g, '')}`;
      const monthYearHeader = toTZ(tx.createdAt).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: TZ }).toUpperCase();
      const formattedDate = toTZ(tx.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ });
      const formattedTime = toTZ(tx.createdAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TZ });
      const now = dateFromMessageOrNow(message);
      const {y:cy,m:cm} = _ymInTZ(tx.createdAt);
      const {y:ny,m:nm} = _ymInTZ(now);
      const isCurrentMonth = (cy===ny && cm===nm);
      const ts = isCurrentMonth ? `${formattedDate} (${formattedTime})` : `${formattedDate}`;

      const reply = await message.reply(`*(${monthYearHeader})*\n✅ *${typeText} berhasil diupdate!*\n🗓️ *Tanggal:* ${ts}\n💰 *Jumlah:* ${formattedAmount}\n📂 *Kategori:* ${tx.category}\n📝 *Keterangan:* ${tx.description || '-'}`);
      tx.messageId = reply.id._serialized;
      await tx.save();
      updates.push(txId);
    }

    if (!updates.length) {
      await message.reply('ℹ️ Tidak ada perubahan yang dilakukan. Sertakan nominal (mis. 20rb) atau jam (mis. 01:30am).');
      return;
    }

    await message.reply('🔁 Mengirim laporan terbaru…');
    await this.sendReport(userId, message, {
      action: ctx.isFullReport ? 'get_full_report' : 'get_report',
      targetDate: ctx.targetDate
    });
  }

  async sendHelpMessage(message) {
    const helpText = `*🤖 SELAMAT DATANG DI FINANCE BOT*
*PANDUAN PENGGUNAAN*

*📝 Format Pesan:*
- "Pemasukan 500000 gaji"
- "Pengeluaran 50000 makan siang"
- "Berapa saldo saya?"
- "Laporan transaksi"
- "Laporan lengkap"
- "Ekspor ke sheets"

*Bisa juga kalimat natural:*
- "Mei tgl 24 aku dapat pemasukan dari lembur" → bot akan minta nominalnya.

*✏️ Edit/Hapus cepat (reply/tag pesan transaksi):*
- "Edit jadi 200rb"
- "Edit kategori Minuman"
- "Keterangan: beli kopi di Lazada"
- "Edit jam 09:20"
- "Hapus ini"

*🗑️ Batch hapus dari laporan terakhir:*
- "Hapus no 1,3,6" atau "hapus 2-4"

*✏️ Batch edit nominal/jam dari laporan terakhir:*
- "Edit no 2 jadi 200rb"
- "Edit jam nya no 3 dan 2 masing masing jam 01:30am dan 09:20am"
- "Edit 2=20rb, 3=40rb"

*💡 Contoh Kategori:*
📈 *Pemasukan:* gaji, bonus, freelance, investasi
📉 *Pengeluaran:* makanan, transport, belanja, tagihan 💸`;
    await message.reply(helpText);
  }

  async start() {
    console.log('🚀 Starting bot initialization...');
    await this.client.initialize();
  }

  async stop() {
    console.log('🛑 Stopping bot...');
    await this.client.destroy();
  }
}

module.exports = FinanceBot;