#!/usr/bin/env node
// A tiny local stand-in for Supabase's PostgREST, for development and tests only.
//
//   node tools/server-lokal.mjs        (npm run serve)
//
// - Serves web/ as static files (GET/HEAD). /config.js is never the real web/config.js: it is
//   web/config.lokal.js when that exists, otherwise a generated config pointing at this server.
// - POST /rest/v1/rpc/<fn> with a JSON object body (the named arguments) runs `select public.<fn>(...)` on
//   the local database inside a transaction after `set local role anon`, so the privileges are the same as
//   for the browser in production, and answers with the function's jsonb result.
//   Unknown function or arguments: 404; permission denied: 401; other database errors: 400; all with a
//   PostgREST-like body {code, message, details, hint}.
// - Test hooks, only when UJIAN_UJI=1:
//   POST /__uji/geser-waktu {token, bagian, detik}  moves that section's mulai_at back by `detik` seconds.
//   POST /__uji/putus {kali, setelah?}             the next `kali` rpc calls get a dropped connection
//                                                   (before running; with setelah:true after running).
//   With the hooks on, every response closes its connection, so a browser sees each drop as an error.
//
// Environment: PORT (default 8787), HOST (default 127.0.0.1), UJIAN_PG_URL (default the local test
// database), UJIAN_UJI=1 to enable the test hooks.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { muatPg, urlPg } from "./lib/pg.mjs";

const AKAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BATAS_BODY = 1024 * 1024;
const POLA_NAMA = /^[a-z_][a-z0-9_]{0,62}$/;
const CONFIG_LOKAL = 'export default { url: location.origin, kunci: "lokal" };\n';

const JENIS_ISI = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function galat(code, message, details = null, hint = null) {
  return { code, message, details, hint };
}

/** Maps a PostgreSQL error to an HTTP status like PostgREST does for an anonymous caller. */
function statusUntuk(e) {
  const c = String(e.code || "");
  if (c === "42883" || c === "42P01" || c === "3F000") return 404;
  if (c === "42501") return 401;
  if (c === "23505") return 409;
  if (c === "57014") return 408;
  if (/^[0-9A-Z]{5}$/.test(c)) return 400;
  return 503;
}

/**
 * Calls public.<fn>(named args) as role anon. Returns {status, body}.
 * Used by the HTTP server and directly by the database tests, so both go through the same path.
 */
export async function panggilRpc(pool, fn, args) {
  if (!POLA_NAMA.test(fn)) {
    return { status: 404, body: galat("PGRST202", `Could not find the function public.${fn} in the schema cache`) };
  }
  if (args === null || args === undefined) args = {};
  if (typeof args !== "object" || Array.isArray(args)) {
    return { status: 400, body: galat("PGRST102", "The request body must be a JSON object") };
  }
  const klien = await pool.connect();
  try {
    await klien.query("begin");
    const fungsi = await klien.query(
      `select p.proargnames as nama, p.pronargs as jumlah, p.pronargdefaults as bawaan,
              array(select format_type(t, null) from unnest(p.proargtypes) as t) as tipe
         from pg_catalog.pg_proc p
         join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = $1 and p.prokind = 'f'`,
      [fn],
    );
    const kunciBody = Object.keys(args);
    const cocok = fungsi.rows.find((f) => {
      const nama = (f.nama || []).slice(0, f.jumlah);
      const wajib = nama.slice(0, f.jumlah - f.bawaan);
      return kunciBody.every((k) => nama.includes(k)) && wajib.every((k) => k in args);
    });
    if (!cocok) {
      await klien.query("rollback");
      return {
        status: 404,
        body: galat("PGRST202", `Could not find the function public.${fn}(${kunciBody.join(", ")}) in the schema cache`),
      };
    }
    const nama = cocok.nama.slice(0, cocok.jumlah);
    const bagian = [];
    const nilai = [];
    for (const k of kunciBody) {
      const tipe = cocok.tipe[nama.indexOf(k)];
      const v = args[k];
      nilai.push(
        v === null ? null
          : tipe === "jsonb" || tipe === "json" ? JSON.stringify(v)
          : typeof v === "object" ? JSON.stringify(v)
          : String(v),
      );
      bagian.push(`"${k}" => $${nilai.length}::${tipe}`);
    }
    await klien.query("set local statement_timeout = '10s'");
    await klien.query("set local role anon");
    const hasil = await klien.query(`select public."${fn}"(${bagian.join(", ")}) as r`, nilai);
    await klien.query("commit");
    return { status: 200, body: hasil.rows[0].r };
  } catch (e) {
    await klien.query("rollback").catch(() => {});
    return { status: statusUntuk(e), body: galat(String(e.code || "PGRST000"), e.message, e.detail ?? null, e.hint ?? null) };
  } finally {
    klien.release();
  }
}

function kirimJson(res, status, body) {
  const teks = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  });
  res.end(teks);
}

