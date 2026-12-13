// S-Qubed CAD - UI, document model, viewer. Geometry runs in kernel-worker.js (OpenCascade).
import * as THREE from 'three';
import { OrbitControls } from './OrbitControls.js';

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
  mirror: { label: 'Mirror', ic: '⧓' }, pattern: { label: 'Pattern', ic: '∷' }, shell: { label: 'Shell', ic: '▢' },
  fillet: { label: 'Fillet', ic: '◜' }, chamfer: { label: 'Chamfer', ic: '◺' },
};
const NUMKEYS = new Set(['offset', 'cx', 'cy', 'w', 'h', 'r', 'd', 'n', 'x1', 'y1', 'x2', 'y2', 'distance', 'angle', 'radius', 'thickness', 'count', 'spacing']);
const DENS = { PETG: 1.27, PLA: 1.24, 'PLA-CF': 1.30, ABS: 1.05, Aluminium: 2.70, Steel: 7.85, Brass: 8.5 };

let doc = newDoc();
function newDoc() { return { v: 1, name: 'Untitled', material: 'PETG', params: [], features: [], rollback: null }; }

function defaultFeature(type) {
  const f = { id: rid('f'), type, name: '', suppressed: false };
  const lastSketch = [...doc.features].reverse().find(x => x.type === 'sketch');
  const hasBody = lastResult.bodies.some(b => !b.error);
  if (type === 'sketch') Object.assign(f, { plane: 'XY', offset: 0, entities: [] });
  if (type === 'extrude') Object.assign(f, { sketch: lastSketch?.id || '', distance: 10, dir: 'one', op: hasBody ? 'join' : 'new', target: '', bodyName: '' });
  if (type === 'revolve') Object.assign(f, { sketch: lastSketch?.id || '', axis: 'v', angle: 360, op: hasBody ? 'join' : 'new', target: '', bodyName: '' });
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
    } catch (err) { exprErr[f.id] = err.message; g.suppressed = true; }
    out.features.push(g);
  }
  return { rdoc: out, exprErr };
}

