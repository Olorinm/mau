import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { RouterError } from "@agent-router/server";
import { mailboxInput, remoteInput } from "@olorinm/agent-connectors";
import { signGrant, signServiceToken } from "@olorinm/agent-connectors/issuer";

export const connectorAccountsSchema = z.object({
  url: z.url(), issuer: z.string().min(1), audience: z.string().min(1),
  authorityKeyFile: z.string().min(1),
  consentOrigins: z.array(z.url()).min(1).max(20),
  runtimeConfigFile: z.string().min(1).optional(),
}).strict().optional();
const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
// Whitelist display fields before anything enters a browser response.
const mailboxView = mailboxInput.omit({ password: true }).strip();
const remoteView = remoteInput.omit({ token: true, label: true }).strip();
const entrySchema = z.object({ managed: z.boolean().optional(), remote: remoteView.optional(), id: idSchema, kind: z.string().max(64), owner: z.string().max(256),
  label: z.string().max(200), usage: z.string().max(64).optional(), account: z.record(z.string(), z.unknown()) });
/** An application the product already holds (Router's Feishu chat bot), handed to the connector for owner authorization. */
export interface FeishuApplication { appId: string; appSecret: string; domain: "feishu" | "lark"; ownerOpenId: string }
const operationIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const operationViewSchema = z.object({ id: z.string(), owner: z.string(), agentId: z.string(), connectionId: z.string(), tool: z.string(),
  digest: z.string().regex(/^[0-9a-f]{64}$/), status: z.enum(["pending", "executing", "completed", "failed", "uncertain", "denied", "expired"]),
  summary: z.string(), input: z.unknown(), createdAt: z.string(), expiresAt: z.string().nullable(),
  outcome: z.record(z.string(), z.unknown()).optional() }).passthrough();
export type OperationView = z.infer<typeof operationViewSchema>;
const settingSchema = z.enum(["allow", "ask", "deny"]);
const policyOperationIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const label = z.string().min(1).max(200).transform(value => value.replace(/[\x00-\x1f\x7f]/g, ""));
/** Reviewed fields of the connector's policy view; anything else (grant scopes included) stays on the server. */
const policyOperationSchema = z.object({ id: policyOperationIdSchema, label, labelZh: label, risk: z.enum(["read", "write", "destructive"]),
  setting: settingSchema, default: settingSchema, available: z.boolean(),
  unavailableReason: z.enum(["scope_required", "not_supported"]).optional(), grantable: z.boolean().optional(),
  grantScope: z.string().max(200).optional() });
const policySchema = z.object({
  groups: z.array(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,64}$/), label, labelZh: label, operations: z.array(policyOperationSchema).max(200) })).max(50),
  background: z.array(policyOperationSchema).max(50).optional() });
type PolicyOperation = z.infer<typeof policyOperationSchema>;
export const policySettingsSchema = z.object({ settings: z.record(policyOperationIdSchema, settingSchema)
  .refine(settings => Object.keys(settings).length <= 200, "too_many_settings") }).strict();
const siteSchema = z.string().min(1).max(300).regex(/^[a-z0-9.\-:[\]]+$/);
/** A browser connection's site permissions: whether new sites open directly or ask first, and the sites always allowed. */
const siteAccessSchema = z.object({ webAccess: z.enum(["direct", "ask"]), sites: z.array(siteSchema).max(500) });
export const siteAccessInputSchema = z.union([z.object({ webAccess: z.enum(["direct", "ask"]) }).strict(), z.object({ remove: siteSchema }).strict()]);
export const connectInputSchema = z.object({ operations: z.array(policyOperationIdSchema).min(1).max(20).optional() }).strict();
const publicOperation = ({ grantScope: _scope, ...operation }: PolicyOperation) => operation;
const errorCode = (body: unknown) => {
  const code = body && typeof body === "object" && "error" in body ? (body as { error: unknown }).error : undefined;
  return typeof code === "string" && /^[a-z0-9_]{1,80}$/.test(code) ? code : "operation_refused";
};
interface AccountState {
  removed?: true;
  state: "connected" | "authorization_required" | "authorization_pending" | "expired" | "disconnected" | "needs_setup" | "needs_attention";
  verification: "oauth" | "provider" | "none";
  scopes: string[];
  /** Why the account is expired or needs setup, e.g. `refresh_token_expired`, `application_not_provided`. */
  reason?: string;
  /** The authorized user's display name (Feishu), shown to that owner only. */
  /** The authorized account (Gmail address, Feishu user), shown to that owner only. */
  account?: { email?: string; name?: string };
  authorizationUrl?: string;
  expiresAt?: string;
}

