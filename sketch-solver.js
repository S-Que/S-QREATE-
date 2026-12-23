// S-Qubed CAD - sketch constraint solver. Pure maths, no DOM: used by main.js and testable in node.
// Refs: {k:'p',e,i} point, {k:'l',e,i} line, {k:'c',e} circle. e = entity id, or 'O' for the origin (line 0 = u axis, 1 = v axis).
const NUM = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
export const isNum = (v) => typeof v === 'number' || NUM.test(String(v ?? '').trim());
export const SIZE = { rect: ['w', 'h'], circle: ['d'], polygon: ['d'], slot: ['w'], poly: [] };
const POS = { rect: ['cx', 'cy'], circle: ['cx', 'cy'], polygon: ['cx', 'cy'], slot: ['x1', 'y1', 'x2', 'y2'], poly: [] };
export const rawPts = (e) => (e.ptsText || '').split(/[\n;]+/).map(l => l.trim()).filter(Boolean).map(l => l.split(',').map(x => x.trim()));
const C4 = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

export function points(e) {
  if (e.t === 'rect') { const x = e.w / 2, y = e.h / 2, c = C4.map(([a, b]) => [e.cx + a * x, e.cy + b * y]); return [...c, [e.cx, e.cy], [e.cx, e.cy - y], [e.cx + x, e.cy], [e.cx, e.cy + y], [e.cx - x, e.cy]]; }
  if (e.t === 'circle' || e.t === 'polygon') return [[e.cx, e.cy]];
  if (e.t === 'slot') return [[e.x1, e.y1], [e.x2, e.y2], [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2]];
  return e.pts || [];
}
export const nPick = (e) => e.t === 'rect' ? 5 : e.t === 'slot' ? 2 : points(e).length;   // points offered for selection (midpoints are snap-only)
export function lines(e) {
  const p = points(e);
  if (e.t === 'rect') return [[p[0], p[1]], [p[1], p[2]], [p[2], p[3]], [p[3], p[0]]];
  if (e.t === 'slot') return [[p[0], p[1]]];
  if (e.t === 'poly') return (e.open ? p.slice(0, -1) : p).map((q, i) => [q, p[(i + 1) % p.length]]);
  return [];
}
const AXES = [[[0, 0], [1, 0]], [[0, 0], [0, 1]]];
const find = (ents, id) => ents.find(e => e.id === id);
export function geo(ents, r) {   // -> [x,y] | [[..],[..]] | {c,r} | null
  if (r.e === 'O') return r.k === 'p' ? [0, 0] : r.k === 'l' ? AXES[r.i] : null;
  const e = find(ents, r.e); if (!e) return null;
  if (r.k === 'p') return points(e)[r.i] || null;
  if (r.k === 'l') return lines(e)[r.i] || null;
  return e.d != null ? { c: [e.cx, e.cy], r: e.d / 2 } : null;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]], len = (v) => Math.hypot(v[0], v[1]);
const unit = (l) => { const d = sub(l[1], l[0]), n = len(d) || 1e-12; return [d[0] / n, d[1] / n]; };
const crs = (a, b) => a[0] * b[1] - a[1] * b[0], dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const side = (p, l) => crs(unit(l), sub(p, l[0]));   // signed distance point -> line
const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
export const angleOf = (l1, l2) => { const a = unit(l1), b = unit(l2); return Math.atan2(crs(a, b), dot(a, b)); };

