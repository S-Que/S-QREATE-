// S-Qubed CAD - UI, document model, viewer. Geometry runs in kernel-worker.js (OpenCascade).
import * as THREE from 'three';
import { OrbitControls } from './OrbitControls.js';
import * as SK from './sketch-solver.js';
import * as MO from './motion.js';

const $ = (s, r = document) => r.querySelector(s);
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, ''); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
};
const rid = (p) => p + Math.random().toString(36).slice(2, 7);
const clone = (o) => JSON.parse(JSON.stringify(o));

// ============================== document ==============================
const FINISH = new Set(['fillet', 'chamfer']);
const TYPES = {
  sketch: { label: 'Sketch', ic: '▭' }, extrude: { label: 'Extrude', ic: '⬒' }, revolve: { label: 'Revolve', ic: '◐' },
  push: { label: 'Push/pull', ic: '⇕' }, mirror: { label: 'Mirror', ic: '⧓' }, pattern: { label: 'Pattern', ic: '∷' }, shell: { label: 'Shell', ic: '▢' },
  fillet: { label: 'Fillet', ic: '◜' }, chamfer: { label: 'Chamfer', ic: '◺' }, import: { label: 'Import STEP', ic: '⇩' },
};
const NUMKEYS = new Set(['offset', 'cx', 'cy', 'w', 'h', 'r', 'd', 'n', 'x1', 'y1', 'x2', 'y2', 'distance', 'angle', 'radius', 'thickness', 'count', 'spacing', 'b', 'x', 'y', 'z', 'rx', 'ry', 'rz']);
const DENS = { PETG: 1.27, PLA: 1.24, 'PLA-CF': 1.30, ABS: 1.05, Aluminium: 2.70, Steel: 7.85, Brass: 8.5 };

let doc = newDoc();
function newDoc() { return { v: 1, name: 'Untitled', material: 'PETG', params: [], features: [], rollback: null, joints: [], clashOff: [] }; }
const REV = 'B8.01';

function defaultFeature(type) {
  const f = { id: rid('f'), type, name: '', suppressed: false };
  const lastSketch = [...doc.features].reverse().find(x => x.type === 'sketch');
  const hasBody = lastResult.bodies.some(b => !b.error);
  if (type === 'sketch') Object.assign(f, { plane: 'XY', offset: 0, entities: [] });
  if (type === 'extrude') Object.assign(f, { sketch: lastSketch?.id || '', distance: 10, dir: 'one', op: hasBody ? 'join' : 'new', target: '', bodyName: '' });
  if (type === 'revolve') Object.assign(f, { sketch: lastSketch?.id || '', axis: 'v', angle: 360, op: hasBody ? 'join' : 'new', target: '', bodyName: '' });
  if (type === 'import') Object.assign(f, { file: '', fname: '', x: 0, y: 0, z: 0, rx: 0, ry: 0, rz: 0 });
  if (type === 'push') Object.assign(f, { body: '', faces: [], n: null, distance: 0 });
  if (type === 'fillet') Object.assign(f, { body: '', edges: [], radius: 1 });
  if (type === 'chamfer') Object.assign(f, { body: '', edges: [], distance: 0.5 });
  if (type === 'shell') Object.assign(f, { body: '', faces: [], thickness: 2 });
  if (type === 'mirror') Object.assign(f, { body: '', plane: 'YZ', offset: 0, mode: 'join', bodyName: '' });
  if (type === 'pattern') Object.assign(f, { body: '', kind: 'linear', axis: 'X', count: 3, spacing: 20, angle: 360 });
  const n = doc.features.filter(x => x.type === type).length + 1;
  f.name = `${TYPES[type].label} ${n}`;
  return f;
}

// ---- parameters & expressions ----
const MATH = { sin: Math.sin, cos: Math.cos, tan: Math.tan, sqrt: Math.sqrt, abs: Math.abs, min: Math.min, max: Math.max, PI: Math.PI, round: Math.round, floor: Math.floor, ceil: Math.ceil, atan2: Math.atan2, pow: Math.pow, rad: (d) => d * Math.PI / 180 };
function evalExpr(e, scope) {
  if (typeof e === 'number') return e;
  const s = String(e ?? '').trim();
  if (s === '') throw new Error('empty value');
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return parseFloat(s);
  if (!/^[\w\s+\-*/%().,^]*$/.test(s)) throw new Error('bad characters in "' + s + '"');
  const names = Object.keys(scope);
  let v;
  try { v = new Function(...names, '"use strict"; return (' + s.replace(/\^/g, '**') + ')')(...names.map(k => scope[k])); }
  catch (err) { throw new Error('cannot evaluate "' + s + '"'); }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('"' + s + '" is not a number');
  return v;
}
function paramScope() {
  const sc = { ...MATH }; const errs = {};
  for (const p of doc.params) {
    if (!/^[A-Za-z_]\w*$/.test(p.n || '')) { errs[p.n] = 'bad name'; continue; }
    try { sc[p.n] = evalExpr(p.e, sc); p._v = sc[p.n]; p._err = null; } catch (e) { p._err = e.message; errs[p.n] = e.message; }
  }
  return { sc, errs };
}
function resolveDoc() {
  const { sc } = paramScope(); const exprErr = {};
  const out = { features: [], rollback: doc.rollback };
  for (const f of doc.features) {
    const g = clone(f);
    try {
      for (const k of Object.keys(g)) if (NUMKEYS.has(k)) g[k] = evalExpr(g[k], sc);
      for (const e of g.entities || []) {
        for (const k of Object.keys(e)) if (NUMKEYS.has(k)) e[k] = evalExpr(e[k], sc);
        if (e.t === 'poly') e.pts = (e.ptsText || '').split(/[\n;]+/).map(l => l.trim()).filter(Boolean).map(l => l.split(',').map(x => evalExpr(x, sc)));
      }
      if (g.type === 'sketch') { const e = solveInto(f, g, sc); if (e) throw new Error(e); g.entities = SK.joinLines(g.entities); for (const e of g.entities) if (e.open && e.t === 'arc') e.pts = outline(e); }
      if (g.type === 'revolve') resolveAxis(g);
      for (const k of ['edges', 'faces']) if (g[k]) g[k] = f[k].map(r => ({ p: refP(r, sc) }));
    } catch (err) { exprErr[f.id] = err.message; g.suppressed = true; }
    delete g.cons; delete g.axl; for (const e of g.entities || []) { delete e.lk; delete e.id; }
    out.features.push(g);
  }
  return { rdoc: out, exprErr };
}

// A picked edge/face that sits on a face moved by a later-added push/pull travels with it (mv = ids of those push/pulls).
function refP(r, sc) {
  if (!r.mv?.length) return r.p; sc ||= paramScope().sc; let p = r.p;
  for (const id of r.mv) { const q = doc.features.find(x => x.id === id); if (!q?.n || q.suppressed) continue; try { const d = evalExpr(q.distance, sc); p = p.map((x, i) => x + q.n[i] * d); } catch (e) { } }
  return p;
}
// ---- revolve axis: the sketch's own u/v axis, or any straight sketch line ----
function axisUV(f) { if (f.axis !== 'line') return f.axis === 'u' ? [[0, 0], [1, 0]] : [[0, 0], [0, 1]]; const a = f.axl; return a ? SK.geo(solveInfo.get(a.s)?.ents || [], { k: 'l', e: a.e, i: a.i }) : null; }
function resolveAxis(g) {
  const sk = doc.features.find(x => x.id === g.sketch); if (!sk) return;
  const as = g.axis === 'line' ? doc.features.find(x => x.id === g.axl?.s) : sk, uv = as && axisUV(g);
  if (!uv) throw new Error('The axis line is gone - pick an axis again');
  const A = planeOf(as), S = planeOf(sk), L = Math.hypot(uv[1][0] - uv[0][0], uv[1][1] - uv[0][1]); if (L < 1e-6) throw new Error('The axis line has no length');
  if (g.axis === 'line') { const a = P2W(A.pl, A.off, ...uv[0]), b = P2W(A.pl, A.off, ...uv[1]); g.axO = a; g.axD = a.map((x, i) => (b[i] - x) / L); }
  if (A.pl !== S.pl || Math.abs(A.off - S.off) > 1e-6) return;
  let lo = 0, hi = 0;
  for (const e of SK.joinLines(solveInfo.get(sk.id)?.ents || [])) if (!e.open && e.op !== 'sub') for (const q of outline(e)) { const d = ((uv[1][0] - uv[0][0]) * (q[1] - uv[0][1]) - (uv[1][1] - uv[0][1]) * (q[0] - uv[0][0])) / L; lo = Math.min(lo, d); hi = Math.max(hi, d); }
  if (lo < -1e-3 && hi > 1e-3) throw new Error('The shape crosses the revolve axis - move one of them, or pick another axis');
}
const looseLines = (skId) => SK.joinLines(solveInfo.get(skId)?.ents || []).filter(e => e.open);
function autoAxis(f) {   // one straight line beside the shape is almost always meant as the axis
  const L = looseLines(f.sketch).filter(e => e.t === 'poly' && e.pts.length === 2), c = L.filter(e => e.con), pick1 = c.length === 1 ? c[0] : L.length === 1 ? L[0] : null;
  if (pick1) { f.axis = 'line'; f.axl = { s: f.sketch, e: pick1.id, i: 0 }; } else if (f.axis === 'line' && f.axl?.s !== f.sketch) { f.axis = 'v'; delete f.axl; }
}

// ---- sketch constraints: solve on the resolved copy, then store the solved plain numbers back in the document ----
const solveInfo = new Map();   // sketch id -> {ok, dof, rank, ents}
function ensureIds(f) { f.cons ||= []; const seen = new Set(); for (const e of f.entities) { if (!e.id || seen.has(e.id)) e.id = rid('e'); seen.add(e.id); } }
function solveInto(f, g, sc) {
  ensureIds(f); g.entities.forEach((e, i) => { e.id = f.entities[i].id; });
  f.cons = f.cons.filter(c => SK.isLive(g.entities, { ...c, v: 1 }));
  const cons = f.cons.map(c => 'v' in c ? { ...c, v: evalExpr(c.v, sc) } : c);
  const r = SK.solve(g.entities, f.entities, cons); solveInfo.set(f.id, { ...r, ents: clone(g.entities) });
  if (!r.ok) return 'Sketch dimensions or constraints conflict - change or remove one';
  if (cons.length) f.entities.forEach((e, i) => storeSolved(e, g.entities[i]));
  return null;
}
const r9 = (x) => Math.round(x * 1e9) / 1e9;
function storeSolved(e, n) {
  for (const k of ['cx', 'cy', 'x1', 'y1', 'x2', 'y2', 'w', 'h', 'd', 'b']) if (k in e && SK.isNum(e[k]) && Math.abs(e[k] - n[k]) > 1e-9) e[k] = r9(n[k]);
  if (e.t === 'poly') { const rp = SK.rawPts(e); let ch = false; rp.forEach((q, i) => [0, 1].forEach(k => { if (SK.isNum(q[k]) && Math.abs(q[k] - n.pts[i][k]) > 1e-9) { q[k] = r9(n.pts[i][k]); ch = true; } })); if (ch) e.ptsText = rp.map(q => q.join(',')).join('\n'); }
}

// ============================== kernel ==============================
let worker, kernelReady = false, reqId = 0, regenTimer = null, lastReq = 0;
let lastResult = { bodies: [], status: new Map(), sketches: [] };
const statusMap = () => lastResult.status;
function startKernel() {
  worker = new Worker('./kernel-worker.js', { type: 'module' });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'ready') { kernelReady = true; $('#kstat').textContent = `kernel ready · ${m.ms} ms`; $('#load').classList.add('gone'); for (const [id, x] of blobs) sendFile(id, x); regen(); }
    else if (m.type === 'regen') { if (m.req !== lastReq) return; onRegen(m); }
    else if (m.type === 'clash') { clashWait.get(m.req)?.(m); clashWait.delete(m.req); }
    else if (m.type === 'file') { fileWait.get(m.id)?.(m); fileWait.delete(m.id); }
    else if (m.type === 'step') { download(new Blob([m.buf], { type: 'model/step' }), fname() + '.step'); }
    else if (m.type === 'error') toast(m.error);
  };
  worker.onerror = (e) => { $('#load').innerHTML = '<div>Kernel failed to start<small>' + (e.message || 'worker error') + '</small></div>'; };
  worker.postMessage({ type: 'init' });
}
let exprErrors = {};
function regenSoon(ms = 120) { clearTimeout(regenTimer); regenTimer = setTimeout(regen, ms); }
function regen() {
  if (!kernelReady) return;
  const { rdoc, exprErr } = resolveDoc(); exprErrors = exprErr;
  lastReq = ++reqId; const t = performance.now(); regenT0 = t;
  if (HD.watch) { HD.watch.sent = doc.features.find(x => x.id === HD.watch.id)?.[HD.watch.k]; HD.watch.req = lastReq; }
  const showSketches = []; const ef = editing();
  for (const s of doc.features) if (s.type === 'sketch' && !s.suppressed && s.entities.length && !doc.features.some(x => x.sketch === s.id)) showSketches.push(s.id);
  for (const id of ef ? [ef.type === 'sketch' ? ef.id : null, ef.sketch, ef.axis === 'line' ? ef.axl?.s : null] : []) if (id && !showSketches.includes(id) && doc.features.find(x => x.id === id)?.entities?.length) showSketches.push(id);
  worker.postMessage({ type: 'regen', req: lastReq, doc: rdoc, tol: 0.05, showSketches });
}
let regenT0 = 0;
let doneReq = 0;
function onRegen(m) {
  doneReq = m.req;
  const st = new Map(); for (const s of m.status) st.set(s.id, s);
  lastResult = { bodies: m.bodies, status: st, sketches: m.sketches };
  $('#kstat').textContent = `rebuilt in ${Math.round(performance.now() - regenT0)} ms`;
  jointsAfterRegen(); buildScene(); renderFeatures(); renderBodies(); updateStat(); refreshHighlights(); syncCtx();
  if (tab === 'mot' && !mot.play && !$('#tab-mot').contains(document.activeElement)) renderMotion();
  const W = HD.watch;   // fillet/chamfer drag: remember the last size that built, and return to it if the released one does not
  if (W) { const q = st.get(W.id), wf = doc.features.find(x => x.id === W.id); if (!wf) HD.watch = null; else if (q?.ok) { W.good = W.sent; if (!HD.drag) HD.watch = null; } else if (!HD.drag && m.req === W.req) { HD.watch = null; if (W.good != null) { wf[W.k] = W.good; renderEdit(); regen(); toast(`Largest size that worked here: ${W.good} mm`); return; } } }
  const bad = !HD.drag && [...st.values()].find(s => s.ok === false);
  if (bad && bad.error === 'Sketch is empty') hideToast(); else if (bad) { const f = doc.features.find(x => x.id === bad.id); showToast(`${f?.name || 'Feature'}: ${bad.error}`); } else hideToast();
  if (needFit) { needFit = false; fitView(); }
  refreshEditStatus();
}
let needFit = true;

// ============================== viewer ==============================
const cv = $('#cv');
const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene(); scene.background = new THREE.Color(0x14171c);
const camera = new THREE.PerspectiveCamera(35, 1, 0.5, 20000); camera.up.set(0, 0, 1); camera.position.set(160, -200, 140);
const controls = new OrbitControls(camera, cv); controls.enableDamping = true; controls.dampingFactor = 0.12;
// Onshape-style: right-drag rotate, middle-drag pan, wheel zooms toward cursor; touch: 1 finger rotate, 2 finger pan/zoom
controls.mouseButtons = { LEFT: -1, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
controls.zoomToCursor = true; controls.screenSpacePanning = true; controls.zoomSpeed = 1.2;
scene.add(new THREE.HemisphereLight(0xdfe8f5, 0x30343a, 1.5));
const dl = new THREE.DirectionalLight(0xffffff, 1.7); scene.add(dl);
const grid = new THREE.GridHelper(400, 40, 0x39404a, 0x252a32); grid.rotation.x = Math.PI / 2; scene.add(grid);
const axes = new THREE.Group();
for (const [c, d] of [[0xe5534b, [1, 0, 0]], [0x3fb27f, [0, 1, 0]], [0x4a8fe0, [0, 0, 1]]])
  axes.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(...d).multiplyScalar(40)]), new THREE.LineBasicMaterial({ color: c })));
scene.add(axes);
const bodyGroup = new THREE.Group(); scene.add(bodyGroup);
const hlGroup = new THREE.Group(); scene.add(hlGroup);
const skGroup = new THREE.Group(); scene.add(skGroup);
const PAL = [0xb9c2cc, 0xf0a030, 0x6fa8dc, 0x8fce8f, 0xd98cb3, 0xc9b06b];
let showEdges = true; const hiddenBodies = new Set(); let bodyObjs = [];

function buildScene() {
  for (const g of [bodyGroup, hlGroup, skGroup]) { for (const c of [...g.children]) { g.remove(c); c.geometry?.dispose(); } }
  bodyObjs = [];
  lastResult.bodies.forEach((b, i) => {
    if (b.error) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(b.V, 3)); g.setAttribute('normal', new THREE.BufferAttribute(b.N, 3));
    g.setIndex(new THREE.BufferAttribute(b.T, 1));
    const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: PAL[i % PAL.length], roughness: 0.55, metalness: 0.1, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(b.L, 3));
    const edges = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x15181d }));
    edges.visible = showEdges;
    const grp = new THREE.Group(); grp.add(mesh, edges); grp.visible = !hiddenBodies.has(b.name); bodyGroup.add(grp);
    bodyObjs.push({ b, mesh, edges, grp });
  });
  applyPoses();
  for (const s of lastResult.sketches) {
    if (!s.L || (draw && s.id === draw.fid)) continue;   // the sketch being drawn has its own live overlay
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(s.L, 3));
    const l = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: s.id === editId ? 0x35d0ff : 0x4f86a0, depthTest: false })); l.renderOrder = s.id === editId ? 6 : 5; l.userData.sk = s.id; skGroup.add(l);
  }
}
function bounds() {
  const bb = new THREE.Box3();
  for (const o of bodyObjs) if (o.grp.visible) bb.union(new THREE.Box3(new THREE.Vector3(...o.b.bb[0]), new THREE.Vector3(...o.b.bb[1])));
  if (draw) { const f = doc.features.find(x => x.id === draw.fid), inf = f && solveInfo.get(f.id); if (inf) { const { pl, off } = planeOf(f); for (const e of inf.ents) for (const q of outline(e)) bb.expandByPoint(new THREE.Vector3(...P2W(pl, off, ...q))); } }
  return bb.isEmpty() ? new THREE.Box3(new THREE.Vector3(-30, -30, 0), new THREE.Vector3(30, 30, 30)) : bb;
}
function setView(name, fit = true) {
  const bb = bounds(), c = bb.getCenter(new THREE.Vector3()), sz = bb.getSize(new THREE.Vector3()).length() || 60;
  const d = sz * 1.5 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * 0.55 + sz * 0.3;
  const dirs = { iso: [1, -1.15, 0.9], front: [0, -1, 0], top: [0, -0.0001, 1], right: [1, 0, 0], back: [0, 1, 0], left: [-1, 0, 0], bottom: [0, 0.0001, -1] };
  const v = new THREE.Vector3(...(dirs[name] || camera.position.clone().sub(controls.target).toArray())).normalize().multiplyScalar(d);
  camera.position.copy(c).add(v); controls.target.copy(c); camera.near = Math.max(0.2, d / 500); camera.far = d * 50; camera.updateProjectionMatrix(); controls.update();
  const gs = Math.ceil(sz * 3 / 10) * 10; grid.scale.setScalar(Math.max(gs, 100) / 400); grid.position.z = bb.min.z;
}
const fitView = () => setView('iso');
const flatOf = (sk) => sk.plane === 'XZ' ? (sk.flip ? 'back' : 'front') : sk.plane === 'YZ' ? (sk.flip ? 'left' : 'right') : sk.flip ? 'bottom' : 'top';
function resize() { const r = cv.parentElement.getBoundingClientRect(); renderer.setSize(r.width, r.height, false); camera.aspect = r.width / Math.max(1, r.height); camera.updateProjectionMatrix(); }
new ResizeObserver(resize).observe($('#view')); resize();
(function loop() { requestAnimationFrame(loop); dl.position.copy(camera.position).add(new THREE.Vector3(60, -40, 120)); controls.update(); renderer.render(scene, camera); window.__cubeSync?.(); window.__planesTick?.(); window.__lblTick?.(); window.__hdlTick?.(); })();
for (const b of document.querySelectorAll('#vbar [data-v]')) b.onclick = () => { setView(b.dataset.v); $('#vmenu').hidden = true; };
$('#bView').onclick = (e) => { e.stopPropagation(); $('#vmenu').hidden = !$('#vmenu').hidden; };
addEventListener('pointerdown', e => { if (!e.target.closest('#vbar')) $('#vmenu').hidden = true; }, true);
$('#bGrid').onclick = (e) => { grid.visible = !grid.visible; axes.visible = grid.visible && !draw; e.currentTarget.classList.toggle('on', grid.visible); };
$('#bEdges').onclick = (e) => { showEdges = !showEdges; e.currentTarget.classList.toggle('on', showEdges); bodyObjs.forEach(o => o.edges.visible = showEdges); };

