// ================================================================
//  app.js — Court Automation PWA  |  v8 (PWA Scanner by Vijay)
//  Changes:
//  - Signature updated to "PWA Scanner by Vijay"
//  - Persistent IndexedDB storage (navigator.storage.persist() + boot count sync)
//  - Manual Entry DB Search radio (Vehicle No. / Challan No.) for targeted column lookup
//  - Original CNR Number / Case Number input behavior preserved
// ================================================================
'use strict';

const APP_VERSION = 'v12';

// ── Firebase state ───────────────────────────────────────────────
let db             = null;
let presenceRef    = null;
let connRef        = null;
let appControlRef  = null;
let pcOnline       = false;
let fbReady        = false;
let fbConnected    = false;
let isSyncing      = false;
let reconnectTimer = null;

// ── Hardcoded Firebase defaults ──────────────────────────────────
const FB_DEFAULTS = {
  url   : 'https://court-automation-2-default-rtdb.firebaseio.com/',
  apiKey: 'AIzaSyBrgmFp4EXnO7Bb358fZdydk5HpI1UGS3o',
};

let FB_URL    = FB_DEFAULTS.url;
let FB_APIKEY = FB_DEFAULTS.apiKey;
let FB_PREFIX = '/automation';

const FB_WRITE_TIMEOUT_MS = 10000;
const DEFAULT_CNR_PREFIX     = 'UPBL04';
const DEFAULT_VEHICLE_PREFIX = 'UP60';
const DEFAULT_CHALLAN_PREFIX = 'UP';
const DEFAULT_PREFIXES       = [DEFAULT_CNR_PREFIX, DEFAULT_VEHICLE_PREFIX, DEFAULT_CHALLAN_PREFIX];
const SEARCH_TYPE_KEY        = 'ca_search_type';
const DB_COL_KEY             = 'ca_db_search_col';
const PREFIX_MODE_KEY        = 'ca_manual_prefix_mode';

function normalizePrefix(p) {
  let s = String(p || '/automation').trim();
  if (!s.startsWith('/')) s = '/' + s;
  return s.replace(/\/+$/, '') || '/automation';
}

const FB_PATH = () => ({
  presence    : `${FB_PREFIX}/system_status`,
  cnrQueue    : `${FB_PREFIX}/cnr_queue`,
  pendingScans: `${FB_PREFIX}/pending_scans`,
  devices     : `${FB_PREFIX}/devices`,
  appControl  : `${FB_PREFIX}/app_control`,
});

