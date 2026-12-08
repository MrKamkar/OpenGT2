# Contributing to OpenGT2 Web Engine

Thank you for your interest in contributing to **OpenGT2 Web Engine**. Before opening an issue or pull request, please read every policy and workflow rule below — legal hygiene, zero-placeholder rendering, and binary-format rigor are hard project requirements.

---

## 1. Legal Policy & Zero-Placeholder Assets

OpenGT2 is an **independent open-source browser engine** written in strict TypeScript, raw WebGL2, and Web Audio. It is **not** affiliated with, endorsed by, or sponsored by Sony Interactive Entertainment or Polyphony Digital.

### 1.1 Zero Proprietary Game Data in Git
- **Never commit, attach, or link** any copyrighted Sony, Polyphony Digital, or *Gran Turismo 2* files, disc images, extracted assets, tables, audio samples, screenshots of copyrighted assets, or raw hex dumps longer than **64 bytes** (`.vol`, `.bin`, `.cue`, `.iso`, `.img`, `.chd`, `.pbp`, `.cdo`, `.cno`, `.cdp`, `.cnp`, `.tro`, `.trp`, `.vag`, `local_assets/`, `dumps/`).
- **Never hardcode real game car, track, or audio filenames** in source code, tests, documentation, or commit messages. Discover entries dynamically by directory structure, binary magic signatures, and verified database indices.
- **No ROM/ISO links:** Do not post or request links to copyrighted game archives in documentation, code, issues, or pull requests. Users must supply their own local `GT2.VOL` dumped from a legally owned PlayStation 1 disc.
- **Reference code attribution:** Clean-room reimplementations based on MIT-licensed reference tools (such as `adeyblue/GTVolTools`) must include a clear file-top attribution comment naming the author, repository, and license. Do not copy code from repositories without an explicit compatible open-source license; read them only as structural documentation and reimplement independently.

### 1.2 Zero Placeholder or Procedural Assets
- Production code (`src/`) must **never** bundle or generate substitute meshes, procedural floors/grids, placeholder cubes, checkerboard textures, fallback skyboxes, bitmap game fonts, or synthesized substitute audio.
- Before the user loads a local `GT2.VOL`, the WebGL2 canvas must remain blank (clear color only) behind the HTML/CSS File Loader screen.
- Synthetic binary fixtures and builders belong **exclusively in `tests/fixtures/`**. Importing from `tests/` inside `src/` is forbidden and enforced by ESLint (`no-restricted-imports`).
- Debug overlays (wireframe, axis markers, profiler telemetry) are permitted **only** behind `?debug=1`, never as default gameplay visuals.

### 1.3 Privacy, Offline Self-Containment & `noindex`
- All `GT2.VOL` parsing happens 100% locally in the user's browser. **Never** transmit game data or telemetry over the network.
- **Never load entire `.VOL` archives into RAM:** all binary access must use streaming random-access range reads through `ByteSource` (`src/io/ByteSource.ts`, `File.slice` / chunked reads). Never call `file.arrayBuffer()` on the full archive.
- Keep `<meta name="robots" content="noindex,nofollow" />` in `index.html`, `Disallow: /` in `public/robots.txt`, and **zero external runtime URLs** (no CDNs, remote fonts, or analytics — enforced by `tests/unit/distPolicy.test.ts`).

---

## 2. Local Development Setup & Technical Standards

### 2.1 Prerequisites & Commands
- **Node.js 22+** (CI runs on Node.js 24) and `npm`.
- Optional local testing: place your own legally obtained `GT2.VOL` at `local_assets/GT2.VOL` (gitignored).

```bash
# Install dependencies deterministically
npm ci

# Start local Vite dev server
npm run dev

# Build and preview static production bundle
npm run build
npm run preview
```

### 2.2 Strict TypeScript, WebGL2 & Input Standards
- **TypeScript strictness:** `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`. Explicit `any` is forbidden unless justified with an adjacent `// any: <reason>` comment (enforced by custom ESLint rule `opengt2/no-uncommented-any`).
- **Pure WebGL2 only:** render directly on WebGL2 + GLSL ES 3.00. Do not add Three.js, Babylon.js, or UI frameworks.
- **DOM-free parsers & simulation:** `src/formats/**`, `src/physics/**`, and `src/game/**` must remain pure TypeScript with zero `window`, DOM, or WebGL dependencies so they run identically in Vitest (Node) and Web Workers.
- **Explicit endianness:** PS1 data is little-endian — always use `DataView` with explicit `true` (`getUint32(off, true)`, etc.).
- **Keyboard & input discipline:** identify physical keys strictly via `KeyboardEvent.code`, support simultaneous WASD + Arrow bindings, route all actions through `InputManager` contexts (`menu`, `viewer`, `freecam`, `race`), and forbid `Ctrl`/`Alt`/`Meta`/`OS` in bindings.
- **English-only standard:** all UI text, ARIA labels, errors, logs, code comments, documentation (`docs/formats.md`, `docs/research-log.md`, `CONTRIBUTING.md`, `CHANGELOG.md`), and git commit messages must be concise, professional technical English.

