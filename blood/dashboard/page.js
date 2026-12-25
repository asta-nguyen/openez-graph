// What the WebAssembly dashboard cannot do itself: talk to the API, know the address and the clock, copy text, and
// offer text areas and a password field, which the UI library does not have. Everything else is in app/*.blood.
const REPLY = 0,
  ADDRESS = 1,
  SLOT = 2,
  SETUP = 3,
  LETTERS = 4;
const PICTURE = 1,
  LOGO = 8;
const token = document.querySelector('meta[name="openez-token"]')?.content ?? "";
const surface = document.getElementById("surface");
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
const slots = new Map();
let send,
  wasm,
  handle,
  buffer = { at: 0, size: 0 },
  waiting = false,
  picture;

function room(size) {
  if (size > buffer.size) {
    if (buffer.at) wasm.blood_free(buffer.at, buffer.size);
    buffer = { at: wasm.blood_alloc(size, 16) >>> 0, size };
  }
  return buffer.at;
}

function tell(kind, id, status, text) {
  const bytes = encoder.encode(text);
  const at = room(Math.max(bytes.length, 1));
  new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes);
  wasm.app_tell(handle, kind, BigInt(id), status, at, bytes.length);
  send();
}

function next() {
  let length = wasm.app_next(handle, room(4096), buffer.size) >>> 0;
  if (length > buffer.size) length = wasm.app_next(handle, room(length), length) >>> 0;
  return length
    ? JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, buffer.at, length)))
    : null;
}

