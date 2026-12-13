import { SIM_FORBIDDEN_CODE, SIM_FORBIDDEN_FUNCTION } from '../normalize.ts';
import { MKX_MAX_BYTES, MKX_SYM_KEY_RE } from './parser.ts';
import { filterSimPatch, SIM_CHANNEL } from './sim.ts';

// Embedded in the existing opaque shell. No model text is interpolated into the HTML response.
export const SIM_SHELL = String.raw`
function mountSim(init, send) {
  "use strict";
  const { width, height, fps, script, bind } = init;
  const filterPatch = ${filterSimPatch};
  const filter = (value, allowed) => filterPatch(value, allowed, ${MKX_SYM_KEY_RE});
  const emit = (action, patch) => send({ type: "${SIM_CHANNEL}", action, patch });
  let failed = false;
  let running = false;
  let frame = null;
  function pause() {
    running = false;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }
  function fail() {
    if (failed) return;
    failed = true;
    pause();
    emit("error");
  }
  const size = n => Number.isInteger(n) && n >= 1 && n <= 4096;
  if (!size(width) || !size(height) || !size(fps) || fps > 60 ||
      (bind !== undefined && !Array.isArray(bind)) ||
      typeof script !== "string" || script.length > ${MKX_MAX_BYTES} ||
      new TextEncoder().encode(script).length > ${MKX_MAX_BYTES} ||
      ${SIM_FORBIDDEN_CODE}.test(script) || ${SIM_FORBIDDEN_FUNCTION}.test(script)) {
    fail();
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.style.cssText = "display:block;width:100vw;height:100vh;touch-action:none";
  document.body.style.margin = "0";
  document.body.replaceChildren(canvas);
  const raw = canvas.getContext("2d");
  if (!raw) {
    fail();
    return;
  }
  // A facade, never a proxy around the native context. No canvas, DOM objects or inherited methods.
  const ctx = Object.create(null);
  const methods = [
    "save", "restore", "scale", "translate", "rotate", "transform", "setTransform", "resetTransform",
    "clearRect", "fillRect", "strokeRect", "beginPath", "closePath", "moveTo", "lineTo", "arc", "arcTo",
    "quadraticCurveTo", "bezierCurveTo", "ellipse", "rect", "roundRect", "fill", "stroke", "clip",
    "fillText", "strokeText", "setLineDash", "isPointInPath", "isPointInStroke"
  ];
  for (const key of methods) ctx[key] = (...args) => raw[key](...args);
  ctx.measureText = text => Object.freeze({ width: raw.measureText(text).width });
  const props = ["fillStyle", "strokeStyle", "lineWidth", "lineCap", "lineJoin", "lineDashOffset",
    "globalAlpha", "globalCompositeOperation", "font", "textAlign", "textBaseline", "shadowBlur",
    "shadowColor", "shadowOffsetX", "shadowOffsetY", "miterLimit"];
  for (const key of props) {
    Object.defineProperty(ctx, key, {
      get: () => raw[key],
      set: value => {
        if (typeof value === "string" || Number.isFinite(value)) raw[key] = value;
      }
    });
  }
  Object.freeze(ctx);
  let pointer = Object.freeze({ x: 0, y: 0, down: false });
  for (const event of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture"]) {
    canvas.addEventListener(event, e => {
      if (event === "pointerdown") canvas.setPointerCapture(e.pointerId);
      const box = canvas.getBoundingClientRect();
      const down = event === "pointerdown" || (event === "pointermove" && pointer.down);
      pointer = Object.freeze({ x: (e.clientX - box.left) * width / box.width, y: (e.clientY - box.top) * height / box.height, down });
    });
  }

  let theme = Object.freeze(filter(init.theme));
  let symbols = Object.freeze(filter(init.state, bind));
  let pending = Object.create(null);
  let time = 0;
  let state;
  const sim = Object.freeze({
    width, height, fps,
    get time() { return time; },
    get pointer() { return pointer; },
    get sym() { return symbols; },
    setState(patch) {
      const clean = filter(patch, bind);
      Object.assign(pending, clean);
      symbols = Object.freeze({ ...symbols, ...clean });
    }
  });
  let reset, step, draw;
  let slow = 0;
  let due = 0;
  function paint() {
    draw(ctx, state, sim, theme);
    if (Object.keys(pending).length) {
      emit("state", pending);
      pending = Object.create(null);
    }
  }
  function restart() {
    time = 0;
    slow = 0;
    state = Object.assign(Object.create(null), symbols);
    raw.reset();
    raw.fillStyle = raw.strokeStyle = theme.onSurface;
    reset(state, sim);
    paint();
  }
  function advance() {
    const start = performance.now();
    step(1 / fps, state, sim);
    time += 1 / fps;
    paint();
    slow = performance.now() - start > 50 ? slow + 1 : 0;
    if (slow >= 10) {
      pause();
      emit("slow");
    }
  }
  function tick(now) {
    frame = null;
    try {
      if (now + 0.5 >= due) {
        const interval = 1000 / fps;
        due = (due && now - due < interval ? due : now) + interval;
        advance();
      }
      if (running) frame = requestAnimationFrame(tick);
    } catch {
      fail();
    }
  }
  function play() {
    if (running || failed) return;
    slow = 0;
    due = 0;
    running = true;
    frame = requestAnimationFrame(tick);
  }

  // An inline module supplies strict, private bindings and undefined 'this'. Shadow the realm's
  // ambient names in the outer module scope so user bindings (e.g. length, name) never collide.
  const safe = new Set(["undefined", "NaN", "Infinity", "Math", "Number", "String", "Boolean",
    "Array", "Object", "JSON", "Map", "Set", "Float32Array", "Float64Array", "Uint8Array",
    "Int32Array", "parseFloat", "parseInt", "isFinite", "isNaN", "Error", "RangeError", "TypeError"]);
  const hidden = new Set();
  for (let target = window; target; target = Object.getPrototypeOf(target)) {
    for (const key of Object.getOwnPropertyNames(target)) {
      if (/^[a-zA-Z_$][\w$]*$/.test(key) && !safe.has(key) && key !== "eval" && key !== "arguments") hidden.add(key);
    }
  }
  for (const key of safe) {
    const value = window[key];
    if (value?.prototype) Object.freeze(value.prototype);
    Object.freeze(value);
  }
  Object.freeze(Function.prototype);
  const module = document.createElement("script");
  module.type = "module";
  module.onerror = fail;
  window.__mkRegister = (a, b, c) => {
    delete window.__mkRegister;
    module.remove();
    if (failed || ![a, b, c].every(fn => typeof fn === "function")) return fail();
    reset = a;
    step = b;
    draw = c;
    try {
      restart();
      emit("ready");
      play();
    } catch {
      fail();
    }
  };
  module.textContent =
    "let " + [...hidden].join(",") + ";\n(() => {\n" + script + "\n;__mkRegister(onReset,onStep,onDraw);\n})();";
  document.head.appendChild(module);

  return msg => {
    if (failed) return;
    try {
      if (msg.action === "state") {
        const patch = filter(msg.patch, bind);
        symbols = Object.freeze({ ...symbols, ...patch });
        if (state) Object.assign(state, patch);
      } else if (msg.action === "theme") {
        const ink = theme.onSurface?.toLowerCase();
        theme = Object.freeze(filter(msg.theme));
        if (ink && raw.fillStyle === ink) raw.fillStyle = theme.onSurface;
        if (ink && raw.strokeStyle === ink) raw.strokeStyle = theme.onSurface;
      } else if (!state) return;
      else if (msg.action === "snapshot" && Array.isArray(init.captureKeys)) {
        const snapshot = Object.create(null);
        const scalar = v => Number.isFinite(v) || typeof v === "boolean";
        for (const key of init.captureKeys) {
          const value = state[key] ?? symbols[key];
          if (scalar(value)) snapshot[key] = value;
          else if (Array.isArray(value) && value.length <= 32 && value.every(scalar)) snapshot[key] = value.slice();
        }
        return emit("snapshot", { state: snapshot, elapsedSec: time });
      }
      else if (msg.action === "pause") return pause();
      else if (msg.action === "play") return play();
      else if (msg.action === "reset") return restart();
      else if (msg.action === "step") {
        pause();
        return advance();
      } else return;
      if (state) paint();
    } catch {
      fail();
    }
  };
}
`;