### 2.3 GitHub Pages Hosting Constraints
OpenGT2 deploys as a static bundle (`dist/`) to GitHub Pages. Every change must preserve:
- **`base: './'`** in `vite.config.ts` so relative asset and worker URLs work under any subpath.
- **No `SharedArrayBuffer` / COOP / COEP:** GitHub Pages does not allow custom HTTP response headers; worker communication must use structured cloning and `Transferable` `ArrayBuffer`s.
- **Hash-only routing (`#...`):** never rely on server-side path rewrites or `history.pushState` paths.
- **Zero external resources & `noindex`:** verified automatically in CI.

### 2.4 Required Verification Gate
Every commit must pass the complete verification gate cleanly before pushing or opening a PR:

```bash
npx tsc --noEmit
npm run lint
npm run check:hygiene
npm test -- --maxWorkers=4
npm run build
```

- **CI vs. local `GT2.VOL` tests:** Standard `npm test` must pass in CI **without** `local_assets/GT2.VOL` using small synthetic buffers from `tests/fixtures/`. Local verification suites reading `local_assets/GT2.VOL` must wrap their `describe` block in `describe.skipIf(!HAS_REAL_VOL)` and read strictly via streaming `ByteSource` handles.
- **E2E tests (optional locally, automated post-deploy):** `npm run test:e2e` runs Playwright smoke and Explorer checks on synthetic in-memory archives.

---

## 3. Commit & Pull Request Conventions

- **Atomic commits (1 task = 1 commit):** keep each commit focused on a single roadmap task or bugfix. Avoid unrelated refactors or "drive-by" features.
- **Commit message format:** imperative English prefixed with the milestone task ID:
  - `M12.5: add accessible error diagnostics, conservative-mode banner, and legal-file help modal`
  - `M12.6: add multi-variant VOL regression tests and known versions table`
- **Pull request checklist:**
  1. All verification gate commands pass (`typecheck`, `lint`, `check:hygiene`, `test`, `build`).
  2. Unit tests cover both happy paths and edge/error cases (using synthetic fixtures for CI).
  3. Any newly discovered or verified binary format facts are documented in `docs/formats.md` with confidence levels (`E0–E3`) and recorded in `docs/research-log.md`.
  4. Zero copyrighted game data, zero real game filenames, zero placeholder assets, and zero external URLs.

---

## 4. Binary Format Research Methodology & Evidence Levels

OpenGT2 **never guesses** binary offsets, struct layouts, endianness, or compression algorithms. Every format claim carries an explicit confidence level in both `docs/formats.md` and `@evidence` code comments:

| Level | Meaning | Production Code Policy |
| --- | --- | --- |
| **E3** | Confirmed in reference code **and** verified by automated test on a real `GT2.VOL` file. | Allowed in production. |
| **E2** | Confirmed in reference code or community documentation, verified on synthetic buffers. | Allowed in production. |
| **E1** | Hypothesis supported by observed data patterns (entropy, stride, invariants) without independent confirmation. | Behind `experimental` flag only; never relied upon by default. |
| **E0** | Unknown field or structure (`unk_0x..`). | Preserved raw for inspection; **must never affect runtime behavior**. |

### Step-by-Step Investigation Workflow
Use the built-in Archive Inspector & Research Tools (`src/tools/`, M3) on your local `GT2.VOL`:

1. **Signature & Compression Probe (`registry.ts` + Hex Viewer):** inspect the first 16 bytes for known magic (`1F 8B 08` gzip, `10 00 00 00` TIM, `GTFS`, `GTDT`, `WSDB`, `GM\x03\x00`, `GTMP`, `ENGN`, `INST`, `SEQG`). Switch Hex Viewer to `gunzip` mode (`#hex=<path>&off=0x0&mode=gunzip`) when analyzing compressed payloads.
2. **Streaming Signature Scan (`scannerPanel.ts`):** run masked byte-pattern scans (`??` wildcards) inside the Scanner Worker to locate embedded containers or repeated section headers across window boundaries.
3. **Shannon Entropy & Byte Histogram (`analyzerPanel.ts`):**
   - `~8.0 bits/B` + flat histogram → compressed or encrypted payload.
   - `0.0–2.0 bits/B` + `0x00`/`0xFF` spikes → padding, empty tables, or bitmasks.
   - `3.5–6.5 bits/B` with step transitions → boundaries between headers, fixed-stride struct tables, and vertex/pixel streams.
