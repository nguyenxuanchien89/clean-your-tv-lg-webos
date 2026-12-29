'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');

(async () => {
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.BROWSER_CHANNEL || 'chrome'
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 }
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.clock.install();
    await page.setContent(
      '<body><div id="homeSurface"></div><section id="renewalPanel" role="dialog"><div class="renewal-card"><div class="settings-heading"><h2>Settings</h2></div><div class="settings-footer"><button>Done</button></div></div></section></body>'
    );
    for (const css of [
      'launcher/settings-panel.css',
      'launcher/renewal-panel.css',
      'launcher/wallpaper-panel.css',
      'launcher/screensaver-settings.css'
    ])
      await page.addStyleTag({ path: path.join(root, css) });

    await page.evaluate(() => {
      window.calls = [];
      window.backend = {
        enabled: true,
        scope: 'cytv',
        mode: 'ambient',
        assetId: '',
        idleTimeoutMs: 60000,
        clockOverlay: true,
        quality: 'auto'
      };
      window.albumItems = [
        {
          id: '1'.repeat(64),
          width: 1920,
          height: 1080,
          size: 1000,
          mediaType: 'image/jpeg'
        },
        {
          id: '2'.repeat(64),
          width: 1920,
          height: 1080,
          size: 1200,
          mediaType: 'image/jpeg'
        }
      ];
      window.prepareAlbumCalls = [];
      window.ScreensaverPersonal = {
        start: () => Promise.resolve({ photo: false, video: false }),
        state: () => ({ photo: false, video: false }),
        albumCount: () => albumItems.length,
        listAlbum: () => Promise.resolve(albumItems.slice()),
        previewAlbum: (id) =>
          Promise.resolve({
            url: 'blob:mock-' + id.slice(0, 6),
            width: 1920,
            height: 1080
          }),
        receiveAlbum: (env) => {
          const id = String(albumItems.length + 1)
            .repeat(64)
            .slice(0, 64);
          albumItems.push({
            id,
            width: 1920,
            height: 1080,
            size: 900,
            mediaType: 'image/jpeg'
          });
          document.dispatchEvent(
            new CustomEvent('home-screensaver-media-change')
          );
          return Promise.resolve({
            id,
            count: albumItems.length,
            duplicate: false
          });
        },
        removeAlbum: (id) => {
          albumItems = albumItems.filter((x) => x.id !== id);
          document.dispatchEvent(
            new CustomEvent('home-screensaver-media-change')
          );
          return Promise.resolve({ count: albumItems.length });
        },
        clearAlbum: () => {
          albumItems = [];
          document.dispatchEvent(
            new CustomEvent('home-screensaver-media-change')
          );
          return Promise.resolve({ count: 0 });
        },
        prepareAlbum: (cancelled, interval, shuffle) => {
          prepareAlbumCalls.push({ interval, shuffle });
          return Promise.resolve({
            mediaUrl:
              'http://127.0.0.1:41234/' + 'a'.repeat(32) + '/gallery.json',
            mode: 'photo',
            dispose: () => Promise.resolve()
          });
        }
      };
      window.receiverEvents = [];
      window.queuedEnvelopes = [{ mock: 1 }, { mock: 2 }];
      window.receiverState = 'waiting';
      window.ThemeReceiver = {
        start: (signal, kind, opts) => {
          receiverEvents.push({ op: 'start', kind, opts });
          receiverState = queuedEnvelopes.length ? 'received' : 'waiting';
          return Promise.resolve({
            sessionId: 'multi1',
            pin: '654321',
            addresses: ['192.168.1.50'],
            expiresAt: Date.now() + 600000,
            multi: !!(opts && opts.multi)
          });
        },
        status: () =>
          Promise.resolve(
            receiverState === 'received'
              ? { state: 'received', size: 128 }
              : { state: 'waiting', size: 0 }
          ),
        read: () => {
          receiverEvents.push({ op: 'read' });
          return Promise.resolve(queuedEnvelopes.shift() || {});
        },
        next: () => {
          receiverEvents.push({ op: 'next' });
          receiverState = queuedEnvelopes.length ? 'received' : 'waiting';
          return Promise.resolve({ state: 'waiting', size: 0 });
        },
        stop: () => {
          receiverEvents.push({ op: 'stop' });
          return Promise.resolve();
        }
      };
      window.HomeI18n = {
        t: (text) => text,
        add: () => {},
        ready: (cb) => cb(),
        language: () => 'en',
        formatTime: () => '12:00',
        formatDate: () => 'Monday',
        clockFormat: () => 'auto',
        clockPresentation: () => ({ locale: 'en', hour12: false })
      };
      window.PalmServiceBridge = function () {
        this.cancel = () => {};
        this.call = (uri, raw) => {
          const method = uri.split('/').pop();
          const payload = JSON.parse(raw);
          calls.push({ method, payload });
          if (method === 'screensaverConfigure') backend = payload;
          const reply = {
            returnValue: true,
            available: true,
            state: backend,
            started:
              method === 'screensaverPreview' ||
              method === 'screensaverEligible'
                ? true
                : undefined
          };
          setTimeout(() => {
            if (this.onservicecallback)
              this.onservicecallback(JSON.stringify(reply));
          }, 0);
        };
      };
      window.URL.revokeObjectURL = () => {};
    });

    for (const file of [
      'screensaver/settings.js',
      'launcher/wallpaper-locales.js',
      'launcher/wallpaper-panel.js',
      'launcher/screensaver-idle.js',
      'launcher/screensaver-settings.js'
    ])
      await page.addScriptTag({ path: path.join(root, file) });

    await page.evaluate(() => {
      const panel = document.getElementById('renewalPanel');
      const card = panel.querySelector('.renewal-card');
      const groups = [];
      HomeScreensaver.mountSettings(panel, card, groups);
      card.appendChild(groups[0].elements[0]);
      HomeScreensaver.start();
      HomeScreensaver.activate(true);
    });
    await page.clock.runFor(100);

    // 1. Saved media shows Photo shuffle card with count
    const albumCardVisible = await page.evaluate(() => {
      const card = document.getElementById('screensaverPersonal-album');
      return !!card && !card.hidden && card.textContent.includes('2');
    });
    assert.equal(albumCardVisible, true, 'Photo shuffle card shows count 2');

    // 2. Selecting Photo shuffle configures personal-album
    await page.evaluate(() =>
      document.getElementById('screensaverPersonal-album').click()
    );
    await page.clock.runFor(50);
    assert.equal(await page.evaluate(() => backend.assetId), 'personal-album');

    // 3. Interval preset (1 min) & Shuffle switch update config
    await page.evaluate(() =>
      document.getElementById('screensaverSlideInterval-60000').click()
    );
    await page.clock.runFor(50);
    assert.equal(await page.evaluate(() => backend.slideIntervalMs), 60000);

    await page.evaluate(() =>
      document.getElementById('screensaverShuffle').click()
    );
    await page.clock.runFor(50);
    assert.equal(await page.evaluate(() => backend.shuffle), false);

    // 4. Preview invokes prepareAlbum and passes gallery.json mediaUrl to RPC
    await page.evaluate(() =>
      document.getElementById('screensaverPreview').click()
    );
    await page.clock.runFor(50);
    const previewCall = await page.evaluate(() =>
      calls.find((c) => c.method === 'screensaverPreview')
    );
    assert.ok(previewCall, 'screensaverPreview RPC called');
    assert.match(previewCall.payload.mediaUrl, /\/gallery\.json$/);
    const prepArgs = await page.evaluate(() => prepareAlbumCalls[0]);
    assert.deepEqual(prepArgs, { interval: 60000, shuffle: false });

    // Restore focus so settings become interactive again
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(50);

    // 5. Add photos starts multi:true receiver, receives 2 photos calling next() after each,
    // updates receiver.expiresAt from next(), does not decode Manage Album thumbnails while collapsed, and Done stops cleanly
    const manageInitiallyCollapsed = await page.evaluate(() => {
      const box = document.getElementById('screensaverAlbumManage');
      const toggle = document.getElementById('screensaverAlbumManageToggle');
      return !!toggle && !!box && box.hidden === true;
    });
    assert.equal(
      manageInitiallyCollapsed,
      true,
      'Manage album starts collapsed to prevent eager 4K decodes'
    );
    await page.evaluate(() =>
      document.getElementById('screensaverImport-album').click()
    );
    await page.clock.runFor(1500);
    const multiStatus = await page.evaluate(() => ({
      events: receiverEvents,
      count: albumItems.length,
      counterText: document.getElementById('screensaverReceiverCount')
        .textContent,
      listChildren: document.getElementById('screensaverAlbumList').children
        .length
    }));
    assert.equal(multiStatus.events[0].op, 'start');
    assert.equal(multiStatus.events[0].opts.multi, true);
    assert.equal(
      multiStatus.events.filter((e) => e.op === 'next').length,
      2,
      'ThemeReceiver.next called after each received photo'
    );
    assert.equal(multiStatus.count, 4);
    assert.ok(multiStatus.counterText.includes('2'));
    assert.equal(
      multiStatus.listChildren,
      0,
      'Manage album does not decode thumbnails while collapsed'
    );

    await page.evaluate(() =>
      document.getElementById('screensaverReceiverDone').click()
    );
    await page.clock.runFor(50);
    assert.ok(
      await page.evaluate(() => receiverEvents.some((e) => e.op === 'stop')),
      'Done stops multi receiver'
    );

    // 6. Expanding Manage album populates list; individual delete + clear all work cleanly
    await page.evaluate(() =>
      document.getElementById('screensaverAlbumManageToggle').click()
    );
    await page.clock.runFor(50);
    await page.evaluate(() => {
      const btn = document.querySelector('#screensaverAlbumList button');
      if (btn) btn.click();
    });
    await page.clock.runFor(50);
    assert.equal(await page.evaluate(() => albumItems.length), 3);

    await page.evaluate(() =>
      document.getElementById('screensaverAlbumClear').click()
    );
    await page.clock.runFor(50);
    assert.equal(await page.evaluate(() => albumItems.length), 0);
    assert.equal(
      await page.evaluate(
        () => document.getElementById('screensaverPersonal-album').hidden
      ),
      true
    );
    assert.equal(
      await page.evaluate(() => backend.mode),
      'ambient',
      'clearing active album falls back to ambient'
    );

    // 7. Inline iframe fallback forwards cacheUrl and slideIntervalMs
    await page.evaluate(() => {
      albumItems = [
        {
          id: '9'.repeat(64),
          width: 1920,
          height: 1080,
          size: 800,
          mediaType: 'image/jpeg'
        }
      ];
      document.dispatchEvent(new CustomEvent('home-screensaver-media-change'));
      backend = {
        enabled: true,
        scope: 'cytv',
        mode: 'photo',
        assetId: 'personal-album',
        idleTimeoutMs: 60000,
        clockOverlay: true,
        quality: 'auto',
        slideIntervalMs: 300000,
        shuffle: true
      };
      window.inlinePosted = null;
      window.PalmServiceBridge = function () {
        this.cancel = () => {};
        this.call = (uri, raw) => {
          const reply = {
            returnValue: true,
            available: false,
            reason: 'popup-unavailable',
            state: backend
          };
          setTimeout(() => {
            if (this.onservicecallback)
              this.onservicecallback(JSON.stringify(reply));
          }, 0);
        };
      };
      HomeScreensaver.activate(true);
    });
    await page.clock.runFor(100);
    await page.evaluate(() => {
      const origAppend = document.body.appendChild.bind(document.body);
      document.body.appendChild = (node) => {
        const res = origAppend(node);
        if (node.tagName === 'IFRAME') {
          Object.defineProperty(node, 'contentWindow', {
            value: {
              postMessage: (msg) => {
                window.inlinePosted = msg;
              }
            }
          });
          if (node.onload) node.onload();
        }
        return res;
      };
      document.getElementById('screensaverPreview').click();
    });
    await page.clock.runFor(100);
    const inlineMsg = await page.evaluate(() => window.inlinePosted);
    assert.ok(inlineMsg && inlineMsg.type === 'cytv-screensaver-start');
    assert.match(inlineMsg.content.cacheUrl, /\/gallery\.json$/);
    assert.equal(inlineMsg.content.slideIntervalMs, 300000);

    assert.deepEqual(errors, []);
    console.log('PASS screensaver album settings UI');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
