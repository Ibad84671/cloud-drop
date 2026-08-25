# Contributing to CloudDrop

Thanks for helping make CloudDrop better! This project aims to stay small,
readable and dependency-free — please keep that spirit in mind.

## Getting Started

```bash
git clone <your fork>
cd clouddrop-final
npm install            # no-op today; reserved for future dev tooling
npm test               # must pass before any PR
```

No AWS account is needed to run the tests — they are fully offline.

## Ground Rules

1. **Zero runtime dependencies.** Lambda code runs on the Node.js 20 runtime's
   built-in SDK; the frontend is vanilla JS. Do not add npm packages without
   discussing it in an issue first.
2. **Every JS change runs the gauntlet:** `node --check` clean, ESLint clean,
   unit + smoke tests green.
3. **Security invariants are tested.** If you touch validation, ownership
   checks, token handling or CORS, update `tests/smoke.test.js` accordingly.
4. **Infrastructure changes need cfn-lint** (`npm run lint:cfn`) and should be
   reflected in the relevant ADR if the decision changes.
5. **Keep functions single-purpose.** One Lambda per route, one controller per
   page.

## Pull Request Process

1. Fork and create a feature branch from `main`.
2. Make your changes with clear commit messages (`feat:`, `fix:`, `docs:`,
   `refactor:`…).
3. Run `npm test && npm run lint:js && npm run lint:cfn`.
4. Open a PR describing what changed and why; link any related issues.
5. All checks must pass; maintainers will review within a few days.

## Reporting Bugs

Open a GitHub issue with steps to reproduce, expected vs actual behaviour and
your deployment environment (browser, region, ENVIRONMENT value). For
security-sensitive bugs, follow [SECURITY.md](SECURITY.md) instead.

## Style

- JavaScript: CommonJS in Lambda, IIFE modules in the browser, `'use strict'`,
  2-space indent, double quotes in backend code.
- Comments explain *why*, not *what*.