// ── Timeout helper for Firebase writes ───────────────────────────
function withTimeout(promise, ms = FB_WRITE_TIMEOUT_MS, label = 'Firebase timeout') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function restPushToPath(path, payload) {
  const base = String(FB_URL || FB_DEFAULTS.url).trim().replace(/\/+$/, '');
  const cleanPath = String(path || '').replace(/^\/+/, '');
  const endpoint = `${base}/${cleanPath}.json`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
  try {
    const res = await fetch(endpoint, {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${errTxt ? ': ' + errTxt.slice(0, 80) : ''}`);
    }
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── App state ─────────────────────────────────────────────────────
let scanCount      = 0;
let qrScanner      = null;
let scannerRunning = false;
let continuousMode = false;
let lastCode       = '';
let lastScanTime   = 0;
const SCAN_DEBOUNCE = 3000;
let   scanLocked    = false;
const SCAN_LOCK_MS  = 1500;

// Offline-first local queue + pairing session
let localPendingQueue = [];
let activeSession     = null;
const LPQ_KEY         = 'pwa_local_pending_queue';
const SESSION_KEY     = 'pwa_active_session';
const RECENT_TAGS_KEY = 'ca_recent_tags';
const DB_CHECK_KEY    = 'ca_db_check_mode';
const CSV_META_KEY    = 'ca_csv_db_meta';
const DEVICE_ID_KEY   = 'ca_device_id';

// ── DOM ───────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

// ================================================================
//  DEVICE TELEMETRY & REMOTE APP CONTROL (UP / DOWN)
// ================================================================
function getOrCreateDeviceId() {
  let id = '';
  try { id = localStorage.getItem(DEVICE_ID_KEY) || ''; } catch(_) {}
  if (!id) {
    const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
    const ts   = Date.now().toString(36).toUpperCase();
    id = `DEV_${ts}_${rand}`;
    try { localStorage.setItem(DEVICE_ID_KEY, id); } catch(_) {}
  }
  const el = $('cfgDeviceId');
  if (el) el.textContent = id;
  return id;
}

function registerDeviceTelemetry() {
  if (!db || !fbReady) return;
  const deviceId = getOrCreateDeviceId();
  const devRef = db.ref(`${FB_PATH().devices}/${deviceId}`);
  const tsVal = (firebase?.database?.ServerValue?.TIMESTAMP) || Date.now();

  const payload = {
    deviceId      : deviceId,
    appName       : 'PWA Scanner by Vijay',
    appVersion    : APP_VERSION,
    online        : true,
    platform      : navigator.platform || 'unknown',
    screen        : `${window.screen?.width || 0}x${window.screen?.height || 0}`,
    userAgent     : String(navigator.userAgent || '').slice(0, 140),
    pairedSession : activeSession || 'none',
    lastSeen      : tsVal,
  };

  try {
    devRef.onDisconnect().update({
      online  : false,
      lastSeen: tsVal,
    });
    devRef.update(payload).catch(err => {
      console.warn('[PWA] Device telemetry write skipped:', err.message);
    });
  } catch (err) {
    console.warn('[PWA] Device telemetry error:', err.message);
  }
}

function startAppControlListener() {
  if (!db) return;
  if (appControlRef) appControlRef.off();
  appControlRef = db.ref(FB_PATH().appControl);
  appControlRef.on('value', snap => {
    const val = snap.val();
    const overlay = $('appDisabledOverlay');
    const msgEl   = $('appDisabledMsg');
    if (!overlay) return;

    if (val && val.enabled === false) {
      if (msgEl) {
        msgEl.textContent = val.message || 'यह ऐप अभी एडमिन द्वारा बंद किया गया है।';
      }
      overlay.classList.add('show');
      if (scannerRunning) stopCamera();
    } else {
      overlay.classList.remove('show');
    }
  }, err => {
    console.warn('[PWA] app_control listener warning:', err.message);
  });
}

// ================================================================
//  INDEXEDDB — PERSISTENT VEHICLE & CHALLAN CSV DATABASE
// ================================================================
const IDB_NAME    = 'CourtAutomationCSV_DB';
const IDB_VERSION = 1;
const IDB_STORE   = 'challans';
let   idbInstance = null;

async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const granted = await navigator.storage.persist();
      console.log('[PWA] Persistent storage:', granted ? 'granted' : 'best-effort');
    }
  } catch(_) {}
}

function openCsvIDB() {
  if (idbInstance) return Promise.resolve(idbInstance);
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error('IndexedDB आपके ब्राउज़र में सपोर्ट नहीं है।'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = e => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains(IDB_STORE)) {
        const store = database.createObjectStore(IDB_STORE, { keyPath: 'id', autoIncrement: true });
        store.createIndex('vehicleNo', 'v', { unique: false });
        store.createIndex('challanNo', 'c', { unique: false });
      }
    };
    req.onsuccess = e => {
      idbInstance = e.target.result;
      resolve(idbInstance);
    };
    req.onerror = e => reject(e.target.error || new Error('IndexedDB open failed'));
  });
}

async function getActualIdbCount() {
  try {
    const database = await openCsvIDB();
    return await new Promise((resolve) => {
      const tx  = database.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).count();
      req.onsuccess = e => resolve(e.target.result || 0);
      req.onerror   = () => resolve(0);
    });
  } catch(_) {
    return 0;
  }
}

function normKey(val) {
  return String(val || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isVehicleNumber(str) {
  return /^[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}$/.test(normKey(str));
}

function isChallan20(str) {
  return /^UP\d{18}$/.test(normKey(str));
}

function getCsvMeta() {
  try {
    const raw = localStorage.getItem(CSV_META_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch(_) { return null; }
}

async function syncCsvStatsFromIDB() {
  const actualCount = await getActualIdbCount();
  let meta = getCsvMeta();
  if (actualCount > 0 && (!meta || meta.count !== actualCount)) {
    meta = {
      count    : actualCount,
      fileName : meta?.fileName || 'Saved CSV',
      updatedAt: meta?.updatedAt || new Date().toLocaleString('en-IN', { timeZone:'Asia/Kolkata', hour12:true }),
    };
    try { localStorage.setItem(CSV_META_KEY, JSON.stringify(meta)); } catch(_) {}
  } else if (actualCount === 0 && meta) {
    localStorage.removeItem(CSV_META_KEY);
    meta = null;
  }
  updateCsvStatsUI(meta);
}

function updateCsvStatsUI(passedMeta) {
  const meta   = passedMeta !== undefined ? passedMeta : getCsvMeta();
  const status = $('csvDbStatusLabel');
  const count  = $('csvDbCountLabel');
  const time   = $('csvDbTimeLabel');
  if (!status || !count || !time) return;
  if (meta && meta.count > 0) {
    status.textContent = '🟢 Ready (' + (meta.fileName || 'CSV') + ')';
    status.style.color = 'var(--green)';
    count.textContent  = Number(meta.count).toLocaleString('en-IN') + ' rows';
    time.textContent   = meta.updatedAt || '—';
  } else {
    status.textContent = '⚪ कोई CSV अपलोड नहीं है';
    status.style.color = 'var(--slate-600)';
    count.textContent  = '0';
    time.textContent   = '—';
  }
}

async function clearCsvDatabase() {
  const database = await openCsvIDB();
  await new Promise((resolve, reject) => {
    const tx  = database.transaction(IDB_STORE, 'readwrite');
    const req = tx.objectStore(IDB_STORE).clear();
    req.onsuccess = () => resolve();
    req.onerror   = e => reject(e.target.error);
  });
  localStorage.removeItem(CSV_META_KEY);
  updateCsvStatsUI(null);
}

function parseCsvRow(line, sep) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === sep && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function detectCsvColumns(headers) {
  const norm = headers.map(h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
  const findIdx = (patterns) => {
    for (const p of patterns) {
      const idx = norm.findIndex(h => h === p);
      if (idx !== -1) return idx;
    }
    for (const p of patterns) {
      const idx = norm.findIndex(h => h.includes(p));
      if (idx !== -1) return idx;
    }
    return -1;
  };
  return {
    vehIdx    : findIdx(['vehiclenumber', 'vehicleno', 'vehno', 'vehicle', 'regno', 'registrationno']),
    challanIdx: findIdx(['challannumber', 'challanno', 'challan', 'challanid']),
    courtIdx  : findIdx(['courtname', 'court', 'courtcomplex', 'courttitle']),
  };
}

function insertCsvBatch(database, batch) {
  return new Promise((resolve, reject) => {
    const tx    = database.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    for (let i = 0; i < batch.length; i++) {
      store.add(batch[i]);
    }
    tx.oncomplete = () => resolve();
    tx.onerror    = e => reject(e.target.error || new Error('Batch insert failed'));
  });
}

async function importCsvFile(file) {
  const prog    = $('csvProg');
  const bar     = $('csvBar');
  const lbl     = $('csvProgLabel');
  const input   = $('csvDbInput');
  prog.classList.add('show');
  bar.style.width = '5%';
  lbl.textContent = 'CSV फ़ाइल पढ़ी जा रही है…';
  if (input) input.disabled = true;

  await requestPersistentStorage();

  try {
    const text = await file.text();
    const cleanText = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
    const lines = cleanText.split(/\r?\n/);
    if (lines.length < 2) throw new Error('CSV में डेटा नहीं मिला।');

    const headerLine = lines[0];
    const sep = (headerLine.split(',').length >= headerLine.split(';').length) ? ',' : ';';
    const headers = parseCsvRow(headerLine, sep);
    const cols = detectCsvColumns(headers);

    if (cols.vehIdx === -1 && cols.challanIdx === -1) {
      throw new Error('Vehicle Number या Challan Number कॉलम नहीं मिला। हेडर जाँचें।');
    }

    lbl.textContent = 'पुराना डेटा साफ हो रहा है…';
    bar.style.width = '10%';
    const database = await openCsvIDB();
    await clearCsvDatabase();

    const totalLines = lines.length - 1;
    const CHUNK_SIZE = 4000;
    let batch = [];
    let savedCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      const row = parseCsvRow(line, sep);
      const rawV = cols.vehIdx     !== -1 ? (row[cols.vehIdx]     || '') : '';
      const rawC = cols.challanIdx !== -1 ? (row[cols.challanIdx] || '') : '';
      const rawK = cols.courtIdx   !== -1 ? (row[cols.courtIdx]   || '') : '';

      const vNorm = normKey(rawV);
      const cNorm = normKey(rawC);
      if (!vNorm && !cNorm) continue;

      batch.push({
        v  : vNorm,
        c  : cNorm,
        vr : rawV.trim().toUpperCase(),
        cr : rawC.trim().toUpperCase(),
        ct : rawK.trim() || '—',
      });

      if (batch.length >= CHUNK_SIZE) {
        await insertCsvBatch(database, batch);
        savedCount += batch.length;
        batch = [];
        const pct = Math.min(98, 10 + Math.round((i / totalLines) * 88));
        bar.style.width = pct + '%';
        lbl.textContent = `Saving… ${savedCount.toLocaleString('en-IN')} rows (${pct}%)`;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    if (batch.length) {
      await insertCsvBatch(database, batch);
      savedCount += batch.length;
      batch = [];
    }

    const meta = {
      count    : savedCount,
      fileName : file.name,
      updatedAt: new Date().toLocaleString('en-IN', { timeZone:'Asia/Kolkata', hour12:true }),
    };
    localStorage.setItem(CSV_META_KEY, JSON.stringify(meta));
    updateCsvStatsUI(meta);

    bar.style.width = '100%';
    lbl.textContent = `✅ Complete! ${savedCount.toLocaleString('en-IN')} records saved.`;
    toast(`✅ ${savedCount.toLocaleString('en-IN')} CSV records सेव हो गए!`, 'ok', 4000);
    setTimeout(() => prog.classList.remove('show'), 2500);
  } catch (err) {
    lbl.textContent = '❌ Error: ' + err.message;
    toast('❌ CSV Error: ' + err.message, 'err', 5000);
    setTimeout(() => prog.classList.remove('show'), 3500);
  } finally {
    if (input) { input.disabled = false; input.value = ''; }
  }
}

async function queryCsvDatabase(rawQuery, forcedCol = null) {
  const key = normKey(rawQuery);
  if (!key) return { query: rawQuery, key: '', type: 'unknown', rows: [] };

  const actualCount = await getActualIdbCount();
  if (!actualCount) {
    return { query: rawQuery, key, type: 'no_db', rows: [] };
  }

  const database = await openCsvIDB();
  const readByIndex = (indexName, k) => new Promise((resolve, reject) => {
    const tx  = database.transaction(IDB_STORE, 'readonly');
    const idx = tx.objectStore(IDB_STORE).index(indexName);
    const req = idx.getAll(IDBKeyRange.only(k));
    req.onsuccess = e => resolve(e.target.result || []);
    req.onerror   = e => reject(e.target.error);
  });

  if (forcedCol === 'vehicle') {
    const rows = await readByIndex('vehicleNo', key);
    return { query: rawQuery, key, type: 'vehicle', rows };
  }
  if (forcedCol === 'challan') {
    const rows = await readByIndex('challanNo', key);
    return { query: rawQuery, key, type: 'challan', rows };
  }

  if (isChallan20(key)) {
    const rows = await readByIndex('challanNo', key);
    return { query: rawQuery, key, type: 'challan', rows };
  }
  if (isVehicleNumber(key)) {
    const rows = await readByIndex('vehicleNo', key);
    return { query: rawQuery, key, type: 'vehicle', rows };
  }

  let rows = await readByIndex('vehicleNo', key);
  if (rows.length) return { query: rawQuery, key, type: 'vehicle', rows };
  rows = await readByIndex('challanNo', key);
  return { query: rawQuery, key, type: rows.length ? 'challan' : 'unknown', rows };
}

let lastDbMatchedRows       = [];
let lastManualDbMatchedRows = [];

function renderDbResultInto(res, ids, storeRowsCb) {
  const card       = $(ids.card);
  const title      = $(ids.title);
  const badge      = $(ids.badge);
  const body       = $(ids.body);
  const sendAllBtn = $(ids.sendAll);
  if (!card || !title || !badge || !body) return;

  card.style.display = 'block';
  body.textContent = '';

  if (res.type === 'no_db') {
    title.textContent = '🗄️ Database Empty';
    badge.className = 'db-badge empty';
    badge.textContent = 'No CSV';
    if (sendAllBtn) sendAllBtn.style.display = 'none';
    const msg = document.createElement('div');
    msg.className = 'info info-orange';
    msg.style.marginBottom = '0';
    msg.textContent = '⚠️ पहले Settings टैब में जाकर CSV फाइल अपलोड करें।';
    body.appendChild(msg);
    storeRowsCb([]);
    return;
  }

  const rows = res.rows || [];
  storeRowsCb(rows);

  if (!rows.length) {
    title.textContent = `🔍 ${res.key}`;
    badge.className = 'db-badge empty';
    badge.textContent = 'Not Found (0)';
    if (sendAllBtn) sendAllBtn.style.display = 'none';
    const msg = document.createElement('div');
    msg.style.cssText = 'font-size:12px;color:var(--slate-500);padding:6px 2px;';
    msg.textContent = '❌ यह नंबर अपलोड किए गए CSV डेटाबेस में नहीं मिला।';
    body.appendChild(msg);
    return;
  }

  title.textContent = `🚗 ${res.key}`;
  badge.className = 'db-badge found';
  badge.textContent = `${rows.length} Challan${rows.length > 1 ? 's' : ''} Found`;
  if (sendAllBtn) sendAllBtn.style.display = rows.length > 1 ? 'inline-flex' : 'none';

  const wrap = document.createElement('div');
  wrap.className = 'db-table-wrap';
  const tbl = document.createElement('table');
  tbl.className = 'db-table';

  const thead = document.createElement('thead');
  thead.innerHTML = '<tr><th>Vehicle No.</th><th>Challan No.</th><th>Court Name</th><th>Action</th></tr>';
  tbl.appendChild(thead);

  const tbody = document.createElement('tbody');
  rows.forEach(row => {
    const tr = document.createElement('tr');

    const tdV = document.createElement('td');
    tdV.className = 'mono';
    tdV.textContent = row.vr || row.v || '—';

    const tdC = document.createElement('td');
    tdC.className = 'mono';
    tdC.textContent = row.cr || row.c || '—';

    const tdCt = document.createElement('td');
    tdCt.textContent = row.ct || '—';

    const tdAct = document.createElement('td');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-green btn-xs';
    btn.textContent = '📤 Send';
    const challanToSend = row.c || row.cr || '';
    if (!challanToSend) btn.disabled = true;
    btn.addEventListener('click', () => {
      const activeTag = $('fileTag')?.value?.trim() || '';
      addToLocalQueue(challanToSend, activeTag, 'cnr');
      btn.textContent = '✅ Sent';
      btn.style.background = '#15803d';
    });
    tdAct.appendChild(btn);

    tr.appendChild(tdV);
    tr.appendChild(tdC);
    tr.appendChild(tdCt);
    tr.appendChild(tdAct);
    tbody.appendChild(tr);
  });

  tbl.appendChild(tbody);
  wrap.appendChild(tbl);
  body.appendChild(wrap);
}

async function runDbLookupAndShow(queryText, target = 'ocr', forcedCol = null) {
  try {
    const res = await queryCsvDatabase(queryText, forcedCol);
    if (target === 'manual') {
      renderDbResultInto(res, {
        card   : 'manualDbResultCard',
        title  : 'manualDbResultTitle',
        badge  : 'manualDbResultBadge',
        body   : 'manualDbResultBody',
        sendAll: 'manualDbSendAllBtn',
      }, rows => { lastManualDbMatchedRows = rows; });
    } else {
      renderDbResultInto(res, {
        card   : 'dbResultCard',
        title  : 'dbResultTitle',
        badge  : 'dbResultBadge',
        body   : 'dbResultBody',
        sendAll: 'dbSendAllBtn',
      }, rows => { lastDbMatchedRows = rows; });
    }
    return res;
  } catch (err) {
    toast('❌ DB Search Error: ' + err.message, 'err', 3000);
    return null;
  }
}

$('dbSendAllBtn')?.addEventListener('click', () => {
  if (!lastDbMatchedRows.length) return;
  const ocrTag = $('fileTag')?.value?.trim() || '';
  let sent = 0;
  lastDbMatchedRows.forEach(row => {
    const ch = row.c || row.cr || '';
    if (ch) { addToLocalQueue(ch, ocrTag, 'cnr'); sent++; }
  });
  if (sent) toast(`✅ ${sent} Challan(s) Queue में भेजे गए!`, 'ok', 3000);
});

$('manualDbSendAllBtn')?.addEventListener('click', () => {
  if (!lastManualDbMatchedRows.length) return;
  const tag = $('fileTag')?.value?.trim() || '';
  let sent = 0;
  lastManualDbMatchedRows.forEach(row => {
    const ch = row.c || row.cr || '';
    if (ch) { addToLocalQueue(ch, tag, 'cnr'); sent++; }
  });
  if (sent) toast(`✅ ${sent} Challan(s) Queue में भेजे गए!`, 'ok', 3000);
});

function isDbCheckOn() {
  try { return localStorage.getItem(DB_CHECK_KEY) === '1'; } catch(_) { return false; }
}

// ================================================================
//  LOCAL QUEUE HELPERS
// ================================================================
function lqLoad() {
  try { const raw = localStorage.getItem(LPQ_KEY); localPendingQueue = raw ? JSON.parse(raw) : []; }
  catch(_) { localPendingQueue = []; }
  updateQueueCounter();
}
function lqSave() {
  try { localStorage.setItem(LPQ_KEY, JSON.stringify(localPendingQueue)); } catch(_) {}
  updateQueueCounter();
}
function lqAdd(item)  { localPendingQueue.push(item); lqSave(); }
function lqClear()    { localPendingQueue = []; lqSave(); }
function updateQueueCounter() {
  const el = $('localQueueCount'); if (el) el.textContent = localPendingQueue.length;
}
function updateSessionStatus() {
  const el = $('sessionStatusLabel'); if (!el) return;
  if (activeSession) {
    el.textContent = '🟢 Paired: ' + activeSession.slice(-8);
    el.className   = 'lq-sub paired';
  } else {
    el.textContent = '⚪ Not paired — scan PC QR';
    el.className   = 'lq-sub unpaired';
  }
}
function loadSession() {
  activeSession = localStorage.getItem(SESSION_KEY) || null;
  updateSessionStatus();
}

// ── ⚡ Urgent Mode (sticky) ──
const URGENT_KEY = 'ca_urgent_mode';
function isUrgentOn() { try { return localStorage.getItem(URGENT_KEY) === '1'; } catch(_) { return false; } }
function initUrgentToggles() {
  const boxes = ['urgentToggleQr', 'urgentToggleOcr'].map(id => document.getElementById(id)).filter(Boolean);
  const paint = () => boxes.forEach(b => { b.checked = isUrgentOn(); const l = b.closest('.urgent-row'); if (l) l.classList.toggle('on', b.checked); });
  boxes.forEach(b => b.addEventListener('change', () => {
    try { localStorage.setItem(URGENT_KEY, b.checked ? '1' : '0'); } catch(_) {}
    paint();
    toast(b.checked ? '⚡ Urgent Mode ON — scans PC पर auto-search होंगे' : 'Urgent Mode OFF', b.checked ? 'warn' : 'ok', 2000);
  }));
  paint();
}
let urgentSyncTimer = null;
let pendingResync   = false;
function urgentAutoSend() {
  if (!activeSession) {
    toast('⚠️ Urgent ON है पर PC pair नहीं है — पहले PC का QR scan करें!', 'warn', 3500);
    return;
  }
  clearTimeout(urgentSyncTimer);
  urgentSyncTimer = setTimeout(() => { try { autoSyncLocalQueue(); } catch(_) {} }, 120);
}
function addToLocalQueue(cnr, tag, searchType) {
  const item = {
    cnr          : cnr.trim().toUpperCase(),
    tag          : tag || '',
    searchType   : searchType || 'cnr',
    timestamp    : Date.now(),
    formattedTime: new Date().toLocaleString('en-IN', { timeZone:'Asia/Kolkata', hour12:true }),
    status:'pending', source:'pwa',
  };
  if (isUrgentOn()) item.isUrgent = true;
  if (tag) saveRecentTag(tag);
  lqAdd(item);
  if (item.isUrgent) urgentAutoSend();
  toast('Queued: ' + item.cnr + ' (' + localPendingQueue.length + ' total)', 'ok', 2000);
}

// ================================================================
//  TAG ARRAYS & QUICK-TAP RECENT TAG CHIPS
// ================================================================
const commonTags = [
  'Summons / Notices (समन / नोटिस)',
  'Appearance (हाजिरी)',
  'Evidence (साक्ष्य / गवाही)',
  'Cross Examination (जिराह / प्रतिपरीक्षा)',
  'Reply / Objection (जवाब / आपत्ति)',
  'Misc. Application (प्रकीर्ण प्रार्थना पत्र)',
  'Interim Argument (अंतरिम बहस)',
  'Final Argument (अंतिम बहस)',
  'Order / Judgment (आदेश / निर्णय)',
  'Report Awaited (रिपोर्ट अप्राप्त / इंतज़ार)',
  'Await Record / LCR (अवर न्यायालय पत्रावली अप्राप्त)',
  'Sent for Mediation (मध्यस्थता हेतु प्रेषित)',
  'High Court Direction (माननीय उच्च न्यायालय का निर्देश)',
  'Action Plan (एक्शन प्लान)',
  'Urgent (अति आवश्यक)',
];

const civilTags = [
  'Written Statement - WS (प्रतिवाद पत्र / जवाबदावा)',
  'Framing of Issues (वाद बिंदु विरचन / तन्कीह)',
  'Injunction / Stay (निषेधाज्ञा / स्टे)',
  'Commission / Amin Report (कमीशन / अमीन रिपोर्ट)',
  'Replication (जवाब-उल-जवाब / प्रत्युत्तर)',
  'Ex-parte Hearing (एकपक्षीय सुनवाई)',
  'Ex-parte Order (एकपक्षीय आदेश)',
  'Execution (इजराय / डिक्री का निष्पादन)',
];

const criminalTags = [
  'BW Issued (जमानती वारंट जारी)',
  'NBW Issued (गैर-जमानती वारंट जारी)',
  'Framing of Charge (आरोप विरचन / चार्ज)',
  'Statement of Accused (अभियुक्त का बयान / 313 CrPC)',
  'Plaintiff Hostile (वादी पक्षद्रोही)',
  'Accused Hostile (अभियुक्त पक्षद्रोही)',
];

function getRecentTags() {
  try {
    const raw = localStorage.getItem(RECENT_TAGS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr) && arr.length) return arr;
  } catch(_) {}
  return [
    'Evidence (साक्ष्य / गवाही)',
    'Summons / Notices (समन / नोटिस)',
    'Final Argument (अंतिम बहस)',
    'Urgent (अति आवश्यक)',
  ];
}

function saveRecentTag(tag) {
  const t = String(tag || '').trim();
  if (!t) return;
  const list = getRecentTags().filter(x => x !== t);
  list.unshift(t);
  try { localStorage.setItem(RECENT_TAGS_KEY, JSON.stringify(list.slice(0, 4))); } catch(_) {}
  renderQuickTagChips();
}

function renderQuickTagChips() {
  const wrap = $('quickTagChips');
  if (!wrap) return;
  const cur = $('fileTag')?.value?.trim() || '';
  const tags = getRecentTags();
  wrap.textContent = '';
  tags.forEach(t => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quick-tag-chip' + (cur === t ? ' active' : '');
    btn.textContent = t.split(' (')[0];
    btn.title = t;
    btn.addEventListener('click', () => {
      $('fileTag').value = t;
      $('activeTagLabel').textContent = t;
      localStorage.setItem('ca_last_tag', t);
      renderQuickTagChips();
    });
    wrap.appendChild(btn);
  });
}

// ================================================================
//  updateTagList() — rebuilds <datalist> based on radio selection
// ================================================================
function updateTagList() {
  const selected = document.querySelector('input[name="caseType"]:checked')?.value || 'manual';
  const datalist = $('tagOptions');
  if (!datalist) return;

  let tags;
  if (selected === 'civil')         tags = [...commonTags, ...civilTags];
  else if (selected === 'criminal') tags = [...commonTags, ...criminalTags];
  else                              tags = [...commonTags];

  datalist.innerHTML = tags.map(t => `<option value="${t}"></option>`).join('');

  document.querySelectorAll('.ct-radio').forEach(el => {
    el.classList.remove('active-manual', 'active-civil', 'active-criminal');
  });
  const labelMap = { manual:'ctManualLabel', civil:'ctCivilLabel', criminal:'ctCriminalLabel' };
  const lbl = $(labelMap[selected]);
  if (lbl) lbl.classList.add(`active-${selected}`);

  const cur = $('fileTag')?.value || '';
  $('activeTagLabel').textContent = cur || '—';
}

document.querySelectorAll('input[name="caseType"]').forEach(radio => {
  radio.addEventListener('change', () => {
    const prevTag = $('fileTag').value;
    localStorage.setItem('ca_case_type', radio.value);
    updateTagList();
    if (prevTag) {
      $('fileTag').value = prevTag;
      $('activeTagLabel').textContent = prevTag;
      localStorage.setItem('ca_last_tag', prevTag);
    }
  });
});

$('fileTag').addEventListener('change', () => {
  const val = $('fileTag').value;
  $('activeTagLabel').textContent = val || '—';
  localStorage.setItem('ca_last_tag', val);
  if (val.trim()) saveRecentTag(val.trim());
  else renderQuickTagChips();
});
$('fileTag').addEventListener('input', () => {
  const val = $('fileTag').value;
  $('activeTagLabel').textContent = val || '—';
  localStorage.setItem('ca_last_tag', val);
  renderQuickTagChips();
});

// ================================================================
//  LOADING / TOAST
// ================================================================
function showLoading(msg = 'Loading…') {
  $('loadingOverlay').classList.add('show');
  $('loadingTxt').textContent = msg;
}
function hideLoading() { $('loadingOverlay').classList.remove('show'); }

let toastTimer;
function toast(msg, type = '', duration = 3000) {
  const el = $('toast');
  el.textContent = msg; el.className = `show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, duration);
}

// ================================================================
//  FIREBASE INIT & REAL-TIME CONNECTION MONITOR
// ================================================================
async function initFirebase(url, apiKey, prefix, forceReinit = false) {
  try {
    if (typeof firebase === 'undefined') {
      throw new Error('Firebase SDK load नहीं हुआ। Internet check करें।');
    }
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl) throw new Error('Database URL खाली है।');

    if (forceReinit && firebase.apps.length) {
      try { if (presenceRef) presenceRef.off(); } catch(_) {}
      try { if (connRef) connRef.off(); } catch(_) {}
      try { if (appControlRef) appControlRef.off(); } catch(_) {}
      presenceRef = null;
      connRef = null;
      appControlRef = null;
      await firebase.app().delete();
    }

    if (!firebase.apps.length) {
      firebase.initializeApp({
        apiKey     : apiKey || 'placeholder-key',
        databaseURL: cleanUrl,
        projectId  : (cleanUrl.match(/https:\/\/([^.]+)\./) || [])[1] || 'app',
        appId      : '1:000000000000:web:0000000000000000',
      });
    }

    db = firebase.database();
    db.goOnline();
    FB_URL    = cleanUrl;
    FB_APIKEY = apiKey;
    FB_PREFIX = normalizePrefix(prefix);
    fbReady   = true;
    fbConnected = false;
    console.log('[PWA] Firebase initialized ✅ | prefix:', FB_PREFIX);
    return true;
  } catch (err) {
    fbReady = false;
    fbConnected = false;
    console.error('[PWA] Firebase init error:', err.message);
    return false;
  }
}

function reconnectFirebase() {
  if (!db || !fbReady) return;
  if (!navigator.onLine) return;
  clearTimeout(reconnectTimer);
  try {
    db.goOnline();
  } catch(_) {}
}

function startConnectionListener() {
  if (!db) return;
  if (connRef) connRef.off();
  connRef = db.ref('.info/connected');
  connRef.on('value', snap => {
    fbConnected = snap.val() === true;
    const statusLbl = $('cfgStatusLabel');
    if (fbConnected) {
      if (statusLbl) statusLbl.textContent = '🟢 Connected (Live)';
      console.log('[PWA] Firebase socket connected ✅');
      registerDeviceTelemetry();
      setTimeout(() => {
        syncOfflineQueue();
        autoSyncLocalQueue();
      }, 300);
    } else {
      if (statusLbl) {
        statusLbl.textContent = navigator.onLine ? '🟡 Reconnecting…' : '🔴 Offline';
      }
      if (!navigator.onLine) updatePcStatus('offline', null);
      console.warn('[PWA] Firebase socket disconnected');
    }
  });
}

// ================================================================
//  PC PRESENCE
// ================================================================
function startPresenceListener() {
  if (!db) return;
  if (presenceRef) presenceRef.off();
  presenceRef = db.ref(FB_PATH().presence);
  presenceRef.on('value', snap => {
    const val   = snap.val();
    const state = val?.state || 'offline';
    const ts    = val?.last_seen || null;
    updatePcStatus(state, ts);
  }, err => {
    console.warn('[PWA] Presence error:', err.message);
    updatePcStatus('offline', null);
  });
}

function updatePcStatus(state, ts) {
  pcOnline = state === 'online';
  const dot = $('pcDot'), lbl = $('pcLabel'), time = $('pcTime');
  if (state === 'online') {
    dot.className = 'pc-dot online'; lbl.className = 'pc-lbl online';
    lbl.textContent = '🟢 PC Online — Ready';
  } else {
    dot.className = 'pc-dot offline'; lbl.className = 'pc-lbl offline';
    lbl.textContent = '🔴 PC Offline — Queue Mode';
  }
  time.textContent = ts ? new Date(ts).toLocaleTimeString('en-IN', {hour12:false}) : '';
  const cfgPc = $('cfgPcStatus');
  if (cfgPc) cfgPc.textContent = state === 'online' ? '🟢 Online' : '🔴 Offline';
}

// ================================================================
//  TAB NAVIGATION (pre-warm OCR worker when OCR tab is opened)
// ================================================================
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'ocr') {
      ensureOcrWorker().catch(() => {});
    }
  });
});

