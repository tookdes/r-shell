import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contrastRatio } from './check-theme-contrast.mjs';

test('alpha contrast is computed against the actual opaque backdrop', () => {
  assert.equal(contrastRatio('#fff', '#000'), 21);
  assert.equal(contrastRatio('#000', 'rgba(255, 255, 255, 0.5)'), null);
  assert.equal(contrastRatio('#000', 'rgba(255, 255, 255, 0.5)', 'rgba(0, 0, 0, 0.5)'), null);
  assert.ok(Math.abs(contrastRatio('#000', 'rgba(255, 255, 255, 0.5)', '#000') - 5.280822809644651) < 0.00001);
});
