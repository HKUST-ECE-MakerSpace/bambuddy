/* Bambuddy private filament control (local patch).
 * Adds a "Private Filaments" button next to "Add Spool" on the Inventory page.
 * Admins can mark a spool private to a group; backend filters those spools
 * from other users' inventory and scheduler.
 */
(function () {
  'use strict';
  if (window.__bbPrivateLoaded) return;
  window.__bbPrivateLoaded = true;

  const API_BASE = '/api/v1';
  const BTN_ID = 'bb-private-btn';
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-lock w-4 h-4"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
  let modal = null;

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
      return { toolbar, addBtn };
    }
    return null;
  }
  function injectStyle() {
    if (document.getElementById('bb-priv-style')) return;
    const st = document.createElement('style');
    st.id = 'bb-priv-style';
    st.textContent = `
      #bb-priv-overlay { position: fixed; inset: 0; z-index: 10001; display: none; align-items: center; justify-content: center; background: rgba(0,0,0,.6); padding: 16px; }
      #bb-priv-overlay.open { display: flex; }
      #bb-priv-dialog { width: min(860px, 100%); max-height: 90vh; overflow: auto; background: #1f1f1f; color: #e5e7eb; border: 1px solid #3a3a3a; border-radius: 12px; padding: 18px; font-family: inherit; }
      #bb-priv-dialog h2 { margin: 0 0 6px; font-size: 18px; color: #fff; font-weight: 600; }
      #bb-priv-dialog p { margin: 0 0 12px; font-size: 13px; color: #9ca3af; }
      #bb-priv-dialog input[type=search] { width: 100%; box-sizing: border-box; margin-bottom: 12px; padding: 8px 10px; border-radius: 8px; border: 1px solid #3f3f46; background: #27272a; color: #fff; }
      #bb-priv-dialog table { width: 100%; border-collapse: collapse; font-size: 13px; }
      #bb-priv-dialog th, #bb-priv-dialog td { padding: 7px 8px; border-bottom: 1px solid #333; text-align: left; vertical-align: middle; }
      #bb-priv-dialog th { color: #9ca3af; font-weight: 500; position: sticky; top: 0; background: #1f1f1f; }
      #bb-priv-dialog select { background: #27272a; color: #fff; border: 1px solid #3f3f46; border-radius: 6px; padding: 5px 6px; max-width: 190px; }
      #bb-priv-dialog button { cursor: pointer; border: 0; border-radius: 8px; padding: 7px 12px; font-size: 13px; }
      .bb-priv-save { background: #00ae42; color: white; }
      .bb-priv-close { background: #3f3f46; color: white; float: right; }
      .bb-priv-dot { display: inline-block; width: 12px; height: 12px; border-radius: 3px; vertical-align: middle; margin-right: 5px; border: 1px solid #555; }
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
    modal.innerHTML = '<div id="bb-priv-dialog">' +
      '<button class="bb-priv-close" id="bb-priv-close">Close</button>' +
      '<h2>Private Filaments</h2>' +
      '<p>Private spools are only visible and usable by members of the selected group (and admins). Leave public for everyone.</p>' +
      '<input type="search" id="bb-priv-search" placeholder="Search material, brand, colour...">' +
      '<div id="bb-priv-body">Loading…</div></div>';
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    modal.querySelector('#bb-priv-close').addEventListener('click', closeModal);
    modal.querySelector('#bb-priv-search').addEventListener('input', renderRows);
    return modal;
  }
  let privData = null;
  let searchTerm = '';
  function renderRows() {
    const body = modal.querySelector('#bb-priv-body');
    if (!privData) return;
    const groups = privData.groups || [];
    const q = searchTerm.trim().toLowerCase();
    const rows = (privData.spools || []).filter((s) => {
      if (!q) return true;
      return [s.material, s.brand, s.color_name, s.id].join(' ').toLowerCase().includes(q);
    });
    if (!rows.length) { body.innerHTML = '<p style="padding:12px 0">No spools found.</p>'; return; }
    const opts = (sel) => '<option value="">— choose group —</option>' + groups.map((g) =>
      `<option value="${g.id}"${String(g.id) === String(sel) ? ' selected' : ''}>${esc(g.name)}</option>`).join('');
    body.innerHTML = '<table><thead><tr><th>Spool</th><th>Material</th><th>Colour</th><th>Private</th><th>Owner group</th><th></th></tr></thead><tbody>' +
      rows.map((s) => {
        const color = s.rgba ? '#' + String(s.rgba).slice(0, 6) : '#808080';
        const label = [s.brand, s.material, s.color_name].filter(Boolean).join(' ');
        return `<tr data-id="${s.id}">
          <td>#${s.id}</td>
          <td>${esc(label)}</td>
          <td><span class="bb-priv-dot" style="background:${esc(color)}"></span>${esc(s.color_name || '')}</td>
          <td><input type="checkbox" class="bb-priv-check"${s.is_private ? ' checked' : ''}></td>
          <td><select class="bb-priv-group"${s.is_private ? '' : ' disabled'}>${opts(s.owner_group_id)}</select></td>
          <td><button class="bb-priv-save">Save</button></td>
        </tr>`;
      }).join('') + '</tbody></table>';
    body.querySelectorAll('tr[data-id]').forEach((tr) => {
      const chk = tr.querySelector('.bb-priv-check');
      const sel = tr.querySelector('.bb-priv-group');
      const btn = tr.querySelector('.bb-priv-save');
      chk.addEventListener('change', () => { sel.disabled = !chk.checked; if (chk.checked && !sel.value && groups[0]) sel.value = groups[0].id; });
      btn.addEventListener('click', async () => {
        const id = Number(tr.dataset.id);
        const is_private = chk.checked;
        const owner_group_id = is_private && sel.value ? Number(sel.value) : null;
        if (is_private && owner_group_id == null) { toast('Choose an owner group for a private spool', true); return; }
        btn.disabled = true;
        try {
          const res = await api('/inventory/spools/' + id + '/privacy', {
            method: 'POST', body: JSON.stringify({ is_private, owner_group_id })
          });
          const s = privData.spools.find((x) => x.id === id);
          if (s) { s.is_private = !!res.is_private; s.owner_group_id = res.owner_group_id; }
          toast('Updated spool #' + id + (is_private ? ' (private)' : ' (public)'));
        } catch (err) {
          toast('Failed: ' + (err && err.message ? err.message : err), true);
        } finally { btn.disabled = false; }
      });
    });
  }
  async function openModal() {
    const m = ensureModal();
    m.classList.add('open');
    m.querySelector('#bb-priv-body').textContent = 'Loading…';
    try {
      privData = await api('/inventory/privacy');
      renderRows();
    } catch (err) {
      m.querySelector('#bb-priv-body').innerHTML = '<p style="color:#f87171;padding:12px 0">' + esc(err.message || err) + '</p>';
    }
  }
  function syncButton() {
    const existing = document.getElementById(BTN_ID);
    if (!isInventoryRoute()) { if (existing) existing.remove(); return; }
    const info = findToolbar();
    if (!info) return;
    if (existing && existing.parentElement === info.toolbar && existing.nextElementSibling === info.addBtn) return;
    if (existing) existing.remove();
    const btn = info.addBtn.cloneNode(true);
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.setAttribute('title', 'Make spools private to a group');
    btn.innerHTML = ICON + 'Private Filaments';
    btn.style.marginRight = '0.5rem';
    btn.addEventListener('click', openModal);
    info.toolbar.insertBefore(btn, info.addBtn);
  }
  function init() {
    ensureModal();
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
