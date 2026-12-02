/*
 * Supabase adapter for Archetype Draft.
 *
 * The game was written against claude.ai's artifact runtime (`window.claude.use("db" | "user")`).
 * This file provides the same small surface backed by Supabase, so the game code stays the same:
 *   db.collection(name).onSnapshot(next, error)  -> live list of docs
 *   db.doc("collection/id").set(data) / .delete() / .get()
 *   user.id() / isOwner() / profiles(ids)        -> plus setName(name) and claimOwner(passphrase)
 *
 * Players sign in anonymously (no email or password). Security comes from the row-level
 * security policies in supabase/schema.sql.
 *
 * If config.js has no URL/key, or claude.ai already provides window.claude, this does nothing
 * and the game runs in its built-in offline mode.
 */
(function () {
  "use strict";
  var cfg = window.ARCHETYPE_SUPABASE || {};
  if (window.claude || !cfg.url || !cfg.anonKey) return;
  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    console.warn("Archetype Draft: Supabase library failed to load; running offline.");
    return;
  }

  var sb = window.supabase.createClient(cfg.url, cfg.anonKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "archetype-draft-auth" },
  });
  var COLLECTIONS = { cards: true, votes: true, charter: true, peer: true };
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  var uid = null, ready = null;
  function boot() {
    if (ready) return ready;
    ready = (async function () {
      var got = await sb.auth.getSession();
      var session = got.data && got.data.session;
      if (!session) {
        var r = await sb.auth.signInAnonymously();
        if (r.error) throw r.error;
        session = r.data.session;
      }
      uid = session.user.id;
      return uid;
    })();
    ready.catch(function () { ready = null; });
    return ready;
  }

  function mapErr(e) {
    var code = e && (e.code === "42501" || /row-level security|permission/i.test(e.message || "")) ? "invalid_argument" : "unavailable";
    return { code: code, message: (e && e.message) || String(e) };
  }

  /* ---------- live collections ---------- */
  var listeners = {}, cache = {}, timer = null, channel = null;
  function snapOf(c) {
    var rows = cache[c] || [];
    var docs = rows.map(function (r) {
      return { id: r.id, exists: true, data: function () { return r.data; }, metadata: { fromCache: false, hasPendingWrites: false } };
    });
    return { docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: function () { return []; } };
  }
  async function refresh(c) {
    var set = listeners[c];
    if (!set || !set.size) return;
    var res = await sb.from("docs").select("id,data").eq("collection", c);
    if (res.error) { set.forEach(function (l) { if (l.err) l.err(mapErr(res.error)); }); return; }
    cache[c] = res.data || [];
    var snap = snapOf(c);
    set.forEach(function (l) { try { l.next(snap); } catch (e) { console.error(e); } });
  }
  function refreshAll() { Object.keys(listeners).forEach(function (c) { refresh(c); }); }
  function schedule() { clearTimeout(timer); timer = setTimeout(refreshAll, 150); }
  function ensureChannel() {
    if (channel) return;
    channel = sb.channel("archetype-draft")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, function () { names = {}; schedule(); })
      .subscribe();
  }
  // Safety net if realtime is blocked by a network: refresh every 20s while visible.
  setInterval(function () { if (!document.hidden && uid) refreshAll(); }, 20000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && uid) refreshAll(); });

  function docRef(path) {
    var parts = String(path).split("/"), c = parts[0], id = parts[1];
    if (parts.length !== 2 || !COLLECTIONS[c]) throw new TypeError("Unknown document path: " + path);
    return {
      id: id, path: path,
      get: async function () {
        await boot();
        var res = await sb.from("docs").select("data").eq("collection", c).eq("id", id).maybeSingle();
        if (res.error) throw mapErr(res.error);
        var d = res.data;
        return { id: id, exists: !!d, data: function () { return d ? d.data : undefined; }, metadata: { fromCache: false, hasPendingWrites: false } };
      },
      set: async function (data) {
        await boot();
        if (!UUID.test(id)) throw { code: "invalid_argument", message: "Bad id" };
        var res = await sb.from("docs").upsert({ collection: c, id: id, data: data, updated_at: new Date().toISOString() });
        if (res.error) throw mapErr(res.error);
        refresh(c);
      },
      update: async function (patch) {
        var cur = await this.get();
        if (!cur.exists) throw { code: "invalid_argument", message: "Document does not exist" };
        return this.set(Object.assign({}, cur.data(), patch));
      },
      delete: async function () {
        await boot();
        if (!UUID.test(id)) return;
        var res = await sb.from("docs").delete().eq("collection", c).eq("id", id);
        if (res.error) throw mapErr(res.error);
        refresh(c);
      },
    };
  }
  var db = {
    doc: docRef,
    collection: function (c) {
      if (!COLLECTIONS[c]) throw new TypeError("Unknown collection: " + c);
      return {
        path: c,
        doc: function (id) { return docRef(c + "/" + id); },
        onSnapshot: function (next, err) {
          var l = { next: next, err: err };
          (listeners[c] = listeners[c] || new Set()).add(l);
          boot().then(function () { ensureChannel(); return refresh(c); })
            .catch(function (e) { if (err) err(mapErr(e)); });
          return function () { if (listeners[c]) listeners[c].delete(l); };
        },
      };
    },
  };

  /* ---------- people ---------- */
  var names = {};
  var user = {
    id: async function () { try { return await boot(); } catch (e) { return null; } },
    isOwner: async function () {
      try {
        await boot();
        var res = await sb.from("app_owner").select("owner_id").maybeSingle();
        return !!(res.data && res.data.owner_id === uid);
      } catch (e) { return false; }
    },
    canEdit: async function () { return user.isOwner(); },
    can: async function () { return null; },
    profiles: async function (ids) {
      ids = [].concat(ids || []).filter(function (x) { return UUID.test(x); });
      var missing = ids.filter(function (x) { return !(x in names); });
      if (missing.length) {
        try {
          await boot();
          var res = await sb.from("profiles").select("user_id,name").in("user_id", missing);
          missing.forEach(function (x) { names[x] = ""; });
          (res.data || []).forEach(function (r) { names[r.user_id] = r.name || ""; });
        } catch (e) { /* names stay blank */ }
      }
      var out = {};
      [].concat(ids).forEach(function (x) {
        out[x] = { id: x, name: names[x] || "", avatarUrl: "", color: "#8E9AB3", email: null, isMe: x === uid, guest: false, roles: null };
      });
      return out;
    },
    me: async function () {
      var id = await user.id(), p = id ? (await user.profiles([id]))[id] : null;
      return { id: id, name: p ? p.name : "", avatarUrl: "", color: "#8E9AB3", email: null, isOwner: await user.isOwner(), canEdit: false };
    },
    name: async function () { return (await user.me()).name; },
    setName: async function (name) {
      await boot();
      name = String(name || "").trim().slice(0, 60);
      if (!name) throw { code: "invalid_argument", message: "Name is required" };
      var res = await sb.from("profiles").upsert({ user_id: uid, name: name, updated_at: new Date().toISOString() });
      if (res.error) throw mapErr(res.error);
      names[uid] = name;
      schedule();
    },
    claimOwner: async function (passphrase) {
      await boot();
      var res = await sb.rpc("claim_owner", { passphrase: String(passphrase || "") });
      if (res.error) throw mapErr(res.error);
      return !!res.data;
    },
  };

  window.claude = {
    hosted: "supabase",
    use: async function (name) { return name === "db" ? db : name === "user" ? user : null; },
  };
})();
