# Screensaver Multi-Photo Shuffle & Family Personalization Design

Date: 2026-12-29
Target TV reference: LG webOS TV `43UA7350PSB` (No-root & Root editions supported)
Status: Ready for user approval (builder review resolved)

---

## 1. Intent and Why

The user successfully installed Clean Your TV on their LG webOS TV (`43UA7350PSB`) and sends photos from the desktop `cytv.app` companion. Today, personal screensaver photos are limited to a single overwritten slot (`library:photo`), and `cytv.app` encodes two MP4 videos (4K + 1080p, up to 16 MiB) for every static photo.

The user wants:
1. A **multi-photo shuffle screensaver** that automatically rotates through a collection of personal photos at a user-selectable interval while the screensaver is running, supporting as many photos as practical (target 20–50 photos) and batch upload from `cytv.app`.
2. **Strict regression safety** ("giữ nguyên những cái đang tốt, tránh thêm mới lại hư cũ"): every existing screensaver mode, single personal photo/video, Home wallpaper, theme, and safety invariant must keep working identically.
3. **Home family personalization**: display `Ba-mẹ-Bee-Leo` tastefully on Home across every theme (NOT on screensaver), with an on/off toggle and editable text input in TV Settings so the label can be changed or hidden later.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Store a persistent multi-photo screensaver album in a dedicated Home IndexedDB database (`ctv-screensaver-album-v1`, up to 50 pure JPEG/PNG photos, bounded by TV `StorageBudget`), completely isolated from `ctv-personal-wallpaper-v1` and `HomeBrowserProfile`.
- Start the screensaver in <1 second by streaming photos through a bounded rolling window in the loopback media cache (`theme-receiver/wallpaper-cache.js`), keeping `/tmp` RAM usage bounded (≤ ~8–10 MiB regardless of album size) and multiplexing onto the existing `wallpaperCache*` LS2 method names.
- Shuffle photos (Fisher-Yates, no immediate repeat across cycle boundaries) with smooth crossfade transitions between two `<img>` layers at a user-selectable interval (`10s`, `30s`, `1m`, `5m`, `15m`; default `30s`), plus an optional sequential toggle.
- Support batch multi-photo upload from `cytv.app` (`cytv/wallpaper_gui.py` + `cytv/wallpaper.py`) using **one single PIN session** (multiplexed onto existing `themeReceiver*` LS2 methods), encoding lightweight JPEG-only images (no FFmpeg MP4 still-video bloat) and preserving full framing by default (with an optional 16:9 center-crop checkbox).
- Allow viewing photo count, managing/removing individual photos or clearing the album, and selecting the album directly in TV `Settings → Screensaver → Saved media`.
- Support both **No-root** (`renewal-service` + `native/app`) and **Root** (`root-edition`) editions, as well as both **popup** (`com.cleanyourtv.screensaver`) and **inline iframe** fallback modes, with **zero Root LS2 ACL/provisioning changes**.
- Display a configurable Home family label (default: `Ba-mẹ-Bee-Leo`, enabled by default) tastefully in Home's top-left header (`#leftBlock`) across all themes and layouts, with an On/Off toggle and editable text input in `Settings → Appearance`.

### Non-Goals
- Multi-video playlist/shuffle (personal video remains a single slot).
- Running personal photo shuffle globally over third-party apps (personal media stays `scope: 'cytv'` / CYTV Home-only).
- Showing the family label on the screensaver popup (`com.cleanyourtv.screensaver` stays clean and unmodified for branding).
- Batch upload from the phone LAN web page (`wallpaper-phone.js`) — single-photo phone upload stays untouched.
- Cloud sync or USB folder scanning.

