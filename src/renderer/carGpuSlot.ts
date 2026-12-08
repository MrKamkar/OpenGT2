import type { CarModel } from '../formats/car';
import { type IndexedImage, decodeIndexedImageToRgba } from '../formats/ps1';
import type { RenderMode } from './carRenderer';
import { HD_DEFAULT_MAX_ANISOTROPY, HdCarTextureArray } from './hdPipeline';
import { HdCarMaterialMaskArray } from './hdCarShader';
import { applyTextureAnisotropy } from './hdQuality';
import { type IndexedTextureHandle, uploadIndexedTexture } from './indexedTexture';
import { PS1_FIXED_POINT_SCALE } from './math';
import { CarRenderMesh } from './mesh';
import { buildStackedCarPaletteImage, getPaletteRowOffsetForSlot } from './ps1Math';
import {
  EMPTY_GPU_RESOURCE_COUNTS,
  type GpuResourceCounts,
  addResourceCounts,
} from './types';
import {
  CAR_WHEEL_CDP_PALETTE_INDEX,
  buildWheelMeshData,
  computeWheelArchMaxUpJounce,
  hasCdpWheelPalette,
} from './wheelMesh';

/** Distance thresholds (meters from camera) for opponent multi-LOD selection (`LOD0` -> `LOD1` -> `LOD2`). */
export const OPPONENT_LOD1_DISTANCE_METERS = 25;
export const OPPONENT_LOD2_DISTANCE_METERS = 75;

/** Minimal WebGL2 subset needed to allocate and dispose one car's GPU meshes and textures. */
export interface CarGpuSlotGlContext {
  readonly TEXTURE_2D_ARRAY: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly LINEAR: number;
  readonly LINEAR_MIPMAP_LINEAR?: number;
  readonly CLAMP_TO_EDGE: number;
  readonly UNPACK_ALIGNMENT: number;
  readonly RGBA8: number;
  readonly RGBA: number;
  readonly UNSIGNED_BYTE: number;
  createTexture(): WebGLTexture | null;
  deleteTexture(texture: WebGLTexture | null): void;
  bindTexture(target: number, texture: WebGLTexture | null): void;
  texParameteri(target: number, pname: number, param: number): void;
  texParameterf?(target: number, pname: number, param: number): void;
  generateMipmap?(target: number): void;
  getExtension?(extensionName: string): unknown;
  getParameter?(pname: number): unknown;
  pixelStorei(pname: number, param: number): void;
  texImage3D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    depth: number,
    border: number,
    format: number,
    type: number,
    srcData: ArrayBufferView | null,
  ): void;
}

export interface CreateCarGpuSlotOptions {
  readonly lodIndex?: number;
  readonly colorSlotIndex?: number;
  readonly enableDistanceLod?: boolean;
  readonly wheelFallbackTexture?: IndexedImage | null;
  readonly hdAnisotropy?: number;
}

/**
 * Returns the lowest local Y coordinate (meters) of the rendered `CarModel` tyre bottoms
 * (`min(wheel.y - radius)`), falling back to LOD `boundingBox.low.y` scaled by `2^(lod.scale - 16)`
 * only when no valid wheels are present.
 */
export function computeCarVisualBottomY(carModel: CarModel, lodIndex = 0): number {
  let minWheelBottom = Infinity;
  for (const wheel of carModel.wheels) {
    if (wheel.radiusMeters > 0.05 && Number.isFinite(wheel.positionMeters.y)) {
      const bottom = wheel.positionMeters.y - wheel.radiusMeters;
      if (bottom < minWheelBottom) {
        minWheelBottom = bottom;
      }
    }
  }
  if (Number.isFinite(minWheelBottom)) {
    return minWheelBottom;
  }

  const lod = carModel.lods[lodIndex] ?? carModel.lods[0];
  if (lod !== undefined && Number.isFinite(lod.boundingBox.low.y)) {
    return (lod.boundingBox.low.y * lod.vertexScale) / PS1_FIXED_POINT_SCALE;
  }

  return 0;
}

