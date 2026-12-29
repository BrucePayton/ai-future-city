import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import type { NodePairResponse } from "@aifc/protocol";

export type Credentials = Pick<
  NodePairResponse,
  "nodeId" | "tenantId" | "nodeToken" | "gatewayWsUrl"
> & { gatewayHttpUrl: string; pairedAt: number };
export const nodeHome = (dir = process.env.AIFC_NODE_HOME) =>
  resolve(dir || join(homedir(), ".aifuturecity"));
const file = (home: string) => join(home, "node-credentials.json");
export function loadCredentials(home = nodeHome()): Credentials | undefined {
  try {
    const data = JSON.parse(readFileSync(file(home), "utf8"));
    if (
      !["nodeId", "nodeToken", "tenantId", "gatewayHttpUrl", "gatewayWsUrl"].every(
        (k) => typeof data?.[k] === "string" && data[k],
      ) ||
      !Number.isFinite(data.pairedAt)
    )
      throw Error("Invalid credentials");
    return data;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Cannot read node credentials");
  }
}
export function saveCredentials(data: Credentials, home = nodeHome()) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = file(home) + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file(home));
  } finally {
    rmSync(tmp, { force: true });
  }
}