function residual(ents, c) {
  const g = c.a.map(r => geo(ents, r)); if (g.some(x => !x)) return null;
  const [A, B] = g, K = c.a.map(r => r.k).join('');
  switch (c.t) {
    case 'coinc': return K === 'pp' ? sub(A, B) : K === 'pl' ? [side(A, B)] : [len(sub(A, B.c)) - B.r];
    case 'hor': return K === 'l' ? [A[1][1] - A[0][1]] : [B[1] - A[1]];
    case 'ver': return K === 'l' ? [A[1][0] - A[0][0]] : [B[0] - A[0]];
    case 'par': return [10 * crs(unit(A), unit(B))];
    case 'perp': return [10 * dot(unit(A), unit(B))];
    case 'eq': return K === 'cc' ? [A.r - B.r] : [len(sub(A[1], A[0])) - len(sub(B[1], B[0]))];
    case 'tan': return K === 'cl' ? [Math.abs(side(A.c, B)) - A.r] : [len(sub(A.c, B.c)) - (c.m === 'in' ? Math.abs(A.r - B.r) : A.r + B.r)];
    case 'fix': return [A[0] - c.at[0], A[1] - c.at[1]];
    case 'dist': return [len(sub(A, B)) - c.v];
    case 'dx': return [c.s * (B[0] - A[0]) - c.v];
    case 'dy': return [c.s * (B[1] - A[1]) - c.v];
    case 'pl': return [c.s * side(A, B) - c.v];
    case 'ang': return [10 * wrap(c.s * angleOf(A, B) - c.v * Math.PI / 180)];
  }
  return null;
}
function variables(ents, raw) {   // plain, unlocked numbers may move; expressions and locked sizes may not
  const v = [];
  ents.forEach((e, n) => {
    const r = raw[n], lk = r.lk || [];
    for (const k of POS[e.t] || []) if (isNum(r[k])) v.push({ o: e, k, size: false });
    for (const k of SIZE[e.t] || []) if (isNum(r[k]) && !lk.includes(k)) v.push({ o: e, k, size: true });
    if (e.t === 'poly') { const rp = rawPts(r); e.pts.forEach((p, i) => { for (const k of [0, 1]) if (isNum(rp[i]?.[k])) v.push({ o: p, k, size: false }); }); }
  });
  return v;
}
const allRes = (ents, cons) => cons.flatMap(c => residual(ents, c) || []);
function jac(ents, cons, vars) {
  const J = vars.map(v => { const x = v.o[v.k], h = 1e-5; v.o[v.k] = x + h; const a = allRes(ents, cons); v.o[v.k] = x - h; const b = allRes(ents, cons); v.o[v.k] = x; return a.map((q, i) => (q - b[i]) / (2 * h)); });
  return J;   // J[var][row]
}
function linsolve(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-300) return null;
    [A[i], A[p]] = [A[p], A[i]];[b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; if (f) { for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; } }
  }
  for (let i = n - 1; i >= 0; i--) { for (let c = i + 1; c < n; c++) b[i] -= A[i][c] * b[c]; b[i] /= A[i][i]; }
  return b;
}
const TOL = 1e-8, sq = (r) => r.reduce((a, x) => a + x * x, 0), worst = (r) => r.reduce((a, x) => Math.max(a, Math.abs(x)), 0);
function lm(ents, cons, vars) {   // step solved in constraint space, so the smallest move that satisfies them is taken
  let r = allRes(ents, cons); if (worst(r) < TOL) return true; if (!vars.length) return false;
  let mu = 1e-6;
  for (let it = 0; it < 80; it++) {
    const J = jac(ents, cons, vars), m = r.length, f0 = sq(r); let done = false;
    for (let tr = 0; tr < 12 && !done; tr++) {
      const A = Array.from({ length: m }, (_, i) => Array.from({ length: m }, (_, j) => { let s = i === j ? mu : 0; for (const c of J) s += c[i] * c[j]; return s; }));
      const y = linsolve(A, r.map(x => -x)); if (!y) { mu *= 10; continue; }
      const old = vars.map(v => v.o[v.k]);
      vars.forEach((v, n) => { let s = 0; for (let i = 0; i < m; i++) s += J[n][i] * y[i]; v.o[v.k] += s; });
      const r2 = allRes(ents, cons);
      if (sq(r2) < f0) { r = r2; mu = Math.max(mu / 10, 1e-12); done = true; } else { vars.forEach((v, n) => { v.o[v.k] = old[n]; }); mu *= 10; }
    }
    if (worst(r) < TOL) return true; if (!done) break;
  }
  return worst(r) < 1e-6;
}
function rank(ents, cons, vars) {
  if (!cons.length || !vars.length) return 0;
  const M = jac(ents, cons, vars).map(r => r.slice()); let rk = 0; const m = M[0].length;
  for (let c = 0; c < m && rk < M.length; c++) {
    let p = rk; for (let r = rk + 1; r < M.length; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-6) continue;
    [M[rk], M[p]] = [M[p], M[rk]];
    for (let r = rk + 1; r < M.length; r++) { const f = M[r][c] / M[rk][c]; if (f) for (let k = c; k < m; k++) M[r][k] -= f * M[rk][k]; }
    rk++;
  }
  return rk;
}
const store = (ents) => JSON.stringify(ents), put = (ents, s) => { JSON.parse(s).forEach((o, i) => { for (const k in ents[i]) delete ents[i][k]; Object.assign(ents[i], o); }); };
const sane = (ents) => ents.every(e => (SIZE[e.t] || []).every(k => e[k] > 1e-6));

