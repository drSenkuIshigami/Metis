export interface MetisWifiPairing {
  v: 1;
  id: string;
  profile?: string;
  hubSupported?: boolean;
  workspaceId?: string;
  url: string;
  userName: string;
  password: string;
  encryptKey: string;
  ca: string;
}

export interface MetisWifiHost extends MetisWifiPairing {
  qr: string;
  leafFingerprint: string;
}