// ================================================================
//  QR SCANNER (fps=18 + native BarcodeDetector enabled)
// ================================================================
$('contScanRow').addEventListener('click', () => {
  const cb = $('continuousScan'); cb.checked = !cb.checked;
  continuousMode = cb.checked;
  $('contScanRow').classList.toggle('on', continuousMode);
  toast(continuousMode ? '🔄 Continuous ON' : '⏹ Continuous OFF',
        continuousMode ? 'ok' : 'warn', 2000);
});

$('startCamBtn').addEventListener('click', startCamera);
$('stopCamBtn').addEventListener('click',  stopCamera);

async function startCamera() {
  if (scannerRunning) return;
  $('camPlaceholder').style.display = 'none';
  $('startCamBtn').disabled = true; $('startCamBtn').textContent = '⏳ Starting…';
  try {
    if (typeof Html5Qrcode === 'undefined') throw new Error('QR Scanner library लोड हो रही है, कृपया कुछ सेकंड बाद पुनः प्रयास करें।');
    const devices = await Html5Qrcode.getCameras();
    if (!devices?.length) throw new Error('कोई camera नहीं मिला।');
    const cam = devices.find(d => /back|rear|environment/i.test(d.label)) || devices[devices.length-1];
    qrScanner = new Html5Qrcode('qr-reader', {
      experimentalFeatures: { useBarCodeDetectorIfSupported: true },
      verbose: false,
    });
    await qrScanner.start(
      { deviceId: { exact: cam.id } },
      { fps:18, qrbox:{width:240,height:240}, aspectRatio:1.0, disableFlip:false },
      onQRSuccess, onQRError
    );
    scannerRunning = true;
    $('scanOverlay').classList.add('on');
    $('stopCamBtn').disabled = false;
    $('startCamBtn').disabled = true; $('startCamBtn').textContent = '▶️ Start Camera';
    toast('📷 Camera started!', 'ok', 2000);
  } catch (err) {
    $('startCamBtn').disabled = false; $('startCamBtn').textContent = '▶️ Start Camera';
    $('camPlaceholder').style.display = 'flex';
    let msg = err.message || 'Camera error.';
    if (/Permission|NotAllowed/i.test(msg)) msg = '❌ Camera permission denied.';
    toast(msg, 'err', 5000);
    console.error('[PWA] Camera error:', err);
  }
}

