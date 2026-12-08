import {
  type MutablePhysicsVec3,
  VEC3_FORWARD,
  VEC3_RIGHT,
  clamp,
  quatRotateVec3,
  quatRotateVec3Into,
} from './math';
import type { PhysicsQuat, PhysicsVec3 } from './types';

/** Penetration slop (meters) absorbed without jittery positional separation. */
export const CAR_COLLISION_SLOP_METERS = 0.005;

/** Positional separation fraction applied per fixed 120 Hz step (Baumgarte-style damping). */
export const CAR_COLLISION_POSITION_BIAS = 0.8;

/** Maximum single-step positional correction (meters) preventing wall tunneling on extreme overlaps. */
export const CAR_COLLISION_MAX_SEPARATION_METERS = 0.45;

/** Restitution for shallow side-by-side grazing contact (low bounce, smooth rub). */
export const CAR_COLLISION_MIN_RESTITUTION = 0.1;

/** Restitution for sharp bumper-to-bumper contact (firm thud without pinballing). */
export const CAR_COLLISION_MAX_RESTITUTION = 0.22;

/** Coulomb tangential friction coefficient for car-to-car door rubbing (prevents snagging). */
export const CAR_COLLISION_TANGENT_FRICTION = 0.16;

/** Maximum single-step yaw angular velocity delta (rad/s) injected by one car-car contact. */
export const CAR_COLLISION_MAX_YAW_DELTA_RAD_S = 2.2;

/** Minimum normal closing speed (m/s) required to emit a car-car impact audio trigger. */
export const CAR_COLLISION_AUDIO_THRESHOLD_MPS = 1.5;

/**
 * Horizontal 2D Oriented Bounding Box (OBB) state for a single vehicle derived from
 * verified `CarPhysicsSpec` dimensions (`length`, `width`, `height`) and rigid-body state.
 */
export interface CarCollisionBody {
  readonly id: string;
  /** World center position (meters, `+Y` up). Mutated in-place when resolved via `resolveMultiCarCollisions`. */
  posX: number;
  posY: number;
  posZ: number;
  /** Horizontal unit right vector (`+X` local projected onto XZ). */
  rightX: number;
  rightZ: number;
  /** Horizontal unit forward vector (`-Z` local projected onto XZ). */
  fwdX: number;
  fwdZ: number;
  /** Half-extents derived from `CarDimensions` / `CarModel` (meters). */
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly halfLength: number;
  /** Horizontal bounding circle radius `hypot(halfWidth, halfLength)` for O(1) broadphase. */
  readonly boundingRadius: number;
  /** Mass and vertical yaw moment of inertia (`kg`, `kg·m^2`). */
  readonly massKg: number;
  readonly inertiaY: number;
  /** World horizontal velocity (m/s) and yaw angular rate (rad/s). Mutated in-place during resolution. */
  velX: number;
  velZ: number;
  yawRate: number;
  /** Accumulated deltas written during `resolveMultiCarCollisions` (zeroed at start of pass). */
  deltaPosX: number;
  deltaPosZ: number;
  deltaVelX: number;
  deltaVelZ: number;
  deltaYawRate: number;
  collided: boolean;
  maxClosingSpeedMps: number;
}

export interface CarObbContact {
  readonly collided: boolean;
  /** Penetration depth (meters, `> 0` when overlapping). */
  readonly penetration: number;
  /** Horizontal unit contact normal pointing from body A toward body B (`ny = 0`). */
  readonly normalX: number;
  readonly normalZ: number;
  /** Approximate world XZ contact point for lever-arm yaw torque. */
  readonly contactX: number;
  readonly contactZ: number;
}

export interface CarPairResolution {
  readonly collided: boolean;
  readonly penetration: number;
  readonly closingSpeedMps: number;
  readonly normalX: number;
  readonly normalZ: number;
  readonly sepAX: number;
  readonly sepAZ: number;
  readonly sepBX: number;
  readonly sepBZ: number;
  readonly dVelAX: number;
  readonly dVelAZ: number;
  readonly dYawA: number;
  readonly dVelBX: number;
  readonly dVelBZ: number;
  readonly dYawB: number;
}

export interface MultiCarCollisionSummary {
  readonly pairCollisionCount: number;
  readonly maxClosingSpeedMps: number;
  /** Highest closing speed (m/s) involving body index `0` (player), or `0` if untouched. */
  readonly playerMaxClosingSpeedMps: number;
}

