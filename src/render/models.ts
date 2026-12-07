/**
 * Procedural low-poly machine models. Built from primitives so every joint is
 * a pivot we can drive from simulation state (bucket, boom, bed, swing), with
 * no third-party assets or licences involved.
 *
 * Conventions: one cell = 1 world unit (5 m). Models face +X. Y is up.
 */
import * as THREE from "three";
import type { Articulation, MachineKind } from "../sim/types";

export const PALETTE = {
  yellow: 0xf2b705,
  yellowDark: 0xc48f00,
  black: 0x1c1d21,
  tyre: 0x232427,
  steel: 0x8a9099,
  glass: 0x7fb6d9,
  white: 0xe9ecef,
  light: 0xffe9a8,
  drone: 0x2b2f36,
  gravel: 0x9a9690,
  sand: 0xd8b878,
  rock: 0x6f5f52,
};

const mat = (color: number, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.75, metalness: 0.1, flatShading: true, ...opts });

const MATS = {
  body: mat(PALETTE.yellow, { roughness: 0.55 }),
  bodyDark: mat(PALETTE.yellowDark),
  black: mat(PALETTE.black),
  tyre: mat(PALETTE.tyre, { roughness: 0.95 }),
  steel: mat(PALETTE.steel, { metalness: 0.5, roughness: 0.4 }),
  glass: mat(PALETTE.glass, { metalness: 0.3, roughness: 0.15, emissive: 0x0b2233 }),
  white: mat(PALETTE.white),
  light: mat(PALETTE.light, { emissive: PALETTE.light, emissiveIntensity: 0.6 }),
  drone: mat(PALETTE.drone, { metalness: 0.4, roughness: 0.4 }),
  rotor: new THREE.MeshStandardMaterial({ color: 0xcfd6dd, transparent: true, opacity: 0.35, side: THREE.DoubleSide }),
};

/** Night: lamps glow brighter so the machines read in the dark. */
export function setLampsBright(on: boolean): void {
  MATS.light.emissiveIntensity = on ? 3 : 0.6;
}

/**
 * Marks a battery-electric truck: a green stripe along the outside of the tipping bed (mount it on
 * the truck model's `bed`), and a ring that pulses while it charges.
 */
export function buildElectricBadge(): { band: THREE.Group; ring: THREE.Mesh } {
  const stripe = new THREE.MeshStandardMaterial({ color: 0x3ddc97, emissive: 0x3ddc97, emissiveIntensity: 0.6 });
  const band = new THREE.Group();
  // Just outside the bed's side walls (z ±0.26, 0.74 long) and its front wall (x 0.37).
  for (const z of [0.285, -0.285]) band.add(new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.06, 0.012), stripe).translateZ(z).translateY(0.17));
  band.add(new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.06, 0.58), stripe).translateX(0.4).translateY(0.17));
  band.visible = false;
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.9, 32), new THREE.MeshBasicMaterial({ color: 0x3ddc97, transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.06;
  ring.visible = false;
  return { band, ring };
}

let poolTexture: THREE.CanvasTexture | null = null;
/** A soft cone of light on the ground in front of a machine, for night. Faces +X like the models. */
export function buildHeadlights(): THREE.Group {
  if (!poolTexture) {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 64;
    const g = c.getContext("2d")!;
    const grad = g.createRadialGradient(8, 32, 2, 8, 32, 120);
    grad.addColorStop(0, "rgba(255,240,200,0.95)");
    grad.addColorStop(0.45, "rgba(255,230,180,0.35)");
    grad.addColorStop(1, "rgba(255,220,160,0)");
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(0, 26);
    g.lineTo(128, 0);
    g.lineTo(128, 64);
    g.lineTo(0, 38);
    g.closePath();
    g.fill();
    poolTexture = new THREE.CanvasTexture(c);
    poolTexture.colorSpace = THREE.SRGBColorSpace;
  }
  const group = new THREE.Group();
  const pool = new THREE.Mesh(
    new THREE.PlaneGeometry(4.2, 2.1),
    new THREE.MeshBasicMaterial({ map: poolTexture, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.85 }),
  );
  pool.rotation.x = -Math.PI / 2;
  pool.position.set(0.7 + 2.1, 0.08, 0);
  pool.renderOrder = 3;
  group.add(pool);
  for (const z of [-0.32, 0.32]) {
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), new THREE.MeshBasicMaterial({ color: 0xfff4d8 }));
    lamp.position.set(0.72, 0.55, z);
    group.add(lamp);
  }
  group.visible = false;
  return group;
}