async function ask({ id, method, path, body }) {
  const headers = { "X-Openez-Token": token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let status = 0,
    text;
  try {
    const answer = await fetch(path, { method, headers, body });
    text = await answer.text();
    status = answer.status;
  } catch {
    text = "The dashboard server does not answer. Is `openez serve --web` still running?";
  }
  tell(REPLY, id, status, text);
}

function theme(light) {
  document.documentElement.classList.toggle("light", light);
}

function fill({ slot, secret, label, hint, value }) {
  let e = slots.get(slot);
  if (!e) {
    e = document.createElement(secret ? "input" : "textarea");
    if (secret) {
      e.type = "password";
      e.autocomplete = "off";
    }
    e.className = secret ? "slot secret" : "slot";
    e.spellcheck = false;
    e.hidden = true;
    e.addEventListener("input", () => tell(SLOT, slot, 0, e.value));
    // The page behind must not take a drag, a wheel turn or a key meant for this field.
    for (const kind of ["pointerdown", "pointermove", "wheel", "keydown"])
      e.addEventListener(kind, (x) => x.stopPropagation());
    surface.append(e);
    slots.set(slot, e);
  }
  e.setAttribute("aria-label", label);
  e.placeholder = hint;
  e.value = value;
}

function act(m) {
  if (m.id !== undefined) ask(m);
  else if (m.go !== undefined) history.pushState(null, "", m.go);
  else if (m.slot !== undefined) fill(m);
  else if (m.copy !== undefined) navigator.clipboard?.writeText(m.copy).catch(() => {});
  else if (m.theme !== undefined) {
    theme(m.theme === "light");
    try {
      localStorage.setItem("theme", m.theme);
    } catch {}
  }
}

// Puts an element where the UI left room for it.
function place(e, slot) {
  e.hidden = !slot;
  if (!slot) return;
  const [x, y, w, h] = slot.rect,
    [cx, cy, cw, ch] = slot.clip;
  Object.assign(e.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
  // A field that has been scrolled half out of the page is cut off there.
  e.style.clipPath =
    cw > 0 && ch > 0
      ? `inset(${Math.max(0, cy - y)}px ${Math.max(0, x + w - cx - cw)}px ${Math.max(0, y + h - cy - ch)}px ${Math.max(0, cx - x)}px)`
      : "";
}

function draw() {
  waiting = false;
  if (picture.hidden) return;
  const w = picture.clientWidth,
    h = picture.clientHeight,
    scale = Math.min(devicePixelRatio || 1, 2);
  if (!w || !h) return;
  const state = wasm.app_picture(handle, w, h, scale);
  if (state & 2) {
    const wide = Math.floor(w * scale),
      high = Math.floor(h * scale);
    const at = room(wide * high * 4);
    if (wasm.app_pixels(handle, at, wide * high) >>> 0 === wide * high) {
      if (picture.width !== wide || picture.height !== high) {
        picture.width = wide;
        picture.height = high;
      }
      picture
        .getContext("2d")
        .putImageData(
          new ImageData(new Uint8ClampedArray(wasm.memory.buffer, at, wide * high * 4), wide, high),
          0,
          0,
        );
    }
  }
  if (state) send();
}

// The fonts of render.js, in its order, and the widths of their letters from the space to `~` for a size of 1.
const FACES = [
  "400 {s}px system-ui,sans-serif",
  "500 {s}px system-ui,sans-serif",
  "600 {s}px system-ui,sans-serif",
  "700 {s}px system-ui,sans-serif",
  "400 {s}px ui-monospace,SFMono-Regular,Menlo,monospace",
  "300 {s}px system-ui,sans-serif",
  "400 {s}px ui-monospace,SFMono-Regular,Menlo,monospace",
];
const FIRST = 32,
  COUNT = 95,
  LINE = 1.4;
let widths = [];

function measure() {
  const ink = document.createElement("canvas").getContext("2d");
  widths = FACES.flatMap((face) => {
    ink.font = face.replace("{s}", "100");
    return Array.from({ length: COUNT }, (_, i) =>
      Math.fround(Math.ceil(ink.measureText(String.fromCharCode(FIRST + i)).width * 10) / 1000),
    );
  });
  return widths;
}

function letter(face, c) {
  if (c < FIRST || c >= FIRST + COUNT)
    return c >= 0x1100 && !(c >= 0x2000 && c < 0x2e80) ? 1 : Math.fround(0.6);
  return widths[face * COUNT + c - FIRST] ?? Math.fround(0.54);
}

// The lines of a text: the same rule, with the same rounding, as Letters.each_line in app/letters.blood.
function wrap(text, face, room) {
  const add = (a, b) => Math.fround(a + b),
    lines = [],
    space = letter(face, FIRST);
  for (const part of text.split("\n")) {
    let cur = 0,
      line = "";
    part.split(" ").forEach((word, i) => {
      const letters = [...word];
      const need = letters.reduce((sum, c) => add(sum, letter(face, c.codePointAt(0))), 0);
      if (i > 0) {
        const next = add(cur, add(space, need));
        if (next <= room) {
          cur = next;
          line += ` ${word}`;
          return;
        }
        lines.push(line);
        cur = 0;
        line = "";
      }
      if (need <= room) {
        cur = need;
        line = word;
        return;
      }
      for (const c of letters) {
        const one = letter(face, c.codePointAt(0));
        if (cur > 0 && add(cur, one) > room) {
          lines.push(line);
          cur = 0;
          line = "";
        }
        cur = add(cur, one);
        line += c;
      }
    });
    lines.push(line);
  }
  return lines;
}

// The host calls these: once when the window is open, then after each frame.
globalThis.openez = {
  ready(sender, ui) {
    send = sender;
    wasm = ui.e;
    handle = ui.handle;
    picture = document.createElement("canvas");
    picture.id = "picture";
    picture.hidden = true;
    surface.prepend(picture);
    const logo = document.createElement("img");
    logo.src = "logo.png";
    logo.alt = "";
    logo.className = "slot";
    logo.hidden = true;
    surface.append(logo);
    slots.set(LOGO, logo);
    let light = false;
    try {
      light = localStorage.getItem("theme") === "light";
    } catch {}
    theme(light);
    queueMicrotask(() => {
      tell(LETTERS, 0, 0, JSON.stringify(measure()));
      tell(SETUP, 0, 0, JSON.stringify({ light, zone: zone() }));
      tell(ADDRESS, 0, 0, location.pathname + location.search);
    });
    addEventListener("popstate", () => tell(ADDRESS, 0, 0, location.pathname + location.search));
  },
  text(ink, { text, face, size, align, x, y, w, h }, scale) {
    const high = size * LINE;
    // A hair more room than the box has, for what was lost when the layout divided by the size.
    const lines = h < 1.5 * high ? [text] : wrap(text, face, Math.fround(w / size + 0.001));
    const top = y + h / 2 - ((lines.length - 1) * high) / 2;
    lines.forEach((line, i) =>
      ink.fillText(
        line,
        x + ((align & 3) * w) / 2,
        Math.round((top + i * high) * scale) / scale,
        w,
      ),
    );
  },
  frame(frame) {
    if (!picture) return;
    const at = (id) =>
      frame.surfaces.findLast((s) => s.slotId === id && s.visible && (s.overlay || !frame.modal));
    for (const [id, e] of slots) place(e, at(id));
    place(
      picture,
      frame.surfaces.find((s) => s.slotId === PICTURE && s.visible),
    );
    if (!picture.hidden && !waiting) {
      waiting = true;
      requestAnimationFrame(draw);
    }
    for (let m = next(); m; m = next()) act(m);
  },
};

// When the user's clock changed its distance from UTC, to the hour: [from, minutes behind UTC].
function zone() {
  const HOUR = 3600000,
    out = [];
  const end = Date.now() + 370 * 24 * HOUR;
  for (let t = Date.UTC(2024, 0, 1); t < end; t += 24 * HOUR) {
    const minutes = new Date(t).getTimezoneOffset();
    if (out.length && out.at(-1)[1] === minutes) continue;
    let from = t;
    if (out.length) while (new Date(from - HOUR).getTimezoneOffset() === minutes) from -= HOUR;
    out.push([out.length ? from : 0, minutes]);
  }
  return out;
}

import("./host.js");