// ============================== kernel ==============================
let worker, kernelReady = false, reqId = 0, regenTimer = null, lastReq = 0;
let lastResult = { bodies: [], status: new Map(), sketches: [] };
const statusMap = () => lastResult.status;
function startKernel() {
  worker = new Worker('./kernel-worker.js', { type: 'module' });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'ready') { kernelReady = true; $('#kstat').textContent = `kernel ready · ${m.ms} ms`; $('#load').classList.add('gone'); regen(); }
    else if (m.type === 'regen') { if (m.req !== lastReq) return; onRegen(m); }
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
  const showSketches = []; const ef = editing();
  for (const s of doc.features) if (s.type === 'sketch' && !s.suppressed && s.entities.length && !doc.features.some(x => x.sketch === s.id)) showSketches.push(s.id);
  if (ef && ef.type === 'sketch' && !showSketches.includes(ef.id)) showSketches.push(ef.id);
  worker.postMessage({ type: 'regen', req: lastReq, doc: rdoc, tol: 0.05, showSketches });
}
let regenT0 = 0;
function onRegen(m) {
  const st = new Map(); for (const s of m.status) st.set(s.id, s);
  lastResult = { bodies: m.bodies, status: st, sketches: m.sketches };
  $('#kstat').textContent = `rebuilt in ${Math.round(performance.now() - regenT0)} ms`;
  buildScene(); renderFeatures(); renderBodies(); updateStat(); refreshHighlights();
  const bad = [...st.values()].find(s => s.ok === false);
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
  for (const s of lastResult.sketches) {
    if (!s.L) continue;
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(s.L, 3));
    const l = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: s.id === editId ? 0x35d0ff : 0x4f86a0, depthTest: false })); l.renderOrder = s.id === editId ? 6 : 5; skGroup.add(l);
  }
}
function bounds() {
  const bb = new THREE.Box3();
  for (const o of bodyObjs) if (o.grp.visible) bb.union(new THREE.Box3(new THREE.Vector3(...o.b.bb[0]), new THREE.Vector3(...o.b.bb[1])));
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
function resize() { const r = cv.parentElement.getBoundingClientRect(); renderer.setSize(r.width, r.height, false); camera.aspect = r.width / Math.max(1, r.height); camera.updateProjectionMatrix(); }
new ResizeObserver(resize).observe($('#view')); resize();
(function loop() { requestAnimationFrame(loop); dl.position.copy(camera.position).add(new THREE.Vector3(60, -40, 120)); controls.update(); renderer.render(scene, camera); window.__cubeSync?.(); window.__planesTick?.(); })();
for (const b of document.querySelectorAll('#vbar [data-v]')) b.onclick = () => setView(b.dataset.v);
$('#bEdges').onclick = (e) => { showEdges = !showEdges; e.target.classList.toggle('on', showEdges); bodyObjs.forEach(o => o.edges.visible = showEdges); };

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
let down = null;
cv.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
cv.addEventListener('pointerup', e => {
  if (!down) return; const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), dt = performance.now() - down.t; down = null;
  if (moved > 6 || dt > 500 || !pick) return;
  const r = pickAt(e), f = doc.features.find(x => x.id === pick.fid); if (!f) return;
  if (pick.kind === 'edge' && r.edge && (!r.face || r.edge.d <= r.face.d + r.slack)) toggleRef(f, pick.key, r.edge.p, r.edge.body, 'edge');
  else if (pick.kind === 'face' && r.face) toggleRef(f, pick.key, r.face.p, r.face.body, 'face');
});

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
$('#bOrbL').onclick = (e) => { const on = controls.mouseButtons.LEFT === -1; controls.mouseButtons.LEFT = on ? THREE.MOUSE.ROTATE : -1; e.target.classList.toggle('on', on); };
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
function toggleRef(f, key, p, body, kind) {
  snap('ref');
  if (f.body && f.body !== body && f[key].length) { showToast('Pick on one body at a time'); return; }
  f.body = body;
  const gi = elGroupAt(body, p, kind);
  const idx = f[key].findIndex(r => elGroupAt(body, r.p, kind) === gi && gi != null);
  if (idx >= 0) f[key].splice(idx, 1); else f[key].push({ p: p.map(x => +x.toFixed(3)) });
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
  const f = editing(); if (!f) return;
  for (const [key, kind] of [['edges', 'edge'], ['faces', 'face']]) {
    if (!f[key] || !f.body) continue;
    const o = bodyObjs.find(x => x.b.name === f.body); if (!o) continue;
    for (const r of f[key]) {
      const gi = elGroupAt(f.body, r.p, kind); if (gi == null) continue;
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

// ============================== history / persistence ==============================
const undoS = [], redoS = []; let lastSnapKey = '', lastSnapT = 0;
function snap(key = '') {
  const now = performance.now();
  if (key && key === lastSnapKey && now - lastSnapT < 1200) { lastSnapT = now; return; }
  undoS.push(JSON.stringify(doc)); if (undoS.length > 100) undoS.shift(); redoS.length = 0; lastSnapKey = key; lastSnapT = now; updUndo();
}
function updUndo() { $('#bUndo').disabled = !undoS.length; $('#bRedo').disabled = !redoS.length; }
function restore(s) { doc = JSON.parse(s); if (editId && !doc.features.some(f => f.id === editId)) editId = null; $('#docname').value = doc.name; renderAll(); regenSoon(30); save(); }
$('#bUndo').onclick = () => { if (!undoS.length) return; redoS.push(JSON.stringify(doc)); restore(undoS.pop()); updUndo(); };
$('#bRedo').onclick = () => { if (!redoS.length) return; undoS.push(JSON.stringify(doc)); restore(redoS.pop()); updUndo(); };
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); (e.shiftKey ? $('#bRedo') : $('#bUndo')).click(); } });

const DB = new Promise((res, rej) => { try { const r = indexedDB.open('sqcad', 1); r.onupgradeneeded = () => r.result.createObjectStore('docs', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); } catch (e) { rej(e); } });
async function dbOp(mode, fn) { const db = await DB; return new Promise((res, rej) => { const t = db.transaction('docs', mode), s = t.objectStore('docs'), r = fn(s); t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); }); }
let saveTimer = null;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(async () => { try { doc.id ||= rid('d'); await dbOp('readwrite', s => s.put({ id: doc.id, name: doc.name, updated: Date.now(), json: JSON.stringify(doc) })); localStorage.setItem('sqcad.last', doc.id); } catch (e) { /* storage may be blocked */ } }, 500); }
function changed(structural = false) { save(); regenSoon(); if (structural) renderAll(); }
const fname = () => (doc.name || 'part').replace(/[^\w\-]+/g, '_');
function download(blob, name) { const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); }

