export interface MetisWifiPairing {
  v: 1;
  id: string;
  profile?: string;
  hubSupported?: boolean;
  workspaceId?: string;
  scope?: MetisSyncTargetScope;
  scopeReady?: boolean;
  scopeTransportSupported?: boolean;
  scopeOffer?: MetisScopeOffer;
  bootstrapSource?: 'pc' | 'phone';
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

export interface MetisScopeOffer {
  scope: MetisSyncTargetScope;
  projects: { id: string; title: string }[];
}

export interface MetisWifiHost extends MetisWifiPairing {
  qr: string;
  leafFingerprint: string;
}