export const MATERIAL_COLORS: Record<string, number> = { gravel: PALETTE.gravel, sand: PALETTE.sand, rock: PALETTE.rock };

function box(w: number, h: number, d: number, m: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function wheel(r: number, w: number, x: number, z: number, y = r): THREE.Mesh {
  const g = new THREE.CylinderGeometry(r, r, w, 14);
  g.rotateX(Math.PI / 2);
  const m = new THREE.Mesh(g, MATS.tyre);
  m.position.set(x, y, z);
  m.castShadow = true;
  return m;
}

/** A group whose origin is a pivot point. */
function pivot(x: number, y: number, z: number): THREE.Group {
  const g = new THREE.Group();
  g.position.set(x, y, z);
  return g;
}

export interface MachineModel {
  root: THREE.Group;
  /** Apply articulation and load from simulation state. */
  pose(art: Articulation, load: { material: string; tonnes: number } | null, capacity: number, time: number, speed: number): void;
  /** Colour the status ring. */
  ring: THREE.Mesh;
  wheels: THREE.Mesh[];
  /** A truck's tipping bed, in its own (unscaled) coordinates: markings on it tip with it. */
  bed?: THREE.Object3D;
}

function statusRing(radius: number): THREE.Mesh {
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(radius * 0.86, radius, 40),
    new THREE.MeshBasicMaterial({ color: 0x3ddc97, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.03;
  ring.renderOrder = 2;
  return ring;
}

// ------------------------------------------------------------------- truck

function buildTruck(): MachineModel {
  const root = new THREE.Group();
  const s = 0.8; // overall scale (a little under real size so queued trucks don't overlap)
  const g = new THREE.Group();
  g.scale.setScalar(s);
  root.add(g);
  // Chassis
  g.add(box(1.05, 0.12, 0.42, MATS.black, 0, 0.3, 0));
  // Cab + engine at front (+X)
  g.add(box(0.26, 0.22, 0.5, MATS.body, 0.42, 0.47, 0));
  g.add(box(0.18, 0.2, 0.22, MATS.body, 0.42, 0.68, 0.12));
  g.add(box(0.02, 0.12, 0.18, MATS.glass, 0.52, 0.7, 0.12));
  g.add(box(0.03, 0.05, 0.06, MATS.light, 0.56, 0.46, 0.18));
  g.add(box(0.03, 0.05, 0.06, MATS.light, 0.56, 0.46, -0.18));
  // Tipping bed, hinged at the rear
  const bedPivot = pivot(-0.5, 0.38, 0);
  const bed = new THREE.Group();
  bed.position.set(0.36, 0, 0);
  bed.add(box(0.74, 0.05, 0.52, MATS.body, 0, 0.03, 0));
  bed.add(box(0.74, 0.22, 0.04, MATS.body, 0, 0.14, 0.26));
  bed.add(box(0.74, 0.22, 0.04, MATS.body, 0, 0.14, -0.26));
  bed.add(box(0.05, 0.3, 0.52, MATS.body, 0.37, 0.18, 0));
  bed.add(box(0.12, 0.04, 0.52, MATS.body, 0.42, 0.33, 0)); // canopy lip over cab
  const loadMesh = new THREE.Mesh(new THREE.ConeGeometry(0.3, 0.2, 7), mat(PALETTE.gravel, { roughness: 1 }));
  loadMesh.scale.set(1.15, 1, 0.75);
  loadMesh.position.set(0, 0.14, 0);
  loadMesh.castShadow = true;
  bed.add(loadMesh);
  bedPivot.add(bed);
  g.add(bedPivot);
  // Wheels: front axle + two rear axles
  const wheels = [wheel(0.16, 0.1, 0.36, 0.24), wheel(0.16, 0.1, 0.36, -0.24), wheel(0.16, 0.1, -0.2, 0.24), wheel(0.16, 0.1, -0.2, -0.24), wheel(0.16, 0.1, -0.4, 0.24), wheel(0.16, 0.1, -0.4, -0.24)];
  for (const w of wheels) g.add(w);
  const ring = statusRing(0.62);
  root.add(ring);
  const loadMat = loadMesh.material as THREE.MeshStandardMaterial;
  return {
    root,
    ring,
    wheels,
    bed,
    pose(art, load, capacity) {
      bedPivot.rotation.z = art.bed * 0.85;
      const frac = load ? Math.min(1, load.tonnes / capacity) : 0;
      loadMesh.visible = frac > 0.01 && art.bed < 0.5;
      loadMesh.scale.set(1.15 * (0.6 + 0.4 * frac), 0.3 + frac * 1.2, 0.75 * (0.6 + 0.4 * frac));
      if (load) loadMat.color.setHex(MATERIAL_COLORS[load.material] ?? PALETTE.gravel);
    },
  };
}

// ------------------------------------------------------------------ loader

function buildLoader(): MachineModel {
  const root = new THREE.Group();
  const g = new THREE.Group();
  g.scale.setScalar(0.85);
  root.add(g);
  // Rear body (engine + counterweight) and front frame (articulated look)
  g.add(box(0.42, 0.26, 0.42, MATS.body, -0.2, 0.36, 0));
  g.add(box(0.1, 0.22, 0.4, MATS.bodyDark, -0.43, 0.32, 0));
  g.add(box(0.3, 0.16, 0.34, MATS.body, 0.16, 0.32, 0));
  // Cab
  g.add(box(0.24, 0.3, 0.3, MATS.black, -0.05, 0.64, 0));
  g.add(box(0.2, 0.22, 0.31, MATS.glass, -0.04, 0.64, 0));
  g.add(box(0.28, 0.03, 0.34, MATS.body, -0.05, 0.8, 0));
  g.add(box(0.04, 0.05, 0.06, MATS.light, 0.08, 0.78, 0.13));
  // Lift arms pivot near the cab front
  const armPivot = pivot(0.12, 0.5, 0);
  const armL = box(0.5, 0.06, 0.05, MATS.bodyDark, 0.25, 0, 0.17);
  const armR = box(0.5, 0.06, 0.05, MATS.bodyDark, 0.25, 0, -0.17);
  armPivot.add(armL, armR);
  const bucketPivot = pivot(0.5, 0, 0);
  const bucket = new THREE.Group();
  bucket.add(box(0.06, 0.24, 0.56, MATS.steel, 0.02, -0.06, 0));
  bucket.add(box(0.2, 0.04, 0.56, MATS.steel, 0.11, -0.17, 0));
  bucket.add(box(0.16, 0.2, 0.03, MATS.steel, 0.09, -0.07, 0.27));
  bucket.add(box(0.16, 0.2, 0.03, MATS.steel, 0.09, -0.07, -0.27));
  const scoop = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.12, 6), mat(PALETTE.gravel, { roughness: 1 }));
  scoop.scale.set(0.8, 1, 1.6);
  scoop.position.set(0.12, -0.08, 0);
  bucket.add(scoop);
  bucketPivot.add(bucket);
  armPivot.add(bucketPivot);
  g.add(armPivot);
  const wheels = [wheel(0.2, 0.12, 0.2, 0.25), wheel(0.2, 0.12, 0.2, -0.25), wheel(0.2, 0.12, -0.28, 0.25), wheel(0.2, 0.12, -0.28, -0.25)];
  for (const w of wheels) g.add(w);
  const ring = statusRing(0.55);
  root.add(ring);
  return {
    root,
    ring,
    wheels,
    pose(art) {
      // arm 0 = lowered, 1 = raised high
      armPivot.rotation.z = -0.55 + art.arm * 1.35;
      // bucket 0 = level, 1 = curled back (holding material)
      bucketPivot.rotation.z = -armPivot.rotation.z * 0.7 + art.bucket * 0.7 - (art.arm > 0.85 && art.bucket < 0.5 ? 0.8 : 0);
      scoop.visible = art.bucket > 0.5;
    },
  };
}

// --------------------------------------------------------------- excavator

function buildExcavator(): MachineModel {
  const root = new THREE.Group();
  const g = new THREE.Group();
  g.scale.setScalar(0.85);
  root.add(g);
  // Tracks
  g.add(box(0.8, 0.16, 0.16, MATS.black, 0, 0.1, 0.24));
  g.add(box(0.8, 0.16, 0.16, MATS.black, 0, 0.1, -0.24));
  g.add(box(0.5, 0.08, 0.34, MATS.black, 0, 0.18, 0));
  // Upper house on a swing pivot
  const house = pivot(0, 0.22, 0);
  house.add(box(0.6, 0.22, 0.5, MATS.body, -0.08, 0.13, 0));
  house.add(box(0.14, 0.24, 0.5, MATS.bodyDark, -0.38, 0.12, 0));
  house.add(box(0.22, 0.28, 0.2, MATS.black, 0.1, 0.36, 0.14));
  house.add(box(0.19, 0.22, 0.21, MATS.glass, 0.12, 0.37, 0.14));
  // Boom -> stick -> bucket
  const boom = pivot(0.18, 0.2, -0.06);
  boom.add(box(0.75, 0.09, 0.09, MATS.body, 0.37, 0, 0));
  const stick = pivot(0.74, 0, 0);
  stick.add(box(0.5, 0.07, 0.07, MATS.bodyDark, 0.25, 0, 0));
  const bucketPivot = pivot(0.5, 0, 0);
  const bucket = new THREE.Group();
  bucket.add(box(0.16, 0.05, 0.22, MATS.steel, 0.06, -0.06, 0));
  bucket.add(box(0.05, 0.16, 0.22, MATS.steel, 0.13, -0.02, 0));
  bucketPivot.add(bucket);
  stick.add(bucketPivot);
  boom.add(stick);
  house.add(boom);
  g.add(house);
  const ring = statusRing(0.6);
  root.add(ring);
  return {
    root,
    ring,
    wheels: [],
    pose(art) {
      house.rotation.y = art.swing * 1.6;
      boom.rotation.z = 0.15 + art.arm * 0.55;
      stick.rotation.z = -1.4 + art.arm * 0.6;
      bucketPivot.rotation.z = -0.6 + art.bucket * 1.4;
    },
  };
}

// ------------------------------------------------------------------- drone

function buildDrone(): MachineModel {
  const root = new THREE.Group();
  const g = new THREE.Group();
  root.add(g);
  g.add(box(0.22, 0.07, 0.22, MATS.drone));
  g.add(box(0.06, 0.04, 0.06, MATS.light, 0.11, 0, 0));
  const rotors: THREE.Mesh[] = [];
  for (const [x, z] of [
    [0.2, 0.2],
    [0.2, -0.2],
    [-0.2, 0.2],
    [-0.2, -0.2],
  ] as const) {
    const arm = box(0.28, 0.025, 0.03, MATS.drone, x / 2, 0, z / 2);
    arm.rotation.y = Math.atan2(-z, x);
    g.add(arm);
    const rotor = new THREE.Mesh(new THREE.CircleGeometry(0.11, 16), MATS.rotor);
    rotor.rotation.x = -Math.PI / 2;
    rotor.position.set(x, 0.05, z);
    g.add(rotor);
    rotors.push(rotor);
  }
  const cam = new THREE.Mesh(new THREE.SphereGeometry(0.04, 8, 6), MATS.black);
  cam.position.set(0.08, -0.05, 0);
  g.add(cam);
  // Drawn about twice true scale so it reads from the default camera.
  g.scale.setScalar(2.2);
  // At altitude the sun throws its shadow cells away, where it reads as a second drone;
  // the scene draws a soft spot straight below instead.
  g.traverse((o) => {
    o.castShadow = false;
  });
  const ring = statusRing(0.4);
  ring.visible = false;
  root.add(ring);
  return {
    root,
    ring,
    wheels: [],
    pose(_art, _load, _cap, time) {
      for (const r of rotors) r.rotation.z = time * 40;
      g.position.y = Math.sin(time * 2) * 0.05;
    },
  };
}

export function buildMachineModel(kind: MachineKind): MachineModel {
  switch (kind) {
    case "truck":
      return buildTruck();
    case "loader":
      return buildLoader();
    case "excavator":
      return buildExcavator();
    case "drone":
      return buildDrone();
    case "water":
      return buildWaterTruck();
  }
}

/** Manned water truck: white cab, a steel tank and a spray bar at the back. */
function buildWaterTruck(): MachineModel {
  const root = new THREE.Group();
  const g = new THREE.Group();
  g.scale.setScalar(0.8);
  root.add(g);
  const white = mat(PALETTE.white, { roughness: 0.5 });
  const blue = mat(0x2f6fb3, { roughness: 0.5 });
  g.add(box(1.0, 0.12, 0.42, MATS.black, 0, 0.3, 0));
  g.add(box(0.28, 0.3, 0.5, white, 0.4, 0.5, 0));
  g.add(box(0.02, 0.14, 0.4, MATS.glass, 0.55, 0.56, 0));
  g.add(box(0.03, 0.05, 0.06, MATS.light, 0.55, 0.42, 0.18));
  g.add(box(0.03, 0.05, 0.06, MATS.light, 0.55, 0.42, -0.18));
  const tankGeo = new THREE.CylinderGeometry(0.22, 0.22, 0.66, 14);
  tankGeo.rotateZ(Math.PI / 2);
  const tank = new THREE.Mesh(tankGeo, MATS.steel);
  tank.position.set(-0.13, 0.58, 0);
  tank.castShadow = true;
  g.add(tank);
  g.add(box(0.04, 0.04, 0.5, blue, -0.5, 0.32, 0)); // spray bar
  // A roof beacon: manned vehicles carry one.
  const beacon = box(0.06, 0.06, 0.06, mat(0xffa21a, { emissive: 0xff8a00, emissiveIntensity: 0.9 }), 0.4, 0.68, 0);
  g.add(beacon);
  const wheels = [wheel(0.15, 0.1, 0.34, 0.24), wheel(0.15, 0.1, 0.34, -0.24), wheel(0.15, 0.1, -0.3, 0.24), wheel(0.15, 0.1, -0.3, -0.24)];
  for (const w of wheels) g.add(w);
  const ring = statusRing(0.6);
  root.add(ring);
  return {
    root,
    ring,
    wheels,
    pose(_art, _load, _cap, time) {
      beacon.visible = Math.sin(time * 9) > -0.2;
    },
  };
}

// ------------------------------------------------------------------ people

export function buildPerson(): THREE.Group {
  const g = new THREE.Group();
  const vest = mat(0xff6b1a, { emissive: 0x401500 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.16, 4, 8), vest);
  body.position.y = 0.2;
  body.castShadow = true;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), mat(0xe0b48f));
  head.position.y = 0.36;
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.055, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat(0xffffff));
  helmet.position.y = 0.37;
  const legs = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.08), mat(0x2c3e66));
  legs.position.y = 0.06;
  g.add(body, head, helmet, legs);
  return g;
}

