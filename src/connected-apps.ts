import { resolve } from "node:path";
import { z } from "zod";
import { ConnectorReadClient, readClientSchema } from "@olorinm/agent-connectors/read-client";
import { ConnectorCallerClient } from "./connector-client.js";
import type { DurableStore } from "./store.js";

const connectionId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
export const connectedAppsSchema = readClientSchema.extend({
  /** Connections served by the browser connector; Mau relays their files through the Agent's workspace. */
  browserConnections: z.array(connectionId).max(64).default([]),
}).strict().optional();
/** What the owner sets for one partner: the connections it can use. An empty list removes the partner's own assignment. */
export const connectorAssignmentInput = z.object({ connections: z.array(connectionId).max(64) }).strict();
export const connectedAppInput = z.object({ action: z.enum(["tools", "accounts", "call"]), name: z.string().max(64).optional(),
  arguments: z.record(z.string(), z.unknown()).optional() }).strict();
export const connectedAppDefinition = { name: "connected_apps", timeoutMs: null,
  description: "Use the connections assigned to this partner. List tools with action=tools, then call one with its name and arguments. The connector applies the owner's allow, ask or deny setting before execution. Requests for approval wait for the owner's decision.",
  inputSchema: z.toJSONSchema(connectedAppInput) };
interface ConnectedAppScope { connections: string[]; operations?: string[] | undefined; }
/** `write` is set only by Mau for owner admissions; model arguments never select it. */
interface ConnectedAppOptions { write?: boolean; }
export type ConnectedAppReader = (input: z.infer<typeof connectedAppInput>, scope?: ConnectedAppScope, options?: ConnectedAppOptions) => Promise<unknown>;
export const browserToolName = (connection: string, tool: string) => `${connection.replaceAll("-", "_")}__${tool}`;
/** Which partners run in another partner's environment. Such a partner has no assignment of its own by default. */
export interface EnvironmentSharing {
  sharedFrom(agentId: string): string | undefined;
  sharedBy(agentId: string): string[];
}
interface Assignment { owner: string; connections: string[] }
const assignments = "connector_assignments";
/**
 * Which connections each partner can use. The owner sets them through the API; they are stored (one document per
 * Agent ID, removed with the partner's other records) and read on every use, so a change needs no restart.
 */
export class ConnectedApps {
  private readonly client?: ConnectorReadClient;
  private readonly caller?: ConnectorCallerClient;
  constructor(private readonly config: z.infer<typeof connectedAppsSchema>, base: string, private readonly store: DurableStore,
    private readonly writesEnabled = false, private readonly sharing?: EnvironmentSharing) {
    if (!config) return;
    const { browserConnections: _browser, ...endpoint } = config;
    this.client = new ConnectorReadClient({ ...endpoint, callerKeyFile: resolve(base, config.callerKeyFile) });
    // Without an approval presenter (authority key), write-capable tokens are never minted.
    this.caller = new ConnectorCallerClient({ ...endpoint, callerKeyFile: resolve(base, config.callerKeyFile) });
  }
  accountEmails?: (owner: string) => Promise<Map<string,string>>;
  get hasService() { return !!this.client; }
  get writable() { return !!this.caller && this.writesEnabled; }
  async directory(agentId: string, owner: string) {
    const principal = this.principal(agentId, owner);
    return this.caller && principal ? this.caller.connections(principal) : [];
  }
  private own(agentId: string, owner: string) {
    const found = this.store.get<Assignment>(assignments, agentId);
    return found?.owner === owner ? found : undefined;
  }
  /** Replace the Agent's own assignment; an empty list removes it. */
  assign(owner: string, agentId: string, connections: string[]) {
    if (connections.length) this.store.set(assignments, agentId, { owner, connections: [...new Set(connections)] } satisfies Assignment);
    else this.store.delete(assignments, agentId);
  }
  private principal(agentId: string, owner: string) {
    const source = this.own(agentId, owner);
    return source && { agentId, owner, connections: source.connections };
  }
  /** The Agents whose own assignment names the connection. */
  assigned(owner: string, connection: string) {
    return this.store.entries<Assignment>(assignments).filter(a => a.value.owner === owner && a.value.connections.includes(connection)).map(a => a.id);
  }
  connections(agentId: string, owner: string): string[] {
    return [...(this.principal(agentId, owner)?.connections ?? [])];
  }
  /** Everyone sharing the same skill directories; the connector still authorizes each agent independently. */
  environmentAssignments(holder: string, owner: string) {
    return [holder, ...(this.sharing?.sharedBy(holder) ?? [])].flatMap(agentId => {
      const connections = this.connections(agentId, owner);
      return connections.length ? [{ agentId, connections }] : [];
    });
  }
  /** Browser connections assigned to this Agent, by their tool-name prefix. */
  browser(agentId: string, owner: string): string[] {
    const browser = this.config?.browserConnections ?? [];
    return this.connections(agentId, owner).filter(id => browser.includes(id));
  }
  /** Reads the Agent's assignment on every call: what it may use is what the owner set last. */
  reader(agentId: string, owner: string): ConnectedAppReader | undefined {
    if (!this.client) return undefined;
    const client = this.client, caller = this.caller;
    return async (input, scope, options) => {
      const principal = this.principal(agentId, owner);
      if (!principal) return { status: "failed", error: "connected_app_not_granted" };
      const selected = scope ? { ...principal, connections: principal.connections.filter(id => scope.connections.includes(id)) } : principal;
      if (!selected.connections.length) return { status: "failed", error: "connected_app_not_granted" };
      const write = this.writesEnabled && options?.write === true && caller;
      if (input.action === "accounts") {
        const directory = await caller!.connections(selected);
        const emails = await this.accountEmails?.(owner);
        const accounts = directory.flatMap(({ id, kind, methods }) => {
          // Older directories omit methods. Only their Google and Feishu CLI pairs are known.
          // An explicit empty list from a newer service must stay empty.
          const available = methods ?? (kind === "google" ? ["gws_read","gws_write"] : kind === "feishu" ? ["cli_read","cli_write"] : []);
          if (!available.some(method => !scope?.operations || scope.operations.includes(browserToolName(id, method)))) return [];
          return [{ id, kind, email: emails?.get(id) }];
        });
        return { status: "completed", accounts };
      }
      if (input.action === "tools") {
        const tools = write ? await caller.tools(selected) : await client.tools(selected);
        return { status: "completed", tools: scope?.operations ? tools.filter(t => scope.operations!.includes(t.name)) : tools };
      }
      if (!input.name) return { status: "failed", error: "tool_name_required" };
      if (scope?.operations && !scope.operations.includes(input.name)) return { status: "failed", error: "connected_app_operation_not_granted" };
      return write ? caller.call(selected, input.name, input.arguments ?? {}) : client.call(selected, input.name, input.arguments ?? {});
    };
  }
}
