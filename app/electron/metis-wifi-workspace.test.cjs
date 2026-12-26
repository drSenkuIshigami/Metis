const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { mergeWifiWorkspace } = require('./metis-wifi-workspace.ts');
const workspaceId = 'a'.repeat(32);
const scope = { targetId: workspaceId, projectIds: ['work'], revision: 1 };
const pairing = { password: 'p'.repeat(43), encryptKey: 'e'.repeat(43), scopeReady: true };

test('a revoked registration survives restart without retaining old credentials', () => {
  const result = mergeWifiWorkspace(pairing, { workspaceId, scope, revoked: true });
  assert.equal(result.revoked, true);
  assert.equal(result.scopeReady, false);
  assert.equal(result.password, '');
  assert.equal(result.encryptKey, '');
});

test('an active target still requires its own credentials and matching identity', () => {
  assert.throws(() => mergeWifiWorkspace(pairing, { workspaceId, scope }));
  assert.throws(() => mergeWifiWorkspace(pairing, { workspaceId, scope: { ...scope, targetId: 'b'.repeat(32) }, revoked: true }));
  const status = { workspaceId, scope, password: 't'.repeat(43), encryptKey: 'k'.repeat(43) };
  assert.deepEqual(mergeWifiWorkspace(pairing, status), { ...pairing, ...status });
});
