// Joint maths for S-Qubed CAD: axes found on the model, and where each body ends up. Plain arrays, no viewer or kernel.
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], len = (a) => Math.hypot(...a), unit = (a) => mul(a, 1 / (len(a) || 1));

export function axisOfEdge(P) {   // points along an edge -> {p, n, k: 'line' | 'circle', r}
  const a = P[0], b = P.at(-1); let far = 0; for (const q of P) far = Math.max(far, len(sub(q, a)));
  if (!(far > 1e-6)) return null;
  if (len(sub(b, a)) > far * 0.999) { const n = unit(sub(b, a)); if (P.every(q => len(crs(sub(q, a), n)) < far * 1e-3)) return { p: mul(add(a, b), 0.5), n, k: 'line' }; }
  if (P.length < 4) return null;
  const c = P[Math.floor(P.length / 3)], d = P[Math.floor(2 * P.length / 3)], u = sub(c, a), v = sub(d, a), w = crs(u, v), W = dot(w, w); if (W < 1e-12 * far ** 4) return null;
  const o = add(a, mul(add(mul(crs(v, w), dot(u, u)), mul(crs(w, u), dot(v, v))), 1 / (2 * W))), n = unit(w), r = len(sub(a, o));
  return P.every(q => Math.abs(len(sub(q, o)) - r) < r * 5e-3 + 1e-3 && Math.abs(dot(sub(q, o), n)) < r * 5e-3 + 1e-3) ? { p: o, n, k: 'circle', r } : null;
}
export function axisOfFace(V, N, T, g) {   // flat face -> its normal at the centre; round face -> its centre line
  const at = (A, i) => [A[i * 3], A[i * 3 + 1], A[i * 3 + 2]], ids = [...new Set(T.slice(g.start, g.start + g.count))]; if (ids.length < 3) return null;
  let c = [0, 0, 0], s = 0; for (let i = g.start; i < g.start + g.count; i += 3) { const a = at(V, T[i]), b = at(V, T[i + 1]), d = at(V, T[i + 2]), k = len(crs(sub(b, a), sub(d, a))); c = add(c, mul(add(add(a, b), d), k / 3)); s += k; } c = mul(c, 1 / (s || 1));
  const n0 = unit(at(N, ids[0])), P0 = at(V, ids[0]); let n = null, best = 1e-3;
  for (const i of ids) { const x = crs(n0, unit(at(N, i))), l = len(x); if (l > best) { best = l; n = mul(x, 1 / l); } }
  if (!n) return { p: c, n: n0, k: 'flat' };
  if (!ids.every(i => Math.abs(dot(unit(at(N, i)), n)) < 5e-3)) return null;   // cones, spheres and free-form faces have no single axis here
  const flat = (x) => sub(x, mul(n, dot(x, n))); let q = null, bd = 0;
  for (const i of ids) { const m = unit(at(N, i)), z = dot(crs(n0, m), n); if (Math.abs(z) > bd) { bd = Math.abs(z); const d = flat(sub(at(V, i), P0)); q = add(P0, mul(n0, dot(crs(d, m), n) / z)); } }
  const r = len(flat(sub(P0, q))); if (!ids.every(i => Math.abs(len(flat(sub(at(V, i), q))) - r) < r * 0.01 + 1e-3)) return null;
  return { p: add(q, mul(n, dot(sub(c, q), n))), n, k: 'round', r };
}
// the moves that carry a body from where it was modelled to its posed place: its own joint first, then the joint of what it is fixed to, and so on
export function movesOf(joints, body, val) {
  const out = [], seen = new Set(); let b = body;
  while (b && !seen.has(b)) { seen.add(b); const j = joints.find(x => x.body === b); if (!j) break; if (j.t !== 'fix' && j.n) { const v = val(j); if (v) out.push(j.t === 'turn' ? { t: 'turn', p: j.p, n: j.n, v } : { t: 'slide', d: mul(j.n, v) }); } b = j.base; }
  return out;
}
export const loops = (joints, body) => { const seen = new Set(); let b = body; while (b) { if (seen.has(b)) return true; seen.add(b); b = joints.find(x => x.body === b)?.base; } return false; };
export function carried(joints, body) { const S = new Set([body]); for (let n = 0; n !== S.size;) { n = S.size; for (const j of joints) if (j.base && S.has(j.base)) S.add(j.body); } return S; }
export function matrixOf(moves) {   // row-major 4 x 4
  let M = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const m of moves) {
    let K; if (m.t === 'slide') K = [1, 0, 0, m.d[0], 0, 1, 0, m.d[1], 0, 0, 1, m.d[2], 0, 0, 0, 1];
    else { const a = m.v * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), t = 1 - c, [x, y, z] = m.n, R = [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c], p = m.p, d = [0, 1, 2].map(i => p[i] - (R[i * 3] * p[0] + R[i * 3 + 1] * p[1] + R[i * 3 + 2] * p[2])); K = [R[0], R[1], R[2], d[0], R[3], R[4], R[5], d[1], R[6], R[7], R[8], d[2], 0, 0, 0, 1]; }
    M = K.map((_, i) => { const r = i >> 2, c = i & 3; return K[r * 4] * M[c] + K[r * 4 + 1] * M[4 + c] + K[r * 4 + 2] * M[8 + c] + K[r * 4 + 3] * M[12 + c]; });
  }
  return M;
}
