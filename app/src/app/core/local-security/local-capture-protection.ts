import { Capacitor, registerPlugin } from '@capacitor/core';

export interface CaptureProtectionStatus {
  supported: boolean;
  enabled: boolean;
}

const nativeProtection = registerPlugin<{
  get(): Promise<CaptureProtectionStatus>;
  set(options: { enabled: boolean }): Promise<CaptureProtectionStatus>;
}>('MetisCaptureProtection');

export const getCaptureProtection = async (): Promise<CaptureProtectionStatus> => {
  if (window.ea?.getMetisCaptureProtection) return window.ea.getMetisCaptureProtection();
  if (Capacitor.getPlatform() === 'android') return nativeProtection.get();
  return { supported: false, enabled: false };
};

export const setCaptureProtection = async (
  enabled: boolean,
): Promise<CaptureProtectionStatus> => {
  if (window.ea?.setMetisCaptureProtection)
    return window.ea.setMetisCaptureProtection(enabled);
  if (Capacitor.getPlatform() === 'android') return nativeProtection.set({ enabled });
  return { supported: false, enabled: false };
};
