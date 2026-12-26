import type { NetworkInterfaceInfo } from 'node:os';

const virtualAdapter =
  /virtual|vmware|vethernet|loopback|tun|vpn|bluetooth|wireguard|wintun|tailscale|zerotier|hamachi|nordlynx|clash|sing-box|outline|warp|proton|(?:^|\W)(?:tap|wg)\d*(?:\W|$)/i;

/** Windows route.exe lists destination, mask, gateway, local interface and metric.
 * Use numeric fields so this works with localized Windows installations. */
export const defaultRouteAddresses = (output: string): string[] =>
  output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(
      (fields) =>
        fields.length === 5 && fields[0] === '0.0.0.0' && fields[1] === '0.0.0.0',
    )
    .sort((a, b) => Number(a[4]) - Number(b[4]))
    .map((fields) => fields[3]);

export const lanAddresses = (
  interfaces: Record<string, NetworkInterfaceInfo[] | undefined>,
  routes: string[],
): { name: string; address: string }[] => {
  const candidates = Object.entries(interfaces)
    .filter(([name]) => !virtualAdapter.test(name))
    .flatMap(([name, entries]) =>
      (entries ?? [])
        .filter(
          (entry) =>
            entry.family === 'IPv4' &&
            !entry.internal &&
            /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address),
        )
        .map(({ address }) => ({ name, address })),
    );
  const priority = (ip: string): number => {
    const index = routes.indexOf(ip);
    return index < 0 ? routes.length : index;
  };
  return candidates.sort((a, b) => priority(a.address) - priority(b.address));
};