// ============================== UI: features ==============================
let dlg = {}, justAdded = null;
let editId = null; const editing = () => doc.features.find(f => f.id === editId) || null;
let tab = 'feat';
function setTab(t) { if (t !== 'edit') dlg = {}; tab = t; for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.t === t); for (const x of ['feat', 'edit', 'par', 'bod']) $('#tab-' + x).hidden = x !== t; if (t === 'edit') renderEdit(); }
for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => setTab(b.dataset.t);

function addFeature(type) {
  snap();
  const f = defaultFeature(type); let idx; justAdded = f.id;
  if (doc.rollback != null) { idx = doc.rollback; doc.features.splice(idx, 0, f); doc.rollback++; }
  else if (FINISH.has(type)) { doc.features.push(f); }
  else { const fi = doc.features.findIndex(x => FINISH.has(x.type)); idx = fi < 0 ? doc.features.length : fi; doc.features.splice(idx, 0, f); }
  editId = f.id; pick = null; renderAll(); setTab('edit');
  if (FINISH.has(type) || type === 'shell') startPick(f, type === 'shell' ? 'faces' : 'edges', type === 'shell' ? 'face' : 'edge');
  changed();
}
function ico(n, cls = 'i') { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', cls); s.innerHTML = `<use href="#i-${n}"/>`; return s; }
function coarse() { return matchMedia('(pointer:coarse)').matches; }
function renderAddbar() { const b = $('#addbar'); b.replaceChildren(...Object.entries(TYPES).map(([k, v]) => h('button', { class: 'ab', onclick: () => addFeature(k) }, ico(k), h('span', { text: v.label })))); }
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
  const inp = h('input', { type: 'text', class: 'num', inputmode: coarse() ? 'none' : 'text', value: obj[key] ?? '', autocomplete: 'off', spellcheck: 'false' }); inp.dataset.k = key;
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
function startPick(f, key, kind) { pick = { fid: f.id, key, kind }; $('#pickbar').hidden = false; $('#picktxt').textContent = `Tap ${kind}s on the model`; if (tab === 'edit') renderEdit(); }
function stopPick() { pick = null; $('#pickbar').hidden = true; if (tab === 'edit') renderEdit(); }
$('#pickdone').onclick = stopPick;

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
    host.append(h('div', { class: 'acts' }, h('button', { class: draw ? 'pri' : '', text: draw ? '✓ Done drawing' : '✏ Draw on sketch', onclick: () => draw ? doneDraw() : startDraw(f) }), h('button', { text: '⬒ Extrude this', onclick: () => extrudeFrom(f.id) })));
    host.append(h('div', { class: 'h', text: 'Shapes' }));
    f.entities.forEach((e, i) => host.append(entityCard(f, e, i)));
    host.append(h('div', { class: 'acts' }, ...[['rect', 'Rectangle'], ['circle', 'Circle'], ['polygon', 'Polygon'], ['slot', 'Slot'], ['poly', 'Polyline']].map(([t, l]) => h('button', { text: '+ ' + l, onclick: () => { snap(); f.entities.push(newEntity(t, f.entities.length ? 'sub' : 'add')); changed(); rerender(); } }))));
    host.append(h('div', { class: 'muted', text: 'Sketch plane axes: XY → x,y · XZ → x right, y up(Z) · YZ → x=Y, y=Z. "Cut" shapes subtract from the shapes above them.' }));
  } else if (f.type === 'extrude' || f.type === 'revolve') {
    add(field('Sketch', selIn(f, 'sketch', sketchOpts(f))));
    if (f.type === 'extrude') add(field('Distance', numIn(f, 'distance'), 'mm'), field('Direction', selIn(f, 'dir', [['one', 'One side'], ['reverse', 'Reverse'], ['symmetric', 'Symmetric']])));
    else add(field('Axis', selIn(f, 'axis', [['v', 'Sketch vertical axis'], ['u', 'Sketch horizontal axis']])), field('Angle', numIn(f, 'angle'), 'degrees'));
    add(field('Operation', selIn(f, 'op', [['new', 'New body'], ['join', 'Join'], ['cut', 'Cut'], ['intersect', 'Intersect']], rerender)));
    if (f.op === 'new') add(field('Body name', txtIn(f, 'bodyName')));
    else add(field('Target', selIn(f, 'target', bodyOpts('Last body'))));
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
  host.append(h('div', { class: 'acts' },
    h('button', { text: '↑', disabled: i === 0, onclick: () => { snap(); doc.features.splice(i, 1); doc.features.splice(i - 1, 0, f); changed(true); } }),
    h('button', { text: '↓', disabled: i === doc.features.length - 1, onclick: () => { snap(); doc.features.splice(i, 1); doc.features.splice(i + 1, 0, f); changed(true); } }),
    h('button', { text: 'Duplicate', onclick: () => { snap(); const c = clone(f); c.id = rid('f'); c.name += ' copy'; doc.features.splice(i + 1, 0, c); editId = c.id; changed(true); renderEdit(); } }),
    h('button', { class: 'danger', text: 'Delete', onclick: () => { snap(); doc.features.splice(i, 1); editId = null; stopPick(); changed(true); setTab('feat'); } })));
  refreshEditStatus();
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
const ENT = { rect: ['Rectangle', [['cx', 'Center x'], ['cy', 'Center y'], ['w', 'Width'], ['h', 'Height'], ['r', 'Corner R']]], circle: ['Circle', [['cx', 'Center x'], ['cy', 'Center y'], ['d', 'Diameter']]], polygon: ['Polygon', [['cx', 'Center x'], ['cy', 'Center y'], ['d', 'Circum Ø'], ['n', 'Sides']]], slot: ['Slot', [['x1', 'Start x'], ['y1', 'Start y'], ['x2', 'End x'], ['y2', 'End y'], ['w', 'Width']]], poly: ['Polyline', []] };
function entityCard(f, e, i) {
  const [title, keys] = ENT[e.t]; const g = h('div', { class: 'f' });
  for (const [k, l] of keys) g.append(...field(l, numIn(e, k)));
  if (e.t === 'poly') { const ta = h('textarea', { spellcheck: 'false' }); ta.value = e.ptsText; ta.oninput = () => { snap('pts'); e.ptsText = ta.value; changed(); }; g.append(...field('Points', ta, 'x,y per line (closed automatically)')); }
  return h('div', { class: 'card' }, h('div', { class: 'top' }, h('b', { text: `${i + 1}. ${title}` }),
    h('select', { style: 'width:auto', onchange: (ev) => { snap(); e.op = ev.target.value; changed(); } }, h('option', { value: 'add', text: 'Add', selected: e.op !== 'sub' }), h('option', { value: 'sub', text: 'Cut', selected: e.op === 'sub' })),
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
  $('#stat').replaceChildren(h('span', {}, 'Bodies ', h('b', { text: bs.length })), h('span', {}, 'Volume ', h('b', { text: (vol / 1000).toFixed(2) + ' cm³' })),
    h('span', {}, 'Mass ', h('b', { text: (vol / 1000 * DENS[doc.material]).toFixed(1) + ' g' }), ' ' + doc.material), bs.length ? h('span', {}, 'Size ', h('b', { text: `${sz.x.toFixed(1)} × ${sz.y.toFixed(1)} × ${sz.z.toFixed(1)} mm` })) : null,
    h('span', {}, 'Features ', h('b', { text: doc.features.length })));
}
function renderAll() { renderFeatures(); if (tab === 'edit') renderEdit(); if (tab === 'par') renderParams(); renderBodies(); updUndo(); }
for (const b of document.querySelectorAll('#tabs button')) { const o = b.onclick; b.onclick = () => { o(); if (b.dataset.t === 'par') renderParams(); }; }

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
    h('button', { class: 'danger', text: '✕', onclick: async (e) => { e.stopPropagation(); await dbOp('readwrite', s => s.delete(d.id)); openDocs(); } })));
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
  const g = resolveDoc().rdoc.features.find(x => x.id === f.id), o = [];
  for (const e of g?.entities || []) {
    if (e.t === 'rect') { const hx = e.w / 2, hy = e.h / 2; for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) o.push([e.cx + dx * hx, e.cy + dy * hy]); }
    else if (e.t === 'circle' || e.t === 'polygon') { const r = e.d / 2; o.push([e.cx, e.cy], [e.cx + r, e.cy], [e.cx - r, e.cy], [e.cx, e.cy + r], [e.cx, e.cy - r]); }
    else if (e.t === 'slot') o.push([e.x1, e.y1], [e.x2, e.y2], [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2]);
    else if (e.t === 'poly') { const p = e.pts || []; p.forEach((q, i) => { o.push(q); const n = p[(i + 1) % p.length]; o.push([(q[0] + n[0]) / 2, (q[1] + n[1]) / 2]); }); }
  }
  return o.filter(q => Number.isFinite(q[0]) && Number.isFinite(q[1]));
}
function snapAt(uv, f) {
  const mp = mmPerPx(f); draw.mp = mp; let best = null, bd = 14 * mp;
  for (const q of draw.sp) { const d = Math.hypot(q[0] - uv[0], q[1] - uv[1]); if (d < bd) { bd = d; best = q; } }
  if (best) return { p: best, k: 'pt' };
  const s = mp * 16, k = Math.pow(10, Math.floor(Math.log10(s))), r = s / k, step = k * (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10);
  return { p: [Math.round(uv[0] / step) * step, Math.round(uv[1] / step) * step], k: 'grid', step };
}
const r3 = (x) => Math.round(x * 1000) / 1000;
function shapeLoops(d) {   // preview polylines in sketch (u,v) coords
  const p = d.pts, c = d.cur; if (!c) return [];
  const circ = (cx, cy, r) => Array.from({ length: 49 }, (_, i) => [cx + r * Math.cos(i / 48 * 2 * Math.PI), cy + r * Math.sin(i / 48 * 2 * Math.PI)]);
  if (d.tool === 'poly') return p.length ? [[...p, c]] : [];
  if (!p.length) return [];
  const a = p[0];
  if (d.tool === 'rect') return [[a, [c[0], a[1]], c, [a[0], c[1]], a]];
  if (d.tool === 'circle') return [circ(a[0], a[1], Math.hypot(c[0] - a[0], c[1] - a[1]))];
  if (d.tool === 'slot') { const r = d.slotW / 2; return [[a, c], circ(a[0], a[1], r), circ(c[0], c[1], r)]; }
  return [];
}
function readout(d) {
  const p = d.pts, c = d.cur; if (!c) return '';
  const a = p[0], f = (x) => +x.toFixed(2);
  if (!a) return `x ${f(c[0])}  y ${f(c[1])}`;
  if (d.tool === 'rect') return `W ${f(Math.abs(c[0] - a[0]))} × H ${f(Math.abs(c[1] - a[1]))}`;
  if (d.tool === 'circle') return `Ø ${f(2 * Math.hypot(c[0] - a[0], c[1] - a[1]))}`;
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
  for (const q of draw.pts) mk.push(new THREE.Vector3(...P2W(pl, off, ...q)));
  if (mk.length) { const pm = new THREE.Points(new THREE.BufferGeometry().setFromPoints(mk), new THREE.PointsMaterial({ color: draw.snapK === 'pt' ? 0x6dff9c : 0xffffff, size: 9, sizeAttenuation: false, depthTest: false })); pm.renderOrder = 11; drawGroup.add(pm); }
  $('#drawinfo').textContent = readout(draw);
}
function startDraw(f) {
  if (draw) exitDraw(true, true);
  draw = { fid: f.id, tool: 'rect', op: 'add', pts: [], cur: null, stage: 0, slotW: 6, ptrs: new Set(), sp: [], saved: { l: controls.mouseButtons.LEFT, t: { ...controls.touches }, ph: document.documentElement.style.getPropertyValue('--ph') } };
  draw.sp = snapPts(f);
  controls.mouseButtons.LEFT = -1; controls.touches = { ONE: -1, TWO: THREE.TOUCH.DOLLY_PAN };
  if (innerWidth <= 820) document.documentElement.style.setProperty('--ph', '120px');
  $('#drawbar').hidden = false; syncDrawBar();
  setView(f.plane === 'XZ' ? 'front' : f.plane === 'YZ' ? 'right' : 'top');
  if (tab === 'edit') renderEdit();
}
function exitDraw(quiet, keep) {
  if (!draw) return; const s = draw.saved; draw = null;
  controls.mouseButtons.LEFT = s.l; controls.touches = s.t; document.documentElement.style.setProperty('--ph', s.ph || '');
  $('#drawbar').hidden = true; $('#dimbar').hidden = true; drawPreview();
  if (!quiet && tab === 'edit') renderEdit();
}
function syncDrawBar() {
  for (const b of document.querySelectorAll('#drawbar [data-tool]')) b.classList.toggle('on', b.dataset.tool === draw.tool);
  $('#dOp').textContent = draw.op === 'add' ? 'Add' : 'Cut'; $('#dClose').hidden = draw.tool !== 'poly';
}
for (const b of document.querySelectorAll('#drawbar [data-tool]')) b.onclick = () => { if (!draw) return; draw.tool = b.dataset.tool; draw.pts = []; draw.stage = 0; $('#dimbar').hidden = true; syncDrawBar(); drawPreview(); };
$('#dOp').onclick = () => { if (draw) { draw.op = draw.op === 'add' ? 'sub' : 'add'; syncDrawBar(); } };
function dropIfEmpty(fid) {
  const f = doc.features.find(x => x.id === fid);
  if (f && f.type === 'sketch' && !f.entities.length && !doc.features.some(x => x.sketch === f.id)) { snap(); doc.features.splice(doc.features.indexOf(f), 1); if (editId === f.id) editId = null; renderAll(); changed(); }
}
function doneDraw() { const id = draw?.fid; exitDraw(); if (id) dropIfEmpty(id); }
function extrudeFrom(skId) {
  const f = doc.features.find(x => x.id === skId); if (!f || !f.entities.length) { toast('Draw a shape first'); return; }
  if (draw) exitDraw(true, true);
  addFeature('extrude'); const ef = editing(); if (!ef) return; ef.sketch = skId; setTab('edit'); changed(true); setView('iso'); toast('Extrude created — set the distance below');
}
$('#dDone').onclick = () => doneDraw();
$('#dExt').onclick = () => draw && extrudeFrom(draw.fid);
$('#dClose').onclick = () => finishPoly();
addEventListener('keydown', e => { if (!draw || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return; if (e.key === 'Escape') { if (draw.pts.length) { draw.pts = []; draw.stage = 0; drawPreview(); } else doneDraw(); } if (e.key === 'Enter') finishPoly(); });
function commit(ent) {
  const f = doc.features.find(x => x.id === draw.fid); if (!f) return;
  snap(); ent.op = draw.op; f.entities.push(ent); changed(); draw.pts = []; draw.stage = 0; draw.sp = snapPts(f); drawPreview(); showDim(f, ent);
  if (tab === 'edit') renderEdit();
}
function finishPoly() { if (!draw || draw.tool !== 'poly' || draw.pts.length < 3) return; commit({ t: 'poly', ptsText: draw.pts.map(q => `${r3(q[0])},${r3(q[1])}`).join('\n') }); }
function finishShape(c) {
  const a = draw.pts[0], d = Math.hypot(c[0] - a[0], c[1] - a[1]);
  if (draw.tool === 'rect') { const w = Math.abs(c[0] - a[0]), h = Math.abs(c[1] - a[1]); if (w < 0.01 || h < 0.01) return false; commit({ t: 'rect', cx: r3((a[0] + c[0]) / 2), cy: r3((a[1] + c[1]) / 2), w: r3(w), h: r3(h), r: 0 }); }
  else if (draw.tool === 'circle') { if (d < 0.01) return false; commit({ t: 'circle', cx: r3(a[0]), cy: r3(a[1]), d: r3(2 * d) }); }
  else if (draw.tool === 'slot') { if (d < 0.01) return false; commit({ t: 'slot', x1: r3(a[0]), y1: r3(a[1]), x2: r3(c[0]), y2: r3(c[1]), w: r3(Math.min(draw.slotW, d)) }); }
  return true;
}
function showDim(f, ent) {   // type exact sizes right after drawing
  const bar = $('#dimbar'); bar.replaceChildren(); bar.hidden = false;
  const fld = (lab, get, set) => { const i = h('input', { class: 'num', value: get(), inputmode: coarse() ? 'none' : 'decimal' }); i.oninput = () => { try { const v = evalExpr(i.value, paramScope().sc); snap('dim'); set(v, i.value); changed(); draw && (draw.sp = snapPts(f)); } catch (e) { } }; i.onchange = () => { if (tab === 'edit') renderEdit(); }; i.onfocus = () => i.select(); bar.append(h('span', { text: lab }), i); };
  if (ent.t === 'rect') { fld('W', () => ent.w, (v, s) => ent.w = s); fld('H', () => ent.h, (v, s) => ent.h = s); }
  else if (ent.t === 'circle') fld('Ø', () => ent.d, (v, s) => ent.d = s);
  else if (ent.t === 'slot') { fld('L', () => r3(Math.hypot(ent.x2 - ent.x1, ent.y2 - ent.y1)), (v) => { const l = Math.hypot(ent.x2 - ent.x1, ent.y2 - ent.y1) || 1, k = v / l; ent.x2 = r3(ent.x1 + (ent.x2 - ent.x1) * k); ent.y2 = r3(ent.y1 + (ent.y2 - ent.y1) * k); }); fld('Width', () => ent.w, (v, s) => { ent.w = s; draw && (draw.slotW = v); }); }
  else { bar.hidden = true; return; }
  bar.append(h('button', { text: '✓', onclick: () => { bar.hidden = true; } }));
}
cv.addEventListener('pointerdown', e => {
  if (!draw) return; draw.ptrs.add(e.pointerId);
  if (draw.ptrs.size > 1) { if (draw.stage === 1) { draw.stage = 0; draw.pts = []; drawPreview(); } draw.multi = true; return; }
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  draw.multi = false; $('#dimbar').hidden = true;
  const f = doc.features.find(x => x.id === draw.fid), uv = hitUV(e, f); if (!uv) return;
  const s = snapAt(uv, f); draw.cur = s.p; draw.snapK = s.k; draw.px = { x: e.clientX, y: e.clientY };
  draw.press = true; draw.moved = false;
  if (draw.tool === 'poly') { /* point is added on release */ } else if (draw.stage === 0) { draw.pts = [s.p]; draw.stage = 1; draw.first = true; }
  drawPreview();
});
cv.addEventListener('pointermove', e => {
  if (!draw || draw.multi || (draw.ptrs.size > 1)) return;
  if (draw.press && Math.hypot(e.clientX - draw.px.x, e.clientY - draw.px.y) > 8) draw.moved = true;
  if (!draw.press && e.pointerType !== 'mouse') return;
  const f = doc.features.find(x => x.id === draw.fid), uv = hitUV(e, f); if (!uv) return;
  const s = snapAt(uv, f); draw.cur = s.p; draw.snapK = s.k; drawPreview();
});
const endPtr = (e) => {
  if (!draw) return; draw.ptrs.delete(e.pointerId);
  if (!draw.press || draw.multi) { if (!draw.ptrs.size) { draw.multi = false; draw.press = false; } return; }
  draw.press = false;
  const f = doc.features.find(x => x.id === draw.fid), uv = hitUV(e, f); if (!uv) return;
  const s = snapAt(uv, f); draw.cur = s.p; draw.snapK = s.k;
  if (draw.tool === 'poly') {
    if (!draw.moved) {
      const a = draw.pts[0], near = a && draw.pts.length >= 3 && Math.hypot(s.p[0] - a[0], s.p[1] - a[1]) < 14 * draw.mp;
      if (near) finishPoly(); else draw.pts.push(s.p);
    }
  } else if (draw.stage === 1) {
    if (draw.first && !draw.moved) draw.first = false;          // tap-tap: first corner placed, wait for second tap
    else if (finishShape(s.p) === false) { draw.pts = []; draw.stage = 0; }
  }
  drawPreview();
};
cv.addEventListener('pointerup', endPtr); cv.addEventListener('pointercancel', e => { if (draw) { draw.ptrs.delete(e.pointerId); draw.press = false; } });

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
$('#bPlanes').onclick = (e) => { showPlanes = !showPlanes; e.target.classList.toggle('on', showPlanes); };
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
function loadDoc(d) { doc = Object.assign(newDoc(), d); doc.id = d.id; undoS.length = redoS.length = 0; editId = null; pick = null; $('#pickbar').hidden = true; $('#docname').value = doc.name; hiddenBodies.clear(); needFit = true; lastResult = { bodies: [], status: new Map(), sketches: [] }; renderAll(); setTab('feat'); regenSoon(10); save(); }
function newDocument() { const d = newDoc(); d.id = rid('d'); loadDoc(d); }
function loadExample() {
  const d = newDoc(); d.name = 'Example bracket'; d.id = rid('d');
  d.params = [{ n: 'width', e: '60' }, { n: 'depth', e: '40' }, { n: 'thick', e: '8' }, { n: 'hole', e: '6.5' }];
  const sk = { id: 'sk1', type: 'sketch', name: 'Base sketch', plane: 'XY', offset: 0, suppressed: false, entities: [{ t: 'rect', cx: 0, cy: 0, w: 'width', h: 'depth', r: 0, op: 'add' }, { t: 'slot', x1: '-width/4', y1: 0, x2: 'width/4', y2: 0, w: 'hole', op: 'sub' }] };
  const ex = { id: 'ex1', type: 'extrude', name: 'Base', sketch: 'sk1', distance: 'thick', dir: 'one', op: 'new', target: '', bodyName: 'Bracket', suppressed: false };
  const sk2 = { id: 'sk2', type: 'sketch', name: 'Wall sketch', plane: 'XZ', offset: '-depth/2', suppressed: false, entities: [{ t: 'poly', ptsText: '-width/2,thick\nwidth/2,thick\nwidth/2,thick+30\n-width/2,thick+30', op: 'add' }] };
  const ex2 = { id: 'ex2', type: 'extrude', name: 'Wall', sketch: 'sk2', distance: 'thick', dir: 'reverse', op: 'join', target: '', bodyName: '', suppressed: false };
  d.features = [sk, ex, sk2, ex2];
  d.rollback = null; loadDoc(d);
}
function buildMenu() {
  const m = $('#menu'); m.replaceChildren();
  const it = (t, fn) => h('button', { text: t, onclick: () => { m.hidden = true; fn(); } });
  m.append(it('New', newDocument), it('Open…', openDocs), it('Example bracket', loadExample), h('hr'),
    it('Save .sqcad file', () => download(new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' }), fname() + '.sqcad')), it('Import .sqcad…', () => $('#fileIn').click()), h('hr'),
    it('Export STL (all bodies)', () => exportSTL()), it('Export STEP', exportSTEP));
  if (installEvt) m.append(h('hr'), it('Install app', async () => { installEvt.prompt(); installEvt = null; }));
  else if (/iPhone|iPad/.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches) m.append(h('hr'), it('Install on iPhone…', () => showModal(h('div', { class: 'box' }, h('h3', { text: 'Install' }), h('p', { text: 'Tap the Share button in Safari, then "Add to Home Screen". Installing keeps your models from being cleared by iOS.' }), h('div', { class: 'acts' }, h('button', { text: 'OK', onclick: closeModal }))))));
}
$('#bFile').onclick = (e) => { e.stopPropagation(); const m = $('#menu'); if (m.hidden) buildMenu(); m.hidden = !m.hidden; };
addEventListener('click', e => { if (!e.target.closest('#menu')) $('#menu').hidden = true; });
$('#fileIn').onchange = async (e) => { const f = e.target.files[0]; if (!f) return; try { const d = JSON.parse(await f.text()); if (!Array.isArray(d.features)) throw 0; d.id = rid('d'); loadDoc(d); } catch (_) { toast('Not a valid .sqcad file'); } e.target.value = ''; };
$('#docname').oninput = (e) => { doc.name = e.target.value; save(); };
let installEvt = null; addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; });

// ---- toasts ----
let toastT; function showToast(t) { const e = $('#toast'); e.textContent = t; e.hidden = false; }
function hideToast() { $('#toast').hidden = true; }
function toast(t) { showToast(t); clearTimeout(toastT); toastT = setTimeout(hideToast, 4000); }

// ---- bottom sheet resize (mobile) ----
{ const g = $('#grab'); let y0 = 0, h0 = 0;
  g.addEventListener('pointerdown', e => { g.setPointerCapture(e.pointerId); y0 = e.clientY; h0 = $('#panel').getBoundingClientRect().height; });
  g.addEventListener('pointermove', e => { if (!g.hasPointerCapture(e.pointerId)) return; const px = Math.max(120, Math.min(innerHeight * 0.8, h0 + (y0 - e.clientY))); document.documentElement.style.setProperty('--ph', px + 'px'); });
}

// ============================== boot ==============================
renderAddbar();
(async () => {
  try { const id = localStorage.getItem('sqcad.last'); if (id) { const r = await dbOp('readonly', s => s.get(id)); if (r) { doc = Object.assign(newDoc(), JSON.parse(r.json)); } } } catch (e) { /* first run */ }
  if (!doc.features.length && !doc.id) { loadExample(); } else { $('#docname').value = doc.name; renderAll(); }
  startKernel();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
window.sq = { get doc() { return doc; }, set doc(d) { doc = d; }, addFeature, regen, loadDoc, loadExample, get result() { return lastResult; }, setView, controls, extrudeFrom, pickPlane, startDraw, exitDraw, get draw() { return draw; }, exportSTL, scene, camera, elGroupAt, toggleRef, setTab, get editId() { return editId; }, set editId(v) { editId = v; } };
