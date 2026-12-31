/* Bambuddy private filament control (local patch).
 * Adds a "Private Filaments" button next to "Add Spool" on the Inventory page.
 * Private spools are owned by one user: everyone can see them, only the owner
 * can use them. Exco/admins set privacy directly and approve member requests.
 */
(function () {
  'use strict';
  if (window.__bbPrivateLoaded) return;
  window.__bbPrivateLoaded = true;

  const API_BASE = '/api/v1';
  const BTN_ID = 'bb-private-btn';
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-lock w-4 h-4"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';
  let modal = null;
  let privData = null;
  let badgeData = null;
  let searchTerm = '';

  function token() {
    try { return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || ''; } catch (e) { return ''; }
  }
  async function api(path, opts) {
    const options = Object.assign({ headers: {} }, opts || {});
    const t = token();
    if (t) options.headers['Authorization'] = 'Bearer ' + t;
    if (options.body) options.headers['Content-Type'] = 'application/json';
    const res = await fetch(API_BASE + path, options);
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) {
      const detail = data && (data.detail || data.message);
      throw new Error(typeof detail === 'string' ? detail : ('HTTP ' + res.status));
    }
    return data;
  }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function isInventoryRoute() {
    const p = location.pathname.replace(/\/+$/, '') || '/';
    return p === '/' || p === '/inventory';
  }
  function findToolbar() {
    const candidates = document.querySelectorAll('div.flex.flex-col.gap-4');
    for (const container of candidates) {
      if (!container.classList.contains('sm:flex-row')) continue;
      if (!container.querySelector('h1')) continue;
      const buttons = Array.from(container.querySelectorAll('button')).filter((b) => b.id !== BTN_ID && b.id !== 'bb-scan-toolbar-btn');
      if (buttons.length < 4) continue;
      const addBtn = buttons[buttons.length - 1];
      const toolbar = addBtn.parentElement;
      if (!toolbar || !container.contains(toolbar)) continue;
      return { container, toolbar, addBtn };
    }
    for (const b of document.querySelectorAll('button')) {
      if (b.id === BTN_ID || b.id === 'bb-scan-toolbar-btn') continue;
      const t = (b.textContent || '').trim().toLowerCase();
      if (t === 'add spool' || t.includes('add spool') || t.includes('新增耗材') || t.includes('添加耗材')) {
        return { container: b.parentElement, toolbar: b.parentElement, addBtn: b };
      }
    }
    return null;
  }
  function injectStyle() {
    if (document.getElementById('bb-priv-style')) return;
    const st = document.createElement('style');
    st.id = 'bb-priv-style';
    st.textContent = `
      #bb-private-btn { white-space: nowrap; }
      #bb-priv-overlay { position: fixed; inset: 0; z-index: 10000; display: none; align-items: center;
        justify-content: center; background: rgba(0,0,0,.55); padding: 14px; }
      #bb-priv-overlay.open { display: flex; }
      #bb-priv-dialog { width: min(900px, 100%); max-height: 94vh; max-height: calc(100dvh - 28px); overflow-y: auto;
        -webkit-overflow-scrolling: touch; overscroll-behavior: contain; background: var(--bg-secondary);
        color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 0.75rem;
        padding: 16px; padding-bottom: max(16px, env(safe-area-inset-bottom));
        font-family: inherit; font-size: 14px; line-height: 1.5; box-shadow: var(--card-shadow, 0 18px 48px rgba(0,0,0,.35)); }
      #bb-priv-dialog h2 { margin: 0; font-size: 18px; font-weight: 700; color: var(--text-primary); }
      #bb-priv-dialog h3 { margin: 16px 0 8px; font-size: 15px; font-weight: 700; color: var(--text-primary); }
      #bb-priv-dialog p { margin: 0 0 12px; font-size: 13px; color: var(--text-secondary); }
      #bb-priv-dialog .bb-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
      #bb-priv-dialog input[type=search], #bb-priv-dialog input[type=text], #bb-priv-dialog select {
        width: 100%; box-sizing: border-box; padding: 8px 9px; border-radius: 0.5rem;
        border: 1px solid var(--border-color); background: var(--bg-primary); color: var(--text-primary); font: inherit; }
      #bb-priv-dialog input[type=search] { margin-bottom: 12px; }
      #bb-priv-dialog select { width: auto; max-width: 190px; }
      #bb-priv-dialog input:focus, #bb-priv-dialog select:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
      #bb-priv-close { margin-left: auto; background: transparent; border: 0; color: var(--text-muted); font-size: 22px;
        line-height: 1; cursor: pointer; padding: 2px 6px; }
      #bb-priv-close:hover { color: var(--text-primary); }
      #bb-priv-dialog table { width: 100%; border-collapse: collapse; font-size: 13px; }
      #bb-priv-dialog th, #bb-priv-dialog td { padding: 7px 8px; border-bottom: 1px solid var(--border-color); text-align: left; vertical-align: middle; }
      #bb-priv-dialog th { color: var(--text-secondary); font-weight: 500; position: sticky; top: 0; background: var(--bg-secondary); }
      #bb-priv-dialog button.bb-btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
        border: 0; border-radius: 0.5rem; padding: 8px 16px; font: inherit; font-weight: 500; font-size: 14px;
        background: var(--accent); color: #fff; cursor: pointer; transition: background-color .15s; }
      #bb-priv-dialog button.bb-btn:hover { background: var(--accent-light); }
      #bb-priv-dialog button.bb-btn.secondary { background: var(--bg-tertiary); color: var(--text-primary); }
      #bb-priv-dialog button.bb-btn.secondary:hover { background: var(--text-tertiary); color: #fff; }
      #bb-priv-dialog button.bb-btn.ghost { background: transparent; border: 1px solid var(--border-color); color: var(--text-secondary); }
      #bb-priv-dialog button.bb-btn.ghost:hover { background: var(--bg-tertiary); color: var(--text-primary); }
      #bb-priv-dialog button.bb-btn:disabled { opacity: .5; cursor: not-allowed; }
      .bb-priv-dot { display: inline-block; width: 12px; height: 12px; border-radius: 3px; vertical-align: middle; margin-right: 5px; border: 1px solid var(--border-color); }
      .bb-priv-badge { display: inline-block; font-size: 11px; padding: 2px 6px; border-radius: 999px; background: var(--bg-tertiary); color: var(--text-primary); }
      .bb-priv-badge.priv { background: var(--bg-primary); color: var(--text-primary); border: 1px solid var(--border-color); }
      .bb-priv-inline-badge { display: inline-flex; align-items: center; gap: 3px; margin-left: 6px; padding: 0 6px; height: 18px;
        border-radius: 999px; font-size: 10px; font-weight: 600; line-height: 1; vertical-align: middle; white-space: nowrap; }
      .bb-priv-inline-badge.priv { border: 1px solid rgba(251,191,36,.35); background: rgba(251,191,36,.12); color: #fbbf24; }
      .bb-priv-inline-badge.pending { border: 1px solid var(--border-color); background: var(--bg-tertiary); color: var(--text-secondary); }
      .bb-priv-toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: #111; color: #fff; border: 1px solid #444; border-radius: 8px; padding: 10px 16px; z-index: 10002; font-size: 13px; }
    `;
    document.head.appendChild(st);
  }
  function toast(msg, err) {
    const d = document.createElement('div');
    d.className = 'bb-priv-toast';
    d.style.borderColor = err ? '#dc2626' : '#00ae42';
    d.textContent = msg;
    document.body.appendChild(d);
    setTimeout(() => d.remove(), 3200);
  }
  function closeModal() { if (modal) modal.classList.remove('open'); }
  function ensureModal() {
    if (modal) return modal;
    injectStyle();
    modal = document.createElement('div');
    modal.id = 'bb-priv-overlay';
    modal.innerHTML = '<div id="bb-priv-dialog" role="dialog" aria-modal="true" aria-label="Private filaments">' +
      '<div class="bb-row" style="margin-top:0; justify-content:space-between">' +
      '<h2>Private Filaments</h2>' +
      '<button id="bb-priv-close" type="button" aria-label="Close">×</button></div>' +
      '<p>Private spools are visible to everyone but only the owner can print with them. Exco and admins can set privacy directly; members can request a private spool for approval.</p>' +
      '<input type="search" id="bb-priv-search" placeholder="Search material, brand, colour...">' +
      '<div id="bb-priv-body">Loading…</div></div>';
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    modal.querySelector('#bb-priv-close').addEventListener('click', closeModal);
    modal.querySelector('#bb-priv-search').addEventListener('input', () => {
      searchTerm = modal.querySelector('#bb-priv-search').value || '';
      renderRows();
    });
    return modal;
  }
  function spoolLabel(s) {
    return [s.brand, s.material, s.color_name].filter(Boolean).join(' ') || ('Spool #' + s.id);
  }
  function statusBadge(s) {
    if (s.is_private) return '<span class="bb-priv-badge priv">Private — owned by ' + esc(s.owner_username || ('#' + s.owner_user_id)) + '</span>';
    if (s.pending_request_id) return '<span class="bb-priv-badge">Private pending — ' + esc(s.pending_requester_username || ('#' + s.pending_requester_id)) + '</span>';
    return '<span class="bb-priv-badge">Public</span>';
  }
  function renderRows() {
    const body = modal.querySelector('#bb-priv-body');
    if (!privData) return;
    const q = (searchTerm || '').trim().toLowerCase();
    const rows = (privData.spools || []).filter((s) => {
      if (!q) return true;
      return [s.material, s.brand, s.color_name, s.id, s.owner_username, s.pending_requester_username].join(' ').toLowerCase().includes(q);
    });
    const approver = !!privData.can_approve;
    const me = privData.current_user_id;
    const users = privData.users || [];
    const userOpts = (sel) => '<option value="">— choose owner —</option>' + users.map((u) =>
      `<option value="${u.id}"${String(u.id) === String(sel) ? ' selected' : ''}>${esc(u.username)}</option>`).join('');

    let html = '';
    if (approver) {
      const reqs = privData.requests || [];
      html += '<h3>Pending requests (' + reqs.length + ')</h3>';
      if (!reqs.length) html += '<p>No pending requests.</p>';
      else {
        html += '<table><thead><tr><th>Request</th><th>Spool</th><th>Requester</th><th>Note</th><th>Time</th><th></th></tr></thead><tbody>' +
          reqs.map((r) => {
            const sp = (privData.spools || []).find((x) => x.id === r.spool_id);
            return `<tr data-req="${r.id}"><td>#${r.id}</td><td>#${r.spool_id} ${esc(sp ? spoolLabel(sp) : '')}</td>` +
              `<td>${esc(r.requester_username || ('#' + r.requester_user_id))}</td><td>${esc(r.note || '')}</td>` +
              `<td>${esc(r.created_at || '')}</td><td>` +
              `<button class="bb-btn bb-req-approve">Approve</button> ` +
              `<button class="bb-btn secondary bb-req-deny">Reject</button></td></tr>`;
          }).join('') + '</tbody></table>';
      }
    }

    html += '<h3>Spools</h3>';
    if (!rows.length) {
      html += '<p>No spools found.</p>';
      body.innerHTML = html;
    } else if (approver) {
      html += '<table><thead><tr><th>Spool</th><th>Colour</th><th>Status</th><th>Private</th><th>Owner</th><th></th></tr></thead><tbody>' +
        rows.map((s) => {
          const color = s.rgba ? '#' + String(s.rgba).slice(0, 6) : '#808080';
          return `<tr data-id="${s.id}">
            <td>#${s.id} ${esc(spoolLabel(s))}</td>
            <td><span class="bb-priv-dot" style="background:${esc(color)}"></span>${esc(s.color_name || '')}</td>
            <td>${statusBadge(s)}</td>
            <td><input type="checkbox" class="bb-priv-check"${s.is_private ? ' checked' : ''}></td>
            <td><select class="bb-priv-owner"${s.is_private ? '' : ' disabled'}>${userOpts(s.owner_user_id)}</select></td>
            <td><button class="bb-priv-save bb-btn">Save</button></td>
          </tr>`;
        }).join('') + '</tbody></table>';
    } else {
      html += '<table><thead><tr><th>Spool</th><th>Colour</th><th>Status</th><th></th></tr></thead><tbody>' +
        rows.map((s) => {
          const color = s.rgba ? '#' + String(s.rgba).slice(0, 6) : '#808080';
          let action = '';
          if (s.is_private && s.owner_user_id === me) action = '<button class="bb-priv-public bb-btn secondary">Make Public</button>';
          else if (s.is_private) action = '<span style="color:#6b7280">Owner only</span>';
          else if (s.pending_request_id && s.pending_requester_id === me) action = '<span style="color:#fbbf24">Pending approval</span>';
          else if (s.pending_request_id) action = '<span style="color:#6b7280">Requested by another member</span>';
          else action = '<button class="bb-priv-request bb-btn">Request Private</button>';
          return `<tr data-id="${s.id}">
            <td>#${s.id} ${esc(spoolLabel(s))}</td>
            <td><span class="bb-priv-dot" style="background:${esc(color)}"></span>${esc(s.color_name || '')}</td>
            <td>${statusBadge(s)}</td>
            <td>${action}</td>
          </tr>`;
        }).join('') + '</tbody></table>';
    }
    body.innerHTML = html;
    wireRows(approver, me);
  }
  function wireRows(approver, me) {
    const body = modal.querySelector('#bb-priv-body');
    body.querySelectorAll('tr[data-req]').forEach((tr) => {
      const id = Number(tr.dataset.req);
      const decide = async (approve) => {
        try {
          await api('/inventory/privacy/requests/' + id, {
            method: 'POST', body: JSON.stringify({ approve })
          });
          toast(approve ? 'Request #' + id + ' approved' : 'Request #' + id + ' rejected');
          await reload();
        } catch (err) {
          toast('Failed: ' + (err && err.message ? err.message : err), true);
        }
      };
      tr.querySelector('.bb-req-approve').addEventListener('click', () => decide(true));
      tr.querySelector('.bb-req-deny').addEventListener('click', () => decide(false));
    });
    body.querySelectorAll('tr[data-id]').forEach((tr) => {
      const id = Number(tr.dataset.id);
      const s = (privData.spools || []).find((x) => x.id === id);
      if (!s) return;
      if (approver) {
        const chk = tr.querySelector('.bb-priv-check');
        const sel = tr.querySelector('.bb-priv-owner');
        const btn = tr.querySelector('.bb-priv-save');
        chk.addEventListener('change', () => { sel.disabled = !chk.checked; if (chk.checked && !sel.value && privData.current_user_id) sel.value = String(privData.current_user_id); });
        btn.addEventListener('click', async () => {
          const is_private = chk.checked;
          const owner_user_id = is_private && sel.value ? Number(sel.value) : null;
          if (is_private && owner_user_id == null) { toast('Choose an owner for a private spool', true); return; }
          btn.disabled = true;
          try {
            await api('/inventory/spools/' + id + '/privacy', {
              method: 'POST', body: JSON.stringify({ is_private, owner_user_id })
            });
            toast('Updated spool #' + id);
            await reload();
          } catch (err) {
            toast('Failed: ' + (err && err.message ? err.message : err), true);
            btn.disabled = false;
          }
        });
      } else {
        const reqBtn = tr.querySelector('.bb-priv-request');
        if (reqBtn) reqBtn.addEventListener('click', async () => {
          reqBtn.disabled = true;
          try {
            await api('/inventory/spools/' + id + '/privacy', {
              method: 'POST', body: JSON.stringify({ is_private: true, owner_user_id: me, note: '' })
            });
            toast('Request submitted for spool #' + id);
            await reload();
          } catch (err) {
            toast('Failed: ' + (err && err.message ? err.message : err), true);
            reqBtn.disabled = false;
          }
        });
        const pubBtn = tr.querySelector('.bb-priv-public');
        if (pubBtn) pubBtn.addEventListener('click', async () => {
          pubBtn.disabled = true;
          try {
            await api('/inventory/spools/' + id + '/privacy', {
              method: 'POST', body: JSON.stringify({ is_private: false })
            });
            toast('Spool #' + id + ' is public now');
            await reload();
          } catch (err) {
            toast('Failed: ' + (err && err.message ? err.message : err), true);
            pubBtn.disabled = false;
          }
        });
      }
    });
  }
  async function reload() {
    privData = await api('/inventory/privacy');
    badgeData = { spools: privData.spools || [] };
    lastPrivFetch = Date.now();
    renderRows();
    decorate();
  }
  async function openModal() {
    const m = ensureModal();
    m.classList.add('open');
    m.querySelector('#bb-priv-body').textContent = 'Loading…';
    try { await reload(); }
    catch (err) {
      m.querySelector('#bb-priv-body').innerHTML = '<p style="color:#f87171;padding:12px 0">' + esc(err.message || err) + '</p>';
    }
  }
  function syncButton() {
    const existing = document.getElementById(BTN_ID);
    if (!isInventoryRoute()) { if (existing) existing.remove(); return; }
    const info = findToolbar();
    if (!info) return;
    if (existing && info.toolbar.contains(existing)) return;
    if (existing) existing.remove();
    info.container.style.justifyContent = '';
    info.container.style.flexWrap = '';
    info.container.style.columnGap = '';
    info.container.style.rowGap = '';
    /* Clone the Add Spool button so font, padding, height and colour match. */
    const btn = info.addBtn.cloneNode(true);
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.removeAttribute('title');
    btn.setAttribute('title', 'Private filament settings and requests');
    btn.innerHTML = ICON + 'Private Spools';
    btn.addEventListener('click', openModal);
    const scanBtn = document.getElementById('bb-scan-toolbar-btn');
    const before = scanBtn && info.toolbar.contains(scanBtn) ? scanBtn : info.addBtn;
    info.toolbar.insertBefore(btn, before);
  }
  function norm(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();
  }
  function badgeEl(s) {
    const span = document.createElement('span');
    span.dataset.bbPrivBadge = '1';
    if (s.is_private) {
      span.className = 'bb-priv-inline-badge priv';
      span.textContent = '🔒 ' + (s.owner_username || ('#' + s.owner_user_id));
      span.title = 'Private spool owned by ' + (s.owner_username || ('#' + s.owner_user_id));
    } else {
      span.className = 'bb-priv-inline-badge pending';
      span.textContent = '⏳ ' + (s.pending_requester_username || ('#' + s.pending_requester_id));
      span.title = 'Private ownership requested by ' + (s.pending_requester_username || ('#' + s.pending_requester_id));
    }
    return span;
  }
  function decorate() {
    const src = badgeData || privData;
    if (!src || !Array.isArray(src.spools)) return;
    const byId = new Map();
    const byLabel = new Map();
    for (const s of src.spools) {
      if (!s.is_private && !s.pending_request_id) continue;
      byId.set(String(s.id), s);
      const base = [s.brand, s.material, s.subtype].filter(Boolean).join(' ');
      const mat = [s.material, s.subtype].filter(Boolean).join(' ');
      const combos = [
        [s.brand, s.material, s.subtype, s.color_name].filter(Boolean).join(' '),
        [s.material, s.subtype, s.color_name].filter(Boolean).join(' '),
        [s.brand, s.material, s.color_name].filter(Boolean).join(' '),
        [s.material, s.color_name].filter(Boolean).join(' '),
        base + (s.color_name ? ' (' + s.color_name + ')' : ''),
        mat + (s.color_name ? ' (' + s.color_name + ')' : ''),
        base,
        mat,
        [s.brand, s.material].filter(Boolean).join(' '),
      ];
      for (const c of combos) {
        const k = norm(c);
        if (k.length >= 4) byLabel.set(k, s);
      }
    }
    if (!byId.size) return;
    document.querySelectorAll('tr').forEach((row) => {
      if (row.closest('#bb-priv-dialog') || row.querySelector('[data-bb-priv-badge]')) return;
      for (const td of Array.from(row.children)) {
        const txt = (td.textContent || '').trim();
        const m = txt.match(/^#?(\d+)$/);
        if (!m || !byId.has(m[1])) continue;
        const s = byId.get(m[1]);
        const label = Array.from(td.querySelectorAll('span')).find((el) => el.textContent.trim() === txt) || td;
        label.insertAdjacentElement('afterend', badgeEl(s));
        break;
      }
    });
    document.querySelectorAll('span,div,p,strong').forEach((el) => {
      if (el.closest('#bb-priv-dialog') || el.querySelector('[data-bb-priv-badge]') || el.closest('[data-bb-priv-badge]')) return;
      const txt = (el.textContent || '').trim();
      const m = txt.match(/^#(\d+)$/);
      if (!m || !byId.has(m[1]) || el.children.length > 1 || el.dataset.bbPrivId) return;
      el.dataset.bbPrivId = '1';
      el.insertAdjacentElement('afterend', badgeEl(byId.get(m[1])));
    });
    document.querySelectorAll('span,div,p,li,td,label,strong').forEach((el) => {
      if (el.closest('#bb-priv-dialog')) return;
      if (el.querySelector('[data-bb-priv-badge]')) return;
      if (el.closest('[data-bb-priv-badge]')) return;
      if (el.children.length > 4) return;
      const txt = norm(el.textContent);
      if (!txt || txt.length > 80) return;
      const s = byLabel.get(txt);
      if (!s) return;
      if (Array.from(el.children).some((ch) => norm(ch.textContent) === txt)) return;
      el.appendChild(badgeEl(s));
    });
  }
  let lastPrivFetch = 0;
  async function refreshPrivacy() {
    if (Date.now() - lastPrivFetch < 15000) return;
    lastPrivFetch = Date.now();
    try {
      const data = await api('/inventory/privacy/badges');
      if (data && Array.isArray(data.spools)) {
        badgeData = data;
        decorate();
      }
    } catch (e) { /* temporary error */ }
  }
  function tick() {
    syncButton();
    decorate();
    refreshPrivacy();
  }
  function init() {
    ensureModal();
    syncButton();
    window.addEventListener('popstate', syncButton);
    document.addEventListener('mouseover', () => { setTimeout(decorate, 60); setTimeout(decorate, 220); });
    const push = history.pushState;
    history.pushState = function () { const r = push.apply(this, arguments); setTimeout(tick, 0); return r; };
    const replace = history.replaceState;
    history.replaceState = function () { const r = replace.apply(this, arguments); setTimeout(tick, 0); return r; };
    setInterval(tick, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