### Anti-Goals (Failure Conditions)
- Breaking or altering existing Home Wallpaper (`PersonalWallpaper` active slot), single `My photo`, `My video`, built-in backgrounds, `Ambient glow`, `Clock`, `HomeBrowserProfile` backups, or emergency Home release / watchdog behavior.
- Adding new LS2 method names that violate Root Edition's frozen LS2 allowlist.
- Overflowing TV `/tmp` tmpfs RAM or causing multi-second startup stalls before the screensaver appears.
- Modifying immutable theme packages under `themes/*` or breaking theme hash/validation checks or weather/dock collision geometry.
- Leaving orphaned `/tmp` cache files or unreferenced IndexedDB records when removing photos or closing screensaver.
- Showing a blank/black error screen during slideshow transitions if the next image is temporarily slow or unavailable.

---

## 3. Technical Constraints & Architectural Calls

1. **Separate IndexedDB database (`ctv-screensaver-album-v1`) *(Builder-check architectural call)***:
   - On No-root webOS, service directories are replaced on IPK upgrade while Home's IndexedDB persists.
   - `ctv-personal-wallpaper-v1` is dumped by `HomeBrowserProfile.capture()` with a strict 3 MiB / 8-record cap and allowlisted keys, and wiped via `store.clear()` on restore.
   - Therefore the screensaver photo album lives in its own IndexedDB database (`ctv-screensaver-album-v1`). `ctv-personal-wallpaper-v1`, `PersonalWallpaper`, and `HomeBrowserProfile` stay 100% untouched, and album photos survive same-origin IPK reinstalls/upgrades cleanly.
2. **Multiplex onto existing LS2 method names *(Builder-check architectural call)***:
   - Root Edition strictly allowlists every LS2 method name in `root-edition/provision.py`, `root-edition/runtime/cli.py`, and frozen permission snapshots.
   - All new receiver and gallery cache capabilities multiplex onto the existing 4 `themeReceiver*` and 5 `wallpaperCache*` LS2 methods via optional payload fields — requiring **zero** Root ACL or provisioning migrations.
3. **Cross-app isolation & Luna RPC chunking**:
   - The popup screensaver (`com.cleanyourtv.screensaver`) fetches media over authenticated `http://127.0.0.1:<port>/<token>/...` URLs hosted by `theme-receiver/wallpaper-cache.js` (CSP allows `connect-src http://127.0.0.1:*` and `img-src 'self' http://127.0.0.1:*`).
   - Luna `PalmServiceBridge` writes 48 KiB base64 chunks; streaming photo #0 first + feeding a rolling window of 4–5 slots eliminates startup lag and bounds `/tmp` RAM to ≤ ~10 MiB.
4. **Strict settings validation (5 lockstep validators)**:
   - `screensaver/settings.js`, `renewal-service/home-control.js`, `native/app/screensaver-owner.js`, `root-edition/runtime/intent_runtime.py`, and `root-edition/service/screensaver-register.js` must agree on optional `slideIntervalMs`, optional `shuffle`, and the `/gallery.json` URL pattern while staying backward-compatible with older saved configs.
5. **Legacy TV runtime compatibility**:
   - `launcher/` and `screensaver/` JS/CSS are built via `scripts/tv_web_build.py`.
   - `renewal-service/`, `theme-receiver/`, `native/app/`, and `root-edition/service/` JS must remain Node 0.10.15+ / ES5-compatible.
6. **Home behind popup**:
   - While `com.cleanyourtv.screensaver` (`defaultWindowType: "popup"`) is open, Home receives `blur` while `doc.hidden` stays `false` and `handoff` stays non-null. The 3-photo lookahead buffer absorbs ~1s Chromium background timer throttling.

---

## 4. Approaches Considered