export interface MutableMultiCarCollisionSummary {
  pairCollisionCount: number;
  maxClosingSpeedMps: number;
  playerMaxClosingSpeedMps: number;
}

interface MutableCarObbContact {
  collided: boolean;
  penetration: number;
  normalX: number;
  normalZ: number;
  contactX: number;
  contactZ: number;
}

interface MutableCarPairResolution {
  collided: boolean;
  penetration: number;
  closingSpeedMps: number;
  normalX: number;
  normalZ: number;
  sepAX: number;
  sepAZ: number;
  sepBX: number;
  sepBZ: number;
  dVelAX: number;
  dVelAZ: number;
  dYawA: number;
  dVelBX: number;
  dVelBZ: number;
  dYawB: number;
}

const SCRATCH_RIGHT_VEC: MutablePhysicsVec3 = { x: 1, y: 0, z: 0 };
const SCRATCH_FWD_VEC: MutablePhysicsVec3 = { x: 0, y: 0, z: -1 };
const SCRATCH_CONTACT: MutableCarObbContact = {
  collided: false,
  penetration: 0,
  normalX: 0,
  normalZ: 0,
  contactX: 0,
  contactZ: 0,
};
const SCRATCH_PAIR_RES: MutableCarPairResolution = {
  collided: false,
  penetration: 0,
  closingSpeedMps: 0,
  normalX: 0,
  normalZ: 0,
  sepAX: 0,
  sepAZ: 0,
  sepBX: 0,
  sepBZ: 0,
  dVelAX: 0,
  dVelAZ: 0,
  dYawA: 0,
  dVelBX: 0,
  dVelBZ: 0,
  dYawB: 0,
};

const NO_CONTACT: CarObbContact = Object.freeze({
  collided: false,
  penetration: 0,
  normalX: 0,
  normalZ: 0,
  contactX: 0,
  contactZ: 0,
});

const NO_PAIR_RESOLUTION: CarPairResolution = Object.freeze({
  collided: false,
  penetration: 0,
  closingSpeedMps: 0,
  normalX: 0,
  normalZ: 0,
  sepAX: 0,
  sepAZ: 0,
  sepBX: 0,
  sepBZ: 0,
  dVelAX: 0,
  dVelAZ: 0,
  dYawA: 0,
  dVelBX: 0,
  dVelBZ: 0,
  dYawB: 0,
});

/**
 * Helper constructing a mutable `CarCollisionBody` from standard rigid-body/spec fields.
 */
export function createCarCollisionBody(params: {
  readonly id: string;
  readonly position: PhysicsVec3;
  readonly orientation: PhysicsQuat;
  readonly linearVelocity: PhysicsVec3;
  readonly angularVelocity: PhysicsVec3;
  readonly halfExtents: PhysicsVec3;
  readonly massKg: number;
  readonly inertiaY: number;
}): CarCollisionBody {
  const right = quatRotateVec3(params.orientation, VEC3_RIGHT);
  const fwd = quatRotateVec3(params.orientation, VEC3_FORWARD);
  const rLen = Math.hypot(right.x, right.z);
  const fLen = Math.hypot(fwd.x, fwd.z);
  const rx = rLen > 1e-6 ? right.x / rLen : 1;
  const rz = rLen > 1e-6 ? right.z / rLen : 0;
  const fx = fLen > 1e-6 ? fwd.x / fLen : 0;
  const fz = fLen > 1e-6 ? fwd.z / fLen : -1;

  const halfWidth = Math.max(0.25, params.halfExtents.x);
  const halfHeight = Math.max(0.25, params.halfExtents.y);
  const halfLength = Math.max(0.5, params.halfExtents.z);

  return {
    id: params.id,
    posX: params.position.x,
    posY: params.position.y,
    posZ: params.position.z,
    rightX: rx,
    rightZ: rz,
    fwdX: fx,
    fwdZ: fz,
    halfWidth,
    halfHeight,
    halfLength,
    boundingRadius: Math.hypot(halfWidth, halfLength),
    massKg: Math.max(200, params.massKg),
    inertiaY: Math.max(150, params.inertiaY),
    velX: params.linearVelocity.x,
    velZ: params.linearVelocity.z,
    yawRate: params.angularVelocity.y,
    deltaPosX: 0,
    deltaPosZ: 0,
    deltaVelX: 0,
    deltaVelZ: 0,
    deltaYawRate: 0,
    collided: false,
    maxClosingSpeedMps: 0,
  };
}

/**
 * Updates an existing `CarCollisionBody` in-place from current vehicle telemetry (zero allocations).
 */
