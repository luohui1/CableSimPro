import test from 'node:test';
import assert from 'node:assert/strict';
import {mobileSidebar} from '../../studio/ui/fusion/layout.ts';

test('the session sidebar switches to a sheet at the iframe breakpoint', () => {
  for (const width of [390, 640, 767]) assert.equal(mobileSidebar(width),true);
  for (const width of [768, 1366-72, 1920-280]) assert.equal(mobileSidebar(width),false);
});