async function stopCamera() {
  if (!scannerRunning || !qrScanner) return;
  try { await qrScanner.stop(); qrScanner.clear(); } catch(_) {}
  qrScanner = null; scannerRunning = false;
  $('scanOverlay').classList.remove('on');
  $('camPlaceholder').style.display = 'flex';
  $('startCamBtn').disabled = false; $('stopCamBtn').disabled = true;
  toast('⏹ Camera stopped.', 'warn', 2000);
}

function onQRSuccess(text, result) {
  const now = Date.now();
  if (scanLocked) return;
  if (text === lastCode && (now - lastScanTime) < SCAN_DEBOUNCE) return;
  scanLocked = true;
  setTimeout(() => { scanLocked = false; }, SCAN_LOCK_MS);
  lastCode = text; lastScanTime = now;
  playBeep();
  if (text.startsWith('court_session_')) {
    activeSession = text;
    localStorage.setItem(SESSION_KEY, text);
    updateSessionStatus();
    reconnectFirebase();
    registerDeviceTelemetry();
    displayQRResult('Paired: ' + text, result);
    toast('✅ PC से Pair हो गया: ' + text.slice(-8) + ' (तुरंत Send के लिए तैयार)', 'ok', 4000);
    if (!continuousMode) stopCamera();
    if (localPendingQueue.length) autoSyncLocalQueue();
    return;
  }
  scanCount++; $('scanCountDisplay').textContent = scanCount;
  displayQRResult(text, result);
  const tag        = $('fileTag').value.trim();
  const selMode    = document.querySelector('input[name="manualMode"]:checked')?.value || 'cnr';
  const searchType = selMode === 'case_number' ? 'case_number' : 'cnr';
  addToLocalQueue(text, tag, searchType);
  if (!continuousMode) stopCamera();
}

