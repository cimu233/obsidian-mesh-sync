export interface LanInterface {
  name: string;
  address: string;
  netmask: string;
  broadcast: string;
}

interface NetworkAddress {
  address: string;
  netmask: string;
  family: string | number;
  internal: boolean;
}

export type NetworkInterfaces = Record<string, readonly NetworkAddress[] | undefined>;

export function isPrivateIpv4(value: string): boolean {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [first = -1, second = -1] = parts;
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function ipv4Broadcast(address: string, netmask: string): string {
  const addressParts = address.split(".").map(Number);
  const maskParts = netmask.split(".").map(Number);
  return addressParts.map((part, index) => (part | (255 ^ (maskParts[index] ?? 255))) & 255).join(".");
}

export function sameIpv4Subnet(left: string, right: string, netmask: string): boolean {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  const maskParts = netmask.split(".").map(Number);
  if (leftParts.length !== 4 || rightParts.length !== 4 || maskParts.length !== 4) return false;
  return leftParts.every((part, index) => (part & (maskParts[index] ?? 0)) === ((rightParts[index] ?? -1) & (maskParts[index] ?? 0)));
}

export function isVirtualNetworkInterface(name: string): boolean {
  const normalized = name.toLowerCase();
  return /^(utun|tun|tap|ppp|wg|tailscale|ham|vboxnet|vmnet|docker|br-|bridge|awdl|llw|zt)/u.test(normalized)
    || /(vpn|wireguard|tailscale|zerotier|hamachi|loopback|vethernet|virtual)/u.test(normalized);
}

function interfacePriority(name: string): number {
  const normalized = name.toLowerCase();
  if (normalized === "en0" || /^(wi-?fi|wlan|wlp)/u.test(normalized)) return 0;
  if (/^(en\d+|enp|eth|ethernet)/u.test(normalized)) return 1;
  return 2;
}

export function physicalLanInterfaces(interfaces: NetworkInterfaces): LanInterface[] {
  const candidates: LanInterface[] = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (isVirtualNetworkInterface(name)) continue;
    for (const entry of addresses ?? []) {
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (entry.internal || !isPrivateIpv4(entry.address)) continue;
      candidates.push({ name, address: entry.address, netmask: entry.netmask, broadcast: ipv4Broadcast(entry.address, entry.netmask) });
    }
  }
  return candidates.sort((left, right) => interfacePriority(left.name) - interfacePriority(right.name) || left.name.localeCompare(right.name) || left.address.localeCompare(right.address));
}
