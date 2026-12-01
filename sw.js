/* Shop Clock - keeps the app files on the iPad so it opens with no internet.
   It only stores the app's own files. Your records are never sent anywhere. */
var CACHE = 'shopclock-v1-0';
var FILES = ['./', 'index.html', 'style.css', 'core.js', 'app.js', 'manifest.webmanifest',
             'icon-192.png', 'apple-touch-icon.png'];

self.addEventListener('install', function (e) {
  /* one missing file must never stop the app from working offline, so add them one by one */
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(FILES.map(function (f) { return c.add(f)['catch'](function () { /* skip */ }); }));
  }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches['delete'](k); }));
  }));
});
/* Open from the saved copy straight away; fetch a fresh copy quietly for next time. */
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(caches.open(CACHE).then(function (cache) {
    return cache.match(req, { ignoreSearch: true }).then(function (hit) {
      var fresh = fetch(req).then(function (res) {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      }).catch(function () { return hit; });
      return hit || fresh;
    });
  }));
});