### Approach 1: Separate IndexedDB Album + Rolling Loopback Cache + Single-PIN Batch Upload *(Selected)*
- Store up to 50 JPEG/PNG photos in `ctv-screensaver-album-v1`.
- Multiplex a rolling gallery cache onto existing `wallpaperCache*` LS2 methods serving `/gallery.json` and bounded slot files (`/slot-<seq>.jpg`/`.png`, max 5 files on disk at once, ≤ ~10 MiB in `/tmp`).
- Upload photo #0 immediately (<0.5s launch), then feed upcoming photos in the background while evicting already-shown slots older than the current/previous photo.
- Multiplex `multi: true` onto existing `themeReceiver*` LS2 methods so `cytv.app` sends an entire batch with one PIN.
- **Trade-offs**: Slightly richer cache state machine, but delivers instant startup, 20–50+ photo capacity, bounded `/tmp` RAM, zero Root ACL changes, and full compatibility across No-root, Root, popup, and inline modes.

### Approach 2: Static All-At-Once Cache Preload *(Rejected)*
- Stage all album photos into `/tmp` before launching the popup.
- **Why rejected**: Hard ceiling around ~15–20 photos due to `/tmp` RAM limits and multi-second startup lag on every activation.

### Approach 3: Inline-Iframe-Only Slideshow *(Rejected)*
- Always render albums inside Home's inline `<iframe>`.
- **Why rejected**: Loses proper webOS popup isolation/focus semantics on TVs that support popup screensaver (`43UA7350PSB`).

---

## 5. Detailed Design

### 5.1 Album Storage (`launcher/screensaver-album.js`, wired into `launcher/screensaver-personal.js`)
- Dedicated IndexedDB database `'ctv-screensaver-album-v1'` (version 1) with two object stores:
  - `'photos'`: keyed by `sha256` (64-hex string), value `{ sha256, mediaType, width, height, size, addedAt, data }` (validated JPEG/PNG bytes as `ArrayBuffer` or base64 envelope, ≤ 2 MiB, ≤ 3840×2160).
  - `'meta'`: key `'order'` storing an array of `sha256` keys (max `50` items).
- Validation reuses `ThemeData.imageInfo()` and `ThemeData.hash()` — if an incoming wallpaper envelope has `variants`, they are ignored/stripped so only the pure `image` is persisted.
- Deduplication: re-importing an existing `sha256` keeps the existing entry and returns `{ id, count, duplicate: true }`.
- Quota safety: runs `StorageBudget.check(estimatedBytes)` before writes and maps `QuotaExceededError` via `StorageBudget.quotaFailure()`.
- API (`root.ScreensaverAlbum`):
  - `count()` → `Promise<number>`
  - `list()` → `Promise<Array<{ id, width, height, size, mediaType }>>`
  - `importEnvelope(envelope, cancelled)` → `Promise<{ id, count, duplicate }>`
  - `preview(id)` → `Promise<{ url, width, height } | null>`
  - `read(id)` → `Promise<{ id, mediaType, width, height, size, sha256, bytes }>`
  - `remove(id)` → `Promise<{ count }>`
  - `clear()` → `Promise<{ count: 0 }>`
- `ScreensaverPersonal.state()` retains `{ photo, video }` and adds `albumCount` (integer `0..50`). `PersonalWallpaper` (`launcher/personal-wallpaper.js`) is not modified.

### 5.2 Settings & Validation Contract
- Selection representation:
  - `mode: 'photo'`, `assetId: 'personal-album'`
  - `settings.personal('photo', 'personal-album') === true` → `scope` normalizes to `'cytv'`.
- New optional fields on screensaver settings (with defaults when omitted for backward compatibility):
  - `slideIntervalMs`: integer in `[10000, 900000]`, default `30000` (30s). UI presets: `10000` (10s), `30000` (30s), `60000` (1m), `300000` (5m), `900000` (15m).
  - `shuffle`: boolean, default `true`.
- Media URL validation:
  - `personalMediaUrl(mode, url)` allows `/gallery.json` when `mode === 'photo'`:
    `/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/[a-f0-9]{32}\/(4k\.mp4|1080p\.mp4|photo\.(?:jpg|png)|gallery\.json)$/`
- Update all 5 validators in lockstep:
  - `screensaver/settings.js`
  - `renewal-service/home-control.js`
  - `native/app/screensaver-owner.js`
  - `root-edition/runtime/intent_runtime.py`
  - `root-edition/service/screensaver-register.js`
