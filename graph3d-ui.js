/*
  The Graph view: a full-screen map of the vault in 3D, with a 2D canvas version for devices without WebGL.

  3d-force-graph supplies the scene, camera, controls, camera flights and post-processing. Its default is one
  mesh per note and one line per link, about 15,000 draw calls for 5,000 notes. Here nodes and links are two
  instanced batches in its scene, and the layout runs in a worker, so neither can stall a frame.

  index.html calls BrainGraph.view(route, app). Everything else in this file is private.
*/
(() => {
"use strict";

const INK = "#0a0f10", TEXT = "#e8eeec", BODY = "#d0dad7", EDGE = "#86dcc4", LINE = "#a0beb6", WARM = "#f0b683";
// Indexed by the API's clusterColor. 0-7 clusters, 8 neutral, 9 not created yet.
const PALETTE = ["#86dcc4", "#f1c99a", "#93b9ee", "#e3a6bd", "#c3cb87", "#b9aaeb", "#8ccfe0", "#e79f86", "#93a5a0", WARM];
const DISC = 0, RING = 1, SQUARE = 2, DIAMOND = 3;
const LARGE = 1500;
const VENDOR = "/vendor/force-graph-3d.min.mjs", FORCES = "/vendor/d3-force-3d.min.js";

const enc = encodeURIComponent;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const tick = () => new Promise(requestAnimationFrame);

/* ---------- kept between visits ---------- */
const prefs = { hidden: new Set(["templates", "attachments"]), tags: new Set(), orphans: true, tagNodes: false, blockrefs: true, depth: 2, panel: null };
const places = new Map(); // note id -> [x, y, z], so the map looks the same when you come back
let lastNote = "", live = null, onLive = [];

function noteInHash() {
  const m = location.hash.match(/^#\/note\/([^?]+)/);
  if (m) try { lastNote = m[1].split("/").map(decodeURIComponent).join("/"); } catch {}
}
addEventListener("hashchange", noteInHash);
noteInHash();

/* ---------- what this device can draw ---------- */
let gpu;
function device() {
  if (gpu) return gpu;
  let gl = null, name = "";
  try { gl = document.createElement("canvas").getContext("webgl2"); } catch {}
  if (gl) {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  const slow = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name) || navigator.hardwareConcurrency <= 2 || navigator.deviceMemory <= 2;
  return gpu = { webgl: !!gl, slow };
}

/* ---------- layout worker ---------- */
function layoutWorker() {
  let sim = null, nodes = [], run = 0, dims = 3, timer = 0, quiet = false;
  const send = (done) => {
    const at = new Float32Array(nodes.length * 3);
    nodes.forEach((n, i) => { at[i * 3] = n.x; at[i * 3 + 1] = n.y; at[i * 3 + 2] = dims === 3 ? n.z : 0; });
    postMessage({ run, at, done }, [at.buffer]);
  };
  function loop(budget) {
    const from = performance.now();
    do sim.tick(); while (sim.alpha() > .004 && performance.now() - from < budget);
    const done = sim.alpha() <= .004;
    if (done || !quiet) send(done);
    timer = done ? 0 : setTimeout(loop, quiet ? 0 : Math.max(0, 15 - (performance.now() - from)), quiet ? 200 : 0);
  }
  onmessage = ({ data: m }) => {
    if (m.pin !== undefined) {
      const n = nodes[m.pin];
      if (!n || m.run !== run) return;
      n.fx = m.at ? m.at[0] : null; n.fy = m.at ? m.at[1] : null;
      sim.alpha(Math.max(sim.alpha(), m.at ? .25 : .12));
      if (!timer) loop(0);
      return;
    }
    clearTimeout(timer);
    ({ run, dims, quiet } = m);
    const n = m.at.length / 3, big = n > 1500;
    nodes = Array.from({ length: n }, (_, i) => ({ x: m.at[i * 3], y: m.at[i * 3 + 1], z: m.at[i * 3 + 2] }));
    const links = Array.from({ length: m.links.length / 2 }, (_, i) => ({ source: m.links[i * 2], target: m.links[i * 2 + 1] }));
    // Nothing ties unlinked notes to the rest, so they get a firmer pull and stay in frame.
    const tied = new Uint8Array(n);
    for (const i of m.links) tied[i] = 1;
    const pull = (_, i) => tied[i] ? (n < 60 ? .05 : .035) : .11;
    sim = d3.forceSimulation(nodes, dims).stop().alpha(m.alpha).alphaDecay(big ? .035 : .024).velocityDecay(.42)
      .force("charge", d3.forceManyBody().strength(dims === 3 ? -95 : -150).theta(big ? 1.2 : .9).distanceMax(big ? 420 : 700))
      .force("link", d3.forceLink(links).distance(dims === 3 ? 44 : 52))
      .force("x", d3.forceX().strength(pull)).force("y", d3.forceY().strength(pull));
    if (dims === 3) sim.force("z", d3.forceZ().strength(pull));
    // A short head start, so the first thing on screen already has a shape.
    loop(m.alpha > .5 ? 140 : 0);
  };
}
function startLayout(onmessage) {
  const url = URL.createObjectURL(new Blob([`importScripts(${JSON.stringify(location.origin + FORCES)});(${layoutWorker})();`], { type: "text/javascript" }));
  const worker = new Worker(url);
  worker.onmessage = onmessage;
  worker.onerror = (e) => { e.preventDefault(); console.error("Graph layout:", e.message); };
  return { post: (m, t) => worker.postMessage(m, t), stop: () => { worker.terminate(); URL.revokeObjectURL(url); } };
}

/* ---------- graph data ---------- */
function model(data, app) {
  const ids = new Map(), nodes = [], from = [], to = [], kind = [];
  const linked = new Set(data.edges.filter((e) => e.source !== app.log).map((e) => e.target));
  const add = (n) => { ids.set(n.id, nodes.length); nodes.push(n); };
  for (const n of [...data.nodes, ...(data.tagNodes || [])]) {
    // The change log links to every edited note, so it would sit in the middle of everything.
    if (n.id === app.log || (n.unresolved && !linked.has(n.id))) continue;
    const title = String(n.title);
    add({ ...n, group: n.group || n.folder, title: title.includes("{{") ? app.baseName(n.id) : app.nice(title),
      shape: n.tag ? DIAMOND : n.unresolved ? RING : n.attachment ? SQUARE : DISC,
      color: n.tag ? "#a3b3ae" : PALETTE[n.clusterColor] || PALETTE[8] });
  }
  for (const e of [...data.edges, ...(data.tagEdges || [])]) {
    const a = ids.get(e.source), b = ids.get(e.target);
    if (a === undefined || b === undefined || a === b) continue;
    from.push(a); to.push(b); kind.push(e.type || "wikilink");
  }
  const near = nodes.map(() => new Set());
  from.forEach((a, i) => { if (kind[i] !== "tag") { near[a].add(to[i]); near[to[i]].add(a); } });
  nodes.forEach((n, i) => {
    n.links = n.tag ? n.degree : near[i].size;
    n.r = n.tag ? 3 + Math.min(3, Math.sqrt(n.links) * .7) : 3.2 + Math.min(10, Math.sqrt(n.links) * 1.75);
  });
  return { nodes, ids, from, to, kind };
}

/* ---------- 3D ---------- */
const NODE_VERT = `
attribute vec3 center; attribute vec4 look; attribute vec3 tint;
uniform float uPx, uNear, uFar;
varying vec2 vAt; varying vec3 vTint; varying float vLight, vShape, vRing, vAa, vFog;
void main() {
  vec4 mv = modelViewMatrix * vec4(center, 1.);
  float px = uPx * max(-mv.z, .01), r = max(look.x, 1.4 * px) * step(.01, look.x);
  float dot1 = px / max(r, .001), reach = 1. + (look.w > 0. ? 7. : 1.) * dot1;
  vAt = position.xy * reach; vAa = 1.5 * px / max(r, .001);
  vTint = tint; vLight = look.y; vShape = look.z; vRing = look.w * (1. + 5. * dot1);
  vFog = clamp((-mv.z - uNear) / max(uFar - uNear, 1.), 0., 1.);
  mv.xy += vAt * r;
  gl_Position = projectionMatrix * mv;
}`;
const NODE_FRAG = `
uniform vec3 uInk;
varying vec2 vAt; varying vec3 vTint; varying float vLight, vShape, vRing, vAa, vFog;
void main() {
  float d = length(vAt), a;
  vec3 c = vTint;
  if (vShape < .5) {
    float z = sqrt(max(0., 1. - d * d));
    // Lit from the upper left like the glass, brightest at the core.
    float sun = clamp(dot(vec3(vAt, z), normalize(vec3(-.45, .6, .66))), 0., 1.);
    c = vTint * (.2 + .42 * z + .46 * sun) + vec3(.3) * pow(sun, 26.);
    a = 1. - smoothstep(1. - vAa, 1., d);
  } else if (vShape < 1.5) a = smoothstep(.66 - vAa, .66, d) * (1. - smoothstep(1. - vAa, 1., d));
  else if (vShape < 2.5) a = 1. - smoothstep(.82 - vAa, .82, max(abs(vAt.x), abs(vAt.y)));
  else a = 1. - smoothstep(1. - vAa, 1., abs(vAt.x) + abs(vAt.y));
  c = mix(uInk, c, vLight * (1. - .62 * vFog * step(vLight, 1.)));
  if (vRing > 0.) {
    float ring = 1. - smoothstep(vAa * .6, vAa * 1.3, abs(d - vRing));
    c = mix(c, vec3(.55, .62, .6), ring); a = max(a, ring);
  }
  if (a < .04) discard;
  gl_FragColor = vec4(c, a);
}`;
const LINK_VERT = `
attribute vec3 a, b; attribute vec4 tint; attribute vec2 style;
uniform vec2 uSize; uniform float uNear, uFar;
varying vec4 vTint; varying float vSide, vHalf, vAlong, vDash;
void main() {
  vec4 p = modelViewMatrix * vec4(a, 1.), q = modelViewMatrix * vec4(b, 1.);
  const float cut = -1.;
  if (p.z > cut && q.z > cut) { gl_Position = vec4(2., 2., 2., 1.); return; }
  if (p.z > cut) p = mix(p, q, (cut - p.z) / (q.z - p.z));
  else if (q.z > cut) q = mix(q, p, (cut - q.z) / (p.z - q.z));
  vec4 P = projectionMatrix * p, Q = projectionMatrix * q, c = mix(P, Q, position.x);
  vec2 s = P.xy / P.w * uSize * .5, run = Q.xy / Q.w * uSize * .5 - s;
  float len = length(run), wide = style.x * .5 + 1.;
  run /= max(len, .001);
  c.xy += vec2(-run.y, run.x) * position.y * wide * 2. / uSize * c.w;
  vSide = position.y * wide; vHalf = style.x * .5; vAlong = len * position.x; vDash = style.y;
  float fog = clamp((-mix(p.z, q.z, position.x) - uNear) / max(uFar - uNear, 1.), 0., 1.);
  vTint = vec4(tint.rgb, tint.a * (1. - .68 * fog));
  gl_Position = c;
}`;
const LINK_FRAG = `
varying vec4 vTint; varying float vSide, vHalf, vAlong, vDash;
void main() {
  float a = vTint.a * (1. - smoothstep(vHalf - .5, vHalf + .5, abs(vSide)));
  if (vDash > 0. && mod(vAlong, vDash * 2.) > vDash) discard;
  if (a < .004) discard;
  gl_FragColor = vec4(vTint.rgb, a);
}`;
// Pixel ratio cap, bloom resolution and bloom strength. A tier drops with size, then with measured frame rate.
const TIERS = [[2, 1, .2], [1.5, .6, .15], [1.25, .4, .1], [1, 0, 0]];

async function engine3D(stage, core) {
  const T = await import(VENDOR);
  const holder = document.createElement("div");
  holder.className = "g3-scene";
  const G = new T.ForceGraph3D(holder, { controlType: "orbit", rendererConfig: { antialias: false, alpha: false, powerPreference: "high-performance" } })
    .backgroundColor(INK).showNavInfo(false).enablePointerInteraction(false).enableNodeDrag(false).cooldownTicks(0);
  const scene = G.scene(), camera = G.camera(), controls = G.controls(), composer = G.postProcessingComposer(), renderer = G.renderer();
  const bloom = new T.UnrealBloomPass(new T.Vector2(256, 256), .2, .35, .25);
  const setBloom = bloom.setSize.bind(bloom);
  let W = 1, H = 1, tier = 0, inset = { l: 0, t: 0, r: 0, b: 0 }, first = true, flight = 0, stopped = false, spinning = true;
  bloom.setSize = (w, h) => setBloom(w * (TIERS[tier][1] || .1), h * (TIERS[tier][1] || .1));
  // Set on the scene, because backgroundColor() clears the linear render target with an sRGB value and comes out grey.
  scene.background = new T.Color(INK);
  composer.addPass(bloom);
  composer.addPass(new T.OutputPass());
  Object.assign(controls, { enableDamping: true, dampingFactor: .14, rotateSpeed: .75, zoomSpeed: .9, zoomToCursor: true, minDistance: 24, maxDistance: 9000 });

  const u = { uPx: { value: 1 }, uNear: { value: 1 }, uFar: { value: 1000 }, uInk: { value: new T.Color(INK) }, uSize: { value: new T.Vector2(1, 1) } };
  const material = (vertexShader, fragmentShader, depthWrite) => new T.ShaderMaterial({ uniforms: u, vertexShader, fragmentShader, transparent: true, depthWrite, blending: T.NormalBlending });
  const nodeMat = material(NODE_VERT, NODE_FRAG, true), linkMat = material(LINK_VERT, LINK_FRAG, false);
  let nodeMesh = null, linkMesh = null;
  const batch = (mat, order, corners, count, spec) => {
    const g = new T.InstancedBufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(corners, 3));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    g.instanceCount = count;
    for (const [name, size] of spec) g.setAttribute(name, new T.InstancedBufferAttribute(new Float32Array(Math.max(1, count) * size), size).setUsage(T.DynamicDrawUsage));
    const mesh = new T.Mesh(g, mat);
    mesh.frustumCulled = false; mesh.renderOrder = order;
    scene.add(mesh);
    return mesh;
  };
  const drop = (mesh) => { if (mesh) { scene.remove(mesh); mesh.geometry.dispose(); } };
  const attr = (mesh, name) => mesh.geometry.attributes[name];
  const linear = new Map();
  const rgb = (hex) => { if (!linear.has(hex)) { const c = new T.Color(hex); linear.set(hex, [c.r, c.g, c.b]); } return linear.get(hex); };

  function setData() {
    drop(nodeMesh); drop(linkMesh);
    linkMesh = batch(linkMat, 0, [0, -1, 0, 1, -1, 0, 0, 1, 0, 1, 1, 0], core.links.length, [["a", 3], ["b", 3], ["tint", 4], ["style", 2]]);
    nodeMesh = batch(nodeMat, 1, [-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0], core.shown.length, [["center", 3], ["look", 4], ["tint", 3]]);
    const tint = attr(nodeMesh, "tint").array;
    core.shown.forEach((n, i) => tint.set(rgb(core.g.nodes[n].color), i * 3));
    paint();
  }
  function paint() { // link colours only change with the highlight
    const tint = attr(linkMesh, "tint"), style = attr(linkMesh, "style");
    core.links.forEach((e, i) => {
      const s = core.linkStyle(e), c = rgb(s.color);
      tint.array.set(c, i * 4); tint.array[i * 4 + 3] = s.alpha;
      style.array[i * 2] = s.width; style.array[i * 2 + 1] = s.dash;
    });
    tint.needsUpdate = style.needsUpdate = true;
  }
  function upload() {
    const { pos, size, light, g } = core, center = attr(nodeMesh, "center"), look = attr(nodeMesh, "look"), a = attr(linkMesh, "a"), b = attr(linkMesh, "b");
    const c = center.array, l = look.array;
    core.shown.forEach((n, i) => {
      c[i * 3] = pos[n * 3]; c[i * 3 + 1] = pos[n * 3 + 1]; c[i * 3 + 2] = pos[n * 3 + 2];
      l[i * 4] = size[n]; l[i * 4 + 1] = light[n]; l[i * 4 + 2] = g.nodes[n].shape; l[i * 4 + 3] = core.ringed(n) ? 1 : 0;
    });
    core.links.forEach((e, i) => {
      const s = g.from[e] * 3, t = g.to[e] * 3;
      for (let k = 0; k < 3; k++) { a.array[i * 3 + k] = pos[s + k]; b.array[i * 3 + k] = pos[t + k]; }
    });
    center.needsUpdate = look.needsUpdate = a.needsUpdate = b.needsUpdate = true;
  }

  /* camera */
  const right = new T.Vector3(), up = new T.Vector3(), back = new T.Vector3(), mid = new T.Vector3(), want = new T.Vector3();
  const slope = () => Math.tan(camera.fov * Math.PI / 360);
  // The nearest distance at which every node clears the panels, along the current line of sight.
  function framing() {
    const { pos, shown, g } = core, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (const n of shown) for (let k = 0; k < 3; k++) { const v = pos[n * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
    mid.set((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2);
    camera.updateMatrixWorld();
    camera.matrixWorld.extractBasis(right, up, back);
    const v = slope() * Math.max(.2, (H - inset.t - inset.b) / H), h = slope() * Math.max(.2, (W - inset.l - inset.r) / W) * W / H;
    let d = 200, wide = 0;
    for (const n of shown) {
      const x = pos[n * 3] - mid.x, y = pos[n * 3 + 1] - mid.y, z = pos[n * 3 + 2] - mid.z, r = g.nodes[n].r * 1.6;
      const depth = x * back.x + y * back.y + z * back.z;
      d = Math.max(d, depth + (Math.abs(x * right.x + y * right.y + z * right.z) + r) / h, depth + (Math.abs(x * up.x + y * up.y + z * up.z) + r) / v);
      wide = Math.max(wide, x * x + y * y + z * z);
    }
    return { d: d * 1.04, wide: Math.sqrt(wide) };
  }
  let radius = 100;
  function follow(k) {
    if (!core.shown.length) return false;
    const f = framing(), now = camera.position.distanceTo(controls.target);
    radius = f.wide;
    if (first) { first = false; k = 1; camera.position.set(mid.x + f.d * .28, mid.y + f.d * .3, mid.z + f.d * .91); controls.target.copy(mid); camera.lookAt(mid); return follow(1); }
    if (!core.auto) return false;
    want.copy(camera.position).sub(controls.target).normalize();
    const dist = now + (f.d - now) * k, off = controls.target.distanceTo(mid);
    controls.target.lerp(mid, k);
    camera.position.copy(controls.target).addScaledVector(want, dist);
    return Math.abs(f.d - dist) > f.d * .002 || off > f.d * .002;
  }
  function flyTo(n, ms) {
    const { pos, tgt, g } = core, at = tgt ?? pos, x = at[n * 3], y = at[n * 3 + 1], z = at[n * 3 + 2];
    let reach = 60;
    for (const m of core.beside(n)) reach = Math.max(reach, Math.hypot(at[m * 3] - x, at[m * 3 + 1] - y, at[m * 3 + 2] - z));
    const d = clamp(reach * 2.1 + g.nodes[n].r * 4, 130, 460);
    want.copy(camera.position).sub(mid.set(x, y, z));
    if (want.length() < 1) want.set(0, 0, 1);
    want.normalize().multiplyScalar(d).add(mid);
    G.cameraPosition({ x: want.x, y: want.y, z: want.z }, { x, y, z }, ms);
    flight = performance.now() + ms + 100;
  }
  function project() {
    const { pos, size, sx, sy, sr, sz } = core;
    camera.updateMatrixWorld();
    const m = want4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    for (const n of core.shown) {
      const x = pos[n * 3], y = pos[n * 3 + 1], z = pos[n * 3 + 2], w = m[3] * x + m[7] * y + m[11] * z + m[15];
      sz[n] = w;
      if (w < 1) { sx[n] = sy[n] = -1e5; sr[n] = 0; continue; }
      sx[n] = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * .5 + .5) * W;
      sy[n] = (.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w * .5) * H;
      sr[n] = Math.max(1.4, size[n] / (u.uPx.value * w));
    }
  }
  const want4 = camera.projectionMatrix.clone();

  const render = composer.render.bind(composer);
  composer.render = () => {
    if (stopped || !nodeMesh) return;
    const from = performance.now(), dt = core.advance(from);
    if (core.dirty) upload();
    const panning = follow(1 - Math.exp(-dt / 170));
    const dist = camera.position.distanceTo(controls.target);
    u.uPx.value = 2 * slope() / H;
    u.uNear.value = Math.max(1, dist - radius * .7); u.uFar.value = dist + radius * 1.15;
    project();
    render();
    core.overlay();
    core.measured(performance.now() - from, dt);
    // pauseAnimation has to wait until this animation frame has booked the next one.
    if (!core.busy(panning || from < flight)) queueMicrotask(() => { if (!stopped && !core.busy(false)) { spinning = false; G.pauseAnimation(); } });
  };
  function setTier(t) {
    tier = clamp(t, 0, TIERS.length - 1);
    const ratio = Math.min(TIERS[tier][0], devicePixelRatio || 1);
    bloom.enabled = TIERS[tier][1] > 0; bloom.strength = TIERS[tier][2];
    renderer.setPixelRatio(ratio); composer.setPixelRatio(ratio);
  }
  function resize(w, h, i) {
    W = w; H = h; inset = i;
    G.width(w).height(h);
    u.uSize.value.set(w, h);
    // Aim at the middle of the free space, not the middle of the screen behind the panels.
    camera.setViewOffset(w, h, (i.r - i.l) / 2, (i.b - i.t) / 2, w, h);
  }
  const onStart = () => { core.auto = false; core.wake(400); }, onChange = () => core.wake(250);
  controls.addEventListener("start", onStart); controls.addEventListener("change", onChange);
  const canvas = renderer.domElement, lost = (e) => { e.preventDefault(); core.failed(); };
  canvas.addEventListener("webglcontextlost", lost);
  stage.prepend(holder);
  return {
    mode: "3d", dims: 3, setData, paint, resize, flyTo, setTier, tier: () => tier, tiers: TIERS.length,
    // resumeAnimation draws a frame on the spot, and the camera's change event in that frame calls back into run.
    run: () => { if (stopped || spinning) return; spinning = true; queueMicrotask(() => { if (!stopped) G.resumeAnimation(); }); },
    refit: () => { core.auto = true; },
    zoom(f) { core.auto = false; const at = controls.target; G.cameraPosition(want.copy(camera.position).sub(at).multiplyScalar(1 / f).add(at).clone(), at.clone(), core.calm ? 0 : 160); flight = performance.now() + 260; },
    orbit(angle) { want.copy(camera.position).sub(controls.target); const s = Math.sin(angle), c = Math.cos(angle); camera.position.set(controls.target.x + want.x * c + want.z * s, camera.position.y, controls.target.z - want.x * s + want.z * c); },
    destroy() {
      stopped = true;
      canvas.removeEventListener("webglcontextlost", lost);
      drop(nodeMesh); drop(linkMesh);
      nodeMat.dispose(); linkMat.dispose(); bloom.dispose();
      G._destructor(); renderer.forceContextLoss(); holder.remove();
    },
  };
}

/* ---------- 2D ---------- */
function engine2D(stage, core) {
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
  canvas.className = "g3-scene";
  let W = 1, H = 1, ratio = 1, frame = 0, stopped = false, first = true, inset = { l: 0, t: 0, r: 0, b: 0 }, fly = null, bins = [];
  const cam = { x: 0, y: 0, k: 1 };
  const sprites = new Map();
  function sprite(color, shape, soft) {
    const key = color + shape + soft;
    if (sprites.has(key)) return sprites.get(key);
    const c = document.createElement("canvas"), g = c.getContext("2d"), R = 24, S = soft ? 72 : 26;
    c.width = c.height = S * 2; g.translate(S, S);
    if (soft && shape === DISC) {
      const halo = g.createRadialGradient(0, 0, R * .8, 0, 0, S);
      halo.addColorStop(0, color + "50"); halo.addColorStop(.4, color + "18"); halo.addColorStop(1, color + "00");
      g.fillStyle = halo; g.fillRect(-S, -S, S * 2, S * 2);
    }
    g.fillStyle = g.strokeStyle = color;
    g.beginPath();
    if (shape === SQUARE) g.rect(-R * .82, -R * .82, R * 1.64, R * 1.64);
    else if (shape === DIAMOND) { g.moveTo(0, -R); g.lineTo(R, 0); g.lineTo(0, R); g.lineTo(-R, 0); g.closePath(); }
    else g.arc(0, 0, shape === RING ? R * .84 : R, 0, 7);
    if (shape === RING) { g.lineWidth = R * .3; g.stroke(); }
    else {
      if (shape === DISC) { const lit = g.createRadialGradient(-R * .35, -R * .4, 0, 0, 0, R * 1.1); lit.addColorStop(0, "#ffffff"); lit.addColorStop(.12, color); lit.addColorStop(.6, color); lit.addColorStop(1, color + "b0"); g.fillStyle = INK; g.fill(); g.fillStyle = lit; }
      g.fill();
    }
    const out = { image: c, scale: S / R };
    sprites.set(key, out);
    return out;
  }
  function bounds() {
    const { pos, shown, g } = core;
    let l = 1e9, t = 1e9, r = -1e9, b = -1e9;
    for (const n of shown) { const x = pos[n * 3], y = pos[n * 3 + 1], p = g.nodes[n].r; l = Math.min(l, x - p); r = Math.max(r, x + p); t = Math.min(t, y - p); b = Math.max(b, y + p); }
    const w = W - inset.l - inset.r - 48, h = H - inset.t - inset.b - 48, k = clamp(Math.min(w / (r - l || 1), h / (b - t || 1)), .02, 2.2);
    return { k, x: inset.l + 24 + w / 2 - (l + r) / 2 * k, y: inset.t + 24 + h / 2 - (t + b) / 2 * k };
  }
  function follow(k, now) {
    if (fly) {
      const p = clamp((now - fly.at) / fly.ms, 0, 1), s = 1 - (1 - p) ** 3, e = fly.to, a = fly.from;
      cam.k = a.k * (e.k / a.k) ** s;
      const wx = a.wx + (e.wx - a.wx) * s, wy = a.wy + (e.wy - a.wy) * s;
      cam.x = a.sx + (e.sx - a.sx) * s - wx * cam.k; cam.y = a.sy + (e.sy - a.sy) * s - wy * cam.k;
      if (p === 1) fly = null;
      return true;
    }
    if (!core.auto && !first || !core.shown.length) return false;
    const to = bounds(), f = first ? 1 : k;
    first = false;
    const gap = Math.abs(to.x - cam.x) + Math.abs(to.y - cam.y) + Math.abs(to.k / cam.k - 1) * 100;
    for (const key of ["x", "y", "k"]) cam[key] += (to[key] - cam[key]) * f;
    return gap > .5;
  }
  function setData() { paint(); }
  function paint() { // group links by look, so each look is one stroke style
    const by = new Map();
    for (const e of core.links) { const s = core.linkStyle(e), key = s.color + s.alpha + s.width + s.dash; by.has(key) ? by.get(key).list.push(e) : by.set(key, { ...s, list: [e] }); }
    bins = [...by.values()].sort((a, b) => a.alpha - b.alpha);
  }
  // Stroking 10,000 lines holds a canvas to about 7 frames a second. Past a couple of thousand, links are
  // plotted into a one-byte density map instead, where crossings add up and dense areas read brighter.
  const web = document.createElement("canvas"), webCtx = web.getContext("2d");
  let sheet = null, dots = null, count8 = null, tones = null, toned = 0;
  function plot(list, alpha) {
    const w = Math.ceil(W), h = Math.ceil(H), { sx, sy, g } = core;
    if (!sheet || web.width !== w || web.height !== h) {
      web.width = w; web.height = h;
      sheet = webCtx.createImageData(w, h); dots = new Uint32Array(sheet.data.buffer); count8 = new Uint8Array(w * h);
    }
    if (toned !== alpha) {
      const rgb = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)), ink = rgb(INK), line = rgb(LINE);
      tones = Uint32Array.from({ length: 256 }, (_, n) => { const a = Math.min(.8, 1 - (1 - alpha) ** n), [r, v, b] = ink.map((c, i) => Math.round(c + (line[i] - c) * a)); return (255 << 24 | b << 16 | v << 8 | r) >>> 0; });
      toned = alpha;
    }
    count8.fill(0);
    for (const e of list) {
      const a = g.from[e], b = g.to[e], x = sx[a], y = sy[a], dx = sx[b] - x, dy = sy[b] - y;
      let t0 = 0, t1 = 1;
      if (dx) { const p = -x / dx, q = (w - 1 - x) / dx; t0 = Math.max(t0, Math.min(p, q)); t1 = Math.min(t1, Math.max(p, q)); } else if (x < 0 || x >= w - 1) continue;
      if (dy) { const p = -y / dy, q = (h - 1 - y) / dy; t0 = Math.max(t0, Math.min(p, q)); t1 = Math.min(t1, Math.max(p, q)); } else if (y < 0 || y >= h - 1) continue;
      if (t0 >= t1) continue;
      const steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) * (t1 - t0)) || 1, ix = dx * (t1 - t0) / steps, iy = dy * (t1 - t0) / steps;
      for (let i = 0, px = x + dx * t0, py = y + dy * t0; i <= steps; i++, px += ix, py += iy) { const at = (py | 0) * w + (px | 0); if (count8[at] < 255) count8[at]++; }
    }
    for (let i = 0; i < dots.length; i++) dots[i] = tones[count8[i]];
    webCtx.putImageData(sheet, 0, 0);
    ctx.drawImage(web, 0, 0);
  }
  function draw() {
    const { pos, size, light, sx, sy, sr, sz, shown, g } = core, big = shown.length > LARGE;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = INK; ctx.fillRect(0, 0, W, H);
    for (const n of shown) { sx[n] = pos[n * 3] * cam.k + cam.x; sy[n] = pos[n * 3 + 1] * cam.k + cam.y; sr[n] = Math.max(1.3, size[n] * clamp(cam.k, .1, 1.5)); sz[n] = 1; }
    const plotted = core.links.length > 2000 ? bins.filter((b) => b.width < 1.5) : [];
    if (plotted.length) plot(plotted.flatMap((b) => b.list), plotted[0].alpha);
    for (const bin of bins) {
      if (plotted.includes(bin)) continue;
      ctx.strokeStyle = bin.color; ctx.globalAlpha = bin.alpha; ctx.lineWidth = bin.width; ctx.setLineDash(bin.dash && !big ? [bin.dash, bin.dash] : []);
      // Long paths are slow to stroke, so they go down in pieces.
      let count = 0;
      ctx.beginPath();
      for (const e of bin.list) {
        const a = g.from[e], b = g.to[e], ax = sx[a], ay = sy[a], bx = sx[b], by = sy[b];
        if ((ax < 0 && bx < 0) || (ay < 0 && by < 0) || (ax > W && bx > W) || (ay > H && by > H)) continue;
        ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
        if (++count % 256 === 0) { ctx.stroke(); ctx.beginPath(); }
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const n of shown) {
      const r = sr[n], x = sx[n], y = sy[n];
      if (x < -60 || y < -60 || x > W + 60 || y > H + 60 || size[n] < .02) continue;
      const { color, shape } = g.nodes[n], alpha = Math.min(1, light[n]);
      ctx.globalAlpha = alpha;
      if (r < 2.4) { ctx.fillStyle = color; ctx.fillRect(x - r * .9, y - r * .9, r * 1.8, r * 1.8); }
      else { const s = sprite(color, shape, !big && alpha > .6), half = r * s.scale; ctx.drawImage(s.image, x - half, y - half, half * 2, half * 2); }
      if (core.ringed(n)) { ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(x, y, r + 5, 0, 7); ctx.strokeStyle = TEXT; ctx.lineWidth = 1.5; ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
  }
  function step(now) {
    frame = 0;
    if (stopped) return;
    const from = performance.now(), dt = core.advance(from), panning = follow(1 - Math.exp(-dt / 150), from);
    draw(); core.overlay(); core.measured(performance.now() - from, dt);
    if (core.busy(panning)) run();
  }
  const run = () => { if (!stopped) frame ||= requestAnimationFrame(step); };
  const zoomAt = (x, y, f) => { const k = clamp(cam.k * f, .03, 7); f = k / cam.k; cam.x = x - (x - cam.x) * f; cam.y = y - (y - cam.y) * f; cam.k = k; core.auto = false; fly = null; core.wake(60); };

  /* pan, pinch and drag a node */
  const pts = new Map(); let held = -1, moved = 0, gap = 0;
  const local = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId, local(e)); gap = 0;
    if (pts.size === 1) { moved = 0; held = core.pick(...local(e), e.pointerType === "touch" ? 14 : 4); } else { release(); moved = 99; }
  };
  const release = () => { if (held >= 0 && moved > 6) core.pin(held, null); held = -1; };
  canvas.onpointermove = (e) => {
    const was = pts.get(e.pointerId), now = local(e);
    if (!was) return;
    pts.set(e.pointerId, now);
    const dx = now[0] - was[0], dy = now[1] - was[1];
    moved += Math.abs(dx) + Math.abs(dy);
    if (pts.size === 2) {
      const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (gap) zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / gap);
      gap = d; cam.x += dx / 2; cam.y += dy / 2;
    } else if (moved > 6) {
      core.auto = false; fly = null;
      if (held >= 0) core.pin(held, [(now[0] - cam.x) / cam.k, (now[1] - cam.y) / cam.k]);
      else { cam.x += dx; cam.y += dy; }
    }
    core.wake(60);
  };
  canvas.onpointerup = canvas.onpointercancel = (e) => { pts.delete(e.pointerId); gap = 0; if (!pts.size) release(); };
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(...local(e), Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .0018))); }, { passive: false });
  stage.prepend(canvas);
  return {
    mode: "2d", dims: 2, setData, paint, run, setTier() {}, tier: () => 0, tiers: 1,
    resize(w, h, i) { W = w; H = h; inset = i; ratio = Math.min(core.shown.length > LARGE ? 1.5 : 2, devicePixelRatio || 1); canvas.width = w * ratio; canvas.height = h * ratio; canvas.style.width = w + "px"; canvas.style.height = h + "px"; },
    refit() { core.auto = true; fly = null; },
    zoom(f) { zoomAt(inset.l + (W - inset.l - inset.r) / 2, inset.t + (H - inset.t - inset.b) / 2, f); },
    orbit() {}, // the benchmark's layout already moves everything
    flyTo(n, ms) {
      const wx = core.tgt[n * 3], wy = core.tgt[n * 3 + 1], cx = inset.l + (W - inset.l - inset.r) / 2, cy = inset.t + (H - inset.t - inset.b) / 2, k = clamp(Math.max(cam.k, 1.5), .5, 2.4);
      if (!ms) { cam.k = k; cam.x = cx - wx * k; cam.y = cy - wy * k; first = false; return; }
      first = false;
      fly = { at: performance.now(), ms, from: { k: cam.k, wx: (cx - cam.x) / cam.k, wy: (cy - cam.y) / cam.k, sx: cx, sy: cy }, to: { k, wx, wy, sx: cx, sy: cy } };
    },
    destroy() { stopped = true; cancelAnimationFrame(frame); canvas.remove(); },
  };
}

