/**
 * CloudDrop theme controller.
 *
 * Loaded synchronously in <head> so the saved theme is applied before first
 * paint (no flash of the wrong theme). Also wires the #themeToggle button.
 * A single storage key is shared across every page.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'clouddrop-theme';

  function currentTheme() {
    let saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch { /* storage may be unavailable */ }
    if (saved === 'light' || saved === 'dark') return saved;
    // Fall back to the OS preference when nothing was chosen explicitly.
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function apply(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* storage may be unavailable */ }
    const toggle = document.getElementById('themeToggle');
    if (!toggle) return;
    toggle.textContent = theme === 'dark' ? '\u2600' : '\u263D'; // sun : crescent moon
    toggle.setAttribute('aria-pressed', String(theme === 'dark'));
    toggle.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  }

  // Apply immediately (this script runs before the body renders).
  apply(currentTheme());

  function wire() {
    const toggle = document.getElementById('themeToggle');
    if (!toggle) return;
    toggle.addEventListener('click', () => {
      apply(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire, { once: true });
  } else {
    wire();
  }
})();
