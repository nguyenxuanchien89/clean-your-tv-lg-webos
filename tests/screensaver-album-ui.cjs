'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');

(async () => {
  const server = http.createServer((req, res) =>
    res.end('<!doctype html><body></body>')
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const launchOpts = { headless: true };
  if (process.env.BROWSER_CHANNEL)
    launchOpts.channel = process.env.BROWSER_CHANNEL;
  else if (fs.existsSync('/usr/bin/google-chrome'))
    launchOpts.executablePath = '/usr/bin/google-chrome';
  else if (fs.existsSync('/usr/bin/chromium'))
    launchOpts.executablePath = '/usr/bin/chromium';
  else if (fs.existsSync('/usr/bin/chromium-browser'))
    launchOpts.executablePath = '/usr/bin/chromium-browser';
  else launchOpts.channel = 'chrome';
  const browser = await chromium.launch(launchOpts);
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    async function load() {
      await page.goto('http://127.0.0.1:' + server.address().port);
      for (const file of [
        'theme-policy.js',
        'theme-data.js',
        'personal-wallpaper.js',
        'browser-profile.js',
        'screensaver-album.js',
        'screensaver-personal.js'
      ])
        await page.addScriptTag({ path: path.join(root, 'launcher', file) });
      await page.evaluate(() => {
        window.StorageBudget = {
          check: () => Promise.resolve({}),
          quotaFailure: (error) => Promise.reject(error)
        };
        window.HomeWallpaper = { setPersonal: () => {} };
        window.ThemeStore = {
          readProfileRecords: () => Promise.resolve([]),
          validateProfileRecords: () => {}
        };
      });
    }

    await load();

    // Helper to synthesize distinct valid JPEG envelopes in browser.
    const countAndCrud = await page.evaluate(async () => {
      function makePhoto(color, withVariants) {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 36;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 64, 36);
        const data = canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
        const bytes = Uint8Array.from(atob(data), (x) => x.charCodeAt(0));
        return {
          schemaVersion: 1,
          kind: 'wallpaper',
          source: 'cytv',
          mediaKind: 'photo',
          image: {
            mediaType: 'image/jpeg',
            width: 64,
            height: 36,
            size: bytes.length,
            sha256: ThemeData.hash(bytes),
            data
          },
          variants: withVariants ? [{ quality: '4k', dummy: true }] : []
        };
      }

      const r1 = await ScreensaverPersonal.receiveAlbum(
        makePhoto('#ff0000', true)
      );
      const r1Dup = await ScreensaverPersonal.receiveAlbum(
        makePhoto('#ff0000', false)
      );
      const r2 = await ScreensaverPersonal.receiveAlbum(
        makePhoto('#00ff00', false)
      );
      const r3 = await ScreensaverPersonal.receiveAlbum(
        makePhoto('#0000ff', false)
      );
      const list = await ScreensaverPersonal.listAlbum();
      const preview = await ScreensaverPersonal.previewAlbum(list[0].id);
      if (preview) URL.revokeObjectURL(preview.url);
      const read0 = await ScreensaverAlbum.read(list[0].id);

      // Review Focus #5: HomeBrowserProfile.capture() must succeed and ignore album DB.
      const captured = await HomeBrowserProfile.capture();

      // Quota failure propagation
      const oldCheck = StorageBudget.check;
      StorageBudget.check = () => {
        const e = Error('Storage full');
        e.code = 'storage-full';
        return Promise.reject(e);
      };
      let quotaRejected = false;
      try {
        await ScreensaverPersonal.receiveAlbum(makePhoto('#ffff00', false));
      } catch (e) {
        quotaRejected = e && e.code === 'storage-full';
      }
      StorageBudget.check = oldCheck;

      const albumCountBeforeRemove = ScreensaverPersonal.albumCount();
      // Remove one photo
      const afterRemove = await ScreensaverPersonal.removeAlbum(list[1].id);
      return {
        r1Count: r1.count,
        r1Dup: r1Dup.duplicate,
        r1DupCount: r1Dup.count,
        r2Count: r2.count,
        r3Count: r3.count,
        listLen: list.length,
        previewDims: preview ? [preview.width, preview.height] : null,
        readLen: read0.bytes.byteLength,
        state: ScreensaverPersonal.state(),
        albumCountBeforeRemove,
        albumCount: ScreensaverPersonal.albumCount(),
        capturedOk: !!(
          captured &&
          captured.schema === 1 &&
          captured.wallpapers.length === 0
        ),
        quotaRejected,
        afterRemoveCount: afterRemove.count
      };
    });

    assert.equal(countAndCrud.r1Count, 1);
    assert.equal(countAndCrud.r1Dup, true);
    assert.equal(countAndCrud.r1DupCount, 1);
    assert.equal(countAndCrud.r2Count, 2);
    assert.equal(countAndCrud.r3Count, 3);
    assert.equal(countAndCrud.listLen, 3);
    assert.deepEqual(countAndCrud.previewDims, [64, 36]);
    assert.ok(countAndCrud.readLen > 0);
    assert.deepEqual(countAndCrud.state, { photo: false, video: false });
    assert.equal(countAndCrud.albumCountBeforeRemove, 3);
    assert.equal(countAndCrud.albumCount, 2);
    assert.equal(countAndCrud.capturedOk, true);
    assert.equal(countAndCrud.quotaRejected, true);
    assert.equal(countAndCrud.afterRemoveCount, 2);

    // Reload and verify persistence + rolling feeder with 6 photos and an unreadable photo skip.
    await load();
    const feederResult = await page.evaluate(async () => {
      await ScreensaverPersonal.start();
      const persistedCount = ScreensaverPersonal.albumCount();
      function makePhoto(idx) {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 36;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'rgb(' + ((idx * 37) % 255) + ',100,150)';
        ctx.fillRect(0, 0, 64, 36);
        const data = canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
        const bytes = Uint8Array.from(atob(data), (x) => x.charCodeAt(0));
        return {
          schemaVersion: 1,
          kind: 'wallpaper',
          source: 'cytv',
          mediaKind: 'photo',
          image: {
            mediaType: 'image/jpeg',
            width: 64,
            height: 36,
            size: bytes.length,
            sha256: ThemeData.hash(bytes),
            data
          },
          variants: []
        };
      }
      for (let i = 0; i < 4; i++)
        await ScreensaverPersonal.receiveAlbum(makePhoto(i + 10));

      // Mock WallpaperMediaCache.prepareGallery
      const uploadedSeqs = [];
      let lastServedSeq = 0;
      let disposed = false;
      const galleryUrl =
        'http://127.0.0.1:41234/' + 'b'.repeat(32) + '/gallery.json';
      window.WallpaperMediaCache = {
        prepareGallery: () =>
          Promise.resolve({
            open: () => Promise.resolve({ galleryUrl }),
            uploadSlot: (seq, meta) => {
              uploadedSeqs.push({ seq, sha256: meta.sha256 });
              return Promise.resolve({
                handles: { gallery: galleryUrl },
                count: uploadedSeqs.length,
                lastServedSeq
              });
            },
            keepAlive: () =>
              Promise.resolve({
                lastServedSeq,
                nextSeq: uploadedSeqs.length,
                count: Math.min(5, uploadedSeqs.length)
              }),
            dispose: () => {
              disposed = true;
              return Promise.resolve();
            }
          })
      };

      // Review Focus #3: inject one failing read to verify feeder skips it cleanly.
      const origRead = ScreensaverAlbum.read;
      let failedOnce = false;
      ScreensaverAlbum.read = (id) => {
        if (!failedOnce && uploadedSeqs.length === 1) {
          failedOnce = true;
          return Promise.reject(Error('Corrupt photo'));
        }
        return origRead(id);
      };

      const lease = await ScreensaverPersonal.prepareAlbum(null, 30000, true);
      const immediateCount = uploadedSeqs.length;
      // Wait for initial lookahead fill (seq 0..3).
      await new Promise((r) => setTimeout(r, 200));
      const bufferedCount = uploadedSeqs.length;
      await lease.dispose();
      const countAtDispose = uploadedSeqs.length;
      await new Promise((r) => setTimeout(r, 150));
      const countAfterDispose = uploadedSeqs.length;
      ScreensaverAlbum.read = origRead;

      await ScreensaverPersonal.clearAlbum();
      return {
        persistedCount,
        mediaUrl: lease.mediaUrl,
        mode: lease.mode,
        immediateCount,
        bufferedCount,
        disposed,
        countAtDispose,
        countAfterDispose,
        clearedCount: ScreensaverPersonal.albumCount()
      };
    });

    assert.equal(feederResult.persistedCount, 2);
    assert.match(feederResult.mediaUrl, /\/gallery\.json$/);
    assert.equal(feederResult.mode, 'photo');
    assert.equal(
      feederResult.immediateCount,
      1,
      'resolves immediately after seq 0 upload for fast screensaver startup'
    );
    assert.ok(
      feederResult.bufferedCount >= 3,
      'background feeder fills lookahead buffer and skips corrupt entry'
    );
    assert.equal(feederResult.disposed, true);
    assert.equal(
      feederResult.countAfterDispose,
      feederResult.countAtDispose,
      'dispose stops feeder immediately'
    );
    assert.equal(feederResult.clearedCount, 0);
    assert.deepEqual(errors, []);
    console.log('PASS screensaver album store and rolling feeder');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