function onQRError(msg) {
  if (/No QR|No barcode/i.test(msg || '')) return;
  console.warn('[PWA] QR frame error:', msg);
}

function displayQRResult(text, result) {
  const box = $('qrResult'), val = $('qrResultValue'), meta = $('qrResultMeta');
  val.textContent = text;
  const fmt   = result?.result?.format?.formatName || 'QR_CODE';
  const isCnr = /^[A-Z]{2}[A-Z\d]{2}\d{10}$/.test(text.trim());
  meta.textContent = `${fmt} · ${new Date().toLocaleTimeString('en-IN')}${isCnr ? ' · ✅ CNR' : ''}`;
  box.className = 'scan-result show ok';
}

function playBeep() {
  try {
    const ctx  = new (window.AudioContext || window.webkitAudioContext)();
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.frequency.value = 880; osc.type = 'sine';
    gain.gain.setValueAtTime(.35, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + .15);
    osc.start(ctx.currentTime); osc.stop(ctx.currentTime + .15);
  } catch(_) {}
}

// ================================================================
//  MANUAL SEND + CHECK IN DB (with Vehicle / Challan column radio)
// ================================================================
function getDefaultPrefixForMode(mode) {
  if (mode === 'cnr') return DEFAULT_CNR_PREFIX;
  if (mode === 'vehicle') return DEFAULT_VEHICLE_PREFIX;
  if (mode === 'challan') return DEFAULT_CHALLAN_PREFIX;
  return '';
}

function getPlaceholderForMode(mode) {
  if (mode === 'case_number') return 'Case Number: 123/2026, 45/2025…';
  if (mode === 'vehicle')     return 'Vehicle No.: UP60... (जैसे UP60U1234)';
  if (mode === 'challan')     return 'Challan No.: UP... (20 अंकों का चालान नंबर)';
  return 'CNR Number: UPBL04..., UPBL04… (comma se multiple)';
}

function applyManualMode(mode, forcePrefix = true) {
  const inp = $('manualInput');
  if (!inp) return;
  const kbMode = (mode === 'vehicle') ? 'text' : 'numeric';
  inp.inputMode = kbMode;
  inp.setAttribute('inputmode', kbMode);
  inp.placeholder = getPlaceholderForMode(mode);
  if (!forcePrefix) return;
  const cur = inp.value.trim().toUpperCase();
  const isBarePrefix = !cur || DEFAULT_PREFIXES.includes(cur);
  if (isBarePrefix) {
    inp.value = getDefaultPrefixForMode(mode);
    localStorage.removeItem('ca_manual_cnr');
  }
}

$('manualSendBtn').addEventListener('click', async () => {
  const raw          = $('manualInput').value.trim();
  const tag          = $('fileTag').value.trim();
  const selectedMode = document.querySelector('input[name="manualMode"]:checked')?.value || 'cnr';
  const searchType   = selectedMode === 'case_number' ? 'case_number' : 'cnr';

  if (!raw || DEFAULT_PREFIXES.includes(raw.toUpperCase())) {
    toast('⚠️ पूरा नंबर लिखें!', 'warn');
    return;
  }

  const items = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (!items.length) { toast('⚠️ Valid input नहीं मिला।', 'warn'); return; }

  if (selectedMode === 'case_number') {
    const caseNumPattern = /^\d+\/\d{4}$/;
    const invalid = items.filter(i => !caseNumPattern.test(i));
    if (invalid.length) {
      toast(`❌ Invalid format: "${invalid[0]}" — use Number/Year (e.g. 123/2026)`, 'err', 4000);
      return;
    }
  }

  items.forEach(item => addToLocalQueue(item, tag, searchType));
  const sent = items.length;

  localStorage.removeItem('ca_manual_cnr');
  $('manualInput').value = getDefaultPrefixForMode(selectedMode);

  const label = selectedMode === 'case_number' ? 'Case Number' : (selectedMode === 'vehicle' ? 'Vehicle No.' : (selectedMode === 'challan' ? 'Challan No.' : 'CNR'));
  $('manualOk').textContent = `✅ ${sent} ${label}(s) queued`;
  $('manualOk').classList.add('show');
  setTimeout(() => $('manualOk').classList.remove('show'), 3000);
});

$('manualCheckDbBtn')?.addEventListener('click', async () => {
  const raw = $('manualInput').value.trim();
  if (!raw || DEFAULT_PREFIXES.includes(raw.toUpperCase())) {
    toast('⚠️ डेटाबेस में खोजने के लिए पूरा Vehicle No. या Challan No. लिखें!', 'warn', 3000);
    return;
  }
  const selectedMode = document.querySelector('input[name="manualMode"]:checked')?.value || '';
  const dbCol = (selectedMode === 'vehicle' || selectedMode === 'challan') ? selectedMode : null;
  const firstItem = raw.split(',')[0].trim();
  await runDbLookupAndShow(firstItem, 'manual', dbCol);
});

$('manualClearBtn').addEventListener('click', () => {
  $('manualInput').value = '';
  localStorage.removeItem('ca_manual_cnr');
  const card = $('manualDbResultCard');
  if (card) card.style.display = 'none';
  lastManualDbMatchedRows = [];
  $('manualInput').focus();
});

$('clearLocalQueueBtn').addEventListener('click', () => {
  if (!localPendingQueue.length) { toast('Queue empty.', 'warn'); return; }
  if (!confirm(localPendingQueue.length + ' items clear karein?')) return;
  lqClear();
  toast('Queue cleared.', 'warn', 2500);
});

// ================================================================
//  ATOMIC BATCH SYNC TO PC (1 single round-trip + 10s timeout)
// ================================================================
async function pushLocalQueueBatch(isAuto = false) {
  if (isSyncing) {
    pendingResync = true;
    return { ok: false, reason: 'busy' };
  }
  if (!activeSession) {
    if (!isAuto) {
      toast('❌ Pehle PC ka Pairing QR scan karein!', 'err', 4000);
      document.querySelector('.tab-btn[data-tab="qr"]')?.click();
    }
    return { ok: false, reason: 'no_session' };
  }
  if (!localPendingQueue.length) {
    if (!isAuto) toast('⚠️ Queue mein koi item nahi hai.', 'warn', 3000);
    return { ok: false, reason: 'empty' };
  }
  if (!navigator.onLine) {
    if (!isAuto) toast('📴 Internet nahi hai.', 'warn', 3000);
    return { ok: false, reason: 'offline' };
  }

  isSyncing = true;
  pendingResync = false;
  const toSend = [...localPendingQueue];
  const queuePath = '/queues/' + activeSession;
  const now = Date.now();
  const enrichedItems = toSend.map(item => ({
    ...item,
    formattedTime: item.formattedTime || new Date().toLocaleString('en-IN', {
      timeZone:'Asia/Kolkata', hour12:true,
    }),
    synced_at: now,
    ...(isAuto ? { auto_synced: true } : {}),
  }));

  let transport = 'push';
  try {
    if (fbReady && db && fbConnected) {
      try {
        const sessionRef = db.ref(queuePath);
        await withTimeout(
          Promise.all(enrichedItems.map(item => sessionRef.push(item))),
          4500,
          'WebSocket timeout'
        );
      } catch (wsErr) {
        console.warn('[PWA] WebSocket push slow/failed, switching to instant REST:', wsErr.message);
        transport = 'rest';
        await Promise.all(enrichedItems.map(item => restPushToPath(queuePath, item)));
      }
    } else {
      transport = 'rest';
      if (fbReady && db) reconnectFirebase();
      await Promise.all(enrichedItems.map(item => restPushToPath(queuePath, item)));
    }

    localPendingQueue = localPendingQueue.slice(toSend.length);
    lqSave();

    const urgentCount = enrichedItems.filter(x => x.isUrgent).length;
    if (urgentCount === toSend.length) {
      toast(`⚡ Urgent: ${toSend.length} item(s) तुरंत PC को भेजे गए!`, 'ok', 3500);
    } else if (urgentCount > 0) {
      toast(`✅ ${toSend.length} items भेजे गए (⚡ ${urgentCount} Urgent)!`, 'ok', 3500);
    } else {
      toast(`✅ ${toSend.length} items PC को भेजे गए!`, 'ok', 3500);
    }
    console.log(`[PWA] Synced ${toSend.length} items via ${transport} to ${queuePath}`);
    return { ok: true, count: toSend.length, transport };
  } catch (err) {
    console.error('[PWA] Instant sync error:', err.message);
    toast('❌ Sync failed: ' + err.message, 'err', 4500);
    return { ok: false, error: err };
  } finally {
    isSyncing = false;
    if (pendingResync && localPendingQueue.length) {
      pendingResync = false;
      setTimeout(() => { pushLocalQueueBatch(isAuto); }, 80);
    }
  }
}

$('syncToPCBtn').addEventListener('click', async () => {
  const btn = $('syncToPCBtn');
  btn.disabled = true; btn.textContent = '⏳ Syncing...';
  try {
    await pushLocalQueueBatch(false);
  } finally {
    btn.disabled = false; btn.textContent = '📤 Sync to PC';
  }
});

