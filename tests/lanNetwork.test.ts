import { describe, expect, it } from "vitest";
import { isPrivateIpv4, physicalLanInterfaces, sameIpv4Subnet } from "../src/lanNetwork";

describe("physical LAN selection", () => {
  it("prefers Wi-Fi and excludes VPN and virtual adapters", () => {
    const selected = physicalLanInterfaces({
      utun5: [{ address: "10.8.0.2", netmask: "255.255.255.0", family: "IPv4", internal: false }],
      "vEthernet (WSL)": [{ address: "172.20.0.1", netmask: "255.255.240.0", family: "IPv4", internal: false }],
      en0: [{ address: "192.168.6.221", netmask: "255.255.255.0", family: "IPv4", internal: false }],
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true }]
    });

    expect(selected).toEqual([{ name: "en0", address: "192.168.6.221", netmask: "255.255.255.0", broadcast: "192.168.6.255" }]);
  });

  it("accepts only private IPv4 addresses and checks the selected subnet", () => {
    expect(isPrivateIpv4("172.31.5.9")).toBe(true);
    expect(isPrivateIpv4("8.8.8.8")).toBe(false);
    expect(sameIpv4Subnet("192.168.6.221", "192.168.6.125", "255.255.255.0")).toBe(true);
    expect(sameIpv4Subnet("192.168.6.221", "10.8.0.2", "255.255.255.0")).toBe(false);
  });
});