- `screensaver/controller.js`:
  - When `personal` is true and `personalMediaUrl` ends with `/gallery.json`, emit:
    `{ mode: 'photo', cacheUrl: preference.personalMediaUrl, slideIntervalMs: preference.slideIntervalMs, clockOverlay: preference.clockOverlay === true }` (plus `clock` if set).
  - Existing single-photo and video content shapes remain unchanged.

### 5.3 Rolling Loopback Gallery Cache (Multiplexed on Existing `wallpaperCache*` LS2 Methods)

#### Service-side (`theme-receiver/wallpaper-cache.js` — no new LS2 methods in `register.js`)
Existing single-photo/video `start` / `write` / `commit` / `keepAlive` / `stop` behavior remains 100% unchanged when `gallery` is omitted.

Multiplexed gallery protocol on the existing 5 methods:
1. **`wallpaperCacheStart`**:
   - **Open gallery session**: `{ gallery: true, slideIntervalMs: <int 10000..900000> }`
     - Allocates a gallery session (`maxSlots: 5`, `nextSeq: 0`, `items: []`, `lastServedSeq: -1`, `pendingSlot: null`, private temp dir + random 32-hex `token`), starts `127.0.0.1:0` HTTP server, and returns `{ sessionId, galleryUrl: 'http://127.0.0.1:<port>/<token>/gallery.json', storage }`.
   - **Prepare next slot on existing gallery session**: `{ sessionId, gallerySlot: { seq, mediaType, size, sha256 } }`
     - Validates `seq === s.nextSeq`, `mediaType` in `['image/jpeg', 'image/png']`, `size <= 2097152`, valid `sha256`, no active `pendingSlot`.
     - Evicts oldest committed slots when `s.items.length >= s.maxSlots` (never evicting `s.lastServedSeq` or the newest committed slot), unlinking their temp files before reserving space for the new slot.
     - Creates `slot-<seq>.jpg`/`.png` (`0600`) and sets `s.pendingSlot`. Returns `{ sessionId, seq }`.
2. **`wallpaperCacheWrite`**:
   - For gallery session: `{ sessionId, quality: 'slot-<seq>', offset, data }` (exact same 48 KiB base64 chunk validation). Appends to `s.pendingSlot`, touches TTL, returns `{ nextOffset }`.
3. **`wallpaperCacheCommit`**:
   - For gallery session: `{ sessionId, seq }` — verifies exact size, SHA-256, and JPEG (`ffd8ff`) / PNG (`89504e470d0a1a0a`) magic bytes; promotes `pendingSlot` into `s.items`, increments `s.nextSeq`, returns `{ handles: { gallery: galleryUrl }, count: s.items.length, lastServedSeq: s.lastServedSeq }`.
4. **`wallpaperCacheKeepAlive`**:
   - For gallery session: `{ sessionId }` — touches TTL and returns `{ lastServedSeq: s.lastServedSeq, nextSeq: s.nextSeq, count: s.items.length }`.
5. **`wallpaperCacheStop`**:
   - Unchanged; closes HTTP server, unlinks all slot files, removes temp dir, releases activity hold.

HTTP routes served on `127.0.0.1:<port>`:
- `GET / HEAD /<token>/gallery.json`: returns `200 application/json` (`Cache-Control: no-store`, `Access-Control-Allow-Origin: null`) with `{ version: 1, slideIntervalMs, items: [{ seq, url }] }` and touches TTL.
- `GET / HEAD /<token>/slot-<seq>.(jpg|png)`: streams verified bytes, updates `s.lastServedSeq = Math.max(s.lastServedSeq, seq)`, and touches TTL.

