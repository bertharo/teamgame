/*
 * Supabase adapter for Archetype Draft, with private team spaces.
 *
 * The game was written against claude.ai's artifact runtime (`window.claude.use("db" | "user")`).
 * This file provides the same small surface backed by Supabase, scoped to ONE team at a time:
 *   db.collection(name).onSnapshot(next, error)  -> live list of this team's docs
 *   db.doc("collection/id").set(data) / .delete() / .get()
 *   user.id() / isOwner() / profiles(ids)        -> plus setName(name) and claimOwner(organizerKey)
 *   teams.current() / list() / join(code) / create(...) / switchTo(id) / leave() / inviteUrl()
 *
 * Which team: a `?team=CODE` link joins that team; otherwise the last team used on this device,
 * otherwise your only team. With no team, the game shows the join/create screen.
 *
 * Players sign in anonymously (no email or password). Security comes from the row-level
 * security policies in supabase/teams.sql: you only ever see teams you've joined.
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
  var CODE = /^[a-z0-9]{10,24}$/;
  var TEAM_KEY = "archetype-draft-team";
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} }

  function mapErr(e) {
    var code = e && (e.code === "42501" || /row-level security|permission/i.test(e.message || "")) ? "invalid_argument" : "unavailable";
    return { code: code, message: (e && e.message) || String(e) };
  }

  /* ---------- sign-in + team resolution ---------- */
  var uid = null, team = null, joinError = "", ready = null;
  async function loadTeam(id) {
    var res = await sb.from("teams").select("id,code,name,pack").eq("id", id).maybeSingle();
    if (res.error || !res.data) return null;
    var m = await sb.from("team_members").select("role").eq("team_id", id).eq("user_id", uid).maybeSingle();
    return Object.assign({}, res.data, { role: (m.data && m.data.role) || "member" });
  }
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

      var params = new URLSearchParams(location.search);
      var code = (params.get("team") || "").trim().toLowerCase();
      if (code) {
        if (CODE.test(code)) {
          var j = await sb.rpc("join_team", { join_code: code });
          if (!j.error && j.data && j.data[0]) { lsSet(TEAM_KEY, j.data[0].team_id); try { params.delete("team"); history.replaceState(null, "", location.pathname + (params.toString() ? "?" + params : "") + location.hash); } catch (e) {} }
          else joinError = "That team link isn't valid. Check it with whoever sent it.";
        } else joinError = "That team link isn't valid. Check it with whoever sent it.";
      }
      var want = lsGet(TEAM_KEY);
      if (want && UUID.test(want)) team = await loadTeam(want);
      if (!team) {
        var mine = await sb.from("team_members").select("team_id,joined_at").eq("user_id", uid).order("joined_at", { ascending: false });
        if (mine.data && mine.data.length === 1) team = await loadTeam(mine.data[0].team_id);
      }
      lsSet(TEAM_KEY, team ? team.id : null);
      return uid;
    })();
    ready.catch(function () { ready = null; });
    return ready;
  }
  function needTeam() { if (!team) throw { code: "invalid_argument", message: "Join or create a team first." }; return team.id; }

  /* ---------- live collections (this team only) ---------- */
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
    if (!set || !set.size || !team) return;
    var res = await sb.from("team_docs").select("id,data").eq("team_id", team.id).eq("collection", c);
    if (res.error) { set.forEach(function (l) { if (l.err) l.err(mapErr(res.error)); }); return; }
    cache[c] = res.data || [];
    var snap = snapOf(c);
    set.forEach(function (l) { try { l.next(snap); } catch (e) { console.error(e); } });
  }
  function refreshAll() { Object.keys(listeners).forEach(function (c) { refresh(c); }); }
  function schedule() { clearTimeout(timer); timer = setTimeout(refreshAll, 150); }
  function ensureChannel() {
    if (channel || !team) return;
    channel = sb.channel("archetype-draft-" + team.id)
      .on("postgres_changes", { event: "*", schema: "public", table: "team_docs" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "team_profiles" }, function () { names = {}; schedule(); })
      .subscribe();
  }
  // Safety net if realtime is blocked by a network: refresh every 20s while visible.
  setInterval(function () { if (!document.hidden && uid && team) refreshAll(); }, 20000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && uid && team) refreshAll(); });

  function docRef(path) {
    var parts = String(path).split("/"), c = parts[0], id = parts[1];
    if (parts.length !== 2 || !COLLECTIONS[c]) throw new TypeError("Unknown document path: " + path);
    return {
      id: id, path: path,
      get: async function () {
        await boot(); var t = needTeam();
        var res = await sb.from("team_docs").select("data").eq("team_id", t).eq("collection", c).eq("id", id).maybeSingle();
        if (res.error) throw mapErr(res.error);
        var d = res.data;
        return { id: id, exists: !!d, data: function () { return d ? d.data : undefined; }, metadata: { fromCache: false, hasPendingWrites: false } };
      },
      set: async function (data) {
        await boot(); var t = needTeam();
        if (!UUID.test(id)) throw { code: "invalid_argument", message: "Bad id" };
        var res = await sb.from("team_docs").upsert({ team_id: t, collection: c, id: id, data: data, updated_at: new Date().toISOString() });
        if (res.error) throw mapErr(res.error);
        refresh(c);
      },
      update: async function (patch) {
        var cur = await this.get();
        if (!cur.exists) throw { code: "invalid_argument", message: "Document does not exist" };
        return this.set(Object.assign({}, cur.data(), patch));
      },
      delete: async function () {
        await boot(); var t = needTeam();
        if (!UUID.test(id)) return;
        var res = await sb.from("team_docs").delete().eq("team_id", t).eq("collection", c).eq("id", id);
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

  /* ---------- people (names are per team) ---------- */
  var names = {};
  var user = {
    id: async function () { try { return await boot(); } catch (e) { return null; } },
    isOwner: async function () { try { await boot(); return !!(team && team.role === "organizer"); } catch (e) { return false; } },
    canEdit: async function () { return user.isOwner(); },
    can: async function () { return null; },
    profiles: async function (ids) {
      ids = [].concat(ids || []).filter(function (x) { return UUID.test(x); });
      var missing = ids.filter(function (x) { return !(x in names); });
      if (missing.length && team) {
        try {
          await boot();
          var res = await sb.from("team_profiles").select("user_id,name").eq("team_id", team.id).in("user_id", missing);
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
      await boot(); var t = needTeam();
      name = String(name || "").trim().slice(0, 60);
      if (!name) throw { code: "invalid_argument", message: "Name is required" };
      var res = await sb.from("team_profiles").upsert({ team_id: t, user_id: uid, name: name, updated_at: new Date().toISOString() });
      if (res.error) throw mapErr(res.error);
      names[uid] = name;
      schedule();
    },
    // The organizer key for this team (shown once when the team was created).
    claimOwner: async function (key) {
      await boot(); var t = needTeam();
      var res = await sb.rpc("claim_team_organizer", { t: t, key: String(key || "") });
      if (res.error) throw mapErr(res.error);
      if (res.data) team.role = "organizer";
      return !!res.data;
    },
  };

  /* ---------- teams ---------- */
  function inviteUrl(code) { return location.origin + location.pathname + "?team=" + code; }
  var teams = {
    current: function () { return team ? { id: team.id, name: team.name, pack: team.pack, role: team.role, code: team.code, inviteUrl: inviteUrl(team.code) } : null; },
    joinError: function () { return joinError; },
    list: async function () {
      await boot();
      var mine = await sb.from("team_members").select("team_id,role").eq("user_id", uid);
      if (mine.error || !mine.data || !mine.data.length) return [];
      var ids = mine.data.map(function (m) { return m.team_id; });
      var res = await sb.from("teams").select("id,name,pack,code").in("id", ids);
      return (res.data || []).map(function (t) { var m = mine.data.find(function (x) { return x.team_id === t.id; }); return Object.assign({}, t, { role: m ? m.role : "member" }); });
    },
    join: async function (code) {
      await boot();
      code = String(code || "").trim().toLowerCase().replace(/^.*[?&]team=/, "").replace(/[^a-z0-9]/g, "");
      if (!CODE.test(code)) throw { code: "invalid_argument", message: "That doesn't look like a team code." };
      var j = await sb.rpc("join_team", { join_code: code });
      if (j.error || !j.data || !j.data[0]) throw { code: "invalid_argument", message: "No team has that code. Check the link with whoever sent it." };
      lsSet(TEAM_KEY, j.data[0].team_id);
      return code;
    },
    create: async function (creatorPassphrase, name, pack) {
      await boot();
      var res = await sb.rpc("create_team", { creator_passphrase: String(creatorPassphrase || ""), team_name: String(name || "").trim().slice(0, 60), team_pack: pack });
      if (res.error) throw { code: "invalid_argument", message: /passphrase/i.test(res.error.message) ? "That creator passphrase isn't right." : "Couldn't create the team. Try again." };
      var row = res.data && res.data[0];
      lsSet(TEAM_KEY, row.team_id);
      return { code: row.join_code, organizerKey: row.organizer_key, inviteUrl: inviteUrl(row.join_code) };
    },
    // Directory of listed teams (names, packs, member counts; never cards or codes).
    directory: async function () {
      await boot();
      var res = await sb.rpc("list_teams");
      if (res.error) throw mapErr(res.error);
      return res.data || [];
    },
    joinWithPin: async function (teamId, pin) {
      await boot();
      var res = await sb.rpc("join_team_with_pin", { t: teamId, pin: String(pin || "") });
      if (res.error) throw { code: "invalid_argument", message: /invite link only/i.test(res.error.message) ? "This team joins by invite link only. Ask its organizer for the link." : /pin/i.test(res.error.message) ? "That PIN isn't right. Check it with your organizer." : "Couldn't join that team. Try again." };
      lsSet(TEAM_KEY, res.data[0].team_id);
    },
    createOpen: async function (name, pack, pin) {
      await boot();
      var res = await sb.rpc("create_team_open", { team_name: String(name || "").trim().slice(0, 60), team_pack: pack, pin: String(pin || "") });
      if (res.error) {
        var m = res.error.message || "";
        throw { code: "invalid_argument", message: /taken/.test(m) ? "A team with that name already exists. Pick it from the list, or choose another name." : /pin/.test(m) ? "Choose a PIN of at least 6 characters." : /limit/.test(m) ? "You've already created 5 teams." : /name/.test(m) ? "Team names need 2 to 60 characters." : "Couldn't create the team. Try again." };
      }
      var row = res.data && res.data[0];
      lsSet(TEAM_KEY, row.team_id);
      return { code: row.join_code, organizerKey: row.organizer_key, inviteUrl: inviteUrl(row.join_code) };
    },
    setPin: async function (pin) {
      await boot(); var t = needTeam();
      var res = await sb.rpc("set_team_pin", { t: t, pin: String(pin || "") });
      if (res.error) throw { code: "invalid_argument", message: "Choose a PIN of at least 6 characters." };
      return !!res.data;
    },
    switchTo: function (id) { if (UUID.test(id)) lsSet(TEAM_KEY, id); },
    leave: async function () {
      await boot(); var t = needTeam();
      var res = await sb.rpc("leave_team", { t: t });
      if (res.error) throw mapErr(res.error);
      lsSet(TEAM_KEY, null);
    },
    clearCurrent: function () { lsSet(TEAM_KEY, null); },
    ready: function () { return boot().then(function () { return teams.current(); }); },
  };

  window.claude = {
    hosted: "supabase",
    use: async function (name) { return name === "db" ? db : name === "user" ? user : name === "teams" ? teams : null; },
  };
})();
