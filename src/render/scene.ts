/**
 * Three.js view of the simulation. Read-only: it never mutates the sim.
 * Machines are interpolated between fixed simulation ticks for smooth motion.
 */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { type Cell, Terrain, cellKey } from "../sim/grid";
import type { Simulation } from "../sim/simulation";
import type { Machine, MachineState } from "../sim/types";
import { type MachineModel, buildCrusher, buildElectricBadge, buildHeadlights, buildMachineModel, buildPerson, buildWorkshop, setLampsBright } from "./models";
import { roundedLine, roundedPose } from "./smoothing";
import { type TerrainView, buildBoulders, createTerrain, elevation } from "./terrain";

export interface Layers {
  paths: boolean;
  sensors: boolean;
  freshness: boolean;
  tracks: boolean;
  reservations: boolean;
  labels: boolean;
  /** "Machine's eye": the selected machine's own sensor view. */
  eye: boolean;
  /** Draw the world as the fleet believes it: no ground truth for people or unseen debris. */
  belief: boolean;
}

/** One box drawn over the machine's-eye inset, in inset pixels. */
export interface EyeBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** correct | misclassified | ghost | missed | occluded */
  kind: string;
  text: string;
}

export const STATE_COLORS: Record<MachineState, number> = {
  idle: 0x9aa4af,
  parked: 0x6c7680,
  driving: 0x3ddc97,
  queued: 0xf2c14e,
  waiting_load: 0xf2c14e,
  loading: 0x4fb3ff,
  dumping: 0x4fb3ff,
  digging: 0x4fb3ff,
  flying: 0x3ddc97,
  estop: 0xff4d4f,
  awaiting_decision: 0xb38cff,
  awaiting_operator: 0xff5fd2,
  broken: 0xff4d4f,
  nolink: 0xff9f43,
  manual: 0x00d1b2,
  refueling: 0x4fb3ff,
  servicing: 0x4fb3ff,
};

const MACHINE_COLORS: Record<string, number> = {
  T1: 0x4fb3ff,
  T2: 0x3ddc97,
  T3: 0xf2c14e,
  T4: 0xff8a5b,
  L1: 0xb38cff,
  L2: 0xff5fd2,
  X1: 0x7ee0ff,
  D1: 0xffffff,
  W1: 0x9be7ff,
};

interface MachineView {
  model: MachineModel;
  label: CSS2DObject;
  labelEl: HTMLDivElement;
  path: THREE.Line;
  sensor: THREE.Mesh;
  prev: { x: number; y: number; h: number; alt: number };
  wheelSpin: number;
  /** Heading as drawn: eases toward the target so leaving a curve never snaps. */
  shownHeading: number;
  /** A soft spot on the ground under a flying machine, so its position reads from above. */
  groundShadow?: THREE.Mesh;
  /** Lamps and a pool of light on the ground, shown at night (ground machines). */
  headlights?: THREE.Group;
  /** Battery-electric trucks: green band, and a ring while charging. */
  electric?: { band: THREE.Group; ring: THREE.Mesh };
}

export interface PickResult {
  cell: Cell | null;
  machineId: string | null;
}

export class SceneView {
  readonly renderer: THREE.WebGLRenderer;
  readonly labels: CSS2DRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  layers: Layers = { paths: true, sensors: false, freshness: false, tracks: true, reservations: false, labels: true, eye: false, belief: false };
  selected: string | null = null;
  follow = false;
  private zoomTarget: number | null = null;
  private framed = false;

  private sim: Simulation;
  private terrain!: TerrainView;
  private readonly machineViews = new Map<string, MachineView>();
  private readonly people = new Map<string, THREE.Group>();
  private readonly pileMeshes = new Map<string, THREE.Mesh>();
  private readonly overlay = new THREE.Group();
  private readonly dynamicTerrain = new THREE.Group();
  private readonly trackGroup = new THREE.Group();
  private readonly hoverMarker: THREE.Mesh;
  private readonly raycaster = new THREE.Raycaster();
  private terrainSignature = "";
  private lastShade = -1;
  private time = 0;
  /** Inset element the machine's-eye camera draws into (its rect, over the canvas). */
  eyeFrame: HTMLElement | null = null;
  /** Called after each eye render with the boxes to draw over the inset. */
  onEyeBoxes: ((boxes: EyeBox[]) => void) | null = null;
  private readonly eyeCamera = new THREE.PerspectiveCamera(70, 1.6, 0.25, 60);
  private readonly eyeCells: THREE.InstancedMesh;
  private readonly eyeDummy = new THREE.Object3D();
  /** Airborne dust: tinted fog plus drifting particles, both scaled by sim.dust. */
  private readonly dustPoints: THREE.Points;
  private dustShown = -1;
  /** Rain streaks, and the lights that dim at night. */
  private readonly rainLines: THREE.LineSegments;
  private readonly hemi: THREE.HemisphereLight;
  private readonly sun: THREE.DirectionalLight;
  private weatherKey = "";

  constructor(
    private readonly container: HTMLElement,
    sim: Simulation,
  ) {
    this.sim = sim;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    const canvas = this.renderer.domElement;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "3D view of the quarry and the fleet. The fleet and task panels list the same information as text.");
    container.appendChild(canvas);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = "label-layer";
    container.appendChild(this.labels.domElement);

