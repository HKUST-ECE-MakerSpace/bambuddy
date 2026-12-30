/* Bambuddy member sync (local patch).
 * Adds a "Sync Members" button next to "Add User" on Settings -> Users.
 * Admin-only: the button is cloned from (and only appears when) the Add User
 * button exists; the backend endpoint also requires users:create.
 */
(function () {
  'use strict';
  if (window.__bbMemberSyncLoaded) return;
  window.__bbMemberSyncLoaded = true;

  const API_BASE = '/api/v1';
  const BTN_ID = 'bb-member-sync-btn';
  const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-refresh-cw w-4 h-4"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';

  function getToken() {
    try {
      return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
    } catch (e) { return ''; }
  }

  async function apiPost(path, body) {
    const headers = {};
    const token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(API_BASE + path, {
      method: 'POST',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* no body */ }
    if (!res.ok) {
      const detail = data && (data.detail || data.error || data.message);
      throw new Error(typeof detail === 'string' ? detail : (JSON.stringify(detail || data) || ('HTTP ' + res.status)));
    }
    return data;
  }

  function labelText() {
    const lang = (document.documentElement.lang || (function () {
      try { return localStorage.getItem('bambutrack_language') || ''; } catch (e) { return ''; }
    })() || 'en').toLowerCase();
    return lang.indexOf('zh') === 0 ? '同步会员' : 'Sync Members';
  }

  function syncButton() {
    const existing = document.getElementById(BTN_ID);
    const heading = document.getElementById('card-users');
    if (!heading || !heading.parentElement) {
      if (existing) existing.remove();
      return;
    }
    const container = heading.parentElement;
    const addBtn = container.querySelector('button:not(#' + BTN_ID + ')');
    if (!addBtn) {
      /* No Add User button => user lacks users:create (not admin). */
      if (existing) existing.remove();
      return;
    }
    /* Same layout as the Inventory toolbar: group buttons tightly on the
     * right, with Sync Members immediately to the LEFT of Add User. */
    const label = labelText();
    if (existing && existing.nextElementSibling === addBtn) {
      if (existing.dataset.label !== label && !existing.dataset.busy) {
        existing.dataset.label = label;
        existing.innerHTML = ICON_SVG + label;
      }
      return;
    }
    if (existing) existing.remove();
    const btn = addBtn.cloneNode(true);
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.dataset.label = label;
    btn.setAttribute('title', 'Create Bambuddy accounts for signups users with card access');
    btn.style.marginLeft = 'auto';
    btn.style.marginRight = '0.5rem';
    btn.innerHTML = ICON_SVG + label;
    btn.addEventListener('click', onClick);
    addBtn.parentNode.insertBefore(btn, addBtn);
  }

  async function onClick(ev) {
    if (ev) ev.preventDefault();
    const btn = document.getElementById(BTN_ID);
    if (!btn || btn.dataset.busy) return;
    const msg = 'Sync member accounts from MakerSpace signups?\n\n'
      + 'This creates Bambuddy accounts (group Members, P1S printers only, default password "ecemakerspace") '
      + 'for all signups users with card access who do not have an account yet. Existing accounts are not changed.';
    if (!window.confirm(msg)) return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    const label = btn.dataset.label || labelText();
    btn.innerHTML = ICON_SVG + 'Syncing…';
    try {
      const res = await apiPost('/users/sync-members');
      const created = (res && res.created) || [];
      const skipped = (res && res.skipped) || [];
      let out = 'Sync complete: created ' + created.length + ' account(s), already existed ' + skipped.length + '.';
      if (created.length) out += '\n\nNew accounts:\n' + created.join(', ');
      window.alert(out);
      if (created.length) window.location.reload();
    } catch (err) {
      window.alert('Sync failed: ' + (err && err.message ? err.message : err));
    } finally {
      delete btn.dataset.busy;
      btn.disabled = false;
      btn.innerHTML = ICON_SVG + label;
    }
  }

  function init() {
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
