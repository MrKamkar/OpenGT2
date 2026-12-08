import { mat4Perspective } from './math';
import { EMPTY_GPU_RESOURCE_COUNTS, type GpuResourceCounts } from './types';

/** Default resolution (`64×64` per face) of the real-time dynamic HD car reflection cubemap (`M13.3`). */
export const ENV_CUBEMAP_SIZE = 64;

/** Number of cubemap faces (`+X, -X, +Y, -Y, +Z, -Z`). */
export const ENV_CUBEMAP_FACE_COUNT = 6;

/** Maximum track segment distance (meters) drawn into a cubemap reflection face for strict draw-call control. */
export const ENV_CUBEMAP_MAX_TRACK_DISTANCE_METERS = 150;

/** Maximum opponent distance (meters) drawn into a cubemap reflection face. */
export const ENV_CUBEMAP_MAX_OPPONENT_DISTANCE_METERS = 75;

/** Standard WebGL2 enum defaults for structural mocks that omit cubemap constants. */
export const GL_TEXTURE_CUBE_MAP = 0x8513;
export const GL_TEXTURE_CUBE_MAP_POSITIVE_X = 0x8515;

export interface WebGL2EnvCubemapContext {
  readonly TEXTURE_CUBE_MAP?: number;
  readonly TEXTURE_CUBE_MAP_POSITIVE_X?: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly TEXTURE_WRAP_R?: number;
  readonly LINEAR: number;
  readonly CLAMP_TO_EDGE: number;
  readonly RGBA8: number;
  readonly RGBA: number;
  readonly UNSIGNED_BYTE: number;
  readonly DEPTH_COMPONENT24: number;
  readonly FRAMEBUFFER: number;
  readonly RENDERBUFFER: number;
  readonly COLOR_ATTACHMENT0: number;
  readonly DEPTH_ATTACHMENT: number;
  readonly FRAMEBUFFER_COMPLETE: number;
  readonly DEPTH_TEST: number;
  readonly LEQUAL: number;
  readonly BLEND: number;
  readonly COLOR_BUFFER_BIT: number;
  readonly DEPTH_BUFFER_BIT: number;
  readonly TEXTURE0: number;
  readonly TEXTURE2?: number;

  createTexture(): WebGLTexture | null;
  deleteTexture(texture: WebGLTexture | null): void;
  activeTexture(texture: number): void;
  bindTexture(target: number, texture: WebGLTexture | null): void;
  texParameteri(target: number, pname: number, param: number): void;
  texImage2D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;

  createFramebuffer(): WebGLFramebuffer | null;
  deleteFramebuffer(framebuffer: WebGLFramebuffer | null): void;
  bindFramebuffer(target: number, framebuffer: WebGLFramebuffer | null): void;
  framebufferTexture2D(
    target: number,
    attachment: number,
    textarget: number,
    texture: WebGLTexture | null,
    level: number,
  ): void;
  framebufferRenderbuffer(
    target: number,
    attachment: number,
    renderbuffertarget: number,
    renderbuffer: WebGLRenderbuffer | null,
  ): void;
  checkFramebufferStatus(target: number): number;

  createRenderbuffer(): WebGLRenderbuffer | null;
  deleteRenderbuffer(renderbuffer: WebGLRenderbuffer | null): void;
  bindRenderbuffer(target: number, renderbuffer: WebGLRenderbuffer | null): void;
  renderbufferStorage(
    target: number,
    internalformat: number,
    width: number,
    height: number,
  ): void;

  viewport(x: number, y: number, width: number, height: number): void;
  clearColor(red: number, green: number, blue: number, alpha: number): void;
  clear(mask: number): void;
  enable(cap: number): void;
  disable(cap: number): void;
  depthFunc(func: number): void;
  depthMask(flag: boolean): void;
}

/**
 * Standard OpenGL/WebGL cubemap face basis vectors `[right, up, back]` where `back = -forward`
 * so `view = [R, U, B]^T * T(-pos)` renders each `TEXTURE_CUBE_MAP_POSITIVE_X + face` face upright.
 */
