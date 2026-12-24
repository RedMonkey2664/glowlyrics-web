// The browser half of GlowLyrics: signs in to Spotify, watches what it plays,
// fetches lyrics and cover art, and hands it all to the program as messages
// (see src/web.rs). Everything is kept in this browser; there is no server.
"use strict";
(() => {
  const SCOPES = "user-read-currently-playing user-read-playback-state user-modify-playback-state";
  const REDIRECT = location.origin + location.pathname;
  const $ = (id) => document.getElementById(id);
  const store = {
    get: (k) => localStorage.getItem("glow." + k),
    set: (k, v) => localStorage.setItem("glow." + k, v),
    drop: (k) => localStorage.removeItem("glow." + k),
  };
  const now = () => Date.now() / 1000;

  // ---- messages to and from the program ----

  const queue = [{ type: "zone", minutes: -new Date().getTimezoneOffset() }];
  const encode = (text) => new TextEncoder().encode(text);
  let held = null;
  let pixels = null;

  function take(what) {
    held = null;
    if (what === 0 && queue.length) {
      const message = queue.shift();
      pixels = message.pixels || pixels;
      delete message.pixels;
      held = encode(JSON.stringify(message));
    } else if (what === 1) {
      const saved = store.get("settings");
      held = saved ? encode(saved) : null;
    } else if (what === 2) {
      held = pixels;
      pixels = null;
    } else if (what === 3 && sound.length) {
      const all = new Float32Array(sound.reduce((n, chunk) => n + chunk.length, 0));
      sound.reduce((at, chunk) => (all.set(chunk, at), at + chunk.length), 0);
      sound = [];
      held = new Uint8Array(all.buffer);
    }
    return held ? held.length : 0;
  }

  function receive(message) {
    if (message.do === "save") store.set("settings", message.settings);
    else if (message.do === "lyrics") lyrics(message);
    else control(message);
  }

  miniquad_add_plugin({
    name: "glow",
    version: 1,
    register_plugin(imports) {
      imports.env.glow_take = take;
      imports.env.glow_copy = (ptr) => new Uint8Array(wasm_memory.buffer, ptr, held.length).set(held);
      imports.env.glow_send = (ptr, len) => {
        const bytes = new Uint8Array(wasm_memory.buffer, ptr, len).slice();
        receive(JSON.parse(new TextDecoder().decode(bytes)));
      };
    },
  });

  // ---- hearing the beat ----

  // A browser cannot listen to what the device plays, only to the room.
  let microphone = null;
  let sound = [];

  async function listen() {
    if (microphone) return stopListening();
    // Made before any waiting, while the tap still counts as the user's.
    const context = new AudioContext();
    try {
      if (navigator.audioSession) navigator.audioSession.type = "play-and-record";
      // The phone-call filters would flatten exactly the hits being listened for.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const node = context.createScriptProcessor(1024, 1, 1);
      let peak = 0.05;
      node.onaudioprocess = (event) => {
        const samples = event.inputBuffer.getChannelData(0);
        // A room is much quieter than the sound card, so bring it up to the
        // level the drum detector expects, slowly enough to keep each hit.
        peak = samples.reduce((top, x) => Math.max(top, Math.abs(x)), peak * 0.995);
        const gain = Math.min(20, 0.5 / peak);
        sound.push(samples.map((x) => x * gain));
        if (sound.length > 50) sound.shift();
      };
      context.createMediaStreamSource(stream).connect(node);
      node.connect(context.destination);
      await context.resume();
      microphone = { context, stream, node };
      queue.push({ type: "microphone", rate: context.sampleRate });
      $("listen").textContent = "Stop listening";
      $("listen").setAttribute("aria-pressed", "true");
      note("Listening. If Spotify paused, press play again.");
    } catch {
      context.close();
      note("Could not use the microphone.");
    }
  }

  function stopListening() {
    if (!microphone) return;
    microphone.node.onaudioprocess = null;
    microphone.stream.getTracks().forEach((track) => track.stop());
    microphone.context.close();
    microphone = null;
    sound = [];
    if (navigator.audioSession) navigator.audioSession.type = "auto";
    queue.push({ type: "microphone", rate: 0 });
    $("listen").textContent = "Listen for beats";
    $("listen").setAttribute("aria-pressed", "false");
  }

  // ---- keeping it smooth ----

  let gaps = [];
  let before = 0;
  function watchFrames(time) {
    const gap = time - before;
    before = time;
    // Long gaps mean the page was in the background, not that drawing is slow.
    if (gap < 250) gaps.push(gap);
    if (gaps.length === 180) {
      gaps.sort((a, b) => a - b);
      if (gaps[90] > 22 && glowScale > 1) {
        glowScale = 1;
        dispatchEvent(new Event("resize"));
      }
      gaps = [];
    }
    requestAnimationFrame(watchFrames);
  }
  requestAnimationFrame(watchFrames);

  // ---- lyrics ----

  async function lyrics({ id, artist, title }) {
    const query = new URLSearchParams({ track_name: title, artist_name: artist });
    let body = null;
    try {
      const reply = await fetch("https://lrclib.net/api/search?" + query, { signal: AbortSignal.timeout(12000) });
      if (reply.ok) body = await reply.text();
    } catch {
      // The program says it could not reach lrclib.
    }
    queue.push({ type: "lyrics", id, body });
  }

  // ---- signing in (Authorization Code with PKCE, so no secret is needed) ----

  const base64url = (bytes) =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const random = (n) => base64url(crypto.getRandomValues(new Uint8Array(n)));

  async function signIn(client) {
    const verifier = random(64);
    const state = random(16);
    const digest = await crypto.subtle.digest("SHA-256", encode(verifier));
    store.set("client", client);
    store.set("verifier", verifier);
    store.set("state", state);
    location.assign("https://accounts.spotify.com/authorize?" + new URLSearchParams({
      client_id: client,
      response_type: "code",
      redirect_uri: REDIRECT,
      scope: SCOPES,
      state,
      code_challenge_method: "S256",
      code_challenge: base64url(new Uint8Array(digest)),
    }));
  }

  async function tokens(fields) {
    const reply = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: store.get("client"), ...fields }),
    });
    const data = await reply.json();
    if (!reply.ok) {
      const error = new Error(data.error_description || data.error || "Spotify refused the sign-in");
      error.refused = reply.status === 400;
      throw error;
    }
    store.set("access", data.access_token);
    store.set("expires", now() + data.expires_in - 60);
    if (data.refresh_token) store.set("refresh", data.refresh_token);
  }

  let renewing = null;
  function renew() {
    renewing ||= tokens({ grant_type: "refresh_token", refresh_token: store.get("refresh") })
      .finally(() => (renewing = null));
    return renewing;
  }

  function signOut(why) {
    for (const k of ["access", "refresh", "expires", "verifier", "state"]) store.drop(k);
    stopListening();
    queue.push({ type: "nothing" });
    showSignIn(why);
  }

  async function finishSignIn() {
    const asked = new URLSearchParams(location.search);
    if (!asked.has("code") && !asked.has("error")) return;
    history.replaceState(null, "", REDIRECT);
    if (asked.has("error")) throw new Error("Spotify sign-in was cancelled");
    if (asked.get("state") !== store.get("state")) throw new Error("Sign-in expired. Please connect again");
    await tokens({
      grant_type: "authorization_code",
      code: asked.get("code"),
      redirect_uri: REDIRECT,
      code_verifier: store.get("verifier"),
    });
  }

  // ---- the player ----

  async function spotify(path, method = "GET") {
    if (now() > Number(store.get("expires"))) await renew();
    const call = () => fetch("https://api.spotify.com/v1/me/player" + path, {
      method,
      headers: { Authorization: "Bearer " + store.get("access") },
      signal: AbortSignal.timeout(8000),
    });
    let reply = await call();
    if (reply.status === 401) {
      await renew();
      reply = await call();
    }
    return reply;
  }

  let last = null; // the latest reading: id, position, when, playing
  let quietUntil = 0;
  let timer = 0;
  let asking = false;
  // Counts commands, so a reading taken before one is not believed after it.
  let commands = 0;

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(poll, ms);
  }

  async function poll() {
    if (document.hidden || !store.get("refresh") || asking) return;
    if (now() < quietUntil) return schedule((quietUntil - now()) * 1000);
    asking = true;
    let wait = 1000;
    try {
      const before = now();
      const command = commands;
      const reply = await spotify("/currently-playing");
      // The position was read about half way through the round trip.
      const at = (before + now()) / 2;
      if (command !== commands) {
        wait = 300;
      } else if (reply.status === 429) {
        quietUntil = now() + Number(reply.headers.get("Retry-After") || 5);
      } else if (reply.status === 403) {
        note("Spotify said no. The account that owns the app needs Premium, and yours must be listed under its users.");
        wait = 15000;
      } else if (reply.status === 204) {
        last = null;
        queue.push({ type: "nothing" });
        wait = 2000;
      } else if (reply.ok) {
        note("");
        const data = await reply.json();
        read(data, at);
        if (!data.is_playing) wait = 2000;
        // Look again just as the song ends, so the next one starts on time.
        else if (data.item) wait = Math.min(wait, Math.max(300, data.item.duration_ms - data.progress_ms + 150));
      }
    } catch (error) {
      if (error.refused) signOut("Please connect to Spotify again.");
      wait = 4000;
    }
    asking = false;
    schedule(wait);
  }

  function read(data, at) {
    const item = data.item;
    if (!item || item.type !== "track") {
      last = null;
      queue.push({ type: "nothing" });
      return;
    }
    let position = data.progress_ms / 1000;
    if (last && last.id === item.id && last.playing && data.is_playing) {
      // Readings wobble by a few tenths; only a real jump is taken at once.
      const expected = last.position + (at - last.at);
      if (Math.abs(position - expected) < 0.7) position = expected + (position - expected) * 0.3;
    }
    const artist = item.artists[0]?.name || "";
    const track = { title: item.name, artist, duration: item.duration_ms / 1000 };
    const fresh = !last || last.id !== item.id;
    last = { id: item.id, position, at, playing: data.is_playing };
    queue.push({ type: "track", ...track, position, at, playing: data.is_playing });
    if (fresh) cover(item, track);
  }

  async function cover(item, { title, artist }) {
    const images = item.album?.images || [];
    const image = images[1] || images[0];
    if (!image) return;
    try {
      const picture = new Image();
      picture.crossOrigin = "anonymous";
      picture.src = image.url;
      await picture.decode();
      const side = 256;
      const canvas = Object.assign(document.createElement("canvas"), { width: side, height: side });
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(picture, 0, 0, side, side);
      const rgba = new Uint8Array(context.getImageData(0, 0, side, side).data.buffer);
      queue.push({ type: "cover", title, artist, side, pixels: rgba });
    } catch {
      // No picture is fine; the app has colours of its own.
    }
  }

  async function control({ do: what, to }) {
    const playing = last?.playing;
    const [path, method] = {
      toggle: [playing ? "/pause" : "/play", "PUT"],
      next: ["/next", "POST"],
      previous: ["/previous", "POST"],
      seek: ["/seek?position_ms=" + Math.max(0, Math.round(to * 1000)), "PUT"],
    }[what];
    commands += 1;
    last = null;
    try {
      const reply = await spotify(path, method);
      if (reply.status === 404) note("Start playing in Spotify first, then the buttons work.");
    } catch {
      note("Could not reach Spotify.");
    }
    commands += 1;
    schedule(350);
  }

  // ---- the page around the picture ----

  let noteTimer = 0;
  function note(text) {
    $("note").textContent = text;
    $("note").hidden = !text;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => ($("note").hidden = true), 7000);
  }

  function showSignIn(why) {
    $("error").textContent = why || "";
    $("client").value = store.get("client") || "";
    $("redirect").textContent = REDIRECT;
    $("sign-in").hidden = false;
    $("tools").hidden = true;
  }

  function showPlayer() {
    $("sign-in").hidden = true;
    $("tools").hidden = false;
    poll();
  }

  let lock = null;
  async function stayAwake() {
    try {
      if (!document.hidden && (!lock || lock.released)) lock = await navigator.wakeLock?.request("screen");
    } catch {
      // The screen may sleep; nothing else depends on this.
    }
  }

  let fade = 0;
  function showTools() {
    $("tools").classList.add("shown");
    clearTimeout(fade);
    fade = setTimeout(() => $("tools").classList.remove("shown"), 3000);
  }

  $("connect").addEventListener("submit", (event) => {
    event.preventDefault();
    const client = $("client").value.trim();
    if (!/^[0-9a-f]{32}$/i.test(client)) return ($("error").textContent = "A Client ID is 32 letters and digits.");
    signIn(client);
  });
  // The loader takes over copy and paste for the whole page, which would leave
  // the Client ID box unable to receive either. Keep the form's to itself.
  for (const event of ["copy", "cut", "paste"]) $("sign-in").addEventListener(event, (e) => e.stopPropagation());
  $("sooner").addEventListener("click", () => queue.push({ type: "nudge", by: 1 }));
  $("later").addEventListener("click", () => queue.push({ type: "nudge", by: -1 }));
  $("listen").addEventListener("click", listen);
  $("effects").addEventListener("click", () => queue.push({ type: "effects" }));
  $("leave").addEventListener("click", () => signOut());
  for (const event of ["pointerdown", "pointermove"]) addEventListener(event, showTools);
  addEventListener("pointerdown", stayAwake);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      stayAwake();
      poll();
    }
  });

  finishSignIn()
    .then(() => (store.get("refresh") ? showPlayer() : showSignIn()))
    .catch((error) => showSignIn(error.message));
})();