// Single mutually-exclusive radio group: CNR, Case Number, Vehicle No., Challan No.
document.querySelectorAll('input[name="manualMode"]').forEach(r => {
  r.addEventListener('change', () => {
    try { localStorage.setItem(PREFIX_MODE_KEY, r.value); } catch (_) {}
    applyManualMode(r.value, true);
  });
});

$('manualInput').addEventListener('input', () => {
  const inp = $('manualInput');
  const selectedMode = document.querySelector('input[name="manualMode"]:checked')?.value || 'cnr';
  if (selectedMode === 'vehicle') {
    const start = inp.selectionStart;
    const end   = inp.selectionEnd;
    const upVal = inp.value.toUpperCase();
    if (inp.value !== upVal) {
      inp.value = upVal;
      try { inp.setSelectionRange(start, end); } catch (_) {}
    }
  }
  const val = inp.value;
  const upper = val.trim().toUpperCase();
  if (val && !DEFAULT_PREFIXES.includes(upper)) {
    localStorage.setItem('ca_manual_cnr', val);
  } else {
    localStorage.removeItem('ca_manual_cnr');
  }
});
$('manualInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('manualSendBtn').click();
});

// ================================================================
//  OCR + CROPPER.JS WORKFLOW
// ================================================================
let ocrWorker     = null;
let ocrWorkerInit = null;
let cropperInst   = null;

async function ensureOcrWorker(onProgress) {
  if (ocrWorker) return ocrWorker;
  if (typeof Tesseract === 'undefined') {
    throw new Error('Tesseract OCR अभी लोड हो रहा है, कृपया कुछ सेकंड बाद पुनः प्रयास करें।');
  }
  if (!ocrWorkerInit) {
    ocrWorkerInit = (async () => {
      const worker = await Tesseract.createWorker('eng', 1, {
        logger: m => {
          if (typeof onProgress === 'function') onProgress(m);
        },
      });
      try {
        await worker.setParameters({
          tessedit_char_whitelist: OCR_WHITELIST,
          preserve_interword_spaces: '1',
        });
      } catch (_) {}
      ocrWorker = worker;
      return worker;
    })().catch(err => {
      ocrWorkerInit = null;
      throw err;
    });
  }
  return ocrWorkerInit;
}

function openCropModal(src) {
  if (typeof Cropper === 'undefined') {
    toast('Cropper library लोड हो रही है, कृपया कुछ सेकंड बाद प्रयास करें।', 'warn', 3000);
    return;
  }
  const img = $('cropperImg');
  img.src = src;
  $('cropModalOverlay').classList.add('show');

  if (cropperInst) { cropperInst.destroy(); cropperInst = null; }

  img.onload = () => {
    cropperInst = new Cropper(img, {
      viewMode   : 1,
      dragMode   : 'none',
      autoCropArea: 0.8,
      cropBoxMovable  : true,
      cropBoxResizable: true,
      toggleDragModeOnDblclick: false,
      movable    : false,
      zoomable   : true,
      zoomOnTouch: true,
      scalable   : false,
      rotatable  : true,
      responsive : true,
      background : false,
      guides     : true,
    });
  };
}

function closeCropModal() {
  if (cropperInst) { cropperInst.destroy(); cropperInst = null; }
  const img = $('cropperImg');
  if (img) img.src = '';
  $('cropModalOverlay').classList.remove('show');
}

function onImageSelected(file) {
  if (!file) return;
  $('ocrResultCard').style.display = 'none';
  $('dbResultCard').style.display  = 'none';
  $('ocrPreview').classList.remove('show');
  $('ocrPreview').src = '';
  const reader = new FileReader();
  reader.onload = e => openCropModal(e.target.result);
  reader.readAsDataURL(file);
}

$('ocrInput').addEventListener('change', e => {
  onImageSelected(e.target.files[0]);
  e.target.value = '';
});

$('ocrCamInput').addEventListener('change', e => {
  onImageSelected(e.target.files[0]);
  e.target.value = '';
});

$('cropRotateBtn').addEventListener('click', () => { if (cropperInst) cropperInst.rotate(90); });

$('cropCancelBtn').addEventListener('click', () => {
  closeCropModal();
  toast('Crop cancelled.', 'warn', 1500);
});

$('cropScanBtn').addEventListener('click', () => {
  if (!cropperInst) return;
  $('cropScanBtn').disabled    = true;
  $('cropScanBtn').textContent = '⏳ Processing…';
  try {
    const raw      = cropperInst.getCroppedCanvas({
      maxWidth : 1000,
      maxHeight: 4000,
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
    });
    const canvas   = ocrPreprocess(raw);
    const dataUrl  = canvas.toDataURL('image/png');

    $('ocrPreview').src = dataUrl;
    $('ocrPreview').classList.add('show');

    closeCropModal();
    runOCR(dataUrl);
  } catch(err) {
    toast('Crop error: ' + err.message, 'err', 3000);
  } finally {
    $('cropScanBtn').disabled    = false;
    $('cropScanBtn').textContent = '✂️ Crop & Scan';
  }
});

function ocrEnhancePixels(d) {
  const n = d.length / 4, hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < n; i++, p += 4) { const g = (d[p] * 299 + d[p + 1] * 587 + d[p + 2] * 114) / 1000 | 0; d[p] = d[p + 1] = d[p + 2] = g; hist[g]++; }
  let lo = 0, hi = 255, acc = 0; const cut = n * 0.02;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= cut) { lo = v; break; } }
  acc = 0; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= cut) { hi = v; break; } }
  if (hi - lo < 16) { lo = Math.max(0, lo - 8); hi = Math.min(255, hi + 8); }
  const lut = new Uint8ClampedArray(256), span = Math.max(1, hi - lo);
  for (let v = 0; v < 256; v++) { let t = Math.min(1, Math.max(0, (v - lo) / span)); t = t * t * (3 - 2 * t); t = t * t * (3 - 2 * t); lut[v] = Math.round(t * 255); }
  for (let p = 0; p < d.length; p += 4) { const g = lut[d[p]]; d[p] = d[p + 1] = d[p + 2] = g; d[p + 3] = 255; }
  return d;
}
function ocrPreprocess(src) {
  let c = src;
  if (c.width > 1000) { const s = document.createElement('canvas'); s.width = 1000; s.height = Math.max(1, Math.round(c.height * 1000 / c.width)); const x = s.getContext('2d'); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; x.drawImage(c, 0, 0, s.width, s.height); c = s; }
  const ctx = c.getContext('2d', { willReadFrequently: true }), img = ctx.getImageData(0, 0, c.width, c.height);
  ocrEnhancePixels(img.data); ctx.putImageData(img, 0, 0);
  return c;
}
const OCR_WHITELIST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/-.';

let camStream = null;
function stopCam() { if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; } const v = $('camVideo'); if (v) v.srcObject = null; $('camModalOverlay').classList.remove('show'); }
async function openCam() {
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
    const v = $('camVideo'); v.srcObject = camStream; $('camModalOverlay').classList.add('show'); try { await v.play(); } catch (_) {}
    return true;
  } catch (err) { stopCam(); return false; }
}
function openCamera() {
  if (camLiveFailed || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) { $('ocrCamInput').click(); return Promise.resolve(false); }
  return openCam().then(ok => { if (!ok) { camLiveFailed = true; toast('Live camera नहीं खुला — phone का camera app खुलेगा', 'warn', 2500); $('ocrCamInput').click(); } return ok; });
}
let camLiveFailed = false;
$('ocrCamInput').addEventListener('click', e => {
  if (camLiveFailed || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return;
  e.preventDefault();
  openCam().then(ok => { if (!ok) { camLiveFailed = true; toast('Live camera नहीं खुला — अब phone का camera app खुलेगा (दोबारा 📷 दबाएँ)', 'warn', 3000); } });
});
$('camShutterBtn').addEventListener('click', () => {
  const v = $('camVideo'); if (!v.videoWidth) return;
  const k = Math.min(1, 2048 / Math.max(v.videoWidth, v.videoHeight)), c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k); c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const url = c.toDataURL('image/jpeg', 0.92); stopCam();
  $('ocrResultCard').style.display = 'none';
  $('dbResultCard').style.display  = 'none';
  $('ocrPreview').classList.remove('show'); $('ocrPreview').src = '';
  openCropModal(url);
});
$('camCloseBtn').addEventListener('click', stopCam);
document.addEventListener('visibilitychange', () => { if (document.hidden && camStream) stopCam(); });

function extractUpQuickItems(text) {
  const upSet = new Set();
  const upper = String(text || '').toUpperCase();
  const rawWords = upper.split(/\s+/);
  for (const w of rawWords) {
    const clean = w.replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, '').replace(/[.\-]/g, '');
    if (/^UP[A-Z0-9]{2,}/.test(clean)) {
      upSet.add(clean);
    }
  }
  const vehMatches = upper.match(/[A-Z]{2}[\s\-.]*\d{2}[\s\-.]*[A-Z]{1,2}[\s\-.]*\d{4}/g) || [];
  vehMatches.forEach(m => upSet.add(normKey(m)));

  const compact = upper.replace(/[\s\-.\n\r]/g, '');
  const strictMatches = compact.match(/UP[A-Z]{2}[A-Z0-9]{2}\d{10}/g) || [];
  strictMatches.forEach(m => upSet.add(m));

  const challanMatches = compact.match(/UP\d{18}/g) || [];
  challanMatches.forEach(m => upSet.add(m));
  return upSet;
}

