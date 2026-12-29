'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const vm = require('node:vm');
const acorn = require('acorn');
const core = require('../../theme-receiver/core');
const register = require('../../theme-receiver/register');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
  'base64'
);

function makeEnvelope(source = 'cytv') {
  return {
    schemaVersion: 1,
    kind: 'wallpaper',
    source,
    mediaKind: 'photo',
    image: {
      mediaType: 'image/png',
      width: 1,
      height: 1,
      size: png.length,
      sha256: crypto.createHash('sha256').update(png).digest('hex'),
      data: png.toString('base64')
    },
    variants: []
  };
}

function request(s, reqPath, method = 'GET', body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: s.port,
        path: reqPath,
        method,
        headers: Object.assign(
          {
            Host: '127.0.0.1:' + s.port,
            'X-CYTV-PIN': s.pin,
            'Content-Type': 'application/json'
          },
          headers
        )
      },
      (res) => {
        const chunks = [];
        res.on('data', (x) => chunks.push(x));
        res.on('end', () =>
          resolve({
            code: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers
          })
        );
      }
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

(async () => {
  const r = core.create({ port: 0, ttlMs: 120000 });
  const s = await r.start({ kind: 'wallpaper', multi: true });
  try {
    assert.equal(s.multi, true);
    let caps = await request(s, '/v1/wallpaper-capabilities');
    assert.equal(caps.code, 200);
    assert.equal(JSON.parse(caps.body).multi, true);
    assert.equal(JSON.parse(caps.body).ready, true);

    // First upload succeeds and keeps listener open.
    let res = await request(s, '/v1/wallpaper', 'POST', makeEnvelope());
    assert.equal(res.code, 202);
    caps = await request(s, '/v1/wallpaper-capabilities');
    assert.equal(caps.code, 200);
    assert.equal(JSON.parse(caps.body).ready, false);

    // Second upload before TV resets state returns 409 Conflict.
    res = await request(s, '/v1/wallpaper', 'POST', makeEnvelope());
    assert.equal(res.code, 409);

    // Read first photo, then advance via status(id, { next: true }).
    const part = r.read(s.sessionId, 0);
    assert.equal(part.done, true);
    const reset = r.status(s.sessionId, { next: true });
    assert.equal(reset.state, 'waiting');
    assert.equal(reset.size, 0);

    // Second upload now succeeds with the same PIN.
    res = await request(s, '/v1/wallpaper', 'POST', makeEnvelope());
    assert.equal(res.code, 202);
    assert.equal(r.status(s.sessionId).state, 'received');

    // Review Focus #4: stopping mid-batch closes listener cleanly.
    await r.stop(s.sessionId);
    await assert.rejects(request(s, '/v1/wallpaper', 'POST', makeEnvelope()));

    // Non-multi session still closes listener after 1st POST and rejects next.
    const single = await r.start({ kind: 'wallpaper' });
    caps = await request(single, '/v1/wallpaper-capabilities');
    assert.equal(JSON.parse(caps.body).multi, false);
    assert.equal(
      (await request(single, '/v1/wallpaper', 'POST', makeEnvelope())).code,
      202
    );
    assert.throws(
      () => r.status(single.sessionId, { next: true }),
      /invalid-request/
    );
    await r.stop(single.sessionId);

    // Test register.js + launcher/theme-receiver.js multiplexed next() path.
    const handlers = {};
    const service = {
      register(name, fn) {
        handlers[name] = fn;
      }
    };
    register(service, {
      appId: 'com.gathin.tvhome',
      port: 0,
      hold: () => () => {}
    });
    function callLs2(method, payload) {
      return new Promise((resolve) =>
        handlers[method]({
          payload,
          ls2Message: { applicationID: () => 'com.gathin.tvhome 1' },
          respond: resolve
        })
      );
    }
    const ctx = {
      ThemePolicy: { limits: { envelopeBytes: 33 * 1024 * 1024 } },
      ThemeData: { decode: (b) => Buffer.from(b).toString('utf8') },
      document: { querySelector: () => false },
      setTimeout,
      clearTimeout,
      Promise,
      Date,
      Number,
      Uint8Array,
      atob
    };
    let realPort = 0;
    ctx.PalmServiceBridge = function () {
      this.cancel = () => {};
      this.call = (uri, body) => {
        const method = uri.split('/').pop();
        callLs2(method, JSON.parse(body)).then((reply) => {
          if (method === 'themeReceiverStart' && reply.returnValue) {
            realPort = reply.port;
            reply = {
              ...reply,
              port: 8879,
              addresses: reply.addresses.length
                ? reply.addresses
                : ['192.168.1.50']
            };
          }
          if (this.onservicecallback)
            this.onservicecallback(JSON.stringify(reply));
        });
      };
    };
    vm.runInNewContext(
      fs.readFileSync('launcher/theme-receiver.js', 'utf8'),
      ctx
    );
    const ls = await ctx.ThemeReceiver.start(null, 'wallpaper', {
      multi: true
    });
    assert.equal(ls.multi, true);
    assert.equal(
      (
        await request(
          { ...ls, port: realPort },
          '/v1/wallpaper',
          'POST',
          makeEnvelope()
        )
      ).code,
      202
    );
    const st = await ctx.ThemeReceiver.status(ls.sessionId);
    assert.equal(st.state, 'received');
    const env = await ctx.ThemeReceiver.read(ls.sessionId, st.size);
    assert.equal(env.kind, 'wallpaper');
    const nxt = await ctx.ThemeReceiver.next(ls.sessionId);
    assert.equal(nxt.state, 'waiting');
    await ctx.ThemeReceiver.stop(ls.sessionId);

    for (const file of ['core', 'register'])
      acorn.parse(fs.readFileSync('theme-receiver/' + file + '.js', 'utf8'), {
        ecmaVersion: 5
      });
    console.log('PASS single-PIN multi-photo receiver');
  } finally {
    await r.stop(s.sessionId).catch(() => {});
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
