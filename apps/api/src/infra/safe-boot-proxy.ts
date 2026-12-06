import { Resolver } from "node:dns/promises";
import { isIP, type Socket } from "node:net";
import type { Express } from "express";

const dns = new Resolver({ timeout: 500, tries: 1 });

export function enableSafeBootProxy(app: Express, gatewayAddresses = () => dns.resolve4("gateway")) {
  // Docker may reuse a departed container's address. Cache identity only for the live TCP connection.
  const peers = new WeakMap<Socket, Promise<boolean>>();
  app.set("trust proxy", 1);
  app.use(async (req, _res, next) => {
    const headers = req.headers;
    if (!headers["x-forwarded-for"] && !headers["x-forwarded-host"] && !headers["x-forwarded-proto"]) return next();

    const socket = req.socket;
    let verified = peers.get(socket);
    if (!verified) {
      const peer = socket.remoteAddress?.replace(/^::ffff:/, "");
      verified = gatewayAddresses().then(addresses => !!peer && addresses.includes(peer)).catch(() => {
        peers.delete(socket);
        return false;
      });
      peers.set(socket, verified);
    }
    if (!(await verified)) {
      delete headers["x-forwarded-for"];
      delete headers["x-forwarded-host"];
      delete headers["x-forwarded-proto"];
    } else {
      // The Safe Boot gateway replaces X-Forwarded-For with a single $remote_addr.
      const address = headers["x-forwarded-for"];
      if (typeof address !== "string" || !isIP(address)) delete headers["x-forwarded-for"];
    }
    next();
  });
}
