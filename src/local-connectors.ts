import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { mailConnector, remoteConnector, start, type MailTransport } from "@olorinm/agent-connectors";
import { generateSigningKey } from "@olorinm/agent-connectors/issuer";
import { privateFile } from "./files.js";

export type EmbeddedConnectors = NonNullable<Awaited<ReturnType<typeof localConnectors>>>;

/** Local bootstrap supplies a default ConnectorService only when no operator service is configured.
 * Both deployments use the same authenticated enrollment, policy and MCP APIs. */
export async function localConnectors(settings: { connectorAccounts?: unknown; connectedApps?: unknown },
  owner: string, directory: string, transport?: MailTransport, fetch?: typeof globalThis.fetch) {
  if (settings.connectorAccounts || settings.connectedApps) return;
  const key = join(directory,"connectors.key");
  if (!existsSync(key)) {
    if (existsSync(join(directory,"connectors.sqlite"))) throw new Error("connector_key_missing");
    privateFile(key, randomBytes(32));
  }
  if (statSync(key).mode & 0o077) throw new Error("connector_key_must_be_private");
  const secret = readFileSync(key);
  if (secret.length !== 32) throw new Error("connector_key_invalid");
  const [caller, authority] = await Promise.all([generateSigningKey("caller"),generateSigningKey("authority")]);
  const trust = { issuer: "mau-local", audience: "agent-connectors" };
  const remote: { redirectUrl?: string; fetch?: typeof globalThis.fetch } = { ...(fetch && { fetch }) };
  const listener = await start({ listen: { host:"127.0.0.1", port:0 }, stateDirectory:directory,
    managedOwner: owner, encryption: { provider:"development-file", key:secret }, connections: [],
    trust: { ...trust, callerKeys: { keys:[caller.publicJwk] }, authorityKeys: { keys:[authority.publicJwk] } } },
    [mailConnector(transport,true), remoteConnector("remote",Object.assign(remote,{ personalNetwork:true }))]);
  remote.redirectUrl = listener.url + "/oauth/callback";
  const callerKeyFile = join(directory,"caller.jwk"), authorityKeyFile = join(directory,"authority.jwk");
  const clearSigningFiles = () => { for (const file of [callerKeyFile,authorityKeyFile]) rmSync(file,{ force:true }); };
  const close = async () => { clearSigningFiles(); await listener.close(); };
  try {
    privateFile(callerKeyFile,caller.privateJwk);
    privateFile(authorityKeyFile,authority.privateJwk);
    return { accounts:{ ...trust, url:listener.url, authorityKeyFile, consentOrigins:[] },
      apps:{ ...trust, url:listener.url, callerKeyFile, browserConnections:[] }, clearSigningFiles, close };
  } catch (error) { await close(); throw error; }
}

/** Never replace a damaged key or open an existing database with a new one. */
export async function startLocalConnectors(...args: Parameters<typeof localConnectors>) {
  try {
    const embedded = await localConnectors(...args);
    return embedded ? { embedded } : {};
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    const connectorError = ["connector_key_missing", "connector_key_must_be_private", "connector_key_invalid"].includes(code)
      ? code : "connector_start_failed";
    console.warn("Local connections unavailable", connectorError);
    return { connectorError };
  }
}
