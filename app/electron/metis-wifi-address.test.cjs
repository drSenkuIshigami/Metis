const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { defaultRouteAddresses, lanAddresses } = require('./metis-wifi-address.ts');
const entry = (address) => ({ address, family: 'IPv4', internal: false });

test('prefers the routed Ethernet address over idle Wi-Fi and excludes tunnel adapters', () => {
  const routes = defaultRouteAddresses([
    '0.0.0.0 0.0.0.0 172.31.254.1 172.31.254.42 25',
    '0.0.0.0 0.0.0.0 10.254.253.1 10.254.253.2 1',
  ].join('\r\n'));
  const adapters = lanAddresses({
    WiFi: [entry('192.168.253.42')],
    Ethernet: [entry('172.31.254.42')],
    WireGuard: [entry('10.254.253.2')],
    'VMware Network Adapter': [entry('192.168.252.42')],
  }, routes);
  assert.deepEqual(adapters.map(({name}) => name), ['Ethernet', 'WiFi']);
});

test('keeps only private addresses when Windows has no default route', () => {
  assert.deepEqual(lanAddresses({
    Ethernet: [entry('169.254.0.1'), entry('172.32.0.1'), entry('10.254.253.3')],
  }, []), [{ name: 'Ethernet', address: '10.254.253.3' }]);
});
