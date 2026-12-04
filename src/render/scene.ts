/**
 * Three.js view of the simulation. Read-only: it never mutates the sim.
 * Machines are interpolated between fixed simulation ticks for smooth motion.
 */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { type Cell, cellKey } from "../sim/grid";
import type { Simulation } from "../sim/simulation";
import type { Machine, MachineState } from "../sim/types";
import { type MachineModel, buildCrusher, buildMachineModel, buildPerson, buildWorkshop } from "./models";
import { type TerrainView, buildBoulders, createTerrain, elevation } from "./terrain";

export interface Layers {
  paths: boolean;
  sensors: boolean;
  freshness: boolean;
  tracks: boolean;
  reservations: boolean;
  labels: boolean;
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
};

interface MachineView {
  model: MachineModel;
  label: CSS2DObject;
  labelEl: HTMLDivElement;
  path: THREE.Line;
  sensor: THREE.Mesh;
  prev: { x: number; y: number; h: number; alt: number };
  wheelSpin: number;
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
  layers: Layers = { paths: true, sensors: false, freshness: false, tracks: true, reservations: false, labels: true };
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
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff1d6, 2.2);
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

    // Water surface.
    const water = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 6),
      new THREE.MeshStandardMaterial({ color: 0x2f5566, transparent: true, opacity: 0.88, roughness: 0.25, metalness: 0.1 }),
    );
    water.rotation.x = -Math.PI / 2;
    water.position.set(26.5, -0.25, 14);
    this.overlay.add(water);

    // Structures.
    const crusher = buildCrusher();
    crusher.position.set(43, 0, 12.5);
    this.overlay.add(crusher);
    const workshop = buildWorkshop();
    workshop.position.set(16, 0, 28);
    this.overlay.add(workshop);
    const spoil = new THREE.Mesh(
      new THREE.ConeGeometry(2.4, 1.6, 9),
      new THREE.MeshStandardMaterial({ color: 0x7a6650, flatShading: true, roughness: 1 }),
    );
    spoil.position.set(45.3, 0.8, 28);
    spoil.scale.set(1, 1, 1.3);
    spoil.castShadow = true;
    spoil.receiveShadow = true;
    this.overlay.add(spoil);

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
    this.addTextLabel("Crusher", 43, 3.4, 12.5, "site-label");
    this.addTextLabel("Spoil dump", 44, 2.6, 27.5, "site-label");
    this.addTextLabel("Depot", 8, 1.2, 30.5, "site-label");
    this.addTextLabel("Ramp", 10.6, 0.6, 15, "site-label");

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
    labelEl.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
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

    this.machineViews.set(m.id, {
      model,
      label,
      labelEl,
      path,
      sensor,
      prev: { x: m.pos.x, y: m.pos.y, h: m.heading, alt: m.altitude },
      wheelSpin: 0,
    });
  }

  onSelect: ((id: string | null) => void) | null = null;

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
    if (sim.tick !== this.lastShade && sim.tick % 5 === 0) {
      this.terrain.shade(sim, this.layers.freshness);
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
        const delta = new THREE.Vector3(p.x, 0, p.z).sub(this.controls.target).multiplyScalar(1 - Math.exp(-dtSeconds * 5));
        this.controls.target.add(delta);
        this.camera.position.add(delta);
      }
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
  }

  private syncTerrain(): void {
    const sim = this.sim;
    const sig = `${sim.placedDebris.size}:${sim.clearTargets.filter((t) => t.cleared).length}:${sim.piles.map((p) => (p.tonnes > 0.01 ? 1 : 0)).join("")}:${sim.world.version}`;
    if (sig === this.terrainSignature) return;
    this.terrainSignature = sig;
    this.terrain.rebuild(sim);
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
    for (const m of sim.machines) {
      const v = this.machineViews.get(m.id);
      if (!v) continue;
      const x = v.prev.x + (m.pos.x - v.prev.x) * alpha;
      const y = v.prev.y + (m.pos.y - v.prev.y) * alpha;
      const dh = Math.atan2(Math.sin(m.heading - v.prev.h), Math.cos(m.heading - v.prev.h));
      const h = v.prev.h + dh * alpha;
      const root = v.model.root;
      const ground = elevation(x, y);
      if (m.spec.flies) {
        const alt = v.prev.alt + (m.altitude - v.prev.alt) * alpha;
        root.position.set(x, Math.max(ground, 0) + 0.15 + alt * 0.9, y);
      } else {
        root.position.set(x, ground, y);
        // Pitch on the ramp: sample slope along heading.
        const ahead = elevation(x + Math.cos(h) * 0.4, y + Math.sin(h) * 0.4);
        const behind = elevation(x - Math.cos(h) * 0.4, y - Math.sin(h) * 0.4);
        root.rotation.z = Math.atan2(ahead - behind, 0.8);
      }
      root.rotation.y = -h;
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
      v.sensor.position.set(x, (m.spec.flies ? 0 : ground) + 0.06, y);
      v.sensor.rotation.y = -h;

      // Planned path.
      v.path.visible = this.layers.paths && !m.spec.flies && m.path.length > 0 && m.pathIndex < m.path.length - 1;
      if (v.path.visible) {
        const attr = v.path.geometry.getAttribute("position") as THREE.BufferAttribute;
        const arr = attr.array as Float32Array;
        let n = 0;
        arr[n++] = x;
        arr[n++] = ground + 0.12;
        arr[n++] = y;
        for (let i = m.pathIndex + 1; i < m.path.length && n < arr.length - 3; i++) {
          const c = m.path[i]!;
          arr[n++] = c.x + 0.5;
          arr[n++] = elevation(c.x + 0.5, c.y + 0.5) + 0.12;
          arr[n++] = c.y + 0.5;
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
    }
  }

  private overlayObjects: THREE.Object3D[] = [];
  private readonly reusable = {
    noGoMat: new THREE.MeshBasicMaterial({ color: 0xff4d4f, transparent: true, opacity: 0.18, depthWrite: false }),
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
        if (!sim.isNoGo(x, y)) continue;
        const m = new THREE.Mesh(this.reusable.cellBox, this.reusable.noGoMat);
        m.position.set(x + 0.5, elevation(x + 0.5, y + 0.5) + 0.08, y + 0.5);
        add(m);
      }

    // Ramp corridor state.
    const corridor = sim.traffic.corridorStates(sim.tick)[0];
    if (corridor) {
      const def = sim.site.corridors[0]!;
      for (const c of def.cells) {
        const m = new THREE.Mesh(this.reusable.cellBox, corridor.occupants > 0 ? this.reusable.rampBusy : this.reusable.rampFree);
        m.scale.set(0.35, 1, 0.35);
        m.position.set(c.x + 0.5 + 0.38, elevation(c.x + 0.5, c.y + 0.5) + 0.05, c.y + 0.5);
        add(m);
      }
    }

    if (this.layers.tracks) {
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
    const delta = new THREE.Vector3(p.x, 0, p.z).sub(this.controls.target);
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