// ents: resolved numeric entities (moved in place). raw: the document's entities. cons: constraints with numeric v.
export function solve(ents, raw, cons) {
  const live = cons.filter(c => residual(ents, c)), s0 = store(ents);
  let ok = lm(ents, live, variables(ents, raw).filter(v => !v.size)) && sane(ents);   // first try moving things without resizing them
  if (!ok) { put(ents, s0); ok = lm(ents, live, variables(ents, raw)) && sane(ents); }
  if (!ok) { put(ents, s0); return { ok: false, dof: null, rank: 0 }; }
  const v = variables(ents, raw), rk = rank(ents, live, v);
  return { ok: true, dof: v.length - rk, rank: rk };
}
export const isLive = (ents, c) => !!residual(ents, c);

// ---------- what can be done with a selection ----------
export const NAMES = { coinc: 'Coincident', hor: 'Horizontal', ver: 'Vertical', par: 'Parallel', perp: 'Perpendicular', eq: 'Equal', tan: 'Tangent', fix: 'Fixed', dist: 'Distance', dx: 'Horizontal distance', dy: 'Vertical distance', pl: 'Distance to line', ang: 'Angle' };
export const GLYPH = { coinc: '⊙', hor: '―', ver: '|', par: '∥', perp: '⊥', eq: '=', tan: '⌒', fix: '▣' };
export const DIMS = new Set(['dist', 'dx', 'dy', 'pl', 'ang']);
const SG = (x) => x < 0 ? -1 : 1, rd = (x) => Math.round(x * 1000) / 1000;
export function options(ents, sel) {
  const g = sel.map(r => geo(ents, r)); if (!sel.length || g.some(x => !x)) return [];
  const o = [], con = (t, a, label, x = {}) => o.push({ label: label || NAMES[t], cons: [{ t, a, ...x }] });
  const dim = (t, a, v, label, x = {}) => o.push({ label, dim: true, cons: [{ t, a, v: rd(v), ...x }] });
  const ent = (r) => find(ents, r.e), P = sel.filter(r => r.k === 'p'), L = sel.filter(r => r.k === 'l'), C = sel.filter(r => r.k === 'c');
  const G = (r) => geo(ents, r), ctr = (r) => ({ k: 'p', e: r.e, i: 0 }), round = (r) => ent(r)?.t === 'circle', real = (r) => r.e !== 'O';
  const chain = (t, a, label) => o.push({ label: label || NAMES[t], cons: a.slice(1).map(x => ({ t, a: [a[0], x] })) });
  const pp = (a, b) => { const A = G(a), B = G(b), d = sub(B, A); dim('dist', [a, b], len(d), 'Distance'); if (Math.abs(d[0]) > 1e-6 && Math.abs(d[1]) > 1e-6) { dim('dx', [a, b], Math.abs(d[0]), '↔ Distance', { s: SG(d[0]) }); dim('dy', [a, b], Math.abs(d[1]), '↕ Distance', { s: SG(d[1]) }); } };
  const pl = (p, l) => { const s = side(G(p), G(l)); dim('pl', [p, l], Math.abs(s), 'Distance', { s: SG(s) }); };
  if (sel.length === 1) {
    const r = sel[0];
    if (r.k === 'c') o.push({ label: 'Diameter', size: [r.e, 'd'] });
    else if (r.k === 'l' && real(r)) {
      const e = ent(r);
      if (e.t === 'rect') o.push({ label: r.i % 2 ? 'Height' : 'Width', size: [r.e, r.i % 2 ? 'h' : 'w'] });
      else { const n = points(e).length; dim('dist', [{ k: 'p', e: r.e, i: r.i }, { k: 'p', e: r.e, i: e.t === 'slot' ? 1 : (r.i + 1) % n }], len(sub(g[0][1], g[0][0])), 'Length'); con('hor', [r]); con('ver', [r]); }
    } else if (r.k === 'p' && real(r)) con('fix', [r], 'Fix', { at: g[0].slice() });
  } else if (P.length === 2 && sel.length === 2) { pp(P[0], P[1]); con('coinc', P); con('hor', P); con('ver', P); }
  else if (P.length === 1 && L.length === 1 && sel.length === 2) { pl(P[0], L[0]); con('coinc', [P[0], L[0]], 'On line'); }
  else if (P.length === 1 && C.length === 1 && sel.length === 2) { con('coinc', [P[0], ctr(C[0])], 'Centre here'); if (round(C[0])) con('coinc', [P[0], C[0]], 'On circle'); }
  else if (C.length === 1 && L.length === 1 && sel.length === 2) { pl(ctr(C[0]), L[0]); if (round(C[0])) con('tan', [C[0], L[0]]); con('coinc', [ctr(C[0]), L[0]], 'Centre on line'); }
  else if (L.length === sel.length) {
    if (L.length === 2) {
      const a = angleOf(g[0], g[1]);
      if (Math.abs(Math.sin(a)) < 1e-6) { const l = L[1].e === 'O' ? [L[1], L[0]] : L; if (real(l[1])) { const e = ent(l[1]); pl({ k: 'p', e: l[1].e, i: l[1].i % points(e).length }, l[0]); } }
      else dim('ang', L, Math.abs(a) * 180 / Math.PI, 'Angle', { s: SG(a) });
      con('perp', L);
    }
    chain('par', L); if (L.every(real)) chain('eq', L);
  } else if (C.length === sel.length) {
    if (C.length === 2) { pp(ctr(C[0]), ctr(C[1])); con('coinc', C.map(ctr), 'Concentric'); if (C.every(round)) con('tan', C, null, { m: len(sub(g[0].c, g[1].c)) < Math.max(g[0].r, g[1].r) ? 'in' : 'out' }); }
    chain('eq', C);
  }
  return o;
}