// ---- picking ----
const ray = new THREE.Raycaster(); let pick = null;   // {fid,key,kind}
function ndc(e) { const r = cv.getBoundingClientRect(); return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1); }
function pickAt(e) {
  ray.setFromCamera(ndc(e), camera);
  const dist = camera.position.distanceTo(controls.target); ray.params.Line.threshold = dist * 0.012;
  let edge = null, face = null;
  for (const o of bodyObjs) {
    if (!o.grp.visible) continue;
    const fh = ray.intersectObject(o.mesh)[0]; if (fh && (!face || fh.distance < face.d)) face = { body: o.b.name, p: fh.point.toArray(), d: fh.distance };
    const eh = ray.intersectObject(o.edges)[0];
    if (eh && (!edge || eh.distance < edge.d)) { const gi = o.b.edgeGroups.findIndex(g => eh.index >= g.start && eh.index < g.start + g.count); edge = { body: o.b.name, p: eh.point.toArray(), d: eh.distance, gi }; }
  }
  return { edge, face, slack: dist * 0.02 };
}
cv.addEventListener('touchstart', e => e.preventDefault(), { passive: false });   // no emulated mouse events after a tap (they would close a value field just opened)
let down = null;
cv.addEventListener('pointerdown', e => { if (/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) document.activeElement.blur(); down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
cv.addEventListener('pointerup', e => {
  if (!down) return; const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), dt = performance.now() - down.t; down = null;
  if (moved > 6 || dt > 500) return;
  tapModel(e);
});
function tapModel(e) {
  if (tab === 'mot') { motionTap(e); return; }
  if (!pick) { if (!draw && e.button !== 2 && e.button !== 1 && !planesGroup.visible) tapSelect(e); return; }
  const f = doc.features.find(x => x.id === pick.fid); if (!f) return;
  if (pick.kind === 'axis') { pickAxis(e, f); return; }
  const r = pickAt(e);
  if (pick.kind === 'edge' && r.edge && (!r.face || r.edge.d <= r.face.d + r.slack)) toggleRef(f, pick.key, r.edge.p, r.edge.body, 'edge');
  else if (pick.kind === 'face' && r.face) toggleRef(f, pick.key, r.face.p, r.face.body, 'face');
}

// ---- Onshape-style navigation helpers ----
const hitModel = (e) => { ray.setFromCamera(ndc(e), camera); return bodyObjs.some(o => o.grp.visible && ray.intersectObject(o.mesh).length); };
cv.addEventListener('pointerdown', e => {   // orbit about the surface point under the cursor (keeps the view direction)
  if (draw || !(e.button === 2 || e.pointerType === 'touch')) return;
  ray.setFromCamera(ndc(e), camera); let best = null;
  for (const o of bodyObjs) { if (!o.grp.visible) continue; const h = ray.intersectObject(o.mesh)[0]; if (h && (!best || h.distance < best.distance)) best = h; }
  if (!best) return;
  const fwd = camera.getWorldDirection(new THREE.Vector3()), d = best.point.clone().sub(camera.position).dot(fwd);
  if (d > 0) controls.target.copy(camera.position).addScaledVector(fwd, d);
});
let t0 = null, lastUp = 0;   // double-tap / double-click on empty space (or middle double-click) = fit
cv.addEventListener('pointerdown', e => { t0 = { x: e.clientX, y: e.clientY, t: performance.now(), prim: e.isPrimary }; });
cv.addEventListener('pointerup', e => {
  if (!t0) return; const m = Math.hypot(e.clientX - t0.x, e.clientY - t0.y), now = performance.now(), ok = m < 8 && now - t0.t < 350 && t0.prim && e.button !== 2; t0 = null;
  if (!ok) return;
  if (now - lastUp < 400) { lastUp = 0; if (e.button === 1 || (!draw && !pick && !hitModel(e))) setView('fit'); } else lastUp = now;
});
$('#bOrbL').onclick = (e) => { const on = controls.mouseButtons.LEFT === -1; controls.mouseButtons.LEFT = on ? THREE.MOUSE.ROTATE : -1; e.currentTarget.classList.toggle('on', on); };
// view cube (CSS 3D; tap a face to snap, drag to orbit)
(function () {
  const cube = $('#vcube'), box = cube.firstElementChild, h = 30;
  const F = { front: [[1, 0, 0], [0, 0, -1], [0, -1, 0]], back: [[-1, 0, 0], [0, 0, -1], [0, 1, 0]], right: [[0, 1, 0], [0, 0, -1], [1, 0, 0]], left: [[0, -1, 0], [0, 0, -1], [-1, 0, 0]], top: [[1, 0, 0], [0, -1, 0], [0, 0, 1]], bottom: [[1, 0, 0], [0, 1, 0], [0, 0, -1]] };
  for (const [k, [u, v, n]] of Object.entries(F)) {
    const d = document.createElement('div'); d.className = 'vf'; d.dataset.f = k; d.textContent = k[0].toUpperCase() + k.slice(1);
    d.style.transform = `matrix3d(${[...u, 0, ...v, 0, ...n, 0, n[0] * h, n[1] * h, n[2] * h, 1].join(',')})`; box.appendChild(d);
  }
  let last = '';
  window.__cubeSync = () => {
    const e = camera.matrixWorldInverse.elements, c = [];
    for (let i = 0; i < 3; i++) c.push(e[i * 4], -e[i * 4 + 1], e[i * 4 + 2], 0);
    const s = `matrix3d(${c.join(',')},0,0,0,1)`; if (s !== last) { box.style.transform = s; last = s; }
  };
  let dn = null, fk = null;
  cube.addEventListener('pointerdown', e => { cube.setPointerCapture(e.pointerId); dn = { x: e.clientX, y: e.clientY, moved: false }; fk = e.target.closest('[data-f]')?.dataset.f; e.stopPropagation(); });
  cube.addEventListener('pointermove', e => {
    if (!dn) return; const dx = e.clientX - dn.x, dy = e.clientY - dn.y;
    if (!dn.moved && Math.hypot(dx, dy) < 5) return; dn.moved = true; dn.x = e.clientX; dn.y = e.clientY;
    const off = camera.position.clone().sub(controls.target), rx = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
    off.applyAxisAngle(new THREE.Vector3(0, 0, 1), -dx * 0.012).applyAxisAngle(rx, -dy * 0.012);
    camera.position.copy(controls.target).add(off); controls.update();
  });
  cube.addEventListener('pointerup', () => { if (dn && !dn.moved && fk) setView(fk); dn = null; });
})();
function pickAxis(e, f) {
  const cand = [f.axis === 'line' ? f.axl?.s : null, f.sketch].filter((x, i, a) => x && a.indexOf(x) === i); let best = null, bd = 18;
  for (const id of cand) { const sk = doc.features.find(x => x.id === id), uv = sk && hitUV(e, sk); if (!uv) continue; const mp = mmPerPx(sk);
    const seg = ([a, b]) => { const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((uv[0] - a[0]) * dx + (uv[1] - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(uv[0] - a[0] - t * dx, uv[1] - a[1] - t * dy) / mp; };
    const loose = new Set(looseLines(id).map(x => x.id));
    for (const x of solveInfo.get(id)?.ents || []) SK.lines(x).forEach((l, i) => { const d = seg(l) - (loose.has(x.id) ? 5 : 0); if (d < bd) { bd = d; best = { axis: 'line', axl: { s: id, e: x.id, i } }; } });   // a drawn line wins over a shape side beside it
    if (id === f.sketch) { const R = axisLen(); [['u', [[-R, 0], [R, 0]]], ['v', [[0, -R], [0, R]]]].forEach(([k, l]) => { const d = seg(l) + 4; if (d < bd) { bd = d; best = { axis: k }; } }); }
  }
  if (!best) { toast('Tap a straight sketch line, or the red or green axis'); return; }
  snap(); delete f.axl; Object.assign(f, best); stopPick(); changed(); renderEdit(); refreshHighlights();
}
function edgeN(bn, p) {   // outward direction at an edge point: the sum of the normals of the faces meeting there
  const o = bodyObjs.find(x => x.b.name === bn); if (!o) return null; const P = new THREE.Vector3(...p), A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), q = new THREE.Vector3(), t = new THREE.Triangle(), s = new THREE.Vector3(); const { V, T } = o.b;
  for (const g of o.b.faceGroups) for (let i = g.start; i < g.start + g.count; i += 3) { t.set(A.fromArray(V, T[i] * 3), B.fromArray(V, T[i + 1] * 3), C.fromArray(V, T[i + 2] * 3)); if (t.closestPointToPoint(P, q).distanceTo(P) < 0.03) { s.add(t.getNormal(q)); break; } }
  return s.length() > 0.2 ? s.normalize().toArray().map(x => +x.toFixed(4)) : null;
}
function setPushFace(f, body, p) {
  const fi = faceInfo(body, p); if (!fi?.n) { toast('Push/pull needs a flat face'); return false; }
  f.body = body; f.faces = [{ p: p.map(x => +x.toFixed(3)) }]; f.n = fi.n.map(x => Math.abs(x) < 1e-7 ? 0 : x); f.distance = 0;
  const o = bodyObjs.find(x => x.b.name === body), g = o.b.faceGroups[elGroupAt(body, p, 'face')], N = new THREE.Vector3(...f.n), P0 = new THREE.Vector3(...p), A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), t = new THREE.Triangle(), Q = new THREE.Vector3(), z = new THREE.Vector3();
  const on = (r) => { Q.set(...refP(r)); if (Math.abs(z.copy(Q).sub(P0).dot(N)) > 0.05) return false; for (let i = g.start; i < g.start + g.count; i += 3) { t.set(A.fromArray(o.b.V, o.b.T[i] * 3), B.fromArray(o.b.V, o.b.T[i + 1] * 3), C.fromArray(o.b.V, o.b.T[i + 2] * 3)); if (t.closestPointToPoint(Q, z).distanceTo(Q) < 8) return true; } return false; };
  const at = doc.features.indexOf(f);
  doc.features.forEach((x, i) => { for (const r of [...(x.edges || []), ...(x.faces || [])]) { if (r.mv) r.mv = r.mv.filter(m => m !== f.id); if (i > at && x.type !== 'sketch' && x.body === body && on(r)) (r.mv ||= []).push(f.id); } });
  return true;
}
function toggleRef(f, key, p, body, kind) {
  snap('ref');
  if (f.type === 'push') { if (setPushFace(f, body, p)) { stopPick(); changed(); renderEdit(); toast('Drag the arrow, or tap its value to type'); } return; }
  if (f.body && f.body !== body && f[key].length) { showToast('Pick on one body at a time'); return; }
  f.body = body;
  const gi = elGroupAt(body, p, kind);
  const idx = f[key].findIndex(r => elGroupAt(body, refP(r), kind) === gi && gi != null);
  if (idx >= 0) f[key].splice(idx, 1); else f[key].push({ p: p.map(x => +x.toFixed(3)), ...(kind === 'edge' ? { n: edgeN(body, p) } : {}) });
  changed(); renderEdit();
}
// nearest edge group / face group index to a world point
function elGroupAt(bodyName, p, kind) {
  const o = bodyObjs.find(x => x.b.name === bodyName); if (!o) return null;
  const P = new THREE.Vector3(...p), A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), s = new THREE.Line3(), q = new THREE.Vector3();
  let best = null, bd = 1e9;
  if (kind === 'edge') {
    const L = o.b.L;
    o.b.edgeGroups.forEach((g, gi) => { for (let i = g.start; i < g.start + g.count; i += 2) { A.fromArray(L, i * 3); B.fromArray(L, i * 3 + 3); s.set(A, B); s.closestPointToPoint(P, true, q); const d = q.distanceToSquared(P); if (d < bd) { bd = d; best = gi; } } });
  } else {
    const V = o.b.V, T = o.b.T, tri = new THREE.Triangle();
    o.b.faceGroups.forEach((g, gi) => { for (let i = g.start; i < g.start + g.count; i += 3) { tri.set(A.fromArray(V, T[i] * 3), B.fromArray(V, T[i + 1] * 3), C.fromArray(V, T[i + 2] * 3)); tri.closestPointToPoint(P, q); const d = q.distanceToSquared(P); if (d < bd) { bd = d; best = gi; } } });
  }
  return Math.sqrt(bd) < 3 ? best : null;
}
function refreshHighlights() {
  for (const c of [...hlGroup.children]) { hlGroup.remove(c); c.geometry?.dispose(); }
  for (const l of skGroup.children) l.material.color.set(sel?.kind === 'sketch' && l.userData.sk === sel.sk ? 0xff7a00 : l.userData.sk === editId ? 0x35d0ff : 0x4f86a0);
  const f = editing(), sets = [];
  if (f?.type === 'revolve' && !draw) { const sk = doc.features.find(x => x.id === (f.axis === 'line' ? f.axl?.s : f.sketch)), uv = sk && axisUV(f); if (uv) { const { pl, off } = planeOf(sk), d = [uv[1][0] - uv[0][0], uv[1][1] - uv[0][1]], L = Math.hypot(...d) || 1, R = f.axis === 'line' ? L * 0.15 : axisLen(), E = f.axis === 'line' ? L + R : R; const l = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints([-R, E].map(t => new THREE.Vector3(...P2W(pl, off, uv[0][0] + d[0] / L * t, uv[0][1] + d[1] / L * t)))), new THREE.LineBasicMaterial({ color: 0xff7a00, depthTest: false })); l.renderOrder = 9; hlGroup.add(l); } }
  if (f?.edges) sets.push([f.body, f.edges, 'edge']); if (f?.faces && f.type !== 'push') sets.push([f.body, f.faces, 'face']);
  if (sel?.refs) sets.push([sel.body, sel.refs, sel.kind]);
  for (const [bn, refs, kind] of sets) {
    const o = bn && bodyObjs.find(x => x.b.name === bn); if (!o) continue;
    for (const r of refs) {
      const gi = elGroupAt(bn, refP(r), kind); if (gi == null) continue;
      if (kind === 'edge') {
        const g = o.b.edgeGroups[gi], lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(o.b.L.slice(g.start * 3, (g.start + g.count) * 3), 3));
        const l = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0xff7a00, depthTest: false })); l.renderOrder = 9; hlGroup.add(l);
        const pts = new THREE.Points(lg, new THREE.PointsMaterial({ color: 0xff7a00, size: 5, sizeAttenuation: false, depthTest: false })); pts.renderOrder = 9; hlGroup.add(pts);
      } else {
        const g = o.b.faceGroups[gi], ig = new THREE.BufferGeometry(); ig.setAttribute('position', new THREE.BufferAttribute(o.b.V, 3)); ig.setIndex(new THREE.BufferAttribute(o.b.T.slice(g.start, g.start + g.count), 1));
        const m = new THREE.Mesh(ig, new THREE.MeshBasicMaterial({ color: 0xff7a00, transparent: true, opacity: 0.55, depthTest: false })); m.renderOrder = 8; hlGroup.add(m);
      }
    }
  }
}

// ============================== adaptive selection (tap the model, get the actions that fit) ==============================
let sel = null;   // {kind:'edge'|'face', body, refs:[{p}]} | {kind:'sketch', sk}
function clearSel() { if (!sel) return; sel = null; refreshHighlights(); syncCtx(); }
function tapSelect(e) {
  const r = pickAt(e); let k = null, hit = null;
  if (r.edge && (!r.face || r.edge.d <= r.face.d + r.slack)) { k = 'edge'; hit = r.edge; }
  else { const s = ray.intersectObjects(skGroup.children)[0]; if (s) { sel = sel?.sk === s.object.userData.sk ? null : { kind: 'sketch', sk: s.object.userData.sk }; refreshHighlights(); syncCtx(); return; } if (r.face) { k = 'face'; hit = r.face; } }
  if (!hit) { clearSel(); return; }
  const gi = elGroupAt(hit.body, hit.p, k); if (gi == null) return;
  if (!sel || sel.kind !== k || sel.body !== hit.body) sel = { kind: k, body: hit.body, refs: [] };
  const i = sel.refs.findIndex(q => elGroupAt(hit.body, q.p, k) === gi);
  if (i >= 0) sel.refs.splice(i, 1); else sel.refs.push({ p: hit.p.map(x => +x.toFixed(3)) });
  if (!sel.refs.length) sel = null;
  refreshHighlights(); syncCtx();
}
function faceInfo(bn, p) {   // {area, n, c} ; n is null when the face is curved
  const o = bodyObjs.find(x => x.b.name === bn), gi = o && elGroupAt(bn, p, 'face'); if (gi == null) return null;
  const g = o.b.faceGroups[gi], A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), sum = new THREE.Vector3(); let area = 0;
  for (let i = g.start; i < g.start + g.count; i += 3) { A.fromArray(o.b.V, o.b.T[i] * 3); B.fromArray(o.b.V, o.b.T[i + 1] * 3); C.fromArray(o.b.V, o.b.T[i + 2] * 3); const n = B.sub(A).cross(C.sub(A)); area += n.length() / 2; sum.add(n); }
  return { area, n: sum.length() / 2 > area * 0.9999 ? sum.normalize().toArray() : null };
}
function edgeLen(bn, p) { const o = bodyObjs.find(x => x.b.name === bn), gi = o && elGroupAt(bn, p, 'edge'); if (gi == null) return 0; const g = o.b.edgeGroups[gi], L = o.b.L; let s = 0; for (let i = g.start; i < g.start + g.count; i += 2) s += Math.hypot(L[i * 3 + 3] - L[i * 3], L[i * 3 + 4] - L[i * 3 + 1], L[i * 3 + 5] - L[i * 3 + 2]); return s; }
function facePlane(s) {   // sketch placement on a picked face, when it is square to X, Y or Z
  const fi = s.refs.length === 1 && faceInfo(s.body, s.refs[0].p); if (!fi?.n) return null;
  const a = fi.n.findIndex(x => Math.abs(x) > 0.99999); if (a < 0) return null;
  const v = +s.refs[0].p[a].toFixed(3), up = fi.n[a] > 0;
  return a === 2 ? { plane: 'XY', offset: v, out: up } : a === 1 ? { plane: 'XZ', offset: v ? -v : 0, out: !up } : { plane: 'YZ', offset: v, out: up };
}
function withSel(type, key) { const s = sel; sel = null; addFeature(type); const f = editing(); if (!f) return; f.body = s.body; if (key) f[key] = s.refs.map(r => key === 'edges' ? { ...r, n: edgeN(s.body, r.p) } : r); openSheet(); changed(); renderEdit(); refreshHighlights(); syncCtx(); }
function sketchOnFace(pl) { sel = null; addFeature('sketch'); const f = editing(); Object.assign(f, { plane: pl.plane, offset: pl.offset }); if (!pl.out) f.flip = true; changed(); startDraw(f); }
function modelActions() {
  if (sel.kind === 'sketch') { const id = sel.sk, go = (fn) => () => { sel = null; fn(); syncCtx(); }; return [doc.features.find(f => f.id === id)?.name || 'Sketch', [
    ['Edit sketch', 'sketch', go(() => { editId = id; renderAll(); setTab('edit'); startDraw(editing()); })], ['Extrude', 'extrude', go(() => { extrudeFrom(id); openSheet(); })],
    ['Revolve', 'revolve', go(() => { revolveFrom(id); })]]]; }
  const n = sel.refs.length;
  if (sel.kind === 'edge') return [`${n} edge${n > 1 ? 's' : ''} · ${+sel.refs.reduce((a, r) => a + edgeLen(sel.body, r.p), 0).toFixed(2)} mm`, [['Fillet', 'fillet', () => withSel('fillet', 'edges')], ['Chamfer', 'chamfer', () => withSel('chamfer', 'edges')]]];
  const pl = facePlane(sel), a = [];
  if (n === 1 && faceInfo(sel.body, sel.refs[0].p)?.n) a.push(['Push/pull', 'push', () => handleValue()]);
  if (pl) a.push(['Sketch here', 'sketch', () => sketchOnFace(pl)]);
  a.push(['Shell', 'shell', () => withSel('shell', 'faces')]);
  if (n === 1) a.push(['Mirror', 'mirror', () => withSel('mirror')], ['Pattern', 'pattern', () => withSel('pattern')], ['Hide', null, () => { hiddenBodies.add(sel.body); sel = null; buildScene(); renderBodies(); refreshHighlights(); syncCtx(); toast('Body hidden. Turn it back on in Bodies.'); }]);
  return [`${n} face${n > 1 ? 's' : ''} · ${+sel.refs.reduce((x, r) => x + (faceInfo(sel.body, r.p)?.area || 0), 0).toFixed(1)} mm²`, a];
}
function syncCtx() {
  syncHandle(); const bar = $('#ctx'); let t = null, acts = [], off = null;
  if (draw) { if (draw.tool === 'select') [t, acts, off] = sketchActions(); }
  else if (sel?.refs) { sel.refs = sel.refs.filter(r => elGroupAt(sel.body, r.p, sel.kind) != null); if (!sel.refs.length) sel = null; }
  if (!draw && sel && !pick) { [t, acts] = modelActions(); off = clearSel; }
  bar.hidden = !t; if (!t) return;
  bar.scrollLeft = 0; bar.replaceChildren(...[h('span', { class: 'ct', text: t }), ...acts.map(([l, i, fn, cls]) => h('button', { class: cls || '', onclick: fn }, i ? ico(i) : null, l)), off ? h('button', { class: 'cx', title: 'Clear selection', onclick: off }, ico('close')) : null].filter(Boolean));
}

// ============================== history / persistence ==============================
const undoS = [], redoS = []; let lastSnapKey = '', lastSnapT = 0;
function snap(key = '') {
  const now = performance.now();
  if (key && key === lastSnapKey && now - lastSnapT < 1200) { lastSnapT = now; return; }
  undoS.push(JSON.stringify(doc)); if (undoS.length > 100) undoS.shift(); redoS.length = 0; lastSnapKey = key; lastSnapT = now; updUndo();
}
function updUndo() { $('#bUndo').disabled = !undoS.length; $('#bRedo').disabled = !redoS.length; }
function restore(s) { doc = JSON.parse(s); if (editId && !doc.features.some(f => f.id === editId)) editId = null; $('#docname').value = doc.name;
  if (draw) { if (!doc.features.some(f => f.id === draw.fid)) exitDraw(true, true); else { Object.assign(draw, { sel: [], con: null, focus: null, pts: [], stage: 0 }); $('#dimbar').hidden = true; } }
  renderAll(); regenSoon(30); save(); if (draw) drawSync(); }
$('#bUndo').onclick = () => { if (draw && (isLine() || draw.tool === 'arc') && draw.pts.length) { const q = draw.pts.pop(); draw.refs = draw.refs.filter(r => r.p !== q); draw.cur = null; syncDrawBar(); drawPreview(); return; } if (!undoS.length) return; redoS.push(JSON.stringify(doc)); restore(undoS.pop()); updUndo(); };
$('#bRedo').onclick = () => { if (!redoS.length) return; undoS.push(JSON.stringify(doc)); restore(redoS.pop()); updUndo(); };
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); (e.shiftKey ? $('#bRedo') : $('#bUndo')).click(); } });

