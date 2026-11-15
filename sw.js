// Service worker: кэширует всё приложение, после первого открытия работает без интернета.
const VERSION='rsvp-v1.0.0';
const FILES=['./','index.html','style.css','app.js','manifest.webmanifest','lib/jszip.min.js','lib/pdf.min.js','lib/pdf.worker.min.js','icons/icon-192.png','icons/icon-512.png','icons/apple-touch-icon.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(VERSION).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==VERSION).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  e.respondWith(caches.match(e.request,{ignoreSearch:true}).then(hit=>hit||fetch(e.request).then(r=>{
    if(r&&r.ok&&new URL(e.request.url).origin===location.origin){const copy=r.clone();caches.open(VERSION).then(c=>c.put(e.request,copy))}
    return r;
  }).catch(()=>e.request.mode==='navigate'?caches.match('index.html'):undefined)));
});
