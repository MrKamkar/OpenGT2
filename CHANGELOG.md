# Changelog — OpenGT2 Web Engine

All notable milestones and internal releases of OpenGT2 Web Engine are documented in this file.

> **Internal Release Notice:** Version `1.0.0` is an **internal milestone release**. Search-engine indexing remains disabled (`noindex,nofollow` in `index.html` and `Disallow: /` in `public/robots.txt`) until the full public-release legal/history audit checklist in the Backlog is completed.

---

## [1.0.0] — 2026-12-08 (Internal Release)

Complete end-to-end pure browser engine (strict TypeScript + raw WebGL2 + Web Audio + Web Workers) operating **100% locally** from a user-supplied `GT2.VOL` archive, with zero bundled game assets, zero placeholder geometry/textures/audio, and zero external runtime resources.

### Verified Capabilities (Milestones M0–M12)

- **M0 — Foundation, CI, GitHub Pages & Input Core:**
  - Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, custom `opengt2/no-uncommented-any` and `no-restricted-imports` ESLint rules), `base: './'` static bundle, zero external URLs (`distPolicy.test.ts`), and automated GitHub Pages deployment + Playwright smoke tests.
  - Pure DOM-free `InputManager` using physical `KeyboardEvent.code`, simultaneous WASD + Arrow keys, per-context maps (`menu`, `viewer`, `freecam`, `race`), opposing-axis cancellation, analog steering smoothing, focus/visibility release, and forbidden `Ctrl`/`Alt`/`Meta`/`OS` guardrails.
- **M1 — Streaming I/O, Worker RPC & Local Persistence:**
  - Zero-copy `ByteSource` / `BlobByteSource` / `CachedByteSource` (LRU 2048 B sector-aligned windows; never loads full `.VOL` into RAM), typed Worker RPC with `AbortSignal` and `Transferable` buffers, priority `WorkerPool`, partial SHA-256 `fingerprint()`, `FileSystemFileHandle` persistence, and versioned `IdbCache`.
- **M2 — `GT2.VOL` Archive Parser, Gzip & Explorer (`E3`):**
  - Full streaming `GTFS` header, sector-mangled offset table, 32-byte TOC, first-encounter directory tree reconstruction, file-size derivation, and dual-backend RFC 1952 `gunzip` (`DecompressionStream` + `fflate` CRC-32/ISIZE verification).
  - Virtualized Explorer UI supporting >11,500 entries, lazy 2-byte `1F 8B` signature probing, and local raw/unpacked downloads.
- **M3 — Binary Format Research Workbench:**
  - Virtualized Hex Viewer with `#hex=...` hash routing and LE / PS1 fixed-point (`4.12`, `1.15`) inspector, streaming Worker Signature Scanner with `??` masks, Shannon Entropy / Byte Histogram / Stride Autocorrelation Analyzer, Format Classifier, Struct Array Viewer, Blind PS1 Bitmap Preview, and Evidence Pack exporter (`<= 64 B` hex cap).
- **M4 — PS1 Images & GT2 Menu Textures (`E3`):**
  - 15-bit `A1B5G5R5` color/transparency conversion, `IndexedImage` model, PS1 `TIM` (`4/8/16/24 bpp`), `.idx` offset containers, `GM\x03\x00` (`4 bpp`) and `GTMP` (`8 bpp`) decoders, 2D Image Preview with CLUT switching, virtualized Worker Thumbnail Gallery, 1:1 local PNG export, and WebGL2 `R8` + `RGBA8` indexed texture uploader.
- **M5 — Car & Race Database (`GTDT` / `WSDB`, `E3`):**
  - Dynamic region-prefix discovery (`eng`, `fra`, `ger`, `ita`, `spa`, `usa`, unprefixed JP), declarative 31-table `gtmode_data` layout, `CarDimensions`/`CarEngineData`/`CarGearbox`/`CarSuspension`/`CarTyres`/`CarRearTyres`/`CarData`/`CarRacingModification` decoders, UTF-16LE `WSDB` string database, 30-bit `carId` ↔ asset linkage, and filterable/sortable Car Catalog UI.
- **M6 — 3D Vehicle Models & Paint Textures (`CDO`/`CNO`/`CDP`/`CNP`, `E3`):**
  - Complete header, wheel placement, 3-LOD geometry, 3×10-bit packed normals, untextured/textured triangle & quad lists, shadow block validation, and 4 bpp `256×224` multi-palette paint texture decoder (`1,110` pairs verified).
