/**
 * Shared browser helpers for CloudDrop pages.
 *
 * Exposes the `window.CloudDrop` namespace: API access, session handling,
 * formatting, toasts, and the Cognito PKCE helpers used by the auth pages.
 */
(() => {
  'use strict';

  const cfg = window.CloudDropConfig || {};
  const API_BASE = String(cfg.API_BASE || '').replace(/\/+$/, '');

  // ------------------------------------------------------------------- API
  async function api(path, options = {}) {
    if (!API_BASE) throw new Error('CloudDrop is not configured yet.');
    const headers = { ...(options.headers || {}) };
    let body = options.body;
    if (body !== undefined && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(`${API_BASE}${path}`, { ...options, headers, body });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.error?.message || fallbackMessage(response.status));
      error.status = response.status;
      error.code = payload?.error?.code;
      throw error;
    }
    return payload.data ?? {};
  }

  function fallbackMessage(status) {
    switch (status) {
      case 400: return 'That request was not valid.';
      case 401: return 'You need to sign in for that.';
      case 403: return 'You do not have permission to do that.';
      case 404: return 'Not found.';
      case 409: return 'This transfer is not ready yet.';
      case 410: return 'This transfer has expired.';
      default: return 'Something went wrong. Please try again.';
    }
  }

  // ---------------------------------------------------------------- toast
  let toastTimer;
  /** Shows a transient notification. type: '' | 'success' | 'error'. */
  function toast(message, type = '') {
    const el = document.getElementById('toast');
    if (!el) { console.log(`[CloudDrop] ${message}`); return; }
    el.textContent = message;
    el.className = `toast show ${type}`.trim();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
  }

  // --------------------------------------------------------------- session
  function getToken() {
    const token = sessionStorage.getItem('accessToken') || sessionStorage.getItem('idToken');
    const expiresAt = Number(sessionStorage.getItem('tokenExpiresAt') || 0);
    if (!token) return null;
    if (expiresAt && expiresAt <= Date.now()) { clearSession(); return null; }
    return token;
  }

  function clearSession() {
    ['accessToken', 'idToken', 'refreshToken', 'tokenExpiresAt'].forEach((k) => sessionStorage.removeItem(k));
  }

  function authHeader() {
    const token = getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function isSignedIn() {
    return Boolean(getToken());
  }

  // ------------------------------------------------------------- formatting
  function humanSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '\u2014';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
  }

  // ------------------------------------------------------------ PKCE / Cognito
  function base64url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  /**
   * Redirects to the Cognito Hosted UI with authorization-code + PKCE.
   * @param {boolean} [signupHint] ask the hosted UI to show sign-up first
   */
  async function startSignIn(signupHint = false) {
    if (!cfg.COGNITO_DOMAIN || !cfg.COGNITO_CLIENT_ID) {
      throw new Error('Authentication is not configured for this deployment.');
    }
    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const verifier = base64url(verifierBytes);

    const stateBytes = new Uint8Array(24);
    crypto.getRandomValues(stateBytes);
    const state = base64url(stateBytes);

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    sessionStorage.setItem('cloudDropPkceVerifier', verifier);
    sessionStorage.setItem('cloudDropOAuthState', state);

    const params = new URLSearchParams({
      client_id: cfg.COGNITO_CLIENT_ID,
      response_type: 'code',
      scope: 'openid email profile',
      redirect_uri: `${location.origin}/auth-callback.html`,
      code_challenge_method: 'S256',
      code_challenge: base64url(new Uint8Array(digest)),
      state,
    });
    if (signupHint) params.set('prompt', 'create');
    location.href = `https://${cfg.COGNITO_DOMAIN}/oauth2/authorize?${params}`;
  }

  window.CloudDrop = {
    api, authHeader, getToken, clearSession, isSignedIn,
    humanSize, escapeHtml, toast, startSignIn,
  };
})();
