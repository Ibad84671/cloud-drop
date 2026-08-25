/**
 * Auth page controllers: login.html, signup.html, auth-callback.html.
 * All three share the PKCE helpers from common.js.
 */
(() => {
  'use strict';

  const { startSignIn } = window.CloudDrop;
  const cfg = window.CloudDropConfig || {};
  const $ = (id) => document.getElementById(id);
  const page = document.body.dataset.page;

  // ------------------------------------------------------- login / signup
  function wireAuthButton() {
    const button = $(page === 'signup' ? 'signupBtn' : 'loginBtn');
    const status = $('authStatus');
    if (!button) return;
    button.addEventListener('click', async () => {
      button.disabled = true;
      if (status) { status.textContent = 'Opening secure sign in\u2026'; status.className = 'auth-status'; }
      try {
        await startSignIn(page === 'signup');
      } catch (error) {
        if (status) { status.textContent = error.message; status.className = 'auth-status error'; }
        button.disabled = false;
      }
    });
  }

  // ------------------------------------------------------------ callback
  async function finishCallback() {
    const verifier = sessionStorage.getItem('cloudDropPkceVerifier');
    const expectedState = sessionStorage.getItem('cloudDropOAuthState');
    const params = new URLSearchParams(location.search);

    function fail(message) {
      sessionStorage.removeItem('cloudDropPkceVerifier');
      sessionStorage.removeItem('cloudDropOAuthState');
      $('cbIcon').textContent = '\u26A0\uFE0F';
      $('cbTitle').textContent = 'Sign in failed';
      $('cbMessage').textContent = message;
      $('cbActions').hidden = false;
    }

    try {
      if (!cfg.COGNITO_DOMAIN || !cfg.COGNITO_CLIENT_ID) {
        throw new Error('Authentication is not configured for this deployment.');
      }
      if (params.get('error')) {
        throw new Error(params.get('error_description') || 'Authentication was cancelled.');
      }
      const code = params.get('code');
      if (!code) throw new Error('The sign-in response did not contain a code.');
      if (!verifier || !expectedState) throw new Error('Your sign-in session expired. Please try again.');
      if (!params.get('state') || params.get('state') !== expectedState) {
        throw new Error('The sign-in session could not be verified. Please try again.');
      }

      // Exchange the authorization code for tokens (PKCE verifier proves possession).
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cfg.COGNITO_CLIENT_ID,
        code,
        redirect_uri: `${location.origin}/auth-callback.html`,
        code_verifier: verifier,
      });
      const response = await fetch(`https://${cfg.COGNITO_DOMAIN}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const tokens = await response.json().catch(() => ({}));
      if (!response.ok || !tokens.id_token) {
        throw new Error(tokens.error_description || 'Authentication could not be completed.');
      }

      // Tokens live in sessionStorage only - they never outlive the tab.
      sessionStorage.removeItem('cloudDropPkceVerifier');
      sessionStorage.removeItem('cloudDropOAuthState');
      sessionStorage.setItem('idToken', tokens.id_token);
      if (tokens.access_token) sessionStorage.setItem('accessToken', tokens.access_token);
      if (tokens.refresh_token) sessionStorage.setItem('refreshToken', tokens.refresh_token);
      if (tokens.expires_in) sessionStorage.setItem('tokenExpiresAt', String(Date.now() + tokens.expires_in * 1000));

      $('cbIcon').textContent = '\u2705';
      $('cbTitle').textContent = 'You are signed in.';
      $('cbMessage').textContent = 'Opening your dashboard\u2026';
      setTimeout(() => location.replace('/dashboard.html'), 400);
    } catch (error) {
      fail(error.message);
    }
  }

  if (page === 'callback') finishCallback();
  else wireAuthButton();
})();
