'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '../screensaver');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64'
);

(async () => {
  const token = 'a'.repeat(32);
  let items = [];
  let failManifest = false;
  let failSlot2 = false;
  let headCount = 0;
  let manifestFetches = 0;
  let slotFetches = {};
  let content = null;
  const server = http.createServer((req, res) => {
    if (req.url === '/' + token + '/gallery.json') {
      if (req.method === 'HEAD') {
        headCount++;
        return res.writeHead(200, { 'Cache-Control': 'no-store' }).end();
      }
      manifestFetches++;
      if (failManifest) return res.writeHead(500).end();
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
      });
      return res.end(
        JSON.stringify({ version: 1, slideIntervalMs: 10000, items })
      );
    }
    const slotMatch = new RegExp('^/' + token + '/slot-(\\d+)\\.png$').exec(
      req.url
    );
    if (slotMatch) {
      const seq = Number(slotMatch[1]);
      slotFetches[seq] = (slotFetches[seq] || 0) + 1;
      if (seq === 2 && failSlot2) return res.writeHead(500).end();
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store'
      });
      return res.end(png);
    }
    if (req.url === '/screensaver') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ close: false, content }));
      });
      return;
    }
    const file = path.join(
      root,
      req.url === '/' ? 'index.html' : req.url.slice(1)
    );
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file))
      return res.writeHead(404).end();
    res.setHeader(
      'Content-Type',
      {
        '.html': 'text/html',
        '.js': 'application/javascript',
        '.css': 'text/css'
      }[path.extname(file)] || 'application/octet-stream'
    );
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const galleryUrl = origin + '/' + token + '/gallery.json';
  const endpoint = origin + '/screensaver';
  const slotUrl = (n) => origin + '/' + token + '/slot-' + n + '.png';

  const browser = await chromium.launch({
    headless: true,
    channel: process.env.BROWSER_CHANNEL || 'chrome'
  });
  try {
    const errors = [];

    // 1. Multi-photo slideshow crossfade + transient failure resilience + HEAD keepalive
    items = [
      { seq: 0, url: slotUrl(0) },
      { seq: 1, url: slotUrl(1) }
    ];
    content = {
      mode: 'photo',
      cacheUrl: galleryUrl,
      slideIntervalMs: 10000,
      clockOverlay: true
    };
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.clock.install();
    await page.addInitScript(
      (launch) => {
        window.PalmSystem = {
          launchParams: JSON.stringify(launch),
          activate() {}
        };
        window.closeCount = 0;
        window.close = () => {
          window.closeCount += 1;
        };
      },
      { sessionId: 'c'.repeat(48), generation: 1, endpoint }
    );
    await page.goto(origin);
    await page.waitForFunction(
      () => {
        const a = document.getElementById('photo');
        return a && !a.hidden && a.classList.contains('photo-visible');
      },
      null,
      { timeout: 4000 }
    );
    const firstSrc = await page.evaluate(
      () => document.getElementById('photo').src
    );
    assert.equal(firstSrc, slotUrl(0));

    // Advance 10s -> crossfades to slot 1 on #photoB, then clears #photo src after transition
    await page.clock.runFor(10050);
    await page.waitForFunction(
      () => {
        const b = document.getElementById('photoB');
        return b && !b.hidden && b.classList.contains('photo-visible');
      },
      null,
      { timeout: 4000 }
    );
    assert.equal(
      await page.evaluate(() => document.getElementById('photoB').src),
      slotUrl(1)
    );
    await page.clock.runFor(1200);
    assert.equal(
      await page.evaluate(() =>
        document.getElementById('photo').hasAttribute('src')
      ),
      false,
      'previous layer src is cleared after crossfade to free TV texture memory'
    );

    // Review Focus #3: transient manifest error keeps current photo visible (no ambient fallback)
    failManifest = true;
    await page.clock.runFor(10050);
    assert.equal(
      await page.evaluate(() => document.getElementById('ambient').hidden),
      true,
      'transient gallery.json error must not fall back to ambient'
    );
    assert.equal(
      await page.evaluate(() =>
        document.getElementById('photoB').classList.contains('photo-visible')
      ),
      true
    );

    // Transient next-image load failure also keeps current photo visible
    failManifest = false;
    failSlot2 = true;
    items = [
      { seq: 1, url: slotUrl(1) },
      { seq: 2, url: slotUrl(2) }
    ];
    await page.clock.runFor(10050);
    assert.equal(
      await page.evaluate(() => document.getElementById('ambient').hidden),
      true,
      'transient next-photo decode error must keep current photo visible'
    );

    // Recover on next tick -> slot 2 loads and swaps back to #photo
    failSlot2 = false;
    await page.clock.runFor(10050);
    await page.waitForFunction(
      () => {
        const a = document.getElementById('photo');
        return a && !a.hidden && a.classList.contains('photo-visible');
      },
      null,
      { timeout: 4000 }
    );
    assert.equal(
      await page.evaluate(() => document.getElementById('photo').src),
      slotUrl(2)
    );
    assert.ok(headCount >= 1, 'HEAD keepalive runs against gallery.json');
    await page.close();

    // 2. Review Focus #2: 1-photo album stays steady without flickering/reloading across ticks
    slotFetches = {};
    items = [{ seq: 0, url: slotUrl(0) }];
    const p1 = await browser.newPage();
    p1.on('pageerror', (e) => errors.push(e.message));
    await p1.clock.install();
    await p1.addInitScript(
      (launch) => {
        window.PalmSystem = {
          launchParams: JSON.stringify(launch),
          activate() {}
        };
        window.close = () => {};
      },
      { sessionId: 'd'.repeat(48), generation: 1, endpoint }
    );
    await p1.goto(origin);
    await p1.waitForFunction(
      () => {
        const a = document.getElementById('photo');
        return a && !a.hidden && a.classList.contains('photo-visible');
      },
      null,
      { timeout: 4000 }
    );
    const fetchesAtStart = slotFetches[0] || 0;
    await p1.clock.runFor(21000);
    assert.equal(
      slotFetches[0],
      fetchesAtStart,
      '1-photo album does not reload/flicker the same image on slide ticks'
    );
    assert.equal(
      await p1.evaluate(() =>
        document.getElementById('photo').classList.contains('photo-visible')
      ),
      true
    );
    await p1.close();

    assert.deepEqual(errors, []);
    console.log('PASS screensaver gallery slideshow renderer');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
