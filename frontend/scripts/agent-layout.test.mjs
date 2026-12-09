import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveAgentLayout} from '../../studio/ui/fusion/layout.ts';

test('the workspace fits both desktop viewports and uses a sheet in narrow embeddings', () => {
  for (const width of [1100, 1366-64, 1920-280]) assert.equal(resolveAgentLayout({width}).stageDrawer,false);
  for (const width of [1099,390,0,NaN]) assert.equal(resolveAgentLayout({width}).stageDrawer,true);
  assert.deepEqual(resolveAgentLayout({width:1920,compact:true}),{stageDrawer:true,narrow:true});
});
