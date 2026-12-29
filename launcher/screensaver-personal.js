/* Screensaver leases borrow the shared personal media library; no second store. */
(function (root) {
  'use strict';
  var known = { photo: false, video: false };
  var albumTotal = 0;
  function mode(value) {
    if (value !== 'photo' && value !== 'video')
      throw Error('Invalid media mode');
    return value;
  }
  function state() {
    return { photo: known.photo, video: known.video };
  }
  function albumCount() {
    return albumTotal;
  }
  function emitChange() {
    root.document.dispatchEvent(
      new root.CustomEvent('home-screensaver-media-change')
    );
  }
  function start() {
    return Promise.resolve()
      .then(function () {
        return root.PersonalWallpaper.listMedia();
      })
      .then(function (value) {
        known = { photo: value.photo === true, video: value.video === true };
        if (!root.ScreensaverAlbum) {
          albumTotal = 0;
          return state();
        }
        return root.ScreensaverAlbum.count().then(
          function (n) {
            albumTotal = typeof n === 'number' && n > 0 ? n : 0;
            return state();
          },
          function () {
            albumTotal = 0;
            return state();
          }
        );
      });
  }
  function receive(kind, envelope, cancelled) {
    return Promise.resolve()
      .then(function () {
        return root.PersonalWallpaper.importMedia(
          mode(kind),
          envelope,
          cancelled
        );
      })
      .then(function () {
        return start();
      })
      .then(function (value) {
        emitChange();
        return value;
      });
  }
  function receiveAlbum(envelope, cancelled) {
    if (!root.ScreensaverAlbum)
      return Promise.reject(Error('Album storage unavailable'));
    return root.ScreensaverAlbum.importEnvelope(envelope, cancelled).then(
      function (result) {
        albumTotal = result.count;
        emitChange();
        return {
          id: result.id,
          count: result.count,
          duplicate: result.duplicate,
          state: state()
        };
      }
    );
  }
  function listAlbum() {
    if (!root.ScreensaverAlbum) return Promise.resolve([]);
    return root.ScreensaverAlbum.list().then(function (items) {
      albumTotal = items.length;
      return items;
    });
  }
  function previewAlbum(id) {
    if (!root.ScreensaverAlbum) return Promise.resolve(null);
    return root.ScreensaverAlbum.preview(id);
  }
  function removeAlbum(id) {
    if (!root.ScreensaverAlbum) return Promise.resolve({ count: 0 });
    return root.ScreensaverAlbum.remove(id).then(function (result) {
      albumTotal = result.count;
      emitChange();
      return result;
    });
  }
  function clearAlbum() {
    if (!root.ScreensaverAlbum) return Promise.resolve({ count: 0 });
    return root.ScreensaverAlbum.clear().then(function (result) {
      albumTotal = 0;
      emitChange();
      return result;
    });
  }
  function shuffleList(items, avoidFirst) {
    var list = items.slice();
    for (var i = list.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = list[i];
      list[i] = list[j];
      list[j] = tmp;
    }
    if (avoidFirst && list.length > 1 && list[0] === avoidFirst) {
      var swap = list[0];
      list[0] = list[1];
      list[1] = swap;
    }
    return list;
  }
  function prepareAlbum(cancelled, slideIntervalMs, shuffle) {
    if (
      !root.ScreensaverAlbum ||
      !root.WallpaperMediaCache ||
      typeof root.WallpaperMediaCache.prepareGallery !== 'function'
    )
      return Promise.reject(Error('Media unavailable'));
    var interval =
      typeof slideIntervalMs === 'number' && isFinite(slideIntervalMs)
        ? Math.max(10000, Math.min(900000, Math.round(slideIntervalMs)))
        : 30000;
    var doShuffle = shuffle !== false;
    var gallery = null,
      disposed = false,
      feedTimer = null,
      feeding = false,
      nextSeq = 0,
      lastServedSeq = -1,
      queue = [],
      queueIndex = 0,
      lastQueuedId = null,
      ids = [];
    function isStopped() {
      return disposed || (cancelled && cancelled());
    }
    function check() {
      if (isStopped()) throw Error('Cancelled');
    }
    function dispose() {
      if (disposed) return Promise.resolve();
      disposed = true;
      root.clearTimeout(feedTimer);
      feedTimer = null;
      return gallery ? Promise.resolve(gallery.dispose()) : Promise.resolve();
    }
    function nextId() {
      if (queueIndex >= queue.length) {
        queue = doShuffle ? shuffleList(ids, lastQueuedId) : ids.slice();
        queueIndex = 0;
      }
      var id = queue[queueIndex++];
      lastQueuedId = id;
      return id;
    }
    function uploadNextValid(maxAttempts) {
      var attempts = 0;
      function tryOne() {
        check();
        if (attempts >= maxAttempts) throw Error('Album photo unavailable');
        attempts++;
        var id = nextId();
        return root.ScreensaverAlbum.read(id)
          .then(function (photo) {
            check();
            return gallery.uploadSlot(
              nextSeq,
              {
                mediaType: photo.mediaType,
                size: photo.size,
                sha256: photo.sha256
              },
              photo.bytes,
              isStopped
            );
          })
          .then(
            function (res) {
              nextSeq++;
              if (res && typeof res.lastServedSeq === 'number')
                lastServedSeq = res.lastServedSeq;
              return res;
            },
            function (err) {
              if (isStopped()) throw err;
              return tryOne();
            }
          );
      }
      return tryOne();
    }
    function scheduleFeed(delay) {
      if (isStopped()) return;
      root.clearTimeout(feedTimer);
      feedTimer = root.setTimeout(runFeeder, delay);
    }
    function runFeeder() {
      if (isStopped() || feeding) return;
      feeding = true;
      Promise.resolve()
        .then(function () {
          check();
          return gallery.keepAlive();
        })
        .then(function (info) {
          check();
          if (info && typeof info.lastServedSeq === 'number')
            lastServedSeq = info.lastServedSeq;
          var staticSmall = ids.length <= 4;
          var targetSeq = staticSmall
            ? ids.length
            : Math.max(4, lastServedSeq + 4);
          var staticExhausted = false;
          function fill() {
            check();
            if (nextSeq >= targetSeq || (staticSmall && staticExhausted))
              return;
            var remaining = staticSmall ? ids.length - queueIndex : ids.length;
            if (staticSmall && remaining <= 0) {
              staticExhausted = true;
              return;
            }
            return uploadNextValid(remaining).then(fill, function () {
              if (staticSmall) staticExhausted = true;
            });
          }
          return fill();
        })
        .then(
          function () {
            feeding = false;
            if (!isStopped()) scheduleFeed(ids.length <= 4 ? 20000 : 2500);
          },
          function () {
            feeding = false;
            if (!isStopped()) scheduleFeed(2500);
          }
        );
    }
    return Promise.resolve()
      .then(function () {
        check();
        return root.ScreensaverAlbum.list();
      })
      .then(function (items) {
        check();
        if (!items || !items.length) throw Error('No saved album photos');
        ids = items.map(function (item) {
          return item.id;
        });
        queue = doShuffle ? shuffleList(ids, null) : ids.slice();
        return root.WallpaperMediaCache.prepareGallery(interval, isStopped);
      })
      .then(function (g) {
        gallery = g;
        check();
        return gallery.open(isStopped);
      })
      .then(function (opened) {
        check();
        var url = opened.galleryUrl;
        if (
          typeof url !== 'string' ||
          !/^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/[a-f0-9]{32}\/gallery\.json$/.test(
            url
          )
        )
          throw Error('Invalid media cache handle');
        var port = +url.split(':')[2].split('/')[0];
        if (port < 1 || port > 65535) throw Error('Invalid media cache port');
        return uploadNextValid(ids.length).then(function () {
          check();
          scheduleFeed(20);
          return {
            mediaUrl: url,
            mode: 'photo',
            dispose: dispose
          };
        });
      })
      .catch(function (error) {
        return dispose().then(function () {
          throw error;
        });
      });
  }
  function qualityFor(quality, variants, uhd) {
    if (quality === 'image') return 'image';
    if (
      variants.indexOf('4k') >= 0 &&
      ((quality === '4k' && uhd !== false) ||
        (quality === 'auto' && uhd === true))
    )
      return '4k';
    return variants.indexOf('1080p') >= 0 ? '1080p' : 'image';
  }
  function preview(kind) {
    return root.PersonalWallpaper.previewMedia(mode(kind));
  }
  function prepare(kind, cancelled, quality, uhd) {
    var rendition,
      lease = null,
      disposed = false,
      watcher = null;
    function check() {
      if (disposed || (cancelled && cancelled())) throw Error('Cancelled');
    }
    function dispose() {
      if (disposed) return Promise.resolve();
      disposed = true;
      root.clearInterval(watcher);
      return lease ? Promise.resolve(lease.dispose()) : Promise.resolve();
    }
    return Promise.resolve()
      .then(function () {
        check();
        return root.PersonalWallpaper.readMedia(mode(kind));
      })
      .then(function (pack) {
        check();
        if (!pack || !pack.manifest || !root.WallpaperMediaCache)
          throw Error('Media unavailable');
        var variants =
          pack.manifest.wallpaperVideo && pack.manifest.wallpaperVideo.variants;
        rendition = qualityFor(
          quality || '4k',
          (variants || []).map(function (v) {
            return v.quality;
          }),
          uhd
        );
        if (rendition !== 'image') {
          pack.manifest.wallpaperVideo.variants = variants.filter(function (v) {
            return v.quality === rendition;
          });
          return root.WallpaperMediaCache.prepare(
            pack.manifest,
            pack,
            cancelled
          );
        }
        var asset = pack.manifest.assets[0],
          bytes = pack.files[asset.path];
        return root.WallpaperMediaCache.prepareImage(
          {
            mediaType: asset.mediaType,
            width: asset.width,
            height: asset.height,
            size: bytes.byteLength,
            sha256: root.ThemeData.hash(bytes)
          },
          bytes
        );
      })
      .then(function (value) {
        lease = value;
        check();
        if (cancelled)
          watcher = root.setInterval(function () {
            if (cancelled()) dispose().catch(function () {});
          }, 250);
        return lease.acquire(cancelled);
      })
      .then(function (handles) {
        check();
        root.clearInterval(watcher);
        var url = rendition === 'image' ? handles.photo : handles[rendition];
        if (
          typeof url !== 'string' ||
          !/^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/[a-f0-9]{32}\/(?:4k\.mp4|1080p\.mp4|photo\.jpg|photo\.png)$/.test(
            url
          )
        )
          throw Error('Invalid media cache handle');
        var port = +url.split(':')[2].split('/')[0];
        if (port < 1 || port > 65535) throw Error('Invalid media cache port');
        return {
          mediaUrl: url,
          mode: /\.mp4$/.test(url) ? 'video' : 'photo',
          dispose: dispose
        };
      })
      .catch(function (error) {
        return dispose().then(function () {
          throw error;
        });
      });
  }
  root.ScreensaverPersonal = {
    start: start,
    state: state,
    albumCount: albumCount,
    receive: receive,
    receiveAlbum: receiveAlbum,
    listAlbum: listAlbum,
    previewAlbum: previewAlbum,
    removeAlbum: removeAlbum,
    clearAlbum: clearAlbum,
    prepare: prepare,
    prepareAlbum: prepareAlbum,
    preview: preview
  };
})(this);
