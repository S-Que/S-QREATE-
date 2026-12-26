// S-Qubed CAD - geometry kernel worker (OpenCascade via replicad). Runs off the UI thread.
import opencascade from './replicad_single.js';
import * as R from './replicad.js';

const NORMAL = { XY: [0, 0, 1], XZ: [0, -1, 0], YZ: [1, 0, 0] };   // replicad plane normals
const UAX = { XY: [1, 0, 0], XZ: [1, 0, 0], YZ: [0, 1, 0] };          // sketch u axis in world
const VAX = { XY: [0, 1, 0], XZ: [0, 0, 1], YZ: [0, 0, 1] };          // sketch v axis in world
const AX = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };
let ready = false;
let cache = [];            // prefix cache: [{key, bodies: Map, sketches: Map, order: []}]

function errText(e, f) {
  if (e && e.message && !/WebAssembly/.test(String(e))) return e.message;
  const what = { fillet: 'Fillet', chamfer: 'Chamfer', shell: 'Shell', extrude: 'Extrude', revolve: 'Revolve', pattern: 'Pattern', mirror: 'Mirror', push: 'Push/pull', import: 'Import' }[f.type] || 'Feature';
  const tip = { fillet: 'the radius may be too large for the neighbouring faces, or the edges conflict', chamfer: 'the distance may be too large for the neighbouring faces', shell: 'the thickness may be too large or the faces cannot be opened' }[f.type] || 'check the inputs';
  return `${what} failed - ${tip}. Try a smaller value or different edges.`;
}
const post = (m, t) => self.postMessage(m, t || []);

async function init(wasmBinary) {
  const t0 = performance.now();
  const oc = await opencascade(wasmBinary ? { wasmBinary } : { locateFile: () => new URL('./replicad_single.wasm', import.meta.url).href });
  R.setOC(oc);
  ready = true;
  post({ type: 'ready', ms: Math.round(performance.now() - t0) });
}