function renderQuickCnrButtons(upItems) {
  const box = $('ocr-quick-cnr-box');
  if (!box) return;
  box.textContent = '';
  if (!upItems || !upItems.size) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'flex';
  upItems.forEach(val => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ocr-lightning-btn';
    btn.textContent = '⚡ ' + val;
    btn.title = isDbCheckOn() ? 'Tap to Search DB / Send' : '1-Tap Direct Send to Queue';
    btn.addEventListener('click', () => {
      if (isDbCheckOn() && (isVehicleNumber(val) || isChallan20(val))) {
        $('ocrResultBox').value = val;
        runDbLookupAndShow(val, 'ocr');
        return;
      }
      const ocrTag = $('fileTag')?.value?.trim() || '';
      addToLocalQueue(val, ocrTag, 'cnr');
      btn.style.background = '#bbf7d0';
      btn.style.borderColor = '#16a34a';
      btn.style.color = '#14532d';
      if ($('continuousCamera') && $('continuousCamera').checked) {
        clearOcrUi();
        setTimeout(openCamera, 250);
      }
    });
    box.appendChild(btn);
  });
}

function renderOcrChips(text) {
  const box = $('ocr-highlight-box'); if (!box) return;
  box.textContent = '';
  const seen = new Set();
  const upper = String(text || '').toUpperCase();

  const vehMatches = upper.match(/[A-Z]{2}[\s\-.]+\d{2}[\s\-.]+[A-Z]{1,2}[\s\-.]+\d{4}/g) || [];
  vehMatches.forEach(m => {
    const k = normKey(m);
    if (!seen.has(k)) {
      seen.add(k);
      const s = document.createElement('span');
      s.className = 'cnr-highlight';
      s.dataset.cnr = k;
      s.textContent = k;
      box.appendChild(s);
    }
  });

  const words = upper.split(/\s+/).filter(w => /[A-Z0-9\u0900-\u097F]/i.test(w));
  words.forEach(w => {
    if (seen.has(w)) return; seen.add(w);
    const s = document.createElement('span'); s.className = 'cnr-highlight'; s.dataset.cnr = w; s.textContent = w; box.appendChild(s);
  });
  if (!seen.size) { const em = document.createElement('em'); em.style.color = '#94a3b8'; em.textContent = 'कोई word नहीं मिला — दोबारा scan करें'; box.appendChild(em); }
}

function clearOcrUi() {
  $('ocrPreview').classList.remove('show');
  $('ocrPreview').src = '';
  $('ocrResultCard').style.display = 'none';
  $('dbResultCard').style.display  = 'none';
  $('ocrResultBox').value = '';
  lastDbMatchedRows = [];
  const hlBox = $('ocr-highlight-box');
  if (hlBox) hlBox.innerHTML = '';
  const qBox = $('ocr-quick-cnr-box');
  if (qBox) { qBox.innerHTML = ''; qBox.style.display = 'none'; }
  $('ocrInput').value = ''; $('ocrCamInput').value = '';
  closeCropModal();
}

async function runOCR(source) {
  $('ocrProg').classList.add('show'); $('ocrBar').style.width = '0%';
  $('ocrProgLabel').textContent = 'Tesseract.js शुरू हो रहा है…';
  try {
    const worker = await ensureOcrWorker(m => {
      if (m.status === 'recognizing text') {
        $('ocrBar').style.width = Math.round(m.progress * 100) + '%';
        $('ocrProgLabel').textContent = 'Recognizing… ' + Math.round(m.progress * 100) + '%';
      } else if (m.status === 'loading tesseract core') {
        $('ocrProgLabel').textContent = 'Core load हो रहा है…';
      } else if (m.status === 'loading language traineddata') {
        $('ocrProgLabel').textContent = 'Language data load हो रहा है…';
      }
    });
    $('ocrProgLabel').textContent = 'Text पहचाना जा रहा है…';
    $('ocrBar').style.width = '30%';

    const { data: { text: rawText, confidence } } = await worker.recognize(source);
    const text = String(rawText || '').toUpperCase();

    $('ocrBar').style.width = '100%';
    $('ocrProgLabel').textContent = 'Done! Confidence: ' + Math.round(confidence) + '%';
    $('ocrResultBox').value          = '';
    $('ocrResultCard').style.display = 'block';
    setTimeout(() => $('ocrProg').classList.remove('show'), 1500);
    toast('OCR complete! Confidence: ' + Math.round(confidence) + '%', 'ok', 3000);

    const upItems = extractUpQuickItems(text);
    renderQuickCnrButtons(upItems);
    renderOcrChips(text);

    if (isDbCheckOn()) {
      const autoMatch = [...upItems].find(x => isVehicleNumber(x) || isChallan20(x));
      if (autoMatch) {
        $('ocrResultBox').value = autoMatch;
        await runDbLookupAndShow(autoMatch, 'ocr');
      }
    }

    if (upItems.size > 0) {
      console.log('[PWA] OCR UP items auto-detected:', [...upItems]);
      toast(upItems.size + ' UP नंबर मिले — ⚡ या शब्द पर tap करें।', 'ok', 3500);
    } else {
      console.log('[PWA] OCR: no UP pattern found');
      toast('OCR हो गया — शब्दों पर tap करें।', 'warn', 3000);
    }
  } catch(err) {
    $('ocrProgLabel').textContent = 'Error: ' + err.message;
    toast('OCR failed: ' + err.message, 'err');
    setTimeout(() => $('ocrProg').classList.remove('show'), 3000);
  }
}

$('ocrCopyBtn').addEventListener('click', () => {
  const t = $('ocrResultBox').value; if (!t) return;
  navigator.clipboard.writeText(t).then(() => toast('📋 Copied!', 'ok', 2000));
});

$('ocr-highlight-box').addEventListener('click', function(e) {
  const span = e.target.closest('.cnr-highlight');
  if (!span) return;
  const word = span.dataset.cnr || span.textContent || '';
  if (!word) return;

  const box = $('ocrResultBox');
  span.classList.add('tapped');
  setTimeout(function() { span.classList.remove('tapped'); }, 1200);

  if (isDbCheckOn()) {
    const clean = normKey(word);
    box.value = clean || word;
    runDbLookupAndShow(clean || word, 'ocr');
    return;
  }

  const cur = box.value.trimEnd();
  if (!cur) {
    box.value = word;
  } else if (cur.endsWith(',')) {
    box.value = cur + ' ' + word;
  } else {
    box.value = cur + ', ' + word;
  }
  box.scrollTop = box.scrollHeight;
});

$('ocrSendQueueBtn').addEventListener('click', () => {
  const text    = $('ocrResultBox').value.trim();
  const ocrTag  = $('fileTag')?.value?.trim() || '';
  if (!text) { toast('⚠️ Text box खाली है।', 'warn'); return; }

  const items = text.split(/[\r\n,]+/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!items.length) { toast('⚠️ Text box खाली है।', 'warn'); return; }
  items.forEach(it => addToLocalQueue(it, ocrTag, 'cnr'));
  toast('✅ ' + items.length + ' item queue में add हुए!', 'ok', 3000);
  if ($('continuousCamera') && $('continuousCamera').checked) {
    clearOcrUi();
    setTimeout(openCamera, 250);
    return;
  }
  $('ocrResultBox').style.borderColor = 'var(--green)';
  setTimeout(() => { $('ocrResultBox').style.borderColor = ''; }, 2000);
});
$('ocrClearBtn').addEventListener('click', clearOcrUi);

// ================================================================
//  SETTINGS — CSV Upload & Clear + Firebase Config Save
// ================================================================
$('csvDbInput')?.addEventListener('change', e => {
  const file = e.target.files?.[0];
  if (!file) return;
  importCsvFile(file);
});

$('clearCsvDbBtn')?.addEventListener('click', async () => {
  const actualCount = await getActualIdbCount();
  if (!actualCount) {
    toast('Database पहले से खाली है।', 'warn', 2000);
    return;
  }
  if (!confirm(`${actualCount.toLocaleString('en-IN')} records वाला CSV डेटाबेस हटाएँ?`)) return;
  await clearCsvDatabase();
  toast('🗑️ CSV Database हटा दिया गया।', 'warn', 2500);
});

$('saveCfgBtn').addEventListener('click', async () => {
  const url    = $('cfgUrl').value.trim();
  const apiKey = $('cfgApiKey').value.trim();
  const prefix = normalizePrefix($('cfgPath').value);
  const err    = $('cfgError'), ok = $('cfgOk');
  err.classList.remove('show'); ok.classList.remove('show');

  if (!url) { err.textContent='❌ Database URL खाली है।'; err.classList.add('show'); return; }
  if (!url.startsWith('https://') || !url.includes('firebaseio.com')) {
    err.textContent='❌ Valid URL: https://xxx.firebaseio.com'; err.classList.add('show'); return;
  }

  $('saveCfgBtn').textContent = '⏳ Connecting…'; $('saveCfgBtn').disabled = true;
  localStorage.setItem('ca_fb_url',    url);
  localStorage.setItem('ca_fb_apikey', apiKey);
  localStorage.setItem('ca_fb_prefix', prefix);

  const success = await initFirebase(url, apiKey, prefix, true);
  $('saveCfgBtn').textContent = '💾 Save & Connect'; $('saveCfgBtn').disabled = false;

  if (success) {
    ok.textContent = '✅ Firebase configured — connecting…'; ok.classList.add('show');
    $('cfgStatusLabel').textContent = '🟡 Connecting…';
    $('cfgUrlDisplay').textContent  = url;
    startConnectionListener();
    startPresenceListener();
    startAppControlListener();
    toast('✅ Firebase reconnected!', 'ok', 3000);
    setTimeout(() => ok.classList.remove('show'), 3000);
  } else {
    err.textContent = '❌ Firebase init failed.'; err.classList.add('show');
    $('cfgStatusLabel').textContent = '🔴 Failed';
  }
});

$('reconnectFbBtn')?.addEventListener('click', () => {
  if (!fbReady || !db) {
    toast('❌ Firebase initialized नहीं है। Settings से Save & Connect करें।', 'err', 3000);
    return;
  }
  reconnectFirebase();
  toast('🔄 Firebase reconnect किया जा रहा है…', 'ok', 2000);
});