function bacaBody(req) {
  return new Promise((resolve, reject) => {
    const potongan = [];
    let panjang = 0;
    req.on("data", (c) => {
      panjang += c.length;
      if (panjang > BATAS_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      potongan.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(potongan).toString("utf8")));
    req.on("error", reject);
  });
}

function layaniBerkas(req, res, folderWeb) {
  let jalur;
  try {
    jalur = decodeURIComponent(new URL(req.url, "http://lokal").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (jalur.includes("\0")) {
    res.writeHead(400).end();
    return;
  }
  if (jalur === "/config.js") {
    if (fs.existsSync(path.join(folderWeb, "config.lokal.js"))) {
      jalur = "/config.lokal.js";
    } else {
      // Point the app at this server (whatever host and port the page was opened on).
      res.writeHead(200, { "content-type": JENIS_ISI[".js"], "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : CONFIG_LOKAL);
      return;
    }
  }
  let berkas = path.resolve(folderWeb, "." + path.posix.normalize(jalur));
  if (berkas !== folderWeb && !berkas.startsWith(folderWeb + path.sep)) {
    res.writeHead(404).end();
    return;
  }
  try {
    if (fs.statSync(berkas).isDirectory()) berkas = path.join(berkas, "index.html");
    const isi = fs.readFileSync(berkas);
    res.writeHead(200, {
      "content-type": JENIS_ISI[path.extname(berkas).toLowerCase()] || "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : isi);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Tidak ditemukan");
  }
}

/**
 * Creates (but does not start) the server. Options: pgUrl, webDir, uji (enable the test hooks), pool (reuse).
 * Returns {server, pool, tutup()}.
 */
export async function buatServer({ pgUrl = urlPg(), webDir = path.join(AKAR, "web"), uji = false, pool } = {}) {
  const pg = await muatPg();
  const milikSendiri = !pool;
  pool ??= new pg.Pool({ connectionString: pgUrl, max: 10 });
  const folderWeb = path.resolve(webDir);
  let putus = 0;
  let putusSetelah = false;

  const server = http.createServer(async (req, res) => {
    // With the test hooks on, no connection is reused: browsers silently re-send a request whose reused
    // keep-alive connection drops, which would hide the /__uji/putus failures from the page.
    if (uji) res.setHeader("connection", "close");
    try {
      const url = new URL(req.url, "http://lokal");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "apikey, authorization, content-type, prefer, x-client-info",
        });
        res.end();
        return;
      }

      const rpc = /^\/rest\/v1\/rpc\/([^/]+)$/.exec(url.pathname);
      if (rpc && req.method === "POST") {
        const teks = await bacaBody(req);
        let args;
        try {
          args = teks.trim() === "" ? {} : JSON.parse(teks);
        } catch {
          kirimJson(res, 400, galat("PGRST102", "Empty or invalid json"));
          return;
        }
        if (putus > 0) {
          putus -= 1;
          if (!putusSetelah) {
            req.socket.destroy();
            return;
          }
          await panggilRpc(pool, decodeURIComponent(rpc[1]), args);
          req.socket.destroy();
          return;
        }
        const { status, body } = await panggilRpc(pool, decodeURIComponent(rpc[1]), args);
        kirimJson(res, status, body);
        return;
      }
      if (url.pathname.startsWith("/rest/")) {
        kirimJson(res, 404, galat("PGRST000", "Not found"));
        return;
      }

      if (url.pathname.startsWith("/__uji/")) {
        if (!uji || req.method !== "POST") {
          kirimJson(res, 404, galat("PGRST000", "Not found"));
          return;
        }
        const body = JSON.parse((await bacaBody(req)) || "{}");
        if (url.pathname === "/__uji/geser-waktu") {
          const r = await pool.query(
            `update ujian.sesi_bagian sb
                set mulai_at = sb.mulai_at - make_interval(secs => $3::int)
               from ujian.peserta p
              where p.id = sb.peserta_id and p.token = $1::uuid and sb.bagian = $2`,
            [body.token, body.bagian, Number(body.detik) || 0],
          );
          kirimJson(res, 200, { ok: true, diubah: r.rowCount });
          return;
        }
        if (url.pathname === "/__uji/putus") {
          putus = Math.max(0, Number(body.kali) || 0);
          putusSetelah = body.setelah === true;
          kirimJson(res, 200, { ok: true, kali: putus });
          return;
        }
        kirimJson(res, 404, galat("PGRST000", "Not found"));
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        layaniBerkas(req, res, folderWeb);
        return;
      }
      res.writeHead(405).end();
    } catch (e) {
      if (!res.headersSent) kirimJson(res, e.status || 400, galat("PGRST000", e.message));
      else res.destroy();
    }
  });

  return {
    server,
    pool,
    async tutup() {
      await new Promise((r) => server.close(() => r()));
      if (milikSendiri) await pool.end();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT) || 8787;
  const host = process.env.HOST || "127.0.0.1";
  const { server } = await buatServer({ uji: process.env.UJIAN_UJI === "1" });
  server.listen(port, host, () => {
    console.log(`server-lokal: http://${host}:${port}  (web/ + /rest/v1/rpc)${process.env.UJIAN_UJI === "1" ? "  [test hooks on]" : ""}`);
  });
}
