import * as THREE from 'three';

/**
 * Places and moves the table. The headset owns the camera in XR, so every navigation input
 * acts on this rig: moving the table cannot induce vection, which is why no vignette is
 * needed and why the camera never moves on its own.
 */

/** Right stick: continuous turn, quantised to one degree by the caller. */
export const TURN_STEP = Math.PI / 180;

const DEFAULT_DISTANCE = 1.25;
const DEFAULT_HEIGHT = 0.85;
/** The table sits this far below the eyes, so it never lands at gaze height. */
const EYE_DROP = 0.38;
const DEFAULT_SCALE = 0.8;
const SCALE_MIN = 0.55;
const SCALE_MAX = 1.5;
const DOLLY_MIN = 0.6;
const DOLLY_MAX = 2.2;
const HEIGHT_MIN = 0.55;
const HEIGHT_MAX = 1.35;
const DOLLY_SPEED = 0.9; // m/s at full stick
const HEIGHT_SPEED = 0.45;
const SCALE_SPEED = 0.8;
const GRAB_HEIGHT_GAIN = 1.4;

const Y_AXIS = new THREE.Vector3(0, 1, 0);

export interface HeadPose {
  position: THREE.Vector3;
  yaw: number;
}

export class TableRig {
  private distance = DEFAULT_DISTANCE;
  private height = DEFAULT_HEIGHT;
  private readonly group: THREE.Group;
  private readonly head = new THREE.Vector3();
  private grab: { yaw: number; height: number; distance: number } | null = null;

  constructor(group: THREE.Group) {
    this.group = group;
    this.resetTransform();
  }

  /** Desktop uses the same group at identity; XR owns its transform. */
  resetTransform(): void {
    this.group.position.set(0, 0, 0);
    this.group.rotation.set(0, 0, 0);
    this.group.scale.setScalar(1);
    this.distance = DEFAULT_DISTANCE;
    this.height = DEFAULT_HEIGHT;
    this.grab = null;
  }

  /** Puts the table in front of the user, just below the gaze, at the resting distance. */
  recenter(head: HeadPose | null, eyeHeight = DEFAULT_HEIGHT + EYE_DROP): void {
    this.distance = DEFAULT_DISTANCE;
    this.height = THREE.MathUtils.clamp(eyeHeight - EYE_DROP, HEIGHT_MIN, HEIGHT_MAX);
    const yaw = head?.yaw ?? 0;
    const position = head?.position.clone() ?? new THREE.Vector3(0, 0, 0);
    if (head) this.head.copy(head.position);

    const forward = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    this.group.position.copy(position).addScaledVector(forward, this.distance);
    this.group.position.y = this.height;
    this.group.rotation.set(0, yaw, 0);
    this.group.scale.setScalar(DEFAULT_SCALE);
    this.grab = null;
  }

  setHead(position: THREE.Vector3): void {
    this.head.copy(position);
  }

  get currentHeight(): number {
    return this.height;
  }

  /**
   * Left stick: the cloud comes to you or moves away, along the line that actually joins
   * the viewer to it.
   *
   * The direction is read from the group's **position**, never from `group.rotation.y`:
   * a grip turn rotates the cloud in place, so its own yaw no longer says where it
   * stands. Rebuilding the position from that yaw (what this used to do) made the cloud
   * jump sideways by the grip angle the first time the stick moved after a rotation,
   * then dolly normally.
   */
  dolly(axis: number, dt: number): void {
    if (axis === 0) return;
    const dx = this.group.position.x - this.head.x;
    const dz = this.group.position.z - this.head.z;
    const length = Math.hypot(dx, dz);
    // Degenerate case: the cloud is on the viewer; fall back to its own yaw.
    const ux = length > 1e-4 ? dx / length : Math.sin(this.group.rotation.y);
    const uz = length > 1e-4 ? dz / length : Math.cos(this.group.rotation.y);
    const next = THREE.MathUtils.clamp(
      (length > 1e-4 ? length : this.distance) - axis * DOLLY_SPEED * dt,
      DOLLY_MIN,
      DOLLY_MAX,
    );
    this.group.position.set(this.head.x + ux * next, this.height, this.head.z + uz * next);
    this.distance = next;
  }

  /** Right stick up/down: the cloud rises or sinks — nothing horizontal moves. */
  raise(axis: number, dt: number): void {
    if (axis === 0) return;
    this.height = THREE.MathUtils.clamp(this.height + axis * HEIGHT_SPEED * dt, HEIGHT_MIN, HEIGHT_MAX);
    this.group.position.y = this.height;
  }

  /**
   * Right stick left/right: turns the graph around the viewer. Called with one-degree
   * steps (the stick handler quantises) so the cloud rotates smoothly instead of jumping
   * 30° at a time — a snap large enough to lose the node you were looking at.
   */
  rotate(delta: number): void {
    if (delta === 0) return;
    const offset = this.group.position.clone().sub(this.head);
    offset.y = 0;
    offset.applyAxisAngle(Y_AXIS, delta);
    this.group.position.copy(this.head).add(offset);
    this.group.position.y = this.height;
    this.group.rotation.y += delta;
  }

  /** Grip: rotate the table around its own centre and slide it vertically. */
  beginGrab(controller: THREE.Vector3): void {
    this.grab = {
      yaw: Math.atan2(controller.x - this.head.x, controller.z - this.head.z),
      height: controller.y,
      distance: this.distance,
    };
  }

  updateGrab(controller: THREE.Vector3): void {
    if (!this.grab) return;
    const yaw = Math.atan2(controller.x - this.head.x, controller.z - this.head.z);
    const delta = yaw - this.grab.yaw;
    this.group.rotation.y += delta;
    this.grab.yaw = yaw;

    const rise = (controller.y - this.grab.height) * GRAB_HEIGHT_GAIN;
    this.grab.height = controller.y;
    this.height = THREE.MathUtils.clamp(this.height + rise, HEIGHT_MIN, HEIGHT_MAX);
    this.group.position.y = this.height;
  }

  endGrab(): void {
    this.grab = null;
  }

  get grabbing(): boolean {
    return this.grab !== null;
  }

  /** Grip held + left stick: scales the table around its own origin. */
  scaleBy(axis: number, dt: number): void {
    if (axis === 0) return;
    const scale = this.group.scale.x * (1 + axis * SCALE_SPEED * dt);
    this.group.scale.setScalar(THREE.MathUtils.clamp(scale, SCALE_MIN, SCALE_MAX));
  }

}
