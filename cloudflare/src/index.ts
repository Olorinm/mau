import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { eventEnvelope, idleWindow, traffic, maySleep, schedule, needsStart, supported } from "./demand.mjs";
import { ping, ack, Fragments, decodeFrame } from "./feishu-socket.mjs";
import { accessBatchDue, accessBatchKey, accessRecord, accessRecorded, backupDueFor, recordAccess } from "./policy.mjs";

import { POINTER, parseHead, prepareReplica, temporaryKey, type ReplicaOwner } from "./replica-owner.js";

declare global { namespace Cloudflare { interface GlobalProps { mainModule: typeof import("./index.js"); } } }

interface Env {
  STATE_REPLICA: R2Bucket;
  STATE_LEASE_REPAIR?: string;
  MAU: DurableObjectNamespace<Mau>;
  ACCESS_LOGS: R2Bucket;
  /** "true" runs Mau. Any other value stops it and keeps it stopped, for a migration or a restore. */
  RUN: string;
  IDLE_MINUTES?: string;
  FEISHU_APP_ID?: string;
  FEISHU_CREDENTIALS_FILE?: string;
  FEISHU_ENCRYPT_KEY?: string;
  FEISHU_VERIFICATION_TOKEN?: string;
  /** Any text. The container reads its configuration at start; changing this restarts it. */
  CONFIG_REVISION?: string;
  /** Where the object, and with it the container, is first placed. */
  LOCATION_HINT?: DurableObjectLocationHint;
  /** UTC hour (0-23) from which the daily encrypted backup is made. Without it there is none. */
  BACKUP_HOUR_UTC?: string;
  BACKUP_POLICY?: "daily" | "rolling";
  R2_ENDPOINT: string;
  CONFIG_BUCKET: string;
  STATE_BUCKET: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
}

const CONTROL_HOST = "state-control.internal";

/** Only the container's outbound binding carries a boot identity. No public route dispatches here. */
export class StateControl extends WorkerEntrypoint<Env, { boot: string }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== CONTROL_HOST) return new Response(null, { status: 403 });
    return this.env.MAU.getByName("mau").replicaControl(this.ctx.props.boot, request.method, url.pathname);
  }
}

const PORT = 8790;
const MINUTE = 60_000;
// The minute alarm keeps the current placement alive. Bound the lifetime of an abandoned placement.
const INACTIVITY_MS = 5 * MINUTE;
// Memory and disk are billed as set here, CPU only while used: a whole core costs nothing idle and shortens every start.
const INSTANCE = { vcpu: 1, memoryMib: 768, diskMb: 4000 };
const BACKUP = ["python3", "node_modules/@olorinm/agent-environment/cloudflare/backup/scripts/server-backup.py", "/config/backup.json"];

const log = (event: string, fields: Record<string, unknown> = {}, failed = false) =>
  (failed ? console.error : console.log)(JSON.stringify({ event, ...fields }));