// ================================================================
//  sendToPC (with timeout & offline fallback)
// ================================================================
async function sendToPC(cnr, tag, searchType = 'cnr') {
  if (!cnr?.trim()) { toast('⚠️ Input खाली है।', 'warn'); return; }

  const payload = {
    cnr          : cnr.trim().toUpperCase(),
    tag          : tag || '',
    searchType   : searchType || 'cnr',
    timestamp    : Date.now(),
    formattedTime: new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour12  : true,
    }),
    status       : 'pending',
    source       : 'pwa',
  };
  if (isUrgentOn()) payload.isUrgent = true;

  if (!fbReady || !db) {
    saveToOfflineQueue(payload);
    toast(`📥 Offline saved: ${payload.cnr}`, 'warn', 3000);
    return;
  }
  if (!navigator.onLine) {
    saveToOfflineQueue(payload);
    toast(`📴 Offline: "${payload.cnr}" queue में सेव हुआ`, 'warn', 3000);
    return;
  }
  try {
    const targetPath = pcOnline ? FB_PATH().cnrQueue : FB_PATH().pendingScans;
    if (fbConnected) {
      try {
        await withTimeout(db.ref(targetPath).push(payload), 4500, 'WebSocket timeout');
      } catch (_) {
        await restPushToPath(targetPath, payload);
      }
    } else {
      await restPushToPath(targetPath, payload);
    }
    if (pcOnline) {
      toast(`✅ PC को भेजा: ${payload.cnr}`, 'ok', 2500);
    } else {
      toast(`🕐 Queue में डाला: ${payload.cnr} (PC offline)`, 'warn', 3000);
    }
  } catch (err) {
    saveToOfflineQueue(payload);
    reconnectFirebase();
    toast(`❌ Firebase error — offline save: ${payload.cnr}`, 'err', 4000);
    console.error('[PWA] Firebase push failed:', err.message);
  }
}

// ================================================================
//  OFFLINE QUEUE (Atomic batch + timeout)
// ================================================================
function saveToOfflineQueue(payload) {
  try {
    const raw   = localStorage.getItem('offline_queue');
    const queue = raw ? JSON.parse(raw) : [];
    queue.push(payload);
    localStorage.setItem('offline_queue', JSON.stringify(queue));
    updateOfflineQueueBadge(queue.length);
  } catch(err) { console.error('[PWA] saveToOfflineQueue error:', err); }
}

async function syncOfflineQueue() {
  if (!fbReady || !db || !navigator.onLine) return;
  try {
    const raw = localStorage.getItem('offline_queue');
    if (!raw) return;
    const queue = JSON.parse(raw);
    if (!queue.length) return;
    toast(`🔄 ${queue.length} offline items sync हो रहे हैं…`, 'ok', 3000);
    const targetPath = FB_PATH().pendingScans;
    const now = Date.now();
    const enriched = queue.map(item => ({ ...item, synced_at: now }));
    if (fbConnected) {
      try {
        const ref = db.ref(targetPath);
        await withTimeout(Promise.all(enriched.map(item => ref.push(item))), 4500, 'WebSocket timeout');
      } catch (_) {
        await Promise.all(enriched.map(item => restPushToPath(targetPath, item)));
      }
    } else {
      await Promise.all(enriched.map(item => restPushToPath(targetPath, item)));
    }
    localStorage.removeItem('offline_queue');
    updateOfflineQueueBadge(0);
    toast(`✅ ${queue.length} items synced!`, 'ok', 3000);
  } catch(err) {
    reconnectFirebase();
    toast('❌ Sync failed — try again.', 'err', 3000);
    console.error('[PWA] syncOfflineQueue error:', err.message);
  }
}

function updateOfflineQueueBadge(count) {
  const el = $('offlineQueueBadge');
  if (!el) return;
  el.textContent   = count > 0 ? `📴 ${count} offline` : '';
  el.style.display = count > 0 ? 'inline-block' : 'none';
  const countEl = $('offlineQueueCount');
  if (countEl) countEl.textContent = `${count} items`;
}

window.addEventListener('online', () => {
  toast('🌐 Internet मिला — sync शुरू हो रही है…', 'ok', 2000);
  reconnectFirebase();
  setTimeout(() => { syncOfflineQueue(); autoSyncLocalQueue(); }, 1000);
});
window.addEventListener('offline', () => {
  fbConnected = false;
  updatePcStatus('offline', null);
  const statusLbl = $('cfgStatusLabel');
  if (statusLbl) statusLbl.textContent = '🔴 Offline';
  toast('📴 Internet नहीं है — Offline Mode।', 'warn', 4000);
});

async function autoSyncLocalQueue() {
  return pushLocalQueueBatch(true);
}

document.getElementById('syncNowBtn')?.addEventListener('click', async () => {
  const btn = $('syncNowBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Syncing…'; }
  await syncOfflineQueue();
  if (btn) { btn.disabled = false; btn.textContent = '🔄 Sync Offline Firebase Queue'; }
});

// ================================================================
//  VISIBILITY — pause camera in background, reconnect Firebase on resume
// ================================================================
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (scannerRunning) {
      stopCamera(); toast('📷 Camera paused.', 'warn', 2000);
    }
  } else {
    if (fbReady && db && navigator.onLine) {
      if (!fbConnected) reconnectFirebase();
      setTimeout(() => { autoSyncLocalQueue(); }, 600);
    }
  }
});

// ================================================================
//  BOOT
// ================================================================
async function boot() {
  try {
    requestPersistentStorage();

    FB_URL    = localStorage.getItem('ca_fb_url')    || FB_DEFAULTS.url;
    FB_APIKEY = localStorage.getItem('ca_fb_apikey') || FB_DEFAULTS.apiKey;
    FB_PREFIX = normalizePrefix(localStorage.getItem('ca_fb_prefix') || '/automation');
    if (!localStorage.getItem('ca_fb_url'))    localStorage.setItem('ca_fb_url',    FB_URL);
    if (!localStorage.getItem('ca_fb_apikey')) localStorage.setItem('ca_fb_apikey', FB_APIKEY);

    $('cfgUrl').value    = FB_URL;
    $('cfgApiKey').value = FB_APIKEY;
    $('cfgPath').value   = FB_PREFIX;

    try {
      const raw = localStorage.getItem('offline_queue');
      if (raw) {
        const q = JSON.parse(raw);
        if (q.length) updateOfflineQueueBadge(q.length);
      }
    } catch(_) {}

    const savedCaseType = localStorage.getItem('ca_case_type') || 'manual';
    const savedTag      = localStorage.getItem('ca_last_tag')  || '';

    const radio = document.querySelector(`input[name="caseType"][value="${savedCaseType}"]`);
    if (radio) radio.checked = true;

    updateTagList();
    if (savedTag) {
      $('fileTag').value = savedTag;
      $('activeTagLabel').textContent = savedTag;
    }
    renderQuickTagChips();

    const activePrefixMode = localStorage.getItem(PREFIX_MODE_KEY) || 'cnr';
    const modeRadio = document.querySelector(`input[name="manualMode"][value="${activePrefixMode}"]`);
    if (modeRadio) modeRadio.checked = true;

    const savedManualCNR = localStorage.getItem('ca_manual_cnr') || '';
    if ($('manualInput')) {
      applyManualMode(activePrefixMode, false);
      if (savedManualCNR && !DEFAULT_PREFIXES.includes(savedManualCNR.trim().toUpperCase())) {
        $('manualInput').value = savedManualCNR;
      } else {
        $('manualInput').value = getDefaultPrefixForMode(activePrefixMode);
      }
    }

    lqLoad();
    loadSession();
    syncCsvStatsFromIDB();
    getOrCreateDeviceId();

    if (FB_URL) {
      $('cfgStatusLabel').textContent = '🟡 Connecting…';
      $('cfgUrlDisplay').textContent  = FB_URL;
      const ok = await initFirebase(FB_URL, FB_APIKEY, FB_PREFIX);
      if (ok) {
        startConnectionListener();
        startPresenceListener();
        startAppControlListener();
      } else {
        $('cfgStatusLabel').textContent = '🔴 Config error';
        updatePcStatus('offline', null);
        toast('⚠️ Firebase init failed. Settings में URL check करें।', 'warn', 5000);
      }
    } else {
      updatePcStatus('offline', null);
    }
  } finally {
    hideLoading();
  }
}

boot();

// ⚡ Urgent Mode toggles
initUrgentToggles();

// Sticky "Continuous Scan Loop" toggle
(function initContinuousToggle() {
  const cb = $('continuousCamera'); if (!cb) return;
  try { cb.checked = localStorage.getItem('continuousCameraState') === 'true'; } catch (_) { cb.checked = false; }
  cb.addEventListener('change', () => { try { localStorage.setItem('continuousCameraState', String(cb.checked)); } catch (_) {} });
})();

// Sticky "Vehicle / Challan DB Check" toggle
(function initDbCheckToggle() {
  const cb = $('dbCheckToggle'); if (!cb) return;
  try { cb.checked = localStorage.getItem(DB_CHECK_KEY) === '1'; } catch (_) { cb.checked = false; }
  cb.addEventListener('change', () => {
    try { localStorage.setItem(DB_CHECK_KEY, cb.checked ? '1' : '0'); } catch (_) {}
    if (!cb.checked) {
      const card = $('dbResultCard');
      if (card) card.style.display = 'none';
    }
    toast(cb.checked ? '🚗 DB Check ON — Tap करते ही Court व Challan दिखेगा' : 'DB Check OFF — सामान्य Comma (,) मोड', cb.checked ? 'ok' : 'warn', 2200);
  });
})();