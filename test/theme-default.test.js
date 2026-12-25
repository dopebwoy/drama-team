import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('dark mode is the default unless local storage explicitly selects light', async () => {
  const [theme, css, guard] = await Promise.all([
    readFile(path.join(projectRoot, 'theme.js'), 'utf8'),
    readFile(path.join(projectRoot, 'theme.css'), 'utf8'),
    readFile(path.join(projectRoot, 'guard.js'), 'utf8')
  ]);

  assert.match(theme, /let theme = 'dark'/);
  assert.match(theme, /if \(saved === 'light'\) theme = 'light'/);
  assert.doesNotMatch(theme, /prefers-color-scheme|matchMedia/);
  assert.match(css, /html:not\(\[data-dtf-theme="light"\]\)\s*\{\s*color-scheme: dark/);
  assert.match(guard, /let initialTheme = 'dark'/);
  assert.match(guard, /localStorage\.getItem\('dtf_theme'\) === 'light'/);
  assert.doesNotMatch(guard, /prefers-color-scheme|matchMedia/);
});