    this.scene.background = new THREE.Color(0x1b2027);
    this.scene.fog = new THREE.Fog(0x1b2027, 60, 120);
    this.dustPoints = makeDust();
    this.scene.add(this.dustPoints);
    this.rainLines = makeRain();
    this.scene.add(this.rainLines);

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 400);
    this.camera.position.set(24, 30, 50);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(24, 0, 15);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = 1.32;
    this.controls.minDistance = 6;
    this.controls.maxDistance = 140;
    this.controls.addEventListener("start", () => (this.zoomTarget = null));
    this.controls.update();

    const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a3f30, 1.1);
    this.hemi = hemi;
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff1d6, 2.2);
    this.sun = sun;
    sun.position.set(10, 40, -10);
    sun.target.position.set(24, 0, 16);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera;
    sc.left = -34;
    sc.right = 34;
    sc.top = 30;
    sc.bottom = -30;
    sc.near = 5;
    sc.far = 90;
    sun.shadow.bias = -0.0005;
    this.scene.add(sun, sun.target);

    this.hoverMarker = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.06, 1),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.25, depthWrite: false }),
    );
    this.hoverMarker.visible = false;
    this.eyeCells = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.94, 0.05, 0.94),
      new THREE.MeshBasicMaterial({ color: 0x7ee0ff, transparent: true, opacity: 0.3, depthWrite: false }),
      700,
    );
    this.eyeCells.frustumCulled = false;
    this.eyeCells.renderOrder = 2;
    this.eyeCells.count = 0;
    this.scene.add(this.eyeCells);
    this.scene.add(this.hoverMarker, this.overlay, this.dynamicTerrain, this.trackGroup);

    this.build();
    this.resize();
    new ResizeObserver(() => this.resize()).observe(container);
  }

  /** Swap to a new simulation instance (reset / replay). */
  setSimulation(sim: Simulation): void {
    this.sim = sim;
    for (const v of this.machineViews.values()) {
      this.scene.remove(v.model.root, v.path, v.sensor);
      if (v.groundShadow) this.scene.remove(v.groundShadow);
      v.label.element.remove();
    }
    this.machineViews.clear();
    for (const p of this.people.values()) this.scene.remove(p);
    this.people.clear();
    this.scene.remove(this.terrain.mesh);
    for (const m of this.pileMeshes.values()) this.scene.remove(m);
    this.pileMeshes.clear();
    this.overlay.clear();
    this.dynamicTerrain.clear();
    this.terrainSignature = "";
    this.build();
  }

  private build(): void {
    const sim = this.sim;
    this.terrain = createTerrain(sim);
    this.scene.add(this.terrain.mesh);

    // Water surface over the pond's cells.
    const wet: Array<{ x: number; y: number }> = [];
    for (let y = 0; y < sim.truth.height; y++) for (let x = 0; x < sim.truth.width; x++) if (sim.truth.get(x, y) === Terrain.Water) wet.push({ x, y });
    if (wet.length) {
      const wx0 = Math.min(...wet.map((c) => c.x));
      const wx1 = Math.max(...wet.map((c) => c.x)) + 1;
      const wy0 = Math.min(...wet.map((c) => c.y));
      const wy1 = Math.max(...wet.map((c) => c.y)) + 1;
      const water = new THREE.Mesh(
        new THREE.PlaneGeometry(wx1 - wx0 + 1, wy1 - wy0),
        new THREE.MeshStandardMaterial({ color: 0x2f5566, transparent: true, opacity: 0.88, roughness: 0.25, metalness: 0.1 }),
      );
      water.rotation.x = -Math.PI / 2;
      water.position.set((wx0 + wx1) / 2, -0.25, (wy0 + wy1) / 2);
      this.overlay.add(water);
    }

    // Structures.
    const centre = (cells: Array<{ x: number; y: number }>) => ({
      x: (Math.min(...cells.map((c) => c.x)) + Math.max(...cells.map((c) => c.x)) + 1) / 2,
      z: (Math.min(...cells.map((c) => c.y)) + Math.max(...cells.map((c) => c.y)) + 1) / 2,
    });
    const crusherDef = sim.site.dumps.find((d) => d.id === "crusher");
    if (crusherDef) {
      const c = centre(crusherDef.cells);
      const crusher = buildCrusher();
      crusher.position.set(c.x, 0, c.z);
      this.overlay.add(crusher);
    }
    const ws = sim.site.look.workshop;
    const workshop = buildWorkshop();
    workshop.position.set((ws.x0 + ws.x1 + 1) / 2, 0, (ws.y0 + ws.y1 + 1) / 2);
    this.overlay.add(workshop);
    // Fuel bay: a canopy over the pumps at the end of the spur.
    if (sim.site.fuelBay.length) {
      const bay = new THREE.Group();
      const xs = sim.site.fuelBay.map((c) => c.x + 0.5);
      const zs = sim.site.fuelBay.map((c) => c.y + 0.5);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const cz = Math.max(...zs) + 0.55;
      const width = Math.max(...xs) - Math.min(...xs) + 1.2;
      const steel = new THREE.MeshStandardMaterial({ color: 0xb9c0c8, roughness: 0.5, metalness: 0.4 });
      const canopy = new THREE.Mesh(new THREE.BoxGeometry(width, 0.08, 1.4), new THREE.MeshStandardMaterial({ color: 0x2f6fb3, roughness: 0.6 }));
      canopy.position.set(cx, 1.35, cz - 0.5);
      canopy.castShadow = true;
      bay.add(canopy);
      for (const x of xs) {
        const pump = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.6, 0.18), steel);
        pump.position.set(x, 0.3, cz);
        pump.castShadow = true;
        bay.add(pump);
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.35, 0.06), steel);
        post.position.set(x, 0.68, cz + 0.1);
        bay.add(post);
      }
      bay.position.y = elevation(cx, cz);
      this.overlay.add(bay);
      this.addTextLabel("Fuel", cx, elevation(cx, cz) + 1.9, cz - 0.5, "site-label");
    }
    const spoilDef = sim.site.dumps.find((d) => d.id === "spoil");
    if (spoilDef) {
      const c = centre(spoilDef.cells);
      const spoil = new THREE.Mesh(
        new THREE.ConeGeometry(2.4, 1.6, 9),
        new THREE.MeshStandardMaterial({ color: 0x7a6650, flatShading: true, roughness: 1 }),
      );
      spoil.position.set(c.x - 0.2, 0.8, c.z);
      spoil.scale.set(1, 1, 1.3);
      spoil.castShadow = true;
      spoil.receiveShadow = true;
      this.overlay.add(spoil);
    }

    // Piles.
    for (const p of sim.piles) {
      const color = p.def.material === "sand" ? 0xd8b878 : p.def.material === "rock" ? 0x6f5f52 : 0x9a9690;
      const mesh = new THREE.Mesh(new THREE.ConeGeometry(1.7, 1.6, 10), new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 1 }));
      let cx = 0;
      let cy = 0;
      for (const c of p.def.cells) {
        cx += c.x + 0.5;
        cy += c.y + 0.5;
      }
      cx /= p.def.cells.length;
      cy /= p.def.cells.length;
      mesh.position.set(cx, elevation(cx, cy), cy);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
      this.pileMeshes.set(p.def.id, mesh);
      this.addTextLabel(`Pile ${p.def.id}`, cx, elevation(cx, cy) + 2, cy, "site-label");
    }
    for (const l of sim.site.look.labels) this.addTextLabel(l.text, l.x, l.h, l.z, "site-label");

    // No-go zones and corridor indicator are rebuilt each frame in overlays.
    for (const m of sim.machines) this.addMachine(m);
  }

  private addTextLabel(text: string, x: number, y: number, z: number, cls: string): void {
    const el = document.createElement("div");
    el.className = cls;
    el.textContent = text;
    const obj = new CSS2DObject(el);
    obj.position.set(x, y, z);
    this.overlay.add(obj);
  }

  private addMachine(m: Machine): void {
    const model = buildMachineModel(m.kind);
    this.scene.add(model.root);
    const labelEl = document.createElement("div");
    labelEl.className = "machine-label";
    labelEl.textContent = m.id;
    const label = new CSS2DObject(labelEl);
    label.position.set(0, m.kind === "drone" ? 0.4 : 1.15, 0);
    model.root.add(label);
    let groundShadow: THREE.Mesh | undefined;
    if (m.spec.flies) {
      groundShadow = new THREE.Mesh(new THREE.CircleGeometry(0.55, 24), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false }));
      groundShadow.rotation.x = -Math.PI / 2;
      groundShadow.renderOrder = 2;
      this.scene.add(groundShadow);
    }
    labelEl.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (this.onLabelDown?.(m.id, e)) return; // a drag may follow; the click selects on release
      this.selected = m.id;
      this.onSelect?.(m.id);
    });

    const color = MACHINE_COLORS[m.id] ?? 0xffffff;
    const path = new THREE.Line(
      new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array(3 * 256), 3)),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85, depthTest: false }),
    );
    path.renderOrder = 5;
    path.frustumCulled = false;
    this.scene.add(path);

    const range = m.spec.sensorRange;
    const fov = m.spec.sensorFov;
    const sensorGeo = new THREE.CircleGeometry(range, 40, -fov / 2, fov);
    sensorGeo.rotateX(-Math.PI / 2);
    const sensor = new THREE.Mesh(
      sensorGeo,
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide }),
    );
    sensor.renderOrder = 3;
    this.scene.add(sensor);
    let headlights: THREE.Group | undefined;
    if (!m.spec.flies) {
      headlights = buildHeadlights();
      headlights.visible = this.sim.night;
      model.root.add(headlights);
    }
    let electric: MachineView["electric"];
    if (m.kind === "truck") {
      electric = buildElectricBadge();
      (model.bed ?? model.root).add(electric.band);
      model.root.add(electric.ring);
    }

    this.machineViews.set(m.id, {
      model,
      label,
      labelEl,
      path,
      sensor,
      prev: { x: m.pos.x, y: m.pos.y, h: m.heading, alt: m.altitude },
      wheelSpin: 0,
      shownHeading: m.heading,
      groundShadow,
      headlights,
      electric,
    });
  }

  onSelect: ((id: string | null) => void) | null = null;
  /** A machine's label was pressed: the start of dragging it somewhere. */
  onLabelDown: ((id: string, e: PointerEvent) => boolean) | null = null;

  /** Record positions before a simulation step, for interpolation. */
  snapshot(): void {
    for (const m of this.sim.machines) {
      const v = this.machineViews.get(m.id);
      if (v) v.prev = { x: m.pos.x, y: m.pos.y, h: m.heading, alt: m.altitude };
    }
  }

  private resize(): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (!this.framed) {
      this.framed = true;
      this.resetCamera();
    }
  }

  // ----------------------------------------------------------------- frame

  render(alpha: number, dtSeconds: number): void {
    const sim = this.sim;
    this.time += dtSeconds;
    this.syncTerrain();
    if ((sim.tick !== this.lastShade && sim.tick % 5 === 0) || this.lastShade === -1) {
      this.terrain.shade(sim, this.layers.freshness || this.layers.belief);
      this.lastShade = sim.tick;
    }
    for (const [id, mesh] of this.pileMeshes) {
      const p = sim.pile(id)!;
      const f = p.tonnes / p.initialTonnes;
      mesh.visible = f > 0.005;
      mesh.scale.set(0.45 + 0.55 * Math.sqrt(f), 0.25 + 0.75 * f, 0.45 + 0.55 * Math.sqrt(f));
      mesh.position.y = elevation(mesh.position.x, mesh.position.z) + 0.8 * (0.25 + 0.75 * f);
    }
    this.updateMachines(alpha, dtSeconds);
    this.updatePeople(dtSeconds);
    this.updateDust(dtSeconds);
    this.updateOverlays();

    if (this.zoomTarget !== null) {
      const offset = this.camera.position.clone().sub(this.controls.target);
      const len = offset.length();
      const next = len + (this.zoomTarget - len) * (1 - Math.exp(-dtSeconds * 4));
      this.camera.position.copy(this.controls.target).add(offset.setLength(next));
      if (Math.abs(next - this.zoomTarget) < 0.3) this.zoomTarget = null;
    }
    if (this.follow && this.selected) {
      const v = this.machineViews.get(this.selected);
      if (v) {
        const p = v.model.root.position;
        const delta = new THREE.Vector3(p.x, p.y, p.z).sub(this.controls.target).multiplyScalar(1 - Math.exp(-dtSeconds * 5));
        this.controls.target.add(delta);
        this.camera.position.add(delta);
      }
    }
    this.controls.update();
    this.updateEyeFootprint();
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
    this.renderEye();
  }

  /** The machine the eye view looks through, if the layer is on and one is selected. */
  /** Sky, fog and lights for dust, rain and night together. */
  private updateWeather(dt: number): void {
    const { dust: d, rain: r, night } = this.sim;
    const key = `${d}:${r}:${night}`;
    if (key !== this.weatherKey) {
      this.weatherKey = key;
      const fog = this.scene.fog as THREE.Fog;
      const bg = this.scene.background as THREE.Color;
      bg.setHex(night ? NIGHT_SKY : CLEAR_SKY)
        .lerp(new THREE.Color(DUST_COLOR), d * (night ? 0.2 : 0.55))
        .lerp(new THREE.Color(night ? NIGHT_RAIN : RAIN_COLOR), r * 0.5);
      fog.color.copy(bg);
      fog.near = Math.min(60 - 48 * d, 60 - 35 * r, night ? 30 : 60);
      fog.far = Math.min(120 - 72 * d, 120 - 55 * r, night ? 85 : 120);
      // Overcast and night dim the sun; at night a faint blue moon and the machines' own lights.
      const overcast = 1 - (night ? 0.2 : 0.45) * r;
      this.hemi.intensity = (night ? 0.6 : 1.1) * overcast;
      this.hemi.color.setHex(night ? 0x6f86b8 : 0xcfe3ff);
      this.sun.intensity = (night ? 1.0 : 2.2) * overcast;
      this.sun.color.setHex(night ? 0x9fb4e0 : 0xfff1d6);
      setLampsBright(night);
      for (const v of this.machineViews.values()) if (v.headlights) v.headlights.visible = night;
      (this.rainLines.material as THREE.LineBasicMaterial).opacity = 0.18 + 0.4 * r;
      this.rainLines.visible = r > 0;
      this.rainLines.geometry.setDrawRange(0, Math.round(RAIN_DROPS * Math.max(0.25, r)) * 2);
    }
    if (this.rainLines.visible) {
      // Fall, slant with the wind, and wrap.
      const pos = this.rainLines.geometry.getAttribute("position") as THREE.BufferAttribute;
      const a = pos.array as Float32Array;
      const fall = dt * 14;
      for (let i = 0; i < a.length; i += 6) {
        let y = a[i + 1]! - fall;
        let x = a[i]! + fall * 0.12;
        if (y < -0.5) y += 9;
        if (x > 49) x -= 50;
        a[i] = x;
        a[i + 1] = y;
        a[i + 3] = x + 0.05;
        a[i + 4] = y + 0.45;
      }
      pos.needsUpdate = true;
    }
  }

  private updateDust(dt: number): void {
    this.updateWeather(dt);
    const d = this.sim.dust;
    if (d !== this.dustShown) {
      this.dustShown = d;
      (this.dustPoints.material as THREE.PointsMaterial).opacity = 0.55 * d;
      this.dustPoints.visible = d > 0;
    }
    if (!this.dustPoints.visible) return;
    // Drift with the wind and wrap around the site.
    const pos = this.dustPoints.geometry.getAttribute("position") as THREE.BufferAttribute;
    const a = pos.array as Float32Array;
    for (let i = 0; i < a.length; i += 3) {
      a[i] = a[i]! + dt * (1.6 + (i % 7) * 0.15);
      if (a[i]! > 49) a[i] = a[i]! - 50;
      a[i + 1] = a[i + 1]! + Math.sin(this.time * 0.7 + i) * dt * 0.05;
    }
    pos.needsUpdate = true;
  }

  private eyeMachine(): Machine | null {
    if (!this.layers.eye || !this.selected) return null;
    return this.sim.machine(this.selected) ?? null;
  }

  /** Tint the cells the selected machine saw in its last scan (range, field of view and line of sight). */
  private updateEyeFootprint(): void {
    const m = this.eyeMachine();
    const rec = m && !m.broken ? this.sim.world.lastScans.get(m.id) : undefined;
    if (!rec) {
      this.eyeCells.count = 0;
      return;
    }
    let n = 0;
    for (const k of rec.visible) {
      if (n >= 700) break;
      const x = k % 4096;
      const y = Math.floor(k / 4096);
      this.eyeDummy.position.set(x + 0.5, Math.max(elevation(x + 0.5, y + 0.5), this.topAt({ x, y })) + 0.07, y + 0.5);
      this.eyeDummy.updateMatrix();
      this.eyeCells.setMatrixAt(n++, this.eyeDummy.matrix);
    }
    this.eyeCells.count = n;
    this.eyeCells.instanceMatrix.needsUpdate = true;
  }

  /**
   * Draw the selected machine's viewpoint into the inset rectangle: a camera on
   * the cab looking along the heading (the drone looks straight down). Overlays,
   * the machine itself and the planning layers are hidden, so the inset shows
   * the raw scene; the app draws the scan's detections over it.
   */
  private renderEye(): void {
    const m = this.eyeMachine();
    const frame = this.eyeFrame;
    const labelLayer = this.labels.domElement;
    if (!m || !frame || frame.offsetWidth === 0) {
      if (labelLayer.style.clipPath) labelLayer.style.clipPath = "";
      return;
    }
    const v = this.machineViews.get(m.id);
    if (!v) return;
    const canvasRect = this.renderer.domElement.getBoundingClientRect();
    const r = frame.getBoundingClientRect();
    const w = Math.round(r.width);
    const hgt = Math.round(r.height);
    if (w < 20 || hgt < 20) return;
    const left = Math.round(r.left - canvasRect.left);
    const bottom = Math.round(canvasRect.bottom - r.bottom);
    // Keep the main view's labels out of the inset.
    const top = Math.round(r.top - canvasRect.top);
    const W = Math.round(canvasRect.width);
    const H = Math.round(canvasRect.height);
    const clip = `path(evenodd, "M0 0H${W}V${H}H0Z M${left} ${top}h${w}v${hgt}h${-w}Z")`;
    if (labelLayer.style.clipPath !== clip) labelLayer.style.clipPath = clip;

    const cam = this.eyeCamera;
    const p = v.model.root.position;
    const h = -v.model.root.rotation.y;
    cam.aspect = w / hgt;
    if (m.spec.flies) {
      const ground = Math.max(elevation(p.x, p.z), 0);
      cam.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(m.spec.sensorRange / 14 / Math.max(1, cam.aspect)));
      cam.position.set(p.x, ground + 14, p.z);
      cam.up.set(Math.cos(h), 0, Math.sin(h));
      cam.lookAt(p.x, ground, p.z);
    } else {
      // Horizontal field of view: the sensor's, capped at what a flat camera can show.
      const hfov = Math.min(m.spec.sensorFov, THREE.MathUtils.degToRad(110));
      cam.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(hfov / 2) / cam.aspect));
      const fx = Math.cos(h);
      const fz = Math.sin(h);
      cam.position.set(p.x + fx * 0.5, p.y + 1.25, p.z + fz * 0.5);
      cam.up.set(0, 1, 0);
      cam.lookAt(p.x + fx * 8, elevation(p.x + fx * 8, p.z + fz * 8) + 0.2, p.z + fz * 8);
    }
    cam.far = m.spec.sensorRange * 3 + 20;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();

    const hidden: THREE.Object3D[] = [v.model.root, this.trackGroup, this.overlay, this.eyeCells, this.hoverMarker];
    for (const mv of this.machineViews.values()) hidden.push(mv.path, mv.sensor);
    const was = hidden.map((o) => o.visible);
    for (const o of hidden) o.visible = false;
    // The camera sees the real world, even when the main view shows the fleet's belief.
    const people = [...this.people.values()];
    const peopleWas = people.map((g) => g.visible);
    for (const g of people) g.visible = true;
    const fog = this.scene.fog;
    // The camera's own view: clear air, or dust that hides things past its reduced reach.
    const reach = m.spec.sensorRange * this.sim.sensorFactor(m);
    const { dust, rain, night } = this.sim;
    const veil = dust > 0 ? DUST_COLOR : rain > 0 ? (night ? NIGHT_RAIN : RAIN_COLOR) : NIGHT_SKY;
    this.scene.fog = dust > 0 || rain > 0 || night ? new THREE.Fog(veil, reach * 0.35, reach * 1.05) : null;
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(left, bottom, w, hgt);
    this.renderer.setViewport(left, bottom, w, hgt);
    this.renderer.render(this.scene, cam);
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, canvasRect.width, canvasRect.height);
    this.scene.fog = fog;
    hidden.forEach((o, i) => (o.visible = was[i]!));
    people.forEach((g, i) => (g.visible = peopleWas[i]!));

    this.onEyeBoxes?.(this.eyeBoxes(m, w, hgt));
  }

  /** Project the last scan's detections, and the people it missed, into inset pixels. */
  private eyeBoxes(m: Machine, w: number, hgt: number): EyeBox[] {
    const rec = this.sim.world.lastScans.get(m.id);
    if (!rec || m.broken) return [];
    const cam = this.eyeCamera;
    const boxes: EyeBox[] = [];
    const v3 = new THREE.Vector3();
    const hfov = Math.min(m.spec.sensorFov, THREE.MathUtils.degToRad(110));
    const project = (x: number, z: number, height: number, width: number, kind: string, text: string) => {
      if (!m.spec.flies) {
        // Sensed but outside the camera's window (wide sensors): pin a marker to the nearer edge.
        const bearing = Math.atan2(z - m.pos.y, x - m.pos.x) - m.heading;
        const rel = Math.atan2(Math.sin(bearing), Math.cos(bearing));
        if (Math.abs(rel) > hfov / 2) {
          const right = rel > 0;
          const y = hgt * 0.55 + boxes.filter((b) => b.w === 0).length * 18;
          boxes.push({ x: right ? w - 4 : 4, y, w: 0, h: 0, kind: `${kind} edge ${right ? "right" : "left"}`, text: right ? `${text} ▶` : `◀ ${text}` });
          return;
        }
      }
      const g = elevation(x, z);
      v3.set(x, g, z).project(cam);
      if (v3.z > 1 || v3.z < -1) return;
      const bx = ((v3.x + 1) / 2) * w;
      const by = ((1 - v3.y) / 2) * hgt;
      v3.set(x, g + height, z).project(cam);
      const ty = ((1 - v3.y) / 2) * hgt;
      let bh = Math.abs(by - ty);
      if (m.spec.flies) bh = Math.max(14, (width / (2 * 14 * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)))) * hgt);
      const bw = m.spec.flies ? bh : Math.max(10, bh * width / height);
      const cy = m.spec.flies ? by : by - bh / 2;
      if (bx < -bw || bx > w + bw || cy < -bh || cy > hgt + bh) return;
      boxes.push({ x: bx - bw / 2, y: cy - bh / 2, w: bw, h: Math.max(12, bh), kind, text });
    };
    const people = new Map(this.sim.people.map((p) => [p.id, p]));
    for (const { det, truth } of rec.detections) {
      const pct = `${Math.round(det.confidence * 100)}%`;
      if (truth === "ghost") project(det.pos.x, det.pos.y, 0.5, 0.5, "ghost", `${det.cls} ${pct} · false positive`);
      else if (truth === "debris") project(det.pos.x, det.pos.y, 1.0, 1.0, det.cls === "debris" ? "correct" : "misclassified", det.cls === "debris" ? `debris ${pct}` : `unknown ${pct} (is debris)`);
      else project(det.pos.x, det.pos.y, 0.5, 0.32, det.cls === "person" ? "correct" : "misclassified", det.cls === "person" ? `person ${pct}` : `unknown ${pct} (is a person)`);
    }
    for (const id of rec.missed) {
      const p = people.get(id);
      if (p) project(p.pos.x, p.pos.y, 0.5, 0.32, "missed", "missed this scan");
    }
    for (const id of rec.occluded) {
      const p = people.get(id);
      if (p) project(p.pos.x, p.pos.y, 0.5, 0.32, "occluded", "hidden: no line of sight");
    }
    return boxes;
  }

  private syncTerrain(): void {
    const sim = this.sim;
    const sig = `${this.layers.belief ? `b${sim.world.debrisCells.size}` : "t"}:${sim.placedDebris.size}:${sim.clearTargets.filter((t) => t.cleared).length}:${sim.spoilHeaps.size}:${sim.piles.map((p) => (p.tonnes > 0.01 ? 1 : 0)).join("")}:${sim.world.version}`;
    if (sig === this.terrainSignature) return;
    this.terrainSignature = sig;
    this.terrain.rebuild(sim, this.layers.belief);
    this.lastShade = -1;
    this.dynamicTerrain.clear();
    let i = 0;
    for (const k of this.terrain.rubble) {
      const x = k % 4096;
      const y = Math.floor(k / 4096);
      this.dynamicTerrain.add(buildBoulders(x, y, i++));
    }
  }

  private updateMachines(alpha: number, dt: number): void {
    const sim = this.sim;
    // Machines can join (the manned water truck) or leave mid-run.
    if (this.machineViews.size !== sim.machines.length || sim.machines.some((m) => !this.machineViews.has(m.id))) {
      for (const [id, v] of this.machineViews) {
        if (sim.machine(id)) continue;
        this.scene.remove(v.model.root, v.path, v.sensor);
      if (v.groundShadow) this.scene.remove(v.groundShadow);
        v.label.element.remove();
        this.machineViews.delete(id);
      }
      for (const m of sim.machines) if (!this.machineViews.has(m.id)) this.addMachine(m);
    }
    for (const m of sim.machines) {
      const v = this.machineViews.get(m.id);
      if (!v) continue;
      let x = v.prev.x + (m.pos.x - v.prev.x) * alpha;
      let y = v.prev.y + (m.pos.y - v.prev.y) * alpha;
      const dh = Math.atan2(Math.sin(m.heading - v.prev.h), Math.cos(m.heading - v.prev.h));
      let want = v.prev.h + dh * alpha;
      // Sweep through corners of the path (display only; the simulation stays on the cell centres).
      if (!m.spec.flies && !m.manual && m.state === "driving" && m.path.length > 2) {
        const pose = roundedPose(m.path, m.pathIndex, { x, y });
        if (pose) {
          x = pose.x;
          y = pose.y;
          // Reversing (backing off) keeps the body's own heading.
          if (Math.cos(pose.heading - want) > 0) want = pose.heading;
        }
      }
      const turn = Math.atan2(Math.sin(want - v.shownHeading), Math.cos(want - v.shownHeading));
      v.shownHeading += turn * Math.min(1, 1 - Math.exp(-dt * 14));
      const h = v.shownHeading;
      const root = v.model.root;
      const ground = elevation(x, y);
      if (m.spec.flies) {
        const alt = v.prev.alt + (m.altitude - v.prev.alt) * alpha;
        root.position.set(x, Math.max(ground, 0) + 0.15 + alt * 0.9, y);
        if (v.groundShadow) {
          v.groundShadow.position.set(x, Math.max(ground, this.topAt({ x: Math.floor(x), y: Math.floor(y) })) + 0.06, y);
          // Fainter and wider the higher it flies.
          v.groundShadow.scale.setScalar(0.8 + alt * 0.08);
          (v.groundShadow.material as THREE.MeshBasicMaterial).opacity = 0.42 - Math.min(alt, 6) * 0.035;
        }
      } else {
        root.position.set(x, ground, y);
        // Pitch on the ramp: sample slope along heading.
        const ahead = elevation(x + Math.cos(h) * 0.4, y + Math.sin(h) * 0.4);
        const behind = elevation(x - Math.cos(h) * 0.4, y - Math.sin(h) * 0.4);
        root.rotation.z = Math.atan2(ahead - behind, 0.8);
      }
      root.rotation.y = -h;
      if (v.electric) {
        v.electric.band.visible = m.electric;
        const charging = m.electric && m.state === "refueling";
        v.electric.ring.visible = charging;
        if (charging) {
          const k = 1 + 0.25 * Math.sin(this.time * 5);
          v.electric.ring.scale.set(k, k, k);
          (v.electric.ring.material as THREE.MeshBasicMaterial).opacity = 0.35 + 0.3 * (0.5 + 0.5 * Math.sin(this.time * 5));
        }
      }
      v.model.pose(m.art, m.load, m.spec.capacity, this.time, m.speed);
      v.wheelSpin -= m.speed * dt * 10;
      for (const w of v.model.wheels) w.rotation.z = v.wheelSpin;

      const ringMat = v.model.ring.material as THREE.MeshBasicMaterial;
      ringMat.color.setHex(STATE_COLORS[m.state]);
      const alert = m.state === "estop" || m.state === "awaiting_operator" || m.state === "broken";
      ringMat.opacity = alert ? 0.55 + 0.4 * Math.sin(this.time * 8) : this.selected === m.id ? 1 : 0.7;
      v.model.ring.scale.setScalar(this.selected === m.id ? 1.25 : 1);

      v.label.visible = this.layers.labels;
      const cls = `machine-label state-${m.state}${this.selected === m.id ? " selected" : ""}`;
      if (v.labelEl.className !== cls) v.labelEl.className = cls;
      const text = `${m.id}${m.load ? ` · ${m.load.tonnes.toFixed(0)}t` : ""}`;
      if (v.labelEl.textContent !== text) v.labelEl.textContent = text;

      // Sensor footprint.
      v.sensor.visible = this.layers.sensors || this.selected === m.id;
      // Dust shortens what the sensor can see; the footprint shrinks with it.
      const reach = sim.sensorFactor(m);
      v.sensor.scale.set(reach, 1, reach);
      v.sensor.position.set(x, (m.spec.flies ? 0 : ground) + 0.06, y);
      v.sensor.rotation.y = -h;

      // Planned path.
      v.path.visible = this.layers.paths && !m.spec.flies && m.path.length > 0 && m.pathIndex < m.path.length - 1;
      if (v.path.visible) {
        const attr = v.path.geometry.getAttribute("position") as THREE.BufferAttribute;
        const arr = attr.array as Float32Array;
        let n = 0;
        const pts: Array<{ x: number; y: number }> = [{ x, y }];
        for (let i = m.pathIndex + 1; i < m.path.length && pts.length < 60; i++) pts.push({ x: m.path[i]!.x + 0.5, y: m.path[i]!.y + 0.5 });
        for (const p of roundedLine(pts)) {
          if (n >= arr.length - 3) break;
          arr[n++] = p.x;
          arr[n++] = elevation(p.x, p.y) + 0.12;
          arr[n++] = p.y;
        }
        attr.needsUpdate = true;
        v.path.geometry.setDrawRange(0, n / 3);
      }
    }
  }

  private updatePeople(dt: number): void {
    const sim = this.sim;
    const alive = new Set(sim.people.map((p) => p.id));
    for (const [id, g] of this.people) {
      if (!alive.has(id)) {
        this.scene.remove(g);
        this.people.delete(id);
      }
    }
    for (const p of sim.people) {
      let g = this.people.get(p.id);
      if (!g) {
        g = buildPerson();
        this.people.set(p.id, g);
        this.scene.add(g);
      }
      const tx = p.pos.x;
      const tz = p.pos.y;
      g.position.x += (tx - g.position.x) * Math.min(1, dt * 12);
      g.position.z += (tz - g.position.z) * Math.min(1, dt * 12);
      g.position.y = elevation(g.position.x, g.position.z) + (p.pause > 0 ? 0 : Math.abs(Math.sin(this.time * 9)) * 0.02);
      g.rotation.y = -p.heading;
      g.visible = !this.layers.belief;
    }
  }

  private overlayObjects: THREE.Object3D[] = [];
  /** What the user is drawing right now (zone rectangle or road stroke), shown before it is sent. */
  preview: { cells: Cell[]; color: number } | null = null;
  private readonly reusable = {
    noGoMat: new THREE.MeshBasicMaterial({ color: 0xff4d4f, transparent: true, opacity: 0.18, depthWrite: false }),
    slowMat: new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.34, depthWrite: false }),
    previewMat: new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45, depthWrite: false }),
    heldMat: new THREE.MeshBasicMaterial({ color: 0x5ce1e6, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }),
    heldRing: new THREE.RingGeometry(0.42, 0.55, 32).rotateX(-Math.PI / 2),
    heldPost: new THREE.CylinderGeometry(0.04, 0.04, 1.6, 6),
    blastMat: new THREE.MeshBasicMaterial({ color: 0xff8a00, transparent: true, opacity: 0.3, depthWrite: false }),
    blastRingMat: new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }),
    blastCloudMat: new THREE.MeshLambertMaterial({ color: 0x9c8466, transparent: true, opacity: 0.7, depthWrite: false }),
    blastSphere: new THREE.SphereGeometry(1, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2),
    debrisMat: new THREE.MeshBasicMaterial({ color: 0xff4d4f, wireframe: true }),
    personTrackMat: new THREE.MeshBasicMaterial({ color: 0x5ce1e6, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }),
    unknownTrackMat: new THREE.MeshBasicMaterial({ color: 0xf2c14e, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }),
    reservedMat: new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.12, depthWrite: false }),
    rampFree: new THREE.MeshBasicMaterial({ color: 0x3ddc97, transparent: true, opacity: 0.35, depthWrite: false }),
    rampBusy: new THREE.MeshBasicMaterial({ color: 0xf2c14e, transparent: true, opacity: 0.45, depthWrite: false }),
    ring: new THREE.RingGeometry(0.32, 0.4, 24).rotateX(-Math.PI / 2),
    cellBox: new THREE.BoxGeometry(0.96, 0.08, 0.96),
    debrisBox: new THREE.BoxGeometry(0.98, 0.9, 0.98),
  };

  private updateOverlays(): void {
    const sim = this.sim;
    for (const o of this.overlayObjects) this.trackGroup.remove(o);
    this.overlayObjects = [];
    const add = (o: THREE.Object3D) => {
      this.trackGroup.add(o);
      this.overlayObjects.push(o);
    };

    // No-go zones.
    for (let y = 0; y < sim.truth.height; y++)
      for (let x = 0; x < sim.truth.width; x++) {
        if (!sim.isNoGo(x, y) || sim.blastCells.has(cellKey(x, y))) continue;
        const m = new THREE.Mesh(this.reusable.cellBox, this.reusable.noGoMat);
        m.position.set(x + 0.5, elevation(x + 0.5, y + 0.5) + 0.08, y + 0.5);
        add(m);
      }

    // Speed limits drawn by the operator: amber cells.
    for (const z of sim.userZones) {
      if (z.kind !== "slow") continue;
      for (let y = z.rect.y0; y <= z.rect.y1; y++)
        for (let x = z.rect.x0; x <= z.rect.x1; x++) {
          const m = new THREE.Mesh(this.reusable.cellBox, this.reusable.slowMat);
          m.position.set(x + 0.5, elevation(x + 0.5, y + 0.5) + 0.07, y + 0.5);
          add(m);
        }
    }

    // Where the operator has parked a machine: a cyan pin.
    for (const mc of sim.machines) {
      if (!mc.stay) continue;
      const gx = mc.stay.x + 0.5;
      const gz = mc.stay.y + 0.5;
      const gy = elevation(gx, gz);
      const ring = new THREE.Mesh(this.reusable.heldRing, this.reusable.heldMat);
      ring.position.set(gx, gy + 0.1, gz);
      ring.scale.setScalar(1 + 0.12 * Math.sin(this.time * 3));
      add(ring);
      const post = new THREE.Mesh(this.reusable.heldPost, this.reusable.heldMat);
      post.position.set(gx, gy + 0.8, gz);
      add(post);
    }

    // The stroke or rectangle being drawn.
    if (this.preview) {
      this.reusable.previewMat.color.setHex(this.preview.color);
      for (const c of this.preview.cells.slice(0, 2500)) {
        const m = new THREE.Mesh(this.reusable.cellBox, this.reusable.previewMat);
        m.position.set(c.x + 0.5, Math.max(elevation(c.x + 0.5, c.y + 0.5), this.topAt(c)) + 0.1, c.y + 0.5);
        add(m);
      }
    }

    // Blast exclusion zone: pulsing amber while it is cleared, a dust cloud once fired.
    const blast = sim.blast;
    if (blast) {
      const cx = blast.center.x + 0.5;
      const cz = blast.center.y + 0.5;
      const fired = blast.phase === "fired";
      this.reusable.blastMat.opacity = fired ? 0.15 : 0.22 + 0.12 * Math.sin(this.time * 5);
      for (const k of sim.blastCells) {
        const x = k % 4096;
        const y = Math.floor(k / 4096);
        const m = new THREE.Mesh(this.reusable.cellBox, this.reusable.blastMat);
        m.position.set(x + 0.5, elevation(x + 0.5, y + 0.5) + 0.09, y + 0.5);
        add(m);
      }
      const ring = new THREE.Mesh(new THREE.RingGeometry(blast.radius + 0.45, blast.radius + 0.6, 64).rotateX(-Math.PI / 2), this.reusable.blastRingMat);
      ring.position.set(cx, elevation(cx, cz) + 0.25, cz);
      add(ring);
      if (fired) {
        // Seconds since the shot, from the sim clock (so it pauses and replays with it).
        const t = (sim.tick - blast.firedTick!) / 10;
        const life = ((blast.allClearTick! - blast.firedTick!) / 10) || 15;
        const cloud = new THREE.Mesh(this.reusable.blastSphere, this.reusable.blastCloudMat);
        const r = (blast.radius + 1) * Math.min(1, 0.25 + t * 1.2);
        cloud.scale.set(r, r * (0.7 + Math.min(0.5, t * 0.2)), r);
        cloud.position.set(cx, elevation(cx, cz), cz);
        this.reusable.blastCloudMat.opacity = 0.75 * Math.max(0, 1 - t / life);
        add(cloud);
        if (t < 0.6) {
          const flash = new THREE.PointLight(0xffc070, 60 * (1 - t / 0.6), 30);
          flash.position.set(cx, elevation(cx, cz) + 2, cz);
          add(flash);
        }
      }
    }

    // Ramp corridor state, one strip of lights per one-lane ramp.
    const corridorStates = sim.traffic.corridorStates(sim.tick);
    for (const [ci, def] of sim.site.corridors.entries()) {
      const corridor = corridorStates[ci];
      if (!corridor) continue;
      for (const c of def.cells) {
        const m = new THREE.Mesh(this.reusable.cellBox, corridor.occupants > 0 ? this.reusable.rampBusy : this.reusable.rampFree);
        m.scale.set(0.35, 1, 0.35);
        m.position.set(c.x + 0.5 + 0.38, elevation(c.x + 0.5, c.y + 0.5) + 0.05, c.y + 0.5);
        add(m);
      }
    }

    if (this.layers.tracks || this.layers.belief) {
      // What the fleet believes: debris cells and object tracks.
      for (const k of sim.world.debrisCells.keys()) {
        const x = k % 4096;
        const y = Math.floor(k / 4096);
        const m = new THREE.Mesh(this.reusable.debrisBox, this.reusable.debrisMat);
        m.position.set(x + 0.5, elevation(x + 0.5, y + 0.5) + 0.45, y + 0.5);
        add(m);
      }
      for (const t of sim.world.tracks) {
        if (t.cls === "debris") continue;
        const m = new THREE.Mesh(this.reusable.ring, t.cls === "person" ? this.reusable.personTrackMat : this.reusable.unknownTrackMat);
        const pulse = 1 + 0.15 * Math.sin(this.time * 6 + t.hits);
        m.scale.setScalar(pulse * (0.8 + t.confidence * 0.6));
        m.position.set(t.pos.x, elevation(t.pos.x, t.pos.y) + 0.06, t.pos.y);
        add(m);
      }
    }

    if (this.layers.reservations) {
      for (const m of sim.machines) {
        for (const k of sim.traffic.heldBy(m.id)) {
          const x = k % 4096;
          const y = Math.floor(k / 4096);
          const mesh = new THREE.Mesh(this.reusable.cellBox, this.reusable.reservedMat);
          mesh.position.set(x + 0.5, elevation(x + 0.5, y + 0.5) + 0.04, y + 0.5);
          add(mesh);
        }
      }
    }
  }

  // --------------------------------------------------------------- picking

  pick(clientX: number, clientY: number): PickResult {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    let machineId: string | null = null;
    let best = Infinity;
    for (const [id, v] of this.machineViews) {
      const hit = this.raycaster.intersectObject(v.model.root, true)[0];
      if (hit && hit.distance < best) {
        best = hit.distance;
        machineId = id;
      }
    }
    const hits = this.raycaster.intersectObject(this.terrain.mesh);
    const h = hits[0];
    let cell: Cell | null = null;
    if (h && h.instanceId !== undefined) {
      cell = this.terrain.cells[h.instanceId] ?? null;
      // Top-face hits can land on a neighbour's side; prefer the point's cell.
      const px = Math.floor(h.point.x);
      const pz = Math.floor(h.point.z);
      if (this.sim.truth.inBounds(px, pz)) cell = { x: px, y: pz };
    }
    return { cell, machineId };
  }

  hover(cell: Cell | null, color = 0xffffff): void {
    if (!cell) {
      this.hoverMarker.visible = false;
      return;
    }
    this.hoverMarker.visible = true;
    (this.hoverMarker.material as THREE.MeshBasicMaterial).color.setHex(color);
    this.hoverMarker.position.set(cell.x + 0.5, Math.max(elevation(cell.x + 0.5, cell.y + 0.5), this.topAt(cell)) + 0.05, cell.y + 0.5);
  }

  private topAt(c: Cell): number {
    const t = this.sim.truth.get(c.x, c.y);
    return t === 2 && !this.terrain.rubble.has(cellKey(c.x, c.y)) ? 1 : 0;
  }

  /** Ease the camera distance toward `distance` (cancelled by the user zooming). */
  zoomTo(distance: number): void {
    this.zoomTarget = distance;
  }

  focusOn(machineId: string): void {
    const v = this.machineViews.get(machineId);
    if (!v) return;
    const p = v.model.root.position;
    const delta = new THREE.Vector3(p.x, p.y, p.z).sub(this.controls.target);
    this.controls.target.add(delta);
    this.camera.position.add(delta);
  }

  /** Frame the whole site; narrow (portrait) views back off and look down more steeply. */
  resetCamera(): void {
    const k = this.camera.aspect >= 1.2 ? 1 : Math.max(1, 1.6 / this.camera.aspect);
    this.camera.position.set(24, 30 * k, 15 + 35 * Math.min(k, 1.3));
    this.controls.target.set(24, 0, 15);
    this.controls.update();
  }
}