/* ---------- the view ---------- */
const CSS = `
.graph { position: fixed; inset: 0; background: ${INK}; --from: 14px; --foot: calc(88px + max(14px, var(--sb) - 6px)); }
.g3-stage { position: absolute; inset: 0; overflow: hidden; cursor: grab; outline-offset: -4px; touch-action: none; user-select: none; -webkit-user-select: none; }
.g3-stage.over { cursor: pointer; } .g3-stage:active { cursor: grabbing; }
.g3-scene { position: absolute; inset: 0; touch-action: none; } .g3-scene canvas { display: block; }
.g3-labels { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.graph .glass { position: absolute; --glass: rgba(22, 32, 33, .78); }
.graph .g3-find { left: var(--from); right: calc(var(--edge-gap, 14px) + 60px); top: calc(12px + var(--st)); height: 52px; border-radius: 18px; display: flex; align-items: center; padding: 0 6px 0 16px; gap: 10px; color: var(--muted); }
.g3-find svg { width: 19px; height: 19px; }
.g3-find input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; background: none; color: var(--text); font-size: 16px; outline: none; }
.g3-find input::placeholder { color: var(--muted); opacity: 1; } .g3-find input::-webkit-search-cancel-button { display: none; }
.graph .g3-find:focus-within { outline: 2px solid var(--edge); outline-offset: 1px; }
.graph .g3-toggle { right: 14px; top: calc(12px + var(--st)); width: 52px; height: 52px; border-radius: 18px; color: var(--text); display: grid; place-items: center; }
.g3-toggle.on::after { content: ""; position: absolute; top: 12px; right: 12px; width: 7px; height: 7px; border-radius: 50%; background: var(--edge); }
.graph .g3-hits { left: var(--from); right: 14px; top: calc(72px + var(--st)); z-index: 4; border-radius: 18px; padding: 6px; max-height: min(400px, 46dvh); overflow: auto; --glass: rgba(20, 29, 30, .93); }
.g3-hits li { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 12px; min-height: 46px; padding: 4px 12px; border-radius: 12px; cursor: pointer; }
.g3-hits li b { font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .g3-hits li span { color: var(--muted); font-size: 13px; }
.g3-hits li[aria-selected=true] { background: rgba(190, 220, 212, .15); } .g3-hits li.none { display: block; padding: 12px; cursor: default; }
.g3-count { position: absolute; left: calc(var(--from) + 16px); right: 90px; top: calc(74px + var(--st)); color: var(--muted); font-size: 13px; pointer-events: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.g3-dot { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--c); }
.g3-dot.s1 { background: none; border: 2px solid var(--c); } .g3-dot.s2 { border-radius: 2px; } .g3-dot.s3 { border-radius: 1px; transform: rotate(45deg) scale(.85); }
.graph .g3-panel { right: 14px; left: 14px; top: calc(72px + var(--st)); bottom: calc(var(--foot) + 12px); max-height: 480px; z-index: 3; border-radius: 22px; overflow: hidden; display: flex; flex-direction: column; --glass: rgba(20, 29, 30, .9); }
.g3-panel header { display: flex; align-items: center; justify-content: space-between; padding: 8px 8px 4px 18px; } .g3-panel h2 { font-size: 17px; font-weight: 620; } .g3-panel header div { display: flex; }
.g3-scroll { overflow: auto; padding: 0 18px 16px; scrollbar-width: thin; overscroll-behavior: contain; } .g3-scroll h3 { font-size: 13px; font-weight: 600; color: var(--muted); margin: 14px 0 2px; }
.g3-row { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 44px; text-align: left; color: var(--body); }
.g3-row small { margin-left: auto; font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
.g3-row[aria-pressed=false] { color: #83918d; } .g3-row[aria-pressed=false] .g3-dot { opacity: .3; } .g3-row[aria-pressed=false] span { text-decoration: line-through; }
.g3-row i.sw { margin-left: auto; width: 42px; height: 26px; border-radius: 13px; background: rgba(190, 220, 212, .16); position: relative; transition: background .16s; flex: none; }
.g3-row i.sw::after { content: ""; position: absolute; top: 3px; left: 3px; width: 20px; height: 20px; border-radius: 50%; background: var(--body); transition: transform .18s var(--ease); }
.g3-row[aria-checked=true] i.sw { background: var(--edge); } .g3-row[aria-checked=true] i.sw::after { transform: translateX(16px); background: var(--on-edge); }
.graph .tagset.pick { margin-bottom: 0; }
.graph .g3-dock { left: 14px; right: 14px; bottom: var(--foot); border-radius: 20px; padding: 5px; }
.g3-tools { display: flex; align-items: center; gap: 6px; } .g3-tools .seg:first-child { margin-right: auto; } .g3-tools .seg.dims button { min-width: 48px; padding: 0 8px; } .g3-tools button:disabled { opacity: .4; cursor: default; }
.g3-hops { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 14px; padding: 6px 12px 0; font-size: 13px; color: var(--muted); }
.g3-hops span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .g3-hops b { color: var(--text); font-weight: 560; } .g3-hops output { color: var(--text); font-variant-numeric: tabular-nums; }
.g3-hops input { grid-column: 1 / -1; width: 100%; height: 44px; margin: 0; appearance: none; -webkit-appearance: none; background: none; cursor: pointer; --track: linear-gradient(90deg, var(--edge) var(--fill, 33%), rgba(190, 220, 212, .2) 0); }
.g3-hops input::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: var(--track); } .g3-hops input::-moz-range-track { height: 4px; border-radius: 2px; background: var(--track); }
.g3-hops input::-webkit-slider-thumb { -webkit-appearance: none; width: 24px; height: 24px; margin-top: -10px; border-radius: 50%; background: var(--text); box-shadow: 0 2px 6px rgba(0, 0, 0, .4); } .g3-hops input::-moz-range-thumb { width: 24px; height: 24px; border: 0; border-radius: 50%; background: var(--text); }
.graph .g3-card { left: 0; top: 0; z-index: 2; width: 330px; border-radius: 18px; padding: 14px 16px; pointer-events: none; --glass: rgba(20, 29, 30, .86); }
.g3-card.pinned { pointer-events: auto; }
.g3-card b { display: block; font-size: 16px; font-weight: 620; line-height: 1.3; overflow-wrap: anywhere; } .g3-card p { font-size: 13px; color: var(--muted); margin-top: 3px; }
.g3-card .text { color: var(--body); margin-top: 8px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; } .g3-card .tags { color: var(--edge); margin-top: 8px; }
.g3-card div { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; } .g3-card .btn { padding: 0 13px; }
.g3-note { position: absolute; left: var(--from); right: 14px; top: 42%; text-align: center; pointer-events: none; } .g3-note h2 { font-size: 22px; font-weight: 620; } .g3-note p { color: var(--muted); margin: 6px 0 16px; } .g3-note .btn { pointer-events: auto; }
@media (max-width: 759px) { .graph .g3-card.pinned { left: 14px; right: 14px; top: auto; bottom: calc(var(--foot) + var(--dock-h, 54px) + 10px); width: auto; } }
@media (min-width: 760px) {
  .graph { --from: calc(var(--rail) + 36px); --foot: 24px; }
  .graph .g3-find { right: auto; width: 340px; top: calc(12px + var(--st)); } .graph .g3-hits { right: auto; width: 340px; }
  .graph .g3-toggle { right: 12px; }
  .graph .g3-panel { left: auto; right: 12px; top: calc(12px + var(--st)); bottom: auto; width: 288px; max-height: calc(100dvh - 24px - var(--st)); border-radius: 24px; }
  .graph .g3-dock { left: var(--from); right: auto; width: 340px; bottom: 12px; }
}
@media (min-width: 760px) and (max-width: 1019px) { .graph .g3-panel { top: calc(72px + var(--st)); max-height: calc(100dvh - 160px - var(--st)); } .graph .g3-card.pinned { left: var(--from); top: auto; bottom: calc(var(--foot) + var(--dock-h, 54px)); width: 340px; } }
@media (min-width: 760px) and (pointer: fine) { .g3-row { min-height: 36px; } .graph .tagset.pick button { min-height: 36px; } }
@media (hover: hover) { .g3-row:hover, .g3-toggle:hover { color: var(--text); } .g3-hits li:not(.none):hover { background: rgba(190, 220, 212, .1); } }
`;