export function syncCarCollisionBodyInPlace(
  body: CarCollisionBody,
  position: PhysicsVec3,
  orientation: PhysicsQuat,
  linearVelocity: PhysicsVec3,
  angularVelocity: PhysicsVec3,
): void {
  quatRotateVec3Into(orientation, VEC3_RIGHT, SCRATCH_RIGHT_VEC);
  quatRotateVec3Into(orientation, VEC3_FORWARD, SCRATCH_FWD_VEC);
  const rLen = Math.hypot(SCRATCH_RIGHT_VEC.x, SCRATCH_RIGHT_VEC.z);
  const fLen = Math.hypot(SCRATCH_FWD_VEC.x, SCRATCH_FWD_VEC.z);

  body.posX = position.x;
  body.posY = position.y;
  body.posZ = position.z;
  body.rightX = rLen > 1e-6 ? SCRATCH_RIGHT_VEC.x / rLen : 1;
  body.rightZ = rLen > 1e-6 ? SCRATCH_RIGHT_VEC.z / rLen : 0;
  body.fwdX = fLen > 1e-6 ? SCRATCH_FWD_VEC.x / fLen : 0;
  body.fwdZ = fLen > 1e-6 ? SCRATCH_FWD_VEC.z / fLen : -1;
  body.velX = linearVelocity.x;
  body.velZ = linearVelocity.z;
  body.yawRate = angularVelocity.y;
  body.deltaPosX = 0;
  body.deltaPosZ = 0;
  body.deltaVelX = 0;
  body.deltaVelZ = 0;
  body.deltaYawRate = 0;
  body.collided = false;
  body.maxClosingSpeedMps = 0;
}

/**
 * Projects half-extent of OBB `b` onto unit horizontal axis `(ax, az)`.
 */
function projectObbRadius(b: CarCollisionBody, ax: number, az: number): number {
  return (
    Math.abs(ax * b.rightX + az * b.rightZ) * b.halfWidth +
    Math.abs(ax * b.fwdX + az * b.fwdZ) * b.halfLength
  );
}

function detectCarObbCollisionInto(
  a: CarCollisionBody,
  b: CarCollisionBody,
  out: MutableCarObbContact,
): boolean {
  // 1. Vertical Y overlap broadphase (allows bridges/overpasses without phantom collisions).
  if (Math.abs(b.posY - a.posY) >= a.halfHeight + b.halfHeight) {
    out.collided = false;
    return false;
  }

  // 2. Horizontal XZ bounding-circle broadphase.
  const dx = b.posX - a.posX;
  const dz = b.posZ - a.posZ;
  const maxRad = a.boundingRadius + b.boundingRadius;
  if (dx * dx + dz * dz >= maxRad * maxRad) {
    out.collided = false;
    return false;
  }

  // 3. 2D SAT across the 4 candidate axes (rightA, fwdA, rightB, fwdB).
  let minOverlap = Number.POSITIVE_INFINITY;
  let bestAxisX = 1;
  let bestAxisZ = 0;
  let referenceIsA = true;

  // Axis 0: A.right
  {
    const ax = a.rightX;
    const az = a.rightZ;
    const dist = Math.abs(dx * ax + dz * az);
    const overlap = a.halfWidth + projectObbRadius(b, ax, az) - dist;
    if (overlap <= 0) {
      out.collided = false;
      return false;
    }
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestAxisX = ax;
      bestAxisZ = az;
      referenceIsA = true;
    }
  }
  // Axis 1: A.fwd
  {
    const ax = a.fwdX;
    const az = a.fwdZ;
    const dist = Math.abs(dx * ax + dz * az);
    const overlap = a.halfLength + projectObbRadius(b, ax, az) - dist;
    if (overlap <= 0) {
      out.collided = false;
      return false;
    }
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestAxisX = ax;
      bestAxisZ = az;
      referenceIsA = true;
    }
  }
  // Axis 2: B.right
  {
    const ax = b.rightX;
    const az = b.rightZ;
    const dist = Math.abs(dx * ax + dz * az);
    const overlap = projectObbRadius(a, ax, az) + b.halfWidth - dist;
    if (overlap <= 0) {
      out.collided = false;
      return false;
    }
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestAxisX = ax;
      bestAxisZ = az;
      referenceIsA = false;
    }
  }
  // Axis 3: B.fwd
  {
    const ax = b.fwdX;
    const az = b.fwdZ;
    const dist = Math.abs(dx * ax + dz * az);
    const overlap = projectObbRadius(a, ax, az) + b.halfLength - dist;
    if (overlap <= 0) {
      out.collided = false;
      return false;
    }
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestAxisX = ax;
      bestAxisZ = az;
      referenceIsA = false;
    }
  }

  // Orient normal strictly from A toward B.
  let nx = bestAxisX;
  let nz = bestAxisZ;
  if (dx * nx + dz * nz < 0) {
    nx = -nx;
    nz = -nz;
  }

  // Contact point from incident body's deepest support feature along normal (inline, zero tuple alloc).
  const inc = referenceIsA ? b : a;
  const dirX = referenceIsA ? -nx : nx;
  const dirZ = referenceIsA ? -nz : nz;
  const dotR = inc.rightX * dirX + inc.rightZ * dirZ;
  const dotF = inc.fwdX * dirX + inc.fwdZ * dirZ;
  const eps = 0.08;
  const signR = Math.abs(dotR) <= eps ? 0 : dotR > 0 ? 1 : -1;
  const signF = Math.abs(dotF) <= eps ? 0 : dotF > 0 ? 1 : -1;

  out.collided = true;
  out.penetration = minOverlap;
  out.normalX = nx;
  out.normalZ = nz;
  out.contactX = inc.posX + signR * inc.halfWidth * inc.rightX + signF * inc.halfLength * inc.fwdX;
  out.contactZ = inc.posZ + signR * inc.halfWidth * inc.rightZ + signF * inc.halfLength * inc.fwdZ;
  return true;
}