/** Trusted account management only. No caller tokens, grants, tools or provider credentials enter the browser. */
export class ConnectorAccounts {
  readonly configured: boolean;
  private readonly endpoint?: string;
  private readonly key?: Parameters<typeof signServiceToken>[0]["key"];
  private readonly origins = new Set<string>();
  constructor(private readonly options: z.infer<typeof connectorAccountsSchema>, base: string) {
    this.configured = !!options;
    if (!options) return;
    const url = new URL(options.url);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("connector_endpoint_invalid");
    this.endpoint = url.origin;
    for (const raw of options.consentOrigins) {
      const origin = new URL(raw);
      if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/")
        throw new Error("connector_consent_origin_invalid");
      this.origins.add(origin.origin);
    }
    const path = resolve(base, options.authorityKeyFile);
    if (statSync(path).mode & 0o077) throw new Error("connector_authority_key_permissions");
    const privateJwk = z.object({ kid: z.string().min(1), kty: z.literal("OKP"), crv: z.literal("Ed25519"),
      x: z.string().min(1), d: z.string().min(1) }).parse(JSON.parse(readFileSync(path, "utf8")));
    this.key = { kid: privateJwk.kid, privateJwk };
  }
  private async request(path: string, mutation = false, options: { binarySize?:number; body?: unknown; service?: string; method?: "PUT"; status?: (status: number, body: unknown) => unknown } = {}): Promise<unknown> {
    if (!this.options || !this.key || !this.endpoint) throw new RouterError("connector_service_not_configured", 503);
    let dispatched = false;
    try {
      const token = await signServiceToken({ key: this.key, issuer: this.options.issuer,
        audience: this.options.audience, service: options.service ?? "mau-account-management", ttlSeconds: 120 });
      dispatched = true;
      const response = await fetch(this.endpoint + path, { method: options.method ?? (mutation ? "POST" : "GET"), redirect: "error",
        headers: { Authorization: `Bearer ${token}`, Accept: options.binarySize === undefined ? "application/json" : "application/octet-stream", ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}), signal: AbortSignal.timeout(options.body !== undefined ? 150_000 : 65_000) });
      if (!response.ok && options.status && response.status < 500) {
        // Refusals (404/409/403) are definite answers for approvals; the body is only an error code.
        const text = await response.text().catch(() => "");
        let parsed: unknown; try { parsed = JSON.parse(text.slice(0, 10_000)); } catch { parsed = undefined; }
        return options.status(response.status, parsed);
      }
      if (!response.ok || !response.body) throw new Error("connector_service_unavailable");
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > (options.binarySize ?? 1_000_000)) throw new Error("connector_response_too_large");
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      if (options.binarySize !== undefined) {
        if (length !== options.binarySize || response.headers.get("content-type") !== "application/octet-stream")
          throw new Error("connector_file_invalid");
        return Buffer.concat(chunks);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // A timed-out connect/disconnect can already have invalidated prior tokens or approvals.
      throw new RouterError(mutation && dispatched ? "connector_action_unknown" : "connector_service_unavailable", mutation && dispatched ? 409 : 502);
    }
  }
  /** Trusted operation view for the approval card; the Agent never receives the service token or the grant. */
  async operation(id: string): Promise<OperationView | undefined> {
    if (!operationIdSchema.safeParse(id).success) return undefined;
    const raw = await this.request(`/v1/operations/${id}`, false, { service: "mau-approvals", status: status => status === 404 ? null : undefined });
    if (raw === null) return undefined;
    const parsed = operationViewSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== id) throw new RouterError("connector_service_unavailable", 502);
    return parsed.data;
  }
  /** Sign a single-use grant for exactly this owner, operation and digest, then execute it upstream. */
  async approve(owner: string, id: string, digest: string): Promise<{ outcome?: Record<string, unknown>; refused?: string }> {
    if (!this.options || !this.key) throw new RouterError("connector_service_not_configured", 503);
    if (!operationIdSchema.safeParse(id).success || !/^[0-9a-f]{64}$/.test(digest)) return { refused: "operation_not_found" };
    const grant = await signGrant({ key: this.key, issuer: this.options.issuer, audience: this.options.audience,
      owner, operationId: id, digest, approver: owner, ttlSeconds: 120 });
    const raw = await this.request(`/v1/operations/${id}/approve`, true, { body: { grant }, service: "mau-approvals",
      status: (_status, body) => ({ refused: errorCode(body) }) });
    if (raw && typeof raw === "object" && "refused" in raw) return raw as { refused: string };
    const parsed = z.record(z.string(), z.unknown()).safeParse(raw);
    if (!parsed.success || typeof parsed.data.status !== "string") throw new RouterError("connector_action_unknown", 409);
    return { outcome: parsed.data };
  }
  async deny(id: string, reason?: "system"): Promise<{ refused?: string }> {
    if (!operationIdSchema.safeParse(id).success) return { refused: "operation_not_found" };
    const raw = await this.request(`/v1/operations/${id}/${reason === "system" ? "expire" : "deny"}`, true, { service: "mau-approvals", status: (_status, body) => ({ refused: errorCode(body) }) });
    return raw && typeof raw === "object" && "refused" in raw ? raw as { refused: string } : {};
  }
  async claimFile(owner:string, agentId:string, fileId:string, size:number) {
    const bytes = await this.request("/v1/files/claim",true,{ binarySize:size,body:{owner,agentId,fileId} });
    if (!Buffer.isBuffer(bytes)) throw new Error("connector_file_invalid");
    return bytes;
  }
  async enroll(owner: string, kind: "mail" | "remote", configuration: unknown, replace?: string) {
    const raw = await this.request("/v1/connections",true,{ body:{ owner, kind, configuration, replace },
      status: (status,body) => ({ refused: errorCode(body), status }) });
    const failure = z.object({ refused:z.string(), status:z.number() }).safeParse(raw);
    if (failure.success) throw new RouterError(failure.data.refused, failure.data.status);
    const saved = z.object({ id: idSchema }).safeParse(raw);
    if (!saved.success) throw new RouterError("connector_action_unknown",409);
    return saved.data;
  }
  async revoke(owner: string, id: string, agentId: string) {
    await this.request("/v1/connections/" + idSchema.parse(id) + "/revoke",true,{ body: { owner, agentId } });
  }
  private async directory() {
    const result = z.object({ managedKinds: z.array(z.enum(["remote","mail"])).optional(), connections: z.array(entrySchema).max(1000) }).safeParse(await this.request("/v1/connections"));
    if (!result.success || new Set(result.data.connections.map(c => c.id)).size !== result.data.connections.length)
      throw new RouterError("connector_service_unavailable", 502);
    return result.data;
  }
  private async entries() {
    return (await this.directory()).connections;
  }
  /** `includeConsent` returns the consent link (refusing a foreign one); `pendingConsent` adds it only while pending, dropping a foreign one. */
  private state(raw: unknown, includeConsent = false, pendingConsent = false, remote?: z.infer<typeof remoteView>): AccountState {
    const parsed = z.record(z.string(), z.unknown()).safeParse(raw);
    if (!parsed.success) throw new RouterError("connector_service_unavailable", 502);
    const account = parsed.data, status = account.status;
    const connected = status === "connected";
    const state: AccountState["state"] = connected ? "connected"
      : ["authorization_required", "authorization_pending", "expired", "disconnected"].includes(String(status)) ? status as AccountState["state"]
      : typeof status === "string" && /configuration|client.*required|redirect.*required|account_management_unavailable/.test(status) ? "needs_setup" : "needs_attention";
    const result: AccountState = { state, verification: connected ? account.verification === "oauth" ? "oauth" : "provider" : "none",
      scopes: z.array(z.string().max(256)).max(100).safeParse(account.scopes).data ?? [] };
    const reason = z.string().regex(/^[a-z0-9_]{1,64}$/).safeParse(account.reason);
    if (reason.success && state !== "connected") result.reason = reason.data;
    if (connected) {
      const email = z.email().max(254).safeParse(account.accountEmail);
      const display = z.string().min(1).max(200).safeParse(account.accountName);
      if (email.success || display.success) result.account = { ...(email.success ? { email: email.data } : {}),
        ...(display.success ? { name: display.data.replace(/[\x00-\x1f\x7f]/g, "") } : {}) };
    }
    if (pendingConsent && !includeConsent && state === "authorization_pending") {
      // A reloaded page shows the same consent link (Feishu QR) again; a link outside the allow-list is left out.
      try { return this.state(raw, true); } catch { return result; }
    }
    if (includeConsent) {
      const rawUrl = account.authorizationUrl ?? account.verificationUrl;
      if (typeof rawUrl === "string") {
        try {
          const url = new URL(rawUrl);
          if (rawUrl.length > 16_384 || /[\x00-\x20\x7f]/.test(rawUrl) || url.username || url.password || (remote ? url.protocol !== "https:" || ![remote.endpoint, remote.authorizationOrigin].some(v => v && new URL(v).origin === url.origin)
              : !this.origins.has(url.origin))) throw new Error();
          result.authorizationUrl = url.href;
        } catch { throw new RouterError("connector_consent_url_refused", 502); }
      }
      if (typeof account.expiresAt === "string" && Number.isFinite(Date.parse(account.expiresAt))) result.expiresAt = account.expiresAt;
    }
    return result;
  }
  async list(owner: string) {
    if (!this.configured) return { configured: false, data: [] };
    const { connections, managedKinds } = await this.directory();
    return { configured: true, ...(managedKinds && { managedKinds }), data: connections.filter(entry => entry.owner === owner)
      .map(entry => ({ id: entry.id, kind: entry.kind, label: entry.label,
        ...(entry.managed && { managed: true }),
        ...(entry.kind === "remote" && entry.remote && { remote: entry.remote }),
        ...(entry.kind === "mail" && { mailbox: mailboxView.safeParse(entry.account.mailbox).data }), ...(entry.usage === "owner_private" ? { usage: "owner_private" as const } : {}),
        ...this.state(entry.account, false, true) })) };
  }
  /** Connection IDs and declared usage, for admission policy. Service-wide; never returned to a browser. */
  async usage() { return (await this.entries()).map(({ id, usage }) => ({ id, usage })); }
  /** Hand over an app Mau already holds to this owner's Feishu connection; the secret goes only to the connector service. */
  async provideApplication(owner: string, id: string, application: FeishuApplication) {
    if (!idSchema.safeParse(id).success) throw new RouterError("connector_account_not_found", 404);
    const entry = (await this.entries()).find(entry => entry.id === id && entry.owner === owner);
    if (!entry) throw new RouterError("connector_account_not_found", 404);
    if (entry.kind !== "feishu") throw new RouterError("connector_application_not_supported", 409);
    return this.state(await this.request(`/v1/connections/${id}/application`, true, { body: application }));
  }
  /** Service tokens are service-wide: authenticate and recheck upstream ownership before every account request. */
  private async owned(owner: string, id: string) {
    if (!idSchema.safeParse(id).success) throw new RouterError("connector_account_not_found", 404);
    const entry = (await this.entries()).find(entry => entry.id === id && entry.owner === owner);
    if (!entry) throw new RouterError("connector_account_not_found", 404);
    return entry;
  }
  private async policyRequest(path: string, options: { body?: unknown; method?: "PUT"; mutation?: boolean } = {}) {
    const raw = await this.request(path, options.mutation ?? false, { ...options, status: (status, body) => ({ refused: errorCode(body), status }) });
    const refusal = z.object({ refused: z.string(), status: z.number() }).strict().safeParse(raw);
    // Definite refusals (unknown operation, missing connection) keep their code; nothing else of the body is passed on.
    if (refusal.success) throw new RouterError(refusal.data.refused, [400, 404].includes(refusal.data.status) ? refusal.data.status : 409);
    const parsed = policySchema.safeParse(raw);
    if (!parsed.success) throw new RouterError("connector_service_unavailable", 502);
    return parsed.data;
  }
  private publicPolicy(policy: z.infer<typeof policySchema>) {
    return { groups: policy.groups.map(group => ({ ...group, operations: group.operations.map(publicOperation) })),
      ...(policy.background ? { background: policy.background.map(publicOperation) } : {}) };
  }
  /** The owner's allow/ask/deny settings for each operation of one of their connections. */
  async policy(owner: string, id: string) {
    await this.owned(owner, id);
    return this.publicPolicy(await this.policyRequest(`/v1/connections/${id}/policy`));
  }
  async setPolicy(owner: string, id: string, input: z.infer<typeof policySettingsSchema>) {
    await this.owned(owner, id);
    return this.publicPolicy(await this.policyRequest(`/v1/connections/${id}/policy`, { method: "PUT", mutation: true, body: { settings: input.settings } }));
  }
  async resetPolicy(owner: string, id: string) {
    await this.owned(owner, id);
    return this.publicPolicy(await this.policyRequest(`/v1/connections/${id}/policy/reset`, { mutation: true }));
  }
  private async accessRequest(id: string, body?: unknown) {
    const raw = await this.request(`/v1/connections/${id}/access`, body !== undefined,
      { ...(body !== undefined ? { body, method: "PUT" as const } : {}), status: (status, refused) => ({ refused: errorCode(refused), status }) });
    const refusal = z.object({ refused: z.string(), status: z.number() }).strict().safeParse(raw);
    if (refusal.success) throw new RouterError(refusal.data.refused, [400, 404].includes(refusal.data.status) ? refusal.data.status : 409);
    const parsed = siteAccessSchema.safeParse(raw);
    if (!parsed.success) throw new RouterError("connector_service_unavailable", 502);
    return parsed.data;
  }
  async siteAccess(owner: string, id: string) {
    await this.owned(owner, id);
    return this.accessRequest(id);
  }
  async setSiteAccess(owner: string, id: string, input: z.infer<typeof siteAccessInputSchema>) {
    await this.owned(owner, id);
    return this.accessRequest(id, "remove" in input ? { remove: { site: input.remove } } : input);
  }
  /** The owner's answer on a site card: allowed always, or with `task` for that conversation only. */
  async allowSite(owner: string, id: string, site: string, task?: string) {
    await this.owned(owner, id);
    await this.accessRequest(id, { allow: { site: siteSchema.parse(site), ...(task ? { task } : {}) } });
  }
  async action(owner: string, id: string, action: "check" | "connect" | "complete" | "disconnect", input: z.infer<typeof connectInputSchema> = {}) {
    const entry = await this.owned(owner, id);
    if (action === "check") return this.state(entry.account);
    if (action === "connect" && input.operations) {
      // Adding operations to an authorization: the scopes come from the connector's own view, only for grantable operations.
      const policy = await this.policyRequest(`/v1/connections/${id}/policy`);
      const operations = [...policy.groups.flatMap(group => group.operations), ...(policy.background ?? [])];
      const scopes = input.operations.map(operation => {
        const found = operations.find(candidate => candidate.id === operation);
        if (!found || found.available || found.unavailableReason !== "scope_required" || !found.grantable || !found.grantScope)
          throw new RouterError("connector_operation_not_grantable", 409);
        return found.grantScope;
      });
      return this.state(await this.request(`/v1/connections/${id}/connect`, true, { body: { scopes: [...new Set(scopes)] } }), true);
    }
    // Do not invalidate a working account just because Connect was clicked twice.
    if (action === "connect" && this.state(entry.account).state === "connected") return this.state(entry.account);
    // Device-flow consent (Feishu) is finished by `complete`; while it waits, the same consent link is returned.
    if (action === "complete" && entry.kind !== "feishu") throw new RouterError("connector_action_not_supported", 409);
    const result = this.state(await this.request(`/v1/connections/${id}/${action}`, true), action === "connect" || action === "complete",false,
      entry.kind === "remote" ? entry.remote : undefined);
    if (action === "disconnect" && entry.managed && result.state === "disconnected") result.removed = true;
    return result;
  }
}