// ---------- sketch ----------
function entityDrawing(e) {
  switch (e.t) {
    case 'rect': {
      let d = e.r > 0 ? R.drawRoundedRectangle(e.w, e.h, Math.min(e.r, e.w / 2 - 1e-3, e.h / 2 - 1e-3)) : R.drawRectangle(e.w, e.h);
      return d.translate(e.cx, e.cy);
    }
    case 'circle': return R.drawCircle(e.d / 2).translate(e.cx, e.cy);
    case 'polygon': return R.drawPolysides(e.d / 2, Math.max(3, Math.round(e.n))).translate(e.cx, e.cy);
    case 'slot': {
      const dx = e.x2 - e.x1, dy = e.y2 - e.y1, L = Math.hypot(dx, dy);
      if (L < 1e-6) return R.drawCircle(e.w / 2).translate(e.x1, e.y1);
      const ang = Math.atan2(dy, dx) * 180 / Math.PI;
      return R.drawRoundedRectangle(L + e.w, e.w, e.w / 2 - 1e-3).rotate(ang).translate((e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2);
    }
    case 'path': {   // lines and arcs; bl[i] = bulge of the piece from pts[i] to the next point
      const P = e.pts, n = P.length; let d = R.draw(P[0]);
      for (let i = 0; i < n; i++) { const a = P[i], b = P[(i + 1) % n], bl = e.bl[i]; if (!bl) { if (i < n - 1) d = d.lineTo(b); continue; } d = d.threePointsArcTo(b, [(a[0] + b[0]) / 2 + (b[1] - a[1]) * bl / 2, (a[1] + b[1]) / 2 - (b[0] - a[0]) * bl / 2]); }
      return d.close();
    }
    case 'poly': {
      if (!e.pts || e.pts.length < 3) throw new Error('Polyline needs 3+ points');
      let p = R.draw(e.pts[0]);
      for (let i = 1; i < e.pts.length; i++) p = p.lineTo(e.pts[i]);
      return p.close();
    }
  }
  throw new Error('Unknown sketch entity ' + e.t);
}
function buildDrawing(f) {
  let d = null;
  for (const e of f.entities || []) {
    if (e.hidden || e.open) continue;   // open lines are references, not area
    const g = entityDrawing(e);
    if (e.op === 'sub') { if (d) d = d.cut(g); }
    else d = d ? d.fuse(g) : g;
  }
  if (!d) throw new Error((f.entities || []).length ? 'No closed shape in this sketch - lines must meet end to end' : 'Sketch is empty');
  return d;
}
const onPlane = (sk) => buildDrawing(sk.feat).sketchOnPlane(sk.plane, sk.offset || 0);

// ---------- references ----------
function nearest(list, p) {
  const v = R.makeVertex(p); let best = null, bd = Infinity;
  for (const e of list) { const d = R.measureDistanceBetween(e, v); if (d < bd) { bd = d; best = e; } }
  return { el: best, d: bd };
}
function resolve(list, refs, what) {
  const out = [];
  for (const r of refs || []) {
    const { el, d } = nearest(list, r.p);
    if (!el || d > (r.tol ?? 4.0)) throw new Error(`${what} reference lost (${d.toFixed(2)} mm away) - reselect it`);
    out.push(el);
  }
  if (!out.length) throw new Error(`Select at least one ${what.toLowerCase()}`);
  return out;
}

// ---------- imported STEP files ----------
const files = new Map();   // file id -> [solid]
async function readStep(id, text) {
  const b = new Uint8Array(text.length); for (let i = 0; i < b.length; i++) b[i] = text.charCodeAt(i) & 255;
  let s; try { s = await R.importSTEP(new Blob([b])); } catch (e) { throw new Error('This file could not be read as STEP'); }
  let solids = [...R.iterTopo(s.wrapped, 'solid')].map(x => R.cast(x)); const n = solids.length;
  if (!n) { const sh = [...R.iterTopo(s.wrapped, 'shell')].map(x => R.cast(x)); for (const x of sh) { try { solids.push(R.makeSolid([x])); } catch (e) { } } }
  if (!solids.length) throw new Error('No solid bodies in this file (it may hold only surfaces or drawings)');
  files.set(id, solids); cache = []; return solids.length;
}

// ---------- features ----------
function getBody(st, name) {
  const n = name || st.order[st.order.length - 1];
  const b = st.bodies.get(n);
  if (!b) throw new Error(n ? `Body "${n}" not found` : 'No body yet');
  return [n, b];
}
function applyOp(st, f, shape) {
  if (f.op === 'new' || !st.order.length) {
    let n = f.bodyName || `Part ${st.order.length + 1}`;
    while (st.bodies.has(n)) n += '′';
    st.bodies.set(n, shape); st.order.push(n); return;
  }
  const [n, b] = getBody(st, f.target);
  let r;
  if (f.op === 'join') r = b.fuse(shape);
  else if (f.op === 'cut') r = b.cut(shape);
  else if (f.op === 'intersect') r = b.intersect(shape);
  else throw new Error('Unknown operation ' + f.op);
  st.bodies.set(n, r);
}
const scl = (v, s) => v.map(x => x * s);
const add = (a, b) => a.map((x, i) => x + b[i]);

function runFeature(st, f) {
  switch (f.type) {
    case 'import': {
      const S = files.get(f.file); if (!S) throw new Error('The imported file is not on this device - import it again');
      S.forEach((x, i) => {
        let c = x.clone(); for (const [k, a] of [['rx', 'X'], ['ry', 'Y'], ['rz', 'Z']]) if (f[k]) c = c.rotate(f[k], [0, 0, 0], AX[a]);
        if (f.x || f.y || f.z) c = c.translate([f.x || 0, f.y || 0, f.z || 0]);
        applyOp(st, { op: 'new', bodyName: (f.fname || 'Import') + (S.length > 1 ? ' ' + (i + 1) : '') }, c);
      }); return;
    }
    case 'sketch': {
      if (!(f.entities || []).length || f.entities.some(e => !e.open)) buildDrawing(f);   // validate now so errors show on this feature; rebuilt fresh on use
      st.sketches.set(f.id, { feat: f, plane: f.plane, offset: f.offset || 0 });
      return;
    }
    case 'extrude': {
      const sk = st.sketches.get(f.sketch); if (!sk) throw new Error('Pick a sketch');
      const d = f.distance; if (!(Math.abs(d) > 1e-6)) throw new Error('Distance must be non-zero');
      const n = NORMAL[sk.plane];
      let s;
      if (f.dir === 'symmetric') s = onPlane(sk).extrude(d).translate(scl(n, -d / 2));
      else s = onPlane(sk).extrude(f.dir === 'reverse' ? -d : d);
      applyOp(st, f, s); return;
    }
    case 'revolve': {
      const sk = st.sketches.get(f.sketch); if (!sk) throw new Error('Pick a sketch');
      const axis = f.axD || (f.axis === 'v' ? VAX[sk.plane] : UAX[sk.plane]);
      const origin = f.axO || scl(NORMAL[sk.plane], sk.offset || 0);
      const s = onPlane(sk).revolve(axis, { origin, angle: f.angle || 360 });
      applyOp(st, f, s); return;
    }
    case 'fillet': case 'chamfer': {
      const [n, b] = getBody(st, f.body);
      const es = resolve(b.edges, f.edges, 'Edge');
      const val = f.type === 'fillet' ? f.radius : f.distance;
      if (!(val > 0)) throw new Error('Size must be > 0');
      const fn = (e) => es.some(t => t.isSame(e)) ? val : null;
      st.bodies.set(n, f.type === 'fillet' ? b.fillet(fn) : b.chamfer(fn));
      return;
    }
    case 'push': {
      const [n, b] = getBody(st, f.body); if (!(f.faces || []).length) throw new Error('Pick a flat face');
      if (Math.abs(f.distance) < 1e-6) return;
      const [fc] = resolve(b.faces, f.faces.slice(0, 1), 'Face'); if (fc.geomType !== 'PLANE') throw new Error('Push/pull needs a flat face');
      const v = fc.normalAt(), d = f.distance, tool = R.basicFaceExtrusion(fc, new R.Vector([v.x * d, v.y * d, v.z * d]));
      st.bodies.set(n, d > 0 ? b.fuse(tool) : b.cut(tool)); return;
    }
    case 'shell': {
      const [n, b] = getBody(st, f.body);
      const fs = resolve(b.faces, f.faces, 'Face');
      const pts = (f.faces || []).map(r => r.p);
      st.bodies.set(n, b.shell(f.thickness, ff => ff.either(pts.map(p => (x) => x.containsPoint(p)))));
      return;
    }
    case 'mirror': {
      const [n, b] = getBody(st, f.body);
      const o = f.offset || 0, origin = f.plane === 'XY' ? [0, 0, o] : f.plane === 'XZ' ? [0, o, 0] : [o, 0, 0];
      const m = b.clone().mirror(f.plane, origin);
      if (f.mode === 'new') applyOp(st, { op: 'new', bodyName: f.bodyName || n + ' mirror' }, m);
      else st.bodies.set(n, b.fuse(m));
      return;
    }
    case 'pattern': {
      const [n, b] = getBody(st, f.body);
      const cnt = Math.max(2, Math.round(f.count || 2));
      let r = b;
      for (let i = 1; i < cnt; i++) {
        let c = b.clone();
        if (f.kind === 'circular') c = c.rotate((f.angle || 360) / (f.angle >= 360 || !f.angle ? cnt : cnt - 1) * i, [0, 0, 0], AX[f.axis] || [0, 0, 1]);
        else c = c.translate(scl(AX[f.axis] || [1, 0, 0], (f.spacing || 10) * i));
        r = r.fuse(c);
      }
      st.bodies.set(n, r); return;
    }
  }
  throw new Error('Unknown feature ' + f.type);
}

function cloneState(s) { return { bodies: new Map(s.bodies), sketches: new Map(s.sketches), order: s.order.slice() }; }

function compute(doc) {
  const feats = doc.features;
  const stop = Math.min(doc.rollback ?? feats.length, feats.length);
  const status = [];
  // find reusable prefix
  let i = 0, st = { bodies: new Map(), sketches: new Map(), order: [] };
  while (i < stop && cache[i] && cache[i].key === JSON.stringify(feats[i])) { st = cache[i]; status.push(cache[i].status); i++; }
  st = cloneState(st);
  cache.length = i;
  for (; i < stop; i++) {
    const f = feats[i];
    const t0 = performance.now();
    let s = { id: f.id, ok: true };
    if (!f.suppressed) {
      try { runFeature(st, f); }
      catch (e) { s = { id: f.id, ok: false, error: errText(e, f) }; }
    } else s.suppressed = true;
    s.ms = Math.round(performance.now() - t0);
    status.push(s);
    cache[i] = { key: JSON.stringify(f), ...cloneState(st), status: s };
  }
  for (let j = stop; j < feats.length; j++) status.push({ id: feats[j].id, rolledBack: true });
  return { st, status };
}

const meshes = new WeakMap();   // unchanged bodies are not meshed again
function regen(doc, opts) {
  const { st, status } = compute(doc);
  const out = [], tr = [];
  for (const name of st.order) {
    const b = st.bodies.get(name);
    try {
      let M = meshes.get(b);
      if (!M) {
        const m = b.mesh({ tolerance: opts.tol || 0.05, angularTolerance: 0.25 }), e = b.meshEdges({ tolerance: opts.tol || 0.05, angularTolerance: 0.25 });
        let vol = 0, area = 0; try { vol = R.measureVolume(b); area = R.measureArea(b); } catch (_) {}
        M = { V: new Float32Array(m.vertices), N: new Float32Array(m.normals), T: new Uint32Array(m.triangles), L: new Float32Array(e.lines), faceGroups: m.faceGroups, edgeGroups: e.edgeGroups, vol, area, bb: b.boundingBox.bounds }; meshes.set(b, M);
      }
      out.push({ name, ...M });   // copied, not transferred: the cached arrays stay here
    } catch (e) { out.push({ name, error: 'Mesh failed: ' + e.message }); }
  }
  const sk = [];
  for (const id of opts.showSketches || []) {
    const s = st.sketches.get(id); if (!s) continue;
    try {
      const list = [], walk = (x) => { if (!x) return; if (Array.isArray(x)) x.forEach(walk); else list.push(x); }, parts = [];
      if (s.feat.entities.some(e => !e.open)) { const w = onPlane(s), wv = w.wires; walk(typeof wv === 'function' ? w.wires() : (wv || w.wire)); }
      const W = (q) => add(add(scl(UAX[s.plane], q[0]), scl(VAX[s.plane], q[1])), scl(NORMAL[s.plane], s.offset));
      for (const e of s.feat.entities) if (e.open) for (let i = 0; i + 1 < e.pts.length; i++) parts.push(...W(e.pts[i]), ...W(e.pts[i + 1]));
      for (const x of list) parts.push(...x.meshEdges({ tolerance: 0.02, angularTolerance: 0.1 }).lines);
      const L = new Float32Array(parts); sk.push({ id, L }); tr.push(L.buffer);
    } catch (e) { sk.push({ id, error: e.message + " @ " + String(e.stack).split("\n").slice(1,4).join(" | ") }); }
  }
  return { msg: { type: 'regen', req: opts.req, status, bodies: out, sketches: sk }, tr };
}

// ---------- interference at a pose ----------
function clash(m) {
  const { st } = compute(m.doc), posed = new Map(), out = [];
  const get = (n) => {
    if (!posed.has(n)) { let s = st.bodies.get(n)?.clone(); if (!s) return null; for (const q of m.moves[n] || []) s = q.t === 'turn' ? s.rotate(q.v, q.p, q.n) : s.translate(q.d); posed.set(n, { s, bb: s.boundingBox.bounds }); }
    return posed.get(n);
  };
  for (const [a, b] of m.pairs) {
    const A = get(a), B = get(b); if (!A || !B) continue;
    if ([0, 1, 2].some(i => A.bb[1][i] < B.bb[0][i] || B.bb[1][i] < A.bb[0][i])) { out.push({ a, b, vol: 0 }); continue; }
    try {
      const x = A.s.intersect(B.s), vol = Math.abs(R.measureVolume(x)), r = { a, b, vol };
      if (m.mesh && vol > 0.05) { const q = x.mesh({ tolerance: 0.1, angularTolerance: 0.3 }); r.V = new Float32Array(q.vertices); r.T = new Uint32Array(q.triangles); }
      out.push(r); x.delete?.();
    } catch (e) { out.push({ a, b, vol: 0, err: e.message || String(e) }); }
  }
  for (const x of posed.values()) x.s.delete?.();
  return { type: 'clash', req: m.req, out };
}

async function exportStep(doc, names) {
  const { st } = compute(doc);
  if (!st.order.length) throw new Error('Nothing to export');
  const shapes = (names && names.length ? names : st.order).map(n => st.bodies.get(n)).filter(Boolean);
  const c = shapes.length === 1 ? shapes[0] : R.makeCompound(shapes);
  return await c.blobSTEP().arrayBuffer();
}

let queue = Promise.resolve();
self.onmessage = (ev) => { queue = queue.then(() => handle(ev.data)); };   // one at a time: reading a STEP file is asynchronous
async function handle(m) {
  try {
    if (m.type === 'init') return await init(m.wasmBinary);
    if (!ready) return post({ type: 'error', req: m.req, error: 'Kernel not ready' });
    if (m.type === 'regen') { const { msg, tr } = regen(m.doc, m); return post(msg, tr); }
    if (m.type === 'file') { try { return post({ type: 'file', id: m.id, n: files.has(m.id) ? files.get(m.id).length : await readStep(m.id, m.text) }); } catch (e) { return post({ type: 'file', id: m.id, error: e.message || 'This file could not be read' }); } }
    if (m.type === 'clash') { try { return post(clash(m)); } catch (e) { return post({ type: 'clash', req: m.req, error: e.message || String(e) }); } }
    if (m.type === 'reset') { cache = []; return post({ type: 'reset', req: m.req }); }
    if (m.type === 'step') { const buf = await exportStep(m.doc, m.names); return post({ type: 'step', req: m.req, buf }, [buf]); }
  } catch (e) { post({ type: 'error', req: m.req, error: (e && e.message) || String(e) }); }
}
