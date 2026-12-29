'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const launcherDir = path.join(root, 'launcher');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2'
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const clean = (req.url || '/').split('?')[0];
      const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
      if (rel === 'apps.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8'
        });
        res.end(
          'window.TV_APPS={apps:[{id:"a",title:"Alpha",icon:""}],inputs:[]};'
        );
        return;
      }
      const full = path.resolve(launcherDir, rel);
      if (
        !full.startsWith(launcherDir) ||
        !fs.existsSync(full) ||
        fs.statSync(full).isDirectory()
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      const ext = path.extname(full);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream'
      });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function overlaps(a, b) {
  return !(
    a.right <= b.left + 1 ||
    a.left >= b.right - 1 ||
    a.bottom <= b.top + 1 ||
    a.top >= b.bottom - 1
  );
}

(async () => {
  const server = await startServer();
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.BROWSER_CHANNEL || 'chrome'
  });
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/index.html';
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 }
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(300);

    // 1. Verify #familyBadge default text & non-overlapping visibility across all 5 layouts
    for (const layout of [
      'dock-grid',
      'icon-grid',
      'side-grid',
      'channel-list',
      'scenic-grid'
    ]) {
      const info = await page.evaluate((preset) => {
        const surface = document.getElementById('homeSurface');
        surface.setAttribute('data-layout', preset);
        const badge = document.getElementById('familyBadge');
        const clock = document.getElementById('clock');
        const topButtons = document.getElementById('topButtons');
        if (!badge) return { missing: true };
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height
          };
        };
        return {
          missing: false,
          text: badge.textContent.trim(),
          hidden: badge.hidden,
          display: getComputedStyle(badge).display,
          badgeRect: rect(badge),
          clockRect: rect(clock),
          buttonsRect: rect(topButtons)
        };
      }, layout);
      assert.equal(info.missing, false, '#familyBadge exists in ' + layout);
      assert.equal(info.text, 'Ba-mẹ-Bee-Leo', 'default text in ' + layout);
      assert.equal(info.hidden, false, 'not hidden in ' + layout);
      assert.ok(
        info.badgeRect.width > 20 && info.badgeRect.height > 10,
        'non-zero bounding box in ' + layout
      );
      assert.equal(
        overlaps(info.badgeRect, info.clockRect),
        false,
        'no overlap with #clock in ' + layout
      );
      assert.equal(
        overlaps(info.badgeRect, info.buttonsRect),
        false,
        'no overlap with #topButtons in ' + layout
      );
    }

    // 2. Open Settings -> Appearance and verify controls
    await page.locator('#btnSettings').click();
    await page.waitForTimeout(150);
    await page.locator('[data-category="appearance"]').click();
    await page.waitForTimeout(100);
    const toggle = page.locator('#homeFamilyLabelToggle');
    const input = page.locator('#homeFamilyLabelInput');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await input.inputValue(), 'Ba-mẹ-Bee-Leo');

    // 3. Verify ArrowLeft/ArrowRight/Enter do not hijack focus or preventDefault on #homeFamilyLabelInput
    await input.focus();
    const keyResult = await page.evaluate(() => {
      const el = document.getElementById('homeFamilyLabelInput');
      const results = [];
      for (const code of [37, 39, 13]) {
        const evt = new KeyboardEvent('keydown', {
          keyCode: code,
          which: code,
          bubbles: true,
          cancelable: true
        });
        el.dispatchEvent(evt);
        results.push({
          code,
          defaultPrevented: evt.defaultPrevented,
          activeId: document.activeElement && document.activeElement.id
        });
      }
      return results;
    });
    for (const r of keyResult) {
      assert.equal(
        r.defaultPrevented,
        false,
        'key ' +
          r.code +
          ' must not be preventDefaulted on #homeFamilyLabelInput'
      );
      assert.equal(
        r.activeId,
        'homeFamilyLabelInput',
        'key ' + r.code + ' must keep focus in #homeFamilyLabelInput'
      );
    }

    // 4. Edit text live and verify persistence across reload
    await input.fill('Gia đình nhỏ');
    await page.waitForTimeout(100);
    assert.equal(
      await page.locator('#familyBadge').textContent(),
      'Gia đình nhỏ'
    );
    const saved = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('tvhome.familyLabel.v1'))
    );
    assert.deepEqual(saved, { enabled: true, text: 'Gia đình nhỏ' });

    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(200);
    assert.equal(
      await page.locator('#familyBadge').textContent(),
      'Gia đình nhỏ'
    );

    // 4. Toggle off hides badge and persists; toggle back on restores it
    await page.locator('#btnSettings').click();
    await page.waitForTimeout(150);
    await page.locator('[data-category="appearance"]').click();
    await page.waitForTimeout(100);
    await page.locator('#homeFamilyLabelToggle').click();
    await page.waitForTimeout(100);
    assert.equal(
      await page.locator('#homeFamilyLabelToggle').getAttribute('aria-checked'),
      'false'
    );
    assert.equal(
      await page.evaluate(() => document.getElementById('familyBadge').hidden),
      true
    );
    assert.equal(
      await page.evaluate(
        () => JSON.parse(localStorage.getItem('tvhome.familyLabel.v1')).enabled
      ),
      false
    );

    await page.locator('#homeFamilyLabelToggle').click();
    await page.waitForTimeout(100);
    assert.equal(
      await page.evaluate(() => document.getElementById('familyBadge').hidden),
      false
    );

    // 5. HomeBrowserProfile.capture() remains valid with tvhome.familyLabel.v1
    const captured = await page.evaluate(async () => {
      if (!window.HomeBrowserProfile || !window.HomeBrowserProfile.capture)
        return { skipped: true };
      const data = await window.HomeBrowserProfile.capture();
      return {
        skipped: false,
        schema: data.schema,
        hasKey: Object.prototype.hasOwnProperty.call(
          data.local || {},
          'tvhome.familyLabel.v1'
        )
      };
    });
    if (!captured.skipped) {
      assert.equal(captured.schema, 1);
    }

    assert.deepEqual(errors, []);
    console.log('PASS Home family label UI');
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
