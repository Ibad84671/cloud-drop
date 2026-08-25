/**
 * CloudDrop recipient page controller (t.html).
 * Resolves /transfer/{id} and hands the recipient a short-lived download URL.
 */
(() => {
  'use strict';

  const { api, humanSize } = window.CloudDrop;
  const $ = (id) => document.getElementById(id);

  // /t/<uuid> - CloudFront rewrites the URI to t.html; the id stays in the path.
  const transferId = location.pathname.split('/').filter(Boolean).pop();

  function showFailure(message) {
    $('fileInfo').textContent = 'Transfer unavailable';
    $('errorMessage').textContent = message;
    $('downloadContent').hidden = true;
    $('errorContent').hidden = false;
  }

  async function load() {
    try {
      if (!window.CloudDropConfig?.API_BASE) throw new Error('Transfer service is not configured.');
      if (!transferId || !/^[0-9a-f-]{36}$/i.test(transferId)) throw new Error('This transfer link is not valid.');

      const data = await api(`/transfer/${encodeURIComponent(transferId)}`);
      if (!data.downloadUrl) throw new Error('Download is currently unavailable.');

      $('fileName').textContent = data.fileName || 'CloudDrop transfer';
      $('fileMeta').textContent =
        `${humanSize(data.fileSize)} \u00b7 ${data.fileCount || 1} file${(data.fileCount || 1) === 1 ? '' : 's'}`;
      $('expiryNote').textContent = data.expiresAt
        ? `This link expires ${new Date(data.expiresAt).toLocaleString()} \u2014 download it soon.`
        : 'Secure, time-limited download.';
      const button = $('downloadBtn');
      button.disabled = false;
      button.addEventListener('click', () => {
        location.href = data.downloadUrl;
      });
      $('fileInfo').textContent = 'Your files are ready.';
    } catch (error) {
      showFailure(error?.message || 'Unable to load this transfer.');
    }
  }

  load();
})();
