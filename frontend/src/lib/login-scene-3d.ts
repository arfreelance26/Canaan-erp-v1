/**
 * The login page's Port scene in real 3D (three.js): a feeder ship moored at the
 * quay, a portal crane on the quay moving boxes between the ship and the quay
 * (unload, load, unload, load - every 14 s), a yard block, a rubber-tyred gantry
 * crane and a two-way road. Every 14 s a Canaan
 * truck turns off the road into the crane, the crane lifts the gold Canaan
 * container off its stack onto the truck, and the truck drives out behind the
 * crane, round the return lane and back onto the road; other trucks pass by.
 *
 * - Loaded only on the login page, after the sign-in card has drawn
 *   (app/login/page.tsx imports this file dynamically). The page shows its
 *   classic navy brand panel where WebGL isn't available.
 * - Models (both CC BY 4.0, vinish.dev - credited on the page), compressed with
 *   meshopt + webp: public/models/canaan-truck.glb ("Flatbed Truck", 5.9 MB ->
 *   1.2 MB), public/models/canaan-ship.glb ("Large Container Ship", 1.4 MB ->
 *   0.34 MB; its own boxes are swapped for real-size ones) and
 *   public/models/canaan-portal-crane.glb ("Portal Crane", 258 KB -> 86 KB).
 *   The truck is repacked at load so each copy is ~16 draws.
 * - The crane, quay and roads are built from simple parts merged per material.
 *   About 240 draws a frame (shadows included); renders at most at 1.75x pixel
 *   ratio, rests while the tab is hidden, holds still under reduced motion.
 * Fixed colours on purpose: the login page is always light, like an illustration.
 */
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { SCENE_FLOOR, SCENE_FLOOR_NIGHT, type LoginScene } from "@/lib/login-scene";

const SCENE_FLOOR_3D = SCENE_FLOOR;
const LOOP = 14;   // seconds

/* ---------------- materials ---------------- */
type Mats = ReturnType<typeof makeMaterials>;
function makeMaterials() {
  const std = (color: string, roughness = 0.6, metalness = 0.05, extra: THREE.MeshStandardMaterialParameters = {}) =>
    new THREE.MeshStandardMaterial({ color, roughness, metalness, ...extra });
  return {
    yellow: std("#ffc531", 0.5, 0.05),
    yellowDeep: std("#f0a81e", 0.55, 0.05),
    grey: std("#4a515e", 0.55, 0.35),
    greyLight: std("#9aa3b1", 0.45, 0.5),
    steel: std("#2f343d", 0.5, 0.4),
    rubber: std("#1b1e24", 0.92, 0),
    clay: std("#f6f7f9", 0.85, 0),
    clayShade: std("#e3e7ee", 0.85, 0),
    glass: std("#26303d", 0.12, 0.6),
    rope: std("#22262d", 0.6, 0.3),
    orange: std("#ff8a2a", 0.4, 0, { emissive: new THREE.Color("#ff7a1a"), emissiveIntensity: 1.2 }),
    lamp: std("#fff6d8", 0.3, 0, { emissive: new THREE.Color("#fff1c2"), emissiveIntensity: 0.8 }),
    slab: std("#f7f9fc", 0.95, 0),
    navy: std("#3550bf", 0.55, 0.15),
    white: std("#f3f5f8", 0.7, 0.05),
    teal: std("#3e9e8e", 0.55, 0.15),
    red: std("#c84b3e", 0.55, 0.15),
    gold: std("#f3b632", 0.45, 0.15),
  };
}

