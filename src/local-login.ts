import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { RouterError, type ServiceConfig } from "@agent-router/server";

const digest = (value: string) => createHash("sha256").update(value).digest();
/** The one owner of a Mau in local mode. */
export const localOwner = (serverName: string) => `@owner:${serverName}`;

/**
 * Local mode (`MAU_LOCAL_TOKEN_FILE`): Mau on its owner's own machine, without Cloudflare Access. The one owner signs
 * in with the token in a private file, sent as a bearer header. It is refused unless the service listens on a
 * loopback address only and has no edge identity, so it cannot become the login of a service others can reach.
 */
export function localLogin(tokenFile: string, host: string, config: ServiceConfig, optionsFile: string, port?: number) {
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("local_mode_requires_loopback");
  if (config.edgeIdentity || (JSON.parse(readFileSync(optionsFile, "utf8")) as { edgeIdentity?: unknown }).edgeIdentity !== undefined)
    throw new Error("local_mode_excludes_edge_identity");
  if ((statSync(tokenFile).mode & 0o077) !== 0) throw new Error("local_token_file_not_private");
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error("local_token_invalid");
  const expected = digest(token), owner = localOwner(config.serverName);
  // A desktop credential belongs to this listener and expires on restart. A public proof can never act as a bearer.
  const instance = randomUUID();
  const origin = `http://${host === "::1" ? "[::1]" : host}:${port}`;
  const mac = (message: string) => createHmac("sha256", token).update(message).digest("hex");
  const desktopToken = port ? digest(mac(`mau-desktop-session-v1\n${origin}\n${instance}`)) : undefined;
  const authenticate = async (sent: string) => {
    const received = digest(sent);
    if (!timingSafeEqual(received, expected) && !(desktopToken && timingSafeEqual(received, desktopToken)))
      throw new RouterError("account_session_invalid", 401);
    return owner;
  };
  return Object.assign(authenticate, {
    desktopProof(challenge: unknown) {
      if (!desktopToken || typeof challenge !== "string" || !/^[a-f0-9-]{36}$/.test(challenge)) return undefined;
      return { instance, proof: mac(`mau-desktop-server-v1\n${origin}\n${instance}\n${challenge}`) };
    },
  });
}