// ---------- open lines: those that meet end to end become one closed shape, the rest stay as lines (axes, references) ----------
export function joinLines(ents, tol = 1e-4) {
  const nodes = [], node = (q) => { let i = nodes.findIndex(n => Math.hypot(n[0] - q[0], n[1] - q[1]) < tol); if (i < 0) { nodes.push(q); i = nodes.length - 1; } return i; };
  let L = ents.filter(e => e.t === 'poly' && e.open && !e.con && e.pts.length > 1).map(e => ({ e, a: node(e.pts[0]), b: node(e.pts.at(-1)) }));
  const deg = () => { const d = nodes.map(() => 0); for (const l of L) { d[l.a]++; d[l.b]++; } return d; };
  for (let n = -1; n !== L.length;) { n = L.length; const d = deg(); L = L.filter(l => l.a === l.b || (d[l.a] > 1 && d[l.b] > 1)); }   // drop dangling lines
  const d = deg(), used = new Set(), loops = new Map();
  for (const s of L) {
    if (used.has(s)) continue; const run = [s], pts = s.e.pts.slice(0, -1); let at = s.b, ok = d[s.a] === 2; used.add(s);
    while (ok && at !== s.a) { ok = d[at] === 2; const n = L.find(l => !used.has(l) && (l.a === at || l.b === at)); if (!ok || !n || (n.e.op === 'sub') !== (s.e.op === 'sub')) { ok = false; break; } used.add(n); run.push(n); const q = n.a === at ? n.e.pts : n.e.pts.slice().reverse(); pts.push(...q.slice(0, -1)); at = n.a === at ? n.b : n.a; }
    if (ok && pts.length > 2) loops.set(run.at(-1).e, { run: new Set(run.map(r => r.e)), shape: { t: 'poly', op: s.e.op, pts } });
  }
  const gone = new Set([...loops.values()].flatMap(l => [...l.run]));
  return ents.flatMap(e => loops.has(e) ? [loops.get(e).shape] : gone.has(e) ? [] : [e]);
}