function createWheelFallbackHdTexture(
  gl: CarGpuSlotGlContext,
  image: IndexedImage,
  maxAnisotropy: number,
): WebGLTexture {
  const rgba = decodeIndexedImageToRgba(image, 0, {
    transparencyMode: 'transparent-zero',
  });
  const tex = gl.createTexture();
  if (tex === null) {
    throw new Error('Failed to create fallback wheel HD texture array.');
  }
  const canMipmap =
    typeof gl.generateMipmap === 'function' && typeof gl.LINEAR_MIPMAP_LINEAR === 'number';
  try {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.texParameteri(
      gl.TEXTURE_2D_ARRAY,
      gl.TEXTURE_MIN_FILTER,
      canMipmap ? gl.LINEAR_MIPMAP_LINEAR! : gl.LINEAR,
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    applyTextureAnisotropy(gl, gl.TEXTURE_2D_ARRAY, maxAnisotropy);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      gl.RGBA8,
      rgba.width,
      rgba.height,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgba.rgba,
    );
    if (canMipmap) {
      gl.generateMipmap!(gl.TEXTURE_2D_ARRAY);
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    return tex;
  } catch (error) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.deleteTexture(tex);
    throw error;
  }
}

/**
 * Self-contained GPU resource bundle for one authentic `CarModel` (body LOD meshes, front/rear
 * wheel meshes, PS1 indexed texture, HD texture array, and optional fallback wheel texture).
 * Tracks every allocated GPU resource and guarantees 0 leaks on `dispose()` or allocation failure.
 */
export class CarGpuSlot<
  TGl extends CarGpuSlotGlContext &
    Parameters<typeof CarRenderMesh.fromCarModel>[0] &
    Parameters<typeof uploadIndexedTexture>[0] &
    ConstructorParameters<typeof HdCarTextureArray>[0],
