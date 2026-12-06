import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { enableSafeBootProxy } from "./safe-boot-proxy";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function listen(gatewayAddresses?: () => Promise<string[]>) {
  const app = express();
  if (gatewayAddresses) enableSafeBootProxy(app, gatewayAddresses);
  app.get("/", (req, res) => res.json({ ip: req.ip, protocol: req.protocol, host: req.hostname }));
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return async (forwarded: string) => (await fetch(url, { headers: {
    "X-Forwarded-For": forwarded, "X-Forwarded-Proto": "https", "X-Forwarded-Host": "console.example",
  } })).json();
}

describe("Safe Boot gateway forwarding", () => {
  it("preserves each client address supplied by the gateway, including IPv6", async () => {
    const request = await listen(async () => ["127.0.0.1"]);
    for (const ip of ["192.0.2.10", "192.0.2.11", "2001:db8::10"]) {
      expect(await request(ip)).toEqual({ ip, protocol: "https", host: "console.example" });
    }
    expect(await request("192.0.2.10, 192.0.2.11")).toMatchObject({ ip: "127.0.0.1" });
  });

  it("uses the socket peer for direct connections, unknown peers and lookup failures", async () => {
    for (const resolve of [undefined, async () => ["192.0.2.1"], async () => { throw new Error("DNS unavailable"); }]) {
      const request = await listen(resolve);
      expect(await request("192.0.2.10")).toEqual({ ip: "127.0.0.1", protocol: "http", host: "127.0.0.1" });
    }
  });
});