4. **Stride Autocorrelation (`analyzerPanel.ts`):** inspect the fundamental stride suggestion (harmonic suppression prioritizes e.g. `0x20` over `0x40`) and verify exact section bounds (`baseOffset + count * stride`).
5. **Candidate Value Inspection (`hexViewPanel.ts`, `structViewPanel.ts`, `blindImagePanel.ts`):**
   - Check little-endian scalars (`u8/s8/u16/s16/u32/s32`, `float32`, PS1 fixed-point `4.12`, `1.15`, `16.16`).
   - Test candidate record tables in **Struct View** and keep unverified fields named `unk_<offset>`.
   - Test suspected bitmap/CLUT regions in **Blind Image** (`4 bpp` low-nibble-first, `8 bpp`, `15-bit A1B5G5R5`).
6. **Multi-File Hypothesis & Invariant Verification:**
   - Formulate arithmetic invariants (`headerSize + count * stride === fileSize`, indices `< count`, unit normal lengths `≈ 1.0`, zero remainder modulo element size).
   - Validate across **all matching files** in `local_assets/GT2.VOL` via a `describe.skipIf(!HAS_REAL_VOL)` streaming test.
   - **STOP condition:** if two sources conflict, an invariant fails on real data, or a field meaning would have to be guessed, stop and open a discussion before writing production code.
7. **Evidence Recording & Export:**
   - Assign the strictest applicable confidence level (`E0–E3`).
   - Export findings via **Evidence Pack** (hard cap **≤ 64 bytes** hex sample per entry).
   - Update `docs/formats.md` and append a dated entry to `docs/research-log.md`.

---

## 5. Documentation & Evidence Templates

### 5.1 `docs/formats.md` Specification Entry Template

```markdown
## <Format Name> (`src/formats/<module>/`)

- **Confidence:** **E2** / **E3** (summary of verification scope, e.g., `N / N` files verified in `local_assets/GT2.VOL`)
- **Reference Source:** `<author/repo>` (`<file>`, `<license>`) or `Empirical streaming audit (M<x.y>)`
- **Endianness:** Little-endian (`DataView(..., true)`)

### 1. Header (`0x00..0x<end>`, `<size>` bytes)

| Offset | Size | Type | Name / Meaning | Confidence |
| --- | --- | --- | --- | --- |
| `0x00` | 4 B | `char[4]` | Magic `"XXXX"` (`XX XX XX XX`) | **E3** |
| `0x04` | 4 B | `uint32` LE | `recordCount`: number of fixed-stride entries | **E3** |
| `0x08` | 4 B | `uint32` LE | `unk_0x08`: observed `0` across `N / N` files (unused at runtime) | **E0** |

- **Invariants:** `headerSize + recordCount * recordSize === fileSize`, all indices `< vertexCount`.
- **Sample header (`<= 64 B` max):** `<hex bytes, at most 64 bytes>`
```

### 5.2 `docs/research-log.md` Entry Template

```markdown
## YYYY-MM-DD — Mx.y — Short Investigation Title
- **Question:** What specific binary structure, invariant, or engineering decision did we investigate?
- **Method:** Tooling/algorithm and anonymized scope (counts and patterns only — zero real game filenames or raw dumps > 64 B).
- **Findings:** Verified offsets, sizes, invariants, and empirical statistics (hex samples strictly <= 64 B).
- **Confidence:** **E0** / **E1** / **E2** / **E3** + justification.
- **Code impact:** Which parsers/features may rely on these findings and which fields remain ignored (`E0`) or guarded (`E1`).
- **Open questions:** Remaining unknowns or follow-up checks.
```

### 5.3 Evidence Pack JSON Export Template (`<= 64 B` Hex Cap)

Generated by the Research Workbench (`src/tools/evidence/evidencePack.ts`, `EVIDENCE_MAX_HEX_SAMPLE_BYTES = 64`):

```json
{
  "schemaVersion": 1,
  "archiveFingerprint": "<64-hex-char SHA-256 partial fingerprint>",
  "exportedAt": "2026-12-08T18:00:00.000Z",
  "entries": [
    {
      "id": "ev-001",
      "path": "<anonymized directory/pattern>",
      "mode": "gunzip",
      "offset": 0,
      "length": 16,
      "hexSample": "10 00 00 00 08 00 00 00 2c 00 00 00 00 00 00 00",
      "signature": "TIM (10 00 00 00)",
      "hypothesis": "Standard 4 bpp PS1 TIM image with 16-color CLUT block",
      "confidence": "E3",
      "notes": "Verified against PSX-SPX specification and streaming archive invariants."
    }
  ]
}
```
