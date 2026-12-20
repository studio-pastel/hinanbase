// 一度開いたあとは、通信できなくても動くようにする。
// 同じ場所から配るファイルだけを保存し、通信できるときは新しいものに置き換える。
const CACHE = 'hinan-route-3d-v11'
// 写真は photo.json に書かれたファイルを、初回の表示のときに保存する（下の fetch で保存される）
const DATA = ['meta.json', 'buildings.json', 'roads.json', 'shelters.json', 'water.json', 'depth_flood.json', 'depth_surge.json', 'timeline.json', 'towns.json', 'places.json']

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(['./', ...DATA.map((f) => `./data/${f}`), './photo/photo.json', './models/person.gltf.json', './models/walk.gltf.json', './models/idle.gltf.json'])).then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin) return
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request, { ignoreSearch: true })
      const net = fetch(e.request)
        .then((r) => {
          if (r.ok) cache.put(e.request, r.clone())
          return r
        })
        .catch(() => hit)
      return hit || net
    }),
  )
})
