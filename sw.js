// 离线缓存：首次联网打开后，之后断网也能用。改动前端文件时记得提高 CACHE 版本号。
const CACHE = "time-manager-v3";
const FILES = ["./", "index.html", "style.css", "app.js", "scheduler.js", "ics.js", "manifest.json", "icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
});

self.addEventListener("fetch", (e) => {
  e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
});