const DB = new Promise((res, rej) => { try { const r = indexedDB.open('sqcad', 2); r.onupgradeneeded = () => { for (const n of ['docs', 'files']) if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n, { keyPath: 'id' }); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); } catch (e) { rej(e); } });
async function dbOp(mode, fn, store = 'docs') { const db = await DB; return new Promise((res, rej) => { const t = db.transaction(store, mode), s = t.objectStore(store), r = fn(s); t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); }); }
// ---- imported files: kept beside the document (not inside it), so undo and autosave stay light ----
const blobs = new Map(), fileWait = new Map();   // file id -> STEP text
const sendFile = (id, text) => new Promise(res => { fileWait.set(id, res); worker.postMessage({ type: 'file', id, text }); });
const importIds = (d) => d.features.filter(f => f.type === 'import' && f.file).map(f => f.file);
async function loadFiles(d) {   // make sure the kernel has every imported file this document uses
  let any = false;
  for (const [id, text] of Object.entries(d.files || {})) { blobs.set(id, text); any = true; dbOp('readwrite', s => s.put({ id, text }), 'files').catch(() => {}); }
  delete d.files;
  for (const id of importIds(d)) if (!blobs.has(id)) { try { const r = await dbOp('readonly', s => s.get(id), 'files'); if (r) { blobs.set(id, r.text); any = true; } } catch (e) { } }
  if (kernelReady) { for (const id of importIds(d)) if (blobs.has(id)) await sendFile(id, blobs.get(id)); if (any) regen(); }
}
async function importStep(file) {
  if (!kernelReady) { toast('The kernel is still loading. Try again in a moment.'); return; }
  if (file.size > 150e6) { toast('That file is over 150 MB, too large to open here'); return; }
  showToast(`Reading ${file.name}…`);
  const text = new TextDecoder('latin1').decode(await file.arrayBuffer()), id = rid('s');
  if (!/^\s*ISO-10303-21/.test(text.slice(0, 400))) { toast('That is not a STEP file'); return; }
  const r = await sendFile(id, text); if (r.error) { toast(r.error); return; }
  blobs.set(id, text); let kept = true; try { await dbOp('readwrite', s => s.put({ id, text }), 'files'); } catch (e) { kept = false; }
  const first = !lastResult.bodies.length; addFeature('import', true); const f = editing(); f.file = id; f.fname = file.name.replace(/\.[^.]+$/, '').slice(0, 40); f.name = f.fname; if (first) needFit = true;
  openSheet(); changed(true); renderEdit(); toast(kept ? `${r.n} ${r.n > 1 ? 'bodies' : 'body'} imported` : 'Imported, but this device could not store the file. Save a .sqcad copy.');
}
const pickStep = () => $('#stepIn').click();
let saveTimer = null;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(async () => { try { doc.id ||= rid('d'); await dbOp('readwrite', s => s.put({ id: doc.id, name: doc.name, updated: Date.now(), json: JSON.stringify(doc) })); localStorage.setItem('sqcad.last', doc.id); } catch (e) { /* storage may be blocked */ } }, 500); }
function changed(structural = false) { save(); regenSoon(); if (structural) renderAll(); }
const fname = () => (doc.name || 'part').replace(/[^\w\-]+/g, '_');
function download(blob, name) { const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); }

// ============================== UI: features ==============================
let dlg = {}, justAdded = null;
let editId = null; const editing = () => doc.features.find(f => f.id === editId) || null;
let tab = 'feat';
function setTab(t) { if (t !== 'edit') dlg = {}; const wasMot = tab === 'mot' && t !== 'mot'; tab = t; for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.t === t); for (const x of ['feat', 'edit', 'par', 'bod', 'mot']) $('#tab-' + x).hidden = x !== t; $('#addbar').hidden = t === 'mot'; if (wasMot) leaveMotion(); if (t === 'mot') enterMotion(); if (t === 'edit') renderEdit(); }
for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => setTab(b.dataset.t);