/**
 * Broadphase (Y-overlap + XZ bounding circle) + exact 2D Separating Axis Theorem (SAT) narrowphase
 * between two vehicle OBBs. Returns contact normal oriented strictly from A toward B (`ny = 0`).
 */
export function detectCarObbCollision(a: CarCollisionBody, b: CarCollisionBody): CarObbContact {
  if (!detectCarObbCollisionInto(a, b, SCRATCH_CONTACT)) {
    return NO_CONTACT;
  }
  return {
    collided: true,
    penetration: SCRATCH_CONTACT.penetration,
    normalX: SCRATCH_CONTACT.normalX,
    normalZ: SCRATCH_CONTACT.normalZ,
    contactX: SCRATCH_CONTACT.contactX,
    contactZ: SCRATCH_CONTACT.contactZ,
  };
}

function resolveCarPairCollisionInto(
  a: CarCollisionBody,
  b: CarCollisionBody,
  out: MutableCarPairResolution,
): boolean {
  if (!detectCarObbCollisionInto(a, b, SCRATCH_CONTACT)) {
    out.collided = false;
    return false;
  }

  const invMassA = 1 / a.massKg;
  const invMassB = 1 / b.massKg;
  const invMassSum = invMassA + invMassB;
  const invInertiaA = 1 / a.inertiaY;
  const invInertiaB = 1 / b.inertiaY;

  const nx = SCRATCH_CONTACT.normalX;
  const nz = SCRATCH_CONTACT.normalZ;

  // 1. Clamped inverse-mass-weighted horizontal positional separation
  const rawSep = Math.max(0, SCRATCH_CONTACT.penetration - CAR_COLLISION_SLOP_METERS) * CAR_COLLISION_POSITION_BIAS;
  const totalSep = Math.min(rawSep, CAR_COLLISION_MAX_SEPARATION_METERS);
  const shareA = invMassA / invMassSum;
  const shareB = invMassB / invMassSum;
  const sepAX = -nx * totalSep * shareA;
  const sepAZ = -nz * totalSep * shareA;
  const sepBX = nx * totalSep * shareB;
  const sepBZ = nz * totalSep * shareB;

  // 2. Contact-point relative velocity (v_contact = v_com + omega × r; in +Y up: (0, wy, 0) × (rx, 0, rz) = (wy*rz, 0, -wy*rx))
  const rAx = SCRATCH_CONTACT.contactX - a.posX;
  const rAz = SCRATCH_CONTACT.contactZ - a.posZ;
  const rBx = SCRATCH_CONTACT.contactX - b.posX;
  const rBz = SCRATCH_CONTACT.contactZ - b.posZ;

  const vAx = a.velX + a.yawRate * rAz;
  const vAz = a.velZ - a.yawRate * rAx;
  const vBx = b.velX + b.yawRate * rBz;
  const vBz = b.velZ - b.yawRate * rBx;

  // Relative velocity of B with respect to A along normal (A -> B): negative means approaching.
  const relVx = vBx - vAx;
  const relVz = vBz - vAz;
  const vn = relVx * nx + relVz * nz;

  out.collided = true;
  out.penetration = SCRATCH_CONTACT.penetration;
  out.normalX = nx;
  out.normalZ = nz;
  out.sepAX = sepAX;
  out.sepAZ = sepAZ;
  out.sepBX = sepBX;
  out.sepBZ = sepBZ;

  if (vn >= 0) {
    out.closingSpeedMps = 0;
    out.dVelAX = 0;
    out.dVelAZ = 0;
    out.dYawA = 0;
    out.dVelBX = 0;
    out.dVelBZ = 0;
    out.dYawB = 0;
    return true;
  }

  const closingSpeed = -vn;
  const relSpeed = Math.hypot(relVx, relVz);
  // Modulate restitution smoothly: low on grazing rubs, slightly firmer on direct impacts.
  const directness = relSpeed > 1e-4 ? clamp(closingSpeed / relSpeed, 0, 1) : 1;
  const restitution =
    CAR_COLLISION_MIN_RESTITUTION +
    (CAR_COLLISION_MAX_RESTITUTION - CAR_COLLISION_MIN_RESTITUTION) * directness;

  // Cross product Y component: (r × n)_y = r_z * n_x - r_x * n_z
  const rACrossN = rAz * nx - rAx * nz;
  const rBCrossN = rBz * nx - rBx * nz;
  const effInvMassN =
    invMassSum + rACrossN * rACrossN * invInertiaA + rBCrossN * rBCrossN * invInertiaB;

  const jn = effInvMassN > 1e-9 ? (-(1 + restitution) * vn) / effInvMassN : 0;

  // 3. Tangential Coulomb friction impulse (moderate door rub without snagging)
  const tx = -nz;
  const tz = nx;
  const vt = relVx * tx + relVz * tz;
  let jt = 0;
  if (Math.abs(vt) > 1e-5 && jn > 0) {
    const rACrossT = rAz * tx - rAx * tz;
    const rBCrossT = rBz * tx - rBx * tz;
    const effInvMassT =
      invMassSum + rACrossT * rACrossT * invInertiaA + rBCrossT * rBCrossT * invInertiaB;
    const rawJt = effInvMassT > 1e-9 ? -vt / effInvMassT : 0;
    const maxJt = CAR_COLLISION_TANGENT_FRICTION * jn;
    jt = clamp(rawJt, -maxJt, maxJt);
  }

  // Total impulse applied to B (+J) and A (-J)
  const impX = jn * nx + jt * tx;
  const impZ = jn * nz + jt * tz;

  const dVelAX = -impX * invMassA;
  const dVelAZ = -impZ * invMassA;
  const dVelBX = impX * invMassB;
  const dVelBZ = impZ * invMassB;

  // Yaw torque impulse: (r × J)_y = r_z * J_x - r_x * J_z (damped slightly to keep bumper rubs controllable)
  const rawDYawA = -(rAz * impX - rAx * impZ) * invInertiaA * 0.65;
  const rawDYawB = (rBz * impX - rBx * impZ) * invInertiaB * 0.65;
  out.closingSpeedMps = closingSpeed;
  out.dVelAX = dVelAX;
  out.dVelAZ = dVelAZ;
  out.dYawA = clamp(rawDYawA, -CAR_COLLISION_MAX_YAW_DELTA_RAD_S, CAR_COLLISION_MAX_YAW_DELTA_RAD_S);
  out.dVelBX = dVelBX;
  out.dVelBZ = dVelBZ;
  out.dYawB = clamp(rawDYawB, -CAR_COLLISION_MAX_YAW_DELTA_RAD_S, CAR_COLLISION_MAX_YAW_DELTA_RAD_S);
  return true;
}

