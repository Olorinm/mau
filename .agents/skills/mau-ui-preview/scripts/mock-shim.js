/*
 * Mau UI Preview — zero-dependency browser mock shim.
 * Intercepts same-origin `/_mau/*`, `/_agent-router/*`, and `/version.json` requests
 * plus WebSocket `/_agent-router/v1/web/socket` so the real built Mau web console
 * runs against arbitrary fabricated fixture JSON with zero impact on real data.
 * Also supports opaque-origin `about:srcdoc` iframes opened via `file://`.
 */
(function () {
  "use strict";

  var INIT = window.__MAU_PREVIEW_INIT__ || {};
  var RAW_DATA = window.__MAU_PREVIEW_DATA__ || {};
  var ROLE = INIT.role || "pane";

  function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  // ---- Safe storage & history shims for opaque-origin srcdoc / file:// ----
  function makeMemoryStorage() {
    var map = Object.create(null);
    return {
      get length() { return Object.keys(map).length; },
      key: function (i) { return Object.keys(map)[i] || null; },
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
      setItem: function (k, v) { map[String(k)] = String(v); },
      removeItem: function (k) { delete map[String(k)]; },
      clear: function () { map = Object.create(null); }
    };
  }

  function ensureStorage(name) {
    try {
      var s = window[name];
      var probe = "__mau_preview_probe__";
      s.setItem(probe, "1");
      s.removeItem(probe);
      return s;
    } catch (_) {
      var mem = makeMemoryStorage();
      try {
        Object.defineProperty(window, name, { configurable: true, value: mem });
      } catch (__) {}
      return mem;
    }
  }

  var ls = ensureStorage("localStorage");
  ensureStorage("sessionStorage");

  if (INIT.theme === "dark" || INIT.theme === "light" || INIT.theme === "system") {
    try {
      ls.setItem("mau.theme", INIT.theme);
      ls.setItem("theme", INIT.theme);
    } catch (_) {}
  }
  if (INIT.language) {
    try {
      ls.setItem("mau.language", INIT.language);
      ls.setItem("language", INIT.language);
    } catch (_) {}
  }

  if (window.location.protocol === "about:" || window.location.protocol === "file:") {
    ["replaceState", "pushState"].forEach(function (fn) {
      var orig = window.history && window.history[fn];
      if (!orig) return;
      try {
        window.history[fn] = function () {
          try { return orig.apply(this, arguments); } catch (_) {
            // Opaque srcdoc cannot replace the pathname. Keep the settings hash navigable.
            var target = arguments[2];
            if (typeof target === "string" && target.includes("#/settings")) location.hash = target.slice(target.indexOf("#/settings"));
            else if (typeof target === "string" && location.hash.startsWith("#/settings")) location.hash = "";
          }
        };
      } catch (_) {}
    });
  }

  // ---- In-memory cloned fixture state ----
  var state = clone(RAW_DATA);
  state.account = state.account || { owner: "owner", email: "preview@local" };
  state.me = state.me || {
    person: { id: "prs_owner", name: "你" },
    ownerId: state.account.owner || "owner",
    identities: [],
    limits: { features: { history: true, send: true, groups: true, redaction: true } }
  };
  state.agents = state.agents || [];
  state.partners = state.partners || [];
  state.apps = state.apps || [];
  state.connectorAccounts = state.connectorAccounts || [];
  state.managedKinds = state.managedKinds || ["mail", "remote"];
  state.connectorPolicies = state.connectorPolicies || {};
  state.appPages = state.appPages || {};
  state.appRecords = state.appRecords || {};
  state.environmentProfiles = state.environmentProfiles || [
    { id: "local", label: "本机环境", kernel: "claude", kernels: ["claude", "codex"] }
  ];
  state.chats = state.chats || [];
  state.chatMembers = state.chatMembers || {};
  state.events = state.events || {};
  state.inflight = state.inflight || {};
  state.turns = state.turns || {};
  state.runs = state.runs || {};
  state.sessions = state.sessions || {};
  state.instructions = state.instructions || {};
  state.memories = state.memories || {};
  state.memoryMutations = state.memoryMutations || {};
  state.modelSettings = state.modelSettings || {};
  state.nativeCommands = state.nativeCommands || {};
  state.checks = state.checks || {};
  state.rules = state.rules || [];
  state.ruleRuns = state.ruleRuns || {};
  state.preferences = state.preferences || {
    version: 1,
    data: {
      "updates.auto": true,
      "ui.fontSize": "standard",
      "ui.readingWidth": "standard",
      "session.autoRotate": "balanced",
      "threads.autoHideOwnerAfter": "24h",
      "threads.autoHideDelegatedAfter": "immediate",
      "partners.defaultPermissionMode": "default"
    }
  };

  var unhandled = [];
  var activeSockets = [];

  function nowIso() {
    return new Date().toISOString();
  }

  function findChat(chatId) {
    for (var i = 0; i < state.chats.length; i++) {
      if (state.chats[i].chatId === chatId) return state.chats[i];
    }
    return null;
  }

  function findAgent(agentId) {
    for (var i = 0; i < state.agents.length; i++) {
      if (state.agents[i].agent && state.agents[i].agent.id === agentId) return state.agents[i];
    }
    return null;
  }

  function ownerActor() {
    return { type: "person", id: state.me.person.id, name: state.me.person.name };
  }

  function chatSummary(chat) {
    var evs = state.events[chat.chatId] || [];
    var last = evs.length ? evs[evs.length - 1] : null;
    var lastSeq = evs.length ? evs[evs.length - 1].seq : (chat.lastSeq || 0);
    var lastEvent = chat.lastEvent || null;
    if (last && last.kind === "message") {
      lastEvent = {
        eventId: last.eventId,
        at: last.at,
        preview: String(last.text || "").replace(/\s+/g, " ").slice(0, 120),
        sender: last.sender
      };
    }
    return Object.assign({}, chat, {
      generation: chat.generation || 1,
      lastSeq: lastSeq,
      readSeq: chat.readSeq != null ? chat.readSeq : lastSeq,
      unread: chat.unread != null ? chat.unread : 0,
      lastEvent: lastEvent,
      activeTurns: chat.activeTurns || 0,
      pendingCards: evs.filter(function (e) { return e.kind === "card" && e.card && e.card.status === "pending"; }).length,
      updatedAt: (last && last.at) || chat.updatedAt || nowIso()
    });
  }

  function membersFor(chat) {
    if (state.chatMembers[chat.chatId]) return state.chatMembers[chat.chatId];
    var list = [ownerActor()];
    (chat.agentIds || []).forEach(function (aid) {
      var a = findAgent(aid);
      list.push({ type: "agent", id: aid, name: a ? a.agent.name : aid });
    });
    return list;
  }

  function pushWsEvent(eventName, data) {
    var frame = JSON.stringify({ type: "event", event: eventName, data: data });
    activeSockets.forEach(function (ws) {
      if (ws.readyState === 1) ws._emitMessage(frame);
    });
  }

  function appendEvent(chatId, body, sender) {
    if (!state.events[chatId]) state.events[chatId] = [];
    var evs = state.events[chatId];
    var seq = evs.length ? evs[evs.length - 1].seq + 1 : 1;
    var ev = Object.assign({
      chatId: chatId,
      seq: seq,
      generation: 1,
      eventId: "ev_mock_" + chatId.replace(/[^a-zA-Z0-9]/g, "_") + "_" + seq + "_" + Math.floor(Math.random() * 10000),
      at: nowIso(),
      sender: sender || { type: "system", id: "router", name: "Router" }
    }, body);
    evs.push(ev);
    var c = findChat(chatId);
    if (c) {
      c.lastSeq = seq;
      c.readSeq = seq;
      c.updatedAt = ev.at;
    }
    return ev;
  }

  function jsonRes(body, status) {
    var code = status || 200;
    if (code === 204) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(body), {
      status: code,
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
  }

  function parseBody(init, req) {
    if (init && typeof init.body === "string" && init.body) {
      try { return Promise.resolve(JSON.parse(init.body)); } catch (_) { return Promise.resolve({}); }
    }
    if (req && typeof req.clone === "function" && req.method !== "GET" && req.method !== "HEAD") {
      return req.clone().text().then(function (t) {
        if (!t) return {};
        try { return JSON.parse(t); } catch (_) { return {}; }
      }).catch(function () { return {}; });
    }
    return Promise.resolve({});
  }

  // ---- Route dispatcher ----
  function handleApi(method, url, body) {
    var p = url.pathname;

    if (p === "/version.json") return jsonRes({ buildId: "preview" });
    if (p === "/manifest.webmanifest") return jsonRes({ name: "Mau Preview", short_name: "Mau" });

    // /_mau/v1/*
    if (p === "/_mau/v1/onboarding") return jsonRes(state.onboarding || {version:1,stage:"done",partial:false,canDiscuss:false,peers:[]});
    if (p === "/_mau/v1/info") return jsonRes({ login: "edge", logoutUrl: "/logout" });
    if (p === "/_mau/v1/account") return jsonRes(state.account);
    if (p === "/_mau/v1/options") return jsonRes({ environments: state.environmentProfiles });
    if (p === "/_mau/v1/apps") return jsonRes({ configured: true, data: state.apps.map(function (app) {
      var page = state.appPages[app.id] || app;
      return { id: app.id, name: app.name, url: app.url || "/?app=" + app.id, icon: app.icon,
        version: page.version || 1, revision: page.revision || 1 };
    }) });
    var route = p.match(/^\/_mau\/v1\/apps\/([^/]+)(\/call)?$/);
    if (route) {
      var appId = decodeURIComponent(route[1]);
      var app = state.apps.find(function (item) { return item.id === appId; });
      if (!app) return jsonRes({ error: "app_not_found" }, 404);
      var page = state.appPages[appId] || app;
      if (method === "DELETE") {
        if (Number(url.searchParams.get("version")) !== (page.version || 1)) return jsonRes({ error: "app_version_conflict" }, 409);
        state.apps.splice(state.apps.indexOf(app), 1);
        delete state.appPages[appId]; delete state.appRecords[appId];
        return jsonRes({}, 204);
      }
      if (!route[2]) return jsonRes({ id: appId, name: app.name, version: page.version || 1, revision: page.revision || 1,
        html: page.html || "<!doctype html><title>Preview</title>" });
      var records = state.appRecords[appId] || (state.appRecords[appId] = []);
      var args = body.arguments || {};
      var index = records.findIndex(function (r) { return r.key === args.key; });
      if (body.name === "data_list") return jsonRes({ data: records });
      if (body.name === "data_get") return jsonRes(records[index] || { error: "not_found", isError: true });
      if (body.name !== "data_put" && body.name !== "data_delete") return jsonRes({ error: "preview_only", isError: true });
      var version = records[index] ? records[index].version : 0;
      if (args.version !== version) return jsonRes({ error: "version_conflict", isError: true });
      if (index >= 0) records.splice(index, 1);
      var record = { key: args.key, value: args.value, version: version + 1 };
      if (body.name === "data_put") records.push(record);
      page.revision = (page.revision || 1) + 1;
      return jsonRes(record);
    }
    if (p === "/_mau/v1/connector-accounts") return jsonRes({ configured: !state.connectorError, reason: state.connectorError,
      managedKinds: state.managedKinds, data: state.connectorAccounts });
    if (p === "/_mau/v1/mailboxes" || p === "/_mau/v1/remote-servers") {
      // Use an allowlist so passwords and bearer tokens never enter the fixture or response.
      var mail = p.endsWith("/mailboxes");
      var previous = state.connectorAccounts.find(function (a) { return a.id === body.replace; });
      var entry = { id: body.replace || "preview-" + crypto.randomUUID(), kind: mail ? "mail" : "remote",
        managed: true, state: "connected", verification: "provider", scopes: [], label: mail ? body.email : body.label,
        assignedAgents: previous ? previous.assignedAgents : [] };
      if (mail) entry.mailbox = { email: body.email, provider: body.provider, imap: body.imap, smtp: body.smtp };
      else entry.remote = { endpoint: body.endpoint, auth: body.auth, readOnlyTools: body.readOnlyTools || [],
        authorizationOrigin: body.authorizationOrigin, scopes: body.scopes };
      if (previous) state.connectorAccounts.splice(state.connectorAccounts.indexOf(previous), 1, entry);
      else state.connectorAccounts.push(entry);
      return jsonRes({ id: entry.id });
    }
    var grant = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/connectors\/([^/]+)$/);
    var action = p.match(/^\/_mau\/v1\/connector-accounts\/([^/]+)\/(check|connect|complete|disconnect|policy|policy\/reset|access)$/);
    if (grant || action) {
      var accountId = decodeURIComponent(grant ? grant[2] : action[1]);
      var account = state.connectorAccounts.find(function (item) { return item.id === accountId; });
      if (!account) return jsonRes({ error: "connection_not_found" }, 404);
      if (grant) {
        var agentId = decodeURIComponent(grant[1]);
        var assigned = new Set(account.assignedAgents || []);
        if (body.enabled) assigned.add(agentId); else assigned.delete(agentId);
        account.assignedAgents = Array.from(assigned);
        return jsonRes({ connections: state.connectorAccounts.filter(function (a) {
          return (a.assignedAgents || []).includes(agentId);
        }).map(function (a) { return a.id; }) });
      }
      if (action[2].startsWith("policy")) {
        var policy = state.connectorPolicies[accountId] || (state.connectorPolicies[accountId] = { groups: [] });
        var operations = policy.groups.flatMap(function (g) { return g.operations; }).concat(policy.background || []);
        operations.forEach(function (op) {
          if (action[2] === "policy/reset") op.setting = op.default;
          else if (method === "PUT" && body.settings && body.settings[op.id]) op.setting = body.settings[op.id];
        });
        return jsonRes(policy);
      }
      if (action[2] === "access") return jsonRes(account.access || { webAccess: "ask", sites: [] });
      if (action[2] === "disconnect") {
        account.state = "disconnected";
        if (account.managed) state.connectorAccounts.splice(state.connectorAccounts.indexOf(account), 1);
      } else if (action[2] !== "check") account.state = "connected";
      return jsonRes(account);
    }
    if (p === "/_mau/v1/partners") return jsonRes({ data: state.partners });
    if (p === "/_mau/v1/preferences") {
      if (method === "PATCH" && body && body.changes && typeof body.changes === "object") {
        Object.keys(body.changes).forEach(function (k) {
          if (body.changes[k] !== null && body.changes[k] !== undefined) state.preferences.data[k] = body.changes[k];
        });
        state.preferences.version = (state.preferences.version || 1) + 1;
      }
      return jsonRes(state.preferences);
    }
    if (p === "/_mau/v1/threads" && method === "GET") {
      var qId = url.searchParams.get("id") || "";
      var qStr = (url.searchParams.get("q") || "").toLowerCase();
      var hits = [];
      Object.keys(state.sessions).forEach(function (agId) {
        var sObj = state.sessions[agId];
        var arr = Array.isArray(sObj) ? sObj : (sObj && Array.isArray(sObj.data) ? sObj.data : []);
        arr.forEach(function (th) {
          if (qId && th.id === qId) hits.push({ id: th.id, agentId: agId, title: th.title, archived: th.archived });
          else if (!qId && (!qStr || String(th.title || "").toLowerCase().indexOf(qStr) !== -1)) {
            hits.push({ id: th.id, agentId: agId, title: th.title, archived: th.archived });
          }
        });
      });
      return jsonRes({ data: hits, earlier: null });
    }
    if (p === "/_mau/v1/proactive") {
      if (method === "GET") {
        if (url.searchParams.get("summary") === "1") {
          return jsonRes({
            data: state.rules.map(function (r) {
              var runs = (state.ruleRuns[r.id] && state.ruleRuns[r.id].data) || [];
              var last = runs[0];
              return { id: r.id, execution: r.activeRun ? "running" : (last ? last.status : undefined), delivery: "sent" };
            })
          });
        }
        return jsonRes({ data: state.rules });
      }
      if (method === "POST") {
        var nextAt = new Date(Date.now() + 86400000).toISOString();
        var created = Object.assign({
          id: "rule_" + Math.random().toString(36).slice(2, 10),
          version: 1,
          owner: state.account.owner || "owner",
          nextAt: nextAt,
          createdAt: nowIso(),
          updatedAt: nowIso()
        }, body || {});
        state.rules.unshift(created);
        state.ruleRuns[created.id] = { data: [], notifications: [] };
        return jsonRes(created, 201);
      }
    }
    if ((m = p.match(/^\/_mau\/v1\/proactive\/([^/]+)$/))) {
      var rid = decodeURIComponent(m[1]);
      var rIdx = state.rules.findIndex(function (x) { return x.id === rid; });
      if (rIdx === -1) return jsonRes({ error: "rule_not_found" }, 404);
      if (method === "GET") return jsonRes(state.rules[rIdx]);
      if (method === "PUT") {
        var patch = (body && body.rule) ? body.rule : (body || {});
        state.rules[rIdx] = Object.assign({}, state.rules[rIdx], patch, {
          id: rid,
          version: (state.rules[rIdx].version || 1) + 1,
          updatedAt: nowIso()
        });
        return jsonRes(state.rules[rIdx]);
      }
      if (method === "DELETE") {
        state.rules.splice(rIdx, 1);
        delete state.ruleRuns[rid];
        return jsonRes(null, 204);
      }
    }
    if ((m = p.match(/^\/_mau\/v1\/proactive\/([^/]+)\/state$/)) && method === "POST") {
      var srid = decodeURIComponent(m[1]);
      var sr = state.rules.find(function (x) { return x.id === srid; });
      if (!sr) return jsonRes({ error: "rule_not_found" }, 404);
      sr.status = (body && body.status) || (sr.status === "active" ? "paused" : "active");
      sr.version = (sr.version || 1) + 1;
      sr.updatedAt = nowIso();
      return jsonRes(sr);
    }
    if ((m = p.match(/^\/_mau\/v1\/proactive\/([^/]+)\/run$/)) && method === "POST") {
      var rrid = decodeURIComponent(m[1]);
      var rr = state.rules.find(function (x) { return x.id === rrid; });
      if (!rr) return jsonRes({ error: "rule_not_found" }, 404);
      var newRunId = "run_mock_" + Date.now();
      if (!state.ruleRuns[rrid]) state.ruleRuns[rrid] = { data: [], notifications: [] };
      state.ruleRuns[rrid].data.unshift({
        id: newRunId,
        status: "completed",
        createdAt: nowIso(),
        completedAt: nowIso(),
        result: { summary: "已手动触发模拟运行：预览模式下已验证规则配置与通知通道正常。" }
      });
      return jsonRes({ ok: true, runId: newRunId });
    }
    if ((m = p.match(/^\/_mau\/v1\/proactive\/([^/]+)\/cancel$/)) && method === "POST") {
      var crid = decodeURIComponent(m[1]);
      var cr = state.rules.find(function (x) { return x.id === crid; });
      if (cr) delete cr.activeRun;
      return jsonRes({ ok: true });
    }
    if ((m = p.match(/^\/_mau\/v1\/proactive\/([^/]+)\/runs$/)) && method === "GET") {
      var gcid = decodeURIComponent(m[1]);
      return jsonRes(state.ruleRuns[gcid] || { data: [], notifications: [] });
    }

    if (p === "/_mau/v1/agents" && method === "GET") {
      return jsonRes({ data: state.agents });
    }

    var m;
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)$/))) {
      var aid = decodeURIComponent(m[1]);
      var ag = findAgent(aid);
      if (!ag) return jsonRes({ error: "agent_not_found" }, 404);
      if (method === "PATCH") {
        if (typeof body.name === "string" && body.name.trim()) ag.agent.name = body.name.trim();
        if ("duty" in body) ag.duty = body.duty;
      }
      return jsonRes(ag);
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/sessions$/)) && method === "GET") {
      var sidAgent = decodeURIComponent(m[1]);
      var sData = state.sessions[sidAgent] || { mainSessionId: "main:" + sidAgent, data: [], earlier: null, active: [] };
      if (Array.isArray(sData)) return jsonRes({ mainSessionId: "main:" + sidAgent, data: sData, earlier: null, active: [] });
      if (!sData.mainSessionId) sData = Object.assign({ mainSessionId: "main:" + sidAgent }, sData);
      return jsonRes(sData);
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/messages$/)) && method === "POST") {
      var ta = decodeURIComponent(m[1]);
      var tsid = decodeURIComponent(m[2]);
      var tChatId = "obs:" + ta + ":" + tsid;
      var tEv = appendEvent(tChatId, { kind: "message", role: "user", text: body.text || "", channel: { kind: "web" } }, ownerActor());
      setTimeout(function () { pushWsEvent("chat.event", tEv); }, 10);
      return jsonRes({ eventId: tEv.eventId, turnId: "turn_mock_" + tEv.seq });
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/instructions$/))) {
      var ia = decodeURIComponent(m[1]);
      return jsonRes({ text: state.instructions[ia] || "# 角色说明\n\n（预览模式内置的模拟指令。）" });
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/memory$/))) {
      var ma = decodeURIComponent(m[1]);
      var mem = state.memories[ma] || { file: "MEMORY.md", entries: [], usage: { used: 0, limit: 2000 } };
      if (method === "POST" && Array.isArray(body.operations)) {
        body.operations.forEach(function (op) {
          if (op.action === "add" && op.content) mem.entries.push(op.content);
          if (op.action === "remove") mem.entries = mem.entries.filter(function (x) { return x !== op.old_text; });
          if (op.action === "replace") mem.entries = mem.entries.map(function (x) { return x === op.old_text ? op.content : x; });
        });
        mem.usage.used = mem.entries.join("\n").length;
        state.memories[ma] = mem;
      }
      return jsonRes(mem);
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/memory\/mutations$/))) {
      var mma = decodeURIComponent(m[1]);
      return jsonRes({ data: state.memoryMutations[mma] || [] });
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/memory\/mutations\/seen$/))) {
      return jsonRes({ seen: body.through || 0 });
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/model-settings$/))) {
      var msa = decodeURIComponent(m[1]);
      var ms = state.modelSettings[msa] || {
        kernel: "claude",
        model: "claude-sonnet-4",
        effort: "high",
        models: [
          { id: "claude-sonnet-4", label: "Claude Sonnet 4", efforts: ["low", "medium", "high"] },
          { id: "gpt-5", label: "GPT-5", efforts: ["medium", "high"] }
        ]
      };
      if (method === "PUT") {
        if ("model" in body) ms.model = body.model;
        if ("effort" in body) ms.effort = body.effort;
        state.modelSettings[msa] = ms;
      }
      return jsonRes(ms);
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/native\/commands$/))) {
      var nca = decodeURIComponent(m[1]);
      return jsonRes({ commands: state.nativeCommands[nca] || [] });
    }
    if ((m = p.match(/^\/_mau\/v1\/agents\/([^/]+)\/environment$/))) {
      var ea = findAgent(decodeURIComponent(m[1]));
      return jsonRes(ea && ea.environment ? ea.environment : { state: "ready", busy: false, profileId: "local" });
    }

    // /_agent-router/v1/* (non-web)
    if (p === "/_agent-router/v1/connection-options") return jsonRes({ mailServices: [] });
    if ((m = p.match(/^\/_agent-router\/v1\/agents\/([^/]+)\/connection-jobs$/))) return jsonRes({ data: [] });
    if ((m = p.match(/^\/_agent-router\/v1\/agents\/([^/]+)\/check$/))) {
      var ca = decodeURIComponent(m[1]);
      return jsonRes({ checks: state.checks[ca] || [{ name: "sandbox", ok: true, detail: "预览假数据模式正常" }] });
    }
    if ((m = p.match(/^\/_agent-router\/v1\/agents\/([^/]+)\/communication\/runs\/([^/]+)$/))) {
      var claimId = decodeURIComponent(m[2]);
      var r = state.runs[claimId];
      if (!r) return jsonRes({ error: "run_not_found" }, 404);
      return jsonRes(r.detail);
    }
    if ((m = p.match(/^\/_agent-router\/v1\/agents\/([^/]+)\/communication\/runs\/([^/]+)\/events$/))) {
      var claimId2 = decodeURIComponent(m[2]);
      var after = Number(url.searchParams.get("after") || "0");
      var r2 = state.runs[claimId2];
      if (!r2) return jsonRes({ events: [], cursor: after, hasMore: false, historyTruncated: false });
      var items = (r2.events || []).filter(function (it) { return it.sequence > after; });
      var cursor = (r2.events && r2.events.length) ? r2.events[r2.events.length - 1].sequence : after;
      return jsonRes({ events: items, cursor: Math.max(cursor, after), hasMore: false, historyTruncated: false });
    }

    // /_agent-router/v1/web/*
    var webPrefix = "/_agent-router/v1/web";
    if (p.indexOf(webPrefix) === 0) {
      var wp = p.slice(webPrefix.length);
      if (wp === "/me") return jsonRes(state.me);
      if (wp === "/socket-tickets") return jsonRes({ ticket: "preview_ticket", expiresAt: new Date(Date.now() + 3600000).toISOString() });
      if (wp === "/identities") return jsonRes({ data: [] });
      if (wp === "/identities/pairing-codes") return jsonRes({ data: [] });

      if (wp === "/chats" && method === "GET") {
        return jsonRes({ data: state.chats.map(chatSummary), next: null });
      }
      if (wp === "/groups" && method === "POST") {
        var gid = "rm_mock_" + (state.chats.length + 1);
        var gChatId = "room:" + gid;
        var gChat = {
          chatId: gChatId, kind: "group", title: body.title || "新建群聊",
          agentIds: body.agentIds || [], readOnly: false, lastSeq: 0, generation: 1,
          readSeq: 0, unread: 0, lastEvent: null, activeTurns: 0, pendingCards: 0, updatedAt: nowIso()
        };
        state.chats.unshift(gChat);
        state.events[gChatId] = [];
        return jsonRes(Object.assign(chatSummary(gChat), { members: membersFor(gChat) }), 201);
      }
      if ((m = wp.match(/^\/groups\/([^/]+)$/)) && method === "PATCH") {
        var rChatId = "room:" + decodeURIComponent(m[1]);
        var rc = findChat(rChatId);
        if (!rc) return jsonRes({ error: "chat_not_found" }, 404);
        if (typeof body.title === "string") {
          rc.title = body.title;
          var rev = appendEvent(rChatId, { kind: "member", action: "rename", title: body.title });
          setTimeout(function () { pushWsEvent("chat.event", rev); }, 10);
        }
        return jsonRes(chatSummary(rc));
      }
      if ((m = wp.match(/^\/chats\/([^/]+)$/))) {
        var cid = decodeURIComponent(m[1]);
        var ch = findChat(cid);
        if (!ch) return jsonRes({ error: "chat_not_found" }, 404);
        return jsonRes(Object.assign(chatSummary(ch), { members: membersFor(ch) }));
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/events$/))) {
        var ecid = decodeURIComponent(m[1]);
        var evs = state.events[ecid] || [];
        var afterParam = url.searchParams.get("after");
        var beforeParam = url.searchParams.get("before");
        var out = evs;
        if (afterParam != null) {
          var aft = Number(afterParam);
          out = evs.filter(function (e) { return e.seq > aft; });
          return jsonRes({
            chatId: ecid, generation: 1, lastSeq: evs.length ? evs[evs.length - 1].seq : 0,
            mode: "delta", events: out, olderCursor: null, newerCursor: null,
            inflight: state.inflight[ecid] || []
          });
        }
        if (beforeParam != null) {
          var bef = Number(beforeParam);
          out = evs.filter(function (e) { return e.seq < bef; });
        }
        return jsonRes({
          chatId: ecid, generation: 1, lastSeq: evs.length ? evs[evs.length - 1].seq : 0,
          mode: "page", events: out, olderCursor: null, newerCursor: null,
          inflight: state.inflight[ecid] || []
        });
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/messages$/)) && method === "POST") {
        var mcid = decodeURIComponent(m[1]);
        var mc = findChat(mcid);
        var uev = appendEvent(mcid, {
          kind: "message", role: "user", text: body.text || "",
          mentions: body.mentions, replyTo: body.replyTo,
          idempotencyKey: body.idempotencyKey, channel: { kind: "web" }
        }, ownerActor());
        setTimeout(function () { pushWsEvent("chat.event", uev); }, 10);
        var agentIds = mc ? (mc.agentIds || []) : [];
        return jsonRes({
          status: "accepted", event: uev,
          addressed: agentIds.map(function (id) { return { agentId: id, state: "queued" }; })
        });
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/reset$/)) && method === "POST") {
        var rcid = decodeURIComponent(m[1]);
        var wev = appendEvent(rcid, { kind: "window", window: 2, reason: "reset" });
        setTimeout(function () { pushWsEvent("chat.event", wev); }, 10);
        return jsonRes({ window: 2, event: wev });
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/read$/)) && method === "POST") {
        var rdcid = decodeURIComponent(m[1]);
        var rdc = findChat(rdcid);
        if (rdc) { rdc.readSeq = body.seq || rdc.lastSeq; rdc.unread = 0; }
        return jsonRes({ readSeq: body.seq || 0, unread: 0 });
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/turns\/([^/]+)$/))) {
        var tcid = decodeURIComponent(m[1]);
        var tid = decodeURIComponent(m[2]);
        if (state.turns[tid]) return jsonRes(state.turns[tid]);
        return jsonRes({
          turnId: tid, chatId: tcid, agentId: "", state: "completed",
          admission: "owner", inputEventIds: [], finalEventId: null, cardIds: [], runs: []
        });
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/cards\/([^/]+)$/))) {
        var ccid = decodeURIComponent(m[1]);
        var cardId = decodeURIComponent(m[2]);
        var found = (state.events[ccid] || []).find(function (e) { return e.kind === "card" && e.card && e.card.cardId === cardId; });
        return found ? jsonRes(found.card) : jsonRes({ error: "card_not_found" }, 404);
      }
      if ((m = wp.match(/^\/chats\/([^/]+)\/cards\/([^/]+)\/answer$/)) && method === "POST") {
        var acid = decodeURIComponent(m[1]);
        var acardId = decodeURIComponent(m[2]);
        var aEv = (state.events[acid] || []).find(function (e) { return e.kind === "card" && e.card && e.card.cardId === acardId; });
        if (!aEv) return jsonRes({ error: "card_not_found" }, 404);
        aEv.card.status = "answered";
        var label = (aEv.card.choices || []).find(function (c) { return c.choiceId === body.choiceId; });
        var upd = appendEvent(acid, {
          kind: "card.update", cardId: acardId, status: "answered",
          answeredBy: ownerActor(), summary: label ? label.label : (body.text || "已回复")
        });
        setTimeout(function () { pushWsEvent("chat.event", upd); }, 10);
        return jsonRes({ status: "accepted", card: aEv.card });
      }
    }

    unhandled.push({ method: method, path: p + url.search });
    return jsonRes({ error: "mock_not_found", path: p }, 404);
  }

  // ---- Patch window.fetch ----
  var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (input, init) {
    var urlStr = typeof input === "string" ? input : (input && input.url) || "";
    var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    var parsed;
    try {
      parsed = new URL(urlStr, "http://mau.preview");
    } catch (_) {
      return nativeFetch ? nativeFetch(input, init) : Promise.reject(new Error("Invalid URL: " + urlStr));
    }
    var p = parsed.pathname;
    var isMocked =
      p.indexOf("/_mau/") === 0 ||
      p.indexOf("/_agent-router/") === 0 ||
      p === "/version.json" ||
      p === "/manifest.webmanifest";
    if (!isMocked) {
      if (nativeFetch && window.location.protocol !== "about:") {
        return nativeFetch(input, init);
      }
      return Promise.resolve(jsonRes({ error: "offline_blocked", path: p }, 404));
    }
    return parseBody(init, typeof input === "object" ? input : null).then(function (body) {
      return handleApi(method, parsed, body);
    });
  };

  // ---- Patch window.WebSocket ----
  var NativeWebSocket = window.WebSocket;
  function MockWebSocket(url) {
    var self = this;
    this.url = String(url);
    this.readyState = 0; // CONNECTING
    this.bufferedAmount = 0;
    this.extensions = "";
    this.protocol = "";
    this.binaryType = "blob";
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._listeners = { open: [], message: [], error: [], close: [] };
    activeSockets.push(this);

    setTimeout(function () {
      if (self.readyState !== 0) return;
      self.readyState = 1; // OPEN
      self._dispatch("open", { type: "open" });
      self._emitMessage(JSON.stringify({
        type: "event",
        event: "hello",
        data: { socketId: "so_preview", epoch: "ep_preview", heartbeatMs: 30000, limits: {} }
      }));
    }, 10);
  }
  MockWebSocket.CONNECTING = 0;
  MockWebSocket.OPEN = 1;
  MockWebSocket.CLOSING = 2;
  MockWebSocket.CLOSED = 3;
  MockWebSocket.prototype.CONNECTING = 0;
  MockWebSocket.prototype.OPEN = 1;
  MockWebSocket.prototype.CLOSING = 2;
  MockWebSocket.prototype.CLOSED = 3;
  MockWebSocket.prototype.addEventListener = function (type, fn) {
    if (this._listeners[type]) this._listeners[type].push(fn);
  };
  MockWebSocket.prototype.removeEventListener = function (type, fn) {
    if (!this._listeners[type]) return;
    this._listeners[type] = this._listeners[type].filter(function (f) { return f !== fn; });
  };
  MockWebSocket.prototype._dispatch = function (type, ev) {
    var handler = this["on" + type];
    if (typeof handler === "function") { try { handler.call(this, ev); } catch (_) {} }
    (this._listeners[type] || []).slice().forEach(function (fn) {
      try { fn.call(this, ev); } catch (_) {}
    }, this);
  };
  MockWebSocket.prototype._emitMessage = function (data) {
    this._dispatch("message", { type: "message", data: data });
  };
  MockWebSocket.prototype.send = function (raw) {
    var self = this;
    if (raw === "ping") {
      setTimeout(function () { self._emitMessage("pong"); }, 5);
      return;
    }
    try {
      var msg = JSON.parse(String(raw));
      if (msg && msg.id != null) {
        var reqChats = (msg.params && msg.params.chats) || [];
        var ackChats = reqChats.map(function (c) {
          var evs = state.events[c.chatId] || [];
          return Object.assign({}, c, {
            mode: "live",
            generation: 1,
            lastSeq: evs.length ? evs[evs.length - 1].seq : 0
          });
        });
        setTimeout(function () {
          self._emitMessage(JSON.stringify({
            type: "res", id: msg.id, ok: true, result: { chats: ackChats, errors: [] }
          }));
        }, 5);
      }
    } catch (_) {}
  };
  MockWebSocket.prototype.close = function (code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    activeSockets = activeSockets.filter(function (s) { return s !== this; }, this);
    this._dispatch("close", { type: "close", code: code || 1000, reason: reason || "", wasClean: true });
  };

  window.WebSocket = function (url, protocols) {
    if (String(url).indexOf("/_agent-router/v1/web/socket") !== -1) {
      return new MockWebSocket(url);
    }
    if (NativeWebSocket) return protocols ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url);
    return new MockWebSocket(url);
  };
  window.WebSocket.CONNECTING = 0;
  window.WebSocket.OPEN = 1;
  window.WebSocket.CLOSING = 2;
  window.WebSocket.CLOSED = 3;

  function applyThemeNow(mode) {
    var resolved = mode === "dark" ? "dark" : "light";

    try { ls.setItem("mau.theme", resolved); } catch (_) {}
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.resolvedTheme = resolved;
    window.dispatchEvent(new Event("mau:layout"));
    document.documentElement.style.colorScheme = resolved;
    var scopes = document.querySelectorAll("[data-theme], [data-resolved-theme], .af-scope");
    for (var i = 0; i < scopes.length; i++) {
      if (scopes[i].hasAttribute("data-theme")) scopes[i].setAttribute("data-theme", resolved);
      if (scopes[i].hasAttribute("data-resolved-theme")) scopes[i].setAttribute("data-resolved-theme", resolved);
    }
  }

  function findRosterRow(target) {
    if (!target) return null;
    var byKey = document.querySelector('.mau-roster-row[data-chat-key="' + target.replace(/"/g, '\\"') + '"]');
    if (byKey) return byKey;
    var rows = document.querySelectorAll(".mau-roster-row");
    for (var i = 0; i < rows.length; i++) {
      if ((rows[i].getAttribute("title") || "") === target) return rows[i];
    }
    for (var j = 0; j < rows.length; j++) {
      var titleEl = rows[j].querySelector(".mau-roster-name, .agent-list-row-title");
      if (titleEl && (titleEl.textContent || "").trim() === target) return rows[j];
    }
    for (var k = 0; k < rows.length; k++) {
      var txt = (rows[k].textContent || "").trim();
      if (txt.indexOf(target) === 0 || txt.indexOf(target) !== -1) return rows[k];
    }
    return null;
  }

  function clickChatByTarget(target) {
    if (!target) return false;
    if (target === "schedules" || target === "定时任务") {
      var navBtn = document.querySelector('.app-switch-item[data-id="schedules"]');
      if (navBtn) { navBtn.click(); return true; }
      return false;
    }
    var row = findRosterRow(target);
    if (row) { row.click(); return true; }
    // On narrow split viewports Mau collapses the roster behind the back button.
    var back = document.querySelector('header button[aria-label], button[aria-label="返回"], button[aria-label="Back"], .room-header button');
    if (back) {
      back.click();
      setTimeout(function () {
        var r2 = findRosterRow(target);
        if (r2) r2.click();
      }, 80);
      return true;
    }
    return false;
  }

  function setCustomCss(cssText) {
    var id = "__mau_preview_override_css__";
    var el = document.getElementById(id);
    if (!cssText || !cssText.trim()) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement("style");
      el.id = id;
      document.head.appendChild(el);
    }
    el.textContent = cssText;
  }

  function waitFor(check) {
    if (check()) return Promise.resolve();
    return new Promise(function (resolve) {
      var observer = new MutationObserver(function () {
        if (check()) { observer.disconnect(); resolve(); }
      });
      observer.observe(document.body, {childList:true, subtree:true, attributes:true});
    });
  }

  async function navigate(target) {
    if (target === "schedules" || target === "定时任务") {
      await waitFor(function () { return document.querySelector('.app-switch-item[data-id="schedules"]'); });
      clickChatByTarget(target);
      return;
    }
    if (!findRosterRow(target)) {
      var back = document.querySelector('.mau-header-button[aria-label="返回"],.mau-header-button[aria-label="Back"]');
      if (back) back.click();
    }
    await waitFor(function () { return findRosterRow(target); });
    var row = findRosterRow(target);
    var key = row.getAttribute('data-chat-key');
    row.click();
    await waitFor(function () {
      var title = document.querySelector('.mau-chat-title');
      return title && title.getAttribute('data-chat-key') === key && document.querySelector('.room-message-stream');
    });
  }
  window.uiDiff = {
    setTheme: applyThemeNow,
    verifyTheme: function (t) { return document.documentElement.dataset.resolvedTheme === t; },
    getSyncKey: function (event) {
      var row = event.target.closest(".mau-roster-row");
      return row && (row.getAttribute("data-chat-key") || row.getAttribute("title"));
    },
    navigate: navigate
  };
  window.__MAU_PREVIEW__ = {
    role: ROLE, state: state, unhandled: unhandled,
    applyTheme: applyThemeNow, selectChat: clickChatByTarget, setCustomCss: setCustomCss,
    setAnnotations: function(payload) { window.__uiDiff.setAnnotations(payload); },
    pushWsEvent: pushWsEvent
  };
})();