function addFeature(type, quiet) {
  snap();
  const f = defaultFeature(type); let idx; justAdded = f.id;
  if (doc.rollback != null) { idx = doc.rollback; doc.features.splice(idx, 0, f); doc.rollback++; }
  else if (FINISH.has(type)) { doc.features.push(f); }
  else { const fi = doc.features.findIndex(x => FINISH.has(x.type)); idx = fi < 0 ? doc.features.length : fi; doc.features.splice(idx, 0, f); }
  editId = f.id; pick = null; sel = null; renderAll(); setTab('edit'); if (type !== 'sketch' && !quiet) openSheet();
  if (type === 'revolve') { autoAxis(f); renderEdit(); }
  if (type === 'push' && !quiet) startPick(f, 'faces', 'face');
  if (FINISH.has(type) || type === 'shell') startPick(f, type === 'shell' ? 'faces' : 'edges', type === 'shell' ? 'face' : 'edge');
  changed();
}
function ico(n, cls = 'i') { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', cls); s.innerHTML = `<use href="#i-${n}"/>`; return s; }
function coarse() { return matchMedia('(pointer:coarse)').matches; }
function renderAddbar() { const b = $('#addbar'); b.replaceChildren(...Object.entries(TYPES).map(([k, v]) => h('button', { class: 'ab', onclick: () => k === 'import' ? pickStep() : addFeature(k) }, ico(k), h('span', { text: v.label })))); }
function renderFeatures() {
  const host = $('#tab-feat'); host.replaceChildren();
  if (!doc.features.length) host.append(h('div', { class: 'muted', style: 'padding:18px 6px', text: 'Empty document. Add a Sketch, then Extrude it. Fillets and chamfers always go last so you can edit the shape without breaking them.' }));
  let sepDone = false;
  doc.features.forEach((f, i) => {
    if (FINISH.has(f.type) && !sepDone) { sepDone = true; host.append(h('div', { class: 'sep', text: 'Finishing (last)' })); }
    const st = statusMap().get(f.id), bad = (st && st.ok === false) || exprErrors[f.id];
    const rolled = doc.rollback != null && i >= doc.rollback;
    host.append(h('div', { class: `row${f.id === editId ? ' sel' : ''}${f.suppressed ? ' sup' : ''}${rolled ? ' rb' : ''}`, onclick: () => { editId = f.id; pick = null; renderAll(); setTab('edit'); } },
      h('span', { class: 'ic' }, ico(f.type)), h('span', { class: 'nm', text: f.name }),
      h('span', { class: 'dot' + (bad ? ' bad' : f.suppressed || rolled ? ' off' : '') }),
      h('button', { title: 'Suppress', text: f.suppressed ? '○' : '●', onclick: (e) => { e.stopPropagation(); snap(); f.suppressed = !f.suppressed; changed(true); } }),
      h('button', { title: 'Roll back to here', text: '⏸', onclick: (e) => { e.stopPropagation(); snap(); doc.rollback = i + 1 >= doc.features.length ? null : i + 1; changed(true); } })));
    if (bad) host.append(h('div', { class: 'err', text: exprErrors[f.id] || st.error }));
    if (doc.rollback === i + 1 && i + 1 < doc.features.length) host.append(h('div', { class: 'sep', text: 'rolled back here' }), h('button', { text: 'Resume all features', onclick: () => { snap(); doc.rollback = null; changed(true); } }));
  });
}

// ============================== UI: edit panel ==============================
function closeDlg() { if (draw) doneDraw(); editId = null; pick = null; dlg = {}; $('#pickbar').hidden = true; setTab('feat'); renderAll(); regenSoon(30); }
function cancelDlg() {
  if (draw) exitDraw(true, true); const f = editing(); if (!f || !dlg.snap) { closeDlg(); return; }
  const d = JSON.parse(dlg.snap);
  if (dlg.isNew) { d.features = d.features.filter(x => x.id !== f.id); if (d.rollback != null && d.rollback >= d.features.length) d.rollback = null; }
  dlg = {}; pick = null; $('#pickbar').hidden = true; restore(JSON.stringify(d)); editId = null; setTab('feat'); renderAll();
}
function field(label, input, hint) { return [h('div', { class: 'fld' }, h('label', { text: label }), input, ...(hint ? [h('div', { class: 'hint', text: hint })] : []))]; }
function numIn(obj, key, onCh) {
  const inp = h('input', { type: 'text', class: 'num', inputmode: coarse() ? 'none' : 'text', value: typeof obj[key] === 'number' ? +obj[key].toFixed(4) : obj[key] ?? '', autocomplete: 'off', spellcheck: 'false' }); inp.dataset.k = key;
  const hint = h('span');
  inp.addEventListener('input', () => { snap('n' + key); const v = inp.value.trim(); obj[key] = /^[-+]?(\d+\.?\d*|\.\d+)$/.test(v) ? parseFloat(v) : inp.value; showVal(); changed(); onCh?.(); });
  const showVal = () => { const { sc } = paramScope(); try { const v = evalExpr(obj[key], sc); hint.textContent = typeof obj[key] === 'number' ? '' : '= ' + +v.toFixed(4); hint.style.color = ''; } catch (e) { hint.textContent = e.message; hint.style.color = 'var(--bd)'; } };
  showVal(); const w = h('div', {}, inp, hint); hint.style.cssText = 'font-size:11.5px;color:var(--mu)'; return w;
}
function selIn(obj, key, opts, onCh) {
  const s = h('select', {}, ...opts.map(o => { const [v, l] = Array.isArray(o) ? o : [o, o]; return h('option', { value: v, text: l, selected: obj[key] === v }); }));
  s.onchange = () => { snap(); obj[key] = s.value; changed(); onCh?.(); }; return s;
}
function txtIn(obj, key) { const i = h('input', { type: 'text', value: obj[key] ?? '' }); i.oninput = () => { snap('t' + key); obj[key] = i.value; changed(); }; return i; }
const sketchOpts = (f) => { const i = doc.features.indexOf(f); return [['', '— pick —'], ...doc.features.slice(0, i).filter(x => x.type === 'sketch').map(x => [x.id, x.name])]; };
const bodyOpts = (blank) => [[ '', blank ], ...lastResult.bodies.filter(b => !b.error).map(b => [b.name, b.name])];
function refPicker(f, key, kind, noun) {
  const on = pick && pick.fid === f.id && pick.key === key;
  return h('div', { class: 'acts', style: 'margin:0' },
    h('button', { class: on ? 'on' : '', text: on ? `Picking ${noun}s…` : `Pick ${noun}s (${f[key].length})`, onclick: () => on ? stopPick() : startPick(f, key, kind) }),
    h('button', { text: 'Clear', onclick: () => { snap(); f[key] = []; changed(); renderEdit(); } }));
}
function startPick(f, key, kind) { sel = null; pick = { fid: f.id, key, kind }; $('#pickbar').hidden = false; $('#picktxt').textContent = kind === 'axis' ? 'Tap a line to revolve around' : f.type === 'push' ? 'Tap a flat face' : `Tap ${kind}s on the model`; syncCtx(); if (tab === 'edit') renderEdit(); }
function stopPick() { pick = null; $('#pickbar').hidden = true; if (tab === 'edit') renderEdit(); }
$('#pickdone').onclick = () => { if (mot.pick) motionPick(null); else stopPick(); };

function renderEdit() {
  const host = $('#tab-edit'), f = editing(); host.replaceChildren();
  if (draw && (!f || f.id !== draw.fid)) exitDraw(true, true);
  if (!f) { host.append(h('div', { class: 'muted', style: 'padding:18px 6px', text: 'Select a feature in the Features tab, or add one above.' })); return; }
  $('#pickbar').hidden = !pick;
  if (dlg.id !== f.id) { dlg = { id: f.id, snap: JSON.stringify(doc), isNew: justAdded === f.id }; justAdded = null; }
  host.append(h('div', { class: 'dhead' }, ico(f.type, 'i big'), txtIn(f, 'name'),
    h('button', { class: 'dok', title: 'Done', onclick: closeDlg }, ico('check')), h('button', { class: 'dno', title: 'Cancel', onclick: cancelDlg }, ico('close'))));
  const g = h('div', { class: 'f' }); host.append(g);
  const add = (...a) => g.append(...a.flat().filter(Boolean));
  const rerender = () => renderEdit();
  if (f.type === 'sketch') {
    add(field('Plane', selIn(f, 'plane', ['XY', 'XZ', 'YZ'])), field('Offset', numIn(f, 'offset'), 'along the plane normal (mm)'));
    host.append(h('div', { class: 'acts' }, h('button', { class: draw ? 'pri' : '', text: draw ? '✓ Done drawing' : '✏ Draw on sketch', onclick: () => draw ? doneDraw() : startDraw(f) }), h('button', { disabled: !!draw, text: '⬒ Extrude this', onclick: () => extrudeFrom(f.id) })));
    host.append(h('div', { class: 'h', text: 'Shapes' }));
    f.entities.forEach((e, i) => host.append(entityCard(f, e, i)));
    host.append(h('div', { class: 'acts' }, ...[['rect', 'Rectangle'], ['circle', 'Circle'], ['polygon', 'Polygon'], ['slot', 'Slot'], ['poly', 'Polyline']].map(([t, l]) => h('button', { text: '+ ' + l, onclick: () => { snap(); f.entities.push(newEntity(t, f.entities.length ? 'sub' : 'add')); changed(); rerender(); } }))));
    if (f.cons?.length) {
      host.append(h('div', { class: 'h', text: 'Dimensions and constraints' }));
      f.cons.forEach((c) => host.append(h('div', { class: 'cn' }, h('span', { text: SK.NAMES[c.t] }), 'v' in c ? numIn(c, 'v') : h('span'), h('button', { class: 'danger', text: '✕', onclick: () => { snap(); f.cons = f.cons.filter(x => x !== c); changed(); rerender(); drawSync(); } }))));
    }
    host.append(h('div', { class: 'muted', text: 'Sketch plane axes: XY → x,y · XZ → x right, y up(Z) · YZ → x=Y, y=Z. "Cut" shapes subtract from the shapes above them.' }));
  } else if (f.type === 'extrude' || f.type === 'revolve') {
    add(field('Sketch', selIn(f, 'sketch', sketchOpts(f), () => { if (f.type === 'revolve') { autoAxis(f); changed(); rerender(); refreshHighlights(); } })));
    if (f.type === 'extrude') add(field('Distance', numIn(f, 'distance'), 'mm'), field('Direction', selIn(f, 'dir', [['one', 'One side'], ['reverse', 'Reverse'], ['symmetric', 'Symmetric']])));
    else {
      const cur = f.axis === 'line' ? `${f.axl?.e}:${f.axl?.i}` : f.axis, ents = solveInfo.get(f.sketch)?.ents || [], o = [['v', 'Sketch vertical axis (green)'], ['u', 'Sketch horizontal axis (red)']];
      looseLines(f.sketch).forEach(e => SK.lines(e).forEach((_, i, all) => o.push([`${e.id}:${i}`, `Line ${ents.findIndex(x => x.id === e.id) + 1}${all.length > 1 ? ', part ' + (i + 1) : ''}`])));
      if (f.axis === 'line' && !o.some(x => x[0] === cur)) o.push([cur, 'Picked shape side']);
      const s = h('select', {}, ...o.map(([v, l]) => h('option', { value: v, text: l, selected: v === cur }))); s.onchange = () => { snap(); delete f.axl; if (s.value.includes(':')) { const [e, i] = s.value.split(':'); f.axis = 'line'; f.axl = { s: f.sketch, e, i: +i }; } else f.axis = s.value; changed(); refreshHighlights(); };
      const on = pick?.fid === f.id && pick.kind === 'axis';
      add(field('Axis', h('div', { class: 'two' }, s, h('button', { class: on ? 'on' : '', text: on ? 'Picking…' : 'Pick line', onclick: () => { if (on) { stopPick(); return; } startPick(f, 'axl', 'axis'); const sk = doc.features.find(x => x.id === f.sketch); if (sk) setView(flatOf(sk)); } }))));
    }
    if (f.type === 'revolve') add(field('Angle', numIn(f, 'angle'), 'degrees'));
    add(field('Operation', selIn(f, 'op', [['new', 'New body'], ['join', 'Join'], ['cut', 'Cut'], ['intersect', 'Intersect']], rerender)));
    if (f.op === 'new') add(field('Body name', txtIn(f, 'bodyName')));
    else add(field('Target', selIn(f, 'target', bodyOpts('Last body'))));
  } else if (f.type === 'import') {
    for (const [k, l] of [['x', 'Move X'], ['y', 'Move Y'], ['z', 'Move Z'], ['rx', 'Turn about X'], ['ry', 'Turn about Y'], ['rz', 'Turn about Z']]) add(field(l, numIn(f, k), k[0] === 'r' ? 'degrees' : 'mm'));
    host.append(h('div', { class: 'muted', style: 'margin-top:6px', text: 'Imported bodies have no feature history, but you can sketch on them, cut, push/pull, fillet and chamfer them. Turned first, then moved. Set these before adding fillets or cuts, which find their edges by position.' }));
  } else if (f.type === 'push') {
    add(field('Distance', numIn(f, 'distance'), 'mm, + adds and − cuts'));
    host.append(refPicker(f, 'faces', 'face', 'face'), h('div', { class: 'muted', style: 'margin-top:6px', text: f.n ? 'Drag the arrow on the model, or tap its value to type. Picking another face starts again from 0.' : 'Tap a flat face on the model.' }));
  } else if (f.type === 'fillet' || f.type === 'chamfer') {
    add(field(f.type === 'fillet' ? 'Radius' : 'Distance', numIn(f, f.type === 'fillet' ? 'radius' : 'distance'), 'mm'));
    host.append(refPicker(f, 'edges', 'edge', 'edge'), h('div', { class: 'muted', style: 'margin-top:6px', text: f.body ? 'Body: ' + f.body : 'Tap edges on the model. They are remembered by position; if the shape moves a lot, re-pick.' }));
  } else if (f.type === 'shell') {
    add(field('Thickness', numIn(f, 'thickness'), 'mm'));
    host.append(refPicker(f, 'faces', 'face', 'face'), h('div', { class: 'muted', style: 'margin-top:6px', text: 'Faces you pick are removed (open); walls stay on the rest.' }));
  } else if (f.type === 'mirror') {
    add(field('Body', selIn(f, 'body', bodyOpts('Last body'))), field('Plane', selIn(f, 'plane', ['YZ', 'XZ', 'XY'])), field('Offset', numIn(f, 'offset')), field('Result', selIn(f, 'mode', [['join', 'Join to body'], ['new', 'New body']])));
  } else if (f.type === 'pattern') {
    add(field('Body', selIn(f, 'body', bodyOpts('Last body'))), field('Type', selIn(f, 'kind', [['linear', 'Linear'], ['circular', 'Circular']], rerender)), field('Axis', selIn(f, 'axis', ['X', 'Y', 'Z'])), field('Count', numIn(f, 'count')));
    add(f.kind === 'linear' ? field('Spacing', numIn(f, 'spacing'), 'mm') : field('Total angle', numIn(f, 'angle'), '360 = full circle'));
  }
  const st = statusMap().get(f.id); const es = h('div', { class: 'err', id: 'editErr' }); host.append(es);
  const i = doc.features.indexOf(f);
  if (!draw) host.append(h('div', { class: 'acts' },
    h('button', { text: '↑', disabled: i === 0, onclick: () => { snap(); doc.features.splice(i, 1); doc.features.splice(i - 1, 0, f); changed(true); } }),
    h('button', { text: '↓', disabled: i === doc.features.length - 1, onclick: () => { snap(); doc.features.splice(i, 1); doc.features.splice(i + 1, 0, f); changed(true); } }),
    h('button', { text: 'Duplicate', onclick: () => { snap(); const c = clone(f); c.id = rid('f'); c.name += ' copy'; doc.features.splice(i + 1, 0, c); editId = c.id; changed(true); renderEdit(); } }),
    h('button', { class: 'danger', text: 'Delete', onclick: () => { snap(); doc.features.splice(i, 1); editId = null; stopPick(); changed(true); setTab('feat'); } })));
  refreshEditStatus(); syncHandle();
}
function refreshEditStatus() { const f = editing(), e = $('#editErr'); if (!f || !e) return; const st = statusMap().get(f.id); e.textContent = exprErrors[f.id] || (st && st.ok === false ? st.error : ''); }
function newEntity(t, op = 'add') {
  const b = { t, op };
  if (t === 'rect') return { ...b, cx: 0, cy: 0, w: 20, h: 20, r: 0 };
  if (t === 'circle') return { ...b, cx: 0, cy: 0, d: 10 };
  if (t === 'polygon') return { ...b, cx: 0, cy: 0, d: 20, n: 6 };
  if (t === 'slot') return { ...b, x1: -8, y1: 0, x2: 8, y2: 0, w: 6 };
  return { ...b, ptsText: '0,0\n20,0\n20,15\n0,15' };
}
const ENT = { rect: ['Rectangle', [['cx', 'Center x'], ['cy', 'Center y'], ['w', 'Width'], ['h', 'Height'], ['r', 'Corner R']]], circle: ['Circle', [['cx', 'Center x'], ['cy', 'Center y'], ['d', 'Diameter']]], polygon: ['Polygon', [['cx', 'Center x'], ['cy', 'Center y'], ['d', 'Circum Ø'], ['n', 'Sides']]], slot: ['Slot', [['x1', 'Start x'], ['y1', 'Start y'], ['x2', 'End x'], ['y2', 'End y'], ['w', 'Width']]], poly: ['Polyline', []], arc: ['Arc', [['x1', 'Start x'], ['y1', 'Start y'], ['x2', 'End x'], ['y2', 'End y'], ['b', 'Bulge']]] };
function entityCard(f, e, i) {
  const keys = ENT[e.t][1], title = e.t === 'arc' ? (e.con ? 'Construction arc' : 'Arc') : e.open ? (e.con ? 'Construction line' : 'Line') : ENT[e.t][0]; const g = h('div', { class: 'f' });
  for (const [k, l] of keys) g.append(...field(l, numIn(e, k, (SK.SIZE[e.t] || []).includes(k) ? () => lock(e, k) : null)));   // a typed size is a driving size
  if (e.t === 'poly') { const ta = h('textarea', { spellcheck: 'false' }); ta.value = e.ptsText; ta.oninput = () => { snap('pts'); e.ptsText = ta.value; changed(); }; g.append(...field('Points', ta, e.open ? 'x,y per line' : 'x,y per line (closed automatically)')); }
  return h('div', { class: 'card' }, h('div', { class: 'top' }, h('b', { text: `${i + 1}. ${title}` }),
    e.open ? null : h('select', { style: 'width:auto', onchange: (ev) => { snap(); e.op = ev.target.value; changed(); } }, h('option', { value: 'add', text: 'Add', selected: e.op !== 'sub' }), h('option', { value: 'sub', text: 'Cut', selected: e.op === 'sub' })),
    h('button', { class: 'danger', text: '✕', onclick: () => { snap(); f.entities.splice(i, 1); changed(); renderEdit(); } })), g);
}

// ============================== parameters / bodies / stats ==============================
function renderParams() {
  const host = $('#tab-par'); host.replaceChildren();
  host.append(h('div', { class: 'muted', text: 'Named values you can use in any number field, e.g. width/2 + 3. Later parameters can use earlier ones.' }));
  paramScope();
  doc.params.forEach((p, i) => {
    const n = h('input', { value: p.n, placeholder: 'name' }), e = h('input', { value: p.e, placeholder: 'value or expression' });
    const v = h('div', { class: 'v', text: p._err ? '!' : p._v != null ? +(+p._v).toFixed(3) : '' }); if (p._err) v.title = p._err;
    n.oninput = () => { snap('pn'); p.n = n.value; changed(); }; e.oninput = () => { snap('pe'); p.e = e.value; changed(); const x = paramScope(); v.textContent = p._err ? '!' : +(+p._v).toFixed(3); };
    host.append(h('div', { class: 'pl' }, n, e, v, h('button', { class: 'danger', text: '✕', onclick: () => { snap(); doc.params.splice(i, 1); changed(); renderParams(); } })));
  });
  host.append(h('div', { class: 'acts' }, h('button', { text: '+ Parameter', onclick: () => { snap(); doc.params.push({ n: 'p' + (doc.params.length + 1), e: '10' }); changed(); renderParams(); } })));
}
function renderBodies() {
  const host = $('#tab-bod'); host.replaceChildren();
  if (!lastResult.bodies.length) host.append(h('div', { class: 'muted', style: 'padding:18px 6px', text: 'No bodies yet.' }));
  lastResult.bodies.forEach((b, i) => {
    if (b.error) { host.append(h('div', { class: 'err', text: b.name + ': ' + b.error })); return; }
    const sz = b.bb[1].map((x, k) => +(x - b.bb[0][k]).toFixed(2)), mass = b.vol / 1000 * DENS[doc.material];
    host.append(h('div', { class: 'card' }, h('div', { class: 'top' }, h('b', { text: b.name }),
      h('button', { text: hiddenBodies.has(b.name) ? '○' : '●', onclick: () => { hiddenBodies.has(b.name) ? hiddenBodies.delete(b.name) : hiddenBodies.add(b.name); buildScene(); renderBodies(); refreshHighlights(); } }),
      h('button', { text: 'STL', onclick: () => exportSTL([b.name]) })),
      h('div', { class: 'muted', text: `${sz.join(' × ')} mm · ${(b.vol / 1000).toFixed(2)} cm³ · ${mass.toFixed(1)} g ${doc.material}` })));
  });
  host.append(h('div', { class: 'f', style: 'margin-top:14px' }, ...field('Material', selIn(doc, 'material', Object.keys(DENS), () => { renderBodies(); updateStat(); }))));
}
function updateStat() {
  const bs = lastResult.bodies.filter(b => !b.error), vol = bs.reduce((a, b) => a + b.vol, 0);
  const bb = bounds(), sz = bb.getSize(new THREE.Vector3());
  $('#stat').replaceChildren(...[h('span', {}, 'Bodies ', h('b', { text: bs.length })), h('span', {}, 'Volume ', h('b', { text: (vol / 1000).toFixed(2) + ' cm³' })),
    h('span', {}, 'Mass ', h('b', { text: (vol / 1000 * DENS[doc.material]).toFixed(1) + ' g' }), ' ' + doc.material), bs.length ? h('span', {}, 'Size ', h('b', { text: `${sz.x.toFixed(1)} × ${sz.y.toFixed(1)} × ${sz.z.toFixed(1)} mm` })) : null,
    h('span', {}, 'Features ', h('b', { text: doc.features.length }))].filter(Boolean));
}
function renderAll() { renderFeatures(); if (tab === 'edit') renderEdit(); if (tab === 'par') renderParams(); if (tab === 'mot') renderMotion(); renderBodies(); updUndo(); syncHandle(); }
for (const b of document.querySelectorAll('#tabs button')) { const o = b.onclick; b.onclick = () => { o(); if (b.dataset.t === 'par') renderParams(); }; }

// ============================== motion: joints and clash check ==============================
// Joints only pose the bodies while the Motion tab is open. The model itself always stays where it was drawn.
const mot = { open: null, pick: null, play: null, run: null, res: null }, clashWait = new Map();
const motGroup = new THREE.Group(); scene.add(motGroup);
const joints = () => doc.joints ||= [], jval = (j, k = 'v') => { try { const v = evalExpr(j[k], paramScope().sc); return Number.isFinite(v) ? v : 0; } catch (e) { return 0; } };
const unitOf = (j) => j.t === 'turn' ? '°' : ' mm', nm1 = (x) => +x.toFixed(1);
const tight = (v) => v.map(x => +x.toFixed(6));
function axisAt(ref) {   // {body, kind, p} -> axis on the model as it is now
  const o = bodyObjs.find(x => x.b.name === ref.body)?.b || lastResult.bodies.find(b => b.name === ref.body && !b.error); if (!o) return null;
  const gi = elGroupAt(ref.body, ref.p, ref.kind); if (gi == null) return null;
  if (ref.kind === 'face') return MO.axisOfFace(o.V, o.N, o.T, o.faceGroups[gi]);
  const g = o.edgeGroups[gi], P = []; for (let i = g.start; i < g.start + g.count; i++) if (i === g.start || (i - g.start) % 2) P.push([o.L[i * 3], o.L[i * 3 + 1], o.L[i * 3 + 2]]);
  return MO.axisOfEdge(P);
}
let jointsStale = false;
function jointsAfterRegen() { jointsStale = true; mot.run = null; mot.res = null; }
function refreshAxes() {   // the axis follows the edge or face it was picked on when sizes change
  jointsStale = false;
  for (const j of joints()) { if (!j.ref) continue; const a = axisAt(j.ref); j.lost = !a || a.k !== j.k; if (j.lost) continue; const s = a.n[0] * j.n[0] + a.n[1] * j.n[1] + a.n[2] * j.n[2] < 0 ? -1 : 1; j.p = tight(a.p); j.n = tight(a.n.map(x => x * s)); }
}
const posing = () => tab === 'mot' && !mot.pick;
function movesNow(over) { const M = {}; for (const b of lastResult.bodies) { const m = MO.movesOf(joints(), b.name, j => over && j.id in over ? over[j.id] : jval(j)); if (m.length) M[b.name] = m; } return M; }
function applyPoses(over) {
  if (jointsStale) refreshAxes();
  const on = posing(), M = on ? movesNow(over) : {};
  for (const o of bodyObjs) { o.grp.matrixAutoUpdate = false; o.grp.matrix.set(...MO.matrixOf(M[o.b.name] || [])); o.grp.updateMatrixWorld(true); }
  drawMotion(M);
}
function drawMotion(M) {   // axis of the open joint, and the overlap found by the last check
  for (const c of [...motGroup.children]) { motGroup.remove(c); c.geometry?.dispose(); }
  if (tab !== 'mot') return;
  const j = joints().find(x => x.id === mot.open);
  if (j?.n && j.t !== 'fix') {
    const bb = bounds().getSize(new THREE.Vector3()).length() || 60, L = bb * 0.3, m = new THREE.Matrix4().set(...MO.matrixOf(j.base && !mot.pick ? (M[j.base] || []) : []));
    const P = new THREE.Vector3(...j.p), N = new THREE.Vector3(...j.n), at = (t) => P.clone().addScaledVector(N, t).applyMatrix4(m);
    const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints([at(-L), at(L)]), new THREE.LineBasicMaterial({ color: 0xff7a00, depthTest: false })); l.renderOrder = 9; motGroup.add(l);
    const c = new THREE.Mesh(new THREE.ConeGeometry(bb * 0.012, bb * 0.045, 16), new THREE.MeshBasicMaterial({ color: 0xff7a00, depthTest: false })); c.position.copy(at(L)); c.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), at(L).sub(at(-L)).normalize()); c.renderOrder = 9; motGroup.add(c);
  }
  for (const r of mot.res?.here || []) if (r.V) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(r.V, 3)); g.setIndex(new THREE.BufferAttribute(r.T, 1)); const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0xff3b30, depthTest: false, transparent: true, opacity: 0.85, side: THREE.DoubleSide })); m.renderOrder = 10; motGroup.add(m); }
}
function enterMotion() { sel = null; editId = null; pick = null; $('#pickbar').hidden = true; refreshHighlights(); syncCtx(); renderFeatures(); applyPoses(); renderMotion(); }
function leaveMotion() { stopPlay(); mot.run = null; mot.res = null; mot.pick = null; $('#pickbar').hidden = true; applyPoses(); }
function moved() { mot.res = null; applyPoses(); $('#motres')?.replaceChildren(); }
function addJoint() {
  const B = lastResult.bodies.filter(b => !b.error).map(b => b.name), free = B.filter(n => !joints().some(j => j.body === n)); if (B.length < 1 || !free.length) { toast(B.length ? 'Every body already has a joint' : 'Add a body first'); return; }
  snap(); const body = free.length > 1 && free.length === B.length ? free[1] : free[0], base = B.find(n => n !== body && !MO.carried(joints(), body).has(n)) || '';
  const j = { id: rid('j'), name: 'Joint ' + (joints().length + 1), t: 'turn', body, base, min: -90, max: 90, v: 0 }; joints().push(j); mot.open = j.id; save(); renderMotion(); motionPick(j.id);
}
function motionPick(id) {
  mot.pick = id; stopPlay(); const j = joints().find(x => x.id === id); $('#pickbar').hidden = !j;
  if (j) { $('#picktxt').textContent = j.t === 'turn' ? 'Tap a hole, round edge or cylinder' : 'Tap a straight edge or flat face'; if (isPhone()) setSheet(false); } else if (isPhone()) setSheet(true);
  renderMotion(); moved();
}
function motionTap(e) {
  if (mot.run || planesGroup.visible) return; const r = pickAt(e), edge = r.edge && (!r.face || r.edge.d <= r.face.d + r.slack);
  const j = joints().find(x => x.id === mot.pick);
  if (!j) { const b = (r.face || r.edge)?.body, k = b && joints().find(x => x.body === b); if (k) { mot.open = k.id; renderMotion(); applyPoses(); $('#tab-mot .jt.on')?.scrollIntoView({ block: 'nearest' }); } return; }
  const near = []; for (const o of bodyObjs) if (o.grp.visible) for (const q of ray.intersectObject(o.edges)) if (!r.face || q.distance <= r.face.d + r.slack) near.push({ kind: 'edge', body: o.b.name, p: q.point.toArray(), g: o.b.edgeGroups.findIndex(g => q.index >= g.start && q.index < g.start + g.count), off: ray.ray.distanceToPoint(q.point) });
  near.sort((a, b) => a.off - b.off); const seen = new Set(), E = near.filter(q => { const k = q.body + '|' + q.g; return !seen.has(k) && seen.add(k); }).slice(0, 12);
  const kindOf = (q) => axisAt({ body: q.body, kind: q.kind, p: q.p })?.k, F = r.face ? [{ kind: 'face', ...r.face }] : [];
  const tries = j.t === 'turn' ? [...E.filter(q => kindOf(q) === 'circle'), ...F.filter(q => kindOf(q) === 'round'), ...E] : edge ? [...E, ...F] : [...F, ...E]; if (!tries.length) return;   // a hole beside a straight edge wins when the joint turns
  for (const q of tries) { const ref = { body: q.body, kind: q.kind, p: q.p.map(x => +x.toFixed(3)) }, a = axisAt(ref); if (!a || (j.t === 'turn' && a.k === 'flat')) continue; snap(); Object.assign(j, { ref, p: tight(a.p), n: tight(a.n), k: a.k, lost: false }); save(); motionPick(null); $('#tab-mot .jt.on')?.scrollIntoView({ block: 'start' }); toast('Axis set. Drag the slider to try it.'); return; }
  toast(j.t === 'turn' ? 'No turning axis there. Tap a round edge, a hole or a hinge edge.' : 'No direction there. Tap a straight edge or a flat face.');
}
function setJ(j, v) { j.v = v; const c = $(`#tab-mot [data-j="${j.id}"]`); if (c) { c.querySelector('input[type=range]').value = v; const n = c.querySelector('input.num'); if (n && n !== document.activeElement) n.value = nm1(v); } moved(); }
function stopPlay() { if (!mot.play) return; cancelAnimationFrame(mot.play.raf); mot.play = null; save(); for (const b of document.querySelectorAll('#tab-mot .jp')) b.textContent = '▶'; }
function playJoint(j) {
  if (mot.play?.id === j.id) { stopPlay(); return; } stopPlay(); mot.run = null; const a = jval(j, 'min'), b = jval(j, 'max'); if (!(b > a)) { toast('The upper limit must be above the lower limit'); return; }
  snap(); let ph = Math.acos(1 - 2 * Math.max(0, Math.min(1, (jval(j) - a) / (b - a)))), last = performance.now(); renderMotion(); const me = mot.play = { id: j.id };
  const step = (t) => { if (mot.play !== me) return; ph += Math.min(60, t - last) / 1000 * 1.3; last = t; setJ(j, +(a + (b - a) * (1 - Math.cos(ph)) / 2).toFixed(2)); me.raf = requestAnimationFrame(step); }; me.raf = requestAnimationFrame(step);
  const el = $(`#tab-mot [data-j="${j.id}"] .jp`); if (el) el.textContent = '■';
}
// ---- clash check ----
const CLASH = 0.05;   // mm3; below this it is surfaces touching, not overlap
const pairKey = (a, b) => [a, b].sort().join(' × ');
function pairsFor(A, B) { const off = new Set(doc.clashOff ||= []), P = []; for (const a of A) for (const b of B) if (a !== b && !P.some(q => q[0] === b && q[1] === a) && !off.has(pairKey(a, b))) P.push([a, b]); return P; }
function askClash(rdoc, over, pairs, mesh) { const req = ++reqId; return new Promise(res => { clashWait.set(req, res); worker.postMessage({ type: 'clash', req, doc: rdoc, moves: movesNow(over), pairs, mesh }); }); }
async function checkHere() {
  if (!kernelReady) return; stopPlay(); const N = lastResult.bodies.filter(b => !b.error).map(b => b.name), pairs = pairsFor(N, N); if (!pairs.length) { toast('Needs at least two bodies to compare'); return; }
  const me = mot.run = {}; showRes([h('div', { class: 'muted', text: 'Checking…' })]); const r = await askClash(resolveDoc().rdoc, null, pairs, true); if (mot.run !== me) return; mot.run = null;
  if (r.error) { showRes([h('div', { class: 'cl un' }, h('span', { text: r.error }))]); return; }
  mot.res = { here: r.out.filter(x => x.vol > CLASH) }; applyPoses(); const bad = r.out.filter(x => x.err);
  showRes([...mot.res.here.map(x => h('div', { class: 'cl' }, h('span', { text: `${x.a} × ${x.b}: overlap ${x.vol < 10 ? x.vol.toFixed(2) : x.vol.toFixed(0)} mm³` }), ignoreBtn(x))), ...bad.map(unread),
    !mot.res.here.length && !bad.length ? h('div', { class: 'cl ok' }, h('span', { text: `No clash here · ${pairs.length} pair${pairs.length > 1 ? 's' : ''} checked` })) : null]);
}
const unread = (x) => h('div', { class: 'cl un' }, h('span', { text: `${x.a} × ${x.b}: could not be compared` }));
const ignoreBtn = (x) => h('button', { text: 'Ignore pair', onclick: () => { snap(); (doc.clashOff ||= []).push(pairKey(x.a, x.b)); save(); renderMotion(); moved(); } });
function showRes(nodes) { $('#motres')?.replaceChildren(...nodes.filter(Boolean)); if (nodes.length) $('#tab-mot').scrollTop = 0; }
async function sweep(j) {   // step the joint through its travel, then close in on where each clash starts and ends
  if (!kernelReady) return; stopPlay(); const a = jval(j, 'min'), b = jval(j, 'max'); if (!(b > a)) { toast('The upper limit must be above the lower limit'); return; }
  const N = lastResult.bodies.filter(x => !x.error).map(x => x.name), S = MO.carried(joints(), j.body), pairs = pairsFor(N.filter(n => S.has(n)), N.filter(n => !S.has(n))); if (!pairs.length) { toast('Nothing for it to hit: it needs another body'); return; }
  const me = mot.run = {}, rdoc = resolveDoc().rdoc, n = j.t === 'turn' ? Math.max(12, Math.min(72, Math.ceil((b - a) / 5))) : 30, T = Array.from({ length: n + 1 }, (_, i) => a + (b - a) * i / n), hit = pairs.map(() => []), bad = new Set(); mot.res = null; let fail = null;
  const at = async (t, P) => { const r = await askClash(rdoc, { [j.id]: t }, P, false); if (r.error) fail = r.error; return r.out || []; };
  const bar = h('span', { text: '' }); showRes([h('div', { class: 'cl un' }, bar, h('button', { text: 'Stop', onclick: () => { mot.run = null; applyPoses(); showRes([]); } }))]);
  for (let i = 0; i <= n; i++) { bar.textContent = `Checking ${j.name}: ${nm1(T[i])}${unitOf(j)}`; applyPoses({ [j.id]: T[i] }); const o = await at(T[i], pairs); if (mot.run !== me) return; if (fail) break; o.forEach((x, k) => { hit[k].push(x.vol); if (x.err) bad.add(k); }); }
  if (fail) { mot.run = null; applyPoses(); showRes([h('div', { class: 'cl un' }, h('span', { text: fail }))]); return; }
  const out = [];
  for (let k = 0; k < pairs.length; k++) for (let i = 0; i <= n; i++) {
    if (!(hit[k][i] > CLASH)) continue; let e = i; while (e < n && hit[k][e + 1] > CLASH) e++;
    const edge = async (clear, clash) => { for (let q = 0; q < 6; q++) { const m = (clear + clash) / 2; bar.textContent = `Finding the exact ${j.t === 'turn' ? 'angle' : 'position'}…`; const v = (await at(m, [pairs[k]]))[0]?.vol; if (mot.run !== me) return null; if (v > CLASH) clash = m; else clear = m; } return clash; };
    const lo = i ? await edge(T[i - 1], T[i]) : a, hi = mot.run === me ? (e < n ? await edge(T[e + 1], T[e]) : b) : null; if (mot.run !== me) return; out.push({ a: pairs[k][0], b: pairs[k][1], lo, hi, vol: Math.max(...hit[k].slice(i, e + 1)), i, e, n }); i = e;
  }
  mot.run = null; mot.sweep = out; applyPoses(); const U = unitOf(j);
  showRes([...out.map(x => h('div', { class: 'cl' }, h('span', { text: `${x.a} × ${x.b}: clash ${x.i === 0 && x.e === x.n ? 'over the whole travel' : x.i === 0 ? `up to ${nm1(x.hi)}${U}` : x.e === x.n ? `from ${nm1(x.lo)}${U} on` : `from ${nm1(x.lo)}${U} to ${nm1(x.hi)}${U}`} · worst ${x.vol < 10 ? x.vol.toFixed(2) : x.vol.toFixed(0)} mm³` }), h('button', { text: 'Show', onclick: () => { snap(); setJ(j, +((x.lo + x.hi) / 2).toFixed(2)); save(); checkHere(); } }), ignoreBtn(x))),
    ...[...bad].map(k => unread({ a: pairs[k][0], b: pairs[k][1] })), !out.length && !bad.size ? h('div', { class: 'cl ok' }, h('span', { text: `${j.name} is clear from ${nm1(a)}${U} to ${nm1(b)}${U}` })) : null,
    h('div', { class: 'muted', text: `Checked every ${nm1((b - a) / n)}${U} with the other joints where they are now. A brief touch between steps can be missed.` })]);
}
function renderMotion() {
  const host = $('#tab-mot'), J = joints(), keep = host.scrollTop; host.replaceChildren(); const names = lastResult.bodies.filter(b => !b.error).map(b => b.name);
  host.append(h('div', { class: 'acts' }, h('button', { class: J.length ? '' : 'pri', text: '+ Joint', disabled: names.length < 2, onclick: addJoint }), h('button', { text: 'Check here', disabled: names.length < 2, onclick: checkHere }), J.some(j => j.t !== 'fix') ? h('button', { text: 'All to zero', onclick: () => { stopPlay(); snap(); for (const j of J) j.v = 0; save(); renderMotion(); moved(); } }) : null));
  host.append(h('div', { id: 'motres' }));
  if (!J.length) host.append(h('div', { class: 'muted', style: 'padding:14px 6px', text: names.length > 1 ? 'Join two bodies so one can turn or slide against the other, then check whether they hit.' : 'Motion needs at least two bodies. Make an extrude with "New body", or import a STEP file.' }));
  for (const j of J) {
    const on = mot.open === j.id, a = jval(j, 'min'), b = jval(j, 'max'), wrong = !names.includes(j.body) ? `Body "${j.body}" is no longer in the model` : j.base && !names.includes(j.base) ? `Body "${j.base}" is no longer in the model` : j.t !== 'fix' && !j.n ? 'Pick its axis to make it move' : j.lost ? 'The edge or face it was picked on has changed. Pick the axis again.' : j.t !== 'fix' && !(b > a) ? 'The upper limit must be above the lower limit' : null;
    const card = h('div', { class: 'jt' + (on ? ' on' : '') }); card.dataset.j = j.id; const re = () => { save(); renderMotion(); moved(); };
    card.append(h('div', { class: 'jh' }, h('b', { text: `${j.name} · ${j.body}`, onclick: () => { mot.open = on ? null : j.id; renderMotion(); applyPoses(); } }), j.t !== 'fix' && j.n ? h('button', { class: 'jp', title: 'Play', text: mot.play?.id === j.id ? '■' : '▶', onclick: () => playJoint(j) }) : null, j.t !== 'fix' && j.n ? h('button', { text: 'Check travel', onclick: () => sweep(j) }) : null, h('button', { title: 'Settings', text: on ? '▴' : '▾', onclick: () => { mot.open = on ? null : j.id; renderMotion(); applyPoses(); } })));
    if (wrong) card.append(h('div', { class: 'err', text: wrong }));
    if (j.t !== 'fix' && j.n) {
      const s = h('input', { type: 'range', min: a, max: b, step: 'any', value: jval(j) }); s.setAttribute('aria-label', j.name); s.oninput = () => { stopPlay(); mot.run = null; snap('jv' + j.id); setJ(j, +(+s.value).toFixed(1)); save(); };
      card.append(h('div', { class: 'js' }, h('span', { class: 'muted', text: nm1(a) }), s, h('span', { class: 'muted', text: nm1(b) }), numIn(j, 'v', () => { s.value = jval(j); moved(); })));
    }
    if (on) {
      const sel1 = (k, opts, fn) => { const s = h('select', {}, ...opts.map(([v, l]) => h('option', { value: v, text: l, selected: j[k] === v }))); s.onchange = () => { const old = j[k]; snap(); j[k] = s.value; if (fn?.(old) === false) { j[k] = old; undoS.pop(); updUndo(); } re(); }; return s; };
      const okLoop = () => { if (j.base === j.body || MO.loops(J, j.body)) { toast('That would make the bodies hold each other in a loop'); return false; } };
      const g = h('div', { class: 'f', style: 'margin-top:8px' }); card.append(g);
      g.append(...[field('Name', (() => { const i = h('input', { type: 'text', value: j.name }); i.oninput = () => { snap('jn'); j.name = i.value; save(); }; return i; })()), field('Type', sel1('t', [['turn', 'Turn'], ['slide', 'Slide'], ['fix', 'Fixed together']], (old) => { if (j.t !== old) { if (j.t === 'turn') { Object.assign(j, { min: -90, max: 90, v: 0 }); if (j.k === 'flat') Object.assign(j, { n: undefined, p: undefined, ref: undefined, k: undefined }); } if (j.t === 'slide') Object.assign(j, { min: 0, max: 20, v: 0 }); } })),
        field('Moving body', sel1('body', names.concat(names.includes(j.body) ? [] : [j.body]).filter(n => n === j.body || !J.some(x => x.body === n)).map(n => [n, n]), okLoop)), field('Attached to', sel1('base', [['', 'Ground (fixed)'], ...names.concat(!j.base || names.includes(j.base) ? [] : [j.base]).filter(n => n !== j.body).map(n => [n, n])], okLoop)),
        ...(j.t === 'fix' ? [] : [field('Lower limit', numIn(j, 'min', () => { const s = card.querySelector('input[type=range]'); if (s) s.min = jval(j, 'min'); })), field('Upper limit', numIn(j, 'max', () => { const s = card.querySelector('input[type=range]'); if (s) s.max = jval(j, 'max'); }))])].flat(2));
      card.append(h('div', { class: 'acts', style: 'margin-bottom:0' }, j.t === 'fix' ? null : h('button', { class: mot.pick === j.id ? 'on' : j.n ? '' : 'pri', text: mot.pick === j.id ? 'Picking…' : j.n ? 'Pick axis again' : 'Pick axis', onclick: () => motionPick(mot.pick === j.id ? null : j.id) }), j.t !== 'fix' && j.n ? h('button', { text: 'Reverse', onclick: () => { snap(); j.n = j.n.map(x => -x || 0); re(); } }) : null,
        h('button', { class: 'danger', text: 'Delete', onclick: () => { snap(); if (mot.pick) motionPick(null); stopPlay(); doc.joints = J.filter(x => x !== j); re(); } })));
    }
    host.append(card);
  }
  if (doc.clashOff?.length) host.append(h('div', { class: 'h', text: 'Ignored pairs' }), ...doc.clashOff.map(k => h('div', { class: 'cl ok' }, h('span', { text: k }), h('button', { text: 'Check again', onclick: () => { snap(); doc.clashOff = doc.clashOff.filter(x => x !== k); save(); renderMotion(); } }))));
  host.scrollTop = keep;
}