// -------------------------------------------------------------- structures

export function buildCrusher(): THREE.Group {
  const g = new THREE.Group();
  const steel = mat(0x5a6470, { metalness: 0.4, roughness: 0.5 });
  const accent = mat(PALETTE.yellow);
  g.add(box(3.2, 1.6, 4.2, steel, 0, 0.8, 0));
  g.add(box(3.3, 0.12, 4.3, accent, 0, 1.62, 0));
  // Hopper facing the tipping bay (west, -X)
  const hopper = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 0.5, 0.9, 4, 1, true), mat(0x3d4550, { side: THREE.DoubleSide }));
  hopper.rotation.y = Math.PI / 4;
  hopper.position.set(-1.5, 1.9, 0);
  hopper.castShadow = true;
  g.add(hopper);
  // Conveyor
  const conveyor = box(5, 0.12, 0.5, mat(0x2b2f36), 2.4, 2.2, 1.6);
  conveyor.rotation.z = 0.35;
  g.add(conveyor);
  // Stack
  const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.22, 1.6, 10), steel);
  stack.position.set(0.8, 2.4, -1.2);
  g.add(stack);
  return g;
}

export function buildWorkshop(): THREE.Group {
  const g = new THREE.Group();
  g.add(box(3.8, 1.2, 3.8, mat(0xd7dde3), 0, 0.6, 0));
  const roof = box(4, 0.15, 4, mat(0x3f4a57), 0, 1.25, 0);
  g.add(roof);
  g.add(box(0.06, 0.8, 1.6, mat(0x2b2f36), -1.92, 0.4, 0));
  return g;
}
