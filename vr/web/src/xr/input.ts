import * as THREE from 'three';
import type { GraphScene } from '../scene/graph-scene.ts';
import type { WristMenu } from './wrist-menu.ts';

/**
 * Controllers, pointing rays, hover/select and stick input.
 *
 * Hand mapping follows the WebXR docs: trigger = select, squeeze = grip, thumbstick on axes
 * 2/3, A/X and B/Y on buttons 4 and 5.
 */

/** Right stick: continuous turn, 90°/s at full deflection, emitted in 1° steps. */
const TURN_SPEED = Math.PI * 0.5;
const TURN_STEP = Math.PI / 180;
const TURN_DEADZONE = 0.15;
const RAY_LENGTH = 3;
const RAY_RADIUS = 0.0016;

export type Hand = 'left' | 'right';

export interface XrInputHandlers {
  onHoverNode: (index: number) => void;
  onSelectNode: (index: number) => void;
  /** City only: the trigger landed on a district plate. */
  onSelectDistrict: (key: string) => void;
  onMenuActivate: (id: string) => void;
  onGrabStart: (position: THREE.Vector3) => void;
  onGrabMove: (position: THREE.Vector3) => void;
  onGrabEnd: () => void;
  onDolly: (axis: number, dt: number) => void;
  onScale: (axis: number, dt: number) => void;
  onRaise: (axis: number, dt: number) => void;
  onTurn: (deltaRadians: number) => void;
  onButtonA: () => void;
  onButtonB: () => void;
}

interface HandState {
  controller: THREE.XRTargetRaySpace;
  grip: THREE.XRGripSpace;
  ray: THREE.Mesh;
  hand: Hand;
  squeezing: boolean;
  /** Leftover angle below one degree, carried to the next frame. */
  turnAccum: number;
  buttons: { a: boolean; b: boolean };
  hoverNode: number;
  /** City only: district plate under the ray, when no building is hit first. */
  hoverDistrict: string | null;
  menuRow: number;
  /** False outside a session or when the controller is not tracked yet. */
  allowed: boolean;
}

/**
 * Local placeholder for the controller. The upstream XRControllerModelFactory downloads its
 * glTF from a CDN, which would put a third party between the graph and the headset.
 */
function createHandModel(color: number): THREE.Group {
  const model = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.036, 0.036, 0.085),
    new THREE.MeshLambertMaterial({ color }),
  );
  body.position.z = -0.015;
  const tip = new THREE.Mesh(
    new THREE.SphereGeometry(0.011, 12, 8),
    new THREE.MeshBasicMaterial({ color }),
  );
  model.add(body, tip);
  return model;
}