#### Launcher-side (`launcher/wallpaper-media-cache.js` & `launcher/screensaver-personal.js`)
- `WallpaperMediaCache.prepareGallery(slideIntervalMs, cancelled)` exposes `{ open(), uploadSlot(seq, imageMeta, bytes, cancelled), keepAlive(), dispose() }`.
- `ScreensaverPersonal.prepareAlbum(cancelled, slideIntervalMs, shuffle)`:
  1. Loads album items via `ScreensaverAlbum.list()`. Rejects if empty.
  2. Builds playback order (Fisher-Yates shuffle if `shuffle !== false`, else sequential). On cycle wrap with ≥2 photos, reshuffles while ensuring the first photo of the new cycle differs from the last photo of the previous cycle.
  3. Opens gallery session, uploads `seq = 0`, commits `seq = 0`, and resolves immediately with `{ mediaUrl: galleryUrl, mode: 'photo', dispose }` (<0.5s launch).
  4. Starts background feeder loop (cancelled on `dispose()`):
     - If `album.length <= 4`: uploads the remaining photos (`seq = 1..album.length - 1`) once and stops; `renderer.js` loops over the static `items` array with zero eviction.
     - If `album.length > 4`: polls `keepAlive()` (every ~2.5s while keeping the session alive) and whenever `nextSeq - lastServedSeq <= 3`, reads the next queued photo from `ScreensaverAlbum` and uploads/commits it as `seq = nextSeq`.
     - If an individual photo fails to read/upload, skips it and advances rather than tearing down the session.

### 5.4 Slideshow Renderer (`screensaver/index.html`, `screensaver/style.css`, `screensaver/renderer.js`)
- Add `<img id="photoB" alt="" hidden />` alongside `#photo` (preserving `#photo` for existing single-photo code & tests).
- CSS: `#photo` and `#photoB` are full-screen `object-fit: contain` layers with `opacity: 0; transition: opacity 1s ease;`; active layer gets `.photo-visible` (`opacity: 1`). Single-photo mode sets `.photo-visible` immediately on load.
- Gallery slideshow mode (when `content.mode === 'photo'` and `cached` ends with `/gallery.json`):
  1. Fetches `gallery.json` via `XMLHttpRequest` (`timeout: 3000`).
  2. Displays `items[0].url` on `#photo`, reports `ready` on first frame, enables clock overlay if configured.
  3. Schedules slideshow timer at `slideIntervalMs` (clamped `[10000, 900000]`, default `30000`):
     - Refreshes `gallery.json` before advancing.
     - Picks next item with `seq > currentSeq` (or wraps to `items[0]` when no higher `seq` exists and `items.length > 1`).
     - Preloads into inactive `<img>`; once loaded with `naturalWidth > 0`, swaps `.photo-visible` between `#photo` and `#photoB`, and clears the previous layer's `src` after the 1s transition to free TV texture memory.
     - **Resilience**: if `gallery.json` or next image load fails transiently, keeps the current photo visible and retries on the next tick — never drops into an error state while visible.
  4. Keeps 25s `HEAD` keepalive against `galleryUrl` so session TTL stays fresh on long intervals (up to 15 min).
  5. Cleans up timers, XHRs, and both `<img>` elements on `releaseMedia()` / `close()`.

### 5.5 Single-PIN Batch Receiver & `cytv.app` Sender

#### Receiver (`theme-receiver/core.js`, `theme-receiver/register.js`, `launcher/theme-receiver.js` — no new LS2 methods)
- `themeReceiverStart({ kind: 'wallpaper', multi: true })`:
  - `s.multi = true` (default `false`; all existing flows unchanged).
  - `GET /v1/wallpaper-capabilities` returns `{ wallpaperProtocol: 1, mediaKind: true, multi: s.multi, ready: s.state === 'waiting', videoCacheStorage: storage }`.
  - When `s.multi === true`, `POST /v1/wallpaper` accepts the envelope, sets `s.state = 'received'`, replies `202`, and keeps the HTTP listener open. Concurrent/early posts while `s.state !== 'waiting'` receive `409 Conflict`.
