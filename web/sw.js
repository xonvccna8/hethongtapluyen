/* RehabBoard AI — service worker: lưu giao diện web vào máy để dùng khi KHÔNG có mạng.
 * - Có mạng: luôn lấy bản mới nhất từ Vercel (rồi cập nhật bản lưu); mạng chậm quá 4 s thì dùng bản lưu.
 * - Mất mạng: dùng bản đã lưu. Bluetooth / USB / tập luyện / lưu kết quả vẫn chạy (dữ liệu nằm trong trình duyệt).
 * - /api/ (Trợ lý AI) không lưu: cần Internet.
 */
const CACHE = "rehabboard-v1";
const FILES = ["./", "./index.html", "./style.css", "./adapt.js", "./app.js", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("rehabboard-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  e.respondWith(mangTruoc(req));
});

async function mangTruoc(req) {
  const cache = await caches.open(CACHE);
  const net = fetch(req).then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; });
  net.catch(() => {});  // tránh báo lỗi khi đã trả bản lưu
  try {
    const res = await Promise.race([net, new Promise((r) => setTimeout(() => r(null), 4000))]);
    if (res) return res;
  } catch { /* mất mạng */ }
  const hit = (await cache.match(req, { ignoreSearch: true })) || (req.mode === "navigate" ? (await cache.match("./index.html")) || (await cache.match("./")) : null);
  if (hit) return hit;
  try { return await net; }  // chưa có bản lưu (lần đầu, mạng chậm): chờ mạng
  catch { return new Response("Ngoại tuyến — chưa có bản lưu của trang này", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }); }
}
