import { classifyWifiSyncStatus } from './metis-wifi-dialog-state.util';

describe('classifyWifiSyncStatus', () => {
  it('returns working while busy regardless of text', () => {
    expect(classifyWifiSyncStatus(true, 'Selected projects synchronized.')).toBe(
      'working',
    );
  });

  it('returns idle when empty and not busy', () => {
    expect(classifyWifiSyncStatus(false, '')).toBe('idle');
    expect(classifyWifiSyncStatus(false, '   ')).toBe('idle');
  });

  it('classifies progress phrases as working', () => {
    expect(classifyWifiSyncStatus(false, 'Starting the Wi-Fi host…')).toBe('working');
    expect(classifyWifiSyncStatus(false, 'Synchronizing selected projects...')).toBe(
      'working',
    );
  });

  it('classifies failures and 503 relay messages as error', () => {
    expect(
      classifyWifiSyncStatus(
        false,
        'Phone relay offline (503). Open Wi-Fi Sync on Android and reconnect to this PC.',
      ),
    ).toBe('error');
    expect(classifyWifiSyncStatus(false, 'Could not revoke the selected target.')).toBe(
      'error',
    );
    expect(classifyWifiSyncStatus(false, 'Unable to disconnect the PC.')).toBe('error');
  });

  it('classifies warnings, cancellations, and user-action prompts as warning', () => {
    expect(classifyWifiSyncStatus(false, 'Pairing cancelled.')).toBe('warning');
    expect(
      classifyWifiSyncStatus(
        false,
        'Network changed. Reconnect on Android or scan the new QR code.',
      ),
    ).toBe('warning');
    expect(classifyWifiSyncStatus(false, 'Scan the QR code displayed on Windows.')).toBe(
      'warning',
    );
  });

  it('classifies completion messages as success', () => {
    expect(classifyWifiSyncStatus(false, 'Selected projects synchronized.')).toBe(
      'success',
    );
    expect(classifyWifiSyncStatus(false, 'Saved local device name "Phone".')).toBe(
      'success',
    );
    expect(classifyWifiSyncStatus(false, 'PC disconnected.')).toBe('success');
  });
});