- Multiplexed "ready for next photo" via existing `themeReceiverStatus({ sessionId, next: true })`:
  - Allowed only when `s.multi === true` and `s.state === 'received'`.
  - Clears `s.buffer = null`, resets `s.state = 'waiting'`, refreshes `s.expiresAt = Date.now() + ttl`, and returns `{ state: 'waiting', size: 0 }`.
  - `launcher/theme-receiver.js` exposes `ThemeReceiver.next(sessionId, signal)` calling `themeReceiverStatus({ sessionId, next: true })`.
- `themeReceiverStop` closes the listener cleanly on Done, Cancel, storage-full, or 50-photo cap.

#### Desktop App (`cytv/wallpaper.py` & `cytv/wallpaper_gui.py`)
- Add `wallpaper.prepare_album_photo(path, crop_16_9=False, cancel=None, progress=...)`:
  - Loads JPG/PNG via `load_image(path)`.
  - If `crop_16_9` is True, applies centered 16:9 `crop_rect`; otherwise keeps full original aspect ratio.
  - Scales down only if larger than `3840×2160` (`KeepAspectRatio`, `SmoothTransformation`).
  - Encodes JPEG trying quality `(88, 80, 68, 52, 35)` until `<= IMAGE_LIMIT` (2 MiB).
  - Returns lightweight envelope `{ schemaVersion: 1, kind: 'wallpaper', source: 'cytv', mediaKind: 'photo', image: asset(...), variants: [] }`.
  - Existing `wallpaper.prepare()` and `wallpaper.prepare_video()` stay untouched.
- Add `wallpaper.upload_album(host, pin, paths, crop_16_9=False, cancel=None, progress=...)`:
  - Verifies `GET /v1/wallpaper-capabilities` reports `wallpaperProtocol == 1` and `multi is True`.
  - Loops through `paths`: prepares JPEG, waits for TV `ready` (retrying `409` cleanly with 250ms polls up to 15s), posts `/v1/wallpaper`, updates progress (`Sending photo i / N…`), and stops cleanly on cancel or TV disconnect/storage-full (`410`).
- Update `WallpaperDialog` (`cytv/wallpaper_gui.py`):
  - Keep existing single photo/video workflow as default.
  - Add **"Choose multiple photos (Screensaver album)"** button (`QFileDialog.getOpenFileNames`, up to 50 JPG/PNG files), selected-count display, optional **"Crop photos to 16:9 (fill screen)"** checkbox (unchecked by default), and batch send action using the same IPv4 + 6-digit PIN fields.

### 5.6 TV Screensaver Settings UI (`launcher/screensaver-settings.js` & `screensaver-settings.css`)
- Keep all existing controls (`Enable screensaver`, `Show clock`, built-in scenes, `My photo`, `My video`, `Start on Home after`, `Preview screensaver`) intact.
- In **Saved media** tab:
  - Add `#screensaverPersonal-album` card (`Photo shuffle · N photos`, shown when `albumCount > 0`) with first-photo thumbnail; selecting it configures `{ mode: 'photo', assetId: 'personal-album' }`.
  - In "Add a file" disclosure: add **`Add photos`** button (starts `multi: true` receiver, displays PIN + IP + live `Received: N photos` counter + `Done` button; selects `personal-album` when ≥1 photo was imported).
  - When `personal-album` is active (or album options are shown):
    - **Change photo every** preset buttons: `10 sec`, `30 sec`, `1 min`, `5 min`, `15 min`.
    - **Shuffle** switch (`On` / `Off`, default `On`).
    - **Manage album** disclosure with thumbnail grid/list, per-photo delete button, and `Clear all photos` button.

