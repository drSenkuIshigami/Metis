export interface MetisWifiPairing {
  /** Local installation identity for preferences only. The profile certificate remains the trust anchor. */
  deviceId?: string;
  phoneDeviceId?: string;
  lastPhonePollAgeSeconds?: number | null;
  phoneRelayStatus?:
    | 'starting'
    | 'offline'
    | 'ready'
    | 'busy'
    | 'timeout'
    | 'invalid-response';
  v: 1;
  id: string;
  label?: string;
  profile?: string;
  hubSupported?: boolean;
  workspaceId?: string;
  scope?: MetisSyncTargetScope;
  previousScope?: MetisSyncTargetScope;
  scopeReady?: boolean;
  scopeTransportSupported?: boolean;
  scopeOffer?: MetisScopeOffer;
  phoneSelectionOnly?: boolean;
  bootstrapSource?: 'pc' | 'phone';
  revoked?: boolean;
  targetsCount?: number;
  url: string;
  userName: string;
  password: string;
  encryptKey: string;
  ca: string;
}

/** A revisioned selection belongs to one independently authorized target. */
export interface MetisSyncTargetScope {
  targetId: string;
  revision: number;
  name: string;
  projectIds: string[];
  pluginIds: string[];
}

export interface MetisSyncTargetSummary {
  phoneDeviceId?: string;
  workspaceId: string;
  scope: MetisSyncTargetScope;
  previousScope?: MetisSyncTargetScope;
  scopeReady: boolean;
  phoneOnline?: boolean;
  revoked: boolean;
  bootstrapSource: 'pc' | 'phone';
  password?: string;
  encryptKey: string;
}

export interface MetisScopedHostSummary {
  deviceId?: string;
  url?: string;
  id: string;
  label: string;
  scope?: MetisSyncTargetScope;
  bootstrapSource?: 'pc' | 'phone';
}

export interface MetisScopeOffer {
  scope: MetisSyncTargetScope;
  projects: { id: string; title: string }[];
}

export interface MetisWifiHost extends MetisWifiPairing {
  adapters?: { name: string; address: string }[];
  qr: string;
  leafFingerprint: string;
}