async function view(route, app) {
  const { esc, icon, plural, api, store } = app;
  const data = await api("graph");
  const g = model(data, app);
  if (!g.nodes.some((n) => !n.tag)) return { title: "Graph", node: app.el(`<header class="head"><h1>Graph</h1></header>` + app.emptyState("Nothing to map yet", "Write two notes and link them with [[double brackets]]. They’ll appear here, joined up.")) };
  if (!document.getElementById("g3-css")) { const s = document.createElement("style"); s.id = "g3-css"; s.textContent = CSS; document.head.append(s); }
  const node = app.el(`
    <h1 class="sr">Graph</h1>
    <div class="g3-stage" tabindex="0" role="application" aria-label="Note graph. Use the arrow keys to move between notes and Enter to open one."><canvas class="g3-labels" aria-hidden="true"></canvas></div>
    <p class="g3-count" role="status"></p>
    <div class="g3-find glass">${icon("search")}<input type="search" role="combobox" aria-label="Find a note in the graph" aria-expanded="false" aria-controls="g3-hits" aria-autocomplete="list" placeholder="Fly to a note" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go"></div>
    <ul class="g3-hits glass" id="g3-hits" role="listbox" aria-label="Matching notes" hidden></ul>
    <button class="g3-toggle glass" aria-label="Filters" aria-expanded="false">${icon("filter")}</button>
    <section class="g3-panel glass" aria-label="Filters" hidden></section>
    <div class="g3-card glass" aria-live="polite" hidden></div>
    <div class="g3-dock glass">
      <label class="g3-hops" hidden><span>Around <b></b></span><output></output><input type="range" min="1" max="4" step="1" aria-label="Depth in hops"></label>
      <div class="g3-tools"><div class="seg" role="group" aria-label="Scope"><button data-scope="global">Global</button><button data-scope="local">Local</button></div>
      <div class="seg dims" role="group" aria-label="Dimensions"><button data-mode="3d">3D</button><button data-mode="2d">2D</button></div>
      <button class="icon-btn" data-fit aria-label="Fit graph to screen">${icon("fit")}</button></div></div>`, "graph");
  return { node, title: "Graph", ready: () => { live?.destroy(); live = start(node, g, route, app); onLive.splice(0).forEach((f) => f(live)); } };
}

