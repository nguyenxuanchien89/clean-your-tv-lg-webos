'use strict';
var fs = require('fs'),
  path = require('path'),
  os = require('os'),
  crypto = require('crypto'),
  http = require('http');
function error(message) {
  return new Error('Wallpaper cache ' + message);
}
// df is supported on legacy TV Node runtimes; statfs is not.
exports.space = function (required, directory) {
  return new Promise(function (resolve) {
    require('child_process').execFile(
      'df',
      ['-Pk', directory || os.tmpdir()],
      {
        timeout: 3000,
        maxBuffer: 65536,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }
      },
      function (error, stdout) {
        var lines = String(stdout || '')
            .trim()
            .split(/\n/),
          fields = lines[lines.length - 1].trim().split(/\s+/),
          available = null;
        if (!error && fields.length === 6 && /^[0-9]{1,12}$/.test(fields[3]))
          available = Number(fields[3]) * 1024;
        resolve({
          required: required,
          available: available,
          shortfall:
            available === null ? null : Math.max(0, required - available)
        });
      }
    );
  });
};
exports.create = function (options) {
  options = options || {};
  var sessions = {},
    starting = 0,
    reserved = 0,
    ttl = options.ttlMs || 90000,
    base =
      options.directory ||
      path.join(
        os.tmpdir(),
        'cytv-wallpaper-' +
          crypto
            .createHash('sha256')
            .update(options.appId || 'home')
            .digest('hex')
            .slice(0, 16)
      );
  function remove(s) {
    if (!s || s.dead) return;
    s.dead = true;
    clearTimeout(s.timer);
    delete sessions[s.id];
    if (s.server)
      try {
        s.server.close();
      } catch (_) {}
    s.sockets.forEach(function (socket) {
      socket.destroy();
    });
    if (s.gallery) {
      s.items.forEach(function (item) {
        try {
          fs.unlinkSync(path.join(s.dir, item.filename));
        } catch (_) {}
      });
      if (s.pendingSlot) {
        try {
          fs.unlinkSync(path.join(s.dir, s.pendingSlot.filename));
        } catch (_) {}
        s.pendingSlot = null;
      }
    } else {
      Object.keys(s.files).forEach(function (q) {
        try {
          fs.unlinkSync(path.join(s.dir, s.files[q].filename));
        } catch (_) {}
      });
    }
    try {
      fs.rmdirSync(s.dir);
    } catch (_) {}
    if (s.release)
      try {
        s.release();
      } catch (_) {}
  }
  function touch(s) {
    try {
      var now = new Date();
      fs.utimesSync(s.dir, now, now);
    } catch (_) {}
    clearTimeout(s.timer);
    s.expires = Date.now() + ttl;
    s.timer = setTimeout(function () {
      remove(s);
    }, ttl);
  }
  function current(p) {
    var s = p && sessions[p.sessionId];
    if (!s || s.dead) throw error('unavailable');
    if (Date.now() >= s.expires) {
      remove(s);
      throw error('expired');
    }
    return s;
  }
  function ensureBaseAndCleanStale(totalObj) {
    try {
      fs.mkdirSync(base, 448);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    var stat = fs.lstatSync(base);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.mode & 63 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw error('unsafe directory');
    // Recover bounded private leftovers after an interrupted service process.
    fs.readdirSync(base).forEach(function (id) {
      if (!/^[a-f0-9]{48}$/.test(id) || sessions[id]) return;
      var dir = path.join(base, id),
        entry = fs.lstatSync(dir);
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw error('unsafe directory');
      var stale = Date.now() - entry.mtime.getTime() >= ttl;
      fs.readdirSync(dir).forEach(function (filename) {
        if (
          ['4k.mp4', '1080p.mp4', 'photo.jpg', 'photo.png'].indexOf(filename) <
            0 &&
          !/^slot-[0-9]{1,9}\.(?:jpg|png)$/.test(filename)
        )
          return;
        var name = path.join(dir, filename),
          file;
        try {
          file = fs.lstatSync(name);
        } catch (e) {
          if (e.code === 'ENOENT') return;
          throw e;
        }
        if (!file.isFile() || file.isSymbolicLink()) throw error('unsafe file');
        if (stale) fs.unlinkSync(name);
        else totalObj.total += file.size;
      });
      if (stale)
        try {
          fs.rmdirSync(dir);
        } catch (_) {}
    });
  }
  function totalSessionBytes() {
    var total = 0,
      pending = 0;
    Object.keys(sessions).forEach(function (id) {
      var session = sessions[id];
      total += session.size;
      if (session.gallery) {
        if (session.pendingSlot)
          pending += session.pendingSlot.size - session.pendingSlot.offset;
      } else {
        Object.keys(session.files).forEach(function (q) {
          pending += session.files[q].size - session.files[q].offset;
        });
      }
    });
    return { total: total, pending: pending };
  }
  function validPhotoSignature(bytes, mediaType) {
    return mediaType === 'image/png'
      ? bytes.slice(0, 8).toString('hex') === '89504e470d0a1a0a'
      : bytes.slice(0, 3).toString('hex') === 'ffd8ff';
  }
  function serveFile(req, res, s, f, filepath) {
    function end(code) {
      res.writeHead(code, {
        'Connection': 'close',
        'Cache-Control': 'no-store'
      });
      res.end();
    }
    var startPos = 0,
      last = f.size - 1,
      range = req.headers.range,
      status = 200;
    if (range) {
      var match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) return end(416);
      if (!match[1]) {
        var suffix = +match[2];
        if (!suffix || !isFinite(suffix)) return end(416);
        startPos = Math.max(0, f.size - suffix);
      } else {
        startPos = +match[1];
        if (match[2]) last = Math.min(last, +match[2]);
      }
      if (
        !isFinite(startPos) ||
        !isFinite(last) ||
        startPos > last ||
        startPos >= f.size
      )
        return end(416);
      status = 206;
    }
    var headers = {
      'Content-Type': f.mediaType,
      'Content-Length': last - startPos + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Connection': 'close',
      'Access-Control-Allow-Origin': 'null'
    };
    if (status === 206)
      headers['Content-Range'] =
        'bytes ' + startPos + '-' + last + '/' + f.size;
    touch(s);
    res.writeHead(status, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    var stream = fs.createReadStream(filepath, { start: startPos, end: last });
    stream.on('error', function () {
      res.destroy();
    });
    res.on('close', function () {
      stream.destroy();
    });
    stream.pipe(res);
  }
  function startGallery(p) {
    if (Object.keys(sessions).length + starting >= 2) throw error('busy');
    var interval = p.slideIntervalMs === undefined ? 30000 : p.slideIntervalMs;
    if (
      typeof interval !== 'number' ||
      !isFinite(interval) ||
      interval % 1 ||
      interval < 10000 ||
      interval > 900000
    )
      throw error('invalid slide interval');
    var active = totalSessionBytes();
    if (active.total + reserved > 33554432) throw error('busy');
    starting++;
    return exports
      .space(
        active.pending + reserved + 1048576,
        fs.existsSync(base) ? base : path.dirname(base)
      )
      .then(
        function (storage) {
          starting--;
          if (storage.shortfall > 0) {
            var full = error('storage full');
            full.code = 'wallpaper-cache-storage-full';
            full.storage = storage;
            throw full;
          }
          var totalObj = { total: active.total + reserved };
          ensureBaseAndCleanStale(totalObj);
          if (totalObj.total > 33554432) throw error('busy');
          var id = crypto.randomBytes(24).toString('hex'),
            token = crypto.randomBytes(16).toString('hex'),
            s = {
              id: id,
              gallery: true,
              token: token,
              maxSlots: 5,
              slideIntervalMs: interval,
              nextSeq: 0,
              lastServedSeq: -1,
              items: [],
              pendingSlot: null,
              size: 0,
              dir: path.join(base, id),
              sockets: [],
              dead: false,
              server: null,
              galleryUrl: '',
              release: null
            };
          fs.mkdirSync(s.dir, 448);
          return new Promise(function (resolve, reject) {
            s.server = http.createServer(function (req, res) {
              function end(code) {
                res.writeHead(code, {
                  'Connection': 'close',
                  'Cache-Control': 'no-store'
                });
                res.end();
              }
              if (
                s.dead ||
                req.socket.remoteAddress !== '127.0.0.1' ||
                (req.headers.origin && req.headers.origin !== 'null') ||
                ['GET', 'HEAD'].indexOf(req.method) < 0
              )
                return end(403);
              if (req.url === '/' + token + '/gallery.json') {
                var body = Buffer.from(
                  JSON.stringify({
                    version: 1,
                    slideIntervalMs: s.slideIntervalMs,
                    items: s.items.map(function (item) {
                      return { seq: item.seq, url: item.url };
                    })
                  }),
                  'utf8'
                );
                touch(s);
                res.writeHead(200, {
                  'Content-Type': 'application/json',
                  'Content-Length': body.length,
                  'Cache-Control': 'no-store',
                  'Connection': 'close',
                  'Access-Control-Allow-Origin': 'null'
                });
                if (req.method === 'HEAD') res.end();
                else res.end(body);
                return;
              }
              var matched = null;
              for (var i = 0; i < s.items.length; i++) {
                if (req.url === '/' + token + '/' + s.items[i].filename) {
                  matched = s.items[i];
                  break;
                }
              }
              if (!matched) return end(404);
              if (req.method === 'GET' && matched.seq > s.lastServedSeq)
                s.lastServedSeq = matched.seq;
              serveFile(
                req,
                res,
                s,
                matched,
                path.join(s.dir, matched.filename)
              );
            });
            s.server.on('connection', function (socket) {
              s.sockets.push(socket);
              socket.setTimeout(15000, function () {
                socket.destroy();
              });
              socket.on('close', function () {
                var idx = s.sockets.indexOf(socket);
                if (idx >= 0) s.sockets.splice(idx, 1);
              });
            });
            s.server.on('error', function (e) {
              remove(s);
              reject(e);
            });
            s.server.listen(0, '127.0.0.1', function () {
              if (s.dead) {
                s.server.close();
                reject(error('expired'));
                return;
              }
              if (typeof options.hold === 'function')
                s.release = options.hold();
              s.port = s.server.address().port;
              s.galleryUrl =
                'http://127.0.0.1:' + s.port + '/' + token + '/gallery.json';
              sessions[id] = s;
              touch(s);
              resolve({
                sessionId: id,
                galleryUrl: s.galleryUrl,
                storage: storage
              });
            });
          });
        },
        function (e) {
          starting--;
          throw e;
        }
      );
  }
  function prepareGallerySlot(p) {
    var s = current(p);
    if (!s.gallery || s.preparingSlot) throw error('busy');
    var slot = p.gallerySlot;
    if (
      !slot ||
      typeof slot !== 'object' ||
      slot.seq !== s.nextSeq ||
      ['image/jpeg', 'image/png'].indexOf(slot.mediaType) < 0 ||
      typeof slot.size !== 'number' ||
      !isFinite(slot.size) ||
      slot.size % 1 ||
      slot.size < 1 ||
      slot.size > 2097152 ||
      typeof slot.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(slot.sha256)
    )
      throw error('invalid variant');
    if (s.pendingSlot) {
      try {
        fs.unlinkSync(path.join(s.dir, s.pendingSlot.filename));
      } catch (_) {}
      s.pendingSlot = null;
    }
    // Evict oldest eligible slot so committed files stay <= maxSlots (5)
    // while never evicting lastServedSeq or the newest committed slot.
    while (s.items.length >= s.maxSlots) {
      var newestSeq = s.items[s.items.length - 1].seq;
      var victim = -1;
      for (var i = 0; i < s.items.length; i++) {
        if (
          s.items[i].seq !== s.lastServedSeq &&
          s.items[i].seq !== newestSeq
        ) {
          victim = i;
          break;
        }
      }
      if (victim < 0) break;
      var evicted = s.items.splice(victim, 1)[0];
      s.size = Math.max(0, s.size - evicted.size);
      try {
        fs.unlinkSync(path.join(s.dir, evicted.filename));
      } catch (_) {}
    }
    var active = totalSessionBytes();
    if (
      s.size + slot.size > 16777216 ||
      active.total + reserved + slot.size > 33554432
    )
      throw error('busy');
    reserved += slot.size;
    s.preparingSlot = true;
    return exports
      .space(
        active.pending + reserved + 1048576,
        fs.existsSync(base) ? base : path.dirname(base)
      )
      .then(
        function (storage) {
          reserved -= slot.size;
          s.preparingSlot = false;
          if (s.dead || sessions[s.id] !== s) throw error('expired');
          if (storage.shortfall > 0) {
            var full = error('storage full');
            full.code = 'wallpaper-cache-storage-full';
            full.storage = storage;
            throw full;
          }
          var filename =
            'slot-' +
            slot.seq +
            (slot.mediaType === 'image/png' ? '.png' : '.jpg');
          var fd = fs.openSync(path.join(s.dir, filename), 'wx', 384);
          fs.closeSync(fd);
          s.pendingSlot = {
            seq: slot.seq,
            size: slot.size,
            sha256: slot.sha256,
            offset: 0,
            mediaType: slot.mediaType,
            filename: filename
          };
          touch(s);
          return { sessionId: s.id, seq: slot.seq };
        },
        function (e) {
          reserved -= slot.size;
          s.preparingSlot = false;
          throw e;
        }
      );
  }
  function start(p) {
    return Promise.resolve().then(function () {
      if (p && p.gallery === true) return startGallery(p);
      if (p && p.gallerySlot) return prepareGallerySlot(p);
      if (Object.keys(sessions).length + starting >= 2) throw error('busy');
      if (
        !p ||
        !Array.isArray(p.variants) ||
        !p.variants.length ||
        p.variants.length > 2
      )
        throw error('invalid variants');
      var files = {},
        total = 0;
      p.variants.forEach(function (v) {
        if (
          !v ||
          ['4k', '1080p', 'photo'].indexOf(v.quality) < 0 ||
          files[v.quality] ||
          (v.quality === 'photo'
            ? ['image/jpeg', 'image/png'].indexOf(v.mediaType) < 0
            : v.mediaType !== undefined && v.mediaType !== 'video/mp4') ||
          typeof v.size !== 'number' ||
          !isFinite(v.size) ||
          v.size % 1 ||
          v.size < 1 ||
          v.size >
            (v.quality === 'photo'
              ? 2097152
              : v.quality === '4k'
                ? 12582912
                : 4194304) ||
          typeof v.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(v.sha256)
        )
          throw error('invalid variant');
        files[v.quality] = {
          size: v.size,
          sha256: v.sha256,
          offset: 0,
          mediaType: v.quality === 'photo' ? v.mediaType : 'video/mp4',
          filename:
            v.quality === 'photo'
              ? v.mediaType === 'image/jpeg'
                ? 'photo.jpg'
                : 'photo.png'
              : v.quality + '.mp4'
        };
        total += v.size;
      });
      if (total > 16777216) throw error('too large');
      var ownSize = total,
        active = totalSessionBytes(),
        needed = total + reserved + active.pending;
      total += reserved + active.total;
      if (total > 33554432) throw error('busy');
      starting++;
      reserved += ownSize;
      return exports
        .space(
          needed + 1048576,
          fs.existsSync(base) ? base : path.dirname(base)
        )
        .then(
          function (storage) {
            starting--;
            reserved -= ownSize;
            if (storage.shortfall > 0) {
              var full = error('storage full');
              full.code = 'wallpaper-cache-storage-full';
              full.storage = storage;
              throw full;
            }
            var totalObj = { total: total };
            ensureBaseAndCleanStale(totalObj);
            if (totalObj.total > 33554432) throw error('busy');

            var id = crypto.randomBytes(24).toString('hex'),
              s = {
                id: id,
                files: files,
                size: ownSize,
                dir: path.join(base, id),
                sockets: [],
                dead: false,
                server: null,
                release: null
              };
            fs.mkdirSync(s.dir, 448);
            try {
              Object.keys(files).forEach(function (q) {
                var fd = fs.openSync(
                  path.join(s.dir, files[q].filename),
                  'wx',
                  384
                );
                fs.closeSync(fd);
              });
              if (typeof options.hold === 'function')
                s.release = options.hold();
              sessions[id] = s;
              touch(s);
              return { sessionId: id, storage: storage };
            } catch (e) {
              remove(s);
              throw e;
            }
          },
          function (e) {
            starting--;
            reserved -= ownSize;
            throw e;
          }
        );
    });
  }
  function write(p) {
    var s = current(p),
      f = s.gallery
        ? s.pendingSlot && p.quality === 'slot-' + s.pendingSlot.seq
          ? s.pendingSlot
          : null
        : !s.server &&
          Object.prototype.hasOwnProperty.call(s.files, p.quality) &&
          s.files[p.quality];
    if (
      !f ||
      p.offset !== f.offset ||
      typeof p.data !== 'string' ||
      !p.data.length ||
      p.data.length > 65536 ||
      p.data.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/.test(p.data) ||
      /=[^=]|={3}/.test(p.data)
    )
      throw error('invalid chunk');
    var bytes = Buffer.from(p.data, 'base64');
    if (
      !bytes.length ||
      bytes.length > 49152 ||
      bytes.length > f.size - f.offset
    )
      throw error('invalid chunk');
    fs.appendFileSync(path.join(s.dir, f.filename), bytes);
    f.offset += bytes.length;
    touch(s);
    return { nextOffset: f.offset };
  }
  function commit(p) {
    return Promise.resolve().then(function () {
      var s = current(p);
      if (s.gallery) {
        var slot = s.pendingSlot;
        if (!slot || p.seq !== slot.seq) throw error('invalid slot');
        var filepath = path.join(s.dir, slot.filename);
        try {
          var slotBytes = fs.readFileSync(filepath);
          if (
            slot.offset !== slot.size ||
            crypto.createHash('sha256').update(slotBytes).digest('hex') !==
              slot.sha256
          )
            throw error('hash mismatch');
          if (!validPhotoSignature(slotBytes, slot.mediaType))
            throw error('invalid photo signature');
        } catch (e) {
          s.pendingSlot = null;
          try {
            fs.unlinkSync(filepath);
          } catch (_) {}
          throw e;
        }
        s.pendingSlot = null;
        s.size += slot.size;
        s.items.push({
          seq: slot.seq,
          size: slot.size,
          mediaType: slot.mediaType,
          filename: slot.filename,
          url:
            'http://127.0.0.1:' + s.port + '/' + s.token + '/' + slot.filename
        });
        s.nextSeq += 1;
        touch(s);
        return {
          handles: { gallery: s.galleryUrl },
          count: s.items.length,
          lastServedSeq: s.lastServedSeq
        };
      }
      if (s.server) throw error('already committed');
      try {
        Object.keys(s.files).forEach(function (q) {
          var f = s.files[q];
          var bytes = fs.readFileSync(path.join(s.dir, f.filename));
          if (
            f.offset !== f.size ||
            crypto.createHash('sha256').update(bytes).digest('hex') !== f.sha256
          )
            throw error('hash mismatch');
          // Check the declared photo container before publishing its MIME type.
          // Image decoding/dimension checks remain with the uploader/renderer.
          if (q === 'photo' && !validPhotoSignature(bytes, f.mediaType))
            throw error('invalid photo signature');
        });
      } catch (e) {
        remove(s);
        throw e;
      }
      return new Promise(function (resolve, reject) {
        var token = crypto.randomBytes(16).toString('hex');
        s.server = http.createServer(function (req, res) {
          function end(code) {
            res.writeHead(code, {
              'Connection': 'close',
              'Cache-Control': 'no-store'
            });
            res.end();
          }
          if (
            s.dead ||
            req.socket.remoteAddress !== '127.0.0.1' ||
            (req.headers.origin && req.headers.origin !== 'null') ||
            ['GET', 'HEAD'].indexOf(req.method) < 0
          )
            return end(403);
          var quality = Object.keys(s.files).filter(function (q) {
            return req.url === '/' + token + '/' + s.files[q].filename;
          })[0];
          if (!quality) return end(404);
          var f = s.files[quality];
          serveFile(req, res, s, f, path.join(s.dir, f.filename));
        });
        s.server.on('connection', function (socket) {
          s.sockets.push(socket);
          socket.setTimeout(15000, function () {
            socket.destroy();
          });
          socket.on('close', function () {
            var i = s.sockets.indexOf(socket);
            if (i >= 0) s.sockets.splice(i, 1);
          });
        });
        s.server.on('error', function (e) {
          remove(s);
          reject(e);
        });
        s.server.listen(0, '127.0.0.1', function () {
          if (s.dead) {
            s.server.close();
            reject(error('expired'));
            return;
          }
          var handles = {};
          Object.keys(s.files).forEach(function (q) {
            handles[q] =
              'http://127.0.0.1:' +
              s.server.address().port +
              '/' +
              token +
              '/' +
              s.files[q].filename;
          });
          touch(s);
          resolve({ handles: handles });
        });
      });
    });
  }
  return {
    start: start,
    write: write,
    commit: commit,
    keepAlive: function (p) {
      var s = current(p);
      touch(s);
      if (s.gallery)
        return {
          lastServedSeq: s.lastServedSeq,
          nextSeq: s.nextSeq,
          count: s.items.length
        };
      return {};
    },
    stop: function (p) {
      remove(sessions[p && p.sessionId]);
      return {};
    }
  };
};
