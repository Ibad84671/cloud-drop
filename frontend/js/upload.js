/**
 * CloudDrop upload page controller (index.html).
 *
 * Flow:
 *   1. pick/drop files            (client-side validation against limits)
 *   2. POST /batch                (get presigned PUT URLs + completion token)
 *   3. PUT each file to S3        (XHR for real per-file progress)
 *   4. POST /batch/{id}/complete  (server verifies + zips; transfer becomes ready)
 *   5. share link + optional email
 *
 * One controller, no inline scripts, clear error states throughout.
 */
(() => {
  'use strict';

  const { api, isSignedIn, humanSize, toast } = window.CloudDrop;
  const FRONTEND_BASE = String(window.CloudDropConfig?.FRONTEND_BASE_URL || location.origin).replace(/\/+$/, '');

  const MAX_FILES = 100;
  const MAX_TOTAL = 2 * 1024 * 1024 * 1024; // must match backend limits

  const state = {
    files: [],
    transferId: null,
    completionToken: null,
    busy: false,
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    drop: $('dropZone'),
    input: $('fileInput'),
    browse: $('browseBtn'),
    list: $('fileList'),
    limit: $('limitText'),
    upload: $('uploadBtn'),
    error: $('uploadError'),
    progress: $('progressBar'),
    fill: $('progressFill'),
    percent: $('progressPercent'),
    stage: $('progressStage'),
    share: $('sharePanel'),
    link: $('shareLink'),
    copy: $('copyBtn'),
    email: $('emailInput'),
    send: $('sendEmailBtn'),
    emailFeedback: $('emailFeedback'),
    reset: $('resetBtn'),
    sessionNote: $('sessionNote'),
  };
  if (!el.drop || !el.input || !el.upload) return; // not on the upload page

  // ------------------------------------------------------------------ utils
  function showError(message) {
    el.error.textContent = message;
    el.error.hidden = false;
  }

  function clearError() {
    el.error.hidden = true;
  }

  function totalSize() {
    return state.files.reduce((sum, file) => sum + file.size, 0);
  }

  function setProgress(percent) {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    el.fill.style.width = `${clamped}%`;
    el.percent.textContent = `${clamped}%`;
    el.progress.setAttribute('aria-valuenow', String(clamped));
  }

  /** Clearing the input value lets users re-add the same file after removing it. */
  function syncInputValue() {
    try { el.input.value = ''; } catch { /* older browsers */ }
  }

  // ----------------------------------------------------------------- render
  function render() {
    el.list.textContent = '';
    state.files.forEach((file, index) => {
      const row = document.createElement('div');
      row.className = 'file-row';

      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '&#128206;';

      const name = document.createElement('span');
      name.className = 'file-name';
      name.title = file.name;
      name.textContent = file.name;

      const size = document.createElement('span');
      size.className = 'file-size';
      size.textContent = humanSize(file.size);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'text-btn danger';
      remove.setAttribute('aria-label', `Remove ${file.name}`);
      remove.textContent = 'Remove';
      remove.disabled = state.busy;
      remove.addEventListener('click', () => {
        state.files.splice(index, 1);
        syncInputValue();
        render();
      });

      row.append(icon, name, size, remove);
      el.list.appendChild(row);
    });

    el.limit.textContent = state.files.length
      ? `${state.files.length} file${state.files.length === 1 ? '' : 's'} \u00b7 ${humanSize(totalSize())} of ${humanSize(MAX_TOTAL)}`
      : `Up to ${humanSize(MAX_TOTAL)} \u00b7 up to ${MAX_FILES} files per transfer.`;
    el.upload.disabled = state.busy || state.files.length === 0 || !window.CloudDropConfig?.API_BASE;
  }

  // ------------------------------------------------------------ file intake
  function acceptFiles(fileList) {
    if (state.busy || !fileList) return;
    clearError();
    for (const file of fileList) {
      if (state.files.some((f) => f.name === file.name && f.size === file.size)) continue; // de-dupe
      if (state.files.length >= MAX_FILES) {
        showError(`You can attach at most ${MAX_FILES} files per transfer.`);
        break;
      }
      if (totalSize() + file.size > MAX_TOTAL) {
        showError(`That would exceed the ${humanSize(MAX_TOTAL)} transfer limit.`);
        break;
      }
      state.files.push(file);
    }
    render();
  }

  // -------------------------------------------------------------- uploading
  /** XHR (not fetch) so we get real upload progress events per file. */
  function putToS3(url, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
      });
      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error(`Upload failed (${xhr.status}).`));
      });
      xhr.addEventListener('error', () => reject(new Error('Network error during upload.')));
      xhr.addEventListener('abort', () => reject(new Error('Upload cancelled.')));
      xhr.send(file);
    });
  }

  async function startTransfer() {
    if (state.busy || state.files.length === 0) return;
    clearError();
    state.busy = true;
    el.upload.disabled = true;
    el.upload.textContent = 'Uploading\u2026';
    setProgress(0);
    el.progress.classList.add('show');

    try {
      // Phase 1 - create the transfer and get presigned URLs.
      el.stage.textContent = 'Preparing transfer\u2026';
      const created = await api('/batch', {
        method: 'POST',
        body: {
          files: state.files.map((file) => ({
            fileName: file.name,
            fileSize: file.size,
            contentType: file.type || 'application/octet-stream',
          })),
        },
      });
      state.transferId = created.transferId;
      state.completionToken = created.completionToken;

      // Phase 2 - upload every file straight to S3.
      const totalBytes = totalSize();
      let uploadedBytes = 0;
      el.stage.textContent = `Uploading ${state.files.length} file${state.files.length === 1 ? '' : 's'}\u2026`;

      for (let i = 0; i < created.uploads.length; i += 1) {
        const upload = created.uploads[i];
        const file = state.files.find((f) => f.name === upload.fileName) || state.files[i];
        await putToS3(upload.uploadUrl, file, (ratio) => {
          const doneBefore = uploadedBytes;
          setProgress(((doneBefore + ratio * file.size) / totalBytes) * 95); // keep headroom for finalize
        });
        uploadedBytes += file.size;
        setProgress((uploadedBytes / totalBytes) * 95);
      }

      // Phase 3 - verify + zip server-side.
      el.stage.textContent = 'Finalising your transfer\u2026';
      await api(`/batch/${encodeURIComponent(created.transferId)}/complete`, {
        method: 'POST',
        headers: { 'X-Completion-Token': created.completionToken },
      });

      setProgress(100);
      el.stage.textContent = '';
      showSharePanel();
      toast('Transfer ready \u2014 link created.', 'success');
    } catch (error) {
      showError(error?.message || 'Upload failed. Please try again.');
      toast('Upload failed.', 'error');
    } finally {
      state.busy = false;
      el.upload.textContent = 'Create share link';
      render();
    }
  }

  // ------------------------------------------------------------ share panel
  function showSharePanel() {
    if (!state.transferId) return;
    el.link.value = `${FRONTEND_BASE}/t/${state.transferId}`;
    el.share.hidden = false;
    el.drop.hidden = true;
    el.upload.hidden = true;
    el.reset.textContent = 'Send another';
    el.copy.focus();
  }

  function hideSharePanel() {
    el.share.hidden = true;
    el.drop.hidden = false;
    el.upload.hidden = false;
    el.reset.textContent = 'Start over';
  }

  async function copyLink() {
    const value = el.link.value;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      el.link.select();
      document.execCommand('copy'); // fallback for non-secure contexts
    }
    toast('Share link copied.', 'success');
  }

  async function sendEmail() {
    if (!state.transferId) return;
    const to = el.email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      el.emailFeedback.textContent = 'Enter a valid recipient email.';
      el.emailFeedback.className = 'email-feedback err';
      el.email.focus();
      return;
    }

    el.send.disabled = true;
    el.emailFeedback.textContent = 'Sending\u2026';
    el.emailFeedback.className = 'email-feedback';
    try {
      await api('/send-email', {
        method: 'POST',
        body: { to, transferId: state.transferId, completionToken: state.completionToken },
      });
      el.emailFeedback.textContent = 'Email sent.';
      el.emailFeedback.className = 'email-feedback ok';
      toast('Share link emailed.', 'success');
    } catch (error) {
      const disabled = error.code === 'EMAIL_SHARING_DISABLED' || /disab/i.test(error.message || '');
      el.emailFeedback.textContent = disabled
        ? 'Email sharing is not enabled on this deployment yet.'
        : error.message || 'Email delivery failed.';
      el.emailFeedback.className = 'email-feedback err';
    } finally {
      el.send.disabled = false;
    }
  }

  function resetAll() {
    if (state.busy) return;
    state.files = [];
    state.transferId = null;
    state.completionToken = null;
    hideSharePanel();
    el.link.value = '';
    el.email.value = '';
    el.emailFeedback.textContent = '';
    el.emailFeedback.className = 'email-feedback';
    el.fill.style.width = '0%';
    el.percent.textContent = '0%';
    el.progress.setAttribute('aria-valuenow', '0');
    el.stage.textContent = '';
    clearError();
    syncInputValue();
    render();
  }

  // ------------------------------------------------------------- session UI
  function reflectSession() {
    if (!el.sessionNote) return;
    if (isSignedIn()) el.sessionNote.hidden = false;
  }

  // ------------------------------------------------------------------ wiring
  el.browse.addEventListener('click', () => el.input.click());
  el.drop.addEventListener('click', (event) => {
    if (!event.target.closest('#browseBtn')) el.input.click();
  });
  el.drop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      el.input.click();
    }
  });
  el.input.addEventListener('change', (event) => acceptFiles(event.target.files));

  // Prevent the browser from navigating away when a drop misses the zone.
  ['dragover', 'drop'].forEach((type) => document.addEventListener(type, (event) => event.preventDefault()));
  ['dragenter', 'dragover'].forEach((type) =>
    el.drop.addEventListener(type, (event) => {
      event.preventDefault();
      if (!state.busy) el.drop.classList.add('drag');
    }));
  ['dragleave', 'drop'].forEach((type) =>
    el.drop.addEventListener(type, (event) => {
      event.preventDefault();
      el.drop.classList.remove('drag');
    }));
  el.drop.addEventListener('drop', (event) => {
    if (!state.busy) acceptFiles(event.dataTransfer?.files);
  });

  el.upload.addEventListener('click', startTransfer);
  el.copy.addEventListener('click', copyLink);
  el.send.addEventListener('click', sendEmail);
  el.email.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') sendEmail();
  });
  el.reset.addEventListener('click', resetAll);

  reflectSession();
  render();
})();