function start(root, graph, route, app) {
  const { esc, icon, plural, store } = app;
  const $ = (s) => root.querySelector(s), $$ = (s) => [...root.querySelectorAll(s)];
  const stage = $(".g3-stage"), paper = $(".g3-labels"), pen = paper.getContext("2d"), card = $(".g3-card"), panel = $(".g3-panel"), input = $(".g3-find input"), hits = $(".g3-hits"), hops = $(".g3-hops");
  const font = getComputedStyle(document.body).fontFamily;
  let W = 1, H = 1, inset = { l: 0, t: 0, r: 0, b: 0 }, engine = null, opening = 0, dead = false, run = 0, settling = false, awake = 0, last = 0, moving = true;
  let hover = -1, pinned = -1, focus = -1, scope = "global", active = -1, labelOrder = [], shownSet = new Set(), slotOf = new Map(), beside = new Map(), bench = null, allTags = false;

  const core = {
    g: graph, shown: [], links: [], auto: true, dirty: true, calm: app.calm.matches,
    ringed: (n) => n === pinned || (scope === "local" && n === focus),
    beside: (n) => beside.get(n) || [],
    linkStyle(e) {
      const { from, to, kind, nodes } = core.g, a = from[e], b = to[e], type = kind[e], crowd = clamp(Math.sqrt(1200 / Math.max(1, core.links.length)), .3, 1);
      const loose = nodes[a].unresolved || nodes[b].unresolved;
      if (active >= 0) {
        if (a === active || b === active) return { color: EDGE, alpha: .85, width: 1.8, dash: type === "blockref" ? 5 : loose ? 3 : 0 };
        return { color: LINE, alpha: .05, width: 1, dash: 0 };
      }
      if (type === "blockref") return { color: EDGE, alpha: .5 * crowd, width: 1.4, dash: 5 };
      return { color: LINE, alpha: (type === "tag" ? .16 : loose ? .26 : .34) * crowd, width: 1.1, dash: loose ? 3 : 0 };
    },
    advance(now) { // move everything a step towards where it belongs
      const dt = clamp(now - last, 1, 60), { pos, tgt, size, light, shown, g } = core, k = core.calm ? 1 : 1 - Math.exp(-dt / 80);
      last = now;
      let far = 0;
      for (const n of shown) {
        for (let i = n * 3; i < n * 3 + 3; i++) { const d = tgt[i] - pos[i]; if (d) { pos[i] += d * k; if (d > far) far = d; else if (-d > far) far = -d; } }
        const lit = active < 0 ? 1 : n === active ? 1.25 : besideActive.has(n) ? 1 : .2, r = g.nodes[n].r, dl = lit - light[n], dr = r - size[n];
        light[n] += dl * k; size[n] += dr * k;
        far = Math.max(far, Math.abs(dl), Math.abs(dr));
      }
      if (bench) { engine.orbit(.006); far = 1; }
      moving = far > .02;
      core.dirty = moving || core.dirty;
      return dt;
    },
    overlay() { drawLabels(); placeCard(); core.dirty = false; },
    busy: (panning) => panning || moving || settling || fading || !!bench || performance.now() < awake,
    wake(ms = 0) { awake = Math.max(awake, performance.now() + ms); engine?.run(); },
    measured,
    pick, pin(n, at) { layout.post({ run, pin: slotOf.get(n), at }); settling = true; core.wake(); },
    failed() { if (!dead) { app.toast("3D stopped on this device, so this is the 2D graph"); setEngine("2d"); } },
  };
  let besideActive = new Set(), fading = false;

  /* ----- layout ----- */
  const layout = startLayout(({ data: m }) => {
    if (m.run !== run || dead) return;
    core.shown.forEach((n, i) => { for (let k = 0; k < 3; k++) core.tgt[n * 3 + k] = m.at[i * 3 + k]; });
    settling = !m.done;
    core.wake();
  });
  function relayout(alpha) {
    const at = new Float32Array(core.shown.length * 3), links = new Uint32Array(core.links.length * 2), flat = engine.dims === 2;
    core.shown.forEach((n, i) => {
      for (let k = 0; k < 3; k++) at[i * 3 + k] = core.tgt[n * 3 + k];
      // A perfectly flat start would stay flat, because nothing pushes notes off the plane.
      if (flat) at[i * 3 + 2] = 0; else if (!at[i * 3 + 2]) at[i * 3 + 2] = (Math.random() - .5) * 40;
    });
    core.links.forEach((e, i) => { links[i * 2] = slotOf.get(core.g.from[e]); links[i * 2 + 1] = slotOf.get(core.g.to[e]); });
    settling = true;
    layout.post({ run: ++run, dims: engine.dims, at, links, alpha, quiet: core.calm }, [at.buffer, links.buffer]);
  }

  /* ----- data and filters ----- */
  function load(g) {
    core.g = g;
    const n = g.nodes.length;
    for (const key of ["size", "light", "sx", "sy", "sr", "sz", "fade"]) core[key] = new Float32Array(n);
    core.pos = new Float32Array(n * 3); core.tgt = new Float32Array(n * 3);
    core.light.fill(1);
    let known = 0;
    g.nodes.forEach((node, i) => {
      const old = places.get(node.id), t = i * 2.39996, y = 1 - 2 * (i + .5) / n, q = Math.sqrt(1 - y * y), R = 22 * Math.cbrt(n) + 20;
      if (old) known++;
      core.pos.set(old || [Math.cos(t) * q * R, y * R, Math.sin(t) * q * R], i * 3);
    });
    core.tgt.set(core.pos);
    hover = pinned = active = -1; besideActive = new Set();
    return known > n * .7 ? .3 : 1;
  }
  const matchesTag = (n) => n.tags.some((t) => [...prefs.tags].some((w) => t === w || t.startsWith(w + "/")));
  function refilter(alpha = .5) {
    const { nodes, from, to, kind } = core.g, on = new Uint8Array(nodes.length), all = !!bench;
    const edgeOk = (e) => all || (kind[e] === "tag" ? prefs.tagNodes : kind[e] === "blockref" ? prefs.blockrefs : true);
    nodes.forEach((n, i) => {
      if (n.tag) return;
      on[i] = all || i === focus && scope === "local" || (!prefs.hidden.has(n.group) && (prefs.orphans || n.links > 0) && (!prefs.tags.size || n.unresolved || n.attachment || matchesTag(n))) ? 1 : 0;
    });
    // Tags, files and uncreated notes only make sense next to a note that is showing.
    const tied = new Set();
    from.forEach((a, e) => { if (edgeOk(e)) { if (on[a] && !nodes[a].tag) tied.add(to[e]); if (on[to[e]] && !nodes[to[e]].tag) tied.add(a); } });
    nodes.forEach((n, i) => { if (all) return; if (n.tag) on[i] = prefs.tagNodes && tied.has(i) ? 1 : 0; else if (on[i] && prefs.tags.size && (n.unresolved || n.attachment)) on[i] = tied.has(i) ? 1 : 0; });
    let links = [];
    from.forEach((a, e) => { if (on[a] && on[to[e]] && edgeOk(e)) links.push(e); });
    beside = neighbours(links);
    if (scope === "local" && focus >= 0) {
      const seen = new Set([focus]); let ring = [focus];
      for (let d = 0; d < prefs.depth; d++) ring = ring.flatMap((n) => [...(beside.get(n) || [])]).filter((n) => !seen.has(n) && seen.add(n));
      links = links.filter((e) => seen.has(from[e]) && seen.has(to[e]));
      beside = neighbours(links);
      on.fill(0); seen.forEach((n) => { on[n] = 1; });
    }
    const before = shownSet;
    core.shown = nodes.map((_, i) => i).filter((i) => on[i]);
    core.links = links;
    shownSet = new Set(core.shown);
    slotOf = new Map(core.shown.map((n, i) => [n, i]));
    for (const n of core.shown) if (!before.has(n)) { core.size[n] = core.calm ? nodes[n].r : 0; core.fade[n] = 0; }
    labelOrder = [...core.shown].sort((a, b) => nodes[b].links - nodes[a].links).slice(0, 500);
    if (!shownSet.has(hover)) hover = -1;
    if (!shownSet.has(pinned)) pinned = -1;
    light();
    engine.setTier(Math.max(governor.tier, core.shown.length > 4000 ? 2 : core.shown.length > LARGE ? 1 : 0));
    engine.setData();
    core.auto = true; core.dirty = true;
    if (core.shown.length) relayout(alpha);
    describe(); showCard();
    core.wake(200);
  }
  function neighbours(links) {
    const out = new Map(), put = (a, b) => out.has(a) ? out.get(a).add(b) : out.set(a, new Set([b]));
    for (const e of links) { put(core.g.from[e], core.g.to[e]); put(core.g.to[e], core.g.from[e]); }
    return out;
  }
  const refresh = (alpha) => { refilter(alpha); drawPanel(); drawDock(); };

  /* ----- highlight, tooltip and picking ----- */
  function light() {
    active = hover >= 0 ? hover : pinned;
    besideActive = new Set(core.beside(active));
  }
  function highlight() { light(); engine.paint(); showCard(); core.dirty = true; core.wake(100); }
  function pick(x, y, slack) {
    let best = -1, score = Infinity;
    for (const n of core.shown) {
      const d = Math.hypot(core.sx[n] - x, core.sy[n] - y) - core.sr[n];
      if (d > slack) continue;
      // Directly under the pointer, the note in front wins. Otherwise the closest one does.
      const s = d <= 0 ? core.sz[n] - 1e6 : d;
      if (s < score) { score = s; best = n; }
    }
    return best;
  }
  const groupName = (k) => k === "root" ? "Top level" : k === "unresolved" ? "Not created yet" : k;
  const isPhone = () => W < 760, overlays = () => W < 1020;
  let cardAt = -1, cardSize = [280, 120];
  function showCard() {
    const n = active, full = n >= 0 && n === pinned && hover < 0;
    card.hidden = n < 0; card.classList.toggle("pinned", full);
    cardAt = n;
    if (n < 0) return;
    const it = core.g.nodes[n];
    const where = it.tag ? `On ${plural(it.links, "note")}` : it.unresolved ? `Not created yet, ${plural(it.links, "link")} to it` : `${groupName(it.group)}, ${plural(it.links, "link")}`;
    const label = it.unresolved ? "Create note" : it.attachment ? "Open file" : it.tag ? "See notes" : "Open note";
    card.innerHTML = `<b>${esc(it.title)}</b><p>${esc(where)}</p>${it.excerpt ? `<p class="text">${esc(it.excerpt)}</p>` : ""}${it.tags?.length ? `<p class="tags">${it.tags.slice(0, 6).map((t) => "#" + esc(t)).join(" ")}</p>` : ""}
      ${full ? `<div><button class="btn primary" data-open>${label}</button>${it.tag || (scope === "local" && n === focus) ? "" : '<button class="btn" data-near>Local graph</button>'}<button class="btn bare" data-close>Close</button></div>` : ""}`;
    card.style.transform = "";
    cardSize = [card.offsetWidth, card.offsetHeight];
  }
  function placeCard() {
    if (cardAt < 0) return;
    if (overlays() && card.classList.contains("pinned")) { card.style.transform = ""; return; }
    const [w, h] = cardSize, x = core.sx[cardAt], y = core.sy[cardAt], r = core.sr[cardAt] + 16;
    const right = W - (panel.hidden || overlays() ? 12 : inset.r), left = isPhone() ? 12 : inset.l;
    const cx = x + r + w < right ? x + r : x - r - w;
    card.style.transform = `translate(${Math.round(clamp(cx, left, Math.max(left, right - w)))}px, ${Math.round(clamp(y - h / 2, 12, H - h - 12))}px)`;
  }
  function open(n) {
    const it = core.g.nodes[n];
    if (it.tag) app.go("#/search?tag=" + enc(it.id.slice(4)));
    else if (it.unresolved) app.createNote({ name: it.id.startsWith("unresolved:^") ? "" : it.title });
    else if (it.attachment) window.open("/api/v1/attachments/" + it.id.replace(/^attachment:(attachments\/)?/, "").split("/").map(enc).join("/"), "_blank", "noopener");
    else app.go(app.noteHref(it.id));
  }
  function pinNode(n, fly = false) {
    pinned = n; hover = -1;
    if (n >= 0 && overlays() && !panel.hidden) togglePanel(false);
    highlight();
    if (n >= 0 && fly) { core.auto = false; engine.flyTo(n, core.calm ? 0 : 1100); core.wake(1300); }
  }

  let down = null;
  const spot = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  stage.addEventListener("pointerdown", (e) => { down = down ? { off: true } : { at: spot(e), id: e.pointerId }; if (e.pointerType === "mouse" && hover >= 0 && engine?.mode === "3d") { hover = -1; highlight(); } });
  stage.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || e.buttons || !engine) return;
    const n = pick(...spot(e), 5);
    stage.classList.toggle("over", n >= 0);
    if (n !== hover) { hover = n; highlight(); }
  });
  stage.addEventListener("pointerup", (e) => {
    const from = down; down = null;
    if (!from || from.off || from.id !== e.pointerId || e.button) return;
    const at = spot(e);
    if (Math.hypot(at[0] - from.at[0], at[1] - from.at[1]) > 6 || !engine) return;
    const touch = e.pointerType !== "mouse", n = pick(...at, touch ? 16 : 5);
    if (n < 0) return pinNode(-1);
    // Touch has no hover, so the first tap previews a note and the second opens it.
    if (touch && n !== pinned) return pinNode(n);
    open(n);
  });
  stage.addEventListener("pointercancel", () => { down = null; });
  stage.addEventListener("pointerleave", () => { if (hover >= 0) { hover = -1; highlight(); } });
  stage.addEventListener("wheel", () => { core.auto = false; core.wake(400); }, { passive: true });
  stage.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (e.metaKey || e.ctrlKey || e.altKey || !engine) return;
    if (step && labelOrder.length) { const i = labelOrder.indexOf(pinned), n = labelOrder.length; pinNode(labelOrder[i < 0 ? (step > 0 ? 0 : n - 1) : (i + step + n) % n], true); }
    else if (e.key === "Enter" && pinned >= 0) open(pinned);
    else if (e.key === "Escape") pinNode(-1);
    else if (e.key === "+" || e.key === "=") { engine.zoom(1.25); core.wake(300); }
    else if (e.key === "-") { engine.zoom(.8); core.wake(300); }
    else return;
    e.preventDefault();
  });

  /* ----- labels: best-connected first, and any that would collide wait ----- */
  const widths = new Map();
  function drawLabels() {
    const ratio = paper.width / W, { nodes } = core.g, { sx, sy, sr, sz, fade } = core;
    pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    pen.clearRect(0, 0, W, H);
    pen.font = `500 12px ${font}`; pen.textAlign = "center"; pen.textBaseline = "top"; pen.lineJoin = "round"; pen.lineWidth = 3.5; pen.strokeStyle = "rgba(10,15,16,.86)";
    const order = active >= 0 ? [active, ...besideActive] : labelOrder, most = active >= 0 ? 60 : isPhone() ? 22 : 48, used = [], next = new Set();
    let near = Infinity, deep = 0;
    for (const n of core.shown) { if (sz[n] < near) near = sz[n]; if (sz[n] > deep) deep = sz[n]; }
    const free = (box) => { for (const u of used) if (box[0] < u[2] && box[2] > u[0] && box[1] < u[3] && box[3] > u[1]) return false; return true; };
    // A label also gives way to a node in front of it, unless there are too many nodes to ask.
    const covers = (box, n) => core.shown.length <= 600 && core.shown.some((o) => o !== n && sz[o] <= sz[n] && sr[o] > 3 && Math.abs(sx[o] - (box[0] + box[2]) / 2) < (box[2] - box[0]) / 2 - 4 + sr[o] * .7 && Math.abs(sy[o] - (box[1] + box[3]) / 2) < 7 + sr[o] * .7);
    for (const n of order) {
      if (used.length >= most) break;
      const x = sx[n], y = below(n);
      if (x < 0 || x > W || y < 0 || y > H || (sr[n] < 2.2 && n !== active)) continue;
      const w = width(n) / 2 + 5, box = [x - w, y - 2, x + w, y + 16];
      if (n !== active && (!free(box) || (active < 0 && covers(box, n)))) continue;
      used.push(box); next.add(n);
    }
    fading = false;
    for (const n of new Set([...shownLabels, ...next])) {
      const to = next.has(n) ? 1 : 0;
      fade[n] += (to - fade[n]) * (core.calm ? 1 : .2);
      if (Math.abs(to - fade[n]) < .03) fade[n] = to; else fading = true;
      if (!fade[n] || !shownSet.has(n)) { shownLabels.delete(n); continue; }
      shownLabels.add(n);
      const it = nodes[n], haze = active >= 0 || deep - near < 1 ? 1 : 1 - .42 * (sz[n] - near) / (deep - near);
      pen.globalAlpha = fade[n] * haze;
      pen.strokeText(short(it), sx[n], below(n));
      pen.fillStyle = it.unresolved ? WARM : n === active ? TEXT : BODY;
      pen.fillText(short(it), sx[n], below(n));
    }
    pen.globalAlpha = 1;
  }
  const below = (n) => core.sy[n] + core.sr[n] + (core.ringed(n) ? 10 : 5);
  const shownLabels = new Set();
  const short = (it) => it.short ??= it.title.length > 28 ? it.title.slice(0, 27).trimEnd() + "…" : it.title;
  const width = (n) => { const t = short(core.g.nodes[n]); if (!widths.has(t)) widths.set(t, pen.measureText(t).width); return widths.get(t); };

  /* ----- frame rate: step quality down only when it helps ----- */
  const governor = { tier: 0, was: 0, locked: false, frames: 0, time: 0, skip: 20 };
  function measured(ms, dt) {
    if (bench?.on) { bench.frames++; bench.ms += ms; }
    if (engine.mode !== "3d" || dt >= 60 && !governor.frames) return;
    if (governor.skip-- > 0) return;
    governor.frames++; governor.time += dt;
    if (governor.frames < 50) return;
    const fps = governor.frames * 1000 / governor.time, tier = engine.tier();
    governor.frames = governor.time = 0;
    if (governor.was && fps < governor.was * 1.08 && fps >= 18) { governor.locked = true; governor.was = 0; engine.setTier(tier - 1); return; }
    governor.was = 0;
    if (fps >= 45 || (governor.locked && fps >= 18)) return;
    if (tier < engine.tiers - 1) { governor.was = fps; governor.tier = tier + 1; governor.skip = 10; engine.setTier(tier + 1); }
    else if (fps < 18 && !bench && store.get("graphMode") !== "3d") { app.toast("3D was running slowly here, so this is the 2D graph"); setTimeout(() => setEngine("2d")); }
  }

  /* ----- controls ----- */
  function drawPanel() {
    const { nodes } = core.g, counts = new Map(), tags = new Map(), sample = new Map();
    if (bench) return;
    for (const n of nodes) { if (n.tag) continue; counts.set(n.group, (counts.get(n.group) || 0) + 1); sample.set(n.group, n); for (const t of n.tags) tags.set(t, (tags.get(t) || 0) + 1); }
    const rank = (k) => k === "unresolved" ? 3 : k === "attachments" ? 2 : k === "templates" ? 1 : 0;
    const groups = [...counts.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)), picks = [...tags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const visible = allTags ? picks : picks.filter(([t], i) => i < 16 || prefs.tags.has(t));
    const row = (key, name) => `<button class="g3-row" role="switch" aria-checked="${prefs[key]}" data-switch="${key}">${name}<i class="sw"></i></button>`;
    const top = $(".g3-scroll")?.scrollTop || 0, held = panel.contains(document.activeElement) ? document.activeElement.dataset : null;
    panel.innerHTML = `<header><h2>Filters</h2><div><button class="btn bare" data-reset${filtered() ? "" : " hidden"}>Reset</button><button class="icon-btn" data-panel aria-label="Close filters">${icon("close")}</button></div></header>
      <div class="g3-scroll"><h3>Groups</h3>${groups.map((k) => `<button class="g3-row" data-group="${esc(k)}" aria-pressed="${!prefs.hidden.has(k)}"><i class="g3-dot s${sample.get(k).shape}" style="--c:${sample.get(k).color}"></i><span>${esc(groupName(k))}</span><small>${counts.get(k)}</small></button>`).join("")}
      <h3>Show</h3>${row("orphans", "Unlinked notes")}${row("tagNodes", "Tags as nodes")}${row("blockrefs", "Block references")}
      ${picks.length ? `<h3>Only notes tagged</h3><div class="tagset pick all">${visible.map(([t, c]) => `<button data-pick="${esc(t)}" aria-pressed="${prefs.tags.has(t)}">#${esc(t)}<small>${c}</small></button>`).join("")}${picks.length > visible.length ? `<button data-all>All ${picks.length} tags</button>` : ""}</div>` : ""}</div>`;
    $(".g3-scroll").scrollTop = top;
    const [key, value] = Object.entries(held || {})[0] || [];
    if (key) $$(`.g3-panel [data-${key}]`).find((b) => b.dataset[key] === value)?.focus({ preventScroll: true });
    $(".g3-toggle").classList.toggle("on", filtered());
  }
  const filtered = () => prefs.tags.size > 0 || !prefs.orphans || prefs.tagNodes || !prefs.blockrefs || prefs.hidden.size !== 2 || !prefs.hidden.has("templates") || !prefs.hidden.has("attachments");
  function reset() { prefs.hidden = new Set(["templates", "attachments"]); prefs.tags.clear(); prefs.orphans = prefs.blockrefs = true; prefs.tagNodes = false; refresh(); }
  function drawDock() {
    $$("[data-scope]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.scope === scope)));
    $$("[data-mode]").forEach((b) => { b.setAttribute("aria-pressed", String(b.dataset.mode === engine?.mode)); if (b.dataset.mode === "3d" && !device().webgl) { b.disabled = true; b.title = "This browser has no WebGL"; } });
    hops.hidden = scope !== "local";
    if (scope === "local" && focus >= 0) {
      const range = hops.querySelector("input");
      hops.querySelector("b").textContent = core.g.nodes[focus]?.title || "";
      hops.querySelector("output").textContent = plural(prefs.depth, "hop");
      range.value = prefs.depth; range.setAttribute("aria-valuetext", plural(prefs.depth, "hop")); range.style.setProperty("--fill", (prefs.depth - 1) / 3 * 100 + "%");
    }
    measure();
  }
  function describe() {
    const { nodes } = core.g, notes = core.shown.filter((n) => !nodes[n].tag && !nodes[n].unresolved && !nodes[n].attachment).length;
    $(".g3-count").textContent = `${plural(notes, "note")}, ${plural(core.links.length, "link")}`;
    $(".g3-note")?.remove();
    if (!core.shown.length) stage.insertAdjacentHTML("afterend", `<div class="g3-note"><h2>Nothing matches these filters</h2><p>Every note is hidden at the moment.</p><button class="btn primary" data-reset>Reset filters</button></div>`);
  }
  function setScope(next, n = -1) {
    if (next === "local") {
      const from = n >= 0 ? n : pinned >= 0 && !core.g.nodes[pinned].tag ? pinned : core.g.ids.get(lastNote) ?? focus;
      focus = from >= 0 ? from : core.g.nodes.reduce((best, it, i) => it.tag || it.links <= (core.g.nodes[best]?.links ?? -1) ? best : i, -1);
    }
    scope = next; pinned = hover = -1;
    // The URL follows, so Back from a note returns to the same local graph.
    history.replaceState(null, "", scope === "local" ? "#/graph?note=" + enc(core.g.nodes[focus].id) : "#/graph");
    if (engine) { refresh(.6); showCard(); }
  }
  async function setEngine(mode) {
    const mine = ++opening;
    if (engine?.mode === mode) return;
    const wait = setTimeout(() => { if (!engine) stage.insertAdjacentHTML("afterend", '<div class="g3-note" role="status"><p>Drawing the graph</p></div>'); }, 200);
    let next;
    try { next = mode === "3d" ? await engine3D(stage, core) : engine2D(stage, core); }
    catch (err) {
      console.error("3D graph:", err);
      if (!dead && mine === opening) app.toast("Couldn’t start 3D, so this is the 2D graph");
      if (mine === opening) next = engine2D(stage, core);
    }
    clearTimeout(wait);
    if (dead || mine !== opening) return next?.destroy();
    $(".g3-note")?.remove();
    const had = !!engine;
    engine?.destroy();
    engine = next;
    Object.assign(governor, { tier: 0, was: 0, locked: false, frames: 0, time: 0, skip: 20 });
    last = performance.now();
    measure(); // sizes first, then data
    refresh(had ? .7 : boot);
  }

  /* search */
  let found = [], at = 0;
  function search() {
    const q = input.value.trim().toLowerCase().replace(/^#/, "");
    const rank = (n) => { const t = n.title.toLowerCase(); return t === q ? 0 : t.startsWith(q) ? 1 : t.split(/[\s/_-]+/).some((w) => w.startsWith(q)) ? 2 : t.includes(q) ? 3 : n.id.toLowerCase().includes(q) ? 4 : 9; };
    found = !q ? [] : core.g.nodes.map((n, i) => [rank(n), i, n]).filter(([r, , n]) => r < 9 && (!n.tag || prefs.tagNodes)).sort((a, b) => a[0] - b[0] || b[2].links - a[2].links || a[2].title.localeCompare(b[2].title)).slice(0, 8);
    at = 0;
    hits.hidden = !q; input.setAttribute("aria-expanded", String(!!q));
    hits.innerHTML = found.map(([, , n], i) => `<li role="option" id="g3-hit-${i}" data-hit="${i}"><i class="g3-dot s${n.shape}" style="--c:${n.color}"></i><b>${esc(n.title)}</b><span>${esc(groupName(n.group))}</span></li>`).join("") || `<li class="none">No note matches “${esc(input.value.trim())}”.</li>`;
    mark();
  }
  function mark() {
    hits.querySelectorAll("[data-hit]").forEach((li, i) => { li.setAttribute("aria-selected", String(i === at)); if (i === at) li.scrollIntoView({ block: "nearest" }); });
    found.length ? input.setAttribute("aria-activedescendant", "g3-hit-" + at) : input.removeAttribute("aria-activedescendant");
  }
  function choose(i) {
    const hit = found[i];
    if (!hit || !engine) return;
    const [, n, it] = hit;
    input.value = it.title; closeSearch(); input.blur();
    if (!shownSet.has(n)) {
      if (scope === "local") return setScope("local", n);
      prefs.hidden.delete(it.group);
      if (prefs.tags.size && !matchesTag(it)) prefs.tags.clear();
      prefs.orphans ||= !it.links;
      refresh(.3);
    }
    pinNode(n, true);
  }
  function closeSearch() { hits.hidden = true; input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant"); }
  input.oninput = search;
  input.onfocus = () => { input.select(); if (input.value) search(); };
  input.onblur = () => setTimeout(closeSearch, 120);
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { if (!found.length) return; at = (at + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length; mark(); }
    else if (e.key === "Enter") choose(at);
    else if (e.key === "Escape") { input.value = ""; closeSearch(); input.blur(); stage.focus(); }
    else return;
    e.preventDefault();
  };
  hits.onpointerdown = (e) => { e.preventDefault(); const li = e.target.closest("[data-hit]"); if (li && e.pointerType === "mouse") choose(+li.dataset.hit); };
  hits.onclick = (e) => { const li = e.target.closest("[data-hit]"); if (li && !hits.hidden) choose(+li.dataset.hit); };

  function togglePanel(on) {
    panel.hidden = !on; $(".g3-toggle").hidden = on && !isPhone();
    $(".g3-toggle").setAttribute("aria-expanded", String(on));
    if (!overlays()) prefs.panel = on;
    measure();
  }
  const closest = (e, s) => e.target.closest(s);
  root.addEventListener("click", (e) => {
    let b;
    if ((b = closest(e, "[data-scope]"))) { if (b.dataset.scope !== scope) setScope(b.dataset.scope); }
    else if ((b = closest(e, "[data-mode]"))) { store.set("graphMode", b.dataset.mode); setEngine(b.dataset.mode); }
    else if (closest(e, "[data-fit]")) { engine?.refit(); core.wake(900); }
    else if (closest(e, ".g3-toggle")) { togglePanel(panel.hidden); if (!panel.hidden) $("[data-panel]").focus(); }
    else if (closest(e, "[data-panel]")) { togglePanel(false); $(".g3-toggle").focus(); }
    else if (closest(e, "[data-reset]")) reset();
    else if ((b = closest(e, "[data-group]"))) { const k = b.dataset.group; prefs.hidden.has(k) ? prefs.hidden.delete(k) : prefs.hidden.add(k); refresh(); }
    else if ((b = closest(e, "[data-switch]"))) { prefs[b.dataset.switch] = !prefs[b.dataset.switch]; refresh(); }
    else if ((b = closest(e, "[data-pick]"))) { const t = b.dataset.pick; prefs.tags.has(t) ? prefs.tags.delete(t) : prefs.tags.add(t); refresh(); }
    else if (closest(e, "[data-all]")) { allTags = true; drawPanel(); }
    else if (closest(e, "[data-open]")) open(pinned);
    else if (closest(e, "[data-near]")) setScope("local", pinned);
    else if (closest(e, "[data-close]")) { pinNode(-1); stage.focus(); }
  });
  panel.onkeydown = (e) => { if (e.key === "Escape") { togglePanel(false); $(".g3-toggle").focus(); } };
  hops.querySelector("input").oninput = (e) => { if (+e.target.value === prefs.depth) return; prefs.depth = +e.target.value; refilter(.5); drawDock(); };

  /* ----- size ----- */
  function measure() {
    const box = root.getBoundingClientRect(), dock = $(".g3-dock").getBoundingClientRect(), find = $(".g3-find").getBoundingClientRect();
    if (!box.width || !box.height) return;
    W = box.width; H = box.height;
    root.style.setProperty("--dock-h", dock.height + "px");
    inset = isPhone() ? { l: 26, t: find.bottom + 34, r: 26, b: H - dock.top + 22 }
      : { l: find.left - 12, t: 64, r: panel.hidden || overlays() ? 24 : panel.offsetWidth + 24, b: H - dock.top + 16 };
    const ratio = Math.min(2, devicePixelRatio || 1);
    if (paper.width !== Math.round(W * ratio) || paper.height !== Math.round(H * ratio)) { paper.width = Math.round(W * ratio); paper.height = Math.round(H * ratio); }
    if (cardAt >= 0) cardSize = [card.offsetWidth, card.offsetHeight];
    engine?.resize(W, H, inset);
    core.wake(200);
  }
  const watch = new ResizeObserver(measure);
  const calmed = () => { core.calm = app.calm.matches; };
  app.calm.addEventListener("change", calmed);
  // The router swaps this node out. An idle graph draws no frames, so it has to be told.
  const gone = new MutationObserver(() => { if (!root.isConnected) destroy(); });
  gone.observe(root.parentNode, { childList: true });
  function remember() { if (!bench) core.shown.forEach((n) => places.set(core.g.nodes[n].id, [...core.tgt.subarray(n * 3, n * 3 + 3)])); }
  function destroy() {
    if (dead) return;
    remember();
    dead = true;
    if (live === self) live = null;
    watch.disconnect(); gone.disconnect(); app.calm.removeEventListener("change", calmed);
    layout.stop(); engine?.destroy(); engine = null;
  }

  /* ----- benchmark ----- */
  async function benchmark(count) {
    for (let i = 0; !engine && i < 400; i++) await new Promise((r) => setTimeout(r, 50));
    if (!engine) throw new Error("The graph did not start");
    if (bench) throw new Error("A benchmark is already running");
    remember();
    const kept = { g: core.g, scope, focus }, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      scope = "global"; focus = -1; bench = { frames: 0, ms: 0, on: false };
      shownSet = new Set(); shownLabels.clear();
      load(synthetic(count, app));
      refilter(1); drawDock();
      await wait(1200); // shaders, first layout and quality steps
      bench.on = true;
      const from = performance.now();
      await wait(2000);
      bench.on = false;
      const seconds = (performance.now() - from) / 1000;
      return { mode: engine.mode, nodeCount: core.shown.length, edgeCount: core.links.length, fps: +(bench.frames / seconds).toFixed(1), renderMs: +(bench.ms / Math.max(1, bench.frames)).toFixed(2) };
    } finally {
      bench = null;
      if (!dead) { shownSet = new Set(); shownLabels.clear(); governor.tier = 0; governor.locked = false; load(kept.g); ({ scope, focus } = kept); refresh(.3); }
    }
  }

  /* ----- go ----- */
  const wanted = new URLSearchParams(route.hash.split("?")[1] || "").get("note");
  const boot = load(graph);
  if (wanted) {
    const n = graph.ids.get(wanted);
    if (n === undefined) app.toast("That note isn’t in the graph");
    else setScope("local", n);
  }
  drawDock();
  togglePanel(innerWidth >= 1180 ? prefs.panel ?? true : false);
  watch.observe(root);
  const saved = store.get("graphMode"), able = device();
  setEngine(able.webgl && saved !== "2d" && (saved === "3d" || !able.slow) ? "3d" : "2d");
  const self = { destroy, benchmark };
  return self;
}

/* ---------- synthetic vault for the benchmark ---------- */
function synthetic(count, app) {
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  count = clamp(Math.round(Number(count)) || 5000, 2, 50000);
  const per = Math.max(4, Math.round(count / 40)), seen = new Set(), edges = [];
  const nodes = Array.from({ length: count }, (_, i) => ({ id: "bench/" + i, title: "Note " + i, group: "cluster " + Math.floor(i / per) % 8, clusterColor: Math.floor(i / per) % 8, tags: [], excerpt: "" }));
  const target = Math.min(count * 2, count * (count - 1) / 2);
  const link = (a, b) => { const k = Math.min(a, b) * count + Math.max(a, b); if (a !== b && !seen.has(k)) { seen.add(k); edges.push({ source: "bench/" + a, target: "bench/" + b, type: "wikilink" }); } };
  // Mostly links inside a cluster, leaning towards its hubs, and a few between clusters.
  for (let tries = 0; edges.length < target && tries < count * 40; tries++) {
    const a = Math.floor(rand() * count), base = Math.floor(a / per) * per;
    link(a, rand() < .9 ? Math.min(count - 1, base + Math.floor(rand() ** 3 * per)) : Math.floor(rand() * count));
  }
  return model({ nodes, edges }, app);
}

// Resolves to { mode, nodeCount, edgeCount, fps, renderMs }. fps counts frames actually rendered over two
// seconds while the layout runs and the camera turns. renderMs is main-thread time per frame.
window.__brainGraphBench = async (nodeCount = 5000) => {
  if (!live) {
    const ready = new Promise((done, fail) => { onLive.push(done); setTimeout(() => fail(new Error("The graph view did not open")), 20000); });
    location.hash = "#/graph";
    await ready;
  }
  await tick();
  return live.benchmark(nodeCount);
};
window.BrainGraph = { view };
})();