const rayMaterial = (): THREE.MeshBasicMaterial =>
  new THREE.MeshBasicMaterial({
    color: 0x9fd8ff,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

export class XrInput {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly graph: GraphScene;
  private readonly menu: WristMenu;
  private readonly handlers: XrInputHandlers;
  private readonly hands: HandState[] = [];
  private readonly raycaster = new THREE.Raycaster();
  private readonly origin = new THREE.Vector3();
  private readonly direction = new THREE.Vector3();
  private readonly quaternion = new THREE.Quaternion();
  private readonly handPosition = new THREE.Vector3();

  private hoverNode = -1;
  private menuRow = -1;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    graph: GraphScene,
    menu: WristMenu,
    handlers: XrInputHandlers,
  ) {
    this.renderer = renderer;
    this.scene = scene;
    this.graph = graph;
    this.menu = menu;
    this.handlers = handlers;

    for (let index = 0; index < 2; index += 1) {
      const controller = renderer.xr.getController(index);
      const grip = renderer.xr.getControllerGrip(index);
      grip.add(createHandModel(0x2b3b4d));

      const ray = new THREE.Mesh(
        new THREE.CylinderGeometry(RAY_RADIUS, RAY_RADIUS * 0.6, 1, 6, 1, true),
        rayMaterial(),
      );
      // Cylinder runs along +Y: point it down -Z and move the origin to the controller.
      ray.geometry.translate(0, -0.5, 0);
      ray.geometry.rotateX(Math.PI / 2);
      ray.visible = false;
      controller.add(ray);

      const hand: HandState = {
        controller,
        grip,
        ray,
        hand: index === 0 ? 'left' : 'right',
        squeezing: false,
        turnAccum: 0,
        buttons: { a: false, b: false },
        hoverNode: -1,
        hoverDistrict: null,
        menuRow: -1,
        allowed: false,
      };

      controller.addEventListener('selectstart', () => this.onSelect(hand));
      controller.addEventListener('squeezestart', () => {
        hand.squeezing = true;
        hand.controller.getWorldPosition(this.handPosition);
        this.handlers.onGrabStart(this.handPosition.clone());
      });
      controller.addEventListener('squeezeend', () => {
        hand.squeezing = false;
        this.handlers.onGrabEnd();
      });

      this.scene.add(controller, grip);
      this.hands.push(hand);
    }
  }

  get leftGrip(): THREE.XRGripSpace | null {
    const hand = this.hands.find((entry) => entry.hand === 'left');
    return hand?.grip ?? null;
  }

  get rightGrip(): THREE.XRGripSpace | null {
    const hand = this.hands.find((entry) => entry.hand === 'right');
    return hand?.grip ?? null;
  }

  get hoveredNode(): number {
    return this.hoverNode;
  }

  setVisible(visible: boolean): void {
    for (const hand of this.hands) {
      hand.controller.visible = false;
      hand.grip.visible = false;
      hand.ray.visible = false;
      hand.allowed = visible;
    }
    this.hoverNode = -1;
    this.menuRow = -1;
    this.menu.setHovered(-1);
  }

  /** Per-frame update: stick input, then ray picking (menu first, then nodes). */
  update(dt: number): void {
    this.syncHandedness();
    this.readSticks(dt);

    let node = -1;
    let menuRow = -1;

    this.hands.forEach((hand) => {
      // An asleep or absent controller reports the origin: showing its model there puts two
      // blocks on the floor at the rig origin.
      hand.controller.getWorldPosition(this.handPosition);
      const tracked = hand.allowed && this.handPosition.lengthSq() > 0.0025;
      hand.controller.visible = tracked;
      hand.grip.visible = tracked;
      if (!tracked) {
        hand.ray.visible = false;
        hand.hoverNode = -1;
        hand.hoverDistrict = null;
        hand.menuRow = -1;
        return;
      }

      const { node: handNode, menuRow: handMenuRow, district } = this.applyRay(hand);
      hand.hoverNode = handNode;
      hand.hoverDistrict = district;
      hand.menuRow = handMenuRow;

      // The right hand drives the focus layer; the left one only if the right hits nothing.
      if (handMenuRow >= 0 && menuRow < 0) menuRow = handMenuRow;
      if (handNode >= 0 && (node < 0 || hand.hand === 'right')) node = handNode;

      if (hand.squeezing) {
        hand.controller.getWorldPosition(this.handPosition);
        this.handlers.onGrabMove(this.handPosition.clone());
      }
    });

    this.menuRow = menuRow;
    this.menu.setHovered(menuRow);

    const hover = menuRow >= 0 ? -1 : node;
    if (hover !== this.hoverNode) {
      this.hoverNode = hover;
      this.handlers.onHoverNode(hover);
    }
  }

  private syncHandedness(): void {
    const session = this.renderer.xr.getSession();
    if (!session) return;
    const sources = [...session.inputSources];
    this.hands.forEach((hand, index) => {
      const source = sources[index];
      if (source && (source.handedness === 'left' || source.handedness === 'right')) {
        hand.hand = source.handedness;
      }
    });
  }

  private applyRay(hand: HandState): { node: number; menuRow: number; district: string | null } {
    hand.controller.getWorldPosition(this.origin);
    hand.controller.getWorldQuaternion(this.quaternion);
    this.direction.set(0, 0, -1).applyQuaternion(this.quaternion).normalize();

    let menuRow = -1;
    let menuDistance = 0;
    if (this.menu.visible) {
      this.raycaster.set(this.origin, this.direction);
      const hit = this.raycaster.intersectObject(this.menu.mesh, false)[0];
      if (hit) {
        menuRow = this.menu.hitTest(hit.uv ?? null);
        if (menuRow >= 0) menuDistance = hit.distance;
      }
    }

    const target =
      menuRow >= 0
        ? { index: -1, district: null }
        : this.graph.pickTarget(this.origin, this.direction);
    const node = target.index;
    const district = target.index < 0 ? target.district : null;

    const material = hand.ray.material as THREE.MeshBasicMaterial;
    const showing = menuRow >= 0 || node >= 0 || district !== null;
    hand.ray.visible = true;
    hand.ray.scale.z = Math.min(
      RAY_LENGTH,
      menuRow >= 0 ? menuDistance : node >= 0 ? this.distanceToNode(node) : RAY_LENGTH,
    );
    material.opacity = showing ? 0.85 : 0.3;

    return { node, menuRow, district };
  }

  private distanceToNode(index: number): number {
    if (index < 0) return RAY_LENGTH * 0.6;
    const position = this.graph.localPosition(index, this.handPosition);
    this.graph.rig.localToWorld(position);
    return Math.max(0.05, position.distanceTo(this.origin));
  }

  private onSelect(hand: HandState): void {
    if (hand.menuRow >= 0) {
      this.menu.setHovered(hand.menuRow);
      const id = this.menu.activate();
      if (id) {
        this.pulse(hand, 0.18, 20);
        this.handlers.onMenuActivate(id);
      }
      return;
    }
    if (hand.hoverNode >= 0) {
      this.pulse(hand, 0.3, 35);
      this.handlers.onSelectNode(hand.hoverNode);
      return;
    }
    if (hand.hoverDistrict) {
      this.pulse(hand, 0.18, 20);
      this.handlers.onSelectDistrict(hand.hoverDistrict);
      return;
    }
    // Trigger on empty space clears the pinned selection, so the graph recovers its colours.
    this.pulse(hand, 0.12, 12);
    this.handlers.onSelectNode(-1);
  }

  private readSticks(dt: number): void {
    for (const hand of this.hands) {
      const gamepad = this.gamepadOf(hand.hand);
      if (!gamepad) continue;
      const x = gamepad.axes[2] ?? 0;
      const y = gamepad.axes[3] ?? 0;

      if (hand.hand === 'left') {
        // Push up brings the table closer; gripping first turns the stick into a scale control.
        if (hand.squeezing) this.handlers.onScale(-y, dt);
        else this.handlers.onDolly(-y, dt);
      } else {
        this.handlers.onRaise(-y, dt);
        // Turn in one-degree steps: the stick drives a speed, the accumulator only
        // releases whole degrees, so the cloud rotates smoothly instead of snapping 30°
        // at a time (and the dolly that follows keeps pointing where you look).
        const turn = Math.abs(x) > TURN_DEADZONE ? x : 0;
        if (turn === 0) {
          hand.turnAccum = 0;
        } else {
          hand.turnAccum += turn * TURN_SPEED * dt;
          const steps = Math.trunc(hand.turnAccum / TURN_STEP);
          if (steps !== 0) {
            hand.turnAccum -= steps * TURN_STEP;
            this.handlers.onTurn(steps * TURN_STEP);
          }
        }
      }

      const a = gamepad.buttons[4]?.pressed === true;
      const b = gamepad.buttons[5]?.pressed === true;
      if (a && !hand.buttons.a) {
        this.pulse(hand, 0.15, 15);
        this.handlers.onButtonA();
      }
      if (b && !hand.buttons.b) {
        this.pulse(hand, 0.15, 15);
        this.handlers.onButtonB();
      }
      hand.buttons.a = a;
      hand.buttons.b = b;
    }
  }

  private gamepadOf(hand: Hand): Gamepad | null {
    const session = this.renderer.xr.getSession();
    if (!session) return null;
    for (const source of session.inputSources) {
      if (source.handedness === hand) return source.gamepad ?? null;
    }
    return null;
  }

  private pulse(hand: HandState, intensity: number, duration: number): void {
    const gamepad = this.gamepadOf(hand.hand);
    const actuator = (gamepad as unknown as { hapticActuators?: GamepadHapticActuator[] })
      ?.hapticActuators?.[0];
    void actuator?.pulse(intensity, duration).catch(() => undefined);
  }
}
