import test from 'node:test';
import assert from 'node:assert/strict';
import { accountViewState } from '../src/lib/account-state.mjs';

test('maps cloud account states for the account page', () => {
  assert.equal(accountViewState({ status: 'signed_in', gateway_reachable: true }), 'signed_in');
  assert.equal(accountViewState({ status: 'signed_out' }), 'signed_out');
  assert.equal(accountViewState({ status: 'expired' }), 'expired');
  assert.equal(accountViewState({ status: 'signed_in', gateway_reachable: false }), 'unreachable');
  assert.equal(accountViewState(undefined, new Error('offline')), 'unreachable');
});
