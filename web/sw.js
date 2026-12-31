// Service worker: keeps the app shell available (cache-first), never touches API calls.
// Raise VERSI whenever any shell file changes (including config.js), so phones load the new files.
const VERSI = "ujian-v9";
// The Excel practice test (a page of its own under ./excel/): kept for a reload without network.
const EXCEL = ["./excel/", "./excel/hyperformula.full.min.js"];
const SHELL = [
  "./",
  "./index.html",
  "./app.js",
  "./api.js",
  "./gaya.css",
  "./config.js",
  "./manifest.webmanifest",
  "./ikon.svg",
  "./ikon-192.png",
  "./ikon-512.png",
];
const JALUR_SHELL = new Set(SHELL.map((p) => new URL(p, self.location.href).pathname));
const INDEX = new URL("./index.html", self.location.href).href;
const JALUR_EXCEL = new URL("./excel/", self.location.href).pathname;

self.addEventListener("install", (ev) => {
  ev.waitUntil(
    caches
      .open(VERSI)
      .then((c) => c.addAll([...SHELL, ...EXCEL].map((p) => new Request(p, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    caches
      .keys()
      .then((nama) => Promise.all(nama.filter((n) => n.startsWith("ujian-") && n !== VERSI).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (ev) => {
  const req = ev.request;
  if (req.method !== "GET") return; // API calls are POST: network only
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Supabase and anything else: network only
  if (url.pathname.includes("/rest/")) return; // network only
  // The Excel practice test is a page of its own under ./excel/: never answer it with the exam's index.html.
  // Network first, so a corrected page arrives at once; the copy kept at install answers when there is no
  // network or the host answers with a server error (a reload in the middle of the test, while its clock runs).
  if (url.pathname + "/" === JALUR_EXCEL) return; // "/excel": the host redirects to "/excel/"
  if (url.pathname.startsWith(JALUR_EXCEL)) {
    const kunci = url.pathname === JALUR_EXCEL || url.pathname === JALUR_EXCEL + "index.html" ? JALUR_EXCEL : url.pathname;
    ev.respondWith(
      fetch(req)
        .then((r) => (r.status >= 500 ? caches.match(kunci).then((c) => c || r) : r))
        .catch(() => caches.match(kunci).then((r) => r || Response.error())),
    );
    return;
  }
  if (req.mode === "navigate") {
    // The app is one page; ?k=KODE and other queries all get the cached index.html.
    ev.respondWith(caches.match(INDEX).then((r) => r || fetch(req)));
    return;
  }
  if (JALUR_SHELL.has(url.pathname)) {
    ev.respondWith(caches.match(req, { ignoreSearch: true }).then((r) => r || fetch(req)));
  }
});
