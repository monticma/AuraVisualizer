import * as THREE from 'three';

/**
 * Selection feedback without moving the camera: a pulsing ring around the node. Replaces the
 * desktop's "fly to node", which is forbidden in VR.
 *
 * There used to be a vertical shaft here; together with the edge ribbons it read as a small
 * antenna sprouting from the graph, which is exactly the confusion we removed.
 */

const DURATION = 4;
const BASE_RING = 0.02;

export class Beacon {
  readonly group = new THREE.Group();

  private readonly ring: THREE.Mesh;
  private elapsed = 0;
  private radius = BASE_RING;

  constructor() {
    const ringMaterial = new THREE.MeshBasicMaterial({
      color: 0xbfe3ff,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.ring = new THREE.Mesh(new THREE.RingGeometry(0.82, 1, 48), ringMaterial);
    this.ring.rotation.x = -Math.PI / 2;

    this.group.add(this.ring);
    this.group.visible = false;
    this.group.renderOrder = 8;
  }

  show(position: THREE.Vector3, nodeRadius: number): void {
    this.group.position.copy(position);
    this.radius = Math.max(BASE_RING, nodeRadius * 2.2);
    this.elapsed = 0;
    this.group.visible = true;
  }

  hide(): void {
    this.group.visible = false;
  }

  get visible(): boolean {
    return this.group.visible;
  }

  update(dt: number): void {
    if (!this.group.visible) return;
    this.elapsed += dt;
    if (this.elapsed >= DURATION) {
      this.group.visible = false;
      return;
    }

    const pulse = (this.elapsed % 1.1) / 1.1;
    this.ring.scale.setScalar(this.radius * (1 + pulse * 1.6));
    (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - pulse);
    this.ring.position.y = 0.002;
  }
}
