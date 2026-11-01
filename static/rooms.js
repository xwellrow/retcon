// Online rooms, on top of the browser build: every browser runs the whole game (worker.js), and a
// small shared database holds just the room's setup, who sits where, and the humans' moves in order.
// The engine and bots are deterministic, so the same moves make the same game everywhere. Each move
// carries the fingerprint of the game it was played on, so browsers that drift apart find out.
//
// The database speaks Firebase Realtime Database's REST protocol (dev_rooms.py imitates it locally):
//     rooms/CODE = { version, created, setup, seats: { s0: "Sam", ... }, moves: { m00000: { seat, i, before }, ... } }
// Anyone with the link can take any seat: this is for friends, and it makes rejoining from anywhere easy.
"use strict";

(() => {
  const DATABASE = document.documentElement.dataset.rooms;
  if (!DATABASE) return;                   // this build has no database: solo only

  const VERSION = document.documentElement.dataset.version;
  const $ = (id) => document.getElementById(id);
  const solo = window.retconApi;
  const url = (path) => `${DATABASE}/rooms/${path}.json`;
  const moveKey = (n) => "m" + String(n).padStart(5, "0");

  async function db(method, path, value) {
    const res = await fetch(url(path), value === undefined ? { method } : { method, body: JSON.stringify(value) });
    if (!res.ok) throw new Error(`The room database refused that (${res.status}).`);
    return res.json();
  }

  function pref(store, key) { try { return store.getItem(key); } catch { return null; } }
  function setPref(store, key, value) { try { store.setItem(key, value); } catch { /* storage unavailable */ } }

  let code = new URLSearchParams(location.search).get("room");   // the room this page is in
  let room = null;                         // the database's copy, kept up to date by the stream
  let seat = null;                         // the seat this tab plays
  let applied = 0;                         // how many of the room's moves the engine has played
  let latest = null;                       // the engine's last answer
  let chain = Promise.resolve();           // one engine call at a time, in order
  let stopped = false;                     // drifted apart: don't play on
  let sending = false;                     // our own move is on its way: it's played once, by /api/act
  let quiet = false;                       // replaying the room on arrival: nothing to watch

  const seatsTaken = () => (room && room.seats) || {};
  const moveAt = (n) => room && room.moves && room.moves[moveKey(n)];

  function label(i) {
    const color = latest ? latest.players[i].name : "";
    if (!room.setup.humans.includes(i)) return `${color} (bot)`;
    const name = seatsTaken()["s" + i];
    return name ? `${name} (${color})` : `${color} (empty seat)`;
  }

  function fail(message) {
    stopped = true;
    $("roomInfo").textContent = message;
    $("roomInfo").classList.add("room-error");
  }

  // --- following the room ----------------------------------------------------

  function setPath(path, value) {          // apply one change from the stream to our copy
    const keys = path.split("/").filter(Boolean);
    if (!keys.length) { room = value; return; }
    if (!room) room = {};
    let at = room;
    for (const k of keys.slice(0, -1)) at = at[k] = at[k] || {};
    if (value === null) delete at[keys[keys.length - 1]]; else at[keys[keys.length - 1]] = value;
  }

  let stream = null;
  function follow(onChange) {
    stream = new EventSource(url(code));
    stream.onerror = () => {               // a dropped connection reconnects by itself; this one won't
      if (stream.readyState === EventSource.CLOSED) { fail("Can't reach the room database."); onChange(); }
    };
    stream.addEventListener("put", (e) => {
      const { path, data } = JSON.parse(e.data);
      setPath(path, data);
      onChange();
    });
    stream.addEventListener("patch", (e) => {
      const { path, data } = JSON.parse(e.data);
      for (const [k, v] of Object.entries(data)) setPath(`${path}/${k}`, v);
      onChange();
    });
  }

  function checkFingerprint(move, n) {
    if (latest.digest && move.before !== latest.digest) {
      fail(`Out of sync at move ${n + 1}: your browser's game has drifted from ${label(move.seat)}'s. Start a new room.`);
      return false;
    }
    return true;
  }

  // Play whatever new moves have arrived, in order, passing each resulting state to the page.
  function catchUp() {
    if (!latest) return chain;             // still choosing a seat: enter() catches up afterwards
    chain = chain.then(async () => {
      while (!stopped && !sending && moveAt(applied)) {
        const move = moveAt(applied);
        if (!checkFingerprint(move, applied)) break;
        latest = await window.retconEngine("/api/act", { i: move.i, seat: move.seat });
        applied += 1;
        if (!quiet) window.retconPush(latest);
      }
      if (!quiet) window.retconRefresh();
    }).catch((e) => fail(e.message));
    return chain;
  }

  // --- the seat picker -------------------------------------------------------

  function chooseSeat() {
    const name = $("roomName");
    name.value = pref(localStorage, "retcon.name") || "";
    return new Promise((resolve) => {
      const seats = $("roomSeats");
      seats.innerHTML = "";
      const colors = ["Red", "Blue", "Green", "Gold"];
      for (const i of room.setup.humans) {
        const taken = seatsTaken()["s" + i];
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = taken ? `Rejoin as ${taken} (${colors[i]})` : `Take ${colors[i]}`;
        b.className = taken ? "ghost" : "";
        b.onclick = () => {
          const typed = name.value.trim() || taken || colors[i];
          setPref(localStorage, "retcon.name", typed);
          $("roomDialog").close();
          resolve([i, typed]);
        };
        seats.appendChild(b);
      }
      $("roomDialog").oncancel = (e) => e.preventDefault();
      $("roomDialog").showModal();
    });
  }

  // --- entering a room -------------------------------------------------------

  function showBar() {
    $("roomBar").classList.remove("hidden");
    $("roomInfo").textContent = `Room ${code}`;
    $("roomCopy").onclick = async () => {
      try { await navigator.clipboard.writeText(location.href); $("roomCopy").textContent = "Copied"; }
      catch { prompt("Send your friends this link:", location.href); }
    };
  }

  function loadRoom() {
    return new Promise((resolve) => {
      let waiting = true;
      follow(() => {
        if (waiting) { waiting = false; resolve(); } else catchUp();
      });
    });
  }

  async function enter() {
    showBar();
    $("status").textContent = "Joining the room…";
    await loadRoom();
    if (!room || !room.setup) { fail(`There's no room ${code}. Check the link.`); return { none: true }; }
    if (room.version !== VERSION) {
      fail(`Room ${code} is playing v${room.version} and this page is v${VERSION}. Reload the page, or start a new room.`);
      return { none: true };
    }
    const seatKey = `retcon.seat.${code}`;
    const remembered = pref(sessionStorage, seatKey);          // this tab, reloaded
    if (remembered !== null && seatsTaken()["s" + remembered]) seat = Number(remembered);
    else {
      const [i, name] = await chooseSeat();
      seat = i;
      setPref(sessionStorage, seatKey, String(i));
      await db("PUT", `${code}/seats/s${i}`, name);
      setPath(`seats/s${i}`, name);
    }
    $("status").textContent = "Loading the game (a few seconds the first time)…";
    latest = await window.retconEngine("/api/new", { ...room.setup, human: seat });
    quiet = true;
    await catchUp();
    quiet = false;
    latest.frames = [];                    // nothing to watch: you've just arrived
    return latest;
  }

  function leave() {
    if (stream) stream.close();
    code = room = latest = seat = null;
    applied = 0; stopped = false; sending = false;
    $("roomBar").classList.add("hidden");
    $("roomInfo").classList.remove("room-error");
  }

  async function create(body) {
    leave();
    const { humans, name, ...setup } = body;
    if (setup.seed === null) setup.seed = Math.floor(Math.random() * 1000000);
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    do {
      code = Array.from({ length: 5 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");
    } while (await db("GET", code));
    setup.humans = Array.from({ length: humans }, (_, i) => i);
    await db("PUT", code, {
      version: VERSION, created: Date.now(), setup, seats: { s0: name }, moves: {},
    });
    setPref(localStorage, "retcon.name", name);
    setPref(sessionStorage, `retcon.seat.${code}`, "0");
    const next = new URL(location.href);
    next.searchParams.set("room", code);
    history.pushState(null, "", next);
    return enter();
  }

  // --- the page's calls --------------------------------------------------------

  window.retconApi = async (path, body) => {
    if (path === "/api/new" && body.humans > 1) return create(body);
    if (path === "/api/new" && code) {     // a solo game, leaving the room
      leave();
      const next = new URL(location.href);
      next.searchParams.delete("room");
      history.pushState(null, "", next);
    }
    if (!code) {
      const { humans, name, ...setup } = body || {};
      return solo(path, body === undefined ? undefined : setup);
    }
    if (path === "/api/state") return latest || enter();
    if (path === "/api/act") {             // say so first, then play it: nothing happens that the room doesn't know
      if (stopped) throw new Error("This room's game has stopped: start a new one.");
      await chain;
      const n = applied;
      if (moveAt(n)) throw new Error("Someone just played from this seat.");
      const move = { seat, i: body.i, before: latest.digest };
      sending = true;
      try { await db("PUT", `${code}/moves/${moveKey(n)}`, move); }
      catch (e) { sending = false; throw e; }
      setPath(`moves/${moveKey(n)}`, move);
      const run = chain.then(async () => {
        latest = await window.retconEngine("/api/act", { i: move.i, seat });
        applied = n + 1;
        sending = false;
        return latest;
      });
      chain = run.then(() => {}, (e) => fail(e.message));
      return run;
    }
    throw new Error("not available in a room");
  };

  window.retconRooms = { label: (i) => (code && room && latest ? label(i) : null) };

  // what the new-game dialog can do with a database behind it
  document.querySelectorAll(".online-only").forEach((e) => e.classList.remove("hidden"));
  const form = $("newForm");
  form.elements.name.value = pref(localStorage, "retcon.name") || "";
})();