### 5.7 Home Family Label (`Ba-mẹ-Bee-Leo`) — Home Only, Configurable in Settings
- **Storage**: `localStorage` key `'tvhome.familyLabel.v1'` storing JSON `{ enabled: true, text: 'Ba-mẹ-Bee-Leo' }` (default when absent: `{ enabled: true, text: 'Ba-mẹ-Bee-Leo' }`, text trimmed, max 48 chars). Kept outside `HomeBrowserProfile`'s strict allowlist so existing system-update profile tests remain untouched.
- **Placement on Home (`launcher/index.html` + `launcher/style.css` + `launcher/app.js`)**:
  - Home-owned element `<span id="familyBadge" class="ctv-family-badge"></span>` inside `#leftBlock` (never modifies `themes/*`).
  - **Classic layout**: displayed delicately on the greeting eyebrow line right next to `#greeting` (e.g. `GOOD EVENING · BA-MẸ-BEE-LEO` via a clean inline eyebrow row `#headerEyebrow`), keeping exact header vertical height so `#homeWeather` and dock scrolling stay unaffected.
  - **Compact layouts where `#greeting` is hidden** (`icon-grid`, `side-grid`, `channel-list`, `scenic-grid`, `ribbon`, `alpine`): `#familyBadge` stays visible as a subtle refined signature tucked directly above/beside `#clock` inside `#leftBlock`.
  - Styled with translucent white + soft shadow (`color: rgba(255, 255, 255, 0.78); text-shadow: 0 2px 10px rgba(0, 0, 0, 0.55); pointer-events: none;`) so it reads cleanly on dark, glass, and photo themes.
  - Hidden cleanly when `enabled === false` or `text === ''`.
- **Settings UI (`Settings → Appearance` via `launcher/settings-categories.js` / `launcher/layout-panel.js`)**:
  - **Home label** toggle switch (`On` / `Off`) + editable `<input type="text" maxlength="48">` (opens LG webOS on-screen keyboard on TV remote OK press, updates Home header live on input/change).

---

## 6. Verification Plan (High-Level)

- All existing tests must remain green with zero relaxed assertions.
- New automated coverage:
  - `tests/screensaver-settings.cjs`: `personal-album`, `slideIntervalMs`, `shuffle`, `/gallery.json` URL validation.
  - `tests/screensaver-personal-ui.cjs`: `ScreensaverAlbum` IndexedDB CRUD, deduplication, 50-photo cap, quota handling, rolling `prepareAlbum()` feeder, and zero interference with `PersonalWallpaper` / `HomeBrowserProfile`.
  - `tests/screensaver-renderer.cjs`: gallery fetch, crossfade transition between `#photo`/`#photoB`, loop/wrap, transient failure resilience, keepalive HEAD.
  - `tests/screensaver-controller.cjs`, `tests/screensaver-native.cjs`, `root-edition/service/test-screensaver-register.cjs`, `root-edition/tests/test_screensaver_runtime.py`: `gallery.json`, `slideIntervalMs`, `shuffle` passthrough and validation.
  - Theme receiver & cache tests: `multi: true` session + `themeReceiverStatus({ next: true })` + rolling `wallpaperCache*` gallery slots & eviction + magic-byte/SHA-256 verification.
  - Python tests (`tests/cytv/`): `prepare_album_photo` (portrait/landscape/16:9 crop/size cap) and `upload_album` batch flow.
  - UI & family label tests: `#familyBadge` rendering across layouts, Settings toggle/input persistence, and screensaver album settings UI.
- Run `npm run format:check` and affected `scripts/test.sh` groups (`ui`, `tv`, `installer`, `setup`).

---

## 7. Left to the Builder

- Exact CSS typography/spacing adjustments of `#familyBadge` across all layout presets (`classic`, `icon-grid`, `side-grid`, `channel-list`, `scenic-grid`, `ribbon`, `alpine`) to ensure zero overlap with `#greeting`, `#clock`, `#homeWeather`, and `#topButtons`.
- Exact internal DOM structure and D-pad focus choreography of the Manage Album thumbnail list in `launcher/screensaver-settings.js`.
- Exact ES5 helper decomposition in `theme-receiver/`, `renewal-service/`, `native/app/`, and `root-edition/service/`.
- Localized UI labels (English + Vietnamese/Russian entries where helpful).
