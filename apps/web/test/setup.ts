import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { initI18n } from '../src/i18n/index.js';

initI18n('en');

// jsdom has pointer capture but refuses made-up pointers, which is all a test has. The app only
// uses it where it exists.
for (const name of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const) {
  Reflect.deleteProperty(Element.prototype, name);
}

afterEach(() => {
  cleanup();
  try {
    localStorage.clear();
  } catch {
    // no storage in this environment
  }
});