const CUBEMAP_FACE_BASES: readonly (readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
])[] = Object.freeze([
  // 0: +X (forward = +X, up = -Y) -> right = -Z, up = -Y, back = -X
  Object.freeze([
    Object.freeze([0, 0, -1] as const),
    Object.freeze([0, -1, 0] as const),
    Object.freeze([-1, 0, 0] as const),
  ] as const),
  // 1: -X (forward = -X, up = -Y) -> right = +Z, up = -Y, back = +X
  Object.freeze([
    Object.freeze([0, 0, 1] as const),
    Object.freeze([0, -1, 0] as const),
    Object.freeze([1, 0, 0] as const),
  ] as const),
  // 2: +Y (forward = +Y, up = +Z) -> right = +X, up = +Z, back = -Y
  Object.freeze([
    Object.freeze([1, 0, 0] as const),
    Object.freeze([0, 0, 1] as const),
    Object.freeze([0, -1, 0] as const),
  ] as const),
  // 3: -Y (forward = -Y, up = -Z) -> right = +X, up = -Z, back = +Y
  Object.freeze([
    Object.freeze([1, 0, 0] as const),
    Object.freeze([0, 0, -1] as const),
    Object.freeze([0, 1, 0] as const),
  ] as const),
  // 4: +Z (forward = +Z, up = -Y) -> right = +X, up = -Y, back = -Z
  Object.freeze([
    Object.freeze([1, 0, 0] as const),
    Object.freeze([0, -1, 0] as const),
    Object.freeze([0, 0, -1] as const),
  ] as const),
  // 5: -Z (forward = -Z, up = -Y) -> right = -X, up = -Y, back = +Z
  Object.freeze([
    Object.freeze([-1, 0, 0] as const),
    Object.freeze([0, -1, 0] as const),
    Object.freeze([0, 0, 1] as const),
  ] as const),
]);

const CUBEMAP_PROJ_SCRATCH = mat4Perspective(Math.PI * 0.5, 1, 0.35, 220);
const CUBEMAP_VIEW_SCRATCH = new Float32Array(16);

