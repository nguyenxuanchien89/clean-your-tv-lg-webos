'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const cache = require('../../theme-receiver/wallpaper-cache');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64'
);
const baseJpeg = fs.readFileSync(
  path.resolve(__dirname, '../../themes/ribbon/assets/preview.jpg')
);

function makeJpeg(seed) {
  // Valid JPEG header + distinct trailing bytes for unique sha256 per slot.
  return Buffer.concat([baseJpeg, Buffer.from('CYTV' + seed)]);
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function get(url, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (b) => chunks.push(b));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks)
        })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

async function uploadSlot(c, sessionId, seq, bytes, mediaType) {
  await c.start({
    sessionId,
    gallerySlot: {
      seq,
      mediaType,
      size: bytes.length,
      sha256: sha256(bytes)
    }
  });
  for (let offset = 0; offset < bytes.length; offset += 49152) {
    c.write({
      sessionId,
      quality: 'slot-' + seq,
      offset,
      data: bytes.subarray(offset, offset + 49152).toString('base64')
    });
  }
  return c.commit({ sessionId, seq });
}

(async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'screensaver-gallery-cache-')
  );
  const c = cache.create({ directory });
  let sessionId = null;
  try {
    const opened = await c.start({ gallery: true, slideIntervalMs: 30000 });
    sessionId = opened.sessionId;
    assert.match(
      opened.galleryUrl,
      /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/gallery\.json$/
    );

    let res = await get(opened.galleryUrl);
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(res.body.toString('utf8')), {
      version: 1,
      slideIntervalMs: 30000,
      items: []
    });

    // Reject wrong seq and forged magic bytes without poisoning session.
    await assert.rejects(
      c.start({
        sessionId,
        gallerySlot: {
          seq: 2,
          mediaType: 'image/png',
          size: png.length,
          sha256: sha256(png)
        }
      })
    );
    const bad = Buffer.from('<svg>not-jpeg</svg>');
    await c.start({
      sessionId,
      gallerySlot: {
        seq: 0,
        mediaType: 'image/jpeg',
        size: bad.length,
        sha256: sha256(bad)
      }
    });
    c.write({
      sessionId,
      quality: 'slot-0',
      offset: 0,
      data: bad.toString('base64')
    });
    await assert.rejects(c.commit({ sessionId, seq: 0 }), /invalid photo/);
    assert.equal(
      fs.existsSync(path.join(directory, sessionId, 'slot-0.jpg')),
      false,
      'failed slot commit removes its temp file'
    );

    // Upload slots 0 and 1, then pin slot 1 by fetching it (lastServedSeq = 1).
    const slot0 = makeJpeg(0);
    const r0 = await uploadSlot(c, sessionId, 0, slot0, 'image/jpeg');
    assert.equal(r0.handles.gallery, opened.galleryUrl);
    assert.equal(r0.count, 1);

    const r1 = await uploadSlot(c, sessionId, 1, png, 'image/png');
    assert.equal(r1.count, 2);

    res = await get(opened.galleryUrl);
    const manifest1 = JSON.parse(res.body.toString('utf8'));
    assert.equal(manifest1.items.length, 2);
    assert.equal(manifest1.items[0].seq, 0);
    assert.equal(manifest1.items[1].seq, 1);

    const img1 = await get(manifest1.items[1].url);
    assert.equal(img1.status, 200);
    assert.equal(img1.headers['content-type'], 'image/png');
    assert.deepEqual(img1.body, png);

    const ka = c.keepAlive({ sessionId });
    assert.equal(ka.lastServedSeq, 1);
    assert.equal(ka.nextSeq, 2);
    assert.equal(ka.count, 2);

    // Review Focus #1: upload slots 2..6 while lastServedSeq stays pinned at 1.
    // Max 5 files on disk; slot 1 (lastServedSeq) and newest slot 6 MUST NOT be evicted.
    for (let seq = 2; seq <= 6; seq++) {
      await uploadSlot(c, sessionId, seq, makeJpeg(seq), 'image/jpeg');
    }
    res = await get(opened.galleryUrl);
    const manifest6 = JSON.parse(res.body.toString('utf8'));
    const seqs = manifest6.items.map((item) => item.seq);
    assert.ok(seqs.length <= 5, 'bounded to max 5 slots in cache');
    assert.ok(seqs.includes(1), 'lastServedSeq slot 1 must never be evicted');
    assert.ok(seqs.includes(6), 'newest committed slot 6 must be present');
    const filesOnDisk = fs.readdirSync(path.join(directory, sessionId));
    assert.equal(filesOnDisk.length, seqs.length);
    assert.equal(
      (await get(manifest1.items[0].url)).status,
      404,
      'evicted slot 0 returns 404'
    );
    assert.equal(
      (await get(manifest1.items[1].url)).status,
      200,
      'pinned slot 1 still serves 200'
    );

    // Abandoned pendingSlot from a failed/interrupted write recovers cleanly on retry for same seq
    const retryBuf = makeJpeg(7);
    await c.start({
      sessionId,
      gallerySlot: {
        seq: 7,
        mediaType: 'image/jpeg',
        size: retryBuf.length,
        sha256: sha256(retryBuf)
      }
    });
    c.write({
      sessionId,
      quality: 'slot-7',
      offset: 0,
      data: retryBuf.slice(0, 6).toString('base64')
    });
    const r7 = await uploadSlot(c, sessionId, 7, retryBuf, 'image/jpeg');
    assert.ok(r7.count >= 1 && r7.count <= 5);
    assert.equal(c.keepAlive({ sessionId }).nextSeq, 8);

    // Reject foreign origin, wrong token, and non-GET/HEAD methods.
    assert.equal(
      (await get(opened.galleryUrl, 'GET', { Origin: 'https://evil.test' }))
        .status,
      403
    );
    assert.equal((await get(opened.galleryUrl, 'POST')).status, 403);
    assert.equal(
      (
        await get(
          opened.galleryUrl.replace('/gallery.json', '/../gallery.json')
        )
      ).status,
      404
    );

    c.stop({ sessionId });
    sessionId = null;
    assert.equal(
      fs.readdirSync(directory).length,
      0,
      'gallery stop removes all slot files and session directory'
    );
    console.log('PASS rolling loopback gallery cache');
  } finally {
    if (sessionId) c.stop({ sessionId });
    fs.rmSync(directory, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