- **M7 — Pure WebGL2 Renderer & 3D Car Viewer:**
  - Authentic PS1 pipeline (configurable internal FBO resolution, vertex snapping, affine UV mapping, 4×4 ordered dithering, 15-bit quantization, optional ordering-table painter's sort, transparent/STP alpha discard) and MSAA HD pipeline with dynamic paint-slot switching, day/night toggle, LOD selector, and orbital camera.
- **M8 — 3D Track Geometry, Textures & Collision Mesh (`TRO`/`TRP`/`BSO`/`BSP`, `E3`):**
  - Streaming parser across all `126` `.tro.gz` / `.trp.gz` circuits and `34` `.bso.gz` / `.bsp.gz` sky/backdrop pairs, 5-rank UV → VRAM page resolver, surface-code decoding (asphalt, kerb, grass, gravel, wall barriers), frustum-culled WebGL2 Track Viewer with freecam, and 2D spatial-hash `CollisionIndex`.
- **M9 — 120 Hz Deterministic Vehicle Physics & Drive Mode:**
  - Data-driven `CarPhysicsSpec` derived strictly from verified E3 database + model measurements, 120 Hz fixed-step rigid-body dynamics, 4-wheel suspension raycasts against track `CollisionIndex`, 960 Hz sub-stepped ABS & grounded wheelspin rev-limiter, drivetrain/clutch/differential/AT-MT gearbox, multi-surface tyre model, swept wall containment, and feedforward chase camera.
- **M10 — Race Loop, 6-Car AI Racing, Deterministic Ghosts & Persistence:**
  - `RaceStateMachine`, ordered checkpoint `LapTracker` (shortcut & wrong-way detection), `RaceStandings`, pure 120 Hz `AiController`, OBB car–car collision solver (`2×3` standing grid, 6-car races), lossless `OG2G` v1 ghost recording/playback with translucent `CDO`/`CDP` rendering, keyboard-navigated Race Setup / Pause / Results screens, and versioned `LocalStore` + `GhostStore`.
- **M11 — PS1 SPU-ADPCM Engine & Vehicle Audio (`E3`):**
  - Pure 16-byte SPU-ADPCM decoder with loop-flag parsing (`0x06` / `0x03` / `0x01`), `ENGN` (`2,747` `.es` banks) two-layer RPM-tracked engine synthesizer with smooth crossfading, `INST` (`sound/*.ins`) vehicle SFX bank (tyre squeal, off-track gravel/grass, kerb rumble, wind, wall impacts, turbo blow-off), and `AudioMixer` (`master`, `sfx`, `music`, `M` mute, user-gesture unlock).
- **M12 — Performance, Polish, Accessibility, Regression Tests & Hygiene Guard:**
  - Zero-GC 120 Hz hot loop, per-axle WebGL2 wheel instancing, `?debug=1` `FrameProfiler`, Vite Rolldown bundle splitting (0 chunk warnings), unified PS1/HD graphics options + uniform-gated CRT post-process + 4:3/widescreen HD framing.
  - Versioned `v2` settings schema with `v1 -> v2` migration, multi-touch virtual drive controls + responsive mobile layouts, and accessible per-context Key Rebinding modal.
  - Accessible ARIA error diagnostics (missing WebGL2 troubleshooting, typed `VolError` recovery, unknown-variant conservative-mode warning banner) and keyboard-accessible "How to obtain `GT2.VOL` legally" modal (zero external links).
  - Multi-variant `GT2.VOL` regression suite + Known Versions table (`docs/formats.md`), `CONTRIBUTING.md`, and CI repository hygiene guard (`npm run check:hygiene`).

### Known Limitations & Deferred Backlog
- **Sequenced Music (`SEQG` / `INST #2, #4`):** Zero CD-ROM XA/STR audio streams reside in `GT2.VOL`; full PS1 SPU/sequencer VM emulation for the 10 proprietary `SEQG` tracks is deferred to Backlog (`music` bus ready in `AudioMixer`).
- **Big-Endian `GT2K` / Demo Archives:** Rejected cleanly with `VolError.BadMagic` (deferred to Backlog).
- **Career / GT Mode UI, Tuning Shop, Multi-Camera Replays, glTF Export, Authentic `.tro` `0x48` Start-Line Alignment, and Flying-Lap `OG2G` Ghosts:** Deferred to Backlog.
- **Public Release Checklist:** Full git-history hygiene scan, license/attribution audit, naming/legal review, and removal of `noindex` remain gated behind the Backlog publication checklist.