const CLEAR_SKY = 0x1b2027;
const DUST_COLOR = 0x9a8562;
const NIGHT_SKY = 0x080b12;
const RAIN_COLOR = 0x56606b;
const NIGHT_RAIN = 0x161b22;
const RAIN_DROPS = 2600;

function makeRain(): THREE.LineSegments {
  const a = new Float32Array(RAIN_DROPS * 6);
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < RAIN_DROPS; i++) {
    const x = rnd() * 50 - 1;
    const y = rnd() * 9 - 0.5;
    const z = rnd() * 34 - 1;
    a.set([x, y, z, x + 0.05, y + 0.45, z], i * 6);
  }
  const geo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(a, 3));
  const mat = new THREE.LineBasicMaterial({ color: 0xb8c8dc, transparent: true, opacity: 0, depthWrite: false });
  const lines = new THREE.LineSegments(geo, mat);
  lines.frustumCulled = false;
  lines.visible = false;
  return lines;
}

function makeDust(): THREE.Points {
  const n = 1400;
  const a = new Float32Array(n * 3);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < n; i++) {
    a[i * 3] = rnd() * 50 - 1;
    a[i * 3 + 1] = rnd() * 3.5 - 0.4;
    a[i * 3 + 2] = rnd() * 34 - 1;
  }
  const geo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(a, 3));
  const mat = new THREE.PointsMaterial({ color: 0xc8b48c, size: 0.18, transparent: true, opacity: 0, depthWrite: false });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  pts.visible = false;
  return pts;
}