/* ---------------- geometry builder: many parts → one mesh per material ---------------- */
class Builder {
  private parts = new Map<THREE.Material, THREE.BufferGeometry[]>();
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private add(mat: THREE.Material, g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) {
    this.q.setFromEuler(new THREE.Euler(rx, ry, rz));
    this.m.compose(new THREE.Vector3(x, y, z), this.q, new THREE.Vector3(1, 1, 1));
    g.applyMatrix4(this.m);
    if (!this.parts.has(mat)) this.parts.set(mat, []);
    this.parts.get(mat)!.push(g);
  }
  /** A box of size (sx, sy, sz) centred at (x, y, z). */
  box(mat: THREE.Material, sx: number, sy: number, sz: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) {
    this.add(mat, new THREE.BoxGeometry(sx, sy, sz), x, y, z, rx, ry, rz);
  }
  /** A cylinder of radius r and length len along an axis, centred at (x, y, z). */
  cyl(mat: THREE.Material, r: number, len: number, x: number, y: number, z: number, axis: "x" | "y" | "z" = "y", seg = 16) {
    const rot: [number, number, number] = axis === "x" ? [0, 0, Math.PI / 2] : axis === "z" ? [Math.PI / 2, 0, 0] : [0, 0, 0];
    this.add(mat, new THREE.CylinderGeometry(r, r, len, seg), x, y, z, ...rot);
  }
  /** A beam from point a to point b with a square section. */
  beam(mat: THREE.Material, s: number, a: THREE.Vector3, b: THREE.Vector3) {
    const len = a.distanceTo(b);
    const g = new THREE.BoxGeometry(s, len, s);
    const mid = a.clone().add(b).multiplyScalar(0.5);
    const dir = b.clone().sub(a).normalize();
    this.q.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    this.m.compose(mid, this.q, new THREE.Vector3(1, 1, 1));
    g.applyMatrix4(this.m);
    if (!this.parts.has(mat)) this.parts.set(mat, []);
    this.parts.get(mat)!.push(g);
  }
  build(shadows = true): THREE.Group {
    const group = new THREE.Group();
    for (const [mat, list] of this.parts) {
      const merged = mergeGeometries(list, false);
      list.forEach((g) => g.dispose());
      if (!merged) continue;
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = shadows;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    this.parts.clear();
    return group;
  }
}

/* ---------------- canvas textures: lettering and hazard stripes ---------------- */
function textTexture(text: string, w: number, h: number, color: string, weight = 700, spacing = 0.12) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d")!;
  g.fillStyle = color;
  g.font = `${weight} ${Math.round(h * 0.62)}px Inter, "Segoe UI", system-ui, sans-serif`;
  g.textBaseline = "middle";
  g.textAlign = "center";
  if ("letterSpacing" in g) (g as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${Math.round(h * spacing)}px`;
  g.fillText(text, w / 2, h / 2 + h * 0.04);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}
function hazardTexture() {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 64;
  const g = c.getContext("2d")!;
  g.fillStyle = "#f2b124"; g.fillRect(0, 0, 256, 64);
  g.fillStyle = "#1f2430";
  for (let x = -64; x < 256; x += 48) { g.beginPath(); g.moveTo(x, 64); g.lineTo(x + 24, 64); g.lineTo(x + 88, 0); g.lineTo(x + 64, 0); g.closePath(); g.fill(); }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
function decal(tex: THREE.Texture, w: number, h: number) {
  const mat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.7, polygonOffset: true, polygonOffsetFactor: -2 });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  mesh.receiveShadow = true;
  return mesh;
}

/* ---------------- night: small warm lights ---------------- */
/** The lamps' colour at night: a dim, soothing warm white. */
const WARM = "#ffbe78";
/** A soft round glow - white in the middle, fading out - for light halos and pools on the ground. */
function glowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, "rgba(255,255,255,1)"); r.addColorStop(0.1, "rgba(255,255,255,0.8)");
  r.addColorStop(0.32, "rgba(255,255,255,0.25)"); r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
/** A headlight's beam on the road: bright at the near (top) edge, spreading and fading ahead. */
function beamTexture() {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 256;
  const g = c.getContext("2d")!;
  g.translate(64, 0); g.scale(1, 2);
  const r = g.createRadialGradient(0, 0, 0, 0, 0, 128);
  r.addColorStop(0, "rgba(255,255,255,0.95)"); r.addColorStop(0.45, "rgba(255,255,255,0.3)"); r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r; g.fillRect(-64, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
/** Halos round little lamps: one draw for a whole set; sized in metres (made pixels when the view is fitted). */
type Glow = { mat: THREE.PointsMaterial; metres: number };
function glowPoints(tex: THREE.Texture, glows: Glow[], pts: THREE.Vector3[], color: string, metres: number, opacity = 1) {
  const mat = new THREE.PointsMaterial({
    map: tex, color, size: 1, sizeAttenuation: false, transparent: true, opacity,
    depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
  });
  glows.push({ mat, metres });
  const p = new THREE.Points(new THREE.BufferGeometry().setFromPoints(pts), mat);
  p.frustumCulled = false;
  p.renderOrder = 2;
  return p;
}
/** Light falling on a surface: an additive, see-through material for pools and beams. */
const lightOn = (tex: THREE.Texture, color: string, opacity: number) =>
  new THREE.MeshBasicMaterial({ map: tex, color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });

/* ---------------- the yard ---------------- */
const CW = 2.44, CH = 2.59, CL = 6.06;   // a 20 ft container: width (x), height, length (z)
/** A corrugated 20 ft container whose base centre is at (x, y, z). */
function container(b: Builder, M: Mats, body: THREE.Material, x: number, y: number, z: number) {
  b.box(body, CW, CH, CL, x, y + CH / 2, z);
  for (let zz = -CL / 2 + 0.25; zz < CL / 2 - 0.2; zz += 0.28) {           // side corrugation
    b.box(body, 0.06, CH - 0.3, 0.1, x + CW / 2 + 0.02, y + CH / 2, z + zz);
    b.box(body, 0.06, CH - 0.3, 0.1, x - CW / 2 - 0.02, y + CH / 2, z + zz);
  }
  for (let xx = -CW / 2 + 0.25; xx < CW / 2 - 0.2; xx += 0.3) b.box(body, 0.1, 0.04, CL - 0.3, x + xx, y + CH + 0.02, z);   // roof ribs
  for (const xx of [-0.75, -0.35, 0.35, 0.75]) b.cyl(M.greyLight, 0.035, CH - 0.3, x + xx, y + CH / 2, z + CL / 2 + 0.06, "y", 8);   // door bars
  b.box(M.steel, 0.04, CH - 0.2, 0.06, x, y + CH / 2, z + CL / 2 + 0.03);   // door seam
  for (const sx of [-1, 1]) for (const sy of [0, 1]) for (const sz of [-1, 1]) {
    b.box(M.steel, 0.2, 0.15, 0.2, x + sx * (CW / 2 - 0.08), y + (sy ? CH - 0.075 : 0.075), z + sz * (CL / 2 - 0.08));   // corner castings
  }
  b.box(M.steel, CW + 0.04, 0.12, 0.12, x, y + 0.06, z - CL / 2 + 0.05);
  b.box(M.steel, CW + 0.04, 0.12, 0.12, x, y + 0.06, z + CL / 2 - 0.05);
}

/* ---------------- the RTG crane ---------------- */
const LEG_X = 7, LEG_Z = 5.5, GIRDER_TOP = 16.9;
/** The truck lane runs under the left half of the crane (nothing stands between it and the camera); the stack under the right. */
const TRUCK_X = -3.6, STACK_X = 3.4;
function crane(M: Mats) {
  const b = new Builder();
  for (const px of [-LEG_X, LEG_X]) {
    // bogies: frame, equaliser, two big tyres with hubs
    for (const pz of [-LEG_Z, LEG_Z]) {
      b.box(M.grey, 1.0, 0.55, 2.6, px, 0.95, pz);
      b.box(M.grey, 1.2, 0.3, 2.9, px, 1.35, pz);
      for (const dz of [-0.7, 0.7]) {
        b.cyl(M.rubber, 0.62, 0.55, px, 0.62, pz + dz, "x", 28);
        b.cyl(M.greyLight, 0.34, 0.58, px, 0.62, pz + dz, "x", 20);
        b.cyl(M.grey, 0.12, 0.62, px, 0.62, pz + dz, "x", 12);
      }
    }
    b.box(M.yellow, 1.1, 0.8, 14.2, px, 1.9, 0);                        // sill beam
    b.box(M.yellowDeep, 1.14, 0.12, 14.24, px, 1.5, 0);
    for (const pz of [-LEG_Z, LEG_Z]) {
      b.box(M.yellow, 1.4, 0.25, 1.4, px, 2.42, pz);                    // base plate
      b.box(M.yellow, 0.85, GIRDER_TOP - 1.3 - 2.5, 0.85, px, 2.5 + (GIRDER_TOP - 3.8) / 2, pz);   // leg
      for (let y = 4; y < 15; y += 1.6) b.box(M.yellowDeep, 0.88, 0.06, 0.88, px, y, pz);   // weld seams
    }
    b.box(M.yellow, 0.6, 0.6, LEG_Z * 2 - 0.85, px, 8.6, 0);             // mid brace
    b.beam(M.yellow, 0.32, new THREE.Vector3(px, 8.9, -LEG_Z + 0.4), new THREE.Vector3(px, 13.6, -1.2));   // portal diagonals
    b.beam(M.yellow, 0.32, new THREE.Vector3(px, 8.9, LEG_Z - 0.4), new THREE.Vector3(px, 13.6, 1.2));
    b.box(M.yellow, 1.25, 1.45, LEG_Z * 2 + 1.3, px, GIRDER_TOP - 0.72, 0);   // portal head
    const inward = px < 0 ? 1 : -1;
    for (const pz of [-LEG_Z, LEG_Z]) {                                  // knee braces under the girders
      b.beam(M.yellow, 0.3, new THREE.Vector3(px + inward * 0.4, 12.6, pz), new THREE.Vector3(px + inward * 2.6, GIRDER_TOP - 1.4, pz));
    }
  }
  // girders along x, rails, stiffeners
  for (const pz of [-LEG_Z, LEG_Z]) {
    b.box(M.yellow, LEG_X * 2 + 1.2, 1.3, 0.95, 0, GIRDER_TOP - 0.65, pz);
    b.box(M.steel, LEG_X * 2 + 1.2, 0.12, 0.14, 0, GIRDER_TOP + 0.06, pz);
    for (let x = -LEG_X + 0.8; x < LEG_X; x += 0.9) {
      b.box(M.yellowDeep, 0.06, 1.2, 0.04, x, GIRDER_TOP - 0.65, pz + 0.49);
      b.box(M.yellowDeep, 0.06, 1.2, 0.04, x, GIRDER_TOP - 0.65, pz - 0.49);
    }
  }
  // handrail along the front girder's outer edge
  const hz = LEG_Z + 0.42;
  for (let x = -LEG_X; x <= LEG_X + 0.01; x += 1.1) b.cyl(M.yellowDeep, 0.03, 0.95, x, GIRDER_TOP + 0.47, hz, "y", 6);
  b.cyl(M.yellowDeep, 0.03, LEG_X * 2, 0, GIRDER_TOP + 0.93, hz, "x", 6);
  b.cyl(M.yellowDeep, 0.025, LEG_X * 2, 0, GIRDER_TOP + 0.5, hz, "x", 6);
  // floodlights under the front girder
  for (const x of [-4, 0, 4]) { b.box(M.grey, 0.55, 0.4, 0.45, x, GIRDER_TOP - 1.5, LEG_Z + 0.2); b.box(M.lamp, 0.45, 0.06, 0.35, x, GIRDER_TOP - 1.72, LEG_Z + 0.2); }
  // caged ladder up the left front leg (outer face)
  const lx = -LEG_X, lz = LEG_Z + 0.55;
  b.cyl(M.grey, 0.03, 12.6, lx - 0.22, 8.9, lz, "y", 6);
  b.cyl(M.grey, 0.03, 12.6, lx + 0.22, 8.9, lz, "y", 6);
  for (let y = 2.9; y < 15.2; y += 0.3) b.cyl(M.grey, 0.02, 0.44, lx, y, lz, "x", 5);
  for (let y = 5; y < 15.2; y += 1.0) {
    b.cyl(M.grey, 0.02, 0.7, lx, y, lz + 0.7, "x", 5);
    b.cyl(M.grey, 0.02, 0.7, lx - 0.35, y, lz + 0.35, "z", 5);
    b.cyl(M.grey, 0.02, 0.7, lx + 0.35, y, lz + 0.35, "z", 5);
  }
  for (const dx of [-0.35, 0.35]) b.cyl(M.grey, 0.02, 10.2, lx + dx, 10.1, lz + 0.7, "y", 5);
  // zig-zag staircase outside the right portal, at the back (it would hide the stack in front)
  const sx = LEG_X + 1.35, flights: [number, number, number, number][] = [[-6.2, -2.0, 0, 3.6], [-2.0, -6.2, 3.6, 7.2], [-6.2, -2.0, 7.2, 10.8], [-2.0, -6.2, 10.8, 14.4]];
  for (const [za, zb, ya, yb] of flights) {
    for (const ox of [-0.42, 0.42]) b.beam(M.yellow, 0.1, new THREE.Vector3(sx + ox, ya, za), new THREE.Vector3(sx + ox, yb, zb));   // stringers
    const n = 14;
    for (let i = 1; i < n; i++) {
      const t = i / n;
      b.box(M.yellowDeep, 0.8, 0.05, 0.24, sx, ya + (yb - ya) * t, za + (zb - za) * t);     // treads
    }
    b.beam(M.yellowDeep, 0.05, new THREE.Vector3(sx + 0.45, ya + 1, za), new THREE.Vector3(sx + 0.45, yb + 1, zb));   // handrail
    for (const t of [0, 0.5, 1]) b.cyl(M.yellowDeep, 0.025, 1, sx + 0.45, ya + (yb - ya) * t + 0.5, za + (zb - za) * t, "y", 5);
  }
  for (const [z, y] of [[-1.6, 3.6], [-6.6, 7.2], [-1.6, 10.8], [-6.6, 14.4]]) {                 // landings
    b.box(M.yellow, 1.0, 0.12, 0.9, sx, y, z);
    b.cyl(M.yellowDeep, 0.025, 0.9, sx + 0.48, y + 1, z, "z", 5);
  }
  b.box(M.yellow, 0.9, 0.12, 1.6, sx - 0.5, GIRDER_TOP - 1.7, -LEG_Z - 0.4);
  // diesel power pack on the left, with louvres and an exhaust stack
  const gx = -LEG_X - 1.9;
  b.box(M.clay, 2.0, 1.9, 3.2, gx, 1.55, 0.8);
  b.box(M.grey, 2.1, 0.12, 3.3, gx, 2.56, 0.8);
  for (let y = 1.0; y < 2.3; y += 0.16) { b.box(M.clayShade, 0.04, 0.06, 2.4, gx + 1.02, y, 0.8); b.box(M.clayShade, 1.4, 0.06, 0.04, gx, y, 2.42); }
  b.cyl(M.grey, 0.14, 1.4, gx - 0.4, 3.3, 0.2, "y", 12);
  b.cyl(M.steel, 0.18, 0.15, gx - 0.4, 4.0, 0.2, "y", 12);
  b.box(M.grey, 0.3, 0.9, 0.3, gx + 0.5, 3.0, 2.2);                     // fuel filler / cabinet
  return b.build();
}

/** The trolley (centred on x = 0), its operator cab and its beacon. */
function trolley(M: Mats) {
  const b = new Builder();
  const y0 = GIRDER_TOP + 0.3;
  for (const pz of [-LEG_Z, LEG_Z]) for (const dx of [-1.0, 1.0]) b.cyl(M.grey, 0.22, 0.25, dx, GIRDER_TOP + 0.3, pz, "z", 14);   // rail wheels
  b.box(M.yellow, 2.8, 0.45, LEG_Z * 2 + 0.6, 0, y0 + 0.2, 0);          // frame
  b.box(M.clay, 2.2, 1.35, 4.2, 0, y0 + 1.1, -0.6);                      // machinery house
  b.box(M.grey, 2.3, 0.1, 4.3, 0, y0 + 1.82, -0.6);
  for (let y = y0 + 0.65; y < y0 + 1.6; y += 0.13) { b.box(M.clayShade, 0.04, 0.05, 3.4, 1.12, y, -0.6); b.box(M.clayShade, 1.6, 0.05, 0.04, 0, y, 1.52); }
  for (const z of [2.3, 3.6]) { b.cyl(M.grey, 0.38, 2.0, 0, y0 + 0.82, z, "x", 20); b.cyl(M.steel, 0.4, 0.08, 0.95, y0 + 0.82, z, "x", 20); b.cyl(M.steel, 0.4, 0.08, -0.95, y0 + 0.82, z, "x", 20); }   // hoist drums
  b.box(M.grey, 0.9, 0.7, 0.9, 0.6, y0 + 0.75, -4.0);                    // motor
  for (const x of [-1.38, 1.38]) for (let z = -LEG_Z; z <= LEG_Z; z += 1.1) b.cyl(M.yellowDeep, 0.025, 0.8, x, y0 + 0.8, z, "y", 5);
  for (const x of [-1.38, 1.38]) b.cyl(M.yellowDeep, 0.025, LEG_Z * 2, x, y0 + 1.2, 0, "z", 5);
  // operator cab hung outside the front girder
  b.box(M.grey, 0.9, 0.25, 1.6, 0.4, y0 + 0.05, LEG_Z + 1.0);
  b.box(M.grey, 0.35, 1.5, 0.35, 0.4, y0 - 0.75, LEG_Z + 1.55);
  b.box(M.clay, 1.9, 1.75, 1.6, 0.4, y0 - 2.3, LEG_Z + 1.65);
  b.box(M.grey, 2.0, 0.1, 1.7, 0.4, y0 - 1.38, LEG_Z + 1.65);
  b.box(M.glass, 1.6, 1.0, 0.02, 0.4, y0 - 2.15, LEG_Z + 2.46);
  b.box(M.glass, 0.02, 1.0, 1.25, 1.36, y0 - 2.15, LEG_Z + 1.65);
  b.box(M.glass, 1.4, 0.02, 1.2, 0.4, y0 - 3.18, LEG_Z + 1.75);         // floor window
  const g = b.build();
  const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.3, 14), M.orange);
  beacon.position.set(0.5, y0 + 2.0, -1.2);
  g.add(beacon);
  return g;
}

/** The spreader; its origin is its underside (it sits on a container's roof). */
function spreader(M: Mats) {
  const b = new Builder();
  b.box(M.yellow, 0.5, 0.35, CL - 0.3, 0, 0.18, 0);                     // telescopic beam
  for (const z of [-(CL / 2 - 0.15), CL / 2 - 0.15]) b.box(M.yellow, CW, 0.32, 0.3, 0, 0.16, z);   // end beams
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) b.box(M.steel, 0.25, 0.3, 0.25, sx * (CW / 2 - 0.12), 0.1, sz * (CL / 2 - 0.12));   // twistlocks
  b.box(M.grey, 1.0, 0.65, 1.4, 0, 0.68, 0);                             // headblock
  for (const z of [-0.45, 0.45]) b.cyl(M.greyLight, 0.28, 0.12, 0.52, 0.85, z, "x", 18);   // sheaves
  b.box(M.yellowDeep, 0.3, 0.12, 0.3, 0, 1.06, 0);
  return b.build();
}
const ROPE_POINTS: [number, number][] = [[-0.3, -0.45], [0.3, -0.45], [-0.3, 0.45], [0.3, 0.45]];
const HEADBLOCK_TOP = 1.0, ROPE_TOP = GIRDER_TOP + 0.3;

/* ---------------- the layout ---------------- */
/** The land ends at QUAY_Z; the wall's face (and the water's edge) is at WALL_Z. */
const QUAY_Z = -26, WALL_Z = QUAY_Z - 0.3, WATER_Y = -1.15;
/** The back stacks, between the crane and the quay. */
const BACK_Z = -16.5;
/**
 * The trucks' roads: a two-way road in front of the crane (lanes along x), a lane
 * through the crane (along z, at TRUCK_X), an apron road behind it and a return lane
 * on its left, back out to the road. Traffic keeps to the lane nearer the crane going
 * left (-x) and the far lane going right (+x).
 */
const ROAD_Z = 13.6, LANE_W = 3.7;
const LANE_IN = ROAD_Z - LANE_W / 2, LANE_OUT = ROAD_Z + LANE_W / 2;
const APRON_Z = -9.6, RET_X = -13.2;
/** Where the camera looks from (towards the camera); the water's shading uses it. */
const VIEW_DIR = new THREE.Vector3(1, 0.78, 1).normalize();

/* ---------------- the ship ---------------- */
const SHIP_URL = "/models/canaan-ship.glb";
/** The ship is modelled at full size (200 m); shown as a 66 m feeder, so real-size boxes stand four across its deck. */
const SHIP_S = 0.33, SHIP_LEN = 200 * SHIP_S, SHIP_BEAM = 32.4 * SHIP_S, SHIP_WATERLINE = 10.8;
const SHIP_X = -38, SHIP_Z = WALL_Z - 1.4 - SHIP_BEAM / 2;

/**
 * The water surface: one flat plane, all the motion is in its shader - a blue
 * body (lighter by the wall), a swell shaded by its slope, wave
 * crests as faint, soft, curving light streaks in two sets that drift and bend,
 * a crisp foam edge at the quay wall with lines lapping
 * outward, the same round the ship's hull (and the hull's shade on the water),
 * and a little haze far out.
 */
function waterMaterial() {
  const c = (hex: string) => new THREE.Color(hex);
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uDeep: { value: c("#2c66a6") },
      uMid: { value: c("#5f9fd8") },
      uCrest: { value: c("#d6e8f8") },
      uSky: { value: c("#e8f1fb") },
      uFoam: { value: c("#ffffff") },
      uViewDir: { value: VIEW_DIR.clone() },
      uQuayZ: { value: WALL_Z },
      uShip: { value: new THREE.Vector4(SHIP_X, SHIP_Z, SHIP_LEN / 2, SHIP_BEAM / 2) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime, uQuayZ;
      uniform vec3 uDeep, uMid, uCrest, uSky, uFoam, uViewDir;
      uniform vec4 uShip;
      varying vec3 vWorld;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
      }
      /** The swell: a few long waves plus soft noise - only its slope is used, for shading. */
      float swell(vec2 p, float t) {
        return 0.30 * sin(dot(p, vec2(0.28, 0.96)) * 0.55 + t * 0.9)
             + 0.18 * sin(dot(p, vec2(-0.6, 0.8)) * 0.95 + t * 1.25)
             + 0.10 * sin(dot(p, vec2(0.95, 0.31)) * 1.8 + t * 1.7)
             + 0.25 * noise(p * 0.35 + vec2(t * 0.06, -t * 0.09));
      }
      /**
       * Wave crests: lines along the tops of a train of waves travelling along dir
       * (k = waves per metre in radians). The train is warped by slow noise so its
       * crests curve and wander, and a second noise breaks them into pieces of
       * different lengths that grow and fade - no two alike, no grid.
       */
      float crests(vec2 p, float t, vec2 dir, float k, float spd, float seed) {
        vec2 w = p + 2.4 * vec2(noise(p * 0.11 + seed + vec2(t * 0.03, 0.0)), noise(p * 0.11 + seed + 5.2 - vec2(0.0, t * 0.03)));
        float ph = dot(w, dir) * k - t * spd + 1.8 * noise(w * 0.25 + seed);
        float c = sin(ph);
        float line = smoothstep(0.78, 1.0, c);                         // soft-edged, fading to nothing
        float pieces = smoothstep(0.6, 0.82, noise(w * 0.3 + vec2(t * 0.05, seed)));
        return line * pieces;
      }
      /** A crisp line of width w at distance r, anti-aliased. */
      float ring(float d, float r, float w) { return 1.0 - smoothstep(0.0, fwidth(d) * 1.3, abs(d - r) - w); }
      /** Foam along an edge at distance d: a wavy band hugging it and two lines lapping outward. */
      float edgeFoam(float d, float along, float t, float seed) {
        float edge = 0.32 + 0.14 * sin(along * 1.1 + t * 1.3 + seed) + 0.08 * sin(along * 2.7 - t * 0.9);
        float f = 1.0 - smoothstep(edge - 0.02, edge + 0.02 + fwidth(d), d);
        for (int k = 0; k < 2; k++) {
          float cyc = fract(t * 0.2 + float(k) * 0.5 + seed * 0.13);
          float wob = 0.12 * sin(along * 0.8 + t * 0.7 + float(k) * 2.0 + seed);
          f = max(f, ring(d, edge + 0.25 + cyc * 2.0 + wob, 0.045 * (1.0 - cyc)) * (1.0 - cyc) * 0.85);
        }
        return f;
      }
      void main() {
        vec2 p = vWorld.xz;
        float t = uTime;
        float dist = uQuayZ - p.y;                                   // metres out from the quay wall
        // the ship's hull seen from above: full beam amidships, a pointed bow (+x), a rounded stern
        vec2 q = p - uShip.xy;
        float halfW = uShip.w * pow(clamp((uShip.z - q.x) / (uShip.z * 0.3), 0.0, 1.0), 0.55)
                    * sqrt(clamp((uShip.z + q.x) / (uShip.w * 0.6), 0.0, 1.0));
        float sd = max(abs(q.x) - uShip.z, abs(q.y) - halfW);
        // body: lighter by the wall, deeper out in the basin, with a slow broad variation
        vec3 col = mix(uMid, uDeep, smoothstep(0.0, 30.0, dist));
        col *= 0.96 + 0.08 * noise(p * 0.06 + vec2(t * 0.01, 0.0));
        // the swell, shaded by its slope: faces tilted towards us brighter, away darker
        float e = 0.15, h = swell(p, t);
        vec2 g = vec2(swell(p + vec2(e, 0.0), t) - h, swell(p + vec2(0.0, e), t) - h) / e;
        col *= 1.0 + clamp((g.x + g.y) * -0.35, -0.12, 0.12);
        vec3 N = normalize(vec3(-g.x * 0.3, 1.0, -g.y * 0.3));
        col = mix(col, uSky, pow(1.0 - max(dot(N, normalize(uViewDir)), 0.0), 3.0) * 0.35);
        // the hull's shade on the water, and the quay wall's
        col *= mix(0.74, 1.0, smoothstep(0.0, 3.5, sd));
        col *= mix(0.86, 1.0, smoothstep(0.0, 1.6, dist));
        // wave crests: a main set rolling in towards the quay, a finer cross set (calmer in the hull's lee)
        float calm = smoothstep(0.5, 4.0, sd) * smoothstep(0.3, 2.0, dist);
        col = mix(col, uCrest, crests(p, t, normalize(vec2(0.62, 0.78)), 1.1, 0.9, 0.0) * 0.22 * calm);
        col = mix(col, uCrest, crests(p + 9.1, t, normalize(vec2(0.92, 0.38)), 2.0, 1.3, 23.0) * 0.1 * calm);
        // foam at the quay wall and round the hull
        float foam = max(edgeFoam(dist, p.x, t, 0.0), edgeFoam(sd, p.x + p.y, t, 3.0) * step(0.0, sd));
        col = mix(col, uFoam, foam);
        // a little haze far out
        col = mix(col, uSky, smoothstep(25.0, 80.0, dist) * 0.35);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
}
/** The quay edge as seen from the land: concrete capping over the wall, bollards, ladder rails, the safety line. (The wall's face looks out to sea, away from the camera.) */
function quay(M: Mats) {
  const b = new Builder();
  const concrete = new THREE.MeshStandardMaterial({ color: "#dfe4eb", roughness: 0.95 });
  b.box(M.slab, 200, 0.6, 1.1, -20, -0.28, WALL_Z + 0.4);                // capping beam (its lip overhangs the wall)
  b.box(concrete, 200, 3.2, 0.8, -20, -2.2, WALL_Z + 0.4);               // wall
  b.box(M.yellow, 200, 0.03, 0.16, -20, 0.035, WALL_Z + 0.1);            // safety line on the edge
  for (const x of BOLLARDS) {                                            // mooring bollards
    b.cyl(M.steel, 0.2, 0.42, x, 0.23, WALL_Z + 0.55, "y", 16);
    b.cyl(M.steel, 0.3, 0.1, x, 0.48, WALL_Z + 0.55, "y", 16);
    b.cyl(M.steel, 0.32, 0.06, x, 0.05, WALL_Z + 0.55, "y", 16);
  }
  for (let x = -81; x <= 60; x += 24) {                                  // steel ladders down to the water
    for (const dx of [-0.25, 0.25]) b.box(M.grey, 0.06, 1.2, 0.06, x + dx, -0.3, WALL_Z - 0.08);
    for (const dx of [-0.25, 0.25]) b.box(M.grey, 0.06, 0.06, 0.6, x + dx, 0.32, WALL_Z + 0.2);   // grab rails over the edge
  }
  return b.build();
}
const BOLLARDS = Array.from({ length: 14 }, (_, i) => -93 + i * 12);
/** Mooring lines from the ship's deck edge (by x along the ship) to bollards. */
/** Mooring lines: from points along the ship (x) to the bollard a little ahead of (bow lines) or behind (stern lines) each. */
const nearestBollard = (x: number) => BOLLARDS.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));
const MOORING: [number, number][] = [
  [SHIP_X + SHIP_LEN / 2 - 6, nearestBollard(SHIP_X + SHIP_LEN / 2 - 2)], [SHIP_X + SHIP_LEN / 2 - 14, nearestBollard(SHIP_X + SHIP_LEN / 2 - 24)],
  [SHIP_X - SHIP_LEN / 2 + 14, nearestBollard(SHIP_X - SHIP_LEN / 2 + 24)], [SHIP_X - SHIP_LEN / 2 + 6, nearestBollard(SHIP_X - SHIP_LEN / 2 + 2)],
];

/** A painted arrow on the road, pointing along the texture's +y. */
function arrowTexture() {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 256;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.beginPath();
  g.moveTo(64, 8); g.lineTo(120, 92); g.lineTo(80, 92); g.lineTo(80, 248); g.lineTo(48, 248); g.lineTo(48, 92); g.lineTo(8, 92);
  g.closePath(); g.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
/** The roads: asphalt with edge lines and a dashed centre, the lanes through and round the crane, kerbs and street lamps. */
function roads(M: Mats) {
  const b = new Builder();
  const asphalt = new THREE.MeshStandardMaterial({ color: "#9aa3b1", roughness: 0.95 });
  const paint = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.6 });
  const kerb = new THREE.MeshStandardMaterial({ color: "#d3d9e2", roughness: 0.9 });
  const lamp = new THREE.MeshStandardMaterial({ color: "#fff3c8", emissive: new THREE.Color("#fff0b8"), emissiveIntensity: 0.9 });
  const W = LANE_W * 2, x0 = -110, x1 = 110;
  b.box(asphalt, x1 - x0, 0.03, W, 0, 0.015, ROAD_Z);
  // edge lines (the crane side is broken where the lanes join), dashed centre
  b.box(paint, x1 - x0, 0.012, 0.16, 0, 0.034, ROAD_Z + W / 2 - 0.25);
  for (const [a, c] of [[x0, RET_X - 6.5], [RET_X + 2.3, TRUCK_X - 2.3], [TRUCK_X + 6.5, x1]] as [number, number][]) {
    b.box(paint, c - a, 0.012, 0.16, (a + c) / 2, 0.034, ROAD_Z - W / 2 + 0.25);
  }
  for (let x = x0; x < x1; x += 6) b.box(M.yellow, 3, 0.012, 0.16, x, 0.034, ROAD_Z);
  // kerb along the far side
  b.box(kerb, x1 - x0, 0.16, 0.3, 0, 0.08, ROAD_Z + W / 2 + 0.15);
  // the lanes off the road: into the crane, the apron behind it, the way back out
  const slab = (cx: number, cz: number, sx: number, sz: number) => b.box(asphalt, sx, 0.03, sz, cx, 0.016, cz);
  slab(TRUCK_X, (ROAD_Z - W / 2 + APRON_Z - 2) / 2, 4.2, ROAD_Z - W / 2 - APRON_Z + 2);
  slab((TRUCK_X + RET_X) / 2, APRON_Z, TRUCK_X - RET_X + 4.2, 4.2);
  slab(RET_X, (ROAD_Z - W / 2 + APRON_Z - 2) / 2, 4.2, ROAD_Z - W / 2 - APRON_Z + 2);
  const dashes = (fixed: number, from: number, to: number, alongX: boolean) => {
    for (let v = from; v < to; v += 3) {
      if (alongX) b.box(M.yellow, 1.5, 0.012, 0.14, v, 0.034, fixed);
      else b.box(M.yellow, 0.14, 0.012, 1.5, fixed, 0.034, v);
    }
  };
  for (const dx of [-2, 2]) { dashes(TRUCK_X + dx, APRON_Z + 2.5, ROAD_Z - W / 2, false); dashes(RET_X + dx, APRON_Z + 2.5, ROAD_Z - W / 2, false); }
  dashes(APRON_Z - 2, RET_X + 0.5, TRUCK_X + 0.5, true);
  dashes(APRON_Z + 2, RET_X + 2.5, TRUCK_X - 2, true);
  b.box(paint, 4, 0.012, 0.3, TRUCK_X, 0.035, 4.2);                       // stop line under the crane
  // street lamps on the far side
  for (let x = -60; x <= 60; x += 20) {
    const z = ROAD_Z + W / 2 + 1.1;
    b.cyl(M.grey, 0.09, 6.4, x, 3.2, z, "y", 10);
    b.cyl(M.grey, 0.18, 0.3, x, 0.15, z, "y", 12);
    b.beam(M.grey, 0.08, new THREE.Vector3(x, 6.3, z), new THREE.Vector3(x, 6.6, z - 1.6));
    b.box(M.grey, 0.5, 0.16, 0.9, x, 6.6, z - 1.8);
    b.box(lamp, 0.4, 0.04, 0.7, x, 6.5, z - 1.8);
  }
  const g = b.build();
  const arrows = arrowTexture();
  for (const [x, z, rot] of [[TRUCK_X, 7.2, 0], [RET_X, 6.2, Math.PI]] as [number, number, number][]) {
    const a = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 2.2), new THREE.MeshStandardMaterial({ map: arrows, transparent: true, roughness: 0.6, depthWrite: false }));
    a.rotation.set(-Math.PI / 2, 0, rot);
    a.position.set(x, 0.04, z);
    g.add(a);
  }
  return g;
}

/* ---------------- the quay crane (portal crane) ---------------- */
const PORTAL_URL = "/models/canaan-portal-crane.glb";
/**
 * "Portal Crane" by vinish.dev, shown at 3/4 size (about 23 m to the jib top),
 * on rails along the quay. Its parts move: the superstructure slews, the jib
 * luffs (its tip is 24 m out from a hinge 1.8 m ahead of the slewing axis, at
 * 50 degrees as modelled), and its hook is replaced by ropes and a spreader.
 */
const PC_S = 0.75, PC_X = -34, PC_Z = QUAY_Z + 0.6 + 6 * PC_S;
const JIB_HINGE_Y = 10.6 + 0.9, JIB_HINGE_Z = 1.8, JIB_LEN = Math.hypot(18.385, 15.427), JIB_E0 = Math.atan2(18.385, 15.427);
/** The jib's elevation for a tip reach r (metres from the slewing axis, in the scene). */
const jibElevation = (r: number) => Math.acos(Math.min(0.96, Math.max(0.2, (r / PC_S - JIB_HINGE_Z) / JIB_LEN)));
/** Where the quay crane sets boxes down on the quay: two landing spots either side of it, between its rails. */
const PAD_A = new THREE.Vector3(PC_X - 8.5, 0, PC_Z), PAD_B = new THREE.Vector3(PC_X + 8.5, 0, PC_Z);
/**
 * The quay crane's loop, one move per 14 s: unload box A from the ship, load box B
 * onto the ship, unload B, load A - so every box goes back where it came from and
 * the loop never jumps. ("S" is the slot on the ship.)
 */
type Spot = "S" | "A" | "B";
const PC_MOVES: { box: 0 | 1; from: Spot; to: Spot }[] = [
  { box: 0, from: "S", to: "A" }, { box: 1, from: "B", to: "S" }, { box: 1, from: "S", to: "B" }, { box: 0, from: "A", to: "S" },
];
const PC_TRAVEL = 12.5;   // the boxes' height while slewing (clear of the ship's stacks)

/* ---------------- the ship's cargo ---------------- */
/**
 * The ship model's own containers are hidden (at this size they'd be a third of
 * a real box); real-size ones are stacked on deck instead, four across, along the
 * holds in front of and behind the bridge. Built along z and turned to lie along
 * the ship. One stack on the quay side is kept one high short: the crane's slot.
 */
const SHIP_DECK = 18.9;   // model units: where the boxes stand
const CARGO_BAYS = [-19.8, -13.4, -7, -0.6, 5.8, 19.4], CARGO_ROWS = [-3.75, -1.25, 1.25, 3.75];
const SLOT_BAY = 4, SLOT_ROW = 3, SLOT_TIER = 2;
function shipCargo(M: Mats) {
  const b = new Builder();
  const colours = [M.red, M.navy, M.white, M.teal, M.red, M.white, M.navy, M.gold];
  const deck = SHIP_DECK * SHIP_S;
  CARGO_BAYS.forEach((x, bi) => CARGO_ROWS.forEach((z, ri) => {
    const tiers = bi === SLOT_BAY && ri === SLOT_ROW ? SLOT_TIER : 1 + ((bi * 7 + ri * 5 + bi * ri) % 3);
    for (let t = 0; t < tiers; t++) container(b, M, colours[(bi * 5 + ri * 3 + t * 2) % colours.length], -z, deck + t * CH, x);
  }));
  const g = b.build();
  g.rotation.y = Math.PI / 2;      // builder z (the boxes' length) -> along the ship (x)
  return g;
}
/** The crane's slot on the ship, in the ship's own (unturned) space. */
const SHIP_SLOT = new THREE.Vector3(CARGO_BAYS[SLOT_BAY], SHIP_DECK * SHIP_S + SLOT_TIER * CH, CARGO_ROWS[SLOT_ROW]);

/* ---------------- the trucks ---------------- */
const TRUCK_URL = "/models/canaan-truck.glb";
/**
 * The truck model has ~90 parts, one per material - too many to draw for a road
 * full of trucks. It's repacked once at load into four kinds of surface (cab
 * paint, matte, metal, glass) with each part's colour baked into its vertices:
 * a truck is then ~16 draws (body + six wheels), and all trucks share it.
 */
type Surface = "paint" | "matte" | "metal" | "glass" | "lamp";
type TruckKit = {
  body: [Surface, THREE.BufferGeometry][];
  wheels: { at: THREE.Vector3; parts: [Surface, THREE.BufferGeometry][] }[];
  /** Where the headlights and the tail lights are (left and right), in the model's space. */
  heads: THREE.Vector3[];
  tails: THREE.Vector3[];
};
/** The lamps' lenses, in the colour they shine (they glow at night). */
const LAMP_GLOW: Record<string, string> = { Projector: "#fff3dc", LED: "#fff3dc", Lamp_Red: "#ff4a3d" };
const TEXTURED: Record<string, string> = {
  Plastic: "#26282d", Step: "#8d939c", Tyre: "#1d1f23", Tread_Steer: "#1b1d21", Tread_Drive: "#1b1d21", Sidewall: "#25272c",
  Plate: "#f1f1ee", Trim: "#2b2e34", Skin: "#2b2e34", Seat: "#2b2e34", Seat_Insert: "#33363c", Screens: "#16191e",
  Planks: "#3a3f48", Conspicuity: "#e8b021",
};
const surfaceOf = (name: string): Surface =>
  name === "Paint_Red" ? "paint"
    : LAMP_GLOW[name] ? "lamp"
      : /^(Glass|Glass_Dark|Visor|Lens|Lens_Dim|Mirror|Screens)$/.test(name) ? "glass"
        : /^(Chrome|Alu|Steel|Bolt|Nut|Hub|Disc|Lamp_Chrome|Plate_Back|Handle_Cup|Pedal|Strap|Cast|Drum|Step)$/.test(name) ? "metal"
          : "matte";
/** One part's geometry moved into the truck's (or a wheel's) own space, with its colour in every vertex. */
function bake(mesh: THREE.Mesh, toLocal: THREE.Matrix4, color: THREE.Color) {
  const src = mesh.geometry, pos = src.getAttribute("position"), nor = src.getAttribute("normal");
  const n = pos.count, P = new Float32Array(n * 3), Nn = new Float32Array(n * 3), C = new Float32Array(n * 3);
  const v = new THREE.Vector3(), nm = new THREE.Matrix3().getNormalMatrix(toLocal);
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(toLocal); P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z;
    if (nor) { v.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize(); Nn[i * 3] = v.x; Nn[i * 3 + 1] = v.y; Nn[i * 3 + 2] = v.z; }
    C[i * 3] = color.r; C[i * 3 + 1] = color.g; C[i * 3 + 2] = color.b;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(Nn, 3));
  g.setAttribute("color", new THREE.BufferAttribute(C, 3));
  const index = src.index ? Array.from(src.index.array as ArrayLike<number>) : Array.from({ length: n }, (_, i) => i);
  if (toLocal.determinant() < 0) for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]];   // a mirrored part: keep its faces facing out
  g.setIndex(index);
  if (!nor) g.computeVertexNormals();
  return g;
}
/** A lamp part usually holds the left and the right lamp in one: the middle of each side's half, in the model's space. */
function lampSides(mesh: THREE.Mesh) {
  const pos = mesh.geometry.getAttribute("position"), v = new THREE.Vector3();
  const boxes = [new THREE.Box3(), new THREE.Box3()];
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
    boxes[v.x < 0 ? 0 : 1].expandByPoint(v);
  }
  return boxes.filter((b) => !b.isEmpty()).map((b) => b.getCenter(new THREE.Vector3()));
}
function truckKit(model: THREE.Object3D): TruckKit {
  model.updateMatrixWorld(true);
  const body = new Map<Surface, THREE.BufferGeometry[]>();
  const wheels = new Map<THREE.Object3D, Map<Surface, THREE.BufferGeometry[]>>();
  const push = (m: Map<Surface, THREE.BufferGeometry[]>, s: Surface, g: THREE.BufferGeometry) => { if (!m.has(s)) m.set(s, []); m.get(s)!.push(g); };
  const fronts: THREE.Vector3[] = [], rears: THREE.Vector3[] = [];
  model.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    let top: THREE.Object3D = mesh;
    while (top.parent && top.parent !== model) top = top.parent;
    if (/^(Side_|Tailgate)/.test(top.name)) return;                          // a container flatbed: no drop-sides
    const mat = mesh.material as THREE.MeshStandardMaterial;
    const color = TEXTURED[mat.name] ? new THREE.Color(TEXTURED[mat.name])
      : LAMP_GLOW[mat.name] ? new THREE.Color(LAMP_GLOW[mat.name])
        : mat.name === "Rim_Red" ? new THREE.Color("#1b2b5e") : mat.color.clone();
    const s = surfaceOf(mat.name);
    if (mat.name === "Projector") fronts.push(...lampSides(mesh));
    if (mat.name === "Lamp_Red") rears.push(...lampSides(mesh));
    if (/^Wheel_/.test(top.name)) {
      if (!wheels.has(top)) wheels.set(top, new Map());
      // only the wheel's position is kept apart (it spins about it); its size and turn go into the shape
      const at = top.getWorldPosition(new THREE.Vector3());
      push(wheels.get(top)!, s, bake(mesh, new THREE.Matrix4().makeTranslation(-at.x, -at.y, -at.z).multiply(mesh.matrixWorld), color));
    } else push(body, s, bake(mesh, mesh.matrixWorld, color));
  });
  const merge = (m: Map<Surface, THREE.BufferGeometry[]>) => [...m].map(([s, list]): [Surface, THREE.BufferGeometry] => {
    const g = mergeGeometries(list, false)!;
    list.forEach((x) => x.dispose());
    return [s, g];
  });
  // one lamp a side (several parts of a kind are averaged per side)
  const sides = (pts: THREE.Vector3[]) => [-1, 1].flatMap((side) => {
    const one = pts.filter((p) => Math.sign(p.x) === side);
    return one.length ? [one.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(one.length)] : [];
  });
  return {
    body: merge(body),
    wheels: [...wheels].map(([node, parts]) => ({ at: node.getWorldPosition(new THREE.Vector3()), parts: merge(parts) })),
    heads: sides(fronts),
    tails: sides(rears),
  };
}
/** In the model, the deck's centre and the middle of the two rear axles (the point a truck steers about). */
const DECK_Y = 1.245, DECK_Z = -1.02, REAR_AXLE_Z = -2.025, WHEEL_R = 0.52;
type Truck = {
  rig: THREE.Group; model: THREE.Group; wheels: THREE.Group[]; cargo: THREE.Group;
  /** The cab's paint. */
  cab: THREE.Color;
  /** The steering wheels, and how far ahead of the rear axle they are (the wheelbase). */
  front: THREE.Group[]; wheelbase: number;
};
/**
 * A truck's frame: where its body, wheels and load are. Its parts aren't drawn from
 * here - every truck is the same model, so the fleet draws each part once for all
 * of them (see fleet()) - only its load and its lights hang off it.
 */
function makeTruck(kit: TruckKit, cab: string): Truck {
  const rig = new THREE.Group(), model = new THREE.Group();
  model.position.z = -REAR_AXLE_Z;
  const frontZ = Math.max(...kit.wheels.map((w) => w.at.z));
  const front: THREE.Group[] = [];
  const wheels = kit.wheels.map((w) => {
    const g = new THREE.Group();
    g.position.copy(w.at);
    g.rotation.order = "YXZ";                                            // spins about its axle, then steers about the upright
    if (w.at.z > frontZ - 0.3) front.push(g);
    model.add(g);
    return g;
  });
  const cargo = new THREE.Group();
  cargo.position.set(0, DECK_Y, DECK_Z);
  model.add(cargo);
  rig.add(model);
  rig.visible = false;
  return { rig, model, wheels, cargo, front, wheelbase: frontZ - REAR_AXLE_Z, cab: new THREE.Color(cab) };
}
/**
 * The trucks, drawn together: each part of the model (a body surface, a wheel's
 * surface) is one instanced draw for the whole fleet, placed per truck from its
 * frame, the cab's paint given per truck - ~23 draws for all of them instead of
 * ~23 each. sync() follows the trucks after they've moved; hidden trucks are left out.
 */
/** How far from a truck's middle it or its shadow can reach (it's ~9.5 m long and ~4 m high, its shadow ~3 m). */
const TRUCK_REACH = 9.5, TRUCK_RADIUS = 6;
function fleet(kit: TruckKit, shared: Record<Surface, THREE.Material>, trucks: Truck[]) {
  const parts: THREE.InstancedMesh[] = [];
  const make = (s: Surface, g: THREE.BufferGeometry) => {
    const m = new THREE.InstancedMesh(g, shared[s], trucks.length);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (s === "paint") m.setColorAt(0, new THREE.Color("#ffffff"));     // paint is white, tinted per truck
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;                                             // the trucks are spread over the scene
    m.count = 0;
    parts.push(m);
    return m;
  };
  const body = kit.body.map(([s, g]) => make(s, g));
  const wheels = kit.wheels.map((w) => w.parts.map(([s, g]) => make(s, g)));
  const painted = parts.filter((m) => m.instanceColor);
  const group = new THREE.Group();
  group.add(...parts);
  // A truck is drawn while it, or its shadow, can be in view (a sphere round it, padded by a shadow's length),
  // and into the shadow map only while it's inside the sun's shadow box - as separate meshes would be culled.
  // The ones in both go first, so each pass draws the first n.
  const frustum = new THREE.Frustum(), viewProj = new THREE.Matrix4();
  const reach = new THREE.Sphere(new THREE.Vector3(), TRUCK_REACH), body3d = new THREE.Sphere(new THREE.Vector3(), TRUCK_RADIUS);
  const inView: Truck[] = [], order: Truck[] = [];
  let nMain = 0, nShadow = 0;
  for (const m of parts) {
    m.onBeforeShadow = () => { m.count = nShadow; };
    m.onBeforeRender = () => { m.count = nMain; };
  }
  const sync = (camera: THREE.Camera, shadow: THREE.Frustum) => {
    viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(viewProj);
    inView.length = 0; order.length = 0;
    for (const tr of trucks) {
      if (!tr.rig.visible) continue;
      tr.rig.updateMatrixWorld(true);
      reach.center.set(0, 2, 2).applyMatrix4(tr.rig.matrixWorld);
      if (!frustum.intersectsSphere(reach)) continue;
      body3d.center.copy(reach.center);
      if (shadow.intersectsSphere(body3d)) order.push(tr); else inView.push(tr);
    }
    nShadow = order.length;
    order.push(...inView);
    nMain = order.length;
    order.forEach((tr, k) => {
      for (const m of body) m.setMatrixAt(k, tr.model.matrixWorld);
      for (let i = 0; i < wheels.length; i++) for (const m of wheels[i]) m.setMatrixAt(k, tr.wheels[i].matrixWorld);
      for (const m of painted) m.setColorAt(k, tr.cab);
    });
    for (const m of parts) {
      m.count = nMain;
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  };
  return { group, sync };
}
/** A point and the way ahead at distance s along a path (past either end it carries straight on). */
function pathAt(path: THREE.CurvePath<THREE.Vector3>, len: number, s: number) {
  const u = Math.min(1, Math.max(0, s / len));
  const d = path.getTangentAt(u);
  const p = path.getPointAt(u).addScaledVector(d, s - u * len);
  return { p, d };
}
const MAX_STEER = 0.6;   // radians (about 35 degrees)
/**
 * Put a truck at distance s along a path, as a real truck drives it: the rear axle
 * on the path and the front axle on it a wheelbase further on, the truck pointing
 * from one to the other (so the cab leads into a bend and the rear cuts a little
 * inside it), and the front wheels turned to the path's direction where they are.
 */
function placeOn(tr: Truck, path: THREE.CurvePath<THREE.Vector3>, len: number, s: number) {
  const rear = pathAt(path, len, s), ahead = pathAt(path, len, s + tr.wheelbase);
  const heading = Math.atan2(ahead.p.x - rear.p.x, ahead.p.z - rear.p.z);
  tr.rig.position.copy(rear.p);
  tr.rig.rotation.y = heading;
  let steer = Math.atan2(ahead.d.x, ahead.d.z) - heading;
  steer = Math.max(-MAX_STEER, Math.min(MAX_STEER, Math.atan2(Math.sin(steer), Math.cos(steer))));
  for (const w of tr.wheels) w.rotation.x = s / WHEEL_R;
  for (const w of tr.front) w.rotation.y = steer;
}
/** The service trucks' way: in from the right on the road, through the crane, round behind it and back out to the left. */
function servicePath() {
  const P = (x: number, z: number) => new THREE.Vector3(x, 0, z);
  const path = new THREE.CurvePath<THREE.Vector3>();
  const line = (a: THREE.Vector3, b: THREE.Vector3) => path.add(new THREE.LineCurve3(a, b));
  const turn = (a: THREE.Vector3, c: THREE.Vector3, b: THREE.Vector3) => path.add(new THREE.QuadraticBezierCurve3(a, c, b));
  const R = 5, r = 4;
  line(P(95, LANE_IN), P(TRUCK_X + R, LANE_IN));
  turn(P(TRUCK_X + R, LANE_IN), P(TRUCK_X, LANE_IN), P(TRUCK_X, LANE_IN - R));
  line(P(TRUCK_X, LANE_IN - R), P(TRUCK_X, APRON_Z + r));
  turn(P(TRUCK_X, APRON_Z + r), P(TRUCK_X, APRON_Z), P(TRUCK_X - r, APRON_Z));
  line(P(TRUCK_X - r, APRON_Z), P(RET_X + r, APRON_Z));
  turn(P(RET_X + r, APRON_Z), P(RET_X, APRON_Z), P(RET_X, APRON_Z + r));
  line(P(RET_X, APRON_Z + r), P(RET_X, LANE_IN - R));
  turn(P(RET_X, LANE_IN - R), P(RET_X, LANE_IN), P(RET_X - R, LANE_IN));
  line(P(RET_X - R, LANE_IN), P(-95, LANE_IN));
  const lengths = path.getCurveLengths();
  // where the rear axle stops so the deck's centre is under the spreader (x TRUCK_X, z 0), facing -z
  const stopZ = DECK_Z - REAR_AXLE_Z;
  const stop = lengths[1] + (LANE_IN - R - stopZ);
  return { path, len: lengths[lengths.length - 1], stop };
}
/** The through traffic's way: the far lane, left to right. */
function roadPath() {
  const path = new THREE.CurvePath<THREE.Vector3>();
  path.add(new THREE.LineCurve3(new THREE.Vector3(-95, 0, LANE_OUT), new THREE.Vector3(95, 0, LANE_OUT)));
  return { path, len: 190 };
}

/* ---------------- keyframes ---------------- */
type Ease = (t: number) => number;
const linear: Ease = (t) => t;
const io: Ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
type Key = [number, number, Ease?];   // time, value, easing of the segment that starts here
function at(keys: Key[], t: number) {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 0; i < keys.length - 1; i++) {
    const [t0, v0, e] = keys[i], [t1, v1] = keys[i + 1];
    if (t <= t1) return v0 + (v1 - v0) * (e ?? linear)((t - t0) / (t1 - t0 || 1));
  }
  return keys[keys.length - 1][1];
}
/**
 * How far a service truck has come at time tau in its cycle: cruising, slowing to
 * a stop under the crane by ARRIVE, waiting while it's loaded, pulling away at LEAVE.
 */
const ARRIVE = 3.4, LEAVE = 7.0, SPEED = 6, EASE_D = 10;
function serviceDistance(tau: number, stop: number) {
  const te = (2 * EASE_D) / SPEED, a = SPEED / te;
  if (tau <= ARRIVE) {
    const r = ARRIVE - tau;
    return r <= te ? stop - 0.5 * a * r * r : stop - EASE_D - SPEED * (r - te);
  }
  if (tau < LEAVE) return stop;
  const e = tau - LEAVE;
  return e <= te ? stop + 0.5 * a * e * e : stop + EASE_D + SPEED * (e - te);
}

/* ---------------- mount ---------------- */
/** Hand the main thread back for a moment between heavy steps, so typing in the sign-in card never stalls. */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/**
 * reserveRight: px on the host's right kept clear (the card sits there; the sea and pavement still run on behind it).
 * night: the dark-mode scene - moonlight, a dark quay and sea, and small warm lights everywhere.
 */
export async function mountLoginScene3D(host: HTMLElement, opts: { reserveRight?: number; night?: boolean } = {}): Promise<LoginScene | null> {
  const night = !!opts.night;
  const floor = night ? SCENE_FLOOR_NIGHT : SCENE_FLOOR_3D;
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  } catch {
    return null;   // no WebGL: the page shows its classic brand panel instead
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setClearColor(floor);

  const M = makeMaterials();
  const scene = new THREE.Scene();

  // light: a soft studio environment (for metal and glass to reflect), sky fill, one sun with soft shadows
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  scene.environment = envMap;
  scene.environmentIntensity = night ? 0.1 : 0.45;
  // by night: a cool, dim sky and the moon in the sun's place (its shadows stay, faint)
  scene.add(night ? new THREE.HemisphereLight("#7d8fc0", "#161c2b", 0.48) : new THREE.HemisphereLight("#ffffff", "#dfe5ee", 1.25));
  const sun = night ? new THREE.DirectionalLight("#b4c4e8", 0.6) : new THREE.DirectionalLight("#fff8ee", 2.6);
  sun.position.set(-16, 34, 14);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -34, right: 34, top: 34, bottom: -34, near: 1, far: 110 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun);
  sun.updateMatrixWorld();
  sun.shadow.updateMatrices(sun);                                         // its shadow box, known from the start (the trucks use it)

  // The land ends at the quay. It's solid (so nothing under it shows through) and drawn
  // unlit in exactly the page's floor colour; a see-through layer just above carries the shadows.
  const land = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), new THREE.MeshBasicMaterial({ color: floor, toneMapped: false }));
  land.rotation.x = -Math.PI / 2;
  land.position.z = QUAY_Z + 120;
  scene.add(land);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), new THREE.ShadowMaterial({ color: night ? "#05080f" : "#5b6b86", opacity: night ? 0.3 : 0.22 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(0, 0.004, QUAY_Z + 120);
  ground.receiveShadow = true;
  scene.add(ground);
  const grid = night ? new THREE.GridHelper(240, 96, "#273145", "#273145") : new THREE.GridHelper(240, 96, "#dde3ec", "#dde3ec");
  grid.position.set(0, 0.01, QUAY_Z + 120);
  scene.add(grid);
  const waterMat = waterMaterial();
  if (night) {                                                           // a dark, calm night sea
    const u = waterMat.uniforms;
    u.uDeep.value.set("#0e2140"); u.uMid.value.set("#1a3a63"); u.uSky.value.set("#22304b");
    u.uCrest.value.set("#6d8ebc"); u.uFoam.value.set("#8fa6c8");
  }
  const water = new THREE.Mesh(new THREE.PlaneGeometry(300, 160), waterMat);
  water.rotation.x = -Math.PI / 2;
  water.position.set(-20, WATER_Y, WALL_Z - 80);
  scene.add(water);
  scene.add(quay(M));
  const roadsG = roads(M);
  scene.add(roadsG);
  const yard = new Builder();
  // stacks: a row between the crane and the quay, one under the crane (the gold box's stack)
  container(yard, M, M.teal, 3.2, 0, BACK_Z); container(yard, M, M.white, 3.2, CH, BACK_Z); container(yard, M, M.navy, 3.2, CH * 2, BACK_Z);
  container(yard, M, M.red, -0.2, 0, BACK_Z); container(yard, M, M.white, -0.2, CH, BACK_Z);
  container(yard, M, M.navy, 8.8, 0, BACK_Z); container(yard, M, M.red, 8.8, CH, BACK_Z);
  container(yard, M, M.white, 12.2, 0, BACK_Z);
  container(yard, M, M.red, -6.6, 0, BACK_Z); container(yard, M, M.teal, -10, 0, BACK_Z); container(yard, M, M.white, -10, CH, BACK_Z);
  container(yard, M, M.navy, STACK_X, 0, 0); container(yard, M, M.white, STACK_X, CH, 0);
  // the yard block on the left, between the road and the quay crane's rails: two runs of stacks with a lane between,
  // kept clear of the trucks' return lane; heights vary like a working yard (a few spots left empty)
  const yardColours = [M.navy, M.red, M.white, M.teal, M.white, M.red, M.gold, M.navy, M.teal];
  [-18.8, -21.5, -24.2, -26.9, -32.6, -35.3, -38, -40.7].forEach((x, xi) => [-10.6, -4.2, 2.2].forEach((z, zi) => {
    let tiers = [3, 2, 4, 1, 3, 0, 2, 3, 1, 2, 4, 2][(xi * 5 + zi * 7) % 12];
    // stacks standing between the camera and the quay crane's feet or its landing spot stay low, so both stay in view
    const inSight = (p: THREE.Vector3) => Math.abs(x - z - (p.x - p.z)) < 6;
    if (inSight(new THREE.Vector3(PC_X, 0, PC_Z)) || inSight(PAD_A)) tiers = Math.min(tiers, 2);
    for (let t = 0; t < tiers; t++) container(yard, M, yardColours[(xi * 3 + zi * 4 + t * 5) % yardColours.length], x, t * CH, z);
  }));
  scene.add(yard.build());
  scene.add(crane(M));

  // lettering
  const name = decal(textTexture("CANAAN GLOBAL", 1024, 96, "#1b2b5e"), 7.2, 0.68);
  name.position.set(-2.2, GIRDER_TOP - 0.65, LEG_Z + 0.48);
  scene.add(name);
  const swl = decal(textTexture("SWL 40 t", 256, 96, "#1b2b5e", 700, 0.05), 1.6, 0.6);
  swl.position.set(3.6, GIRDER_TOP - 0.65, LEG_Z + 0.48);
  scene.add(swl);
  const rtg = decal(textTexture("RTG 01", 384, 96, "#1b2b5e"), 2.4, 0.62);
  rtg.position.set(LEG_X + 0.63, GIRDER_TOP - 0.72, 2.6);
  rtg.rotation.y = Math.PI / 2;
  scene.add(rtg);
  const hazard = hazardTexture();
  for (const pz of [-5.9, 5.9]) for (const px of [-LEG_X, LEG_X]) {
    const h = decal(hazard, 2.2, 0.55);
    h.position.set(px + 0.56, 1.9, pz);
    h.rotation.y = Math.PI / 2;
    scene.add(h);
  }

  // moving parts of the crane
  const trolleyG = trolley(M);
  scene.add(trolleyG);
  const beacon = trolleyG.children[trolleyG.children.length - 1] as THREE.Mesh;
  const spreaderG = spreader(M);
  scene.add(spreaderG);
  const ropes = ROPE_POINTS.map(() => {
    const r = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1, 6), M.rope);
    r.castShadow = true;
    scene.add(r);
    return r;
  });
  // the gold Canaan container: its own material so it can fade in on the stack
  const goldBox = (mat: THREE.Material) => {
    const b = new Builder();
    container(b, M, mat, 0, 0, 0);
    const g = b.build();
    const label = decal(textTexture("CANAAN", 512, 128, "#6b4a06"), 2.6, 0.65);
    label.position.set(CW / 2 + 0.08, CH / 2, 0.4);
    label.rotation.y = Math.PI / 2;
    g.add(label);
    return g;
  };
  const goldMat = M.gold.clone();
  const gold = goldBox(goldMat);
  scene.add(gold);
  // exhaust smoke puffs
  const puffs = [0, 1, 2].map(() => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.35, 14, 10), new THREE.MeshStandardMaterial({ color: "#cfd5de", roughness: 1, transparent: true, opacity: 0, depthWrite: false }));
    scene.add(m);
    return m;
  });

  // the truck and the ship (the ship is scenery: the scene still works without it)
  await breathe();
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const [truckGltf, shipGltf, portalGltf] = await Promise.all([TRUCK_URL, SHIP_URL, PORTAL_URL].map((u) => loader.loadAsync(u).catch(() => null)));
  if (!truckGltf) {
    renderer.dispose();
    return null;
  }
  await breathe();
  const kit = truckKit(truckGltf.scene);
  const shared: Record<Surface, THREE.Material> = {
    paint: new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.38, metalness: 0.1 }),
    matte: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.68, metalness: 0 }),
    metal: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.85 }),
    glass: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.06, metalness: 0.35 }),
    // lenses: by day just their colour; by night they shine
    lamp: night ? new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }) : new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.15, metalness: 0.1 }),
  };
  // service trucks (Canaan white) come in empty and leave with the gold box; through traffic in other liveries, some loaded
  const SERVICE = 4;
  const service = Array.from({ length: SERVICE }, () => makeTruck(kit, "#f4f5f7"));
  service.forEach((t) => { t.cargo.add(goldBox(M.gold)); scene.add(t.rig); });
  const through = [
    { cab: "#1b2b5e", box: M.red }, { cab: "#b8433a", box: null }, { cab: "#f4f5f7", box: M.teal }, { cab: "#2f9a6a", box: M.navy },
  ].map(({ cab, box }) => {
    const t = makeTruck(kit, cab);
    if (box) { const b = new Builder(); container(b, M, box, 0, 0, 0); t.cargo.add(b.build()); }
    scene.add(t.rig);
    return t;
  });
  const trucks = fleet(kit, shared, [...service, ...through]);
  scene.add(trucks.group);
  const sp = servicePath(), rp = roadPath();

  // the ship, moored along the quay with its mooring lines
  const ship = new THREE.Group();
  if (shipGltf) {
    const model = shipGltf.scene;
    model.scale.setScalar(SHIP_S);
    model.rotation.y = Math.PI / 2;                                        // bow to the right (+x)
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (/^Box_/.test((m.material as THREE.Material).name)) m.visible = false;   // its own boxes: replaced by real-size ones
      m.receiveShadow = true;
    });
    ship.add(model);
    ship.add(shipCargo(M));
    const hullName = decal(textTexture("CANAAN GLOBAL", 1024, 128, "#ffffff"), 10, 1.25);
    hullName.position.set(-9, (SHIP_WATERLINE + 5.5) * SHIP_S, SHIP_BEAM / 2 + 0.06);
    ship.add(hullName);
    ship.position.set(SHIP_X, WATER_Y - SHIP_WATERLINE * SHIP_S, SHIP_Z);
    scene.add(ship);
    const lines = new Builder();
    const deckY = WATER_Y + (19 - SHIP_WATERLINE) * SHIP_S;
    for (const [sx, bx] of MOORING) {
      lines.beam(M.rope, 0.05, new THREE.Vector3(sx, deckY, SHIP_Z + SHIP_BEAM / 2 - 0.4), new THREE.Vector3(bx, 0.42, WALL_Z + 0.55));
    }
    scene.add(lines.build(false));
  }

  // the quay crane on its rails, its two boxes (the gold one and a teal one), its ropes and spreader
  const rails = new Builder();
  for (const dz of [-6 * PC_S, 6 * PC_S]) {
    rails.box(M.steel, 70, 0.12, 0.16, -48, 0.06, PC_Z + dz);
    rails.box(M.slab, 70, 0.02, 1.1, -48, 0.012, PC_Z + dz);
  }
  for (const pad of [PAD_A, PAD_B]) {                                    // landing spots, edged in yellow
    for (const dz of [-1.6, 1.6]) rails.box(M.yellow, CL + 1.2, 0.012, 0.14, pad.x, 0.03, pad.z + dz);
    for (const dx of [-(CL + 1.2) / 2, (CL + 1.2) / 2]) rails.box(M.yellow, 0.14, 0.012, 3.2, pad.x + dx, 0.03, pad.z);
  }
  scene.add(rails.build());
  const pc = portalGltf?.scene ?? null;
  const pcSuper = pc?.getObjectByName("Superstructure") ?? null, pcJib = pc?.getObjectByName("Jib") ?? null;
  const pcBoxes: THREE.Group[] = [];
  const pcSpreader = spreader(M);
  const pcRopes = [-0.3, 0.3].map(() => {
    const r = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1, 6), M.rope);
    r.castShadow = true;
    return r;
  });
  if (pc && pcSuper && pcJib) {
    pc.getObjectByName("Hook")!.visible = false;                         // replaced by ropes and a spreader
    pc.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.castShadow = true;
      m.receiveShadow = true;
    });
    pc.scale.setScalar(PC_S);
    pc.position.set(PC_X, 0, PC_Z);
    scene.add(pc);
    pcSpreader.rotation.y = Math.PI / 2;
    scene.add(pcSpreader, ...pcRopes);
    const teal = new Builder();
    container(teal, M, M.teal, 0, 0, 0);
    for (const g of [goldBox(M.gold), teal.build()]) {
      g.rotation.y = Math.PI / 2;
      scene.add(g);
      pcBoxes.push(g);
    }
  }
  const spots: Record<Spot, THREE.Vector3> = { S: ship.position.clone().add(SHIP_SLOT), A: PAD_A, B: PAD_B };

  // night: small, dim, warm lights - halos round each lamp, soft pools where they fall
  const glows: Glow[] = [];
  if (night) {
    const halo = glowTexture(), beam = beamTexture();
    const pools = new Builder(), floodPools = new Builder();
    const poolMat = lightOn(halo, WARM, 0.26), floodMat = lightOn(halo, WARM, 0.16);
    const warmUp = (m: THREE.MeshStandardMaterial, k: number) => { m.emissive.set(WARM); m.emissiveIntensity = k; };
    // the yard crane: its cab's windows, the floodlights under the girder, little lights on its four top corners
    warmUp(M.glass, 1.5);
    warmUp(M.lamp, 2.2);
    const floods = [-4, 0, 4].map((x) => new THREE.Vector3(x, GIRDER_TOP - 1.78, LEG_Z + 0.2));
    scene.add(glowPoints(halo, glows, floods, WARM, 3.4, 0.95));
    for (const f of floods) floodPools.box(floodMat, 9, 0.001, 9, f.x, 0.05, LEG_Z - 1);
    const corners = [-1, 1].flatMap((sx) => [-1, 1].map((sz) => new THREE.Vector3(sx * (LEG_X + 0.62), GIRDER_TOP + 0.1, sz * LEG_Z)));
    scene.add(glowPoints(halo, glows, corners, "#ffa64d", 1.6, 1));
    trolleyG.add(glowPoints(halo, glows, [new THREE.Vector3(0.4, GIRDER_TOP + 0.3 - 2.15, LEG_Z + 2.6)], WARM, 3.6, 0.6));
    // the quay crane: its cab and a light at the jib's tip
    if (pc && pcJib) {
      pc.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh && (m.material as THREE.Material).name === "Glass") {
          m.material = (m.material as THREE.MeshStandardMaterial).clone();
          warmUp(m.material as THREE.MeshStandardMaterial, 1.6);
        }
      });
      pcJib.add(glowPoints(halo, glows, [new THREE.Vector3(0, 18.385, 15.427)], "#ff9f5a", 1.8, 1));
      // its cab window (on the machinery house's side) glows out whichever way the crane turns
      pcSuper?.add(glowPoints(halo, glows, [new THREE.Vector3(1.5, 1.95, 2.3), new THREE.Vector3(2.15, 1.95, 2.3)], WARM, 3.2, 0.6));
    }
    // the ship: lit bridge windows, its navigation lights, and a strip of tiny lights along its deck edge
    if (shipGltf) {
      shipGltf.scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        const name = (m.material as THREE.Material).name;
        const glowAs = name === "Glass_Dark" ? WARM : name === "Lamp_Red" ? "#ff4a3d" : name === "Lamp_Green" ? "#4dff8a" : name === "Lamp_White" ? "#fff4dc" : null;
        if (!glowAs) return;
        m.material = (m.material as THREE.MeshStandardMaterial).clone();
        const mat = m.material as THREE.MeshStandardMaterial;
        mat.emissive.set(glowAs);
        mat.emissiveIntensity = name === "Glass_Dark" ? 1.4 : 2.5;
      });
      const L = SHIP_LEN / 2, W = SHIP_BEAM / 2, strip: THREE.Vector3[] = [];
      // along the straight sides only (where the hull narrows to the bow and stern, a line of dots would stand off it)
      for (let x = -L + 4; x < L * 0.62; x += 1.15) for (const side of [-1, 1]) strip.push(new THREE.Vector3(x, 18.7 * SHIP_S, side * (W + 0.04)));
      ship.add(glowPoints(halo, glows, strip, "#ffc98a", 1.05, 1));
    }
    // a little lamp on every bollard along the quay, each with its own pool of light
    const bulbs = new Builder();
    const bulb = new THREE.MeshStandardMaterial({ color: "#fff1d6", emissive: new THREE.Color(WARM), emissiveIntensity: 2 });
    const bollardTops = BOLLARDS.map((x) => new THREE.Vector3(x, 0.66, WALL_Z + 0.55));
    for (const b of bollardTops) {
      bulbs.cyl(bulb, 0.07, 0.12, b.x, 0.6, b.z, "y", 10);
      pools.box(poolMat, 3.2, 0.001, 3.2, b.x, 0.05, b.z + 0.6);
    }
    scene.add(bulbs.build(false));
    scene.add(glowPoints(halo, glows, bollardTops, WARM, 2.1, 1));
    // the street lamps: warmer heads, halos and a pool on the road under each
    roadsG.traverse((o) => {
      const m = o as THREE.Mesh;
      const mat = m.isMesh ? (m.material as THREE.MeshStandardMaterial) : null;
      if (mat && mat.emissiveIntensity > 0 && mat.emissive.getHex() !== 0) warmUp(mat, 2);
    });
    const heads: THREE.Vector3[] = [];
    for (let x = -60; x <= 60; x += 20) {
      const z = ROAD_Z + LANE_W + 1.1 - 1.8;
      heads.push(new THREE.Vector3(x, 6.42, z));
      pools.box(poolMat, 10, 0.001, 10, x, 0.06, z - 1.2);
    }
    scene.add(glowPoints(halo, glows, heads, WARM, 4, 0.9));
    scene.add(pools.build(false), floodPools.build(false));
    // the trucks: headlights with soft beams on the road ahead, and red tail lights
    const beamMat = lightOn(beam, "#ffd9a6", 0.5);
    const front = kit.heads.length ? Math.max(...kit.heads.map((h) => h.z)) : 0;
    for (const tr of [...service, ...through]) {
      if (kit.heads.length) {
        tr.model.add(glowPoints(halo, glows, kit.heads.map((h) => h.clone().add(new THREE.Vector3(0, 0, 0.12))), "#fff0d0", 1.9, 1));
        const b = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 9), beamMat);
        b.rotation.x = -Math.PI / 2;
        b.position.set(0, 0.06, front + 0.3 + 4.5);
        tr.model.add(b);
      }
      if (kit.tails.length) tr.model.add(glowPoints(halo, glows, kit.tails, "#ff3b30", 1.2, 0.9));
    }
  }
  const pcAngle = (p: THREE.Vector3) => Math.atan2(p.x - PC_X, p.z - PC_Z);
  const pcReach = (p: THREE.Vector3) => Math.hypot(p.x - PC_X, p.z - PC_Z);

  // Most of the scene never moves: its placement is worked out once here, not again every frame.
  const moving = new Set<THREE.Object3D>([trolleyG, spreaderG, gold, ...ropes, ...puffs, ...service.map((t) => t.rig), ...through.map((t) => t.rig), pcSpreader, ...pcRopes, ...pcBoxes]);
  if (pc) moving.add(pc);
  scene.updateMatrixWorld(true);
  for (const o of scene.children) {
    if (!moving.has(o)) o.traverse((c) => { c.matrixAutoUpdate = false; c.matrixWorldAutoUpdate = false; });
  }

  // camera: orthographic, isometric-ish, fitted to the host
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 500);
  const fitMin = new THREE.Vector3(-14, 0, -12), fitMax = new THREE.Vector3(12, 18.4, 16);
  const target = fitMin.clone().add(fitMax).multiplyScalar(0.5);
  camera.position.copy(target).add(VIEW_DIR.clone().multiplyScalar(160));
  camera.lookAt(target);
  const fitBox: THREE.Vector3[] = [];
  for (const x of [fitMin.x, fitMax.x]) for (const y of [fitMin.y, fitMax.y]) for (const z of [fitMin.z, fitMax.z]) fitBox.push(new THREE.Vector3(x, y, z));
  fitBox.push(new THREE.Vector3(PC_X, 23, PC_Z - 6), new THREE.Vector3(PC_X - 3, 0, PC_Z + 4));   // the quay crane's jib top and its feet
  const canvas = renderer.domElement;
  // Fades in once the first frame is drawn (straight in under reduced motion).
  canvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;display:block;opacity:0;transition:opacity ${reduceMotion() ? 0 : 700}ms ease-out`;
  host.appendChild(canvas);
  const fit = () => {
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    renderer.setSize(r.width, r.height, false);
    camera.updateMatrixWorld();
    // the view wraps the points that matter as tightly as the panel's shape allows, centred on them
    const rot = new THREE.Matrix4().extractRotation(camera.matrixWorldInverse);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of fitBox) {
      const q = p.clone().sub(target).applyMatrix4(rot);
      x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y);
    }
    // the port fills the part of the host left of the reserved strip; the view runs on across that strip
    const free = Math.max(1, r.width - (opts.reserveRight ?? 0));
    const aspect = free / r.height, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const half = Math.max((y1 - y0) / 2, (x1 - x0) / 2 / aspect) * 1.02;
    const perPx = (2 * half) / r.height;
    camera.left = cx - (free / 2) * perPx; camera.right = camera.left + r.width * perPx; camera.top = cy + half; camera.bottom = cy - half;
    camera.updateProjectionMatrix();
    for (const g of glows) g.mat.size = g.metres / perPx;                // halos: metres -> CSS pixels
    trucks.sync(camera, sun.shadow.getFrustum());                         // the view changed: which trucks are in it
    renderFrame();
  };

  // the crane's timeline (seconds in a 14 s loop)
  const STACK_TOP = CH * 2;                                  // the gold box sits on two containers
  const keysTrolleyX: Key[] = [[0, STACK_X], [2.6, STACK_X, io], [4.6, TRUCK_X], [6.6, TRUCK_X, io], [9, STACK_X], [LOOP, STACK_X]];
  const ON_STACK = STACK_TOP + CH, LIFTED = 9.6 + CH, ON_TRUCK = DECK_Y + CH, REST = 10.6;
  const keysSpreaderY: Key[] = [[0, ON_STACK], [1, ON_STACK, io], [2.6, LIFTED], [4.6, LIFTED, io], [6.2, ON_TRUCK], [6.6, ON_TRUCK, io], [9, REST], [13, REST, io], [LOOP, ON_STACK]];
  /** The whole scene runs on one clock; the crane repeats every LOOP, a new service truck comes every LOOP. */
  let clock = 0, last = performance.now(), rate = 1, rushUntil = 0;
  const reduce = reduceMotion();

  function pose(T: number) {
    const t = ((T % LOOP) + LOOP) % LOOP;
    const tx = at(keysTrolleyX, t), sy = at(keysSpreaderY, t);
    trolleyG.position.x = tx;
    spreaderG.position.set(tx, sy, 0);
    ropes.forEach((r, i) => {
      const [dx, dz] = ROPE_POINTS[i];
      const len = ROPE_TOP - (sy + HEADBLOCK_TOP);
      r.scale.y = Math.max(0.01, len);
      r.position.set(tx + dx, sy + HEADBLOCK_TOP + len / 2, dz);
    });
    // the gold box on the spreader until it's set down (then it rides away on that cycle's truck); a new one on the stack
    if (t < 6.2) gold.position.set(tx, sy - CH, 0);
    else gold.position.set(STACK_X, STACK_TOP, 0);
    const fade = t < 6.2 ? 1 : t < 9.6 ? 0 : Math.min(1, (t - 9.6) / 0.6);
    gold.visible = fade > 0;
    goldMat.transparent = fade < 1;
    goldMat.opacity = fade;
    // service trucks: cycle k's truck stops under the crane at k*LOOP + ARRIVE and leaves at k*LOOP + LEAVE
    service.forEach((tr) => { tr.rig.visible = false; });
    const now = Math.floor(T / LOOP);
    for (let k = now - 3; k <= now + 2; k++) {
      const tau = T - k * LOOP, s = serviceDistance(tau, sp.stop);
      if (s < 0 || s > sp.len) continue;
      const tr = service[((k % SERVICE) + SERVICE) % SERVICE];
      tr.rig.visible = true;
      placeOn(tr, sp.path, sp.len, s);
      tr.cargo.visible = tau >= 6.2;                                       // loaded once the spreader lets go
    }
    // through traffic on the far lane, evenly spaced, at its own steady speed
    through.forEach((tr, i) => {
      const s = (((T * 7.5 + i * (rp.len / through.length)) % rp.len) + rp.len) % rp.len;
      tr.rig.visible = true;
      placeOn(tr, rp.path, rp.len, s);
    });
    trucks.sync(camera, sun.shadow.getFrustum());
    // the quay crane: this cycle's move, then slewing round to the next one's pick-up
    if (pcSuper && pcJib && pcBoxes.length) {
      const c = ((Math.floor(T / LOOP) % 4) + 4) % 4;
      const mv = PC_MOVES[c], nx = PC_MOVES[(c + 1) % 4];
      const src = spots[mv.from], dst = spots[mv.to], nsrc = spots[nx.from];
      const srcTop = src.y + CH, dstTop = dst.y + CH;
      // where each box stands at the start of this cycle (replaying the moves before it)
      const at0: Spot[] = ["S", "B"];
      for (let i = 0; i < c; i++) at0[PC_MOVES[i].box] = PC_MOVES[i].to;
      const slew = (a: THREE.Vector3, b: THREE.Vector3, k: number) => {
        let da = pcAngle(b) - pcAngle(a);
        da = Math.atan2(Math.sin(da), Math.cos(da));                         // the short way round
        return [pcAngle(a) + da * k, pcReach(a) + (pcReach(b) - pcReach(a)) * k];
      };
      const [ang, reach] = t < 4.4 ? slew(src, src, 0)
        : t < 7.6 ? slew(src, dst, io((t - 4.4) / 3.2))
          : t < 11 ? slew(dst, dst, 0)
            : slew(dst, nsrc, io((t - 11) / 3));
      const hookKeys: Key[] = [[0, PC_TRAVEL], [1, PC_TRAVEL, io], [2.4, srcTop], [2.9, srcTop, io], [4.4, PC_TRAVEL], [7.6, PC_TRAVEL, io],
        [9.2, dstTop], [9.7, dstTop, io], [11, PC_TRAVEL], [LOOP, PC_TRAVEL]];
      const hookY = at(hookKeys, t);
      const e = jibElevation(reach);
      pcSuper.rotation.y = ang;
      pcJib.rotation.x = JIB_E0 - e;
      const tipY = (JIB_HINGE_Y + JIB_LEN * Math.sin(e)) * PC_S;
      const tx = PC_X + Math.sin(ang) * reach, tz = PC_Z + Math.cos(ang) * reach;
      pcSpreader.position.set(tx, hookY, tz);
      pcRopes.forEach((r, i) => {
        const len = tipY - (hookY + HEADBLOCK_TOP);
        r.scale.y = Math.max(0.01, len);
        r.position.set(tx + (i ? 0.3 : -0.3), hookY + HEADBLOCK_TOP + len / 2, tz);
      });
      pcBoxes.forEach((g, i) => {
        if (i === mv.box && t >= 2.9 && t < 9.2) g.position.set(tx, hookY - CH, tz);
        else g.position.copy(spots[i === mv.box && t >= 9.2 ? mv.to : at0[i]]);
      });
    }
    // beacon blink, smoke puffs
    (beacon.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.4 + 1.6 * (0.5 + 0.5 * Math.sin(t * 9));
    puffs.forEach((p, i) => {
      const k = ((t / 2.7) + i / 3) % 1;
      p.position.set(-LEG_X - 2.3 - k * 0.6, 4.2 + k * 3.2, 0.2 + k * 0.4);
      p.scale.setScalar(0.5 + k * 2.2);
      (p.material as THREE.MeshStandardMaterial).opacity = k < 0.15 ? k / 0.15 * 0.55 : 0.55 * (1 - (k - 0.15) / 0.85);
    });
  }
  /** The water keeps real time (a sign-in rush doesn't hurry the sea). */
  function sea(wt: number) {
    waterMat.uniforms.uTime.value = wt;
  }
  function renderFrame() { renderer.render(scene, camera); }

  let raf = 0, seaClock = 4;
  const tick = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (rate > 1 && clock > rushUntil) rate = 1;                           // after a sign-in rush, back to normal speed
    clock += dt * rate;
    seaClock += dt;
    sea(seaClock);
    pose(clock);
    renderFrame();
    raf = requestAnimationFrame(tick);
  };
  const start = () => { if (!raf && !reduce && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(tick); } };
  const stop = () => { cancelAnimationFrame(raf); raf = 0; };
  const onVis = () => (document.hidden ? stop() : start());
  document.addEventListener("visibilitychange", onVis);

  // Every shader is compiled before the first frame, in the background where the browser allows it
  // (so the scene never stutters the first time something new comes into view).
  await breathe();
  await renderer.compileAsync(scene, camera).catch(() => {});
  await breathe();
  clock = reduce ? 3.6 : 0;
  sea(seaClock);
  pose(clock);
  const ro = new ResizeObserver(fit);
  ro.observe(host);
  fit();
  start();
  requestAnimationFrame(() => { canvas.style.opacity = "1"; });

  return {
    // sign-in: hurry everything along for a few seconds, so the loaded truck pulls away as you go in
    depart: () => { if (!reduce) { rate = 3; rushUntil = clock + 9; } },
    destroy: () => {
      stop();
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      const geos = new Set<THREE.BufferGeometry>(), mats = new Set<THREE.Material>();
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        geos.add(mesh.geometry);
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) mats.add(m);
      });
      geos.forEach((g) => g.dispose());
      mats.forEach((m) => { (m as THREE.MeshStandardMaterial).map?.dispose(); m.dispose(); });
      envMap.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