// ============================== file ops ==============================
function exportSTL(names) {
  const bs = lastResult.bodies.filter(b => !b.error && (!names || names.includes(b.name))); if (!bs.length) return toast('Nothing to export');
  let n = 0; for (const b of bs) n += b.T.length / 3;
  const buf = new ArrayBuffer(84 + n * 50), dv = new DataView(buf); dv.setUint32(80, n, true); let o = 84;
  const a = new THREE.Vector3(), bb = new THREE.Vector3(), c = new THREE.Vector3(), nn = new THREE.Vector3();
  for (const b of bs) for (let i = 0; i < b.T.length; i += 3) {
    a.fromArray(b.V, b.T[i] * 3); bb.fromArray(b.V, b.T[i + 1] * 3); c.fromArray(b.V, b.T[i + 2] * 3);
    nn.subVectors(bb, a).cross(c.clone().sub(a)).normalize(); for (const v of [nn, a, bb, c]) { dv.setFloat32(o, v.x, true); dv.setFloat32(o + 4, v.y, true); dv.setFloat32(o + 8, v.z, true); o += 12; } o += 2;
  }
  download(new Blob([buf], { type: 'model/stl' }), (names?.length === 1 ? names[0].replace(/\W+/g, '_') : fname()) + '.stl');
}
function exportSTEP() { const { rdoc } = resolveDoc(); worker.postMessage({ type: 'step', req: ++reqId, doc: rdoc }); }
async function openDocs() {
  const all = await dbOp('readonly', s => s.getAll()) || []; all.sort((a, b) => b.updated - a.updated);
  const box = h('div', { class: 'box' }, h('h3', { text: 'Open document' }));
  if (!all.length) box.append(h('div', { class: 'muted', text: 'Nothing saved yet.' }));
  for (const d of all) box.append(h('div', { class: 'row', onclick: () => { loadDoc(JSON.parse(d.json)); closeModal(); } }, h('span', { class: 'nm', text: d.name }), h('span', { class: 'muted', text: new Date(d.updated).toLocaleDateString() }),
    h('button', { class: 'danger', text: '✕', onclick: async (e) => { e.stopPropagation(); await dbOp('readwrite', s => s.delete(d.id)); for (const id of importIds(JSON.parse(d.json))) if (id && !all.some(o => o.id !== d.id && o.json.includes(id)) && !importIds(doc).includes(id)) await dbOp('readwrite', s => s.delete(id), 'files').catch(() => {}); openDocs(); } })));
  box.append(h('div', { class: 'acts' }, h('button', { text: 'Close', onclick: closeModal }))); showModal(box);
}
function showModal(b) { const m = $('#modal'); m.replaceChildren(b); m.hidden = false; m.onclick = (e) => { if (e.target === m) closeModal(); }; }
const closeModal = () => { $('#modal').hidden = true; };

