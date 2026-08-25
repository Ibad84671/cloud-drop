// ESLint flat config - CloudDrop (vanilla Node + browser scripts).
// Kept pragmatic: catches real mistakes without drowning contributors in style rules.
module.exports = [
  {
    ignores: ['**/node_modules/**', 'frontend/js/config.js'],
  },
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { console: 'readonly', process: 'readonly' },
    },
    rules: {
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
      'no-undef': 'error',
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
    },
  },
  {
    // Browser code loaded via <script> tags.
    files: ['frontend/js/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        window: 'readonly',
        document: 'readonly',
        location: 'readonly',
        localStorage: 'readonly',
        sessionStorage: 'readonly',
        fetch: 'readonly',
        btoa: 'readonly',
        atob: 'readonly',
        crypto: 'readonly',
        navigator: 'readonly',
        XMLHttpRequest: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        console: 'readonly',
        URLSearchParams: 'readonly',
        TextEncoder: 'readonly',
        matchMedia: 'readonly',
      },
    },
  },
];