function multiplyMat4Into(a: Float32Array, b: Float32Array, out: Float32Array): Float32Array {
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

/**
 * Pure zero-GC column-major `90°` `1:1` view-projection matrix builder for cubemap face `0..5`
 * centered at world position `(posX, posY, posZ)`.
 */
export function computeCubemapFaceViewProjectionInto(
  faceIndex: number,
  posX: number,
  posY: number,
  posZ: number,
  outViewProj: Float32Array,
): Float32Array {
  const safeFace = ((Math.trunc(faceIndex) % ENV_CUBEMAP_FACE_COUNT) + ENV_CUBEMAP_FACE_COUNT) % ENV_CUBEMAP_FACE_COUNT;
  const basis = CUBEMAP_FACE_BASES[safeFace]!;
  const r = basis[0];
  const u = basis[1];
  const b = basis[2];

  const v = CUBEMAP_VIEW_SCRATCH;
  v[0] = r[0];
  v[1] = u[0];
  v[2] = b[0];
  v[3] = 0;

  v[4] = r[1];
  v[5] = u[1];
  v[6] = b[1];
  v[7] = 0;

  v[8] = r[2];
  v[9] = u[2];
  v[10] = b[2];
  v[11] = 0;

  v[12] = -(r[0] * posX + r[1] * posY + r[2] * posZ);
  v[13] = -(u[0] * posX + u[1] * posY + u[2] * posZ);
  v[14] = -(b[0] * posX + b[1] * posY + b[2] * posZ);
  v[15] = 1;

  return multiplyMat4Into(CUBEMAP_PROJ_SCRATCH, v, outViewProj);
}

/**
 * Deterministic zero-GC amortized scheduler selecting exactly 1 cubemap face per frame (`0..5`).
 */
export class EnvCubemapScheduler {
  private cursor = 0;
  private renderedMask = 0;
  private totalUpdates = 0;

  public nextFaceIndex(): number {
    const face = this.cursor;
    this.cursor = (this.cursor + 1) % ENV_CUBEMAP_FACE_COUNT;
    this.renderedMask |= 1 << face;
    this.totalUpdates += 1;
    return face;
  }

  public isFullyPrimed(): boolean {
    return this.renderedMask === 0x3f;
  }

  public getRenderedFaceCount(): number {
    let count = 0;
    for (let i = 0; i < ENV_CUBEMAP_FACE_COUNT; i += 1) {
      if ((this.renderedMask & (1 << i)) !== 0) {
        count += 1;
      }
    }
    return count;
  }

  public getTotalUpdates(): number {
    return this.totalUpdates;
  }

  public reset(): void {
    this.cursor = 0;
    this.renderedMask = 0;
    this.totalUpdates = 0;
  }
}

/**
 * Lazy-allocated real-time `64×64` WebGL2 dynamic environment cubemap (`M13.3`) amortized at
 * 1 face per frame. Allocates 0 GPU resources until `High`/`Ultra` cubemap reflections are active,
 * guards against WebGL feedback loops, and tears down cleanly on `webglcontextlost` / `dispose()`.
 */
export class DynamicEnvCubemap {
  public readonly size: number;
  public readonly scheduler = new EnvCubemapScheduler();

  private readonly gl: WebGL2EnvCubemapContext;
  private texture: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private depthRb: WebGLRenderbuffer | null = null;
  private disposed = false;

  public constructor(gl: WebGL2EnvCubemapContext, size = ENV_CUBEMAP_SIZE) {
    this.gl = gl;
    this.size = Math.max(16, Math.floor(size));
  }

  public isAllocated(): boolean {
    return this.texture !== null && this.fbo !== null && this.depthRb !== null;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getTexture(): WebGLTexture | null {
    return this.texture;
  }

  /**
   * Lazily allocates the `64×64` `TEXTURE_CUBE_MAP`, FBO, and depth renderbuffer.
   * Returns `false` if the context is disposed or lacks cubemap support.
   */
  public ensureAllocated(): boolean {
    if (this.disposed) {
      return false;
    }
    if (this.isAllocated()) {
      return true;
    }

    const gl = this.gl;
    const cubeTarget = gl.TEXTURE_CUBE_MAP ?? GL_TEXTURE_CUBE_MAP;
    const posX = gl.TEXTURE_CUBE_MAP_POSITIVE_X ?? GL_TEXTURE_CUBE_MAP_POSITIVE_X;

    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    const depthRb = gl.createRenderbuffer();

    if (tex === null || fbo === null || depthRb === null) {
      if (tex !== null) gl.deleteTexture(tex);
      if (fbo !== null) gl.deleteFramebuffer(fbo);
      if (depthRb !== null) gl.deleteRenderbuffer(depthRb);
      return false;
    }

    try {
      gl.bindTexture(cubeTarget, tex);
      gl.texParameteri(cubeTarget, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(cubeTarget, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(cubeTarget, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(cubeTarget, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (typeof gl.TEXTURE_WRAP_R === 'number') {
        gl.texParameteri(cubeTarget, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      }
      for (let face = 0; face < ENV_CUBEMAP_FACE_COUNT; face += 1) {
        gl.texImage2D(
          posX + face,
          0,
          gl.RGBA8,
          this.size,
          this.size,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
      }
      gl.bindTexture(cubeTarget, null);

      gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.size, this.size);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, posX, tex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`Incomplete EnvCubemap framebuffer: 0x${status.toString(16)}`);
      }
    } catch {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(cubeTarget, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteRenderbuffer(depthRb);
      gl.deleteTexture(tex);
      return false;
    }

    this.texture = tex;
    this.fbo = fbo;
    this.depthRb = depthRb;
    return true;
  }

  /**
   * Binds `faceIndex` (`0..5`) as the render target, unbinds the cubemap from sampler unit 2
   * to prevent WebGL feedback loops, and clears color + depth.
   */
  public beginFacePass(
    faceIndex: number,
    clearR: number,
    clearG: number,
    clearB: number,
  ): boolean {
    if (!this.ensureAllocated() || this.fbo === null || this.texture === null) {
      return false;
    }
    const gl = this.gl;
    const cubeTarget = gl.TEXTURE_CUBE_MAP ?? GL_TEXTURE_CUBE_MAP;
    const posX = gl.TEXTURE_CUBE_MAP_POSITIVE_X ?? GL_TEXTURE_CUBE_MAP_POSITIVE_X;
    const safeFace =
      ((Math.trunc(faceIndex) % ENV_CUBEMAP_FACE_COUNT) + ENV_CUBEMAP_FACE_COUNT) %
      ENV_CUBEMAP_FACE_COUNT;

    // Prevent WebGL feedback loop by unbinding the cubemap from texture unit 2 before attaching.
    const texUnit2 = gl.TEXTURE2 ?? gl.TEXTURE0 + 2;
    gl.activeTexture(texUnit2);
    gl.bindTexture(cubeTarget, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      posX + safeFace,
      this.texture,
      0,
    );
    gl.viewport(0, 0, this.size, this.size);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);
    gl.clearColor(clearR, clearG, clearB, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    return true;
  }

  public endFacePass(): void {
    if (!this.disposed) {
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    }
  }

  /**
   * Releases GPU cubemap storage immediately (e.g., when switching from `High`/`Ultra` to `Low`/`Medium`)
   * without marking the wrapper permanently disposed.
   */
  public releaseResources(): void {
    const gl = this.gl;
    if (this.fbo !== null) {
      gl.deleteFramebuffer(this.fbo);
      this.fbo = null;
    }
    if (this.depthRb !== null) {
      gl.deleteRenderbuffer(this.depthRb);
      this.depthRb = null;
    }
    if (this.texture !== null) {
      gl.deleteTexture(this.texture);
      this.texture = null;
    }
    this.scheduler.reset();
  }

  public getResourceCounts(): GpuResourceCounts {
    if (this.disposed || !this.isAllocated()) {
      return EMPTY_GPU_RESOURCE_COUNTS;
    }
    return {
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: 1,
      framebuffers: 1,
      renderbuffers: 1,
    };
  }

  public invalidateOnContextLost(): void {
    this.disposed = true;
    this.texture = null;
    this.fbo = null;
    this.depthRb = null;
    this.scheduler.reset();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.releaseResources();
  }
}