/**
 * Resolves a single pair of overlapping vehicle OBBs into horizontal positional separation,
 * 2D rigid-body normal + Coulomb friction impulses, and bounded yaw angular velocity deltas.
 * Pure function (does not mutate inputs).
 */
export function resolveCarPairCollision(a: CarCollisionBody, b: CarCollisionBody): CarPairResolution {
  if (!resolveCarPairCollisionInto(a, b, SCRATCH_PAIR_RES)) {
    return NO_PAIR_RESOLUTION;
  }
  return {
    collided: true,
    penetration: SCRATCH_PAIR_RES.penetration,
    closingSpeedMps: SCRATCH_PAIR_RES.closingSpeedMps,
    normalX: SCRATCH_PAIR_RES.normalX,
    normalZ: SCRATCH_PAIR_RES.normalZ,
    sepAX: SCRATCH_PAIR_RES.sepAX,
    sepAZ: SCRATCH_PAIR_RES.sepAZ,
    sepBX: SCRATCH_PAIR_RES.sepBX,
    sepBZ: SCRATCH_PAIR_RES.sepBZ,
    dVelAX: SCRATCH_PAIR_RES.dVelAX,
    dVelAZ: SCRATCH_PAIR_RES.dVelAZ,
    dYawA: SCRATCH_PAIR_RES.dYawA,
    dVelBX: SCRATCH_PAIR_RES.dVelBX,
    dVelBZ: SCRATCH_PAIR_RES.dVelBZ,
    dYawB: SCRATCH_PAIR_RES.dYawB,
  };
}

