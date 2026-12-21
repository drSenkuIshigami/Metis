/** Only packaged resources, the exact development origin, and the active verified Wi-Fi host are allowed. */
export const permitsRestrictedNetworkUrl = (
  url: string,
  matchesPairedHost: (url: string) => boolean,
  appOrigin?: string,
): boolean => {
  try {
    const parsed = new URL(url);
    if (['data:', 'blob:', 'uploaded:', 'about:'].includes(parsed.protocol)) return true;
    if (parsed.protocol === 'file:') {
      const path = decodeURIComponent(parsed.pathname).replaceAll('\\', '/');
      return (
        (!parsed.hostname || parsed.hostname === 'localhost') && !path.startsWith('//')
      );
    }
    if (parsed.username || parsed.password) return false;
    if (appOrigin && parsed.origin === appOrigin) return true;
    return parsed.protocol === 'https:' && matchesPairedHost(url);
  } catch {
    return false;
  }
};
