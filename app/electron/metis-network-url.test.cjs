const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('ts-node/register/transpile-only');
const { permitsRestrictedNetworkUrl } = require(path.resolve(__dirname, 'metis-network-url.ts'));
const paired = 'https://192.168.1.10:2347';
const matches = (url) => new URL(url).origin === paired;
const allowed = (url) => permitsRestrictedNetworkUrl(url, matches, 'http://localhost:4200');

test('restricted mode permits packaged assets and the verified LAN origin', () => {
  for (const url of ['file:///C:/Metis/index.html', 'data:image/png;base64,AA', 'blob:null/asset', 'http://localhost:4200/assets/icon.png', paired + '/super-productivity/sync.json']) assert.equal(allowed(url), true, url);
});

test('restricted mode rejects external, unpaired LAN, WebSocket, UNC and spoofed origins', () => {
  for (const url of ['https://example.com/', 'http://192.168.1.10:2347/', 'https://192.168.1.11:2347/', 'https://192.168.1.10:443/', 'wss://192.168.1.10:2347/', 'http://localhost:4201/', 'http://localhost:4200@evil.example/', 'https://user@192.168.1.10:2347/', 'file://server/share', 'file:////server/share', 'file:///%5C%5Cserver/share', 'not a URL']) assert.equal(allowed(url), false, url);
});
