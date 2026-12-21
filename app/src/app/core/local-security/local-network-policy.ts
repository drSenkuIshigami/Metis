import { signal } from '@angular/core';
import { Capacitor, registerPlugin } from '@capacitor/core';

export const LOCAL_NETWORK_ONLY_MESSAGE =
  'Internet access is disabled in Metis Local Network Only mode.';
const nativePolicy = registerPlugin<{
  get(): Promise<{ restricted: boolean }>;
  set(options: { restricted: boolean }): Promise<{ restricted: boolean }>;
}>('MetisNetworkPolicy');
const state = signal<boolean | null>(null);
export const localNetworkOnly = state.asReadonly();
export const isNativeNetworkPolicySupported = (): boolean =>
  !!window.ea?.getMetisNetworkPolicy || Capacitor.getPlatform() === 'android';

export const loadLocalNetworkPolicy = async (): Promise<void> => {
  if (!isNativeNetworkPolicySupported()) return;
  try {
    state.set(
      window.ea?.getMetisNetworkPolicy
        ? await window.ea.getMetisNetworkPolicy()
        : (await nativePolicy.get()).restricted,
    );
  } catch {
    // Native enforcement remains authoritative; unavailable policy status must
    // not be interpreted as permission to make an external request.
    state.set(true);
  }
};

export const setLocalNetworkPolicy = async (restricted: boolean): Promise<boolean> => {
  const result = window.ea?.setMetisNetworkPolicy
    ? await window.ea.setMetisNetworkPolicy(restricted)
    : (await nativePolicy.set({ restricted })).restricted;
  state.set(result);
  return result;
};

export const requireInternetAccess = (): void => {
  if (localNetworkOnly() === true) throw new Error(LOCAL_NETWORK_ONLY_MESSAGE);
};
