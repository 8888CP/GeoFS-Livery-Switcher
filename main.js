// ==UserScript==
// @name         GeoFS Livery Switcher
// @namespace    https://www.geo-fs.com/
// @version      1.9.1
// @description  Aircraft-aware livery browser for GeoFS, with country filter. Press your hotkey to toggle (default W). Hotkey is saved permanently. JSON/textures auto-fallback across CDN mirrors.
// @author       CP8888
// @match        https://www.geo-fs.com/geofs.php*
// @match        https://geo-fs.com/geofs.php*
// @icon         https://www.geo-fs.com/favicon.ico
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  const CONFIG = {
    jsonUrl    : 'https://raw.githubusercontent.com/8888CP/GeoFS-Livery-Switcher/refs/heads/main/livery.json',
    flagsUrl   : 'https://raw.githubusercontent.com/8888CP/GeoFS-Livery-Switcher/refs/heads/main/flags.json',
    title      : 'GeoFS Livery Switcher',
    startHidden: false,
    toggleKey  : 'w',
    maxThumbs  : 3
  };

  /* ============================================================
   *  v1.9.1 — 数据源多镜像容灾
   *
   *  问题：raw.githubusercontent.com 在部分网络（国内普通宽带、
   *  公司/校园网）会被 DNS 污染或连接重置，fetch 直接抛
   *  "Failed to fetch"，涂装列表空。
   *
   *  方案：
   *  1) JSON / flags —— 依次尝试多个镜像，任一成功即用。
   *  2) 贴图 —— raw.githubusercontent.com 的图片在同网络下同样
   *     不可达，因此选出一个可达镜像后统一重写贴图 URL。
   *
   *  镜像顺序说明（实测）：
   *  - raw                    实时、无缓存；可达时优先
   *  - fastly.jsdelivr.net     JSON 快（~0.7s），但大贴图会超时
   *  - gcore.jsdelivr.net      JSON / 大贴图都可达（贴图 ~2.8s）
   *  - cdn.jsdelivr.net        备用
   *  贴图顺序把 gcore 放在 fastly 前面，就是绕开大贴图超时。
   * ============================================================ */
  const MIRRORS = {
    json   : ['raw.githubusercontent.com', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net', 'cdn.jsdelivr.net'],
    texture: ['raw.githubusercontent.com', 'gcore.jsdelivr.net', 'fastly.jsdelivr.net', 'cdn.jsdelivr.net']
  };

  const RAW_RE = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.*)$/i;

  function toMirrorUrl(u, host) {
    return String(u).replace(RAW_RE, (m, owner, repo, branch, path) =>
      'https://' + host + '/gh/' + owner + '/' + repo + '@' + branch + '/' + path);
  }
  function isRawUrl(u) { return RAW_RE.test(u || ''); }

  /* ============================================================
   *  自定义热键持久化
   * ============================================================ */
  const STORAGE_KEY = 'gfl_toggle_key_v1';
  try {
    const _saved = localStorage.getItem(STORAGE_KEY);
    if (_saved) CONFIG.toggleKey = _saved;
  } catch (e) { /* localStorage 不可用时退回默认 'w' */ }

  const TYPES = [
    { id: 'all',      name: 'All Liveries',       icon: '✈' },
    { id: 'cargo',    name: 'Cargo Liveries',     icon: '📦' },
    { id: 'pax',      name: 'Passenger Liveries', icon: '👥' },
    { id: 'real',     name: 'Real Liveries',      icon: '🌍' },
    { id: 'virtual',  name: 'Virtual Liveries',   icon: '🎨' },
    { id: 'military', name: 'Military Liveries',  icon: '🛡' },
    { id: 'special',  name: 'Special Liveries',   icon: '⭐' }
  ];
  const TYPE_MAP = Object.fromEntries(TYPES.map(t => [t.id, t.name]));

  /* ============================================================
   *  国家分类 + 国旗（数据全部来自 flags.json）
   * ============================================================ */
  let COUNTRIES = [];
  const COUNTRY_MAP = {};
  let countrySel = null;

  function flagHtmlFor(id, extraCls) {
    const co = COUNTRIES.find(x => x.id === id);
    if (!co) return '';
    const cls = 'gfl-flag' + (extraCls ? ' ' + extraCls : '');
    if (co.flag) {
      return '<img class="' + cls + '" src="' + esc(co.flag) + '" alt="' + esc(co.code || co.id) +
        '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline\'">' +
        '<span class="gfl-flag-fallback" style="display:none">' + esc(co.emoji || '') + '</span>';
    }
    if (co.emoji) return '<span class="' + cls + '">' + co.emoji + '</span>';
    return '';
  }

  const state = {
    groups: [], data: [], query: '', type: 'all', country: 'all',
    open: !CONFIG.startHidden,
    currentAcId: null, lastError: '', jsonHost: '', textureHost: ''
  };

  const LOG = (...a) => console.log('%c[GLS]', 'color:#58a6ff;font-weight:bold', ...a);
  const ERR = (...a) => console.error('%c[GLS]', 'color:#ff6b6b;font-weight:bold', ...a);

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

  function keyMatch(e, key) {
    if (!key) return false;
    const k = String(key), ek = String(e.key || '');
    return k === ek || k.toLowerCase() === ek.toLowerCase();
  }
  function keyDisplayName(k) {
    k = k || CONFIG.toggleKey;
    return (k.length === 1) ? k.toUpperCase() : k;
  }

  /* ============================================================
   *  resolveUrl —— 贴图 URL 处理
   *  raw.githubusercontent.com 的图片若判定不可达，统一重写到
   *  已选出的贴图镜像；其它来源（data/blob/discord/imgbb）原样返回。
   * ============================================================ */
  function resolveUrl(u, base) {
    if (!u) return '';
    if (/^(https?:)?\/\//i.test(u) || u.startsWith('data:') || u.startsWith('blob:')) {
      if (isRawUrl(u) && state.textureHost && state.textureHost !== 'raw.githubusercontent.com') {
        return toMirrorUrl(u, state.textureHost);
      }
      return u;
    }
    try { return new URL(u, base || CONFIG.jsonUrl).href; } catch (e) { return u; }
  }

  function isTyping() {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  function toast(msg, ms) {
    let el = document.getElementById('gfl-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'gfl-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('gfl-show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('gfl-show'), ms || 3000);
  }

  function getAircraftInstance() {
    try {
      const g = W.geofs;
      if (!g || !g.aircraft) return null;
      return g.aircraft.instance || g.aircraft.current || g.aircraft.active || null;
    } catch (e) { return null; }
  }

  function getCurrentAircraftId() {
    const inst = getAircraftInstance();
    if (!inst) return null;

    if (inst.aircraftRecord && inst.aircraftRecord.id != null && inst.aircraftRecord.id !== '') {
      return String(inst.aircraftRecord.id);
    }
    const fp = (inst.fullPath || (inst.definition && inst.definition.fullPath) || '').trim();
    if (fp) {
      const parts = fp.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const code = parts[parts.length - 2];
        if (code) return String(code);
      }
    }
    if (inst.definition && inst.definition.id != null && inst.definition.id !== '') return String(inst.definition.id);
    if (inst.setup && inst.setup.id != null && inst.setup.id !== '') return String(inst.setup.id);
    if (inst.definition && inst.definition.acid != null && inst.definition.acid !== '') return String(inst.definition.acid);
    if (inst.id != null && inst.id !== '') return String(inst.id);
    return null;
  }

  /* ============================================================
   *  fetchWithTimeout —— 防止单个镜像卡死
   * ============================================================ */
  function fetchWithTimeout(url, ms) {
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const opts = { cache: 'no-cache', mode: 'cors' };
    let timer = null;
    if (ctrl) {
      opts.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), ms);
    }
    return fetch(url, opts).finally(() => { if (timer) clearTimeout(timer); });
  }

  /* ============================================================
   *  fetchJson —— 多镜像顺序回退（JSON / flags）
   * ============================================================ */
  async function fetchJson(url) {
    const hosts = MIRRORS.json;
    let lastErr = null;

    for (const host of hosts) {
      const target = isRawUrl(url) ? toMirrorUrl(url, host) : url;
      const bust = target + (target.includes('?') ? '&' : '?') + 't=' + Date.now();
      try {
        LOG('Requesting JSON from ' + host + ':', bust);
        const r = await fetchWithTimeout(bust, 8000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const text = await r.text();
        LOG('Response length:', text.length, 'from', host);
        state.jsonHost = host;
        return JSON.parse(text);
      } catch (err) {
        lastErr = err;
        ERR('JSON source failed (' + host + '):', (err && err.name === 'AbortError') ? 'timeout' : (err.message || err));
      }
    }
    throw lastErr || new Error('All sources failed');
  }

  /* ============================================================
   *  贴图镜像探测 —— 并发 + 优先级延迟，谁先加载成功用谁
   *  只对 raw.githubusercontent.com 的贴图做一次探测并缓存结果。
   * ============================================================ */
  function probeImage(url, timeoutMs) {
    return new Promise(resolve => {
      const img = new Image();
      let done = false;
      const fin = ok => { if (!done) { done = true; img.onload = img.onerror = null; resolve(ok); } };
      img.onload  = () => fin(true);
      img.onerror = () => fin(false);
      setTimeout(() => fin(false), timeoutMs || 12000);
      img.src = url;
    });
  }

  let _textureProbePromise = null;

  function ensureTextureHost(sampleUrl) {
    if (state.textureHost) return Promise.resolve(state.textureHost);
    if (_textureProbePromise) return _textureProbePromise;

    _textureProbePromise = new Promise(resolve => {
      const hosts = MIRRORS.texture;
      let settled = false;
      const pending = [];
      const timers = [];

      const finish = host => {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        pending.forEach(im => { try { im.src = ''; } catch (_) {} });
        state.textureHost = host || 'raw.githubusercontent.com';
        LOG('Texture host selected:', state.textureHost);
        resolve(state.textureHost);
      };

      hosts.forEach((host, i) => {
        timers.push(setTimeout(() => {
          if (settled) return;
          const u = toMirrorUrl(sampleUrl, host);
          const img = new Image();
          pending.push(img);
          img.onload  = () => finish(host);
          img.onerror = () => {};
          img.src = u;
        }, i * 1200));
      });

      timers.push(setTimeout(() => finish(null), 16000));
    });

    return _textureProbePromise;
  }

  function findCurrentGroup(groups) {
    const acId = getCurrentAircraftId();
    if (!acId) return null;
    let g = groups.find(x => String(x.id) === acId);
    if (!g) {
      const inst = getAircraftInstance();
      const fp = (inst && inst.fullPath || '').trim();
      if (fp) {
        const parts = fp.split('/').filter(Boolean);
        const longCode = parts[parts.length - 2];
        if (longCode) g = groups.find(x => String(x.id) === longCode);
      }
    }
    return g || null;
  }

  function flattenForCurrentAircraft(groups) {
    state.currentAcId = getCurrentAircraftId();
    const group = findCurrentGroup(groups);
    if (!group) return [];

    return (group.liveries || []).map(lv => Object.assign({}, lv, {
      _aircraftId: group.id,
      _index: group.index,
      _parts: group.parts
    }));
  }

  function getSlotLabels() {
    const inst = getAircraftInstance();
    if (!inst) return null;

    const group = findCurrentGroup(state.groups);
    let labels = group && group.labels;

    if (!labels) {
      const def = inst.definition || inst.setup;
      labels = def && def.labels;
    }

    if (!labels || typeof labels !== 'object') return null;

    const out = [];
    Object.keys(labels).forEach(name => {
      const raw = labels[name];
      const slots = (Array.isArray(raw) ? raw : [raw])
        .map(s => Number(s))
        .filter(s => !isNaN(s));
      if (slots.length) out.push({ name, slots });
    });

    out.sort((a, b) => a.slots[0] - b.slots[0]);
    return out;
  }

  let _cachedDef = null;
  let _cachedModels = null;

  function getCachedModels() {
    const inst = getAircraftInstance();
    if (!inst) return null;

    const def = inst.definition || inst.setup;
    if (!def || !def.parts) return null;

    if (_cachedDef === def && _cachedModels) return _cachedModels;

    const models = [];
    for (let p = 0; p < def.parts.length; p++) {
      const part = def.parts[p];
      if (!part) continue;
      const model3d = part['3dmodel'];
      if (model3d && model3d._model) {
        models.push({ part: p, model3d });
      }
    }

    _cachedDef = def;
    _cachedModels = models;
    return models;
  }

  function invalidateModelCache() {
    _cachedDef = null;
    _cachedModels = null;
  }

  function makeApplier() {
    const g = W.geofs;
    if (!g) return null;

    const version = parseFloat(g.version) || 0;
    const api = g.api;

    if (typeof api?.changeModelTexture === 'function') {
      if (version >= 3.0 && version <= 3.7) {
        return (model3d, url, idx) => api.changeModelTexture(model3d._model, url, idx);
      }
      return (model3d, url, idx) => api.changeModelTexture(model3d._model, url, { index: idx });
    }

    if (version === 2.9 && api?.Model?.prototype?.changeTexture) {
      return (model3d, url, idx) => api.Model.prototype.changeTexture(url, idx, model3d);
    }

    if (typeof api?.changeModelTexture === 'function') {
      return (model3d, url, idx) => api.changeModelTexture(model3d._model, url, { index: idx });
    }

    return null;
  }

  function applyTestTexture(src, slots) {
    const models = getCachedModels();
    if (!models || !models.length) {
      toast('Aircraft model not ready');
      return;
    }

    const apply = makeApplier();
    if (!apply) {
      toast('No texture-change API available');
      return;
    }

    const t0 = performance.now();
    let applied = 0;

    for (const slot of slots) {
      for (const { model3d } of models) {
        try {
          apply(model3d, src, slot);
          applied++;
        } catch (err) {
          ERR('apply failed — slot ' + slot, err);
        }
      }
    }

    const dt = (performance.now() - t0).toFixed(1);
    LOG(`Test applied to slots [${slots}] in ${dt}ms — ${applied} call(s)`);
  }

  const _fileInput = document.createElement('input');
  _fileInput.type = 'file';
  _fileInput.accept = 'image/*';
  _fileInput.style.display = 'none';
  document.body.appendChild(_fileInput);

  let _currentSlots = null;

  _fileInput.addEventListener('change', () => {
    const f = _fileInput.files && _fileInput.files[0];
    _fileInput.value = '';
    if (!f || !_currentSlots) return;

    if (!f.type || !f.type.startsWith('image/')) {
      toast('Only image files are supported');
      _currentSlots = null;
      return;
    }

    const blobUrl = URL.createObjectURL(f);
    applyTestTexture(blobUrl, _currentSlots);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
    _currentSlots = null;
  });

  function pickAndApply(slots) {
    _currentSlots = slots;
    _fileInput.click();
  }

  /* ---------- Panel ---------- */
  const panel = document.createElement('div');
  panel.id = 'gfl-panel';
  panel.className = 'gfl-panel' + (state.open ? '' : ' gfl-hidden');

  panel.innerHTML = `
    <div class="gfl-glow"></div>
    <div class="gfl-header">
      <span class="gfl-logo"></span>
      <span class="gfl-title">${esc(CONFIG.title)}</span>
      <button class="gfl-btn-close" title="Hide (hotkey)">✕</button>
    </div>
    <div class="gfl-search-wrap">
      <svg class="gfl-search-icon" viewBox="0 0 24 24">
        <circle cx="11" cy="11" r="7"></circle>
        <line x1="16.5" y1="16.5" x2="21" y2="21"></line>
      </svg>
      <input class="gfl-search" type="text" placeholder="Search by livery name or author…" spellcheck="false" autocomplete="off">
      <button class="gfl-search-clear" title="Clear">✕</button>
    </div>
    <div class="gfl-filters"></div>
    <div class="gfl-list"></div>
    <div class="gfl-footer">
      <span class="gfl-count">0 liveries</span>
      <button class="gfl-test-btn" title="Test a livery">Test Livery</button>
      <button class="gfl-key-btn" title="Adjust hotkey">Hotkey</button>
      <button class="gfl-reload" title="Reload JSON">↻</button>
      <span class="gfl-hint"><kbd id="gfl-key-hint">${esc(keyDisplayName(CONFIG.toggleKey))}</kbd> to hide</span>
    </div>
    <div class="gfl-key-panel gfl-hidden">
      <input class="gfl-key-input" type="text" placeholder="Key (e.g. w / F2 / ArrowUp)" spellcheck="false" autocomplete="off" maxlength="20">
      <button class="gfl-key-bind" title="Bind key">Bind</button>
      <button class="gfl-key-reset" title="Reset to default">Reset</button>
    </div>
  `;

  document.body.appendChild(panel);

  const $ = s => panel.querySelector(s);
  const headerEl    = $('.gfl-header');
  const searchEl    = $('.gfl-search');
  const clearEl     = $('.gfl-search-clear');
  const filtersEl   = $('.gfl-filters');
  const listEl      = $('.gfl-list');
  const countEl     = $('.gfl-count');
  const reloadBtn   = $('.gfl-reload');
  const testBtn     = $('.gfl-test-btn');
  const keyBtn      = $('.gfl-key-btn');
  const keyPanel    = $('.gfl-key-panel');
  const keyInput    = $('.gfl-key-input');
  const keyBind     = $('.gfl-key-bind');
  const keyReset    = $('.gfl-key-reset');

  /* ---------- Test modal ---------- */
  const modal = document.createElement('div');
  modal.id = 'gfl-modal';
  modal.className = 'gfl-modal gfl-hidden';
  modal.innerHTML = `
    <div class="gfl-modal-backdrop"></div>
    <div class="gfl-modal-box">
      <div class="gfl-modal-header">
        <span>Test Livery</span>
        <button class="gfl-modal-close" title="Close">✕</button>
      </div>
      <div class="gfl-modal-body"></div>
      <div class="gfl-modal-footer">
        <button class="gfl-modal-cancel">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const modalBackdrop = modal.querySelector('.gfl-modal-backdrop');
  const modalClose    = modal.querySelector('.gfl-modal-close');
  const modalCancel   = modal.querySelector('.gfl-modal-cancel');
  const modalBody     = modal.querySelector('.gfl-modal-body');

  let currentModalLabels = null;

  function openModal() {
    invalidateModelCache();
    getCachedModels();
    modal.classList.remove('gfl-hidden');
    renderModalBody();
  }
  function closeModal() {
    modal.classList.add('gfl-hidden');
  }

  modalClose.addEventListener('click', closeModal);
  modalCancel.addEventListener('click', closeModal);
  modalBackdrop.addEventListener('click', closeModal);

  function renderModalBody() {
    const labels = getSlotLabels();
    currentModalLabels = labels;

    if (!labels || !labels.length) {
      modalBody.innerHTML = `
        <div class="gfl-modal-empty">
          This aircraft has no slot definitions (<code>labels</code>) available.
        </div>`;
      return;
    }

    modalBody.innerHTML = labels.map((item, i) => `
      <div class="gfl-slot-row" data-row="${i}">
        <div class="gfl-slot-top">
          <button class="gfl-slot-btn" data-row="${i}">LOAD IMAGE</button>
          <span class="gfl-slot-name">${esc(item.name)}</span>
        </div>
        <div class="gfl-slot-urlwrap">
          <input class="gfl-slot-url" type="text" data-row="${i}" placeholder="Paste image URL (discord / imgbb / github…)" spellcheck="false" autocomplete="off">
          <button class="gfl-slot-apply" data-row="${i}">Set</button>
        </div>
      </div>
    `).join('');

    modalBody.querySelectorAll('.gfl-slot-row').forEach(rowEl => {
      const rowIdx = Number(rowEl.dataset.row);
      const row = labels[rowIdx];
      if (!row) return;

      const btn = rowEl.querySelector('.gfl-slot-btn');
      btn.addEventListener('click', () => pickAndApply(row.slots));

      const urlInput = rowEl.querySelector('.gfl-slot-url');
      const applyBtn = rowEl.querySelector('.gfl-slot-apply');

      function applyFromUrl() {
        const url = (urlInput.value || '').trim();
        if (!url) { toast('Enter an image URL first'); return; }
        applyTestTexture(resolveUrl(url), row.slots);
        LOG('Applied URL to slots [' + row.slots + ']:', url);
      }
      applyBtn.addEventListener('click', applyFromUrl);
      blockGameKeys(urlInput);

      rowEl.addEventListener('dragover', e => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        rowEl.classList.add('gfl-row-dragover');
      });
      rowEl.addEventListener('dragleave', e => {
        e.preventDefault();
        e.stopPropagation();
        rowEl.classList.remove('gfl-row-dragover');
      });
      rowEl.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        rowEl.classList.remove('gfl-row-dragover');

        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (!f) return;
        if (!f.type || !f.type.startsWith('image/')) {
          toast('Only image files are supported');
          return;
        }

        const blobUrl = URL.createObjectURL(f);
        applyTestTexture(blobUrl, row.slots);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
      });
    });
  }

  testBtn.addEventListener('click', () => {
    const inst = getAircraftInstance();
    if (!inst) { toast('Load an aircraft first'); return; }
    openModal();
  });

  function flagHtml(o) {
    if (o.flag) {
      return '<img class="gfl-flag" src="' + esc(o.flag) + '" alt="' + esc(o.code || o.id) +
        '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline\'">' +
        '<span class="gfl-flag-fallback" style="display:none">' + esc(o.emoji || o.code || '') + '</span>';
    }
    if (o.emoji) return '<span class="gfl-opt-icon">' + o.emoji + '</span>';
    return '';
  }

  function createSelect(kind, options) {
    const wrap = document.createElement('div');
    wrap.className = 'gfl-select' + (kind === 'country' ? ' gfl-country' : '');
    wrap.dataset.kind = kind;
    wrap.innerHTML =
      '<button class="gfl-select-btn">' +
        '<span class="gfl-select-left">' +
          '<span class="gfl-select-flag"></span>' +
          '<span class="gfl-select-label"></span>' +
        '</span>' +
        '<svg class="gfl-caret" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
      '</button>' +
      '<div class="gfl-select-list"><div class="gfl-select-inner"></div></div>';

    const btn   = wrap.querySelector('.gfl-select-btn');
    const lbl   = wrap.querySelector('.gfl-select-label');
    const flag  = wrap.querySelector('.gfl-select-flag');
    const inner = wrap.querySelector('.gfl-select-inner');

    function refreshOptions() {
      const current = kind === 'type' ? state.type : state.country;
      inner.innerHTML = options.map(o => {
        const n = kind === 'type' ? countByType(o.id) : countByCountry(o.id);
        return '<div class="gfl-opt ' + (current === o.id ? 'gfl-active' : '') + '" data-id="' + esc(o.id) + '">' +
          flagHtml(o) +
          '<span class="gfl-opt-name">' + esc(o.name) + '</span>' +
          '<span class="gfl-opt-num">' + n + '</span>' +
        '</div>';
      }).join('');
    }

    function setCurrent(id) {
      const o = options.find(x => x.id === id) || options[0];
      lbl.textContent = o.name;
      if (o.flag) {
        flag.innerHTML = '<img class="gfl-flag" src="' + esc(o.flag) + '" alt="' + esc(o.code || o.id) +
          '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline\'">' +
          '<span class="gfl-flag-fallback" style="display:none">' + esc(o.emoji || o.code || '') + '</span>';
        flag.style.display = '';
      } else if (o.emoji) {
        flag.textContent = o.emoji;
        flag.style.display = '';
      } else {
        flag.textContent = '';
        flag.style.display = 'none';
      }
    }

    btn.addEventListener('click', e => {
      e.stopPropagation();
      const willOpen = !wrap.classList.contains('gfl-open');
      document.querySelectorAll('.gfl-select.gfl-open').forEach(s => s.classList.remove('gfl-open'));
      if (willOpen) { wrap.classList.add('gfl-open'); refreshOptions(); }
    });

    inner.addEventListener('click', e => {
      const opt = e.target.closest('.gfl-opt');
      if (!opt) return;
      const id = opt.dataset.id;
      if (kind === 'type') state.type = id; else state.country = id;
      setCurrent(id);
      wrap.classList.remove('gfl-open');
      refreshSelects();
      renderList();
    });

    setCurrent(kind === 'type' ? state.type : state.country);
    refreshOptions();

    return { wrap, refreshOptions, setCurrent };
  }

  const typeSel = createSelect('type', TYPES);
  filtersEl.appendChild(typeSel.wrap);

  function ensureCountrySelect() {
    if (countrySel || !COUNTRIES.length) return;
    countrySel = createSelect('country', COUNTRIES);
    filtersEl.appendChild(countrySel.wrap);
    refreshSelects();
  }

  function refreshSelects() {
    typeSel.refreshOptions();
    if (countrySel) countrySel.refreshOptions();
  }

  function blockGameKeys(el) {
    if (!el) return;
    ['keydown', 'keypress', 'keyup'].forEach(type => {
      el.addEventListener(type, e => { e.stopPropagation(); }, true);
    });
  }
  blockGameKeys(searchEl);
  blockGameKeys(keyInput);

  window.addEventListener('keydown', e => {
    if (isTyping() && e.key !== 'Enter') e.stopImmediatePropagation();
  }, true);

  window.addEventListener('keydown', e => {
    const el = document.activeElement;
    if (!el || !el.classList || !el.classList.contains('gfl-slot-url')) return;
    if (e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    const rowEl = el.closest('.gfl-slot-row');
    if (!rowEl) return;
    const rowIdx = Number(rowEl.dataset.row);
    const row = currentModalLabels ? currentModalLabels[rowIdx] : null;
    if (!row) return;
    const url = (el.value || '').trim();
    if (!url) { toast('Enter an image URL first'); return; }
    applyTestTexture(resolveUrl(url), row.slots);
    LOG('Applied URL to slots [' + row.slots + ']:', url);
  }, true);

  function updateKeyHint() {
    const el = document.getElementById('gfl-key-hint');
    if (el) el.textContent = keyDisplayName(CONFIG.toggleKey);
  }

  function doBindKey() {
    const raw = (keyInput.value || '').trim();
    if (!raw) { toast('Please enter a key to bind'); return; }
    CONFIG.toggleKey = raw;
    try { localStorage.setItem(STORAGE_KEY, raw); } catch (e) { /* ignore */ }
    updateKeyHint();
    keyPanel.classList.add('gfl-hidden');
    keyInput.value = '';
    toast('Hotkey bound: ' + raw);
    LOG('Hotkey bound to:', raw);
  }

  function doResetKey() {
    CONFIG.toggleKey = 'w';
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    updateKeyHint();
    keyInput.value = '';
    keyPanel.classList.add('gfl-hidden');
    toast('Reset to default key: W');
  }

  keyBtn.addEventListener('click', e => {
    e.stopPropagation();
    keyPanel.classList.toggle('gfl-hidden');
    if (!keyPanel.classList.contains('gfl-hidden')) {
      keyInput.focus();
      keyInput.select();
    }
  });
  keyBind.addEventListener('click', e => { e.stopPropagation(); doBindKey(); });
  keyReset.addEventListener('click', e => { e.stopPropagation(); doResetKey(); });
  keyInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); doBindKey(); }
  });

  /* ---------- CSS (unchanged from 1.9) ---------- */
  const CSS = `
  .gfl-panel{position:fixed;top:70px;left:24px;width:360px;height:auto;max-height:min(82vh,720px);display:flex;flex-direction:column;border-radius:18px;z-index:2147483000;color:#e6edf8;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.45;background:linear-gradient(180deg,rgba(20,26,42,.90) 0%,rgba(11,15,24,.94) 100%);-webkit-backdrop-filter:blur(22px) saturate(160%);backdrop-filter:blur(22px) saturate(160%);border:1px solid rgba(255,255,255,.09);box-shadow:0 28px 70px -14px rgba(0,0,0,.85),0 0 0 1px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.07);transition:opacity .24s ease,transform .24s cubic-bezier(.2,.85,.3,1),visibility .24s;transform-origin:top left;--gfl-mx:50%;--gfl-my:0%;overflow:hidden;user-select:none;-webkit-user-select:none}
  .gfl-panel.gfl-hidden{opacity:0;visibility:hidden;pointer-events:none;transform:scale(.93) translateY(-10px)}
  .gfl-glow{position:absolute;inset:0;pointer-events:none;z-index:0;opacity:0;transition:opacity .35s ease;background:radial-gradient(420px circle at var(--gfl-mx) var(--gfl-my),rgba(88,166,255,.16),rgba(140,110,255,.07) 42%,transparent 68%)}
  .gfl-panel:hover .gfl-glow{opacity:1}
  .gfl-panel::after{content:'';position:absolute;inset:0;border-radius:inherit;pointer-events:none;z-index:5;padding:1px;background:radial-gradient(300px circle at var(--gfl-mx) var(--gfl-my),rgba(130,190,255,.75),rgba(150,120,255,.25) 40%,transparent 65%);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask-composite:exclude;opacity:0;transition:opacity .35s ease}
  .gfl-panel:hover::after{opacity:1}
  .gfl-header{position:relative;z-index:2;display:flex;align-items:center;gap:9px;padding:13px 14px 11px;cursor:grab;flex-shrink:0}
  .gfl-header:active{cursor:grabbing}
  .gfl-logo{width:9px;height:9px;border-radius:50%;background:linear-gradient(135deg,#58a6ff,#a78bfa);box-shadow:0 0 10px rgba(88,166,255,.85),0 0 22px rgba(88,166,255,.35);flex-shrink:0}
  .gfl-title{flex:1;font-size:13.5px;font-weight:600;letter-spacing:.4px;color:#eaf2ff;text-shadow:0 1px 2px rgba(0,0,0,.5)}
  .gfl-btn-close{width:24px;height:24px;border:none;border-radius:7px;background:rgba(255,255,255,.05);color:#8b98ad;font-size:11px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .18s,color .18s,transform .18s}
  .gfl-btn-close:hover{background:rgba(255,90,90,.18);color:#ff8b8b;transform:rotate(90deg)}
  .gfl-search-wrap{position:relative;z-index:2;padding:0 14px 10px;flex-shrink:0}
  .gfl-search-icon{position:absolute;left:25px;top:50%;transform:translateY(-62%);width:14px;height:14px;pointer-events:none;fill:none;stroke:#6b7a90;stroke-width:2;stroke-linecap:round;transition:stroke .2s}
  .gfl-search-wrap:focus-within .gfl-search-icon{stroke:#58a6ff}
  .gfl-search{width:100%;height:37px;box-sizing:border-box;padding:0 32px 0 34px;border-radius:11px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.075);color:#e6edf8;font:inherit;font-size:12.5px;outline:none;transition:border-color .2s,background .2s,box-shadow .2s}
  .gfl-search::placeholder{color:#5d6b80}
  .gfl-search:focus{border-color:rgba(88,166,255,.55);background:rgba(88,166,255,.06);box-shadow:0 0 0 3px rgba(88,166,255,.10)}
  .gfl-search-clear{position:absolute;right:23px;top:50%;transform:translateY(-62%);width:17px;height:17px;border:none;border-radius:50%;background:rgba(255,255,255,.10);color:#9aa8bd;font-size:9px;line-height:1;cursor:pointer;display:none;align-items:center;justify-content:center;transition:background .18s,color .18s}
  .gfl-search-clear:hover{background:rgba(255,255,255,.2);color:#fff}
  .gfl-search-clear.gfl-on{display:flex}
  .gfl-filters{display:flex;flex-direction:column;gap:8px;margin:0 14px;flex-shrink:0}
  .gfl-filters .gfl-select{margin:0}
  .gfl-select{position:relative;z-index:3}
  .gfl-select.gfl-open{z-index:20}
  .gfl-select-left{display:flex;align-items:center;gap:7px;min-width:0}
  .gfl-select-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .gfl-select-flag{display:none;width:18px;height:13px;flex-shrink:0}
  .gfl-flag{width:18px;height:13px;border-radius:2px;object-fit:cover;display:inline-block;vertical-align:middle;box-shadow:0 0 0 1px rgba(255,255,255,.18);flex-shrink:0}
  .gfl-flag-fallback{font-size:13px;line-height:1}
  .gfl-name-flag{margin-left:5px}
  .gfl-select-btn{width:100%;height:37px;box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;padding:0 12px;border-radius:11px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.075);color:#cfdaea;font:inherit;font-size:12.5px;cursor:pointer;outline:none;transition:border-color .2s,background .2s,box-shadow .2s}
  .gfl-select-btn:hover{background:rgba(255,255,255,.075)}
  .gfl-select.gfl-open .gfl-select-btn{border-color:rgba(88,166,255,.55);background:rgba(88,166,255,.07);box-shadow:0 0 0 3px rgba(88,166,255,.10)}
  .gfl-caret{width:14px;height:14px;flex-shrink:0;fill:none;stroke:#7c8ba1;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;transition:transform .28s cubic-bezier(.2,.8,.3,1),stroke .2s}
  .gfl-select.gfl-open .gfl-caret{transform:rotate(180deg);stroke:#58a6ff}
  .gfl-select-list{position:absolute;left:0;right:0;top:100%;overflow:hidden;max-height:0;opacity:0;margin-top:0;transition:max-height .3s cubic-bezier(.2,.8,.3,1),opacity .22s ease,margin-top .3s}
  .gfl-select.gfl-open .gfl-select-list{max-height:220px;opacity:1;margin-top:6px}
  .gfl-select-inner{max-height:220px;overflow-y:auto;padding:6px;border-radius:12px;background:rgba(10,14,22,.92);border:1px solid rgba(255,255,255,.08);box-shadow:0 12px 30px -8px rgba(0,0,0,.7);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}
  .gfl-opt{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:8px;cursor:pointer;font-size:12.5px;color:#b9c6d8;transition:background .15s,color .15s}
  .gfl-opt:hover{background:rgba(255,255,255,.06);color:#e6edf8}
  .gfl-opt.gfl-active{background:linear-gradient(90deg,rgba(88,166,255,.18),rgba(140,110,255,.10));color:#9dcbff;font-weight:500}
  .gfl-opt-icon{font-size:12px;width:15px;text-align:center;opacity:.9}
  .gfl-opt-name{flex:1}
  .gfl-opt-num{font-size:10.5px;color:#68758a;background:rgba(255,255,255,.055);padding:1px 7px;border-radius:20px}
  .gfl-opt.gfl-active .gfl-opt-num{color:#7fb7ff;background:rgba(88,166,255,.16)}
  .gfl-list{position:relative;z-index:2;flex:1;min-height:60px;overflow-y:auto;padding:12px 10px 6px;display:flex;flex-direction:column;gap:7px;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.20) transparent;overscroll-behavior:contain}
  .gfl-list::-webkit-scrollbar{width:9px}
  .gfl-list::-webkit-scrollbar-track{background:rgba(255,255,255,.035);border-radius:9px;margin:4px 0}
  .gfl-list::-webkit-scrollbar-thumb{background:rgba(255,255,255,.17);border-radius:9px;border:2px solid transparent;background-clip:padding-box;transition:background .2s}
  .gfl-list::-webkit-scrollbar-thumb:hover{background:rgba(88,166,255,.55);background-clip:padding-box}
  .gfl-select-inner::-webkit-scrollbar{width:9px}
  .gfl-select-inner::-webkit-scrollbar-track{background:rgba(255,255,255,.035);border-radius:9px}
  .gfl-select-inner::-webkit-scrollbar-thumb{background:rgba(255,255,255,.17);border-radius:9px;border:2px solid transparent;background-clip:padding-box}
  .gfl-select-inner::-webkit-scrollbar-thumb:hover{background:rgba(88,166,255,.55);background-clip:padding-box}
  .gfl-card{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:rgba(255,255,255,.032);border:1px solid rgba(255,255,255,.055);cursor:pointer;position:relative;overflow:hidden;flex-shrink:0;transition:background .18s,border-color .18s,transform .18s,box-shadow .18s;animation:gfl-in .3s cubic-bezier(.2,.8,.3,1) both}
  @keyframes gfl-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .gfl-card::before{content:'';position:absolute;left:0;top:0;bottom:0;width:2px;background:linear-gradient(180deg,#58a6ff,#a78bfa);opacity:0;transition:opacity .2s}
  .gfl-card:hover{background:rgba(255,255,255,.075);border-color:rgba(88,166,255,.32);transform:translateY(-1px);box-shadow:0 6px 18px -8px rgba(88,166,255,.5)}
  .gfl-card:hover::before{opacity:1}
  .gfl-card.gfl-loading{opacity:.55;pointer-events:none}
  .gfl-info{flex:1;min-width:0}
  .gfl-name{font-size:13px;font-weight:600;color:#e8f0fd;margin-bottom:3px;line-height:1.35;overflow-wrap:anywhere;word-break:break-word}
  .gfl-sub{font-size:10.5px;color:#7c8ba1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:5px}
  .gfl-author{color:#8fa5c2}
  .gfl-tags{display:flex;gap:4px;flex-wrap:wrap}
  .gfl-tag{font-size:9.5px;line-height:1;padding:3px 6px;border-radius:5px;background:rgba(88,166,255,.10);color:#7fb0e8;border:1px solid rgba(88,166,255,.16);white-space:nowrap}
  .gfl-empty{padding:34px 16px;text-align:center;color:#5d6b80;font-size:12px}
  .gfl-empty span{display:block;font-size:24px;margin-bottom:8px;opacity:.4}
  .gfl-empty code{color:#8fa5c2;font-size:10.5px;background:rgba(255,255,255,.05);padding:2px 5px;border-radius:4px;word-break:break-all;display:inline-block;margin-top:6px;max-width:100%}
  .gfl-footer{position:relative;z-index:2;display:flex;align-items:center;justify-content:space-between;padding:9px 14px 11px;border-top:1px solid rgba(255,255,255,.055);font-size:10.5px;color:#5d6b80;flex-shrink:0;gap:8px;flex-wrap:wrap}
  .gfl-hint kbd{display:inline-block;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.1);border-bottom-width:2px;font-family:inherit;font-size:9.5px;color:#8fa0b8}
  .gfl-reload{width:20px;height:20px;border:none;border-radius:6px;background:rgba(255,255,255,.05);color:#8b98ad;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .18s,color .18s,transform .18s}
  .gfl-reload:hover{background:rgba(88,166,255,.18);color:#58a6ff;transform:rotate(180deg)}
  .gfl-test-btn{height:20px;padding:0 8px;border:1px solid rgba(255,154,60,.35);border-radius:6px;background:rgba(255,154,60,.12);color:#ffb266;font-size:9.5px;font-weight:500;cursor:pointer;display:flex;align-items:center;transition:background .18s,color .18s,border-color .18s}
  .gfl-test-btn:hover{background:rgba(255,154,60,.22);color:#ffcb91;border-color:rgba(255,154,60,.55)}
  .gfl-key-btn{height:20px;padding:0 8px;border:1px solid rgba(88,166,255,.35);border-radius:6px;background:rgba(88,166,255,.12);color:#9dcbff;font-size:9.5px;font-weight:500;cursor:pointer;display:flex;align-items:center;transition:background .18s,color .18s,border-color .18s}
  .gfl-key-btn:hover{background:rgba(88,166,255,.22);color:#cfe2ff;border-color:rgba(88,166,255,.55)}
  .gfl-key-panel{display:flex;align-items:center;gap:6px;padding:8px 14px;border-top:1px solid rgba(255,255,255,.055);flex-shrink:0;background:rgba(255,255,255,.025)}
  .gfl-key-panel.gfl-hidden{display:none}
  .gfl-key-input{flex:1;min-width:0;height:30px;box-sizing:border-box;padding:0 10px;border-radius:8px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08);color:#e6edf8;font:inherit;font-size:12px;outline:none;transition:border-color .2s}
  .gfl-key-input::placeholder{color:#5d6b80}
  .gfl-key-input:focus{border-color:rgba(88,166,255,.5);background:rgba(88,166,255,.06)}
  .gfl-key-bind,.gfl-key-reset{height:30px;padding:0 12px;border-radius:8px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.05);color:#cfdaea;font-size:11.5px;cursor:pointer;transition:background .18s,color .18s;flex-shrink:0}
  .gfl-key-bind{background:rgba(88,166,255,.14);border-color:rgba(88,166,255,.3);color:#9dcbff}
  .gfl-key-bind:hover{background:rgba(88,166,255,.26);color:#cfe2ff}
  .gfl-key-reset:hover{background:rgba(255,255,255,.12);color:#e6edf8}
  #gfl-toast{position:fixed;left:50%;bottom:56px;transform:translate(-50%,16px);padding:9px 18px;border-radius:10px;background:rgba(16,22,34,.95);border:1px solid rgba(88,166,255,.32);box-shadow:0 12px 34px -10px rgba(0,0,0,.8),0 0 0 1px rgba(0,0,0,.4);color:#cfe2ff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;font-size:12.5px;-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);z-index:2147483001;opacity:0;pointer-events:none;transition:opacity .25s ease,transform .25s cubic-bezier(.2,.8,.3,1)}
  #gfl-toast.gfl-show{opacity:1;transform:translate(-50%,0)}
  .gfl-modal{position:fixed;inset:0;z-index:2147483002;display:flex;align-items:center;justify-content:center;opacity:0;visibility:hidden;transition:opacity .2s ease,visibility .2s}
  .gfl-modal.gfl-hidden{opacity:0;visibility:hidden;pointer-events:none}
  .gfl-modal:not(.gfl-hidden){opacity:1;visibility:visible}
  .gfl-modal-backdrop{position:absolute;inset:0;background:rgba(0,0,0,.55);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
  .gfl-modal-box{position:relative;width:460px;max-width:92vw;max-height:80vh;display:flex;flex-direction:column;background:linear-gradient(180deg,rgba(20,26,42,.96) 0%,rgba(11,15,24,.98) 100%);border:1px solid rgba(255,255,255,.10);border-radius:16px;box-shadow:0 30px 80px -20px rgba(0,0,0,.9),inset 0 1px 0 rgba(255,255,255,.06);color:#e6edf8;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;animation:gfl-modal-in .25s cubic-bezier(.2,.85,.3,1);overflow:hidden}
  @keyframes gfl-modal-in{from{opacity:0;transform:scale(.94) translateY(8px)}to{opacity:1;transform:none}}
  .gfl-modal-header{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;font-size:14px;font-weight:600;border-bottom:1px solid rgba(255,255,255,.06);flex-shrink:0}
  .gfl-modal-close{width:24px;height:24px;border:none;border-radius:7px;background:rgba(255,255,255,.05);color:#8b98ad;font-size:11px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .18s,color .18s}
  .gfl-modal-close:hover{background:rgba(255,90,90,.18);color:#ff8b8b}
  .gfl-modal-body{padding:16px;overflow-y:auto;flex:1}
  .gfl-modal-body::-webkit-scrollbar{width:8px}
  .gfl-modal-body::-webkit-scrollbar-track{background:rgba(255,255,255,.035);border-radius:8px}
  .gfl-modal-body::-webkit-scrollbar-thumb{background:rgba(255,255,255,.17);border-radius:8px}
  .gfl-modal-body::-webkit-scrollbar-thumb:hover{background:rgba(88,166,255,.55)}
  .gfl-modal-empty{text-align:center;padding:30px 16px;color:#5d6b80;font-size:12px}
  .gfl-modal-empty code{color:#8fa5c2;background:rgba(255,255,255,.05);padding:2px 5px;border-radius:4px}
  .gfl-slot-row{display:flex;flex-direction:column;gap:8px;margin-bottom:10px;padding:9px;border-radius:10px;border:2px dashed transparent;transition:border-color .18s ease,background .18s ease}
  .gfl-slot-row:last-child{margin-bottom:0}
  .gfl-slot-row.gfl-row-dragover{border-color:rgba(88,166,255,.70);background:rgba(88,166,255,.12)}
  .gfl-slot-top{display:flex;align-items:center;gap:12px}
  .gfl-slot-btn{flex-shrink:0;width:150px;height:40px;border:none;border-radius:8px;background:linear-gradient(180deg,#ff9a3c 0%,#e07820 100%);color:#fff;font-size:12.5px;font-weight:600;letter-spacing:.5px;cursor:pointer;pointer-events:auto;transition:transform .12s ease,box-shadow .18s ease,filter .18s ease;box-shadow:0 6px 14px -6px rgba(224,120,32,.55),inset 0 1px 0 rgba(255,255,255,.25)}
  .gfl-slot-btn:hover{filter:brightness(1.08);transform:translateY(-1px);box-shadow:0 10px 20px -8px rgba(224,120,32,.7),inset 0 1px 0 rgba(255,255,255,.3)}
  .gfl-slot-btn:active{transform:translateY(0);filter:brightness(.95)}
  .gfl-slot-name{flex:1;font-size:13px;color:#cfdaea;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}
  .gfl-slot-urlwrap{display:flex;align-items:center;gap:6px}
  .gfl-slot-url{flex:1;min-width:0;height:30px;box-sizing:border-box;padding:0 10px;border-radius:8px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08);color:#e6edf8;font:inherit;font-size:11.5px;outline:none;transition:border-color .2s}
  .gfl-slot-url::placeholder{color:#5d6b80}
  .gfl-slot-url:focus{border-color:rgba(88,166,255,.5);background:rgba(88,166,255,.06)}
  .gfl-slot-apply{height:30px;padding:0 14px;border-radius:8px;border:1px solid rgba(88,166,255,.3);background:rgba(88,166,255,.14);color:#9dcbff;font-size:11.5px;font-weight:500;cursor:pointer;flex-shrink:0;transition:background .18s,color .18s}
  .gfl-slot-apply:hover{background:rgba(88,166,255,.26);color:#cfe2ff}
  .gfl-modal-footer{display:flex;justify-content:flex-end;padding:12px 16px;border-top:1px solid rgba(255,255,255,.06);flex-shrink:0}
  .gfl-modal-cancel{height:32px;padding:0 14px;border:1px solid rgba(255,255,255,.10);border-radius:8px;background:rgba(255,255,255,.05);color:#cfdaea;font-size:12px;cursor:pointer;transition:background .18s,color .18s}
  .gfl-modal-cancel:hover{background:rgba(255,255,255,.10);color:#e6edf8}
  `;

  const styleEl = document.createElement('style');
  styleEl.textContent = CSS;
  document.head.appendChild(styleEl);

  panel.addEventListener('pointermove', e => {
    const r = panel.getBoundingClientRect();
    panel.style.setProperty('--gfl-mx', (e.clientX - r.left) + 'px');
    panel.style.setProperty('--gfl-my', (e.clientY - r.top) + 'px');
  }, { passive: true });

  (function enableDrag() {
    let drag = null;
    headerEl.addEventListener('pointerdown', e => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      drag = { px: e.clientX, py: e.clientY, left: r.left, top: r.top };
      headerEl.setPointerCapture(e.pointerId);
      panel.style.transition = 'none';
      e.preventDefault();
    });
    headerEl.addEventListener('pointermove', e => {
      if (!drag) return;
      const w = panel.offsetWidth, h = panel.offsetHeight;
      let x = drag.left + (e.clientX - drag.px);
      let y = drag.top + (e.clientY - drag.py);
      x = Math.max(6, Math.min(window.innerWidth - w - 6, x));
      y = Math.max(6, Math.min(window.innerHeight - h - 6, y));
      panel.style.left = x + 'px';
      panel.style.top = y + 'px';
    });
    const endDrag = e => {
      if (!drag) return;
      drag = null;
      panel.style.transition = '';
      try { headerEl.releasePointerCapture(e.pointerId); } catch (_) {}
    };
    headerEl.addEventListener('pointerup', endDrag);
    headerEl.addEventListener('pointercancel', endDrag);
  })();

  function setOpen(open) { state.open = open; panel.classList.toggle('gfl-hidden', !open); }
  function toggle() { setOpen(!state.open); }
  $('.gfl-btn-close').addEventListener('click', () => setOpen(false));

  window.addEventListener('keydown', e => {
    if (!keyMatch(e, CONFIG.toggleKey)) return;
    if (e.repeat) return;
    if (isTyping()) return;
    e.preventDefault();
    toggle();
  }, true);

  let searchTimer = null;
  searchEl.addEventListener('input', () => {
    const v = searchEl.value;
    clearEl.classList.toggle('gfl-on', !!v);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = v; renderList(); }, 120);
  });
  clearEl.addEventListener('click', () => {
    searchEl.value = ''; state.query = ''; clearEl.classList.remove('gfl-on');
    renderList(); searchEl.focus();
  });

  document.addEventListener('click', e => {
    document.querySelectorAll('.gfl-select.gfl-open').forEach(s => { if (!s.contains(e.target)) s.classList.remove('gfl-open'); });
    if (keyPanel && !keyPanel.contains(e.target) && !keyBtn.contains(e.target)) keyPanel.classList.add('gfl-hidden');
  });
  panel.addEventListener('click', e => {
    document.querySelectorAll('.gfl-select.gfl-open').forEach(s => { if (!s.contains(e.target)) s.classList.remove('gfl-open'); });
  });

  reloadBtn.addEventListener('click', () => { LOG('Manual reload'); loadData(); });

  function matchesType(item, typeId) {
    if (typeId === 'all') return true;
    const t = String(item.type || '').toLowerCase();
    if (t === typeId) return true;
    return (item.tags || []).map(x => String(x).toLowerCase()).includes(typeId);
  }
  function matchesCountry(item, countryId) {
    if (countryId === 'all') return true;
    return String(item.country || '') === String(countryId);
  }
  function liveryPasses(item, f) {
    if (!matchesType(item, f.type)) return false;
    if (!matchesCountry(item, f.country)) return false;
    if (f.query) {
      const q = f.query.trim().toLowerCase();
      if (q) {
        const hay = [item.name, item.author]
          .filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
    }
    return true;
  }
  function countByType(typeId) {
    return state.data.filter(x => liveryPasses(x, { type: typeId, country: state.country, query: state.query })).length;
  }
  function countByCountry(countryId) {
    return state.data.filter(x => liveryPasses(x, { type: state.type, country: countryId, query: state.query })).length;
  }
  function getFiltered() {
    const q = state.query.trim().toLowerCase();
    const list = state.data.filter(item => liveryPasses(item, { type: state.type, country: state.country, query: q }));
    list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
    return list;
  }

  function renderList() {
    const list = getFiltered();
    listEl.innerHTML = '';

    if (!list.length) {
      if (!state.currentAcId) {
        listEl.innerHTML = `<div class="gfl-empty"><span>⏳</span>Loading aircraft…</div>`;
      } else {
        const acInJson = state.groups.some(g => String(g.id) === state.currentAcId);
        if (!acInJson) {
          listEl.innerHTML = `<div class="gfl-empty"><span>✈</span>No liveries available for this aircraft</div>`;
        }
        else if (state.lastError) {
          listEl.innerHTML = `<div class="gfl-empty"><span>⚠</span>Failed to load liveries<br><code>${esc(state.lastError)}</code></div>`;
        }
        else {
          listEl.innerHTML = `<div class="gfl-empty"><span>🔍</span>No matching liveries</div>`;
        }
      }
    } else {
      const frag = document.createDocumentFragment();
      list.forEach((item, i) => frag.appendChild(buildCard(item, i)));
      listEl.appendChild(frag);
    }

    countEl.textContent = `${list.length} ${list.length === 1 ? 'livery' : 'liveries'}`;
  }

  function buildCard(item, index) {
    const name = item.name || 'Untitled Livery';
    const el = document.createElement('div');
    el.className = 'gfl-card';
    el.style.animationDelay = Math.min(index * 22, 300) + 'ms';

    const tags = (item.tags || []).slice(0, CONFIG.maxThumbs);
    if (!tags.length && item.type) tags.push(TYPE_MAP[item.type] || item.type);

    const c = item.country;
    const nameFlag = (c && c !== 'all') ? flagHtmlFor(c, 'gfl-name-flag') : '';

    el.innerHTML = `
      <div class="gfl-info">
        <div class="gfl-name">${esc(name)}${nameFlag ? ' ' + nameFlag : ''}</div>
        <div class="gfl-sub">
          <span class="gfl-author">by ${esc(item.author || 'Unknown')}</span>
        </div>
        <div class="gfl-tags">${tags.map(t => `<span class="gfl-tag">${esc(TYPE_MAP[t] || t)}</span>`).join('')}</div>
      </div>
    `;
    el.addEventListener('click', () => applyLivery(item, el));
    return el;
  }

  async function applyLivery(livery, cardEl) {
    const inst = getAircraftInstance();
    if (!inst) return;

    const acId = getCurrentAircraftId();
    if (livery._aircraftId && acId && String(livery._aircraftId) !== acId) return;

    const texRaw   = livery.texture || livery.textureUrl;
    const idxRaw   = livery._index;
    const partsRaw = livery._parts;
    if (!texRaw) return;

    const models = getCachedModels();
    if (!models || !models.length) {
      ERR('No models cached');
      return;
    }

    const apply = makeApplier();
    if (!apply) { ERR('No texture-change API available'); return; }

    const items = [];

    if (Array.isArray(texRaw)) {
      const indexes = Array.isArray(idxRaw) ? idxRaw : [idxRaw];
      const parts   = Array.isArray(partsRaw) ? partsRaw : [partsRaw];

      for (let i = 0; i < texRaw.length; i++) {
        const t = texRaw[i];
        if (t && typeof t === 'object' && t.url) {
          items.push({
            url  : resolveUrl(t.url),
            index: t.index != null ? t.index : indexes[i],
            part : t.part  != null ? t.part  : (parts[i] != null ? parts[i] : 0)
          });
        } else if (typeof t === 'string') {
          items.push({
            url  : resolveUrl(t),
            index: indexes[i],
            part : parts[i] != null ? parts[i] : 0
          });
        }
      }
    } else if (typeof texRaw === 'string') {
      const idx   = Array.isArray(idxRaw)   ? idxRaw[0]   : idxRaw;
      const part  = Array.isArray(partsRaw) ? partsRaw[0] : (partsRaw != null ? partsRaw : 0);
      items.push({ url: resolveUrl(texRaw), index: idx, part });
    }

    let valid = items.filter(it => it.url && it.index != null);
    if (!valid.length) return;

    // 若贴图来自 raw.githubusercontent.com，先确保已选出可达镜像并重写 URL。
    const rawItems = valid.filter(it => isRawUrl(it.url));
    if (rawItems.length && (!state.textureHost || state.textureHost === 'raw.githubusercontent.com')) {
      if (cardEl) cardEl.classList.add('gfl-loading');
      await ensureTextureHost(rawItems[0].url);
      valid = items.map(it => ({
        ...it,
        url: isRawUrl(it.url) && state.textureHost !== 'raw.githubusercontent.com'
          ? toMirrorUrl(it.url, state.textureHost)
          : it.url
      })).filter(it => it.url && it.index != null);
      if (cardEl) cardEl.classList.remove('gfl-loading');
    }

    LOG(`Applying "${livery.name}" — ${valid.length} item(s), texture host: ${state.textureHost || 'raw'}`);

    if (cardEl) cardEl.classList.add('gfl-loading');

    const byPart = new Map();
    for (const it of valid) {
      const p = it.part != null ? it.part : 0;
      if (!byPart.has(p)) byPart.set(p, []);
      byPart.get(p).push(it);
    }

    const t0 = performance.now();
    let changed = 0;

    for (const { part: pIdx, model3d } of models) {
      const list = byPart.get(pIdx);
      if (!list || !list.length) continue;

      for (const it of list) {
        try {
          apply(model3d, it.url, it.index);
          changed++;
        } catch (err) {
          ERR('Failed slot ' + it.index + ' part ' + pIdx, err);
        }
      }
    }

    const dt = (performance.now() - t0).toFixed(1);

    if (cardEl) cardEl.classList.remove('gfl-loading');
    LOG(`Applied ${changed}/${valid.length} slot(s) in ${dt}ms`);
  }

  W.GeoFSLiverySwitcher = {
    apply: applyLivery, state, reload: loadData, panel, setOpen, toggle,
    current: getCurrentAircraftId,
    setHotkey: (k) => { if (k) { CONFIG.toggleKey = k; try { localStorage.setItem(STORAGE_KEY, k); } catch(e){} updateKeyHint(); } },
    resetHotkey: doResetKey,
    debug: () => {
      const inst = getAircraftInstance();
      const g = W.geofs;
      console.log('--- GeoFS Livery Switcher debug ---');
      console.log('geofs.version:', g && g.version);
      console.log('instance:', inst);
      console.log('instance.aircraftRecord.id:', inst && inst.aircraftRecord && inst.aircraftRecord.id);
      console.log('instance.definition.labels:', inst && inst.definition && inst.definition.labels);
      console.log('resolved id:', getCurrentAircraftId());
      console.log('slot labels:', getSlotLabels());
      console.log('current group:', findCurrentGroup(state.groups));
      console.log('cached models:', getCachedModels());
      console.log('hotkey:', CONFIG.toggleKey);
      console.log('json host:', state.jsonHost);
      console.log('texture host:', state.textureHost);
      console.log('-----------------------------------');
    }
  };

  const FALLBACK = [{
    aircraft: 'Unknown', id: 'unknown', index: [2], parts: [0],
    liveries: [{ name: 'Sample Livery (JSON failed to load)', author: '—',
      type: 'virtual', tags: ['Sample'], texture: '' }]
  }];

  async function loadFlags() {
    try {
      const json = await fetchJson(CONFIG.flagsUrl);
      COUNTRIES = Array.isArray(json) ? json : (json.countries || []);
      COUNTRIES.forEach(c => { COUNTRY_MAP[c.id] = c.name; });
      LOG('Loaded', COUNTRIES.length, 'countries');
    } catch (err) {
      ERR('Flags load failed:', err);
      COUNTRIES = [
        { id: 'all',   name: 'All Countries', emoji: '🌐' },
        { id: 'other', name: 'Other / Intl',  emoji: '🏳️' }
      ];
      COUNTRIES.forEach(c => { COUNTRY_MAP[c.id] = c.name; });
    }
    ensureCountrySelect();
    renderList();
  }

  async function loadData() {
    state.lastError = '';
    let groups = [];
    try {
      const json = await fetchJson(CONFIG.jsonUrl);
      groups = Array.isArray(json) ? json : (json.aircraft || []);
      if (!groups.length) throw new Error('JSON was empty');
      LOG('Loaded', groups.length, 'aircraft group(s) via', state.jsonHost);
    } catch (err) {
      ERR('Load failed:', err);
      state.lastError = err.message || String(err);
      groups = FALLBACK;
      toast('JSON load failed: ' + state.lastError, 4000);
    }
    state.groups = groups;
    state.data = flattenForCurrentAircraft(groups);

    invalidateModelCache();

    refreshSelects();
    renderList();
  }

  (function init() {
    LOG('Version 1.9.1 (multi-mirror)');
    LOG('Hotkey:', CONFIG.toggleKey, '(stored:', !!localStorage.getItem(STORAGE_KEY), ')');
    LOG('Current aircraft ID:', getCurrentAircraftId());

    updateKeyHint();

    requestAnimationFrame(() => {
      const r = panel.getBoundingClientRect();
      if (r.bottom > window.innerHeight) panel.style.top = Math.max(10, window.innerHeight - r.height - 16) + 'px';
      if (r.right > window.innerWidth) panel.style.left = Math.max(10, window.innerWidth - r.width - 16) + 'px';
    });

    loadFlags();
    loadData();

    let lastId = getCurrentAircraftId();

    function checkAircraftChanged() {
      const now = getCurrentAircraftId();
      if (now !== lastId) {
        LOG('Aircraft changed:', lastId, '→', now);
        lastId = now;
        invalidateModelCache();
        loadData();
      }
    }

    setInterval(checkAircraftChanged, 1000);

    (function watchAircraft() {
      checkAircraftChanged();
      requestAnimationFrame(watchAircraft);
    })();
  })();

})();
