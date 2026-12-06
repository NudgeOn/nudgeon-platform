// Runs in Linux containers before certificate setup or any request by the runner.
import { existsSync, readFileSync } from "node:fs";

const rows = path => readFileSync(path, "utf8").trim().split("\n").map(line => line.trim().split(/\s+/));
const ipv4 = rows("/proc/net/route").slice(1);
const ipv6 = existsSync("/proc/net/ipv6_route") ? rows("/proc/net/ipv6_route") : [];
// Linux may list an unreachable IPv6 default on loopback (RTF_REJECT).
const routable = flags => (parseInt(flags, 16) & 0x201) === 1;
if (ipv4.some(([, dest, , flags, , , , mask]) => dest === "00000000" && mask === "00000000" && routable(flags)) ||
    ipv6.some(([dest, prefix, , , , , , , flags]) => dest === "0".repeat(32) && prefix === "00" && routable(flags))) {
  throw new Error("Push simulation requires an internal Docker network without an external default route");
}
