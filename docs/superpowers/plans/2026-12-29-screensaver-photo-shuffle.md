# Screensaver Multi-Photo Shuffle & Family Personalization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a persistent 50-photo shuffle slideshow screensaver with rolling loopback caching, single-PIN batch upload in `cytv.app`, and a configurable Home-only family label (`Ba-mẹ-Bee-Leo`) across all themes without breaking any existing feature.

**Architecture:** The photo album lives in a dedicated Home IndexedDB database (`ctv-screensaver-album-v1`), completely isolated from `ctv-personal-wallpaper-v1` and `HomeBrowserProfile`. Both multi-photo LAN receiving and rolling-window loopback gallery serving multiplex onto the existing 4 `themeReceiver*` and 5 `wallpaperCache*` LS2 method names (zero Root ACL changes), streaming photo #0 immediately (<0.5s launch) and feeding upcoming photos within a bounded 5-slot `/tmp` window while `screensaver/renderer.js` crossfades between two `<img>` layers.

**Tech Stack:** ES5-compatible Node.js (TV services: `theme-receiver/`, `renewal-service/`, `native/app/`, `root-edition/service/`), Browser JS/CSS built via Babel/PostCSS (`launcher/`, `screensaver/`), Python 3.12 + PySide6 (`cytv/`, `root-edition/runtime/`), Node `node:test` + Playwright + Python `unittest`.

**Spec:** [`docs/superpowers/specs/2026-12-29-screensaver-photo-shuffle-design.md`](../specs/2026-12-29-screensaver-photo-shuffle-design.md)

## Global Constraints

- **Zero regressions**: Existing Home Wallpaper (`PersonalWallpaper`), single `My photo`, `My video`, built-in scenes, `Ambient glow`, `Clock`, `HomeBrowserProfile`, emergency triple-Home release, and watchdog behavior must remain unchanged.
- **Zero new LS2 method names**: Multiplex gallery cache onto `wallpaperCache{Start,Write,Commit,KeepAlive,Stop}` and multi-photo receive onto `themeReceiver{Start,Status,Read,Stop}`.
- **Separate IndexedDB**: Album uses `ctv-screensaver-album-v1` (max 50 JPEG/PNG photos, ≤2 MiB each, ≤3840×2160), never touching `ctv-personal-wallpaper-v1`.
- **Bounded `/tmp` RAM**: Rolling gallery cache keeps at most 5 committed slot files on disk (≤10 MiB), inside the existing 16 MiB session / 32 MiB global budget.
- **Legacy TV Node compatibility**: All JS under `theme-receiver/`, `renewal-service/`, `native/app/`, `root-edition/service/`, and `screensaver/` must stay ES5 / Node 0.10.15+ safe (no `let`/`const`/arrows/template literals).
- **Immutable themes**: Never edit files under `themes/*`; `#familyBadge` is Home-owned in `launcher/`.
- **Formatting & compat gates**: `npm run format:check`, `npm run lint:compat`, and `npm run test:compat` must pass.

## Review Focus

1. **Eviction race during slow TV decode**: Uploading slot 5+ while `renderer.js` is still fetching/displaying `lastServedSeq` must never evict `lastServedSeq` or the newest committed slot (pinned in Task 2).
2. **Single-photo or all-duplicate album**: Deduplicating identical `sha256` photos must not inflate album count, and a 1-photo album must render steadily without reload flicker or error fallback (pinned in Tasks 4 & 5).
3. **Unfocused Home throttling or unreadable album item**: A corrupted/missing entry during background feeding must be skipped cleanly without crashing the active screensaver, and transient `gallery.json` or next-image load errors in `renderer.js` must keep the current photo visible and retry on the next tick (pinned in Tasks 4 & 5).
4. **Mid-batch cancellation or TV storage full during `cytv.app` upload**: When the TV stops the receiver mid-batch (`410`/closed), `cytv.app` must stop immediately and report `Sent X / N` instead of hanging on timeouts (pinned in Tasks 3 & 7).
5. **Legacy persisted settings & `HomeBrowserProfile` isolation**: Older saved `screensaver-settings.json` lacking `slideIntervalMs`/`shuffle` must load cleanly with defaults (`30000`, `true`), and `HomeBrowserProfile.capture()` must stay unaffected when `ctv-screensaver-album-v1` holds many photos (pinned in Tasks 1 & 4).

---

### Task 1: Screensaver Settings Schema, Lockstep Validators & Controller Contract

**Files:**
- Modify: `screensaver/settings.js`
- Modify: `screensaver/controller.js`
- Modify: `renewal-service/home-control.js`
- Modify: `native/app/screensaver-owner.js`
- Modify: `root-edition/runtime/intent_runtime.py`
- Modify: `root-edition/service/screensaver-register.js`
- Test: `tests/screensaver-settings.cjs`, `tests/screensaver-controller.cjs`, `tests/screensaver-native.cjs`, `tests/home-control.cjs`, `root-edition/service/test-screensaver-register.cjs`, `root-edition/tests/test_screensaver_runtime.py`

**Interfaces:**
- Consumes: Existing `CYTVScreensaverSettings` (`normalize`, `personal`, `personalMediaUrl`, `canActivate`) and controller/service RPC contract.
- Produces:
  - `settings.personal('photo', 'personal-album') === true` (normalizes `scope` to `'cytv'`).
  - `settings.normalize(input)` returns `slideIntervalMs` (int `[10000, 900000]`, default `30000`) and `shuffle` (boolean, default `true`).
  - `settings.personalMediaUrl('photo', 'http://127.0.0.1:<port>/<32-hex>/gallery.json') === true` (and `false` for `'video'`).
  - `screensaver/controller.js` returns `{ mode: 'photo', cacheUrl, slideIntervalMs, clockOverlay, clock? }` when `personalMediaUrl` ends with `/gallery.json`.
  - All 5 validators accept optional `slideIntervalMs` and `shuffle` (defaulting when absent for legacy configs) and reject out-of-range values.

