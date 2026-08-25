/**
 * CloudDrop dashboard controller (dashboard.html).
 * Lists the signed-in user's transfers with pagination and owner-checked deletes.
 */
(() => {
  'use strict';

  const { api, authHeader, getToken, clearSession, humanSize, escapeHtml, toast } = window.CloudDrop;
  const cfg = window.CloudDropConfig || {};
  const $ = (id) => document.getElementById(id);

  let nextToken = null;

  if (!getToken() || !cfg.API_BASE) {
    location.replace('/login.html');
    return;
  }

  function showEmail() {
    // Email claim is read locally from the session token - display only.
    try {
      const payload = JSON.parse(atob(getToken().split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      const email = payload.email || 'Signed in';
      $('userEmail').textContent = email;
      $('userAvatar').textContent = email.slice(0, 1).toUpperCase();
    } catch {
      $('userEmail').textContent = 'Signed in';
      $('userAvatar').textContent = '?';
    }
  }

  function rowHtml(transfer) {
    const statusClass = transfer.status === 'ready' ? 'status-ready' : 'status-pending';
    return `<tr>
      <td class="cell-truncate" title="${escapeHtml(transfer.label)}">${escapeHtml(transfer.label)}</td>
      <td class="num">${humanSize(transfer.archiveSize || transfer.totalSize || transfer.fileSize)}</td>
      <td><span class="status-badge ${statusClass}">${escapeHtml(transfer.status)}</span></td>
      <td>${transfer.expiresAt ? new Date(transfer.expiresAt).toLocaleDateString() : '\u2014'}</td>
      <td class="num">${Number(transfer.downloadCount ?? 0)}</td>
      <td><button class="text-btn danger" type="button" data-delete="${escapeHtml(transfer.transferId)}"
           aria-label="Delete ${escapeHtml(transfer.label)}">Delete</button></td>
    </tr>`;
  }

  function wireDeleteButtons() {
    document.querySelectorAll('[data-delete]').forEach((button) => {
      button.addEventListener('click', () => removeTransfer(button.dataset.delete));
    });
  }

  async function loadTransfers(append = false) {
    const listEl = $('transfersList');
    try {
      const query = new URLSearchParams({ limit: '25' });
      if (nextToken) query.set('nextToken', nextToken);

      const data = await api(`/user/transfers?${query}`, { headers: authHeader() });
      const transfers = data.transfers || [];

      if (!append && !transfers.length) {
        listEl.innerHTML =
          '<div class="state-panel"><strong>No transfers yet.</strong><p>Create your first transfer from the upload page.</p><p style="margin-top:1rem"><a class="btn btn-primary" href="/">New transfer</a></p></div>';
      } else {
        if (!append || !document.getElementById('tableShell')) {
          listEl.innerHTML =
            '<div class="table-wrap" id="tableShell"><table><thead><tr>' +
            '<th scope="col">File</th><th scope="col">Size</th><th scope="col">Status</th>' +
            '<th scope="col">Expires</th><th scope="col">Downloads</th><th scope="col"><span class="visually-hidden">Actions</span></th>' +
            '</tr></thead><tbody id="transferRows"></tbody></table></div>';
        }
        document.getElementById('transferRows').insertAdjacentHTML('beforeend', transfers.map(rowHtml).join(''));
        wireDeleteButtons();
      }

      nextToken = data.nextToken || null;
      $('loadMoreWrap').hidden = !nextToken;
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        clearSession();
        location.replace('/login.html');
        return;
      }
      listEl.innerHTML = `<div class="error-panel"><strong>Unable to load transfers.</strong><p>${escapeHtml(error.message)}</p></div>`;
    }
  }

  async function removeTransfer(id) {
    if (!id || !window.confirm('Delete this transfer? This cannot be undone.')) return;
    try {
      await api(`/transfer/${encodeURIComponent(id)}`, { method: 'DELETE', headers: authHeader() });
      toast('Transfer deleted.', 'success');
      nextToken = null;
      await loadTransfers(false);
    } catch (error) {
      toast(error.message || 'Delete failed.', 'error');
    }
  }

  function logout() {
    clearSession();
    if (cfg.COGNITO_DOMAIN && cfg.COGNITO_CLIENT_ID) {
      const params = new URLSearchParams({
        client_id: cfg.COGNITO_CLIENT_ID,
        logout_uri: location.origin,
      });
      location.href = `https://${cfg.COGNITO_DOMAIN}/logout?${params}`;
    } else {
      location.replace('/');
    }
  }

  showEmail();
  $('loadMore').addEventListener('click', () => loadTransfers(true));
  $('logoutBtn').addEventListener('click', logout);
  loadTransfers(false);
})();

