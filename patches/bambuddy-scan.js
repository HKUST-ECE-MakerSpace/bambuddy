/* Bambuddy filament barcode scanner (local patch).
 * Adds a "Scan Barcode" button on the Inventory page. Opens a popup that scans
 * an EAN-13 / UPC-A barcode with the device camera, looks the product up in
 * the Open Filament Database (backend /api/v1/inventory/barcode-lookup) and
 * creates the new spool(s) in Bambuddy inventory.
 */
(function () {
  'use strict';
  if (window.__bbScanLoaded) return;
  window.__bbScanLoaded = true;

  const API_BASE = '/api/v1';
  let ui = null;
  let scanState = { stream: null, detector: null, reading: false, paused: false, zxReader: null, zxControls: null, timer: 0 };
  let lastCode = '';
  let lastCodeAt = 0;
  let suppressedCode = '';
  let suppressedAt = 0;
  let absentSince = 0;
  let currentSuggestion = null;
  let currentMatches = [];
  let currentEan = '';
  let detailsOpen = false;
  const SCAN_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-camera w-4 h-4"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>';

  function getToken() {
    try {
      return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
    } catch (e) { return ''; }
  }

  function apiFetch(path, opts) {
    const options = Object.assign({ headers: {} }, opts || {});
    const token = getToken();
    if (token) options.headers['Authorization'] = 'Bearer ' + token;
    if (options.body) options.headers['Content-Type'] = 'application/json';
    return fetch(API_BASE + path, options).then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch (e) { /* no body */ }
      if (!res.ok) {
        const detail = data && (data.detail || data.error || data.message);
        throw new Error(typeof detail === 'string' ? detail : (JSON.stringify(detail || data) || ('HTTP ' + res.status)));
      }
      return data;
    });
  }

  function normalizeEan(raw) {
    let code = String(raw || '').replace(/[^0-9]/g, '');
    if (code.length === 12) code = '0' + code;
    else if (code.length === 14 && code[0] === '0') code = code.slice(1);
    if (code.length !== 13) return null;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
    if ((10 - (sum % 10)) % 10 !== Number(code[12])) return null;
    return code;
  }

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.frequency.value = 1150; gain.gain.value = 0.07;
      osc.start(); osc.stop(ctx.currentTime + 0.09);
      setTimeout(() => ctx.close(), 250);
    } catch (e) { /* ignore */ }
    if (navigator.vibrate) navigator.vibrate(50);
  }

  function injectStyles() {
    if (document.getElementById('bb-scan-style')) return;
    const style = document.createElement('style');
    style.id = 'bb-scan-style';
    style.textContent = `
      #bb-scan-overlay { position: fixed; inset: 0; z-index: 10000; display: none; align-items: center;
        justify-content: center; background: rgba(0,0,0,.55); padding: 14px; }
      #bb-scan-overlay.open { display: flex; }
      #bb-scan-dialog { width: min(560px, 100%); max-height: 94vh; max-height: calc(100dvh - 28px); overflow-y: auto;
        -webkit-overflow-scrolling: touch; overscroll-behavior: contain; background: var(--bg-secondary);
        color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 0.75rem;
        padding: 16px; padding-bottom: max(16px, env(safe-area-inset-bottom));
        font-family: inherit; font-size: 14px; line-height: 1.5; box-shadow: var(--card-shadow, 0 18px 48px rgba(0,0,0,.35)); }
      #bb-scan-dialog .bb-qty { width: 72px; }
      #bb-scan-dialog #bb-scan-actions label { margin: 0; font-size: 13px; color: var(--text-secondary); }
      #bb-scan-dialog h2 { margin: 0; font-size: 18px; font-weight: 700; color: var(--text-primary); }
      #bb-scan-dialog strong { color: var(--text-primary); }
      #bb-scan-dialog .bb-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
      #bb-scan-dialog .bb-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 10px; }
      @media (max-width: 520px) { #bb-scan-dialog .bb-grid { grid-template-columns: 1fr; } }
      #bb-scan-dialog label { display: block; font-size: 12px; color: var(--text-muted); margin: 8px 0 3px; }
      #bb-scan-dialog input, #bb-scan-dialog select { width: 100%; box-sizing: border-box; padding: 8px 9px;
        border-radius: 0.5rem; border: 1px solid var(--border-color); background: var(--bg-primary);
        color: var(--text-primary); font: inherit; }
      #bb-scan-dialog input:focus, #bb-scan-dialog select:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
      #bb-scan-dialog button.bb-btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
        border: 0; border-radius: 0.5rem; padding: 8px 16px; font: inherit; font-weight: 500; font-size: 14px;
        background: var(--accent); color: #fff; cursor: pointer; transition: background-color .15s; }
      #bb-scan-dialog button.bb-btn:hover { background: var(--accent-light); }
      #bb-scan-dialog button.bb-btn.secondary { background: var(--bg-tertiary); color: var(--text-primary); }
      #bb-scan-dialog button.bb-btn.secondary:hover { background: var(--text-tertiary); color: #fff; }
      #bb-scan-dialog button.bb-btn.ghost { background: transparent; border: 1px solid var(--border-color); color: var(--text-secondary); }
      #bb-scan-dialog button.bb-btn.ghost:hover { background: var(--bg-tertiary); color: var(--text-primary); }
      #bb-scan-dialog button.bb-btn:disabled { opacity: .5; cursor: not-allowed; }
      #bb-scan-close { margin-left: auto; background: transparent; border: 0; color: var(--text-muted); font-size: 22px;
        line-height: 1; cursor: pointer; padding: 2px 6px; }
      #bb-scan-close:hover { color: var(--text-primary); }
      #bb-scan-video-wrap { position: relative; margin-top: 12px; background: #000; border-radius: 0.5rem;
        overflow: hidden; min-height: 190px; display: flex; align-items: center; justify-content: center; }
      #bb-scan-video { width: 100%; max-height: 42vh; object-fit: cover; display: none; }
      #bb-scan-video-hint { color: var(--text-muted); font-size: 13px; padding: 18px; text-align: center; }
      #bb-scan-msg { margin-top: 10px; padding: 9px 11px; border-radius: 0.5rem; font-size: 13px; display: none; }
      #bb-scan-msg.ok { display: block; border: 1px solid var(--status-ok); color: var(--status-ok); background: var(--bg-primary); }
      #bb-scan-msg.err { display: block; border: 1px solid var(--status-error); color: var(--status-error); background: var(--bg-primary); }
      #bb-scan-msg.info { display: block; border: 1px solid var(--accent); color: var(--text-primary); background: var(--bg-primary); }
      #bb-scan-product { margin-top: 12px; display: none; }
      #bb-scan-product .bb-head { display: flex; gap: 10px; align-items: center; }
      #bb-scan-swatch { width: 40px; height: 40px; border-radius: 0.5rem; border: 2px solid var(--border-color); flex: 0 0 auto; }
      #bb-scan-product .bb-name { font-weight: 600; font-size: 15px; color: var(--text-primary); }
      #bb-scan-product .bb-sub { color: var(--text-muted); font-size: 12px; margin-top: 2px; }
      #bb-scan-form { display: none; }
      #bb-scan-manual { flex: 1; min-width: 150px; }
      .bb-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      #bb-scan-toolbar-btn { white-space: nowrap; }
    `;
    document.head.appendChild(style);
  }

  function injectUi() {
    if (ui) return ui;
    injectStyles();
    const overlay = document.createElement('div');
    overlay.id = 'bb-scan-overlay';
    overlay.innerHTML = `
      <div id="bb-scan-dialog" role="dialog" aria-modal="true" aria-label="Filament barcode scanner">
        <div class="bb-row" style="margin-top:0; justify-content:space-between">
          <h2>Scan Filament Barcode</h2>
          <button id="bb-scan-close" type="button" aria-label="Close">×</button>
        </div>
        <div id="bb-scan-video-wrap">
          <video id="bb-scan-video" playsinline muted></video>
          <div id="bb-scan-video-hint">Point the camera at the EAN-13 barcode on the filament box.</div>
        </div>
        <div class="bb-row">
          <button id="bb-scan-start" class="bb-btn" type="button">Start camera</button>
          <button id="bb-scan-stop" class="bb-btn secondary" type="button" disabled>Stop</button>
          <button id="bb-scan-rescan" class="bb-btn ghost" type="button">Scan next</button>
        </div>
        <div class="bb-row">
          <input id="bb-scan-manual" class="bb-mono" inputmode="numeric" autocomplete="off" placeholder="or enter EAN-13 / UPC-A">
          <button id="bb-scan-lookup" class="bb-btn secondary" type="button">Look up</button>
        </div>
        <div id="bb-scan-msg"></div>
        <div id="bb-scan-product">
          <div class="bb-head">
            <div id="bb-scan-swatch"></div>
            <div>
              <div id="bb-scan-name" class="bb-name"></div>
              <div id="bb-scan-meta" class="bb-sub"></div>
              <div id="bb-scan-source" class="bb-sub"></div>
            </div>
          </div>
        </div>
        <div id="bb-scan-actions" class="bb-row" style="display:none">
          <label style="margin:0; display:flex; align-items:center; gap:6px">Quantity <input id="bb-qty" class="bb-qty" type="number" value="1" min="1" max="100"></label>
          <button id="bb-scan-add" class="bb-btn" type="button">Add to inventory</button>
          <button id="bb-scan-expand" class="bb-btn ghost" type="button">Expand details</button>
          <button id="bb-scan-cancel" class="bb-btn ghost" type="button">Cancel</button>
        </div>
        <form id="bb-scan-form" autocomplete="off" style="display:none">
          <div class="bb-row" style="justify-content:space-between">
            <strong id="bb-scan-form-title">Product details</strong>
            <span id="bb-scan-ean" class="bb-mono" style="color:var(--text-muted)"></span>
          </div>
          <div class="bb-grid">
            <div><label>Brand</label><input id="bb-f-brand" list="bb-brand-list"></div>
            <div><label>Material *</label><input id="bb-f-material" list="bb-mat-list" required></div>
            <div><label>Subtype</label><input id="bb-f-subtype" list="bb-sub-list"></div>
            <div><label>Colour name</label><input id="bb-f-color"></div>
            <div><label>Colour (hex)</label><input id="bb-f-rgba" type="color" value="#ffffff" style="height:36px;padding:2px"></div>
            <div><label>Effect</label><select id="bb-f-effect">
              <option value="">None</option><option>sparkle</option><option>wood</option><option>marble</option><option>glow</option><option>matte</option><option>silk</option><option>galaxy</option><option>rainbow</option><option>metal</option><option>translucent</option><option>gradient</option><option>dual-color</option><option>tri-color</option><option>multicolor</option>
            </select></div>
            <div><label>Net weight (g)</label><input id="bb-f-label-weight" type="number" value="1000" min="1"></div>
            <div><label>Empty spool weight (g)</label><input id="bb-f-core-weight" type="number" value="250" min="0"></div>
            <div><label>Cost per kg</label><input id="bb-f-cost" type="number" step="0.01" min="0"></div>
            <div><label>Material number</label><input id="bb-f-matnum"></div>
            <div><label>Storage location</label><input id="bb-f-location"></div>
          </div>
          <label>Note</label><input id="bb-f-note" placeholder="optional">
        </form>
      </div>`;
    document.body.appendChild(overlay);

    (function addDatalists() {
      const wrap = document.createElement('div');
      wrap.innerHTML = `
        <datalist id="bb-brand-list"><option>Bambu Lab</option><option>Polymaker</option><option>Generic</option><option>eSun</option><option>Sunlu</option><option>Prusament</option></datalist>
        <datalist id="bb-mat-list"><option>PLA</option><option>PETG</option><option>ABS</option><option>ASA</option><option>TPU</option><option>PC</option><option>PA</option><option>PE</option></datalist>
        <datalist id="bb-sub-list"><option>Basic</option><option>Matte</option><option>Silk</option><option>Hyper</option><option>Metal</option><option>CF</option><option>GF</option><option>Support</option></datalist>`;
      document.body.appendChild(wrap);
    })();

    ui = {
      overlay,
      dialog: document.getElementById('bb-scan-dialog'),
      video: document.getElementById('bb-scan-video'),
      videoWrap: document.getElementById('bb-scan-video-wrap'),
      videoHint: document.getElementById('bb-scan-video-hint'),
      msg: document.getElementById('bb-scan-msg'),
      product: document.getElementById('bb-scan-product'),
      actions: document.getElementById('bb-scan-actions'),
      qty: document.getElementById('bb-qty'),
      expandBtn: document.getElementById('bb-scan-expand'),
      swatch: document.getElementById('bb-scan-swatch'),
      name: document.getElementById('bb-scan-name'),
      meta: document.getElementById('bb-scan-meta'),
      source: document.getElementById('bb-scan-source'),
      form: document.getElementById('bb-scan-form'),
      formTitle: document.getElementById('bb-scan-form-title'),
      eanLabel: document.getElementById('bb-scan-ean'),
      startBtn: document.getElementById('bb-scan-start'),
      stopBtn: document.getElementById('bb-scan-stop'),
      rescanBtn: document.getElementById('bb-scan-rescan'),
      manual: document.getElementById('bb-scan-manual'),
      lookupBtn: document.getElementById('bb-scan-lookup'),
      addBtn: document.getElementById('bb-scan-add'),
      cancelBtn: document.getElementById('bb-scan-cancel'),
      closeBtn: document.getElementById('bb-scan-close'),
    };

    ui.closeBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) closeModal(); });
    ui.startBtn.addEventListener('click', startCamera);
    ui.stopBtn.addEventListener('click', stopCamera);
    ui.rescanBtn.addEventListener('click', () => { resetScanUi(); paused(false); showMsg('', ''); });
    ui.lookupBtn.addEventListener('click', () => {
      const ean = normalizeEan(ui.manual.value);
      if (!ean) { showMsg('Not a valid EAN-13 or UPC-A barcode', 'err'); return; }
      ui.manual.value = ean;
      lookupEan(ean);
    });
    ui.manual.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); ui.lookupBtn.click(); } });
    ui.form.addEventListener('submit', (ev) => ev.preventDefault());
    ui.addBtn.addEventListener('click', submitAdd);
    ui.expandBtn.addEventListener('click', () => setDetails(!detailsOpen, true));
    ui.cancelBtn.addEventListener('click', () => { resetScanUi(); paused(false); showMsg('', ''); });
    return ui;
  }

  function paused(value) {
    scanState.paused = !!value;
    if (!value) {
      // Resume scanning: ignore the barcode that was just handled until it
      // leaves the camera view (or a short timeout) so the same box in front
      // of the lens doesn't immediately re-trigger and re-freeze the scanner.
      if (lastCode) { suppressedCode = lastCode; suppressedAt = Date.now(); }
      absentSince = 0;
    }
  }

  function showMsg(text, kind) {
    if (!ui) return;
    ui.msg.textContent = text || '';
    ui.msg.className = kind || '';
  }

  function zhLang() {
    let stored = '';
    try { stored = localStorage.getItem('bambutrack_language') || ''; } catch (e) {}
    return ((document.documentElement.lang || stored || 'en').toLowerCase().indexOf('zh') === 0);
  }

  function tr(en, zh) { return zhLang() ? zh : en; }

  function setDetails(open, scrollIntoView) {
    if (!ui) return;
    detailsOpen = !!open;
    ui.form.style.display = detailsOpen ? 'block' : 'none';
    ui.expandBtn.textContent = detailsOpen ? tr('Collapse details', '收起详情') : tr('Expand details', '展开详情');
    if (detailsOpen && scrollIntoView) ui.form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function resetScanUi() {
    if (!ui) return;
    ui.product.style.display = 'none';
    ui.actions.style.display = 'none';
    setDetails(false, false);
  }

  function isInventoryRoute() {
    return /(^|\/)inventory\/?$/i.test(window.location.pathname || '');
  }

  function findToolbar() {
    const candidates = document.querySelectorAll('div.flex.flex-col.gap-4');
    for (const container of candidates) {
      if (!container.classList.contains('sm:flex-row')) continue;
      if (!container.querySelector('h1')) continue;
      const buttons = Array.from(container.querySelectorAll('button')).filter((b) => b.id !== 'bb-scan-toolbar-btn');
      if (buttons.length < 4) continue;
      const addBtn = buttons[buttons.length - 1];
      const toolbar = addBtn.parentElement;
      if (!toolbar || !container.contains(toolbar)) continue;
      return { container, toolbar, addBtn };
    }
    return null;
  }

  function syncButton() {
    if (!ui) return;
    if (ui.expandBtn) ui.expandBtn.textContent = detailsOpen ? tr('Collapse details', '收起详情') : tr('Expand details', '展开详情');
    const existing = document.getElementById('bb-scan-toolbar-btn');
    if (!isInventoryRoute()) {
      if (existing) existing.remove();
      return;
    }
    const info = findToolbar();
    if (!info) return;
    const lang = (document.documentElement.lang || (function () { try { return localStorage.getItem('bambutrack_language') || ''; } catch (e) { return ''; } })() || 'en').toLowerCase();
    const isZh = lang.indexOf('zh') === 0;
    const label = isZh ? '扫描耗材' : 'Scan Spool';
    const title = isZh ? '扫描耗材包装条码并加入库存' : 'Scan a filament box barcode and add it to inventory';
    /* Restore the original header alignment (title left, toolbar right). */
    info.container.style.justifyContent = '';
    info.container.style.flexWrap = '';
    info.container.style.columnGap = '';
    info.container.style.rowGap = '';
    if (existing && info.toolbar.contains(existing) && existing.nextElementSibling === info.addBtn) {
      if (existing.dataset.label !== label) {
        existing.dataset.label = label;
        existing.setAttribute('title', title);
        existing.innerHTML = SCAN_ICON_SVG + label;
      }
      return;
    }
    if (existing) existing.remove();
    /* Clone the Add Spool button so font, padding, height and colour match. */
    const btn = info.addBtn.cloneNode(true);
    btn.id = 'bb-scan-toolbar-btn';
    btn.type = 'button';
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.removeAttribute('title');
    btn.setAttribute('title', title);
    btn.dataset.label = label;
    btn.innerHTML = SCAN_ICON_SVG + label;
    btn.addEventListener('click', openModal);
    info.toolbar.insertBefore(btn, info.addBtn);
  }

  function openModal() {
    injectUi();
    ui.overlay.classList.add('open');
    ui.videoHint.textContent = 'Tap "Start camera" and point it at the EAN-13 barcode on the filament box.';
    ui.videoHint.style.display = 'block';
    ui.video.style.display = 'none';
    showMsg('', '');
    resetScanUi();
    ui.manual.value = '';
    paused(false);
  }

  function closeModal() {
    stopCamera();
    if (ui) ui.overlay.classList.remove('open');
    paused(false);
  }

  async function startCamera() {
    injectUi();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showMsg('Camera is not available in this browser / origin. Use manual barcode entry below.', 'err');
      return;
    }
    showMsg('', '');
    ui.startBtn.disabled = true;
    try {
      scanState.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
      });
      ui.video.srcObject = scanState.stream;
      ui.video.style.display = 'block';
      ui.videoHint.style.display = 'none';
      ui.videoWrap.style.display = 'block';
      await ui.video.play().catch(() => {});

      scanState.detector = null;
      if ('BarcodeDetector' in window) {
        try {
          const formats = await window.BarcodeDetector.getSupportedFormats();
          if (formats.includes('ean_13')) {
            scanState.detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
          }
        } catch (e) { scanState.detector = null; }
      }
      scanState.reading = true;
      paused(false);
      ui.stopBtn.disabled = false;
      if (scanState.detector) {
        nativeLoop();
      } else if (window.ZXing && window.ZXing.BrowserMultiFormatReader) {
        const hints = new Map();
        hints.set(window.ZXing.DecodeHintType.POSSIBLE_FORMATS, [
          window.ZXing.BarcodeFormat.EAN_13, window.ZXing.BarcodeFormat.EAN_8,
          window.ZXing.BarcodeFormat.UPC_A, window.ZXing.BarcodeFormat.UPC_E,
        ]);
        scanState.zxReader = new window.ZXing.BrowserMultiFormatReader(hints, 300);
        try {
          scanState.zxControls = await scanState.zxReader.decodeFromStream(scanState.stream, ui.video, (result) => {
            if (result && scanState.reading && !scanState.paused) handleCode(result.getText());
          });
        } catch (e) {
          showMsg('Camera scanning unavailable; use manual entry below.', 'err');
        }
      } else {
        showMsg('No barcode decoder available in this browser; use manual entry below.', 'err');
      }
    } catch (err) {
      ui.startBtn.disabled = false;
      showMsg('Camera error: ' + (err && err.message ? err.message : err), 'err');
      stopCamera();
    }
  }

  async function nativeLoop() {
    if (!scanState.reading || !scanState.detector || !ui) return;
    if (!scanState.paused && ui.video.readyState >= 2) {
      let sawCode = false;
      try {
        const codes = await scanState.detector.detect(ui.video);
        for (const c of codes) {
          if (!c || !c.rawValue) continue;
          sawCode = true;
          const ean = normalizeEan(c.rawValue);
          if (suppressedCode && ean === suppressedCode) continue;
          handleCode(c.rawValue);
          break;
        }
      } catch (e) { /* ignore frame errors */ }
      if (!scanState.paused) {
        if (sawCode) {
          absentSince = 0;
        } else if (suppressedCode) {
          if (!absentSince) absentSince = Date.now();
          else if (Date.now() - absentSince > 400) { suppressedCode = ''; absentSince = 0; }
        }
      }
    }
    if (scanState.reading) scanState.timer = setTimeout(nativeLoop, 180);
  }

  async function stopCamera() {
    scanState.reading = false;
    clearTimeout(scanState.timer);
    if (scanState.zxControls) {
      try { scanState.zxControls.stop(); } catch (e) {}
      scanState.zxControls = null;
    }
    if (scanState.zxReader) {
      try { scanState.zxReader.reset(); } catch (e) {}
      scanState.zxReader = null;
    }
    if (scanState.stream) {
      try { scanState.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      scanState.stream = null;
    }
    if (ui) {
      try { ui.video.pause(); } catch (e) {}
      ui.video.srcObject = null;
      ui.video.style.display = 'none';
      ui.videoHint.style.display = 'block';
      ui.videoHint.textContent = 'Camera stopped. Tap "Start camera" to scan again.';
      ui.startBtn.disabled = false;
      ui.stopBtn.disabled = true;
    }
  }

  function handleCode(raw) {
    if (!ui || scanState.paused) return;
    const ean = normalizeEan(raw);
    if (!ean) return;
    const now = Date.now();
    if (ean === suppressedCode && now - suppressedAt < 8000) return;
    suppressedCode = '';
    if (ean === lastCode && now - lastCodeAt < 1500) return;
    lastCode = ean; lastCodeAt = now;
    paused(true);
    beep();
    lookupEan(ean);
  }

  function fillForm(p, isNew) {
    const v = p || {};
    document.getElementById('bb-f-brand').value = v.brand || '';
    document.getElementById('bb-f-material').value = v.material || '';
    document.getElementById('bb-f-subtype').value = v.subtype || '';
    document.getElementById('bb-f-color').value = v.color_name || '';
    document.getElementById('bb-f-rgba').value = '#' + ((v.rgba || 'FFFFFF').slice(0, 6));
    document.getElementById('bb-f-effect').value = v.effect_type || '';
    document.getElementById('bb-f-label-weight').value = v.label_weight || 1000;
    document.getElementById('bb-f-core-weight').value = v.core_weight != null ? v.core_weight : 250;
    document.getElementById('bb-f-cost').value = v.cost_per_kg != null ? v.cost_per_kg : '';
    ui.qty.value = 1;
    document.getElementById('bb-f-matnum').value = v.material_number || v.gtin || '';
    document.getElementById('bb-f-location').value = v.storage_location || '';
    document.getElementById('bb-f-note').value = v.note || '';
    ui.formTitle.textContent = isNew ? 'Product details (new barcode)' : 'Product details';
  }

  async function lookupEan(ean) {
    paused(true);
    showMsg('Looking up ' + ean + ' in Open Filament Database…', 'info');
    resetScanUi();
    try {
      const data = await apiFetch('/inventory/barcode-lookup?gtin=' + encodeURIComponent(ean));
      currentMatches = data.matches || [];
      currentSuggestion = currentMatches[0] || null;
      currentEan = data.gtin || ean;
      ui.eanLabel.textContent = 'EAN ' + currentEan;
      if (currentSuggestion) {
        const p = currentSuggestion;
        ui.product.style.display = 'block';
        ui.swatch.style.background = '#' + (p.rgba || 'FFFFFF').slice(0, 6);
        ui.name.textContent = [p.brand, p.filament_name || p.material, p.variant_name || p.color_name].filter(Boolean).join(' · ');
        ui.meta.textContent = [p.material, p.subtype, 'net ' + p.label_weight + ' g', p.article_number ? 'art. ' + p.article_number : ''].filter(Boolean).join(' · ');
        ui.source.textContent = p.source || 'Open Filament Database';
        fillForm(p, false);
        ui.actions.style.display = 'flex';
        setDetails(false, false);
        const isWeb = !!p.needs_review || /^Web search/i.test(p.source || '');
        if (isWeb) {
          showMsg('Found via web search (' + (p.source || 'web') + '). Please verify details with Expand details, then press Add.', 'info');
        } else {
          showMsg(currentMatches.length > 1 ? ('Found ' + currentMatches.length + ' matches; using the first one.') : 'Found in Open Filament Database — press Add to inventory or Expand details to edit.', 'ok');
        }
      } else {
        fillForm({ material: '', rgba: 'FFFFFFFF', gtin: currentEan, note: 'EAN: ' + currentEan }, true);
        ui.actions.style.display = 'flex';
        setDetails(false, false);
        showMsg('Not found in Open Filament Database. Press Expand details to enter the product once, then add.', 'err');
      }
      ui.actions.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      showMsg(err.message || 'Barcode lookup failed', 'err');
      paused(false);
    }
  }

  function formProduct() {
    const hex = (document.getElementById('bb-f-rgba').value || '#ffffff').replace('#', '').toUpperCase();
    const rgba = (hex.length === 6 ? hex : 'FFFFFF') + 'FF';
    const val = (id) => document.getElementById(id).value;
    return {
      material: val('bb-f-material').trim(),
      subtype: val('bb-f-subtype').trim() || null,
      color_name: val('bb-f-color').trim() || null,
      rgba: rgba,
      effect_type: val('bb-f-effect') || null,
      brand: val('bb-f-brand').trim() || null,
      label_weight: Number(val('bb-f-label-weight') || 1000),
      core_weight: Number(val('bb-f-core-weight') || 250),
      cost_per_kg: val('bb-f-cost') === '' ? null : Number(val('bb-f-cost')),
      note: val('bb-f-note').trim() || null,
      material_number: val('bb-f-matnum').trim() || null,
      storage_location: val('bb-f-location').trim() || null,
    };
  }

  function normKey(v) { return String(v == null ? '' : v).trim().toLowerCase(); }

  function spoolIsSameProduct(product, ean, s) {
    const codes = [];
    if (ean) codes.push(String(ean));
    if (product.material_number) codes.push(String(product.material_number));
    const sNote = String(s.note || '');
    const sCodes = [s.material_number, s.ean].filter(Boolean).map(String);
    for (const c of codes) {
      if (sCodes.indexOf(c) !== -1 || sNote.indexOf(c) !== -1) return true;
    }
    if (!product.material || normKey(s.material) !== normKey(product.material)) return false;
    if (normKey(s.brand) !== normKey(product.brand)) return false;
    if (normKey(s.subtype) !== normKey(product.subtype)) return false;
    return String(s.rgba || '').toUpperCase() === String(product.rgba || '').toUpperCase();
  }

  function recentScanInfo(ean) {
    if (!ean) return null;
    try {
      const map = JSON.parse(localStorage.getItem('bb-recent-scan-adds') || '{}');
      const rec = map[ean];
      if (rec && Date.now() - rec.ts < 10 * 60 * 1000) return rec;
    } catch (e) { /* ignore */ }
    return null;
  }

  function markScanAdded(ean, ids) {
    if (!ean) return;
    try {
      const map = JSON.parse(localStorage.getItem('bb-recent-scan-adds') || '{}');
      map[ean] = { ts: Date.now(), ids: ids };
      localStorage.setItem('bb-recent-scan-adds', JSON.stringify(map));
    } catch (e) { /* ignore */ }
  }

  async function confirmNotDuplicate(product, ean) {
    if (!product.material) return true;
    let existing = [];
    try {
      existing = (await apiFetch('/inventory/spools')) || [];
    } catch (e) {
      return true; // lookup failed; don't block adding
    }
    const dupes = (Array.isArray(existing) ? existing : []).filter((s) => spoolIsSameProduct(product, ean, s));
    const recent = recentScanInfo(ean);
    if (!dupes.length && !recent) return true;
    const lines = dupes.slice(0, 5).map((s) => {
      const label = [s.brand, s.material, s.subtype, s.color_name || ('#' + String(s.rgba || '').slice(0, 6))].filter(Boolean).join(' ');
      return '  #' + s.id + ' ' + label;
    });
    let msg = '';
    if (recent) {
      msg += 'Same barcode ' + ean + ' was just added ' + Math.max(0, Math.round((Date.now() - recent.ts) / 1000)) + ' s ago'
        + (recent.ids && recent.ids.length ? ' (spool ID ' + recent.ids.join(', ') + ')' : '') + '.\n\n';
    }
    if (dupes.length) {
      msg += 'This filament is already in inventory:\n' + lines.join('\n') + (dupes.length > 5 ? '\n  … +' + (dupes.length - 5) + ' more' : '') + '\n\n';
    }
    msg += 'Possible double scan. Press OK to add anyway (e.g. genuinely another spool of the same filament), or Cancel to abort.';
    return window.confirm(msg);
  }

  async function submitAdd(ev) {
    if (ev && ev.preventDefault) ev.preventDefault();
    if (!ui) return;
    const product = formProduct();
    if (!product.material) { showMsg('Material is required — press Expand details to fill it in.', 'err'); return; }
    const qty = Math.max(1, Math.min(100, Number(ui.qty.value || 1)));
    if (!product.material_number && currentEan) product.material_number = currentEan;
    if (product.note && currentEan && product.note.indexOf(currentEan) === -1) product.note = 'EAN: ' + currentEan + ' | ' + product.note;
    if (!(await confirmNotDuplicate(product, currentEan))) {
      showMsg('Cancelled — duplicate scan not added.', 'info');
      return;
    }
    ui.addBtn.disabled = true;
    try {
      const created = await apiFetch('/inventory/spools/bulk', {
        method: 'POST',
        body: JSON.stringify({ spool: product, quantity: qty }),
      });
      const ids = (created || []).map((s) => s.id);
      if (currentEan) {
        try {
          await apiFetch('/inventory/barcode-alias', {
            method: 'POST',
            body: JSON.stringify({
              ean: currentEan,
              product: product,
              source: (currentSuggestion && currentSuggestion.source) || 'Saved local barcode alias',
            }),
          });
        } catch (e) { /* alias save is best-effort */ }
      }
      markScanAdded(currentEan, ids);
      resetScanUi();
      paused(false);
      const scanningAgain = !!scanState.stream && scanState.reading;
      showMsg('Added ' + ids.length + ' spool(s) — ID ' + ids.join(', ') + '. Barcode saved.' + (scanningAgain ? ' Scanning next filament…' : ''), 'ok');
    } catch (err) {
      showMsg('Failed to add spool: ' + (err.message || err), 'err');
    } finally {
      ui.addBtn.disabled = false;
    }
  }

  function init() {
    injectUi();
    syncButton();
    window.addEventListener('popstate', syncButton);
    const push = history.pushState;
    history.pushState = function () { const r = push.apply(this, arguments); setTimeout(syncButton, 0); return r; };
    const replace = history.replaceState;
    history.replaceState = function () { const r = replace.apply(this, arguments); setTimeout(syncButton, 0); return r; };
    setInterval(syncButton, 500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