> {
  public readonly carModel: CarModel;
  public readonly primaryLodIndex: number;
  public readonly visualBottomY: number;
  public readonly wheelArchMaxUpJounce: readonly [number, number, number, number];
  public readonly frontWheelMesh: CarRenderMesh | null;
  public readonly rearWheelMesh: CarRenderMesh | null;
  public readonly usesCdpWheelPalette: boolean;
  public readonly ps1Tex: IndexedTextureHandle | null;

  private readonly gl: TGl;
  private readonly lodMeshes: readonly (CarRenderMesh | null)[];
  private colorSlotIndex: number;
  private hdAnisotropy: number;
  private hdTex: HdCarTextureArray | null;
  private hdTexDirty: boolean;
  private hdMaskTex: HdCarMaterialMaskArray | null;
  private hdMaskTexDirty: boolean;
  private wheelFallbackImage: IndexedImage | null;
  private wheelFallbackPs1Tex: IndexedTextureHandle | null;
  private wheelFallbackHdTex: WebGLTexture | null;
  private wheelFallbackHdTexDirty: boolean;
  private disposed = false;

  public constructor(
    gl: TGl,
    carModel: CarModel,
    currentMode: RenderMode,
    options: CreateCarGpuSlotOptions = {},
  ) {
    this.gl = gl;
    this.carModel = carModel;
    const lodIndex = options.lodIndex ?? 0;
    const colorSlotIndex = options.colorSlotIndex ?? carModel.texture?.colorSlotIndex ?? 0;
    const hdAnisotropy = options.hdAnisotropy ?? HD_DEFAULT_MAX_ANISOTROPY;

    if (carModel.texture !== null) {
      getPaletteRowOffsetForSlot(colorSlotIndex, carModel.texture.source.colorCount);
    }

    const lodMeshes: (CarRenderMesh | null)[] = [null, null, null];
    const usesCdpWheelPalette = hasCdpWheelPalette(carModel, colorSlotIndex);
    const rimPaletteIdx = usesCdpWheelPalette ? CAR_WHEEL_CDP_PALETTE_INDEX : 0;
    let frontWheelMesh: CarRenderMesh | null = null;
    let rearWheelMesh: CarRenderMesh | null = null;
    let ps1Tex: IndexedTextureHandle | null = null;
    let hdTex: HdCarTextureArray | null = null;
    let hdMaskTex: HdCarMaterialMaskArray | null = null;
    let wheelFallbackPs1Tex: IndexedTextureHandle | null = null;
    let wheelFallbackHdTex: WebGLTexture | null = null;

    try {
      if (options.enableDistanceLod === true) {
        const count = Math.min(3, carModel.lods.length);
        for (let li = 0; li < count; li += 1) {
          const lod = carModel.lods[li];
          if (
            lod !== undefined &&
            lod.vertexCount > 0 &&
            lod.untexturedTriangles.length + lod.texturedTriangles.length > 0
          ) {
            lodMeshes[li] = CarRenderMesh.fromCarModel(gl, carModel, li);
          }
        }
        if (lodMeshes[0] === null && lodMeshes[1] === null && lodMeshes[2] === null) {
          lodMeshes[0] = CarRenderMesh.fromCarModel(gl, carModel, lodIndex);
        }
      } else {
        lodMeshes[0] = CarRenderMesh.fromCarModel(gl, carModel, lodIndex);
      }

      if (carModel.wheels.length >= 4) {
        const frontSpec = carModel.wheels[0]!;
        const rearSpec = carModel.wheels[2]!;
        frontWheelMesh = new CarRenderMesh(
          gl,
          buildWheelMeshData(frontSpec.radiusMeters, frontSpec.widthMeters, rimPaletteIdx),
        );
        rearWheelMesh = new CarRenderMesh(
          gl,
          buildWheelMeshData(rearSpec.radiusMeters, rearSpec.widthMeters, rimPaletteIdx),
        );
      }

      if (carModel.texture !== null) {
        const stacked = buildStackedCarPaletteImage(
          carModel.texture.source,
          carModel.texture.emptyEntryFallback,
        );
        ps1Tex = uploadIndexedTexture(gl, stacked, {
          transparencyMode: 'transparent-zero',
        });
        if (currentMode === 'hd') {
          hdTex = new HdCarTextureArray(
            gl,
            carModel.texture.source,
            colorSlotIndex,
            carModel.texture.emptyEntryFallback,
            hdAnisotropy,
          );
          hdMaskTex = new HdCarMaterialMaskArray(
            gl,
            carModel.texture.source,
            colorSlotIndex,
            hdAnisotropy,
          );
        }
      }

      const fallbackImg = options.wheelFallbackTexture ?? null;
      if (fallbackImg !== null) {
        wheelFallbackPs1Tex = uploadIndexedTexture(gl, fallbackImg, {
          transparencyMode: 'transparent-zero',
        });
        if (currentMode === 'hd') {
          wheelFallbackHdTex = createWheelFallbackHdTexture(gl, fallbackImg, hdAnisotropy);
        }
      }
    } catch (error) {
      for (const m of lodMeshes) {
        m?.dispose();
      }
      frontWheelMesh?.dispose();
      rearWheelMesh?.dispose();
      ps1Tex?.dispose();
      hdTex?.dispose();
      hdMaskTex?.dispose();
      wheelFallbackPs1Tex?.dispose();
      if (wheelFallbackHdTex !== null) {
        gl.deleteTexture(wheelFallbackHdTex);
      }
      throw error;
    }

    this.primaryLodIndex = lodIndex;
    this.colorSlotIndex = colorSlotIndex;
    this.hdAnisotropy = hdAnisotropy;
    this.visualBottomY = computeCarVisualBottomY(carModel, lodIndex);
    this.wheelArchMaxUpJounce = computeWheelArchMaxUpJounce(carModel, lodIndex);
    this.lodMeshes = lodMeshes;
    this.frontWheelMesh = frontWheelMesh;
    this.rearWheelMesh = rearWheelMesh;
    this.usesCdpWheelPalette = usesCdpWheelPalette;
    this.ps1Tex = ps1Tex;
    this.hdTex = hdTex;
    this.hdTexDirty = currentMode !== 'hd' && carModel.texture !== null;
    this.hdMaskTex = hdMaskTex;
    this.hdMaskTexDirty = currentMode !== 'hd' && carModel.texture !== null;
    this.wheelFallbackImage = options.wheelFallbackTexture ?? null;
    this.wheelFallbackPs1Tex = wheelFallbackPs1Tex;
    this.wheelFallbackHdTex = wheelFallbackHdTex;
    this.wheelFallbackHdTexDirty =
      this.wheelFallbackImage !== null && this.wheelFallbackHdTex === null;
  }

  public getColorSlotIndex(): number {
    return this.colorSlotIndex;
  }

  public getPrimaryMesh(): CarRenderMesh | null {
    return this.lodMeshes[0] ?? this.lodMeshes[1] ?? this.lodMeshes[2] ?? null;
  }

  /**
   * Selects the best available `.cdo` LOD mesh (`LOD0` < 25 m, `LOD1` < 75 m, `LOD2` >= 75 m).
   */
  public getMeshForDistance(distanceMeters: number): CarRenderMesh | null {
    const lod2 = this.lodMeshes[2] ?? null;
    if (distanceMeters >= OPPONENT_LOD2_DISTANCE_METERS && lod2 !== null) {
      return lod2;
    }
    const lod1 = this.lodMeshes[1] ?? null;
    if (distanceMeters >= OPPONENT_LOD1_DISTANCE_METERS && lod1 !== null) {
      return lod1;
    }
    return this.getPrimaryMesh();
  }

  public setPaintSlot(colorSlotIndex: number, currentMode: RenderMode): void {
    if (this.disposed) {
      return;
    }
    if (this.carModel.texture === null) {
      this.colorSlotIndex = colorSlotIndex;
      return;
    }
    getPaletteRowOffsetForSlot(colorSlotIndex, this.carModel.texture.source.colorCount);
    this.colorSlotIndex = colorSlotIndex;
    this.hdTexDirty = true;
    this.hdMaskTexDirty = true;
    if (currentMode === 'hd') {
      this.ensureHdTexture();
      this.ensureHdMaterialMaskTexture();
    }
  }

  public ensureHdTexture(): HdCarTextureArray | null {
    const binding = this.carModel.texture;
    if (binding === null) {
      return null;
    }
    if (this.hdTex === null) {
      this.hdTex = new HdCarTextureArray(
        this.gl,
        binding.source,
        this.colorSlotIndex,
        binding.emptyEntryFallback,
        this.hdAnisotropy,
      );
      this.hdTexDirty = false;
      return this.hdTex;
    }
    if (this.hdTexDirty) {
      this.hdTex.updatePaintSlot(binding.source, this.colorSlotIndex, binding.emptyEntryFallback);
      this.hdTexDirty = false;
    }
    return this.hdTex;
  }

  public ensureHdMaterialMaskTexture(): HdCarMaterialMaskArray | null {
    const binding = this.carModel.texture;
    if (binding === null) {
      return null;
    }
    if (this.hdMaskTex === null) {
      this.hdMaskTex = new HdCarMaterialMaskArray(
        this.gl,
        binding.source,
        this.colorSlotIndex,
        this.hdAnisotropy,
      );
      this.hdMaskTexDirty = false;
      return this.hdMaskTex;
    }
    if (this.hdMaskTexDirty) {
      this.hdMaskTex.updatePaintSlot(binding.source, this.colorSlotIndex);
      this.hdMaskTexDirty = false;
    }
    return this.hdMaskTex;
  }

  public setWheelFallbackTexture(image: IndexedImage | null, currentMode: RenderMode): void {
    if (this.disposed) {
      return;
    }
    let nextPs1Tex: IndexedTextureHandle | null = null;
    let nextHdTex: WebGLTexture | null = null;
    try {
      if (image !== null) {
        nextPs1Tex = uploadIndexedTexture(this.gl, image, {
          transparencyMode: 'transparent-zero',
        });
        if (currentMode === 'hd') {
          nextHdTex = createWheelFallbackHdTexture(this.gl, image, this.hdAnisotropy);
        }
      }
    } catch (error) {
      nextPs1Tex?.dispose();
      if (nextHdTex !== null) {
        this.gl.deleteTexture(nextHdTex);
      }
      throw error;
    }

    this.releaseWheelFallback();
    this.wheelFallbackImage = image;
    this.wheelFallbackPs1Tex = nextPs1Tex;
    this.wheelFallbackHdTex = nextHdTex;
    this.wheelFallbackHdTexDirty = image !== null && nextHdTex === null;
  }

  public getWheelFallbackImage(): IndexedImage | null {
    return this.wheelFallbackImage;
  }

  public getWheelFallbackPs1Tex(): IndexedTextureHandle | null {
    return this.wheelFallbackPs1Tex;
  }

  public ensureWheelFallbackHdTex(): WebGLTexture | null {
    if (this.wheelFallbackImage === null) {
      return null;
    }
    if (this.wheelFallbackHdTex === null || this.wheelFallbackHdTexDirty) {
      if (this.wheelFallbackHdTex !== null) {
        this.gl.deleteTexture(this.wheelFallbackHdTex);
      }
      this.wheelFallbackHdTex = createWheelFallbackHdTexture(
        this.gl,
        this.wheelFallbackImage,
        this.hdAnisotropy,
      );
      this.wheelFallbackHdTexDirty = false;
    }
    return this.wheelFallbackHdTex;
  }

  public setHdAnisotropy(requestedLevel: number): void {
    if (this.disposed) {
      return;
    }
    this.hdAnisotropy = requestedLevel;
    this.hdTex?.setAnisotropy(requestedLevel);
    this.hdMaskTex?.setAnisotropy(requestedLevel);
    if (this.wheelFallbackHdTex !== null) {
      this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.wheelFallbackHdTex);
      applyTextureAnisotropy(this.gl, this.gl.TEXTURE_2D_ARRAY, requestedLevel);
      this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, null);
    }
  }

  public getResourceCounts(): GpuResourceCounts {
    if (this.disposed) {
      return EMPTY_GPU_RESOURCE_COUNTS;
    }
    return addResourceCounts(
      this.lodMeshes[0]?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.lodMeshes[1]?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.lodMeshes[2]?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.frontWheelMesh?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.rearWheelMesh?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.ps1Tex?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.hdTex?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.hdMaskTex?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.wheelFallbackPs1Tex?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      {
        programs: 0,
        vaos: 0,
        buffers: 0,
        textures: this.wheelFallbackHdTex !== null ? 1 : 0,
        framebuffers: 0,
        renderbuffers: 0,
      },
    );
  }

  public invalidateOnContextLost(): void {
    this.disposed = true;
    this.hdTex = null;
    this.hdTexDirty = false;
    this.hdMaskTex = null;
    this.hdMaskTexDirty = false;
    this.wheelFallbackPs1Tex = null;
    this.wheelFallbackHdTex = null;
    this.wheelFallbackHdTexDirty = false;
    this.wheelFallbackImage = null;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const m of this.lodMeshes) {
      m?.dispose();
    }
    this.frontWheelMesh?.dispose();
    this.rearWheelMesh?.dispose();
    this.ps1Tex?.dispose();
    this.hdTex?.dispose();
    this.hdTex = null;
    this.hdTexDirty = false;
    this.hdMaskTex?.dispose();
    this.hdMaskTex = null;
    this.hdMaskTexDirty = false;
    this.releaseWheelFallback();
    this.wheelFallbackImage = null;
  }

  private releaseWheelFallback(): void {
    this.wheelFallbackPs1Tex?.dispose();
    this.wheelFallbackPs1Tex = null;
    if (this.wheelFallbackHdTex !== null) {
      this.gl.deleteTexture(this.wheelFallbackHdTex);
      this.wheelFallbackHdTex = null;
    }
    this.wheelFallbackHdTexDirty = false;
  }
}