// ============================== tap-to-draw sketching ==============================
let draw = null; const drawGroup = new THREE.Group(); scene.add(drawGroup);
const planeOf = (f) => { let off = 0; try { off = evalExpr(f.offset ?? 0, paramScope().sc); } catch (e) { } return { pl: f.plane || 'XY', off }; };
const P2W = (pl, off, u, v) => pl === 'XY' ? [u, v, off] : pl === 'XZ' ? [u, -off, v] : [off, u, v];
function hitUV(e, f) {
  const { pl, off } = planeOf(f);
  const N = new THREE.Vector3(...(pl === 'XY' ? [0, 0, 1] : pl === 'XZ' ? [0, 1, 0] : [1, 0, 0]));
  const p0 = new THREE.Vector3(...(pl === 'XY' ? [0, 0, off] : pl === 'XZ' ? [0, -off, 0] : [off, 0, 0]));
  ray.setFromCamera(ndc(e), camera);
  const p = ray.ray.intersectPlane(new THREE.Plane(N, -N.dot(p0)), new THREE.Vector3()); if (!p) return null;
  return pl === 'XY' ? [p.x, p.y] : pl === 'XZ' ? [p.x, p.z] : [p.y, p.z];
}
function mmPerPx(f) {
  const r = cv.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
  const a = hitUV({ clientX: x, clientY: y }, f), b = hitUV({ clientX: x + 100, clientY: y }, f), c = hitUV({ clientX: x, clientY: y + 100 }, f);
  return a && b && c ? Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - a[0], c[1] - a[1])) / 100 : 0.5;
}
function snapPts(f) {
  const ents = solveInfo.get(f.id)?.ents || [], o = [Object.assign([0, 0], { ref: { k: 'p', e: 'O', i: 0 } })];
  for (const e of ents) {
    SK.points(e).forEach((q, i) => o.push(Object.assign(q.slice(), { ref: { k: 'p', e: e.id, i } })));
    if (e.t === 'circle' || e.t === 'polygon') { const r = e.d / 2; for (const q of [[r, 0], [-r, 0], [0, r], [0, -r]]) o.push(Object.assign([e.cx + q[0], e.cy + q[1]], e.t === 'circle' ? { ref: { k: 'c', e: e.id } } : {})); }
    if (e.t === 'arc') o.push(SK.arcInfo(e).mid);
    if (e.t === 'poly') SK.lines(e).forEach(([a, b]) => o.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]));
  }
  return o.filter(q => Number.isFinite(q[0]) && Number.isFinite(q[1]));
}
function snapAt(uv, f) {
  const mp = mmPerPx(f); draw.mp = mp; let best = null, bd = 14 * mp;
  for (const q of draw.sp) { const d = Math.hypot(q[0] - uv[0], q[1] - uv[1]); if (d < bd) { bd = d; best = q; } }
  if (best) return { p: best.slice(), k: 'pt', ref: best.ref };
  const s = mp * 16, k = Math.pow(10, Math.floor(Math.log10(s))), r = s / k, step = k * (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10);
  return { p: [Math.round(uv[0] / step) * step, Math.round(uv[1] / step) * step], k: 'grid', step };
}
const r3 = (x) => Math.round(x * 1000) / 1000;
function shapeLoops(d) {   // preview polylines in sketch (u,v) coords
  const p = d.pts, c = d.cur; if (!c) return [];
  const circ = (cx, cy, r) => Array.from({ length: 49 }, (_, i) => [cx + r * Math.cos(i / 48 * 2 * Math.PI), cy + r * Math.sin(i / 48 * 2 * Math.PI)]);
  if (isLine(d)) return p.length ? [[...p, c]] : d.lineA && d.moved ? [[d.lineA.p, c]] : [];
  if (d.tool === 'arc') return p.length > 1 ? [outline(arcEnt(p[0], p[1], c) || { open: true, pts: [p[0], p[1]] })] : p.length ? [[p[0], c]] : d.lineA && d.moved ? [[d.lineA.p, c]] : [];
  if (!p.length) return [];
  const a = p[0];
  if (d.tool === 'rect') return [[a, [c[0], a[1]], c, [a[0], c[1]], a]];
  if (d.tool === 'crect') { const x = Math.abs(c[0] - a[0]), y = Math.abs(c[1] - a[1]); return [[[a[0] - x, a[1] - y], [a[0] + x, a[1] - y], [a[0] + x, a[1] + y], [a[0] - x, a[1] + y], [a[0] - x, a[1] - y]]]; }
  if (d.tool === 'polygon') return [outline({ t: 'polygon', cx: a[0], cy: a[1], d: 2 * Math.hypot(c[0] - a[0], c[1] - a[1]), n: 6 })];
  if (d.tool === 'circle') return [circ(a[0], a[1], Math.hypot(c[0] - a[0], c[1] - a[1]))];
  if (d.tool === 'slot') { const r = d.slotW / 2; return [[a, c], circ(a[0], a[1], r), circ(c[0], c[1], r)]; }
  return [];
}
function readout(d) {
  const p = d.pts, c = d.cur; if (!c) return '';
  const a = p[0], f = (x) => +x.toFixed(2);
  if (isLine(d)) { const l = p.at(-1) || (d.moved && d.lineA?.p); if (l) return `L ${f(Math.hypot(c[0] - l[0], c[1] - l[1]))}${p.length > 1 ? ' · tap the last point to end' : p.length ? ' · tap the end point' : ''}`; }
  if (d.tool === 'trim') return d.trim ? 'Release to remove the red piece' : 'Tap the piece to remove';
  if (d.tool === 'arc') { const l = p[0] || (d.moved && d.lineA?.p); if (p.length > 1) { const x = arcEnt(p[0], p[1], c); return x ? `R ${f(SK.arcInfo(x).r)} · tap where the arc passes` : 'Tap where the arc passes'; } return l ? `Ends ${f(Math.hypot(c[0] - l[0], c[1] - l[1]))} apart · tap the end` : 'Tap the start of the arc'; }
  if (a && d.tool === 'crect') return `W ${f(2 * Math.abs(c[0] - a[0]))} × H ${f(2 * Math.abs(c[1] - a[1]))}`;
  if (!a) return `x ${f(c[0])}  y ${f(c[1])}`;
  if (d.tool === 'rect') return `W ${f(Math.abs(c[0] - a[0]))} × H ${f(Math.abs(c[1] - a[1]))}`;
  if (d.tool === 'circle' || d.tool === 'polygon') return `Ø ${f(2 * Math.hypot(c[0] - a[0], c[1] - a[1]))}`;
  if (d.tool === 'slot') return `L ${f(Math.hypot(c[0] - a[0], c[1] - a[1]))}`;
  const l = p[p.length - 1]; return `pt ${p.length + 1} · seg ${f(Math.hypot(c[0] - l[0], c[1] - l[1]))}`;
}
function drawPreview() {
  for (const c of [...drawGroup.children]) { drawGroup.remove(c); c.geometry?.dispose(); }
  const f = draw && doc.features.find(x => x.id === draw.fid); if (!f) return;
  const { pl, off } = planeOf(f), pts = [];
  for (const L of shapeLoops(draw)) for (let i = 0; i + 1 < L.length; i++) pts.push(new THREE.Vector3(...P2W(pl, off, ...L[i])), new THREE.Vector3(...P2W(pl, off, ...L[i + 1])));
  if (pts.length) { const l = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0xffd24a, depthTest: false })); l.renderOrder = 10; drawGroup.add(l); }
  const mk = []; if (draw.cur) mk.push(new THREE.Vector3(...P2W(pl, off, ...draw.cur)));
  if (draw.tool === 'trim') mk.length = 0; for (const q of draw.pts) mk.push(new THREE.Vector3(...P2W(pl, off, ...q)));
  if (mk.length) { const pm = new THREE.Points(new THREE.BufferGeometry().setFromPoints(mk), new THREE.PointsMaterial({ color: draw.snapK === 'pt' ? 0x6dff9c : 0xffffff, size: 9, sizeAttenuation: false, depthTest: false })); pm.renderOrder = 11; drawGroup.add(pm); }
  if (draw.tool === 'trim' && draw.trim) { const c = draw.trim.cut, q = Array.from({ length: 41 }, (_, i) => new THREE.Vector3(...P2W(pl, off, ...SK.curvePt(c, i / 40)))), g = new THREE.BufferGeometry().setFromPoints(q); for (const [o, w] of [[g, 12]]) { const l = new THREE.Line(o, new THREE.LineBasicMaterial({ color: 0xff4d42, depthTest: false })); l.renderOrder = w; drawGroup.add(l); const pm = new THREE.Points(o, new THREE.PointsMaterial({ color: 0xff4d42, size: 5 * renderer.getPixelRatio(), sizeAttenuation: false, depthTest: false })); pm.renderOrder = w; drawGroup.add(pm); } }
  drawOverlay(f, pl, off);
  const inf = solveInfo.get(f.id); $('#drawinfo').textContent = draw.tool !== 'select' && draw.cur ? readout(draw) : !f.entities.length ? 'Pick a shape and draw' : inf?.ok ? (inf.dof ? `${inf.dof} free to move` : 'Fully defined') : inf ? 'Conflict' : '';
}
function startDraw(f) {
  if (draw) exitDraw(true, true);
  sel = null; ensureIds(f); resolveDoc();
  draw = { fid: f.id, tool: f.entities.length ? 'select' : 'rect', op: 'add', sel: [], con: null, focus: null, refs: [], pts: [], cur: null, stage: 0, slotW: 6, ptrs: new Set(), sp: [], saved: { l: controls.mouseButtons.LEFT, t: { ...controls.touches }, ph: document.documentElement.style.getPropertyValue('--ph') } };
  draw.sp = snapPts(f);
  controls.mouseButtons.LEFT = -1; controls.touches = { ONE: -1, TWO: THREE.TOUCH.DOLLY_PAN };
  axes.visible = false; document.body.classList.add('drawing'); lockUI(true); if (isPhone()) setSheet(false);
  $('#drawbar').hidden = false; syncDrawBar();
  setView(flatOf(f));
  if (tab !== 'edit') setTab('edit'); else renderEdit();
  buildScene(); refreshHighlights(); drawSync();
}
function exitDraw(quiet, keep) {
  if (!draw) return; const s = draw.saved; draw = null;
  controls.mouseButtons.LEFT = s.l; controls.touches = s.t; if (isPhone()) setPh(parseFloat(s.ph) || innerHeight * 0.44);
  $('#drawbar').hidden = true; $('#tgrid').hidden = true; $('#dimbar').hidden = true; axes.visible = grid.visible; document.body.classList.remove('drawing'); lockUI(false); $('#labels').replaceChildren(); lbls = []; drawPreview(); buildScene(); refreshHighlights(); syncCtx();
  if (!quiet && tab === 'edit') renderEdit();
}
function syncDrawBar() {
  for (const b of document.querySelectorAll('#drawbar [data-tool]')) b.classList.toggle('on', b.dataset.tool === draw.tool);
  $('#dOp').textContent = draw.op === 'add' ? 'Add' : 'Cut'; $('#dClose').hidden = !(draw.tool === 'poly' && draw.pts.length > 2); $('#dEnd').hidden = !(isLine() && draw.pts.length > 1); $('#dOp').hidden = draw.tool === 'select' || draw.tool === 'trim' || draw.tool === 'cline';
  const extra = !document.querySelector(`#drawbar [data-tool="${draw.tool}"]`); $('#dTools').classList.toggle('on', extra); $('#dTools').lastChild.textContent = extra ? ' ' + TOOLS[draw.tool][0] : ' Tools';
}
const isLine = (d = draw) => d?.tool === 'poly' || d?.tool === 'cline';
const TOOLS = { select: ['Select', 'select move drag constrain dimension'], poly: ['Line', 'line polyline segment axis'], arc: ['Arc', 'arc curve radius three point'], trim: ['Trim', 'trim cut erase remove scissors'], cline: ['Construction', 'construction centre center line axis reference'], rect: ['Rectangle', 'rectangle corner box square'], crect: ['Centre rect', 'centre center rectangle box square'], circle: ['Circle', 'circle hole round'], polygon: ['Polygon', 'polygon hexagon hex nut triangle'], slot: ['Slot', 'slot obround oblong'] };
function setTool(t) { if (!draw) return; endLine(); draw.tool = t; Object.assign(draw, { pts: [], refs: [], stage: 0, cur: null, lineA: null, trim: null, sel: [], con: null }); $('#dimbar').hidden = true; $('#tgrid').hidden = true; syncDrawBar(); drawSync(); }
function openTools() {
  const g = $('#tgrid'); if (!g.hidden) { g.hidden = true; return; }
  const q = h('input', { type: 'search', placeholder: 'Search tools', 'aria-label': 'Search sketch tools', autocomplete: 'off' }), box = h('div', { class: 'tg' });
  const fill = () => { const w = q.value.trim().toLowerCase(), L = Object.entries(TOOLS).filter(([, [n, k]]) => !w || (n.toLowerCase() + ' ' + k).includes(w)); box.replaceChildren(...L.map(([k, [n]]) => h('button', { class: draw?.tool === k ? 'on' : '', onclick: () => setTool(k) }, ico(k), h('span', { text: n })))); if (!L.length) box.append(h('div', { class: 'muted', text: 'No tool matches' })); };
  q.oninput = fill; q.onkeydown = (e) => { if (e.key === 'Enter') box.querySelector('button')?.click(); if (e.key === 'Escape') g.hidden = true; e.stopPropagation(); }; fill(); g.replaceChildren(q, box); g.hidden = false; if (!coarse()) q.focus();
}
$('#dTools').onclick = openTools; $('#dEnd').onclick = () => endLine();
for (const b of document.querySelectorAll('#drawbar [data-tool]')) b.onclick = () => setTool(b.dataset.tool);
$('#dOp').onclick = () => { if (draw) { draw.op = draw.op === 'add' ? 'sub' : 'add'; syncDrawBar(); } };
function dropIfEmpty(fid) {
  const f = doc.features.find(x => x.id === fid);
  if (f && f.type === 'sketch' && !f.entities.length && !doc.features.some(x => x.sketch === f.id)) { snap(); doc.features.splice(doc.features.indexOf(f), 1); if (editId === f.id) editId = null; renderAll(); changed(); }
}
function doneDraw() { endLine(); const id = draw?.fid; exitDraw(); if (id) dropIfEmpty(id); }
function extrudeFrom(skId) {
  endLine(); const f = doc.features.find(x => x.id === skId); if (!f || !f.entities.length) { toast('Draw a shape first'); return; }
  if (!closedIn(f)) { toast('No closed shape yet. Lines must meet end to end.'); return; }
  if (draw) exitDraw(true, true);
  addFeature('extrude'); const ef = editing(); if (!ef) return; ef.sketch = skId; if (f.flip) ef.dir = 'reverse'; setTab('edit'); changed(true); setView('iso'); toast('Extrude created — set the distance below');
}
const closedIn = (f) => { resolveDoc(); return SK.joinLines(solveInfo.get(f.id)?.ents || []).some(e => !e.open); };
function revolveFrom(skId, axl) {
  endLine(); const f = doc.features.find(x => x.id === skId); if (!f) return;
  if (!closedIn(f)) { toast('Draw a closed shape to revolve first'); return; }
  if (draw) exitDraw(true, true);
  addFeature('revolve'); const r = editing(); r.sketch = skId; delete r.axl; r.axis = 'v'; if (axl) Object.assign(r, axl); else autoAxis(r); openSheet(); changed(true); renderEdit(); refreshHighlights(); setView('iso');
}
$('#dRev').onclick = () => draw && revolveFrom(draw.fid);
$('#dDone').onclick = () => doneDraw();
$('#dExt').onclick = () => draw && extrudeFrom(draw.fid);
$('#dClose').onclick = () => finishPoly();
addEventListener('keydown', e => { if (!draw || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return; if (e.key === 'Escape') { if (isLine() && draw.pts.length > 1) endLine(); else if (draw.pts.length) { draw.pts = []; draw.refs = []; draw.stage = 0; drawPreview(); } else if (draw.sel.length || draw.con) { draw.sel = []; draw.con = null; drawSync(); } else doneDraw(); } if ((e.key === 'Delete' || e.key === 'Backspace') && draw.tool === 'select' && (draw.sel.length || draw.con)) { e.preventDefault(); draw.con ? dropCon(draw.con) : deleteShapes(); } if (e.key === 'Enter') endLine(); });
function commit(ent) {
  const f = doc.features.find(x => x.id === draw.fid); if (!f) return;
  snap(); ent.op = draw.op; ent.id = rid('e'); f.entities.push(ent); autoConstrain(f, ent, draw.refs);
  Object.assign(draw, { pts: [], refs: [], stage: 0, cur: null, lineA: null, focus: ent.id }); changed(); syncDrawBar(); drawSync();
  if (tab === 'edit') renderEdit();
}
function endLine() {   // keep what was drawn as an open line; a single tap leaves nothing
  if (!draw || !isLine()) return; const P = draw.pts; if (P.length < 2) { draw.pts = []; draw.refs = []; draw.lineA = null; return; }
  commit({ t: 'poly', open: true, ...(draw.tool === 'cline' ? { con: true } : {}), ptsText: P.map(q => `${r3(q[0])},${r3(q[1])}`).join('\n') });
}
function finishPoly() { if (!draw || draw.tool !== 'poly' || draw.pts.length < 3) return; commit({ t: 'poly', ptsText: draw.pts.map(q => `${r3(q[0])},${r3(q[1])}`).join('\n') }); }
function arcEnt(a, b, m) { const bl = SK.bulge3(a, b, m); return Number.isFinite(bl) && Math.abs(bl) > 1e-3 && Math.abs(bl) < 200 ? { t: 'arc', open: true, x1: r3(a[0]), y1: r3(a[1]), x2: r3(b[0]), y2: r3(b[1]), b: Math.round(bl * 1e6) / 1e6 } : null; }
// ---- trim ----
function applyTrim(R) {
  const f = skF(), raw = f.entities.find(e => e.id === R.id), num = solveInfo.get(f.id)?.ents.find(e => e.id === R.id); if (!raw || !num) return; snap();
  const base = { op: raw.op, ...(raw.con ? { con: true } : {}) }, mk = (c, id = rid('e')) => c.bl ? { ...base, id, t: 'arc', open: true, x1: r9(c.a[0]), y1: r9(c.a[1]), x2: r9(c.b[0]), y2: r9(c.b[1]), b: c.bl } : { ...base, id, t: 'poly', open: true, ptsText: `${r9(c.a[0])},${r9(c.a[1])}\n${r9(c.b[0])},${r9(c.b[1])}` };
  const at = f.entities.indexOf(raw), C = SK.curves(num), todo = []; let neu;
  const same = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6, drop = (fn) => { f.cons = f.cons.filter(c => !c.a.some(r => r.e === raw.id && fn(r))); };
  if (raw.t === 'circle' && R.keep.length) {   // the same circle, now an arc: its centre and radius rules carry over
    neu = [mk(R.keep[0], raw.id)]; for (const c of f.cons) for (const r of c.a) if (r.e === raw.id && r.k === 'p') r.i = 2;
    if (raw.lk?.includes('d') || !SK.isNum(raw.d)) todo.push({ t: 'rad', a: [{ k: 'c', e: raw.id }], v: SK.isNum(raw.d) ? r9(raw.d / 2) : `(${raw.d})/2` });
  } else if (C.length === 1 && R.keep.length && !C[0].c) {   // one line or arc: shorten it in place, keep what still applies
    neu = R.keep.map((c, i) => mk(c, i ? undefined : raw.id)); drop(r => r.k === 'p' && (R.keep.length > 1 || R.keep[0].side === 0 ? r.i === 1 : r.i === 0));
    if (neu.length > 1) { const id2 = neu[1].id; if (C[0].bl) todo.push({ t: 'coinc', a: [{ k: 'p', e: raw.id, i: 2 }, { k: 'p', e: id2, i: 2 }] }, { t: 'eq', a: [{ k: 'c', e: raw.id }, { k: 'c', e: id2 }] }); }
  } else if (C.length === 1) { neu = []; drop(() => true); }
  else {   // rectangle, polygon, slot, polyline: becomes separate lines and arcs that stay joined
    neu = C.flatMap((c, i) => i === R.ci ? R.keep.map(k => mk(k)) : [mk(c)]); drop(() => true); toast('Shape split into separate lines');
  }
  f.entities.splice(at, 1, ...neu); Object.assign(draw, { trim: null, focus: null, cur: null, sel: [] });
  const P = (e) => e.t === 'arc' ? [[e.x1, e.y1], [e.x2, e.y2]] : SK.rawPts(e).map(q => q.map(Number)), ends = neu.flatMap(e => P(e).map((q, i) => ({ q, r: { k: 'p', e: e.id, i } })));
  const old = (solveInfo.get(f.id)?.ents || []).filter(e => e.id !== raw.id).flatMap(e => SK.points(e).slice(0, e.t === 'circle' || e.t === 'polygon' ? 0 : e.t === 'arc' ? 2 : e.t === 'rect' ? 4 : undefined).map((q, i) => ({ q, r: { k: 'p', e: e.id, i } })));
  ends.forEach((x, i) => { const y = ends.slice(i + 1).find(z => z.r.e !== x.r.e && same(z.q, x.q)) || old.find(z => same(z.q, x.q)); if (y) todo.push({ t: 'coinc', a: [x.r, y.r] }); });
  for (const [q, ref] of R.at) { const x = ends.find(z => same(z.q, q)); if (x && ref && ref.e !== raw.id) todo.push({ t: 'coinc', a: [x.r, ref] }); }
  for (const e of neu) if (e.t === 'poly') { const [a, b] = P(e), l = [{ k: 'l', e: e.id, i: 0 }]; if (Math.abs(a[1] - b[1]) < 1e-7) todo.push({ t: 'hor', a: l }); else if (Math.abs(a[0] - b[0]) < 1e-7) todo.push({ t: 'ver', a: l }); }
  for (const c of todo) addIfUseful(f, c);
  changed(); if (tab === 'edit') renderEdit(); drawSync();
}
function finishShape(c) {
  const a = draw.pts[0], d = Math.hypot(c[0] - a[0], c[1] - a[1]);
  if (draw.tool === 'rect') { const w = Math.abs(c[0] - a[0]), h = Math.abs(c[1] - a[1]); if (w < 0.01 || h < 0.01) return false; commit({ t: 'rect', cx: r3((a[0] + c[0]) / 2), cy: r3((a[1] + c[1]) / 2), w: r3(w), h: r3(h), r: 0 }); }
  else if (draw.tool === 'crect') { const w = 2 * Math.abs(c[0] - a[0]), h = 2 * Math.abs(c[1] - a[1]); if (w < 0.01 || h < 0.01) return false; commit({ t: 'rect', cx: r3(a[0]), cy: r3(a[1]), w: r3(w), h: r3(h), r: 0 }); }
  else if (draw.tool === 'polygon') { if (d < 0.01) return false; commit({ t: 'polygon', cx: r3(a[0]), cy: r3(a[1]), d: r3(2 * d), n: 6 }); }
  else if (draw.tool === 'circle') { if (d < 0.01) return false; commit({ t: 'circle', cx: r3(a[0]), cy: r3(a[1]), d: r3(2 * d) }); }
  else if (draw.tool === 'slot') { if (d < 0.01) return false; commit({ t: 'slot', x1: r3(a[0]), y1: r3(a[1]), x2: r3(c[0]), y2: r3(c[1]), w: r3(Math.min(draw.slotW, d)) }); }
  return true;
}
// ============================== sketch dimensions & constraints ==============================
let lbls = [], lblCam = '';   // on-canvas labels: {el, uv, dx, dy}
const skF = () => doc.features.find(x => x.id === draw?.fid);
const lock = (e, k) => { e.lk ||= []; if (!e.lk.includes(k)) e.lk.push(k); };
const sameRef = (a, b) => a.k === b.k && a.e === b.e && a.i === b.i;
function drawSync() { if (!draw) return; resolveDoc(); draw.sp = snapPts(skF()); drawPreview(); buildLabels(); syncCtx(); }
// Apply an edit to the sketch, keep it only if everything still solves. needRank: refuse constraints that add nothing.
function tryEdit(fn, needRank) {
  const f = skF(), before = JSON.stringify(doc), old = JSON.stringify(f), r0 = solveInfo.get(f.id)?.rank ?? 0, d0 = solveInfo.get(f.id)?.dof ?? 0;
  fn(f); resolveDoc(); const r = solveInfo.get(f.id), redundant = r?.ok && needRank && r.rank <= r0 && r.dof >= d0;
  if (!r?.ok || exprErrOf(f) || redundant) { for (const k of Object.keys(f)) delete f[k]; Object.assign(f, JSON.parse(old)); resolveDoc(); if (tab === 'edit') renderEdit(); return redundant ? 'redundant' : 'conflict'; }
  undoS.push(before); if (undoS.length > 100) undoS.shift(); redoS.length = 0; lastSnapKey = ''; updUndo(); return null;
}
const exprErrOf = (f) => resolveDoc().exprErr[f.id];
function addIfUseful(f, c) { resolveDoc(); const a = solveInfo.get(f.id); if (!a?.ok) return; f.cons.push(c); const s = JSON.stringify(f.entities); resolveDoc(); const b = solveInfo.get(f.id); if (!b?.ok || b.rank <= a.rank) { f.cons = f.cons.filter(x => x !== c); f.entities = JSON.parse(s); } }
function autoConstrain(f, ent, refs) {   // what you snapped to stays attached; straight lines stay straight
  const add = (c) => addIfUseful(f, c);
  ensureIds(f); resolveDoc(); const me = () => solveInfo.get(f.id)?.ents.find(e => e.id === ent.id), e = me(); if (!e) return;
  const P = SK.points(e), todo = [];
  for (const { p, ref } of refs) {
    const i = P.findIndex(q => Math.hypot(q[0] - p[0], q[1] - p[1]) < 2e-3);
    if (i >= 0) todo.push({ t: 'coinc', a: [{ k: 'p', e: e.id, i }, ref] });
    else if ((e.t === 'circle' || e.t === 'arc') && ref.k === 'p') todo.push({ t: 'coinc', a: [ref, { k: 'c', e: e.id }] });
  }
  if (e.t === 'poly') SK.lines(e).forEach(([a, b], i) => { const l = { k: 'l', e: e.id, i }, x = Math.abs(a[0] - b[0]), y = Math.abs(a[1] - b[1]); if (y < 1e-6 && x > 1e-6) todo.push({ t: 'hor', a: [l] }); else if (x < 1e-6 && y > 1e-6) todo.push({ t: 'ver', a: [l] }); });
  todo.forEach(add);
}
const why = { redundant: 'Already set by the other dimensions and constraints', conflict: 'That conflicts with the other dimensions and constraints' };
function applyCons(cons, edit) {
  const err = tryEdit(f => f.cons.push(...clone(cons)), true); if (err) { toast(why[err]); return false; }
  hideToast(); const c = skF().cons.at(-1); draw.sel = []; draw.con = null; changed(); if (tab === 'edit') renderEdit(); drawSync(); if (edit) editDim(c); return true;
}
function setSize(id, k, v) { const err = tryEdit(f => { const e = f.entities.find(x => x.id === id); e[k] = v; lock(e, k); }); if (err) toast(why[err]); return !err; }
function dropCon(c) { snap(); const f = skF(); f.cons = f.cons.filter(x => JSON.stringify(x) !== JSON.stringify(c)); draw.con = null; changed(); if (tab === 'edit') renderEdit(); drawSync(); }
const selEnts = () => { const ids = new Set(draw.sel.map(r => r.e)); return skF().entities.filter(e => ids.has(e.id)); };
function deleteShapes() { const gone = new Set(selEnts().map(e => e.id)); if (!gone.size) return; snap(); const f = skF(); f.entities = f.entities.filter(e => !gone.has(e.id)); f.cons = f.cons.filter(c => !c.a.some(r => gone.has(r.e))); draw.sel = []; draw.focus = null; changed(); if (tab === 'edit') renderEdit(); drawSync(); }
function sketchActions() {
  const off = () => { draw.sel = []; draw.con = null; drawSync(); };
  if (draw.con) return [SK.NAMES[draw.con.t], [['Remove', null, () => dropCon(draw.con), 'danger']], off];
  if (!draw.sel.length) return [skF()?.entities.length ? 'Tap points, lines or circles. Drag to move.' : 'Nothing drawn yet', [], null];
  const ents = solveInfo.get(draw.fid)?.ents || [], a = [];
  for (const o of SK.options(ents, draw.sel)) a.push([o.label, null, () => o.size ? editSize(...o.size) : applyCons(o.cons, o.dim), o.size || o.dim ? 'dm' : '']);
  const es = selEnts(), one1 = draw.sel.length === 1 && draw.sel[0];
  if (one1?.k === 'l' && closedIn(skF())) { const r = one1; a.unshift(['Revolve around', 'revolve', () => revolveFrom(draw.fid, r.e === 'O' ? { axis: r.i ? 'v' : 'u' } : { axis: 'line', axl: { s: draw.fid, e: r.e, i: r.i } })]); }
  if (es.length === 1 && es[0].t === 'polygon') a.push(['Sides', null, () => openVal('Sides', '', es[0].n, v => { if (typeof v === 'number' && (v < 3 || v > 60 || v % 1)) { toast('Use a whole number from 3 to 60'); return false; } snap(); skF().entities.find(x => x.id === es[0].id).n = v; return true; }), 'dm']);
  if (es.length === 1 && es[0].open) a.push([es[0].con ? 'Make solid line' : 'Construction', null, () => { snap(); if (es[0].con) delete es[0].con; else es[0].con = true; changed(); if (tab === 'edit') renderEdit(); drawSync(); }]);
  else if (es.length === 1) a.push([es[0].op === 'sub' ? 'Make add' : 'Make cut', null, () => { snap(); es[0].op = es[0].op === 'sub' ? 'add' : 'sub'; changed(); if (tab === 'edit') renderEdit(); drawSync(); }]);
  if (es.length) a.push([es.length > 1 ? 'Delete shapes' : 'Delete', null, deleteShapes, 'danger']);
  const n = draw.sel.length, nm = { p: 'point', l: 'line', c: 'circle' }, one = draw.sel.every(r => r.k === draw.sel[0].k);
  return [`${n} ${one ? nm[draw.sel[0].k] + (n > 1 ? 's' : '') : 'selected'}`, a, off];
}
// ---- value entry ----
function openVal(name, unit, val, apply, free, any) {
  const bar = $('#dimbar'); bar.hidden = false; const i = h('input', { class: 'num', value: typeof val === 'number' ? +val.toFixed(3) : val, inputmode: coarse() ? 'none' : 'text', autocomplete: 'off', 'aria-label': name }); if (unit === '°') i.dataset.k = 'angle';
  const go = () => {
    const t = i.value.trim(); let v; try { v = evalExpr(t, paramScope().sc); } catch (e) { toast(e.message); return; }
    if (!any && !(v > 0) && !(v === 0 && free)) { toast('Enter a value above zero'); return; }
    if (apply(SK.isNum(t) ? parseFloat(t) : t)) { hideToast(); bar.hidden = true; changed(); if (tab === 'edit') renderEdit(); drawSync(); }
  };
  i.onchange = go; i.onkeydown = (e) => { if (e.key === 'Escape') { bar.hidden = true; e.stopPropagation(); } };
  bar.replaceChildren(...[h('span', { text: name }), i, h('span', { class: 'muted', text: unit }), free ? h('button', { text: 'Set free', title: 'Remove this dimension so the shape can move', onclick: () => { bar.hidden = true; KP.close(); free(); } }) : null, h('button', { title: 'Close', onclick: () => { bar.hidden = true; KP.close(); } }, ico('check'))].filter(Boolean));
  i.focus(); i.select();
}
const SZ = { w: 'Width', h: 'Height', d: 'Diameter' };
function editSize(id, k) {
  const e = skF().entities.find(x => x.id === id), lk = e.lk?.includes(k) || !SK.isNum(e[k]);
  openVal(SZ[k], 'mm', e[k], v => setSize(id, k, v), lk && SK.isNum(e[k]) ? () => { snap(); e.lk = e.lk.filter(x => x !== k); changed(); drawSync(); } : null);
}
function editDim(c) { openVal(SK.NAMES[c.t], c.t === 'ang' ? '°' : 'mm', c.v, v => { const j = JSON.stringify(c), err = tryEdit(f => { const x = f.cons.find(y => JSON.stringify(y) === j); if (x) x.v = v; }); if (err) toast(why[err]); return !err; }, () => dropCon(c)); }
// ---- select & drag ----
function hitRef(uv, ents, mp) {
  let best = null, bd = 18 * mp; const seg = (p, [a, b]) => { const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); };
  const tryP = (q, r) => { const d = Math.hypot(q[0] - uv[0], q[1] - uv[1]); if (d < bd) { bd = d; best = r; } };
  for (const e of ents) SK.points(e).slice(0, SK.nPick(e)).forEach((q, i) => tryP(q, { k: 'p', e: e.id, i }));
  if (!best) tryP([0, 0], { k: 'p', e: 'O', i: 0 });
  if (best) return best; bd = 14 * mp;
  for (const e of ents) { SK.lines(e).forEach((l, i) => { const d = seg(uv, l); if (d < bd) { bd = d; best = { k: 'l', e: e.id, i }; } }); if (e.t === 'circle' || e.t === 'polygon' || e.t === 'arc') { const d = e.t === 'arc' ? SK.curveDist(SK.curves(e)[0], uv) : Math.abs(Math.hypot(uv[0] - e.cx, uv[1] - e.cy) - e.d / 2); if (d < bd) { bd = d; best = { k: 'c', e: e.id }; } } }
  if (best) return best; const R = axisLen();
  [[[-R, 0], [R, 0]], [[0, -R], [0, R]]].forEach((l, i) => { const d = seg(uv, l); if (d < bd) { bd = d; best = { k: 'l', e: 'O', i }; } });
  return best;
}
const axisLen = () => Math.max(20, bounds().getSize(new THREE.Vector3()).length() * 0.7);
function selDown(e, f, uv) { draw.mp = mmPerPx(f); draw.press = true; draw.moved = false; draw.px = { x: e.clientX, y: e.clientY }; draw.uv0 = uv; draw.hit = hitRef(uv, solveInfo.get(f.id)?.ents || [], draw.mp); }
function selUp() {
  if (draw.drag) { endDrag(false); return; }
  if (draw.moved) return; const r = draw.hit; draw.con = null;
  if (!r) draw.sel = []; else { const i = draw.sel.findIndex(x => sameRef(x, r)); if (i >= 0) draw.sel.splice(i, 1); else draw.sel.push(r); }
  drawSync();
}
function selDrag(e) {
  const f = skF(), r = draw.hit; if (!r || r.e === 'O') return;
  const uv = hitUV(e, f); if (!uv) return;
  if (!draw.drag) { snap(); draw.drag = { from: JSON.stringify(f.entities), num: clone(solveInfo.get(f.id).ents.find(x => x.id === r.e)) }; draw.sp = draw.sp.filter(q => q.ref && q.ref.e !== r.e); }
  const D = draw.drag, n = D.num, good = JSON.stringify(f.entities); f.entities = JSON.parse(D.from); const o = f.entities.find(x => x.id === r.e);
  const lk = (k) => o.lk?.includes(k) || !SK.isNum(o[k]), put = (k, v) => { if (SK.isNum(o[k])) o[k] = r3(v); };
  const g = (q) => snapAt(q, f).p, move = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1]; for (const k of ['cx', 'x1', 'x2']) if (k in o) put(k, n[k] + dx); for (const k of ['cy', 'y1', 'y2']) if (k in o) put(k, n[k] + dy); if (o.t === 'poly') pts(n.pts.map(q => [q[0] + dx, q[1] + dy])); };
  const pts = (np) => { const rp = SK.rawPts(o); o.ptsText = rp.map((q, i) => q.map((t, k) => SK.isNum(t) ? r3(np[i][k]) : t).join(',')).join('\n'); };
  if (r.k === 'p') {
    const p = g(uv), a = SK.points(n)[r.i];
    if (o.t === 'rect' && r.i < 4 && !lk('w') && !lk('h')) { const q = SK.points(n)[(r.i + 2) % 4], w = Math.abs(p[0] - q[0]), hh = Math.abs(p[1] - q[1]); if (w > 0.01 && hh > 0.01) { put('w', w); put('h', hh); put('cx', (p[0] + q[0]) / 2); put('cy', (p[1] + q[1]) / 2); } }
    else if (o.t === 'poly') pts(n.pts.map((q, i) => i === r.i ? p : q));
    else if (o.t === 'slot' || (o.t === 'arc' && r.i < 2)) { put(r.i ? 'x2' : 'x1', p[0]); put(r.i ? 'y2' : 'y1', p[1]); }
    else move(a, p);
  } else if (r.k === 'c' && o.t === 'arc') { const x = arcEnt([n.x1, n.y1], [n.x2, n.y2], uv); if (x && SK.isNum(o.b)) o.b = x.b; }
  else if (r.k === 'c' && !lk('d')) { const p = g(uv); put('d', Math.max(0.1, 2 * Math.hypot(p[0] - n.cx, p[1] - n.cy))); }
  else move(g(draw.uv0), g(uv));
  resolveDoc(); if (!solveInfo.get(f.id)?.ok) { f.entities = JSON.parse(good); resolveDoc(); }
  draw.focus = r.e; drawPreview(); buildLabels();
}
function endDrag(cancel) { if (!draw?.drag) return; const f = skF(); if (cancel) { f.entities = JSON.parse(draw.drag.from); undoS.pop(); updUndo(); } draw.drag = null; changed(); if (tab === 'edit') renderEdit(); drawSync(); }
// ---- overlay: live sketch geometry and dimension lines ----
function outline(e) {
  const arc = (x, y, r, a0, a1, n) => Array.from({ length: n + 1 }, (_, i) => { const a = a0 + (a1 - a0) * i / n; return [x + r * Math.cos(a), y + r * Math.sin(a)]; });
  if (e.t === 'circle') return arc(e.cx, e.cy, e.d / 2, 0, 2 * Math.PI, 64);
  const bow = (a, b, bl) => { if (!bl) return [a, b]; const A = SK.arcOf(a, b, bl), n = Math.max(6, Math.ceil(Math.abs(A.sw) / 0.1)); return arc(A.c[0], A.c[1], A.r, A.a0, A.a0 + A.sw, n); };
  if (e.t === 'arc') return bow([e.x1, e.y1], [e.x2, e.y2], e.b);
  if (e.t === 'path') return [e.pts[0], ...e.pts.flatMap((a, i) => bow(a, e.pts[(i + 1) % e.pts.length], e.bl[i]).slice(1))];
  if (e.t === 'polygon') { const n = Math.max(3, Math.round(e.n)); return arc(e.cx, e.cy, e.d / 2, 0, 2 * Math.PI, n); }
  if (e.t === 'slot') { const a = Math.atan2(e.y2 - e.y1, e.x2 - e.x1), q = Math.PI / 2, L = [...arc(e.x2, e.y2, e.w / 2, a - q, a + q, 20), ...arc(e.x1, e.y1, e.w / 2, a + q, a + 3 * q, 20)]; return [...L, L[0]]; }
  const p = e.t === 'rect' ? SK.points(e).slice(0, 4) : e.pts;
  if (e.t === 'rect' && e.r > 0) { const r = Math.min(e.r, e.w / 2, e.h / 2), x = e.w / 2 - r, y = e.h / 2 - r, q = Math.PI / 2, L = [...arc(e.cx + x, e.cy + y, r, 0, q, 8), ...arc(e.cx - x, e.cy + y, r, q, 2 * q, 8), ...arc(e.cx - x, e.cy - y, r, 2 * q, 3 * q, 8), ...arc(e.cx + x, e.cy - y, r, 3 * q, 4 * q, 8)]; return [...L, L[0]]; }
  return e.open ? p : [...p, p[0]];
}
function drawOverlay(f, pl, off) {
  const inf = solveInfo.get(f.id), W = (q) => new THREE.Vector3(...P2W(pl, off, q[0], q[1]));
  const ln = (segs, color, ord = 7, op = 1) => { if (!segs.length) return; const l = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(segs.map(W)), new THREE.LineBasicMaterial({ color, depthTest: false, transparent: op < 1, opacity: op })); l.renderOrder = ord; drawGroup.add(l); };
  const dots = (ps, color, size, ord) => { if (!ps.length) return; const p = new THREE.Points(new THREE.BufferGeometry().setFromPoints(ps.map(W)), new THREE.PointsMaterial({ color, size: size * renderer.getPixelRatio(), sizeAttenuation: false, depthTest: false })); p.renderOrder = ord; drawGroup.add(p); };
  const pairs = (L) => L.slice(1).flatMap((q, i) => [L[i], q]);
  const R = axisLen(); ln([[-R, 0], [R, 0]], 0xe5534b, 5, 0.45); ln([[0, -R], [0, R]], 0x3fb27f, 5, 0.45);
  if (!inf) return; const add = [], cut = [], pt = [];
  for (const e of inf.ents) { const o = pairs(outline(e)); if (e.con) { const ds = []; for (let i = 0; i < o.length; i += 2) { const [a, b] = [o[i], o[i + 1]], n = Math.max(3, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / (draw.mp || mmPerPx(f)) / 12) | 1); for (let k = 0; k < n; k += 2) ds.push(...[k, k + 1].map(t => [a[0] + (b[0] - a[0]) * t / n, a[1] + (b[1] - a[1]) * t / n])); } ln(ds, 0xb9a7e0); } else (e.op === 'sub' && !e.open ? cut : add).push(...o); pt.push(...SK.points(e).slice(0, SK.nPick(e))); if (e.t === 'slot') ln([[e.x1, e.y1], [e.x2, e.y2]], 0x4f86a0, 6, 0.7); }
  ln(add, inf.ok && !inf.dof ? 0xe6e8eb : 0x35d0ff); ln(cut, 0xff8d86);
  if (draw.tool === 'select') dots([[0, 0], ...pt], 0x8fc0f0, 4, 8);
  const hot = draw.con ? draw.con.a : draw.sel, hp = [], hl = [];
  for (const r of hot) { if (r.e === 'O' && r.k === 'l') { hl.push(...(r.i ? [[0, -R], [0, R]] : [[-R, 0], [R, 0]])); continue; } const g = SK.geo(inf.ents, r); if (!g) continue; if (r.k === 'p') hp.push(g); else if (r.k === 'l') hl.push(...g); else hl.push(...pairs(outline(inf.ents.find(e => e.id === r.e)))); }
  ln(hl, 0xff7a00, 9); dots(hl.length < 9 ? hl : [], 0xff7a00, 4, 9); dots(hp, 0xff7a00, 9, 10);
  for (const c of f.cons) { const d = SK.DIMS.has(c.t) && dimGeo(inf.ents, c); if (d) ln(d.lines, 0xf0a030, 6, 0.8); }
}
function dimGeo(ents, c) {   // {lines, at}
  if (c.t === 'rad') { const e = ents.find(x => x.id === c.a[0].e); if (e?.t !== 'arc') return null; const A = SK.arcInfo(e); return { lines: [A.c, A.mid], at: [(A.c[0] + A.mid[0]) / 2, (A.c[1] + A.mid[1]) / 2] }; }
  const [A, B] = c.a.map(r => SK.geo(ents, r)); if (!A || !B) return null; const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  if (c.t === 'dist') return { lines: [A, B], at: mid(A, B) };
  if (c.t === 'dx') { const q = [B[0], A[1]]; return { lines: [A, q, q, B], at: mid(A, q) }; }
  if (c.t === 'dy') { const q = [A[0], B[1]]; return { lines: [A, q, q, B], at: mid(A, q) }; }
  if (c.t === 'pl') { const [a, b] = B, L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, u = [(b[0] - a[0]) / L, (b[1] - a[1]) / L], t = (A[0] - a[0]) * u[0] + (A[1] - a[1]) * u[1], q = [a[0] + u[0] * t, a[1] + u[1] * t]; return { lines: [A, q], at: mid(A, q) }; }
  const m1 = c.a[0].e === 'O' ? A[0] : mid(...A), m2 = c.a[1].e === 'O' ? B[0] : mid(...B); return { lines: [m1, m2], at: mid(m1, m2) };
}
function buildLabels() {
  const host = $('#labels'); host.replaceChildren(); lbls = []; lblCam = ''; if (!draw) return;
  const f = skF(), inf = solveInfo.get(f.id); if (!inf) return; const { sc } = paramScope(), nf = (v) => String(+(+v).toFixed(2));
  const mir = f.flip ? -1 : 1;   // screen direction of +u when looking at the sketch
  const beside = (p, q, text, c) => {   // offset a label off the line p-q, away from point c when given
    let nx = -(q[1] - p[1]) * mir, ny = -(q[0] - p[0]); const L = Math.hypot(nx, ny) || 1; nx /= L; ny /= L;
    if (c) { const m = [(p[0] + q[0]) / 2 - c[0], (p[1] + q[1]) / 2 - c[1]]; if (nx * m[0] * mir - ny * m[1] < 0) { nx = -nx; ny = -ny; } } else if (nx < 0 || (Math.abs(nx) < 1e-6 && ny > 0)) { nx = -nx; ny = -ny; }
    const hw = text.length * 3.9 + 10; return [nx * (hw + 12), ny * 26];
  };
  const put = (uv, dx, dy, text, cls, title, fn) => { const el = h('button', { class: cls, text, title, 'aria-label': title + ' ' + text, onclick: fn }); host.append(el); lbls.push({ el, uv, dx, dy, fn }); };
  const on = new Set([draw.focus, ...draw.sel.map(r => r.e)]);
  f.entities.forEach((raw, n) => {
    const e = inf.ents[n]; if (!e) return;
    for (const k of SK.SIZE[e.t]) {
      const drv = raw.lk?.includes(k) || !SK.isNum(raw[k]); if (!drv && !on.has(e.id)) continue;
      const a = Math.PI / 4, at = e.t === 'rect' ? (k === 'w' ? [e.cx, e.cy - e.h / 2] : [e.cx + e.w / 2, e.cy]) : e.t === 'slot' ? [e.x2, e.y2] : [e.cx + e.d / 2 * Math.cos(a), e.cy + e.d / 2 * Math.sin(a)];
      const ox = e.t === 'rect' && k === 'w' ? [0, 27] : [(nf(e[k]).length * 3.9 + 24) * mir, e.t === 'rect' ? 0 : -20];
      put(at, ox[0], ox[1], (k === 'd' ? 'Ø' : '') + nf(e[k]), drv ? 'd' : 'free', SZ[k], () => editSize(e.id, k));
    }
    if (e.t === 'arc' && on.has(e.id) && !f.cons.some(c => c.t === 'rad' && c.a[0].e === e.id)) { const A = SK.arcInfo(e), u = [(A.mid[0] - A.c[0]) / A.r, (A.mid[1] - A.c[1]) / A.r]; put(A.mid, u[0] * mir * 38, -u[1] * 26, 'R' + nf(A.r), 'free', 'Radius', () => applyCons([{ t: 'rad', a: [{ k: 'c', e: e.id }], v: r3(A.r) }], true)); }
    if (on.has(e.id) && (e.t === 'slot' || e.t === 'poly')) SK.lines(e).forEach(([p, q], i) => {
      const a = [{ k: 'p', e: e.id, i }, { k: 'p', e: e.id, i: e.t === 'slot' ? 1 : (i + 1) % e.pts.length }]; if (f.cons.some(c => c.t === 'dist' && c.a.every(r => a.some(x => sameRef(x, r))))) return;
      const v = Math.hypot(q[0] - p[0], q[1] - p[1]); const cc = e.t === 'poly' ? e.pts.reduce((m, z) => [m[0] + z[0] / e.pts.length, m[1] + z[1] / e.pts.length], [0, 0]) : null; put([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], ...beside(p, q, nf(v), cc), nf(v), 'free', 'Length', () => applyCons([{ t: 'dist', a, v: r3(v) }], true));
    });
  });
  const used = {};
  for (const c of f.cons) {
    if (SK.DIMS.has(c.t)) { const d = dimGeo(inf.ents, c); if (d) { let v = c.v; try { v = evalExpr(c.v, sc); } catch (e) { } const tx = (c.t === 'rad' ? 'R' : '') + nf(v) + (c.t === 'ang' ? '°' : ''); put(d.at, ...beside(d.lines[0], d.lines[1], tx), tx, 'd', SK.NAMES[c.t], () => editDim(c)); } continue; }
    if (draw.tool !== 'select') continue;
    c.a.slice(0, c.t === 'coinc' ? 1 : 2).forEach((r) => {
      const g = SK.geo(inf.ents, r); if (!g || (r.e === 'O' && r.k === 'l')) return; const at = r.k === 'p' ? g : r.k === 'l' ? [g[0][0] * 0.7 + g[1][0] * 0.3, g[0][1] * 0.7 + g[1][1] * 0.3] : [g.c[0] - g.r * 0.7, g.c[1] + g.r * 0.7];
      const key = at.map(x => x.toFixed(2)).join(), n = used[key] = (used[key] ?? -1) + 1; put(at, -20 - n * 26, -18, SK.GLYPH[c.t], 'g' + (draw.con && JSON.stringify(draw.con) === JSON.stringify(c) ? ' on' : ''), SK.NAMES[c.t], () => { draw.sel = []; draw.con = c; drawSync(); });
    });
  }
}
// Labels ignore pointers (mobile browsers snap a nearby touch onto buttons, stealing taps meant for the line beside them); the canvas hit-tests them exactly instead.
const labelAt = (e) => { for (let i = lbls.length - 1; i >= 0; i--) { const r = lbls[i].el.getBoundingClientRect(); if (e.clientX > r.left - 5 && e.clientX < r.right + 5 && e.clientY > r.top - 5 && e.clientY < r.bottom + 5) return lbls[i]; } return null; };
window.__lblTick = () => {
  if (!lbls.length || !draw) return;
  const r = cv.getBoundingClientRect(), key = camera.matrixWorldInverse.elements.map(x => x.toFixed(4)).join() + r.width + ',' + r.height + ',' + camera.projectionMatrix.elements[0].toFixed(5); if (key === lblCam) return; lblCam = key;
  const { pl, off } = planeOf(skF()), v = new THREE.Vector3();
  for (const l of lbls) { v.set(...P2W(pl, off, l.uv[0], l.uv[1])).project(camera); l.el.style.transform = `translate(${((v.x + 1) / 2 * r.width + l.dx).toFixed(1)}px,${((1 - v.y) / 2 * r.height + l.dy).toFixed(1)}px) translate(-50%,-50%)`; }
};
const arcThird = (s, uv) => draw.tool === 'arc' && draw.pts.length > 1 && s.k !== 'pt' ? uv : s.p;   // the third point follows the finger, not the grid
function trimHover(uv, f) { draw.trim = SK.trimAt(solveInfo.get(f.id)?.ents || [], uv, 16 * mmPerPx(f)); draw.cur = uv; drawPreview(); }
cv.addEventListener('pointerdown', e => {
  if (!draw) return; draw.ptrs.add(e.pointerId);
  if (draw.ptrs.size > 1) { draw.lbl = null; if (draw.stage === 1) { draw.stage = 0; draw.pts = []; draw.refs = []; drawPreview(); } draw.lineA = null; endDrag(true); draw.multi = true; return; }
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  draw.multi = false; $('#dimbar').hidden = true;
  const f = doc.features.find(x => x.id === draw.fid), uv = hitUV(e, f); if (!uv) return;
  const onPt = draw.tool === 'select' && draw.sp.some(q => q.ref?.k === 'p' && Math.hypot(q[0] - uv[0], q[1] - uv[1]) < 9 * mmPerPx(f));
  if (!draw.pts.length && !onPt && (draw.lbl = labelAt(e))) { draw.press = true; draw.moved = false; draw.px = { x: e.clientX, y: e.clientY }; return; }
  if (draw.tool === 'select') { selDown(e, f, uv); return; }
  if (draw.tool === 'trim') { draw.press = true; draw.moved = false; draw.px = { x: e.clientX, y: e.clientY }; trimHover(uv, f); return; }
  const s = snapAt(uv, f); draw.cur = arcThird(s, uv); draw.snapK = s.k; draw.px = { x: e.clientX, y: e.clientY };
  draw.press = true; draw.moved = false;
  if (isLine() || draw.tool === 'arc') { draw.lineA = draw.pts.length ? null : { p: s.p, ref: s.ref }; } else if (draw.stage === 0) { draw.pts = [s.p]; draw.refs = s.ref ? [{ p: s.p, ref: s.ref }] : []; draw.stage = 1; draw.first = true; }
  drawPreview();
});
cv.addEventListener('pointermove', e => {
  if (!draw || draw.multi || (draw.ptrs.size > 1)) return;
  if (draw.press && Math.hypot(e.clientX - draw.px.x, e.clientY - draw.px.y) > 8) draw.moved = true;
  if (draw.lbl) return;
  if (draw.tool === 'select') { if (draw.press && draw.moved) selDrag(e); return; }
  if (!draw.press && e.pointerType !== 'mouse') return;
  const f = doc.features.find(x => x.id === draw.fid), uv = hitUV(e, f); if (!uv) return;
  if (draw.tool === 'trim') { trimHover(uv, f); return; }
  const s = snapAt(uv, f); draw.cur = arcThird(s, uv); draw.snapK = s.k; drawPreview();
});
const endPtr = (e) => {
  if (!draw) return; draw.ptrs.delete(e.pointerId);
  if (!draw.press || draw.multi) { if (!draw.ptrs.size) { draw.multi = false; draw.press = false; } return; }
  draw.press = false; if (draw.lbl) { const l = draw.lbl; draw.lbl = null; if (!draw.moved) l.fn(); return; }
  if (draw.tool === 'select') { selUp(); return; }
  const f = doc.features.find(x => x.id === draw.fid), uv = hitUV(e, f); if (!uv) return;
  if (draw.tool === 'trim') { trimHover(uv, f); const R = draw.trim; if (R) applyTrim(R); return; }
  const s = snapAt(uv, f); draw.cur = arcThird(s, uv); draw.snapK = s.k;
  if (draw.tool === 'arc') {   // start, end (or drag from one to the other), then a point the arc passes through
    const P = draw.pts, A = draw.lineA, far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) > 0.01, put = (q, ref) => { P.push(q); if (ref) draw.refs.push({ p: q, ref }); }; draw.lineA = null;
    if (P.length > 1) { const x = arcEnt(P[0], P[1], draw.cur); if (x) { if (s.ref) draw.refs.push({ p: s.p, ref: s.ref }); commit(x); return; } toast('Tap a point beside the line between the two ends'); }
    else if (!P.length && draw.moved && A) { if (far(A.p, s.p)) { put(A.p, A.ref); put(s.p, s.ref); } }
    else if (!P.length || far(P[0], s.p)) put(s.p, s.ref);
    draw.cur = null; syncDrawBar();
  } else if (isLine()) {   // drag = one finished line; tap, tap, tap = a chain ended on its last point, its first point, End, or Done
    const P = draw.pts, A = draw.lineA, near = (q) => q && Math.hypot(uv[0] - q[0], uv[1] - q[1]) < 14 * draw.mp, put = (q, ref) => { P.push(q); if (ref) draw.refs.push({ p: q, ref }); }; draw.lineA = null;
    if (!P.length && draw.moved && A) { if (Math.hypot(s.p[0] - A.p[0], s.p[1] - A.p[1]) > 0.01) { put(A.p, A.ref); put(s.p, s.ref); endLine(); return; } }
    else if (P.length > 2 && draw.tool === 'poly' && near(P[0])) { finishPoly(); return; }
    else if (P.length && near(P.at(-1))) { if (P.length > 1) { endLine(); return; } }
    else put(s.p, s.ref);
    syncDrawBar();
  } else if (draw.stage === 1) {
    if (s.ref && !(draw.first && !draw.moved)) draw.refs.push({ p: s.p, ref: s.ref });
    if (draw.first && !draw.moved) draw.first = false;          // tap-tap: first corner placed, wait for second tap
    else if (finishShape(s.p) === false) { draw.pts = []; draw.refs = []; draw.stage = 0; }
  }
  drawPreview();
};
cv.addEventListener('pointerup', endPtr); cv.addEventListener('pointercancel', e => { if (draw) { draw.ptrs.delete(e.pointerId); draw.press = false; draw.lbl = null; endDrag(true); } });