/**
 * Resolves all overlapping pairs among `bodies` in-place (deterministic index order `i < j`,
 * `O(N^2)` = only `15` pair checks for 6 cars, zero per-tick allocations when `outSummary` is supplied).
 * Accumulates net position/velocity/yaw deltas on each `CarCollisionBody` for clean application
 * to `VehicleSimulation` followed by per-car wall-barrier safety clamping.
 */
export function resolveMultiCarCollisions(
  bodies: readonly CarCollisionBody[],
  iterations = 2,
  outSummary?: MutableMultiCarCollisionSummary,
): MultiCarCollisionSummary {
  const count = bodies.length;
  for (let i = 0; i < count; i += 1) {
    const b = bodies[i]!;
    b.deltaPosX = 0;
    b.deltaPosZ = 0;
    b.deltaVelX = 0;
    b.deltaVelZ = 0;
    b.deltaYawRate = 0;
    b.collided = false;
    b.maxClosingSpeedMps = 0;
  }

  let pairCollisionCount = 0;
  let maxClosingSpeedMps = 0;
  let playerMaxClosingSpeedMps = 0;
  const maxIter = Math.max(1, Math.min(4, Math.floor(iterations)));

  for (let iter = 0; iter < maxIter; iter += 1) {
    let anyHit = false;
    for (let i = 0; i < count; i += 1) {
      const a = bodies[i]!;
      for (let j = i + 1; j < count; j += 1) {
        const b = bodies[j]!;
        if (!resolveCarPairCollisionInto(a, b, SCRATCH_PAIR_RES)) {
          continue;
        }
        anyHit = true;
        if (iter === 0) {
          pairCollisionCount += 1;
        }

        const res = SCRATCH_PAIR_RES;
        a.posX += res.sepAX;
        a.posZ += res.sepAZ;
        a.velX += res.dVelAX;
        a.velZ += res.dVelAZ;
        a.yawRate += res.dYawA;
        a.deltaPosX += res.sepAX;
        a.deltaPosZ += res.sepAZ;
        a.deltaVelX += res.dVelAX;
        a.deltaVelZ += res.dVelAZ;
        a.deltaYawRate += res.dYawA;
        a.collided = true;
        if (res.closingSpeedMps > a.maxClosingSpeedMps) {
          a.maxClosingSpeedMps = res.closingSpeedMps;
        }

        b.posX += res.sepBX;
        b.posZ += res.sepBZ;
        b.velX += res.dVelBX;
        b.velZ += res.dVelBZ;
        b.yawRate += res.dYawB;
        b.deltaPosX += res.sepBX;
        b.deltaPosZ += res.sepBZ;
        b.deltaVelX += res.dVelBX;
        b.deltaVelZ += res.dVelBZ;
        b.deltaYawRate += res.dYawB;
        b.collided = true;
        if (res.closingSpeedMps > b.maxClosingSpeedMps) {
          b.maxClosingSpeedMps = res.closingSpeedMps;
        }

        if (res.closingSpeedMps > maxClosingSpeedMps) {
          maxClosingSpeedMps = res.closingSpeedMps;
        }
        if ((i === 0 || j === 0) && res.closingSpeedMps > playerMaxClosingSpeedMps) {
          playerMaxClosingSpeedMps = res.closingSpeedMps;
        }
      }
    }
    if (!anyHit) {
      break;
    }
  }

  if (outSummary !== undefined) {
    outSummary.pairCollisionCount = pairCollisionCount;
    outSummary.maxClosingSpeedMps = maxClosingSpeedMps;
    outSummary.playerMaxClosingSpeedMps = playerMaxClosingSpeedMps;
    return outSummary;
  }

  return {
    pairCollisionCount,
    maxClosingSpeedMps,
    playerMaxClosingSpeedMps,
  };
}