- [ ] **Step 1: Write failing tests across JS & Python validators and controller**

Add assertions to:
- `tests/screensaver-settings.cjs`:
  - `settings.personal('photo', 'personal-album') === true`, `settings.personal('video', 'personal-album') === false`.
  - `settings.normalize({ mode: 'photo', assetId: 'personal-album' })` sets `scope: 'cytv'`, `slideIntervalMs: 30000`, `shuffle: true`.
  - `settings.normalize({ slideIntervalMs: 5000 })` clamps to `10000`; `1200000` clamps to `900000`; `shuffle: false` preserved.
  - `settings.personalMediaUrl('photo', 'http://127.0.0.1:41234/' + 'a'.repeat(32) + '/gallery.json') === true`, and `false` for mode `'video'`.
- `tests/screensaver-controller.cjs`:
  - When context has `mode: 'photo'`, `assetId: 'personal-album'`, `slideIntervalMs: 60000`, `personalMediaUrl: '.../gallery.json'`, heartbeat reply `content` equals `{ mode: 'photo', cacheUrl: '.../gallery.json', slideIntervalMs: 60000, clockOverlay: ... }`.
- `tests/home-control.cjs`, `tests/screensaver-native.cjs`, `root-edition/service/test-screensaver-register.cjs`, `root-edition/tests/test_screensaver_runtime.py`:
  - Legacy saved settings omitting `slideIntervalMs`/`shuffle` load cleanly with defaults `30000` / `true` (Review Focus #5).
  - Valid `slideIntervalMs` (`10000`, `30000`, `900000`), `shuffle` (`true`/`false`), `assetId: 'personal-album'`, and `mediaUrl` ending in `/gallery.json` are accepted; invalid `slideIntervalMs` (`5000`, `900001`, `'30000'`) or non-boolean `shuffle` are rejected.

- [ ] **Step 2: Run tests to verify they fail**

Run:
```bash
node --test tests/screensaver-{settings,controller,native}.cjs root-edition/service/test-screensaver-register.cjs
node tests/home-control.cjs
python3 -m unittest discover -s root-edition/tests -p test_screensaver_runtime.py
```
Expected: FAIL on new assertions (`personal-album`, `slideIntervalMs`, `shuffle`, `gallery.json`).

- [ ] **Step 3: Implement schema & validator updates in lockstep**

- `screensaver/settings.js`:
  - Update `personal(mode, id)` to return `(mode === 'photo' && (id === 'personal-photo' || id === 'personal-album')) || (mode === 'video' && id === 'personal-video')`.
  - Update `personalMediaUrl(mode, url)` regex to accept `gallery\.json` only when `mode === 'photo'`, keeping `4k.mp4`/`1080p.mp4`/`photo.(jpg|png)` behavior unchanged.
  - Update `normalize(input)` to add `slideIntervalMs` (default `30000`, clamped `[10000, 900000]`) and `shuffle` (`own('shuffle') !== false`).
- `screensaver/controller.js`:
  - Pass `slideIntervalMs: preference.slideIntervalMs` on `personal` content when `/\/gallery\.json$/.test(preference.personalMediaUrl)`.
- `renewal-service/home-control.js`:
  - Allow `/gallery\.json$` in `validScreensaver` `mediaUrl` check (max length 100), and allow optional `slideIntervalMs` (int `10000..900000`) and `shuffle` (boolean) in `screensaverConfigure`.
- `native/app/screensaver-owner.js`:
  - Pass `slideIntervalMs: state.slideIntervalMs`, `shuffle: state.shuffle` in adapter `context()`.
  - Allow optional `slideIntervalMs` (finite int `10000..900000`) and `shuffle` (boolean) in `validSettings(value)`.
- `root-edition/runtime/intent_runtime.py`:
  - Add `slideIntervalMs=30000, shuffle=True` to `_SCREENSAVER_DEFAULTS`; keep them optional in `screensaver_validate(value)` (so legacy `screensaver-settings.json` files without them validate and receive defaults).
- `root-edition/service/screensaver-register.js`:
  - Update `personalSelected()` to use `settings.personal(state.mode, state.assetId)` and pass `slideIntervalMs: state.slideIntervalMs`, `shuffle: state.shuffle` in `context()`.

- [ ] **Step 4: Run tests to verify they pass**

Run:
```bash
node --test tests/screensaver-{settings,controller,native,native-wiring,policy}.cjs root-edition/service/test-screensaver{,-register}.cjs
node tests/home-control.cjs
python3 -m unittest discover -s root-edition/tests -p test_screensaver_runtime.py
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add screensaver/settings.js screensaver/controller.js renewal-service/home-control.js native/app/screensaver-owner.js root-edition/runtime/intent_runtime.py root-edition/service/screensaver-register.js tests/screensaver-settings.cjs tests/screensaver-controller.cjs tests/screensaver-native.cjs tests/home-control.cjs root-edition/service/test-screensaver-register.cjs root-edition/tests/test_screensaver_runtime.py
git commit -m "feat(screensaver): add personal-album settings and gallery.json contract"
```

---

### Task 2: Rolling Loopback Gallery Cache (Multiplexed on `wallpaperCache*`)

**Files:**
- Modify: `theme-receiver/wallpaper-cache.js`
- Test: `tests/themes/wallpaper-cache-photo.cjs` (or new `tests/themes/wallpaper-cache-gallery.cjs` — add to `scripts/test.sh` or `package.json` `test:themes`)

**Interfaces:**
- Consumes: Existing `theme-receiver/register.js` LS2 wiring (`wallpaperCacheStart`, `wallpaperCacheWrite`, `wallpaperCacheCommit`, `wallpaperCacheKeepAlive`, `wallpaperCacheStop`) — **no changes to `register.js` method names**.
- Produces on `wallpaperCache.create(options)`:
  - `start({ gallery: true, slideIntervalMs })` → `Promise<{ sessionId, galleryUrl, storage }>` (starts HTTP server on `127.0.0.1:0` serving `/<token>/gallery.json` and `/<token>/slot-<seq>.(jpg|png)`).
  - `start({ sessionId, gallerySlot: { seq, mediaType, size, sha256 } })` → `Promise<{ sessionId, seq }>` (evicts oldest slots beyond `maxSlots = 5` while never evicting `lastServedSeq` or newest committed slot; enforces `size <= 2097152`, `df` space check, 32 MiB global budget).
  - `write({ sessionId, quality: 'slot-<seq>', offset, data })` → `{ nextOffset }`.
  - `commit({ sessionId, seq })` → `Promise<{ handles: { gallery }, count, lastServedSeq }>` (verifies exact size, SHA-256, JPEG/PNG magic bytes; publishes slot to `gallery.json`).
  - `keepAlive({ sessionId })` → `{ lastServedSeq, nextSeq, count }` for gallery sessions (`{}` for non-gallery sessions).
  - `stop({ sessionId })` → `{}` (unlinks all slot files, closes server, removes dir).

- [ ] **Step 1: Write failing gallery cache tests**

Create `tests/themes/wallpaper-cache-gallery.cjs` covering:
- Opening a gallery session via `start({ gallery: true, slideIntervalMs: 30000 })`, verifying `galleryUrl` matches `http://127.0.0.1:<port>/<32-hex>/gallery.json` and returns `{ version: 1, slideIntervalMs: 30000, items: [] }`.
- Preparing, writing (48 KiB chunks), and committing slots `0..6` (7 photos):
  - Rejects wrong `seq`, bad SHA-256, or forged JPEG/PNG magic bytes and cleans up temp file.
  - Serves `GET /<token>/slot-<seq>.jpg` with `200`, `Cache-Control: no-store`, updates `lastServedSeq` visible via `keepAlive({ sessionId })`.
  - **Eviction race test (Review Focus #1)**: after fetching slot `1` (`lastServedSeq = 1`), committing slots `2..6` keeps at most `5` files on disk, NEVER evicts slot `1` (`lastServedSeq`) or the newest slot, and unlinks evicted files from disk.
  - Rejects `403` on non-GET/HEAD or foreign `Origin`, `404` on wrong token or evicted slot.
  - `stop({ sessionId })` deletes all remaining slot files and temp dir.
  - Existing single-photo/video flow in `tests/themes/wallpaper-cache-photo.cjs` stays untouched.

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
node tests/themes/wallpaper-cache-gallery.cjs
node tests/themes/wallpaper-cache-photo.cjs
```
Expected: `wallpaper-cache-gallery.cjs` FAILS; `wallpaper-cache-photo.cjs` PASSES.

- [ ] **Step 3: Implement multiplexed gallery mode in `theme-receiver/wallpaper-cache.js`**

- Keep existing non-gallery code paths intact when `!p.gallery && !p.gallerySlot`.
- For `p.gallery === true`: validate `slideIntervalMs` (int `10000..900000`, default `30000`), reserve session slot (`sessions < 2`), create private dir, bind `127.0.0.1:0` HTTP server handling `/<token>/gallery.json` and `/<token>/slot-<seq>.(jpg|png)`, return `{ sessionId, galleryUrl, storage }`.
- For `p.gallerySlot`: look up gallery session `current(p)`, validate `seq === s.nextSeq`, `mediaType` (`image/jpeg`|`image/png`), `1 <= size <= 2097152`, `sha256`, no active `pendingSlot`. Evict oldest committed slot where `item.seq !== s.lastServedSeq && item.seq !== newestSeq` until `s.items.length < 5` (if 5 slots are pinned, allow evicting oldest except `lastServedSeq` and newest). Check `exports.space()` + 32 MiB global budget, create `slot-<seq>.(jpg|png)` with `0600`, store `s.pendingSlot`.
- Update `write(p)` to support `s.gallery && s.pendingSlot && p.quality === 'slot-' + s.pendingSlot.seq`.
- Update `commit(p)` to finalize `s.pendingSlot` when `s.gallery`, verifying size + SHA-256 + JPEG/PNG magic bytes, pushing into `s.items`, incrementing `s.nextSeq`.
- Update `keepAlive(p)` to return `{ lastServedSeq, nextSeq, count }` for gallery sessions, and `remove(s)` to unlink both `s.items` and `s.pendingSlot` files.
- Ensure stale-dir cleanup in `start()` also removes leftover `slot-*.jpg`/`slot-*.png` files in stale dirs.
- ES5 only (`var`, `function`, no arrow functions/let/const).

- [ ] **Step 4: Run tests and verify pass**

Run:
```bash
node tests/themes/wallpaper-cache-gallery.cjs
node tests/themes/wallpaper-cache-photo.cjs
node tests/tv-service-compat.cjs
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add theme-receiver/wallpaper-cache.js tests/themes/wallpaper-cache-gallery.cjs
git commit -m "feat(cache): add multiplexed rolling gallery cache mode"
```

---

### Task 3: Single-PIN Multi-Photo Receiver (`theme-receiver` & `launcher/theme-receiver.js`)

**Files:**
- Modify: `theme-receiver/core.js`
- Modify: `theme-receiver/register.js`
- Modify: `launcher/theme-receiver.js`
- Test: `tests/themes/theme-receiver-multi.cjs` (new) + existing theme-receiver tests

**Interfaces:**
- Consumes: Existing `themeReceiver{Start,Status,Read,Stop}` LS2 methods (zero new method names).
- Produces:
  - `core.start({ kind: 'wallpaper', multi: true })` → `{ sessionId, pin, addresses, expiresAt, port, kind: 'wallpaper', wallpaperProtocol: 1, multi: true }`.
  - `GET /v1/wallpaper-capabilities` → `{ wallpaperProtocol: 1, mediaKind: true, multi: s.multi, ready: s.state === 'waiting', videoCacheStorage }`.
  - `POST /v1/wallpaper` on `multi: true` session accepts photo (`202`) and keeps HTTP listener open; concurrent post before reset returns `409`.
  - `core.status(sessionId, true)` (called from `register.js` when `payload.next === true` on `themeReceiverStatus`) clears `s.buffer`, sets `s.state = 'waiting'`, refreshes `s.expiresAt`, returns `{ state: 'waiting', size: 0 }`.
  - `launcher/theme-receiver.js`: `ThemeReceiver.start(signal, 'wallpaper', { multi: true })` and `ThemeReceiver.next(sessionId, signal)`.

- [ ] **Step 1: Write failing multi-photo receiver tests**

Create `tests/themes/theme-receiver-multi.cjs` testing:
- `start({ kind: 'wallpaper', multi: true })` advertises `multi: true, ready: true` on `GET /v1/wallpaper-capabilities`.
- `POST /v1/wallpaper` #1 returns `202`, listener stays open, capabilities reports `ready: false`, immediate `POST #2` returns `409`.
- Reading via `read(id, offset)` returns photo #1; calling `status(id, { next: true })` resets state to `'waiting'`, clears buffer, extends `expiresAt`, and `POST /v1/wallpaper` #2 returns `202`.
- Mid-batch `stop(id)` closes listener cleanly so subsequent `POST` fails/rejects (Review Focus #4).
- Non-multi `start({ kind: 'wallpaper' })` still closes listener after 1st `POST` and rejects `status(id, { next: true })` with `invalid-request`.

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
node tests/themes/theme-receiver-multi.cjs
```
Expected: FAIL (`multi` ignored / listener closed after 1st POST).

- [ ] **Step 3: Implement `multi: true` & multiplexed `next: true` in receiver and launcher wrapper**

- `theme-receiver/core.js`:
  - In `start(request)`: validate optional `request.multi` (boolean; only allowed when `kind === 'wallpaper'`). Set `s.multi = !!(request && request.multi === true)` and include `multi: true` in start response when set.
  - In `GET /v1/wallpaper-capabilities`: include `multi: s.multi` and `ready: s.state === 'waiting'`.
  - In `POST /v1/wallpaper` end handler: skip `closeListener(s)` when `s.multi === true`.
  - In `status(id, options)`: if `options && options.next === true`, require `s.multi === true && s.state === 'received'`, clear `s.buffer = null`, set `s.state = 'waiting'`, refresh `s.expiresAt = Date.now() + ttl` and reschedule `s.timer`, then return `{ state: 'waiting', size: 0 }`.
- `theme-receiver/register.js`:
  - Pass `payload.next === true ? { next: true } : undefined` as second arg to `receiver.status(payload.sessionId, ...)` when `operation === 'status'`.
- `launcher/theme-receiver.js`:
  - Allow optional `options` (`{ multi: true }`) in `start(signal, kind, options)`.
  - Add `next(id, signal)` calling `rpc('themeReceiverStatus', { sessionId: id, next: true }, signal)` and validating `state === 'waiting'`.
- ES5 only in `theme-receiver/`.

- [ ] **Step 4: Run tests to verify pass**

Run:
```bash
node tests/themes/theme-receiver-multi.cjs
npm run test:themes
node tests/tv-service-compat.cjs
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add theme-receiver/core.js theme-receiver/register.js launcher/theme-receiver.js tests/themes/theme-receiver-multi.cjs
git commit -m "feat(receiver): support single-PIN multi-photo receive sessions"
```

---

### Task 4: Dedicated IndexedDB Album Store (`ScreensaverAlbum`) & Rolling Feeder (`ScreensaverPersonal`)

**Files:**
- Create: `launcher/screensaver-album.js`
- Modify: `launcher/wallpaper-media-cache.js`
- Modify: `launcher/screensaver-personal.js`
- Modify: `launcher/index.html`
- Modify: `scripts/home_assets.py`
- Modify: `scripts/preview.py`
- Test: `tests/screensaver-personal-ui.cjs`, `tests/system_updates/browser/profile.cjs`

**Interfaces:**
- Consumes: `ThemeData` (`hash`, `imageInfo`), `StorageBudget` (`check`, `quotaFailure`), Task 2 `wallpaperCache*` gallery RPCs.
- Produces:
  - `window.ScreensaverAlbum`: `{ maxPhotos: 50, count(), list(), importEnvelope(envelope, cancelled), preview(id), read(id), remove(id), clear() }`.
  - `window.WallpaperMediaCache.prepareGallery(slideIntervalMs, cancelled)` → `Promise<{ open(), uploadSlot(seq, imageMeta, bytes, cancelled), keepAlive(), dispose() }>`.
  - `window.ScreensaverPersonal`:
    - `state()` → `{ photo, video, albumCount }`.
    - `receiveAlbum(envelope, cancelled)` → `Promise<{ id, count, duplicate, state }>`.
    - `listAlbum()`, `previewAlbum(id)`, `removeAlbum(id)`, `clearAlbum()`.
    - `prepareAlbum(cancelled, slideIntervalMs, shuffle)` → `Promise<{ mediaUrl, mode: 'photo', dispose }>` (uploads seq 0 before resolving, feeds rolling window in background, Fisher-Yates shuffle without boundary repeats, skips unreadable entries).

- [ ] **Step 1: Write failing Playwright tests in `tests/screensaver-personal-ui.cjs`**

Add test cases verifying:
- `ScreensaverAlbum.importEnvelope` strips `variants`, validates JPEG/PNG + dimensions + SHA-256, deduplicates identical `sha256` without incrementing count (Review Focus #2), enforces 50-photo cap, and propagates `storage-full` from `StorageBudget.check`.
- `list()`, `preview(id)`, `read(id)`, `remove(id)`, `clear()` work and never touch `PersonalWallpaper` (`ctv-personal-wallpaper-v1`) or `HomeBrowserProfile.capture()` (Review Focus #5).
- `ScreensaverPersonal.prepareAlbum()` uploads `seq = 0` before resolving `{ mediaUrl: '.../gallery.json', mode: 'photo', dispose }`, feeds subsequent slots in background when `keepAlive()` advances `lastServedSeq`, skips a corrupted/unreadable photo without crashing the session (Review Focus #3), stops feeding immediately on `dispose()`, and for `<= 4` photos uploads all photos once and stops.

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
node tests/screensaver-personal-ui.cjs
```
Expected: FAIL (`ScreensaverAlbum` / `prepareAlbum` not defined).

- [ ] **Step 3: Implement `launcher/screensaver-album.js`, `prepareGallery`, and `ScreensaverPersonal` album methods**

- Create `launcher/screensaver-album.js` using IndexedDB `'ctv-screensaver-album-v1'` (stores `'photos'` and `'meta'`), serialized write queue, 8s tx timeout, max 50 photos, `StorageBudget.check` + `quotaFailure`.
- Add `prepareGallery(slideIntervalMs, cancelled)` to `launcher/wallpaper-media-cache.js` multiplexing onto `wallpaperCacheStart` / `wallpaperCacheWrite` / `wallpaperCacheCommit` / `wallpaperCacheKeepAlive` / `wallpaperCacheStop`.
- Extend `launcher/screensaver-personal.js` with `receiveAlbum`, `listAlbum`, `previewAlbum`, `removeAlbum`, `clearAlbum`, `prepareAlbum` (Fisher-Yates shuffle with boundary non-repeat; immediate seq 0 upload; background feeder with 3-slot lookahead & error skip; `albumCount` in `start()`/`state()`).
- Register `'screensaver-album.js'` in:
  - `launcher/index.html` (right before `screensaver-personal.js`)
  - `scripts/home_assets.py` (`ROOT_HOME_FILES`)
  - `scripts/preview.py` (`SCREENSAVER_FILES`)

- [ ] **Step 4: Run tests to verify pass**

Run:
```bash
node tests/screensaver-personal-ui.cjs
node tests/system_updates/browser/profile.cjs
python3 -m unittest discover -s tests/setup -p test_package.py
python3 -m unittest discover -s tests -p test_preview.py
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add launcher/screensaver-album.js launcher/wallpaper-media-cache.js launcher/screensaver-personal.js launcher/index.html scripts/home_assets.py scripts/preview.py tests/screensaver-personal-ui.cjs
git commit -m "feat(screensaver): add isolated IndexedDB album store and rolling feeder"
```

---

### Task 5: Crossfade Slideshow Renderer (`screensaver/`)

**Files:**
- Modify: `screensaver/index.html`
- Modify: `screensaver/style.css`
- Modify: `screensaver/renderer.js`
- Test: `tests/screensaver-renderer.cjs`

**Interfaces:**
- Consumes: `content` from `screensaver/controller.js` or inline `postMessage`: `{ mode: 'photo', cacheUrl: '.../gallery.json', slideIntervalMs, clockOverlay, clock? }`.
- Produces: Dual-layer (`#photo` + `#photoB`) smooth 1s crossfade slideshow fetching `gallery.json`, advancing every `slideIntervalMs`, preserving 1-photo stability & transient error resilience, and cleaning up on `releaseMedia()`/`close()`.

- [ ] **Step 1: Write failing renderer tests in `tests/screensaver-renderer.cjs`**

Add tests covering:
- Gallery URL ending in `/gallery.json` fetches JSON, renders `items[0].url` on `#photo`, adds `.photo-visible`, reports `mediaState: 'ready'`.
- After `slideIntervalMs`, refreshes `gallery.json`, preloads next `seq` into `#photoB`, swaps `.photo-visible` to `#photoB`, and clears old `#photo` `src` after transition.
- **1-photo album (Review Focus #2)**: when `gallery.json` has 1 item, displays it steadily across ticks without reloading or flickering.
- **Transient failure resilience (Review Focus #3)**: if `gallery.json` refresh fails (500/network) or next image triggers `onerror` after initial `ready`, renderer keeps the currently visible photo on screen (does NOT fall back to ambient error) and succeeds on a later tick.
- `HEAD` keepalive runs every 25s against `galleryUrl`; `close()` / `releaseMedia()` clears slideshow timer, aborts in-flight gallery XHR, and clears both `#photo` and `#photoB`.
- Existing single-photo and video tests pass unchanged.

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
node tests/screensaver-renderer.cjs
```
Expected: FAIL on new gallery slideshow tests.

- [ ] **Step 3: Implement dual-layer crossfade slideshow in `screensaver/`**

- `screensaver/index.html`: add `<img id="photoB" alt="" hidden />` right after `<img id="photo" alt="" hidden />`.
- `screensaver/style.css`: apply full-screen `object-fit: contain` + `opacity: 0; transition: opacity 1s ease;` to `#photo, #photoB` and `opacity: 1;` to `.photo-visible` (keep `#photo` immediately visible via `.photo-visible` on single-photo load).
- `screensaver/renderer.js`:
  - Detect gallery mode via `mode === 'photo' && cached && /\/gallery\.json$/.test(cached)`.
  - Include `slideIntervalMs` in `contentKey` (clamped `[10000, 900000]`, default `30000`).
  - Implement `renderGallery(session, epoch, galleryUrl, intervalMs)`: fetch `gallery.json`, load initial photo into `#photo` (calling `failed()` only if initial load fails before `ready`), schedule `slideTimer`, refresh `gallery.json` on each tick, pick next `seq > currentSeq` (or wrap to `items[0]` when `items.length > 1`), preload into inactive layer, crossfade via `.photo-visible`, clear old layer `src` after 1100ms, keep 25s `HEAD` keepalive.
  - Clean up `slideTimer`, `fadeTimer`, `galleryRequest`, and `#photoB` in `releaseMedia(session)`.
  - Keep ES5-compatible syntax.

- [ ] **Step 4: Run tests to verify pass**

Run:
```bash
node tests/screensaver-renderer.cjs
node tests/screensaver-legacy-runtime.cjs
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add screensaver/index.html screensaver/style.css screensaver/renderer.js tests/screensaver-renderer.cjs
git commit -m "feat(screensaver): add crossfade gallery slideshow renderer"
```

---

### Task 6: TV Screensaver Album Settings UI & Inline Fallback Wiring

**Files:**
- Modify: `launcher/screensaver-settings.js`
- Modify: `launcher/screensaver-settings.css`
- Test: `tests/screensaver-settings-ui.cjs`

**Interfaces:**
- Consumes: `ScreensaverPersonal` (`state`, `receiveAlbum`, `listAlbum`, `previewAlbum`, `removeAlbum`, `clearAlbum`, `prepareAlbum`), `ThemeReceiver` (`start(..., { multi: true })`, `next`, `stop`), `CYTVScreensaverSettings`.
- Produces:
  - Saved media card `#screensaverPersonal-album` (`Photo shuffle · N photos`), visible when `albumCount > 0`.
  - Receiver action `#screensaverImport-album` (`Add photos`) with live received counter + `#screensaverReceiverDone` button.
  - Album controls: `#screensaverSlideInterval` buttons (`10 sec`, `30 sec`, `1 min`, `5 min`, `15 min`), `#screensaverShuffle` switch (`On`/`Off`), and `#screensaverAlbumManage` disclosure (thumbnails with per-photo Remove + Clear all).
  - `offer(preview)` prepares album via `ScreensaverPersonal.prepareAlbum(...)` when `state.assetId === 'personal-album'` for both popup RPC and inline iframe (`popupUnavailable`) modes.

- [ ] **Step 1: Write failing UI tests in `tests/screensaver-settings-ui.cjs`**

Add tests verifying:
- When `albumCount > 0`, `#screensaverPersonal-album` card appears with count label; clicking it calls `screensaverConfigure` with `{ mode: 'photo', assetId: 'personal-album' }`.
- Clicking slide interval preset (`1 min`) calls `screensaverConfigure` with `slideIntervalMs: 60000`; toggling Shuffle switch calls `screensaverConfigure` with `shuffle: false`.
- Clicking `Add photos` starts `ThemeReceiver.start(signal, 'wallpaper', { multi: true })`, receives 2 consecutive photos calling `ThemeReceiver.next` after each, updates live counter, and clicking `Done` stops receiver and selects `personal-album`.
- Removing an individual photo or clicking `Clear all photos` updates `albumCount` and falls back gracefully if album becomes empty.
- Preview/idle `offer()` calls `ScreensaverPersonal.prepareAlbum(...)` and passes `mediaUrl` (`.../gallery.json`) to RPC (and `slideIntervalMs` + `cacheUrl` to inline iframe).

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
node tests/screensaver-settings-ui.cjs
```
Expected: FAIL on new album UI tests.

- [ ] **Step 3: Implement album UI and wiring in `launcher/screensaver-settings.js` & `.css`**

- Add Vietnamese + Russian + English UI labels in `HomeI18n.add` (keeping existing keys untouched).
- Wire `#screensaverPersonal-album`, `#screensaverImport-album`, multi-receive loop (`poll` → `read` → `receiveAlbum` → `ThemeReceiver.next` → keep polling until `Done`/Cancel/cap/storage-full), slide interval presets `[10000, 30000, 60000, 300000, 900000]`, Shuffle switch, and Manage Album thumbnail list with clean object-URL revocation on tab leave/refresh.
- Update `supportedChoice()`, `renderQuality()`, `offer()` (both popup RPC and inline iframe `openInline`), and `activate(false)` cleanup.
- Add concise styles for album controls & Manage Album grid in `launcher/screensaver-settings.css`.

- [ ] **Step 4: Run tests to verify pass**

Run:
```bash
node tests/screensaver-settings-ui.cjs
npm run lint:compat
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add launcher/screensaver-settings.js launcher/screensaver-settings.css tests/screensaver-settings-ui.cjs
git commit -m "feat(ui): add multi-photo shuffle album settings and management"
```

---

### Task 7: Desktop `cytv.app` Multi-Photo Batch Uploader

**Files:**
- Modify: `cytv/wallpaper.py`
- Modify: `cytv/wallpaper_gui.py`
- Test: `tests/cytv/test_wallpaper_album.py` (new) + existing `tests/cytv/test_wallpaper*.py`

**Interfaces:**
- Consumes: Task 3 TV HTTP endpoints (`GET /v1/wallpaper-capabilities` with `multi`/`ready`, `POST /v1/wallpaper` with `202`/`409`/`410`).
- Produces in `cytv/wallpaper.py`:
  - `prepare_album_photo(path, crop_16_9=False, cancel=None, progress=...) -> dict` (JPEG-only envelope, `variants: []`, `mediaKind: 'photo'`, ≤3840×2160, ≤2 MiB, preserves portrait/landscape unless `crop_16_9=True`).
  - `upload_album(host, pin, paths, crop_16_9=False, cancel=None, progress=...) -> dict` (`{'sent': int, 'total': int}`).
- Produces in `cytv/wallpaper_gui.py`:
  - `WallpaperDialog`: retains single-photo/video flow unchanged; adds `"Choose multiple photos (Screensaver album)"` multi-file button, `"Crop photos to 16:9 (fill screen)"` checkbox (default unchecked), selected count display, and batch upload execution via `wallpaper.upload_album`.

- [ ] **Step 1: Write failing Python unit tests in `tests/cytv/test_wallpaper_album.py`**

Test against a local mock HTTP receiver server:
- `prepare_album_photo` preserves portrait aspect ratio (e.g. 1000×1500 → 1000×1500) when `crop_16_9=False`, scales down oversized 5000×3000 within 3840×2160, applies 16:9 crop when `crop_16_9=True`, outputs `variants == []`, `mediaKind == 'photo'`, valid SHA-256, `size <= 2 MiB`.
- `upload_album` uploads 3 photos over one PIN session, waits cleanly on `409 Conflict` until mock TV flips `ready=True`, returns `{'sent': 3, 'total': 3}`.
- **Mid-batch stop (Review Focus #4)**: mock TV returns `410` (or closes socket) on photo #2 of 4 → `upload_album` stops immediately without hanging and reports clear error/summary including `1 / 4` sent.
- Rejects clearly if TV capabilities reports `multi` is not `True`.

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
python3 -m unittest discover -s tests/cytv -p 'test_wallpaper*.py'
```
Expected: `test_wallpaper_album.py` FAILS (`prepare_album_photo` / `upload_album` missing); existing wallpaper tests PASS.

- [ ] **Step 3: Implement `prepare_album_photo`, `upload_album`, and `WallpaperDialog` multi-photo UI**

- `cytv/wallpaper.py`:
  - Implement `prepare_album_photo(path, crop_16_9=False, cancel=None, progress=lambda m: None)` using `load_image`, optional centered `crop_rect`, `scaled(3840, 2160, KeepAspectRatio, SmoothTransformation)` when `width > 3840 or height > 2160`, JPEG quality fallback `(88, 80, 68, 52, 35)`, returning `{schemaVersion: 1, kind: 'wallpaper', source: 'cytv', mediaKind: 'photo', image: asset(...), variants: []}`.
  - Implement `upload_album(host, pin, paths, crop_16_9=False, cancel=None, progress=lambda m: None)` validating `1 <= len(paths) <= 50`, checking `/v1/wallpaper-capabilities` (`multi is True`), and sending each prepared photo with bounded `409`/not-ready polling (250ms, max 15s per photo) and clean `410`/closed handling.
- `cytv/wallpaper_gui.py`:
  - Add `self.choose_album` button (`Choose multiple photos (Screensaver album)`), `self.crop_album` checkbox (`Crop photos to 16:9 (fill screen)`, hidden unless album mode is active), and `self.album_paths = []`.
  - Selecting a single file restores single-wallpaper mode; selecting multiple photos switches to album mode (`Prepare and send N photos`) and runs `wallpaper.upload_album` in the worker thread.

- [ ] **Step 4: Run tests to verify pass**

Run:
```bash
python3 -m unittest discover -s tests/cytv -p 'test_wallpaper*.py'
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add cytv/wallpaper.py cytv/wallpaper_gui.py tests/cytv/test_wallpaper_album.py
git commit -m "feat(cytv): add single-PIN multi-photo album uploader"
```

---

### Task 8: Home Family Label (`Ba-mẹ-Bee-Leo`) Across All Themes & Settings

**Files:**
- Modify: `launcher/index.html`
- Modify: `launcher/style.css`
- Modify: `launcher/app.js`
- Modify: `launcher/settings-categories.js`
- Test: `tests/family-label-ui.cjs` (new)

**Interfaces:**
- Consumes: `localStorage` key `'tvhome.familyLabel.v1'` (JSON `{ enabled: boolean, text: string }`; default `{ enabled: true, text: 'Ba-mẹ-Bee-Leo' }`), existing `Settings → Appearance` pane in `launcher/settings-categories.js`.
- Produces:
  - `<div id="headerEyebrow"><div id="greeting" class="ctv-greeting"></div><span id="familyBadge" class="ctv-family-badge"></span></div>` inside `#leftBlock` in `launcher/index.html`.
  - `window.HomeFamilyLabel`: `{ get(), set({ enabled, text }), render() }` emitting `'home-family-label-change'` and updating `#familyBadge` live.
  - Controls in `Settings → Appearance`: `#homeFamilyLabelToggle` (`role="switch"`) and `#homeFamilyLabelInput` (`type="text"`, `maxlength="48"`).

- [ ] **Step 1: Write failing Playwright test `tests/family-label-ui.cjs`**

Verify across `classic`, `icon-grid`, `side-grid`, `channel-list`, `scenic-grid` layouts:
- Default render shows `#familyBadge` with text `'Ba-mẹ-Bee-Leo'` visible (non-zero bounding box) and not overlapping `#clock` or `#topButtons`.
- Opening `Settings → Appearance` shows `#homeFamilyLabelToggle` (`aria-checked="true"`) and `#homeFamilyLabelInput` (`value === 'Ba-mẹ-Bee-Leo'`).
- Editing text to `'Gia đình nhỏ'` updates `#familyBadge` live and persists in `localStorage['tvhome.familyLabel.v1']` across page reload.
- Toggling `#homeFamilyLabelToggle` off hides `#familyBadge` and persists `enabled: false`; toggling back on restores visibility.
- `HomeBrowserProfile.capture()` still succeeds with `tvhome.familyLabel.v1` set (does not break profile validation).

- [ ] **Step 2: Run test to verify it fails**

Run:
```bash
node tests/family-label-ui.cjs
```
Expected: FAIL (`#familyBadge` missing).

- [ ] **Step 3: Implement `#familyBadge` and `Settings → Appearance` controls**

- `launcher/index.html`: wrap `#greeting` with `<div id="headerEyebrow">` and add `<span id="familyBadge" class="ctv-family-badge"></span>` inside `#headerEyebrow` in `#leftBlock`.
- `launcher/style.css`:
  - Style `#headerEyebrow` as a compact flex row (`align-items: baseline`) and `#familyBadge` with refined translucent white + soft drop shadow (`color: rgba(255, 255, 255, 0.78); text-shadow: 0 2px 10px rgba(0, 0, 0, 0.55); pointer-events: none;`).
  - Show a subtle middle dot `·` between `#greeting` and `#familyBadge` in Classic layout when both are visible (`#greeting:not(:empty) + #familyBadge:not([hidden])::before`).
  - In compact layouts where `#greeting` is `display: none` (`icon-grid`, `side-grid`, `channel-list`, `scenic-grid`, `ribbon`), keep `#headerEyebrow` and `#familyBadge` visible with compact sizing tucked cleanly above `#clock` (zero overlap with `#clock`, `#homeWeather`, or `#topButtons`).
- `launcher/app.js`:
  - Implement `window.HomeFamilyLabel` reading/writing `'tvhome.familyLabel.v1'` (default `{ enabled: true, text: 'Ba-mẹ-Bee-Leo' }`, sanitized trimmed string ≤48 chars) and rendering `#familyBadge` on startup and changes.
- `launcher/settings-categories.js`:
  - Mount the **Home label** switch + `<input type="text" maxlength="48">` in the `appearance` pane (right after `mountClockFormat`), keeping TV D-pad navigation smooth.

- [ ] **Step 4: Run tests to verify pass**

Run:
```bash
node tests/family-label-ui.cjs
node tests/home-viewport.cjs
node tests/home-presentation.cjs
npm run test:themes
npm run test:weather
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add launcher/index.html launcher/style.css launcher/app.js launcher/settings-categories.js tests/family-label-ui.cjs
git commit -m "feat(home): add configurable Home family label across all themes"
```

---

### Task 9: Formatting, TV Compatibility & Full Affected Suite Verification

**Files:**
- Verify all modified/created files across `launcher/`, `screensaver/`, `theme-receiver/`, `renewal-service/`, `native/app/`, `root-edition/`, `cytv/`, `scripts/`, `tests/`.

- [ ] **Step 1: Format and check formatting**

Run:
```bash
npm run format
npm run format:check
```
Expected: `All matched files use Prettier code style!`

- [ ] **Step 2: Run TV web/service compatibility and affected test groups**

Run:
```bash
npm run lint:compat
npm run test:compat
node --test tests/screensaver-{policy,controller,lg,helper,transport,idle,media,settings,native,native-wiring}.cjs root-edition/service/test-screensaver{,-register}.cjs
node tests/screensaver-renderer.cjs
node tests/screensaver-personal-ui.cjs
node tests/screensaver-settings-ui.cjs
node tests/family-label-ui.cjs
node tests/themes/wallpaper-cache-gallery.cjs
node tests/themes/wallpaper-cache-photo.cjs
node tests/themes/theme-receiver-multi.cjs
node tests/home-control.cjs
node tests/tv-service-compat.cjs
node tests/helper-compat.cjs
python3 -m unittest discover -s root-edition/tests -p test_screensaver_runtime.py
python3 -m unittest discover -s tests/cytv -p 'test_wallpaper*.py'
python3 -m unittest discover -s tests/setup -p test_package.py
python3 -m unittest discover -s tests -p test_preview.py
```
Expected: Every test suite PASSES with zero skipped or weakened assertions.

- [ ] **Step 3: Commit any formatting fixes**

```bash
git status
# If formatting updated anything:
git add -A && git commit -m "chore: format screensaver shuffle and family label changes"
```
