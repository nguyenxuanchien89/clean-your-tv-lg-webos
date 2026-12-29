/* Isolated persistent screensaver photo album. Separate from Home wallpaper & profile backup. */
(function (root) {
  'use strict';
  var DB_NAME = 'ctv-screensaver-album-v1';
  var MAX_PHOTOS = 50;
  var MAX_IMAGE_BYTES = 2 * 1024 * 1024;
  var database = null;
  var writeQueue = Promise.resolve();

  function serialized(action) {
    var result = writeQueue.then(action);
    writeQueue = result.catch(function () {});
    return result;
  }

  function open() {
    if (database) return database;
    database = new Promise(function (resolve, reject) {
      if (!root.indexedDB) {
        reject(Error('Album storage unavailable'));
        return;
      }
      var request = root.indexedDB.open(DB_NAME, 1),
        done = false,
        timer = root.setTimeout(function () {
          done = true;
          database = null;
          reject(Error('Album storage timed out'));
        }, 8000);
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains('photos'))
          db.createObjectStore('photos');
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      request.onsuccess = function () {
        root.clearTimeout(timer);
        if (done) {
          request.result.close();
          return;
        }
        done = true;
        var db = request.result;
        db.onversionchange = function () {
          db.close();
          database = null;
        };
        resolve(db);
      };
      request.onerror = request.onblocked = function () {
        done = true;
        root.clearTimeout(timer);
        database = null;
        reject(Error('Album storage unavailable'));
      };
    });
    return database;
  }

  function tx(stores, mode, action) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(stores, mode),
          result,
          failure,
          timer = root.setTimeout(function () {
            try {
              t.abort();
            } catch (_) {}
          }, 8000);
        t.oncomplete = function () {
          root.clearTimeout(timer);
          resolve(result);
        };
        t.onabort = t.onerror = function (event) {
          root.clearTimeout(timer);
          var cause =
            failure || t.error || (event && event.target && event.target.error);
          reject(
            cause && cause.name === 'QuotaExceededError'
              ? cause
              : failure || Error('Could not access album storage.')
          );
        };
        try {
          action(
            t,
            function (value) {
              result = value;
            },
            function (err) {
              failure = err;
              try {
                t.abort();
              } catch (_) {
                root.clearTimeout(timer);
                reject(err);
              }
            }
          );
        } catch (e) {
          failure = e;
          try {
            t.abort();
          } catch (_) {}
          root.clearTimeout(timer);
          reject(e);
        }
      });
    });
  }

  function fail() {
    throw Error('Invalid album photo');
  }

  function decodePhoto(envelope) {
    if (
      !envelope ||
      typeof envelope !== 'object' ||
      Array.isArray(envelope) ||
      envelope.schemaVersion !== 1 ||
      envelope.kind !== 'wallpaper' ||
      ['phone', 'cytv'].indexOf(envelope.source) < 0 ||
      (envelope.mediaKind !== undefined && envelope.mediaKind !== 'photo')
    )
      fail();
    var image = envelope.image;
    if (
      !image ||
      typeof image !== 'object' ||
      Array.isArray(image) ||
      ['image/jpeg', 'image/png'].indexOf(image.mediaType) < 0 ||
      !Number.isInteger(image.size) ||
      image.size < 1 ||
      image.size > MAX_IMAGE_BYTES ||
      typeof image.data !== 'string' ||
      image.data.length !== 4 * Math.ceil(image.size / 3) ||
      image.data.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/.test(image.data) ||
      /=[^=]|={3}/.test(image.data) ||
      !/^[a-f0-9]{64}$/.test(image.sha256)
    )
      fail();
    var raw = root.atob(image.data);
    if (raw.length !== image.size || root.btoa(raw) !== image.data) fail();
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    if (root.ThemeData.hash(out) !== image.sha256) fail();
    var info = root.ThemeData.imageInfo(out.buffer, image.mediaType, true);
    if (
      info.width !== image.width ||
      info.height !== image.height ||
      info.width > 3840 ||
      info.height > 2160
    )
      fail();
    return {
      id: image.sha256,
      sha256: image.sha256,
      mediaType: image.mediaType,
      width: image.width,
      height: image.height,
      size: image.size,
      bytes: out.buffer
    };
  }

  function readOrder(metaStore, done) {
    var req = metaStore.get('order');
    req.onsuccess = function () {
      var list = Array.isArray(req.result) ? req.result.slice() : [];
      done(list);
    };
  }

  function count() {
    return tx(['meta'], 'readonly', function (t, set) {
      readOrder(t.objectStore('meta'), function (order) {
        set(order.length);
      });
    });
  }

  function list() {
    return tx(['meta', 'photos'], 'readonly', function (t, set) {
      var photos = t.objectStore('photos');
      readOrder(t.objectStore('meta'), function (order) {
        var result = [];
        var idx = 0;
        function next() {
          if (idx >= order.length) return set(result);
          var id = order[idx++];
          var req = photos.get(id);
          req.onsuccess = function () {
            var item = req.result;
            if (item && item.sha256 === id) {
              result.push({
                id: item.sha256,
                width: item.width,
                height: item.height,
                size: item.size,
                mediaType: item.mediaType
              });
            }
            next();
          };
        }
        next();
      });
    });
  }

  function importEnvelope(envelope, cancelled) {
    return serialized(function () {
      if (cancelled && cancelled()) throw Error('Cancelled');
      var photo = decodePhoto(envelope);
      var needed = photo.size * 2 + 1048576;
      return root.StorageBudget.check(needed)
        .then(function () {
          if (cancelled && cancelled()) throw Error('Cancelled');
          return tx(['meta', 'photos'], 'readwrite', function (t, set, failTx) {
            var meta = t.objectStore('meta');
            var photos = t.objectStore('photos');
            readOrder(meta, function (order) {
              if (cancelled && cancelled()) return failTx(Error('Cancelled'));
              if (order.indexOf(photo.id) >= 0) {
                return set({
                  id: photo.id,
                  count: order.length,
                  duplicate: true
                });
              }
              if (order.length >= MAX_PHOTOS) {
                var full = Error('Album limit reached (50 photos).');
                full.code = 'album-full';
                return failTx(full);
              }
              photos.put(
                {
                  sha256: photo.sha256,
                  mediaType: photo.mediaType,
                  width: photo.width,
                  height: photo.height,
                  size: photo.size,
                  addedAt: Date.now(),
                  bytes: photo.bytes
                },
                photo.id
              );
              order.push(photo.id);
              meta.put(order, 'order');
              set({ id: photo.id, count: order.length, duplicate: false });
            });
          });
        })
        .catch(function (error) {
          if (error && error.name === 'QuotaExceededError')
            return root.StorageBudget.quotaFailure(error, needed);
          throw error;
        });
    });
  }

  function read(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
      return Promise.reject(Error('Invalid photo id'));
    return tx(['photos'], 'readonly', function (t, set, failTx) {
      var req = t.objectStore('photos').get(id);
      req.onsuccess = function () {
        var item = req.result;
        if (!item || !(item.bytes instanceof ArrayBuffer))
          return failTx(Error('Photo unavailable'));
        set({
          id: item.sha256,
          sha256: item.sha256,
          mediaType: item.mediaType,
          width: item.width,
          height: item.height,
          size: item.size,
          bytes: item.bytes
        });
      };
    });
  }

  function preview(id) {
    return read(id).then(
      function (item) {
        return {
          url: root.URL.createObjectURL(
            new root.Blob([item.bytes], { type: item.mediaType })
          ),
          width: item.width,
          height: item.height
        };
      },
      function () {
        return null;
      }
    );
  }

  function remove(id) {
    return serialized(function () {
      return tx(['meta', 'photos'], 'readwrite', function (t, set) {
        var meta = t.objectStore('meta');
        var photos = t.objectStore('photos');
        readOrder(meta, function (order) {
          var nextOrder = order.filter(function (item) {
            return item !== id;
          });
          photos.delete(id);
          meta.put(nextOrder, 'order');
          set({ count: nextOrder.length });
        });
      });
    });
  }

  function clear() {
    return serialized(function () {
      return tx(['meta', 'photos'], 'readwrite', function (t, set) {
        t.objectStore('photos').clear();
        t.objectStore('meta').put([], 'order');
        set({ count: 0 });
      });
    });
  }

  root.ScreensaverAlbum = {
    maxPhotos: MAX_PHOTOS,
    count: count,
    list: list,
    importEnvelope: importEnvelope,
    preview: preview,
    read: read,
    remove: remove,
    clear: clear
  };
})(this);
