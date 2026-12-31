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
      #bb-priv-dialog { width: min(900px, 100%); max-height: 90vh; overflow: auto; background: #1f1f1f; color: #e5e7eb; border: 1px solid #3a3a3a; border-radius: 12px; padding: 18px; font-family: inherit; }
      #bb-priv-dialog h2 { margin: 0 0 6px; font-size: 18px; color: #fff; font-weight: 600; }
      #bb-priv-dialog h3 { margin: 18px 0 8px; font-size: 15px; color: #fff; font-weight: 600; }
      #bb-priv-dialog p { margin: 0 0 12px; font-size: 13px; color: #9ca3af; }
      #bb-priv-dialog input[type=search], #bb-priv-dialog input[type=text] { width: 100%; box-sizing: border-box; margin-bottom: 12px; padding: 8px 10px; border-radius: 8px; border: 1px solid #3f3f46; background: #27272a; color: #fff; }
      #bb-priv-dialog table { width: 100%; border-collapse: collapse; font-size: 13px; }
      #bb-priv-dialog th, #bb-priv-dialog td { padding: 7px 8px; border-bottom: 1px solid #333; text-align: left; vertical-align: middle; }
      #bb-priv-dialog th { color: #9ca3af; font-weight: 500; position: sticky; top: 0; background: #1f1f1f; }
      #bb-priv-dialog select { background: #27272a; color: #fff; border: 1px solid #3f3f46; border-radius: 6px; padding: 5px 6px; max-width: 190px; }
      #bb-priv-dialog button { cursor: pointer; border: 0; border-radius: 8px; padding: 7px 12px; font-size: 13px; }
      .bb-priv-save { background: #00ae42; color: white; }
      .bb-priv-req { background: #2563eb; color: white; }
      .bb-priv-danger { background: #b91c1c; color: white; }
      .bb-priv-close { background: #3f3f46; color: white; float: right; }
      .bb-priv-dot { display: inline-block; width: 12px; height: 12px; border-radius: 3px; vertical-align: middle; margin-right: 5px; border: 1px solid #555; }
      .bb-priv-badge { display: inline-block; font-size: 11px; padding: 2px 6px; border-radius: 999px; background: #3f3f46; color: #e5e7eb; }
      .bb-priv-badge.priv { background: #78350f; color: #fde68a; }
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
              `<button class="bb-priv-save bb-req-approve">Approve</button> ` +
              `<button class="bb-priv-danger bb-req-deny">Reject</button></td></tr>`;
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
            <td><button class="bb-priv-save">Save</button></td>
          </tr>`;
        }).join('') + '</tbody></table>';
    } else {
      html += '<table><thead><tr><th>Spool</th><th>Colour</th><th>Status</th><th></th></tr></thead><tbody>' +
        rows.map((s) => {
          const color = s.rgba ? '#' + String(s.rgba).slice(0, 6) : '#808080';
          let action = '';
          if (s.is_private && s.owner_user_id === me) action = '<button class="bb-priv-danger bb-priv-public">Make Public</button>';
          else if (s.is_private) action = '<span style="color:#6b7280">Owner only</span>';
          else if (s.pending_request_id && s.pending_requester_id === me) action = '<span style="color:#fbbf24">Pending approval</span>';
          else if (s.pending_request_id) action = '<span style="color:#6b7280">Requested by another member</span>';
          else action = '<button class="bb-priv-req bb-priv-request">Request Private</button>';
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
    renderRows();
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
    if (existing && existing.parentElement === info.toolbar && existing.nextElementSibling === info.addBtn) return;
    if (existing) existing.remove();
    const btn = info.addBtn.cloneNode(true);
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.setAttribute('title', 'Private filament settings and requests');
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