// ============================== drag handles (push/pull, extrude, fillet, chamfer) ==============================
const HD = { s: null, g: new THREE.Group(), drag: null, scr: null, prism: null };   // s: {p, n, v, k, min, kind}
{ const m = () => new THREE.MeshBasicMaterial({ color: 0xff7a00, depthTest: false }), sh = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.7, 12).translate(0, 0.35, 0), m()), co = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.32, 20).translate(0, 0.84, 0), m()); sh.renderOrder = co.renderOrder = 12; HD.g.add(sh, co); HD.g.visible = false; scene.add(HD.g); }
const hval = $('#hval');
function syncHandle() {
  if (HD.drag) return; let s = null; const f = editing(), num = (k) => { try { return evalExpr(f[k], paramScope().sc); } catch (e) { return null; } };
  if (!draw && !pick && sel?.kind === 'face' && sel.refs.length === 1) { const fi = faceInfo(sel.body, sel.refs[0].p); if (fi?.n) s = { kind: 'new', p: sel.refs[0].p, n: fi.n, v: 0, body: sel.body }; }
  else if (!draw && !sel && f && tab === 'edit' && !f.suppressed) {
    if (f.type === 'push' && f.n && f.faces.length) s = { kind: 'push', p: f.faces[0].p, n: f.n, k: 'distance', body: f.body };
    if (FINISH.has(f.type) && f.edges.length) { const r = f.edges[0], p = refP(r); let n = r.n; if (!n) { const o = bodyObjs.find(x => x.b.name === f.body); if (o) n = new THREE.Vector3(...p).sub(new THREE.Vector3(...o.b.bb[0]).add(new THREE.Vector3(...o.b.bb[1])).multiplyScalar(0.5)).normalize().toArray(); } if (n) s = { kind: f.type, p, n, k: f.type === 'fillet' ? 'radius' : 'distance', min: 0.1 }; }
    if (f.type === 'extrude') { const sk = doc.features.find(x => x.id === f.sketch), e = sk && SK.joinLines(solveInfo.get(sk.id)?.ents || []).find(x => !x.open); if (e) { const { pl, off } = planeOf(sk), o = outline(e).slice(1), c = o.reduce((m, q) => [m[0] + q[0] / o.length, m[1] + q[1] / o.length], [0, 0]), sg = f.dir === 'reverse' ? -1 : 1; s = { kind: 'extrude', p: P2W(pl, off, ...c), n: (pl === 'XY' ? [0, 0, 1] : pl === 'XZ' ? [0, -1, 0] : [1, 0, 0]).map(x => x * sg), k: 'distance', half: f.dir === 'symmetric' ? 0.5 : 1 }; } }
    if (s) { s.v = num(s.k); s.fx = !SK.isNum(f[s.k]); if (s.v == null) s = null; }
  }
  HD.s = s; HD.g.visible = !!s; hval.hidden = !s;
}
const niceStep = (x) => { const k = Math.pow(10, Math.floor(Math.log10(x))), r = x / k; return k * (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10); };
window.__hdlTick = () => {
  const s = HD.s; if (!s) { HD.scr = null; return; }
  const r = cv.getBoundingClientRect(), N = new THREE.Vector3(...s.n), B = new THREE.Vector3(...s.p).addScaledVector(N, s.v * (s.half || 1));
  const mp = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * B.clone().sub(camera.position).dot(camera.getWorldDirection(new THREE.Vector3())) / r.height, len = 58 * mp;
  const px = (q) => { const v = q.clone().project(camera); return [(v.x + 1) / 2 * r.width, (1 - v.y) / 2 * r.height]; };
  let dir = N, a = px(B), t = px(B.clone().addScaledVector(N, len)), flat = Math.hypot(t[0] - a[0], t[1] - a[1]) < 18;   // looking straight along it: show and drag the arrow vertically on screen
  if (flat) { dir = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1); t = px(B.clone().addScaledVector(dir, len)); }
  HD.g.position.copy(B); HD.g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir); HD.g.scale.setScalar(len);
  const L = Math.hypot(t[0] - a[0], t[1] - a[1]) || 1, u = [(t[0] - a[0]) / L, (t[1] - a[1]) / L], tx = (s.kind === 'fillet' ? 'R ' : '') + +s.v.toFixed(2); if (hval.textContent !== tx) hval.textContent = tx;
  const lb = [Math.max(28, Math.min(r.width - 28, t[0] + u[0] * 30)), Math.max(16, Math.min(r.height - 16, t[1] + u[1] * 22))]; hval.style.transform = `translate(${lb[0].toFixed(1)}px,${lb[1].toFixed(1)}px) translate(-50%,-50%)`;
  HD.scr = { a, t, lb, mp, flat, left: r.left, top: r.top };
};
const axisT = (e, s) => {   // position along the handle axis under the pointer
  ray.setFromCamera(ndc(e), camera); const O = ray.ray.origin, D = ray.ray.direction, N = new THREE.Vector3(...s.n), w = new THREE.Vector3(...s.p).sub(O), b = D.dot(N); return (b * D.dot(w) - N.dot(w)) / Math.max(1e-6, 1 - b * b);
};
function facePrism(s) {   // light preview of the moved face while dragging; the exact solid is computed on release
  const P = s.p.map((x, i) => x + s.n[i] * s.v), o = bodyObjs.find(x => x.b.name === s.body), gi = o && elGroupAt(s.body, P, 'face'); if (gi == null) return null;
  const g = o.b.faceGroups[gi], T = o.b.T, V = o.b.V, key = (i) => [0, 1, 2].map(k => V[i * 3 + k].toFixed(3)).join(), E = new Map(), tri = [];
  for (let i = g.start; i < g.start + g.count; i += 3) { const t = [T[i], T[i + 1], T[i + 2]]; tri.push(...t); for (let k = 0; k < 3; k++) { const x = t[k], y = t[(k + 1) % 3], kk = [key(x), key(y)].sort().join('|'); E.has(kk) ? E.set(kk, null) : E.set(kk, [x, y]); } }
  const rim = [...E.values()].filter(Boolean), at = (i, d) => [0, 1, 2].map(k => V[i * 3 + k] + s.n[k] * d), geo = new THREE.BufferGeometry(), m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xf0a030, transparent: true, opacity: 0.42, side: THREE.DoubleSide, depthTest: false })); m.renderOrder = 7; scene.add(m);
  return { m, set(d) { const q = tri.flatMap(i => at(i, d)); for (const [x, y] of rim) q.push(...at(x, 0), ...at(y, 0), ...at(y, d), ...at(x, 0), ...at(y, d), ...at(x, d)); geo.setAttribute('position', new THREE.Float32BufferAttribute(q, 3)); m.material.color.set(d < 0 ? 0xe5534b : 0xf0a030); }, end() { scene.remove(m); geo.dispose(); m.material.dispose(); } };
}
function pushSel(v) { const s = sel; if (!s?.refs || !v) return; addFeature('push', true); const f = editing(); if (!setPushFace(f, s.body, s.refs[0].p)) return; f.distance = v; changed(); renderEdit(); refreshHighlights(); syncCtx(); }
function handleValue() {
  const s = HD.s; if (!s) return; const f = editing();
  if (s.kind === 'new') { openVal('Push/pull', 'mm', 5, v => { if (typeof v !== 'number') { toast('Enter a number first; you can use a parameter once it exists'); return false; } pushSel(v); return true; }, null, true); return; }
  openVal({ push: 'Push/pull', extrude: 'Distance', fillet: 'Radius', chamfer: 'Distance' }[s.kind], 'mm', f[s.k], v => { snap(); f[s.k] = v; return true; }, null, s.kind === 'push' || s.kind === 'extrude');
}
$('#view').addEventListener('pointerdown', e => {   // capture phase: runs before orbiting and picking see the press
  const s = HD.s, q = HD.scr; if (e.target !== cv || !s || !q || HD.drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const x = e.clientX - q.left, y = e.clientY - q.top, dx = q.t[0] - q.a[0], dy = q.t[1] - q.a[1], k = Math.max(0.35, Math.min(1.1, ((x - q.a[0]) * dx + (y - q.a[1]) * dy) / (dx * dx + dy * dy || 1)));
  const onArrow = Math.hypot(x - q.a[0] - k * dx, y - q.a[1] - k * dy) < (e.pointerType === 'mouse' ? 12 : 22), hb = hval.getBoundingClientRect(), onVal = Math.abs(x - q.lb[0]) < hb.width / 2 + 5 && Math.abs(y - q.lb[1]) < hb.height / 2 + 5;
  if (!onArrow && !onVal) return; e.stopImmediatePropagation(); e.preventDefault(); $('#dimbar').hidden = true;
  HD.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, v0: s.v, t0: axisT(e, s), flat: q.flat, step: niceStep(q.mp * 5), moved: false, onVal }; cv.setPointerCapture(e.pointerId);
}, true);
$('#view').addEventListener('pointermove', e => {
  const D = HD.drag, s = HD.s; if (!D || e.pointerId !== D.id) return; e.stopImmediatePropagation();
  if (!D.moved) { if (Math.hypot(e.clientX - D.x, e.clientY - D.y) < 5) return; if (s.fx) { D.moved = 'fx'; toast('This value is an expression. Tap it to change it.'); } else { D.moved = true; if (s.kind !== 'new') snap(); if (s.min) { const f = editing(); HD.watch = { id: f.id, k: s.k, good: statusMap().get(f.id)?.ok ? D.v0 : null }; } if (s.kind === 'new' || s.kind === 'push') HD.prism = facePrism(s); } }
  if (D.moved === 'fx') return;
  let v = D.v0 + (D.flat ? (D.y - e.clientY) * HD.scr.mp : axisT(e, s) - D.t0) / (s.half || 1); v = +(Math.round(v / D.step) * D.step).toFixed(4); if (s.min) v = Math.max(s.min, v); if (v === s.v) return;
  s.v = v; HD.prism?.set(v - D.v0);
  if (s.kind !== 'new') { editing()[s.k] = v; if (s.kind !== 'push' && lastReq === doneReq) regen(); }
}, true);
const hdlEnd = (e) => {
  const D = HD.drag, s = HD.s; if (!D || e.pointerId !== D.id) return; e.stopImmediatePropagation(); HD.drag = null; HD.prism?.end(); HD.prism = null; const cancel = e.type === 'pointercancel';
  if (!D.moved) { if (!cancel) D.onVal ? handleValue() : tapModel(e); return; } if (D.moved === 'fx') return;
  if (cancel) { if (s.kind !== 'new') editing()[s.k] = D.v0; s.v = D.v0; changed(); syncHandle(); return; }
  if (s.kind === 'new') { if (s.v) pushSel(s.v); else syncHandle(); return; }
  if (s.kind === 'extrude' && !s.v) editing()[s.k] = D.v0;
  changed(); renderEdit();
};
for (const n of ['pointerup', 'pointercancel']) $('#view').addEventListener(n, hdlEnd, true);