const unavailable = () => Response.json({ error: "unavailable" }, { status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" } });

export default {
  fetch(request, env) {
    return env.MAU.getByName("mau", env.LOCATION_HINT ? { locationHint: env.LOCATION_HINT } : {}).fetch(request);
  },
} satisfies ExportedHandler<Env>;

/**
 * The one instance of Mau: its container, every request to it, and the upkeep around it. The container's disk is
 * empty at each start; `container/start.sh` restores Mau's state from the state bucket and keeps copying it back.
 */
export class Mau extends DurableObject<Env> {
  private reconciling?: Promise<void>;
  private accessFailureLoggedAt = 0;
  private retrySoon = false;
  // Demand is a persisted deadline, independent of the lifetime of this Durable Object.
  // Retain the existing Feishu subscription. Only this object holds an outbound
  // socket while the application sleeps. An encrypted HTTP callback is the other mode.
  private receiver?: WebSocket;
  private receiverStep = "init";
  private upkeepStep = "init";
  private service = 0;
  private lastFrame = 0;
  private connectedAt = 0;
  private lastPing = 0;
  private fragments = new Fragments();
  private async connection() {
    const app = this.env.FEISHU_APP_ID, path = this.env.FEISHU_CREDENTIALS_FILE;
    if (!path || !app || this.env.RUN!=="true") return;
    if (this.receiver && Date.now()-this.lastFrame>170000) {
      try { this.receiver.close(); } catch {}
      this.receiver=undefined;
    }
    if (!this.receiver) {
      if (!/^files\/[a-zA-Z0-9._@:/-]+\/credentials\.json$/.test(path) || path.includes(".."))
        throw Error("bad_credential_path");
      this.receiverStep=`storage`;
      const bucket=this.env.STATE_REPLICA;
      const marker=await bucket.get(POINTER);
      if (!marker) throw Error("missing_replica");
      const file=parseHead(await marker.text()).prefix+path;
      this.receiverStep=`credentials`;
      const credentials=await (await bucket.get(file))?.json<{appId:string;appSecretFile:string;domain:string}>();
      if (credentials?.appId!==app || credentials.domain!=="feishu" || credentials.appSecretFile!=="app-secret")
        throw Error("wrong_feishu_application");
      this.receiverStep=`credentials-file`;
      const secret=(await (await bucket.get(file.replace(/credentials\.json$/,"app-secret")))?.text())?.trim();
      if (!secret) throw Error("missing_feishu_configuration");
      this.receiverStep=`endpoint`;
      const endpoint=await fetch("https://open.feishu.cn/callback/ws/endpoint",{
        method:"POST",headers:{"Content-Type":"application/json",locale:"zh"},redirect:"manual",
        body:JSON.stringify({AppID:app,AppSecret:secret}),signal:AbortSignal.timeout(12000)});
      this.receiverStep=`endpoint-${endpoint.status}`;
      const result=await endpoint.json<{code:number;data?:{URL:string}}>();
      if (result.code!==0 || !result.data?.URL) throw Error("socket_bootstrap_failed");
      this.receiverStep=`target`;
      const target=new URL(result.data.URL);
      if(target.protocol!=="wss:" || !target.hostname.endsWith(".feishu.cn") || target.username || target.password)
        throw Error("invalid_socket_host");
      const service=Number(target.searchParams.get("service_id"));
      if (!Number.isSafeInteger(service) || service<=0) throw Error("bad_socket_service");
      target.protocol="https:";
      this.receiverStep=`upgrade`;
      // An AbortSignal.timeout would also abort the upgraded WebSocket after the handshake.
      const abort = new AbortController();
      const limit = setTimeout(() => abort.abort(),12000);
      const response=await fetch(target.toString(),{headers:{Upgrade:"websocket"},redirect:"manual",signal:abort.signal})
        .finally(()=>clearTimeout(limit));
      this.receiverStep=`upgrade-${response.status}`;
      const socket=response.webSocket;
      if (!socket) throw Error("socket_connect_failed");
      this.receiver=socket;
      this.connectedAt=Date.now();this.lastFrame=this.connectedAt;this.lastPing=0;this.service=service;
      const closed=()=>{
        if(this.receiver!==socket)return;
        this.receiverStep="closed";this.receiver=undefined;
        this.ctx.waitUntil(this.soon(Date.now()+5000));
      };
      socket.binaryType="arraybuffer";
      socket.addEventListener("close",closed);
      socket.addEventListener("error",closed);
      socket.addEventListener("message",event=>{
        if (socket!==this.receiver) return;
        this.lastFrame=Date.now();
        this.ctx.waitUntil(this.receiveFrame(socket,event.data,app).catch(()=>log("feishu_frame_failed",{},true)));
      });
      this.receiverStep=`accept`;
      socket.accept();
      this.receiverStep=`connected`;
      log("mau_receiver_connected",{});
    }
    if (Date.now()-this.lastPing>=45000) {
      this.receiver.send(ping(this.service));
      this.lastPing=Date.now();
    }
  }
  private async receiveFrame(socket:WebSocket, data:ArrayBuffer|string, app:string) {
    if (typeof data==="string") return;
    const frame=decodeFrame(data);
    if (frame.method!==1 || frame.headers.type!=="event") return;
    const at=Date.now();
    try {
      const body=this.fragments.merge(frame);
      if (!body) return;
      const h=body.header;
      if (h?.app_id!==app || !/^[a-zA-Z0-9_-]{1,128}$/.test(h?.event_id??"")) throw Error("wrong_application");
      if (supported.has(h.event_type) && body.event && body.event.sender?.sender_type!=="app") {
        const response=await this.persist({id:h.event_id,payload:JSON.stringify({app,type:h.event_type,event:body.event})});
        if (!response.ok) throw Error("queue_full");
      }
      socket.send(ack(frame,true,Date.now()-at));
    } catch { socket.send(ack(frame,false,Date.now()-at)); throw Error("event_rejected"); }
  }
  private inFlight = 0;
  private stopping?: Promise<void>;
  private starting?: Promise<boolean>;
  private get rolling() { return this.env.BACKUP_POLICY === "rolling"; }
  private async dailyDue() {
    return !this.rolling && backupDueFor(this.env.BACKUP_HOUR_UTC, await this.ctx.storage.get<string>("backupDay"));
  }
  private get idle() { return idleWindow(this.env.IDLE_MINUTES); }
  private async value(key: string) { return await this.ctx.storage.get<number>(key) ?? 0; }
  private queued() {
    return !!this.ctx.storage.sql.exec("SELECT 1 FROM events WHERE payload IS NOT NULL LIMIT 1").toArray().length;
  }
  private async soon(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (!current || current > at) await this.ctx.storage.setAlarm(at);
  }
  private async demand(change: boolean) {
    const now = Date.now();
    await this.ctx.storage.put({ until: now + this.idle, ...(change ? { changed: now } : {}) });
    await this.soon(now + MINUTE);
  }
  private async enqueue(request: Request) {
    if (!this.idle || this.env.RUN !== "true") return unavailable();
    let item;
    try { item = await eventEnvelope(request,this.env); }
    catch { return new Response(null,{status:403}); }
    if ("challenge" in item) return Response.json({challenge:item.challenge});
    return this.persist(item);
  }
  private async persist(item:{id:string;payload:string}) {
    const now = Date.now(), sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM events WHERE payload IS NULL AND seen < ?",now-7*86400000);
    if (sql.exec("SELECT 1 FROM events WHERE id=?",item.id).toArray().length) return Response.json({});
    if (sql.exec("SELECT count(*) AS n FROM events WHERE payload IS NOT NULL").one().n as number >= 500)
      return unavailable();
    // Set the alarm before acknowledging a delivery. The queue survives a cold start.
    await this.soon(now+100);
    sql.exec("INSERT OR IGNORE INTO events(id,seen,payload) VALUES(?,?,?)",item.id,now,item.payload);
    await this.demand(true);
    return Response.json({});
  }
  private async internal(path: string, body?: string) {
    const key = await this.ctx.storage.get<string>("control");
    if (!key) throw Error("control_unavailable");
    return this.container.getTcpPort(8791).fetch("http://mau"+path,{
      method:body ? "POST" : "GET", headers: { Authorization:"Bearer "+key, "Content-Type":"application/json" },
      body, signal: AbortSignal.timeout(15000)
    });
  }
  private async drain() {
    const sql = this.ctx.storage.sql;
    for (const row of sql.exec<{id:string;payload:string}>("SELECT id,payload FROM events WHERE payload IS NOT NULL ORDER BY seen,rowid LIMIT 10").toArray()) {
      const result = await this.internal("/event",row.payload);
      if (!result.ok) throw Error("event_delivery_pending");
      await this.demand(true);
      sql.exec("UPDATE events SET payload=NULL WHERE id=?",row.id);
    }
  }
  private async ready() {
    if (this.stopping) await this.stopping;
    return this.starting ??= this.waitForServer().finally(() => { this.starting=undefined; });
  }
  private async waitForServer() {
    const end = Date.now()+75000;
    while (Date.now()<end) {
      if (!this.container.running) await this.reconcile();
      if (this.container.running) {
        const check = await this.container.getTcpPort(PORT).fetch("http://mau/health/live",{signal:AbortSignal.timeout(3000)}).catch(()=>null);
        if (check?.ok) {
          await this.ctx.storage.put("served",true);
          return true;
        }
      }
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    return false;
  }
  private async onRequest(request: Request) {
    const type = traffic(request);
    if (type==="event") return this.enqueue(request);
    if (!this.idle) {
      const response = await this.forward(request);
      if (type === "health" && this.rolling && response.ok && Date.now() - await this.value("backupChecked") < 30 * 3600000)
        response.headers.set("X-Mau-Backup", "unchanged");
      return response;
    }
    if (this.env.RUN!=="true") return unavailable();
    if (type==="health") {
      const sleeping = !this.container.running;
      if (this.env.FEISHU_CREDENTIALS_FILE && !this.receiver) await this.soon(Date.now()+2000);
      const due = await this.value("next");
      const clean = this.rolling && (await this.value("archived")) >= (await this.value("changed"));
      if (sleeping && (this.queued() || due && due<Date.now()-MINUTE || await this.value("until")>Date.now())) return unavailable();
      if (!sleeping) {
        const check=await this.forward(request);
        if (!check.ok) return check;
      }
      const receiver=this.env.FEISHU_CREDENTIALS_FILE ? Boolean(this.receiver) : undefined;
      return Response.json({status:receiver===false?"degraded":"ok",sleeping,receiver,
        ...(receiver!==undefined?{connection:this.receiverStep, stable:!!receiver && this.lastFrame>this.connectedAt+45000}: {})},
        {status:receiver===false?503:200,headers:{"Cache-Control":"no-store",
        "X-Mau-Backup":clean && await this.value("archived") ? "unchanged" : "pending"}});
    }
    if (type==="passive") return this.container.running && !this.stopping ? this.forward(request) : unavailable();
    // Only requests admitted by the deployment's Access policy (or an authenticated
    // API client at the edge) can wake it. Never replay a POST after forwarding it.
    if (!request.headers.get("Cf-Access-Jwt-Assertion")) return new Response(null,{status:403});
    await this.demand(type==="change");
    if (!await this.ready()) return unavailable();
    return this.forward(request);
  }

  private async upkeep() {
    if (this.env.RUN!=="true") { await this.reconcile(); return; }
    // On the first transition from a resident deployment, inspect existing jobs
    // before sleeping. A brand new empty deployment can wait for its first request.
    if (await this.ctx.storage.get("next") === undefined && await this.ctx.storage.get("served") &&
        (!this.container.running || !await this.ctx.storage.get("control")))
      await this.demand(false);
    const due = await this.value("next");
    if (due && due<=Date.now()) {
      await this.demand(true);
      await this.ctx.storage.put("next",0);
    }
    // A scheduled daily archive has its own wake-up. It is independent of user activity.
    if (!this.container.running && await this.dailyDue() && Date.now() >= await this.value("backupRetryAt"))
      await this.demand(false);
    if (!this.container.running && !needsStart(Date.now(),due,await this.value("until"),this.queued())) return;
    await this.reconcile();
    if (!this.container.running) return;
    if (this.queued()) await this.drain();
    this.upkeepStep="activity";
    const status = await this.internal("/activity");
    if (!status.ok) throw Error("activity_unavailable");
    const activity = await status.json<{busy:boolean;next:number;revision:string}>();
    if (!Number.isSafeInteger(activity.next) || activity.next<0 || typeof activity.revision!=="string")
      throw Error("invalid_activity");
    await this.ctx.storage.put("next",activity.next);
    if (activity.revision !== await this.ctx.storage.get("revision")) {
      await this.ctx.storage.put({revision:activity.revision,changed:Date.now()});
    }
    this.upkeepStep=activity.busy?"busy":"idle";
    if (await this.dailyDue()) await this.backup();
    if (activity.busy) { await this.demand(false); return; }
    const idle = maySleep(Date.now(),await this.value("until"),this.inFlight,this.queued(),activity);
    const changed = await this.value("changed");
    if (this.rolling && this.env.BACKUP_HOUR_UTC && changed>await this.value("archived") &&
        (idle || backupDueFor(this.env.BACKUP_HOUR_UTC,await this.ctx.storage.get<string>("rollingDay")))) {
      if (Date.now()<await this.value("backupRetryAt")) return;
      this.upkeepStep="archive";
      await this.rollingBackup(changed);
    }
    if (!idle || this.inFlight || this.queued() || await this.value("until")>Date.now()) return;
    // An export can take time. Recheck the app and the request lease before signalling it.
    const final = await this.internal("/activity");
    if (!final.ok) return;
    const fresh = await final.json<typeof activity>();
    if (fresh.revision!==activity.revision || fresh.next!==activity.next ||
        !maySleep(Date.now(),await this.value("until"),this.inFlight,this.queued(),fresh)) return;
    this.stopping = this.stop().finally(()=>{this.stopping=undefined;});
    await this.stopping;
  }
  private async rollingBackup(changed:number) {
    await this.ctx.storage.put("backupRetryAt",Date.now()+5*MINUTE);
    const previous=await this.ctx.storage.get<string>("backupDigest") ?? "";
    const proc=await this.container.exec([...BACKUP,"--rolling",previous],{cwd:"/app",signal:AbortSignal.timeout(180000)});
    const result=await proc.output();
    if (result.exitCode!==0) throw Error("backup_failed");
    const info=JSON.parse(new TextDecoder().decode(result.stdout));
    if (!/^[a-f0-9]{64}$/.test(info.digest) || !["backup_success","backup_unchanged"].includes(info.event))
      throw Error("backup_incomplete");
    await this.ctx.storage.put({archived:changed,backupRetryAt:0,backupDigest:info.digest,backupChecked:Date.now(),rollingDay:new Date().toISOString().slice(0,10)});
    log(info.event,{bytes:info.encryptedBytes});
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS access (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, record TEXT NOT NULL)");
    if (this.idle) ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, seen INTEGER NOT NULL, payload TEXT)");
    // Reconcile after eviction without treating construction as user demand.
    ctx.blockConcurrencyWhile(async () => {
      if (ctx.container?.running) await ctx.container.setInactivityTimeout(INACTIVITY_MS);
      await ctx.storage.setAlarm(Date.now());
    });
  }

  private get container() {
    if (!this.ctx.container) throw new Error("container_not_configured");
    return this.ctx.container;
  }

  async fetch(request: Request): Promise<Response> {
    const startedAt = Date.now();
    this.inFlight++;
    let response: Response;
    try { response = await this.onRequest(request); }
    finally { this.inFlight--; }
    // The record is kept when it can be. A full or failing store must not turn an answered request into an error.
    if (accessRecorded(request)) try {
      recordAccess((query: string, ...bindings: unknown[]) => this.ctx.storage.sql.exec(query, ...bindings), startedAt, accessRecord(request, response.status, startedAt));
    } catch (error) {
      if (startedAt - this.accessFailureLoggedAt >= MINUTE) { this.accessFailureLoggedAt = startedAt; log("mau_access_record_failed", { error: String(error) }, true); }
    }
    if (this.idle && accessRecorded(request) && !this.container.running) await this.soon(Date.now()+10*MINUTE);
    return response;
  }

  private async forward(request: Request): Promise<Response> {
    if (!this.container.running) {
      if (!this.idle) this.ctx.waitUntil(this.reconcile().catch((error) => log("mau_reconcile_failed", { error: String(error) }, true)));
      return unavailable();
    }
    const url = new URL(request.url);
    url.protocol = "http:";
    const forwarded = new Request(url, request);
    // Mau reads the client address from this header only; a value the client sent is replaced.
    forwarded.headers.set("X-Forwarded-For", request.headers.get("CF-Connecting-IP") ?? "");
    let response: Response;
    // The port refuses connections while the container restores its state.
    try { response = await this.container.getTcpPort(PORT).fetch(forwarded); } catch { return unavailable(); }
    if (response.webSocket) return response;
    const secured = new Response(response.body, response);
    secured.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    secured.headers.set("X-Content-Type-Options", "nosniff");
    secured.headers.set("Referrer-Policy", "no-referrer");
    return secured;
  }

  async alarm() {
    const steps: Array<[string, () => Promise<void>]> = [
      ["receiver", async () => {
        if (this.idle && this.env.FEISHU_CREDENTIALS_FILE) {
          try { await this.connection(); } catch { throw Error("receiver_unavailable"); }
        }
      }],
      ["reconcile", () => this.idle ? this.upkeep() : this.reconcile()],
      ["served", () => this.noteServed()],
      ["access", () => this.writeAccessBatch()],
      ["backup", () => this.idle ? Promise.resolve() : this.backup()],
    ];
    for (const [step, run] of steps) {
      try { await run(); } catch (error) { log("mau_upkeep_failed", { step, error: String(error) }, true); }
    }
    if (!this.idle) {
      if (await this.ctx.storage.get("next") !== undefined) await this.ctx.storage.delete("next");
      if (await this.ctx.storage.get("control")) await this.ctx.storage.delete("control");
      await this.ctx.storage.setAlarm(Date.now() + (this.retrySoon ? 5_000 : MINUTE));
      return;
    }
    const enabled=this.env.RUN==="true";
    const flush=this.ctx.storage.sql.exec("SELECT 1 FROM access LIMIT 1").toArray().length>0;
    const at=schedule(Date.now(),enabled ? await this.value("next"):0,enabled ? await this.value("until"):0,
      enabled && this.queued(),this.container.running,flush,enabled && this.retrySoon);
    if (at!==null) await this.soon(at);
    if (enabled && !this.rolling && this.env.BACKUP_HOUR_UTC) {
      const hour = Number(this.env.BACKUP_HOUR_UTC);
      if (Number.isInteger(hour) && hour >= 0 && hour < 24) {
        const now = Date.now(), next = new Date(now);
        next.setUTCHours(hour, 0, 0, 0);
        if (await this.dailyDue()) await this.soon(Math.max(now + MINUTE, await this.value("backupRetryAt")));
        else await this.soon(next.getTime() + (next.getTime() <= now ? 86400000 : 0));
      }
    }
    if (enabled && this.env.FEISHU_CREDENTIALS_FILE) await this.soon(Date.now()+(this.receiver?MINUTE:10000));
  }

  /** Brings the container to what this deployment asks for: stopped, or running the deployed image. One run at a time. */
  private reconcile(): Promise<void> {
    return this.reconciling ??= this.converge().finally(() => { this.reconciling = undefined; });
  }

  private async converge() {
    const container = this.container;
    const image = this.env.RUN === "true" ? container.images.mau : undefined;
    if (this.env.RUN === "true" && !image) throw new Error("image_not_configured");
    // What the running container was started from: its image, its size and the configuration revision.
    const wanted = image && JSON.stringify([image, INSTANCE, this.env.CONFIG_REVISION ?? "",
      ...(this.idle ? [this.idle,this.env.FEISHU_APP_ID??""] : [])]);
    if (container.running && await this.ctx.storage.get<string>("started") !== wanted) await this.stop();
    if (!image) return;
    if (this.idle && !container.running && !needsStart(Date.now(),await this.value("next"),await this.value("until"),this.queued())) {
      this.retrySoon=false;
      return;
    }
    if (container.running) { await container.setInactivityTimeout(INACTIVITY_MS); return; }
    const boot = await this.ctx.blockConcurrencyWhile(async () => {
      const owner = await this.ctx.storage.get<ReplicaOwner>("replicaOwner") ?? {};
      const marker = await this.env.STATE_REPLICA.get(POINTER);
      const head = marker ? parseHead(await marker.text()) : undefined;
      if (owner.active && !head) throw new Error("replica_head_missing");
      const boot = prepareReplica(owner, head, crypto.randomUUID(), Date.now());
      await this.ctx.storage.put("replicaOwner", owner);
      return boot;
    });
    this.retrySoon = !boot;
    if (!boot) return;
    await container.interceptOutboundHttp(CONTROL_HOST, this.ctx.exports.StateControl({ props: { boot: boot.id } }));
    const control = crypto.randomUUID();
    if (this.idle) {
      if (this.env.FEISHU_APP_ID && !this.env.FEISHU_CREDENTIALS_FILE && (!this.env.FEISHU_ENCRYPT_KEY || !this.env.FEISHU_VERIFICATION_TOKEN)) throw Error("feishu_secrets_required");
      await this.ctx.storage.put("control",control);
    }
    container.start({
      image, enableInternet: true, instance: INSTANCE,
      env: {
        ...(this.idle ? {MAU_DEMAND_TOKEN:control, MAU_FEISHU_WEBHOOK_APP:this.env.FEISHU_APP_ID??""} : {}),
        R2_ENDPOINT: this.env.R2_ENDPOINT, CONFIG_BUCKET: this.env.CONFIG_BUCKET, STATE_BUCKET: this.env.STATE_BUCKET,
        STATE_CONTROL: "http://" + CONTROL_HOST, STATE_SOURCE: boot.source, STATE_PREFIX: boot.target,
        ...(this.env.STATE_LEASE_REPAIR ? { STATE_LEASE_REPAIR: this.env.STATE_LEASE_REPAIR } : {}),
        STATE_EXPECTED: await this.ctx.storage.get<boolean>("served") ? "1" : "0",
      },
    });
    await container.setInactivityTimeout(INACTIVITY_MS);
    await this.ctx.storage.put("started", wanted);
    log("mau_container_started", { image });
    // A container that exits is looked at again within seconds, not at the next minute.
    const exited = (error?: unknown) => { log("mau_container_exited", error === undefined ? {} : { error: String(error) }, error !== undefined); return this.ctx.storage.setAlarm(Date.now() + 5000); };
    this.ctx.waitUntil(container.monitor().then(() => exited(), exited));
  }

  /**
   * Asks the container to stop and waits for it: Mau has 30 seconds to finish, then its state is copied a last time.
   * A container still running after three minutes is destroyed.
   */
  private async stop() {
    const container = this.container;
    container.signal(15);
    const exited = container.monitor().then(() => true, () => true);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const overdue = new Promise<false>((resolve) => {timer=setTimeout(() => resolve(false), 3 * MINUTE);});
    if (!await Promise.race([exited, overdue]).finally(()=>clearTimeout(timer))) {
      log("mau_container_stop_overdue", {}, true);
      await container.destroy();
    }
    log("mau_container_stopped");
  }

  /** RPC for the per-boot outbound binding. Serialize pointer changes with preparation of a replacement. */
  async replicaControl(id: string, method: string, path: string): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const owner = await this.ctx.storage.get<ReplicaOwner>("replicaOwner") ?? {};
      const pending = owner.pending?.id === id ? owner.pending : undefined;
      const active = owner.active?.id === id && !owner.released ? owner.active : undefined;
      const denied = () => new Response(null, { status: 409 });
      if (!pending && !active) return denied();
      if (method === "GET" && path === "/status") return active && owner.drainSince === undefined ? new Response("active") : denied();
      if (method === "POST" && path === "/publish") {
        if (!pending) return active && owner.drainSince === undefined ? new Response("active") : denied();
        const head = { prefix: pending.target, id };
        await this.env.STATE_REPLICA.put(POINTER, JSON.stringify(head), { httpMetadata: { contentType: "application/json" } });
        await this.ctx.storage.put("replicaOwner", { active: head } satisfies ReplicaOwner);
        log("mau_replica_published", { prefix: head.prefix });
        return new Response("active");
      }
      if (method === "POST" && path === "/released" && active) {
        owner.released = true;
        await this.ctx.storage.put("replicaOwner", owner);
        return new Response("released");
      }
      if (method !== "GET") return denied();
      let bucket = this.env.STATE_BUCKET, prefix: string, write = false;
      if (path === "/credentials/config" && pending) { bucket = this.env.CONFIG_BUCKET; prefix = ""; }
      else if (path === "/credentials/restore" && pending) { prefix = pending.source; }
      else if (path === "/credentials/state" && (active || (pending && pending.target !== pending.source))) {
        prefix = active?.prefix ?? pending!.target; write = true;
      } else return denied();
      return Response.json(await temporaryKey(this.env, bucket, prefix, write, Date.now()), { headers: { "Cache-Control": "no-store" } });
    });
  }

  /** Once Mau has answered here, a start that finds no state to restore is refused instead of running empty. */
  private async noteServed() {
    if (!this.container.running || await this.ctx.storage.get<boolean>("served")) return;
    const response = await this.container.getTcpPort(PORT).fetch("http://mau/health/live").catch(() => undefined);
    if (response?.ok) await this.ctx.storage.put("served", true);
  }

  private async writeAccessBatch() {
    const sql = this.ctx.storage.sql;
    const { waiting, oldest } = sql.exec<{ waiting: number; oldest: number | null }>("SELECT count(*) AS waiting, min(at) AS oldest FROM access").one();
    if (!accessBatchDue(waiting, oldest ?? 0)) return;
    const rows = sql.exec<{ id: number; record: string }>("SELECT id, record FROM access ORDER BY id LIMIT 5000").toArray();
    await this.env.ACCESS_LOGS.put(accessBatchKey(rows[0]!.id), rows.map((row) => row.record).join("\n") + "\n");
    sql.exec("DELETE FROM access WHERE id <= ?", rows.at(-1)!.id);
  }

  /** The daily encrypted archive of /state and /config, made inside the container. A failed one is tried again an hour later. */
  private async backup() {
    const key = this.rolling ? "rollingDay" : "backupDay";
    const day = backupDueFor(this.env.BACKUP_HOUR_UTC, await this.ctx.storage.get<string>(key));
    if (!day || !this.container.running || Date.now() < (await this.ctx.storage.get<number>("backupRetryAt") ?? 0)) return;
    if (this.rolling) return this.rollingBackup(Date.now());
    const { exitCode, stderr } = await (await this.container.exec(BACKUP, { cwd: "/app" })).output();
    if (exitCode !== 0) {
      await this.ctx.storage.put("backupRetryAt", Date.now() + 60 * MINUTE);
      throw new Error("backup_failed: " + new TextDecoder().decode(stderr).trim().slice(-200));
    }
    await this.ctx.storage.put("backupDay", day);
    log("mau_backup_complete", { day });
  }
}