// ============================== plane tiles ==============================
const planesGroup = new THREE.Group(); planesGroup.visible = false; scene.add(planesGroup); let showPlanes = false, planesKey = 0;
const PLN = { XY: [0x4a8fe0, 'Top (XY)'], XZ: [0x3fb27f, 'Front (XZ)'], YZ: [0xe5534b, 'Right (YZ)'] };
function buildPlanes(S) {
  for (const c of [...planesGroup.children]) { planesGroup.remove(c); c.geometry?.dispose(); c.material?.map?.dispose(); c.material?.dispose(); }
  const cur = editing()?.type === 'sketch' ? editing().plane : null;
  for (const [k, [col, lab]] of Object.entries(PLN)) {
    const g = new THREE.PlaneGeometry(S, S); if (k === 'XZ') g.rotateX(Math.PI / 2); if (k === 'YZ') g.rotateY(Math.PI / 2);
    const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: k === cur ? 0.3 : 0.15, side: THREE.DoubleSide, depthWrite: false }));
    mesh.userData.pl = k; mesh.renderOrder = -1; planesGroup.add(mesh);
    const hs = S / 2, q = k === 'XY' ? [[-hs, -hs, 0], [hs, -hs, 0], [hs, hs, 0], [-hs, hs, 0]] : k === 'XZ' ? [[-hs, 0, -hs], [hs, 0, -hs], [hs, 0, hs], [-hs, 0, hs]] : [[0, -hs, -hs], [0, hs, -hs], [0, hs, hs], [0, -hs, hs]];
    const ln = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(q.map(p => new THREE.Vector3(...p))), new THREE.LineBasicMaterial({ color: col, depthTest: false })); ln.renderOrder = 3; planesGroup.add(ln);
    const cv2 = document.createElement('canvas'); cv2.width = 256; cv2.height = 64; const x = cv2.getContext('2d');
    x.font = 'bold 34px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = '#' + col.toString(16).padStart(6, '0'); x.fillText(lab, 128, 34);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(cv2), depthTest: false, transparent: true })); sp.scale.set(S * 0.36, S * 0.09, 1); sp.renderOrder = 4;
    sp.position.set(...(k === 'XY' ? [hs * 0.6, hs * 0.88, 0] : k === 'XZ' ? [hs * 0.6, 0, hs * 0.88] : [0, hs * 0.6, hs * 0.88])); planesGroup.add(sp);
  }
}
window.__planesTick = () => {
  const f = editing(), want = !draw && (showPlanes || (f?.type === 'sketch' && !f.entities.length && tab === 'edit'));
  planesGroup.visible = want; if (!want) { planesKey = 0; return; }
  const S = Math.max(60, Math.round(bounds().getSize(new THREE.Vector3()).length() * 0.9 / 10) * 10), key = S + (f?.plane || '') + (f?.type || '');
  if (key !== planesKey) { planesKey = key; buildPlanes(S); }
};
function pickPlane(pl) {
  let f = editing(); if (!f || f.type !== 'sketch') { addFeature('sketch'); f = editing(); if (!f) return; }
  snap(); f.plane = pl; f.offset = 0; setTab('edit'); changed(); startDraw(f);
}
$('#bPlanes').onclick = (e) => { showPlanes = !showPlanes; e.currentTarget.classList.toggle('on', showPlanes); };
cv.addEventListener('pointerup', e => {
  if (!planesGroup.visible || draw || pick || e.button === 2 || !down1 || Math.hypot(e.clientX - down1.x, e.clientY - down1.y) > 8 || performance.now() - down1.t > 350) { return; }
  ray.setFromCamera(ndc(e), camera);
  const hit = ray.intersectObjects(planesGroup.children.filter(c => c.isMesh))[0]; if (hit) { lastUp = 0; pickPlane(hit.object.userData.pl); }
});
let down1 = null; cv.addEventListener('pointerdown', e => { down1 = { x: e.clientX, y: e.clientY, t: performance.now() }; });

// ============================== number keypad (touch) ==============================
const KP = (() => {
  let st = null; const el = h('div', { id: 'kp', hidden: '' }); document.body.append(el);
  const UN = { angle: '°', count: '', n: '' };
  const show = () => { el.querySelector('.kd').textContent = st.buf === '' ? '0' : st.buf; };
  const close = () => { el.hidden = true; st = null; };
  const key = (k) => {
    if (!st) return;
    if (k === 'ok') { const i = st.inp; i.value = st.buf; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); close(); i.blur(); return; }
    if (k === 'no') { const i = st.inp; close(); i.blur(); return; }
    if (k === 'fx') { const i = st.inp; close(); i.dataset.kp = 'off'; i.inputMode = 'text'; i.blur(); setTimeout(() => { i.focus(); i.addEventListener('blur', () => { i.dataset.kp = ''; i.inputMode = 'none'; }, { once: true }); }, 50); return; }
    if (k === 'bs') st.buf = st.buf.slice(0, -1);
    else if (k === 'pm') st.buf = st.buf.startsWith('-') ? st.buf.slice(1) : '-' + st.buf;
    else { if (st.fresh) st.buf = ''; if (k === '.' && st.buf.includes('.')) return; st.buf += k; }
    st.fresh = false; show();
  };
  const rows = [['7', '8', '9', 'bs'], ['4', '5', '6', 'pm'], ['1', '2', '3', 'fx'], ['0', '.', 'no', 'ok']];
  const lab = { bs: '⌫', pm: '+/−', fx: 'ƒx', no: '✕', ok: '✓' };
  el.append(h('div', { class: 'kt' }, h('div', { class: 'kd' }), h('div', { class: 'ku' })));
  for (const r of rows) for (const k of r) el.append(h('button', { class: 'kk k-' + k, text: lab[k] || k, onpointerdown: (e) => { e.preventDefault(); }, onclick: () => key(k) }));
  document.addEventListener('focusin', (e) => {
    const t = e.target; if (!coarse() || !t.matches?.('input.num') || t.dataset.kp === 'off') return;
    st = { inp: t, buf: String(t.value), fresh: true }; el.querySelector('.ku').textContent = UN[t.dataset.k] ?? 'mm'; el.hidden = false; show();
  });
  return { close };
})();
function loadDoc(d) { if (draw) exitDraw(true, true); sel = null; solveInfo.clear(); doc = Object.assign(newDoc(), d); doc.id = d.id; undoS.length = redoS.length = 0; editId = null; pick = null; $('#pickbar').hidden = true; $('#docname').value = doc.name; hiddenBodies.clear(); needFit = true; lastResult = { bodies: [], status: new Map(), sketches: [] }; renderAll(); setTab('feat'); loadFiles(doc); regenSoon(10); save(); }
function newDocument() { const d = newDoc(); d.id = rid('d'); loadDoc(d); }
function loadExample() {
  const d = newDoc(); d.name = 'Example bracket'; d.id = rid('d');
  d.params = [{ n: 'width', e: '60' }, { n: 'depth', e: '40' }, { n: 'thick', e: '8' }, { n: 'hole', e: '6.5' }];
  const sk = { id: 'sk1', type: 'sketch', name: 'Base sketch', plane: 'XY', offset: 0, suppressed: false, entities: [{ t: 'rect', cx: 0, cy: 0, w: 'width', h: 'depth', r: 0, op: 'add' }, { t: 'slot', x1: '-width/4', y1: 0, x2: 'width/4', y2: 0, w: 'hole', op: 'sub' }] };
  const ex = { id: 'ex1', type: 'extrude', name: 'Base', sketch: 'sk1', distance: 'thick', dir: 'one', op: 'new', target: '', bodyName: 'Bracket', suppressed: false };
  const sk2 = { id: 'sk2', type: 'sketch', name: 'Wall sketch', plane: 'XZ', offset: '-depth/2', suppressed: false, entities: [{ t: 'poly', ptsText: '-width/2,thick\nwidth/2,thick\nwidth/2,thick+30\n-width/2,thick+30', op: 'add' }] };
  const ex2 = { id: 'ex2', type: 'extrude', name: 'Wall', sketch: 'sk2', distance: 'thick', dir: 'one', op: 'join', target: '', bodyName: '', suppressed: false };
  d.features = [sk, ex, sk2, ex2];
  d.rollback = null; loadDoc(d);
}
function buildMenu() {
  const m = $('#menu'); m.replaceChildren();
  const it = (t, fn) => h('button', { text: t, onclick: () => { m.hidden = true; fn(); } });
  m.append(it('New', newDocument), it('Open…', openDocs), it('Example bracket', loadExample), h('hr'),
    it('Save .sqcad file', () => { const ids = importIds(doc).filter(id => blobs.has(id)); download(new Blob([JSON.stringify(ids.length ? { ...doc, files: Object.fromEntries(ids.map(id => [id, blobs.get(id)])) } : doc, null, 1)], { type: 'application/json' }), fname() + '.sqcad'); }), it('Import .sqcad…', () => $('#fileIn').click()), it('Import STEP…', pickStep), h('hr'),
    it('Export STL (all bodies)', () => exportSTL()), it('Export STEP', exportSTEP));
  m.append(h('div', { class: 'muted', style: 'padding:6px 12px', text: 'Rev ' + REV }));
  if (installEvt) m.append(h('hr'), it('Install app', async () => { installEvt.prompt(); installEvt = null; }));
  else if (/iPhone|iPad/.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches) m.append(h('hr'), it('Install on iPhone…', () => showModal(h('div', { class: 'box' }, h('h3', { text: 'Install' }), h('p', { text: 'Tap the Share button in Safari, then "Add to Home Screen". Installing keeps your models from being cleared by iOS.' }), h('div', { class: 'acts' }, h('button', { text: 'OK', onclick: closeModal }))))));
}
$('#bFile').onclick = (e) => { e.stopPropagation(); const m = $('#menu'); if (m.hidden) buildMenu(); m.hidden = !m.hidden; };
addEventListener('click', e => { if (!e.target.closest('#menu')) $('#menu').hidden = true; });
$('#fileIn').onchange = async (e) => { const f = e.target.files[0]; if (!f) return; try { const d = JSON.parse(await f.text()); if (!Array.isArray(d.features)) throw 0; d.id = rid('d'); loadDoc(d); } catch (_) { toast('Not a valid .sqcad file'); } e.target.value = ''; };
$('#stepIn').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await importStep(f); };
{ const v = $('#view'); v.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); }); v.addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (!f || draw) return; if (/\.(step|stp)$/i.test(f.name)) importStep(f); else toast('Drop a .step or .stp file here'); }); }
$('#docname').oninput = (e) => { doc.name = e.target.value; save(); };
let installEvt = null; addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; });

// ---- toasts ----
let toastT; function showToast(t) { const e = $('#toast'); e.textContent = t; e.hidden = false; }
function hideToast() { $('#toast').hidden = true; }
function toast(t) { showToast(t); clearTimeout(toastT); toastT = setTimeout(hideToast, 4000); }

// ---- bottom sheet (phone): tap the handle to open or close, drag it to resize; works while drawing too ----
const SHUT = 34, isPhone = () => innerWidth <= 820; let sheetH = 0;
const setPh = (px) => { document.documentElement.style.setProperty('--ph', px + 'px'); const shut = px <= SHUT; document.body.classList.toggle('shut', shut); $('#grab').setAttribute('aria-expanded', String(!shut)); };
function setSheet(open) { setPh(open ? Math.min(sheetH || innerHeight * 0.44, innerHeight * 0.8) : SHUT); }
function openSheet() { if (isPhone() && document.body.classList.contains('shut') && !draw) setSheet(true); }
{ const g = $('#grab'); let y0 = 0, h0 = 0, mv = false;
  const flip = () => setSheet(document.body.classList.contains('shut'));
  g.addEventListener('pointerdown', e => { g.setPointerCapture(e.pointerId); y0 = e.clientY; h0 = $('#panel').getBoundingClientRect().height; mv = false; });
  g.addEventListener('pointermove', e => { if (!g.hasPointerCapture(e.pointerId)) return; if (!mv && Math.abs(e.clientY - y0) < 7) return; mv = true; setPh(Math.max(SHUT, Math.min(innerHeight * 0.8, h0 + (y0 - e.clientY)))); });
  g.addEventListener('click', () => { if (!mv) flip(); mv = false; });   // on click, not pointerup: otherwise the click lands on whatever slid under the finger
  g.addEventListener('pointerup', () => { if (!mv) return; const px = $('#panel').getBoundingClientRect().height; if (px < 100) setSheet(false); else sheetH = px; });
  g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
}
// while drawing, only the sketch itself is live: other tabs, feature buttons and the file menu wait until Done
function lockUI(on) { for (const b of document.querySelectorAll('#addbar button, #tabs button, #bFile, #bPlanes')) b.disabled = on && b.dataset.t !== 'edit'; }

// ============================== boot ==============================
renderAddbar();
(async () => {
  try { const id = localStorage.getItem('sqcad.last'); if (id) { const r = await dbOp('readonly', s => s.get(id)); if (r) { doc = Object.assign(newDoc(), JSON.parse(r.json)); loadFiles(doc); } } } catch (e) { /* first run */ }
  if (!doc.features.length && !doc.id) { loadExample(); } else { $('#docname').value = doc.name; renderAll(); }
  startKernel();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
window.sq = { mot, motGroup, checkHere, sweep, setJ, joints, get bodyObjs() { return bodyObjs; }, get handle() { return HD.s; }, refP, handleAt: () => HD.scr, get doc() { return doc; }, set doc(d) { doc = d; }, addFeature, regen, loadDoc, loadExample, get result() { return lastResult; }, setView, controls, extrudeFrom, pickPlane, startDraw, exitDraw, get draw() { return draw; }, exportSTL, scene, camera, elGroupAt, toggleRef, setTab, solveInfo, get sel() { return sel; }, applyCons, setSize, get labels() { return lbls; }, get editId() { return editId; }, set editId(v) { editId = v; } };
