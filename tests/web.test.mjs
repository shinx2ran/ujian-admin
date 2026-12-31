// Web app tests (docs/KONTRAK.md, "Web app"): Playwright (Chromium, phone viewport 390x844) against
// tools/server-lokal.mjs, which serves web/ and maps /rest/v1/rpc/<fn> to the local database as role anon.
//
//   node /home/user/POS-INDO-HPL/tools/pg-lokal.mjs pastikan   (local PostgreSQL 16 on 127.0.0.1:54329)
//   npm run test:web
//
// The database in UJIAN_PG_URL (default ujian_uji) is rebuilt from db/skema.sql and db/contoh.sql (invented
// content only). Never run this at the same time as test:db: both rebuild the same database.
// UJIAN_LAYAR=1 also writes two screenshots into private/ (git-ignored) for a visual check.
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { muatPg, urlPg } from "../tools/lib/pg.mjs";

const AKAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const URL_DB = urlPg();
const PESAN_SUDAH_TERDAFTAR = "Nomor ini sudah terdaftar untuk ujian ini. Hubungi panitia bila ini keliru.";
const PONSEL = { width: 390, height: 844 };

let pool;
let browser;
let server;
let dasar;

// ---------------------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------------------

function muatPlaywright() {
  const tempat = [import.meta.url, "/home/user/POS-INDO-HPL/package.json"];
  try {
    tempat.push(path.join(execSync("npm root -g", { encoding: "utf8" }).trim(), "_.js"));
  } catch {
    // no global npm
  }
  for (const t of tempat) {
    try {
      return createRequire(t)("playwright");
    } catch {
      // try the next one
    }
  }
  throw new Error("Paket 'playwright' tidak ditemukan (lokal, di POS-INDO-HPL, atau global).");
}

async function siapkanDb() {
  const pg = await muatPg();
  const u = new URL(URL_DB);
  const namaDb = decodeURIComponent(u.pathname.slice(1));
  if (!/^ujian[a-z0-9_]*$/.test(namaDb)) throw new Error(`refusing to use database "${namaDb}": its name must start with "ujian"`);
  u.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    const ada = await admin.query("select 1 from pg_database where datname = $1", [namaDb]);
    if (!ada.rowCount) await admin.query(`create database "${namaDb}"`);
    await admin.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
    exception when duplicate_object or unique_violation then null; end $$`);
  } finally {
    await admin.end();
  }
  pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
  await pool.query("drop schema if exists ujian cascade");
  await pool.query(`do $$ declare f regprocedure; begin
    for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.proname like 'ujian\\_%' loop
      execute 'drop function ' || f::text;
    end loop; end $$`);
  await pool.query(fs.readFileSync(path.join(AKAR, "db/skema.sql"), "utf8"));
  await pool.query(fs.readFileSync(path.join(AKAR, "db/contoh.sql"), "utf8"));
}

function portBebas() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function mulaiServer() {
  const port = await portBebas();
  server = spawn(process.execPath, [path.join(AKAR, "tools/server-lokal.mjs")], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", UJIAN_UJI: "1", UJIAN_PG_URL: URL_DB },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  await new Promise((resolve, reject) => {
    const batas = setTimeout(() => reject(new Error(`server-lokal did not start: ${log}`)), 15000);
    server.stdout.on("data", (c) => {
      log += c;
      if (log.includes("server-lokal:")) {
        clearTimeout(batas);
        resolve();
      }
    });
    server.stderr.on("data", (c) => {
      log += c;
    });
    server.on("exit", (code) => {
      clearTimeout(batas);
      reject(new Error(`server-lokal exited (${code}): ${log}`));
    });
  });
  dasar = `http://127.0.0.1:${port}`;
}

before(async () => {
  await siapkanDb();
  await mulaiServer();
  browser = await muatPlaywright().chromium.launch();
});

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill();
    await new Promise((r) => server.once("exit", r));
  }
  await pool?.end();
});

// ---------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------

/** A fresh phone-sized browser context. Service workers are blocked except where a test needs one. */
async function halamanBaru({ sw = false, init } = {}) {
  const ctx = await browser.newContext({ viewport: PONSEL, serviceWorkers: sw ? "allow" : "block" });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const galat = [];
  const dialog = [];
  page.on("pageerror", (e) => galat.push(String(e)));
  page.on("dialog", (d) => {
    dialog.push(d.type());
    d.accept().catch(() => {});
  });
  return { ctx, page, galat, dialog };
}

async function tungguSampai(fn, pesan, ms = 10000) {
  const batas = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > batas) throw new Error(`timeout: ${pesan}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Calls the API like the browser does (through server-lokal, as role anon). */
async function rpc(fn, args) {
  const r = await fetch(`${dasar}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  assert.equal(r.status, 200, fn);
  return r.json();
}

/** Sends every section that is not yet sent (blank) and finishes the test, without the browser. */
async function selesaikanLewatApi(token) {
  for (const kode of ["numerik", "penalaran", "teliti", "arsip", "sikap", "tulis"]) {
    assert.equal((await rpc("ujian_mulai_bagian", { p_token: token, p_bagian: kode })).ok, true, kode);
    assert.equal((await rpc("ujian_kirim_bagian", { p_token: token, p_bagian: kode, p_jawaban: {}, p_pindah_tab: 0 })).ok, true, kode);
  }
  assert.equal((await rpc("ujian_selesai", { p_token: token })).ok, true);
}

async function hook(jalur, body) {
  const r = await fetch(`${dasar}/__uji/${jalur}`, { method: "POST", body: JSON.stringify(body) });
  assert.equal(r.status, 200);
  return r.json();
}

let nomor = 0;
function hpBaru() {
  nomor += 1;
  return `0857${String(nomor).padStart(7, "0")}`;
}

const judul = (page, teks) => page.getByRole("heading", { level: 1, name: teks, exact: true });
const tekan = (page, teks) => page.getByRole("button", { name: teks, exact: true }).click();

async function isiData(page, { nama = "Peserta Uji Web", hp = hpBaru(), tahun = "2025", setuju = true } = {}) {
  await page.getByLabel("Nama lengkap").fill(nama);
  await page.getByLabel("Nomor HP (WhatsApp)").fill(hp);
  await page.getByLabel("Asal sekolah").fill("SMK Contoh Web");
  await page.getByLabel("Jurusan").fill("Contoh Jurusan");
  await page.getByLabel("Tahun lulus").fill(tahun);
  await page.getByLabel("Kota tempat tinggal").fill("Kota Contoh");
  if (setuju) await page.getByLabel("Data saya dipakai hanya untuk seleksi ini").check();
  return hp;
}

/** Opens the link with the code, registers, and stops on the rules screen. */
async function daftar(page, data = {}) {
  await page.goto(`${dasar}/?k=UJICOBA`);
  await judul(page, "Data diri").waitFor();
  const hp = await isiData(page, data);
  await tekan(page, "Daftar");
  await judul(page, "Sebelum mulai").waitFor();
  return hp;
}

async function mulaiBagian(page, judulBagian) {
  await judul(page, judulBagian).waitFor();
  await tekan(page, "Mulai bagian ini");
  await page.locator(".soal-area").waitFor();
}

/** Taps the option whose text is exactly `teks` (the label reads letter + text, e.g. "B5"). */
async function pilih(page, teks) {
  const esc = teks.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.locator("label.opsi").filter({ hasText: new RegExp(`^[A-D]${esc}$`) }).click();
}

async function kirim(page) {
  await tekan(page, "Kirim bagian ini");
  await tekan(page, "Ya, kirim");
}

async function tokenDari(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("ujian.token")));
}

/** No horizontal scroll at 320 px wide; then back to the phone viewport. */
async function cekLebar(page, layar) {
  await page.setViewportSize({ width: 320, height: 700 });
  const ukuran = await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => r([document.documentElement.scrollWidth, window.innerWidth]))),
  );
  await page.setViewportSize(PONSEL);
  assert.ok(ukuran[0] <= ukuran[1], `${layar}: horizontal scroll at 320 px (${ukuran[0]} > ${ukuran[1]})`);
}

async function detikTampil(page) {
  const t = await page.locator("#waktu").textContent();
  const m = /^(\d+):(\d\d)$/.exec(t.trim());
  assert.ok(m, `countdown text "${t}"`);
  return Number(m[1]) * 60 + Number(m[2]);
}

async function sembunyikanTab(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function jawabanDb(token) {
  const r = await pool.query(
    `select j.soal_id, j.jawaban, j.poin from ujian.jawaban j join ujian.peserta p on p.id = j.peserta_id
      where p.token = $1 order by j.soal_id`,
    [token],
  );
  return Object.fromEntries(r.rows.map((x) => [x.soal_id, x]));
}

async function sesiDb(token, bagian) {
  const r = await pool.query(
    `select sb.* from ujian.sesi_bagian sb join ujian.peserta p on p.id = sb.peserta_id
      where p.token = $1 and sb.bagian = $2`,
    [token, bagian],
  );
  return r.rows[0];
}

// ---------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------

describe("aplikasi peserta", () => {
  test("a full run on a phone: every screen, no horizontal scroll at 320 px, no score at the end", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const layar = process.env.UJIAN_LAYAR === "1";
    if (layar) fs.mkdirSync(path.join(AKAR, "private"), { recursive: true });

    await page.goto(`${dasar}/?k=UJICOBA`);
    const panjangRiwayat = await page.evaluate(() => history.length);
    await judul(page, "Data diri").waitFor();
    assert.match(await page.locator("main").textContent(), /Uji coba \(contoh\)/);
    await cekLebar(page, "data diri");
    await isiData(page);
    await tekan(page, "Daftar");

    await judul(page, "Sebelum mulai").waitFor();
    const aturan = await page.locator("main").textContent();
    assert.match(aturan, /6 bagian/);
    assert.match(aturan, /Waktu seluruhnya: 20 menit/);
    assert.match(aturan, /tidak bisa kembali ke bagian sebelumnya/);
    assert.ok(!(await page.url()).includes("k=UJICOBA"), "the code is removed from the address once registered");
    await cekLebar(page, "aturan");
    await tekan(page, "Mulai ujian");

    // numerik (pg, with a table in question 2)
    await judul(page, "Logika berhitung").waitFor();
    assert.match(await page.locator("main").textContent(), /Bagian 1 dari 6/);
    assert.match(
      await page.locator("main").textContent(),
      /Boleh menghitung di kertas coretan\./,
      "the intro card shows the section's own instructions before the clock starts",
    );
    // Revision 3 point 3: a pg intro card shows the section's petunjuk and, as its own line, the back rule.
    assert.equal(
      (await page.locator(".petunjuk-bagian").first().textContent()).trim(),
      "Hitung dengan teliti, lalu pilih satu jawaban yang paling tepat. Boleh menghitung di kertas coretan.",
    );
    assert.equal(
      await page.locator(".kartu p").filter({ hasText: /^Di dalam bagian ini Anda boleh kembali ke soal sebelumnya\.$/ }).count(),
      1,
    );
    await cekLebar(page, "pengantar");
    await mulaiBagian(page, "Logika berhitung");
    assert.equal(await page.locator("details.petunjuk").count(), 1);
    assert.equal(await page.locator("details.petunjuk").evaluate((e) => e.open), false, "petunjuk starts closed (pg)");
    assert.equal(await page.locator("#bilah").isVisible(), true);
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 1 dari 2");
    assert.ok((await detikTampil(page)) > 350);
    assert.equal(await page.getByRole("button", { name: "Kembali" }).isDisabled(), true);
    await pilih(page, "5");
    assert.equal(await page.locator("label.opsi.dipilih").count(), 1);
    await tekan(page, "Lanjut");
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 2 dari 2");
    assert.equal(await page.locator(".tabel-wadah table th").count(), 2);
    await pilih(page, "5");
    assert.match(await page.locator(".sisa-jawab").textContent(), /Semua soal sudah dijawab/);
    await cekLebar(page, "soal pg dengan tabel");
    if (layar) await page.screenshot({ path: path.join(AKAR, "private/layar-pg.png") });
    await kirim(page);

    // penalaran (pg, symbol-only options)
    await mulaiBagian(page, "Penalaran");
    await pilih(page, "8");
    await tekan(page, "Lanjut");
    assert.equal(await page.locator(".soal-teks .simbol").count(), 1, "symbol run is wrapped for large display");
    assert.equal(await page.locator(".opsi .teks.simbol-saja").count(), 4);
    await pilih(page, "●");
    await cekLebar(page, "soal simbol");
    await kirim(page);

    // teliti (pasangan)
    await judul(page, "Ketelitian").waitFor();
    assert.match(await page.locator("main").textContent(), /Tekan Sama jika keduanya persis sama/);
    assert.doesNotMatch(await page.locator("main").textContent(), /boleh kembali ke soal sebelumnya/, "only pg sections say so");
    await mulaiBagian(page, "Ketelitian");
    assert.equal(await page.locator("details.petunjuk").evaluate((e) => e.open), false, "petunjuk starts closed (pasangan)");
    assert.equal(await page.locator(".pasangan").count(), 2);
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Terjawab 0 dari 2");
    const baris = page.locator(".pasangan");
    await baris.nth(0).getByRole("button", { name: "Sama" }).click();
    await baris.nth(1).getByRole("button", { name: "Sama" }).click();
    await baris.nth(1).getByRole("button", { name: "Beda" }).click(); // change of mind
    assert.equal(await baris.nth(1).getByRole("button", { name: "Beda" }).getAttribute("aria-pressed"), "true");
    assert.equal(await baris.nth(1).getByRole("button", { name: "Sama" }).getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Terjawab 2 dari 2");
    const fontMono = await page.locator(".pasangan .mono").first().evaluate((e) => getComputedStyle(e).fontFamily);
    assert.match(fontMono, /monospace/);
    await cekLebar(page, "pasangan");
    if (layar) await page.screenshot({ path: path.join(AKAR, "private/layar-pasangan.png") });
    await kirim(page);

    // arsip (pg), one left blank
    await mulaiBagian(page, "Rekap dan pengarsipan");
    await pilih(page, "Ani");
    await tekan(page, "Lanjut");
    assert.match(await page.locator(".sisa-jawab").textContent(), /1 soal belum dijawab/);
    await tekan(page, "Kirim bagian ini");
    assert.match(await page.locator(".konfirmasi").textContent(), /1 soal belum dijawab/);
    await tekan(page, "Batal");
    await tekan(page, "Kirim bagian ini");
    await tekan(page, "Ya, kirim");

    // sikap
    await mulaiBagian(page, "Sikap kerja");
    await pilih(page, "Diperbaiki sekarang lalu memberi tahu");
    await tekan(page, "Lanjut");
    await pilih(page, "Membuat daftar dan mengerjakan yang penting dulu");
    await cekLebar(page, "sikap");
    await kirim(page);

    // tulis
    await mulaiBagian(page, "Jawaban tertulis");
    await page.getByLabel("Jawaban Anda").fill("Jawaban contoh pertama.\nBaris kedua.");
    assert.match(await page.locator(".hitung").textContent(), /^36 \/ 2000 karakter$/);
    await tekan(page, "Lanjut");
    await page.getByLabel("Jawaban Anda").fill("<i>teks</i> contoh kedua");
    await cekLebar(page, "tulis");
    const token = await tokenDari(page);
    await kirim(page);

    // finished
    await judul(page, "Terima kasih").waitFor();
    const akhir = await page.locator("main").textContent();
    assert.match(
      akhir,
      /Jawaban Anda sudah kami terima\. Panitia akan menghubungi Anda melalui WhatsApp untuk menyampaikan hasil seleksi\./,
    );
    assert.doesNotMatch(akhir, /skor|nilai|poin|benar|salah|\d/i, "the finished screen shows no score");
    assert.equal(await page.locator("#bilah").isVisible(), false);
    await cekLebar(page, "selesai");
    assert.equal(await page.evaluate(() => history.length), panjangRiwayat, "screens replace the history entry");

    // what the database stored
    const j = await jawabanDb(token);
    assert.equal(Object.keys(j).length, 12);
    const poin = (ids) => ids.reduce((a, id) => a + Number(j[id].poin), 0);
    assert.equal(poin(["cn1", "cn2"]), 2);
    assert.equal(poin(["cp1", "cp2"]), 2);
    assert.equal(poin(["ct1", "ct2"]), 2);
    assert.deepEqual(j.ca2.jawaban, { pilih: null });
    assert.equal(poin(["ca1", "ca2"]), 1);
    assert.equal(poin(["cs1", "cs2"]), 6);
    assert.equal(j.cw1.jawaban.teks, "Jawaban contoh pertama.\nBaris kedua.");
    assert.equal(j.cw2.jawaban.teks, "<i>teks</i> contoh kedua");
    const p = await pool.query("select selesai_at, nama, jurusan, kota, tahun_lulus from ujian.peserta where token = $1", [token]);
    assert.ok(p.rows[0].selesai_at);
    assert.equal(p.rows[0].tahun_lulus, 2025);
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("ujian.draf."))), []);

    // reopening the link after finishing shows the finished screen
    await page.goto(`${dasar}/?k=UJICOBA`);
    await judul(page, "Terima kasih").waitFor();

    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a refresh in the middle of a section keeps the answers, the position and the clock, and counts as leaving", async () => {
    const { ctx, page, galat, dialog } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "6");
    await tekan(page, "Lanjut");
    await sembunyikanTab(page);
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 100 });

    await page.reload();
    await page.locator(".soal-area").waitFor();
    assert.ok(dialog.includes("beforeunload"), `a running section warns before leaving (${dialog})`);
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 2 dari 2");
    const sisa = await detikTampil(page);
    assert.ok(sisa <= 260 && sisa >= 240, `clock kept: ${sisa}`);
    await tekan(page, "Kembali");
    assert.match(await page.locator("label.opsi.dipilih").textContent(), /^[A-D]6$/);
    assert.equal(await page.locator("label.opsi.dipilih input").isChecked(), true);
    await sembunyikanTab(page);

    await tekan(page, "Lanjut");
    await kirim(page);
    await judul(page, "Penalaran").waitFor();
    const j = await jawabanDb(token);
    assert.deepEqual(j.cn1.jawaban, { pilih: 2 });
    assert.deepEqual(j.cn2.jawaban, { pilih: null });
    assert.equal((await sesiDb(token, "numerik")).pindah_tab, 3, "two tab switches plus one for the reload");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("at 0 the section is sent automatically, with the answers given", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 352 });
    await page.reload();
    await page.locator(".soal-area").waitFor();
    assert.ok((await detikTampil(page)) <= 8);
    assert.equal(await page.locator("#bilah.hampir").count(), 1, "the countdown is red near the end");
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    assert.match(await page.locator("#waktu-umum").textContent(), /Waktu habis/);
    const sb = await sesiDb(token, "numerik");
    assert.ok(sb.kirim_at);
    const j = await jawabanDb(token);
    assert.deepEqual(j.cn1.jawaban, { pilih: 1 });
    assert.equal(Number(j.cn1.poin), 1);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the countdown turns red and is announced at 60 s", async () => {
    const { ctx, page } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    assert.equal(await page.locator("#bilah.hampir").count(), 0);
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 299 });
    await page.reload();
    await page.locator(".soal-area").waitFor();
    await tungguSampai(async () => (await page.locator("#bilah.hampir").count()) === 1, "red countdown");
    await tungguSampai(async () => /Sisa waktu/.test(await page.locator("#waktu-umum").textContent()), "announcement");
    await ctx.close();
  });

  test("a duplicate registration is refused with the agreed message", async () => {
    const satu = await halamanBaru();
    const hp = await daftar(satu.page);
    await satu.ctx.close();

    const dua = await halamanBaru();
    await dua.page.goto(`${dasar}/?k=UJICOBA`);
    await judul(dua.page, "Data diri").waitFor();
    await isiData(dua.page, { nama: "Peserta Lain", hp: `+62 ${hp.slice(1, 4)}-${hp.slice(4)}` });
    await tekan(dua.page, "Daftar");
    await dua.page.locator(".kotak-galat").filter({ hasText: PESAN_SUDAH_TERDAFTAR }).waitFor();
    assert.equal(await judul(dua.page, "Data diri").isVisible(), true);
    assert.equal(await tokenDari(dua.page), null);
    await dua.ctx.close();

    // The browser's own check uses the same phone rule as the database: 0062 0857… is accepted and is
    // then refused by the database as the same candidate.
    const tiga = await halamanBaru();
    await tiga.page.goto(`${dasar}/?k=UJICOBA`);
    await judul(tiga.page, "Data diri").waitFor();
    await isiData(tiga.page, { nama: "Peserta Ketiga", hp: `0062 ${hp.slice(0, 4)} ${hp.slice(4, 8)} ${hp.slice(8)}` });
    await tekan(tiga.page, "Daftar");
    await tiga.page.locator(".kotak-galat").filter({ hasText: PESAN_SUDAH_TERDAFTAR }).waitFor();
    assert.equal((await tiga.page.locator("#hp-galat").textContent()).trim(), "");
    await tiga.ctx.close();
  });

  test("a wrong code is refused; a correct code in lower case is accepted", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(`${dasar}/?k=SALAH123`);
    await judul(page, "Ujian Seleksi Admin").waitFor();
    await page.locator("#kode-galat").filter({ hasText: "Kode ujian tidak dikenal" }).waitFor();
    assert.equal(await page.getByLabel("Kode ujian").inputValue(), "SALAH123");
    await cekLebar(page, "kode");
    await page.getByLabel("Kode ujian").fill("ab");
    await tekan(page, "Lanjut");
    assert.match(await page.locator("#kode-galat").textContent(), /6 sampai 12 huruf/);
    await page.getByLabel("Kode ujian").fill("  ujicoba ");
    await tekan(page, "Lanjut");
    await judul(page, "Data diri").waitFor();
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("invalid personal data is marked per field", async () => {
    const { ctx, page } = await halamanBaru();
    await page.goto(`${dasar}/?k=UJICOBA`);
    await judul(page, "Data diri").waitFor();
    await isiData(page, { nama: "AB", hp: "12345", tahun: "2010", setuju: false });
    await tekan(page, "Daftar");
    for (const k of ["nama", "hp", "tahun_lulus", "setuju"]) {
      assert.notEqual((await page.locator(`#${k}-galat`).textContent()).trim(), "", k);
      assert.equal(await page.locator(`#${k}`).getAttribute("aria-invalid"), "true", k);
    }
    assert.equal((await page.locator("#sekolah-galat").textContent()).trim(), "");
    assert.equal(
      (await page.locator("#hp-galat").textContent()).trim(),
      "Nomor HP tidak valid atau tidak terdaftar. Pakai nomor WhatsApp yang menerima tautan ujian, contoh 0812 3456 7890.",
    );
    assert.equal(await page.evaluate(() => document.activeElement?.id), "nama");
    const n = await pool.query("select count(*)::int as n from ujian.peserta where nama = 'AB'");
    assert.equal(n.rows[0].n, 0);
    await ctx.close();
  });

  test("a dropped connection while sending is retried until it succeeds (idempotent)", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    await tekan(page, "Lanjut");
    const token = await tokenDari(page);

    // The server runs the send but the answer is lost, twice; the third try gets the answer.
    await hook("putus", { kali: 2, setelah: true });
    await kirim(page);
    await page.locator("#sambung").filter({ hasText: "Menyambung ulang…" }).waitFor();
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    assert.equal(await page.locator("#sambung").isVisible(), false);
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });

    // The connection drops before the server sees the call.
    await mulaiBagian(page, "Penalaran");
    await pilih(page, "8");
    await tekan(page, "Lanjut");
    await hook("putus", { kali: 1 });
    await kirim(page);
    await judul(page, "Ketelitian").waitFor({ timeout: 15000 });
    assert.deepEqual((await jawabanDb(token)).cp1.jawaban, { pilih: 1 });
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a name with markup is shown as text", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page, { nama: "Uji <b>x</b> Nama" });
    await tekan(page, "Mulai ujian");
    await judul(page, "Logika berhitung").waitFor();
    const nama = page.locator(".nama-peserta");
    assert.equal(await nama.textContent(), "Uji <b>x</b> Nama");
    assert.equal(await page.locator(".nama-peserta b, main b").count(), 0);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("without localStorage the test can still be taken", async () => {
    const { ctx, page, galat } = await halamanBaru({
      init: () => {
        Object.defineProperty(window, "localStorage", {
          configurable: true,
          get() {
            throw new DOMException("blocked", "SecurityError");
          },
        });
      },
    });
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    await tekan(page, "Lanjut");
    await kirim(page);
    await judul(page, "Penalaran").waitFor();
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a registration whose answer was lost is retried and gets the first token", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(`${dasar}/?k=UJICOBA`);
    await judul(page, "Data diri").waitFor();
    const hp = await isiData(page);
    // The server registers the candidate but the answer is lost.
    await hook("putus", { kali: 1, setelah: true });
    await tekan(page, "Daftar");
    await page.locator("#sambung").filter({ hasText: "Menyambung ulang…" }).waitFor();
    await judul(page, "Sebelum mulai").waitFor({ timeout: 15000 });
    const token = await tokenDari(page);
    const klien = await page.evaluate(() => JSON.parse(localStorage.getItem("ujian.klien")));
    assert.match(klien, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const r = await pool.query("select token::text as token, klien_id::text as klien from ujian.peserta where hp_norm = $1", [hp.slice(1)]);
    assert.equal(r.rowCount, 1);
    assert.equal(r.rows[0].token, token);
    assert.equal(r.rows[0].klien, klien);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("when the page is visible again the clock is re-synced, and a failed sync is retried", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    assert.ok((await detikTampil(page)) > 350);
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 100 });
    await hook("putus", { kali: 1 }); // the first sync after the return fails
    await sembunyikanTab(page);
    await tungguSampai(async () => (await detikTampil(page)) <= 262, "countdown corrected after a failed sync", 6000);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the clock is re-synced periodically, without any visibility change", async () => {
    // Tests shorten the 30 s period through a window value; it can only make the period shorter.
    const { ctx, page, galat } = await halamanBaru({ init: () => (window.__ujianSinkronMs = 1500) });
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    assert.ok((await detikTampil(page)) > 350);
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 100 });
    await tungguSampai(async () => (await detikTampil(page)) <= 262, "countdown corrected by the periodic sync", 6000);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the countdown also follows the wall clock when the monotonic timer stalls", async () => {
    const { ctx, page, galat } = await halamanBaru({
      init: () => {
        const asli = performance.now.bind(performance);
        let beku = null;
        window.__bekukanPerformance = () => {
          beku = asli();
        };
        performance.now = () => (beku ?? asli());
      },
    });
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await page.evaluate(() => window.__bekukanPerformance());
    const awal = await detikTampil(page);
    await new Promise((r) => setTimeout(r, 3300));
    const akhir = await detikTampil(page);
    assert.ok(awal - akhir >= 2, `countdown moved with Date.now: ${awal} -> ${akhir}`);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("after finishing, another candidate can register on the same phone; not before", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const LAIN = "Daftarkan peserta lain di HP ini";
    const hp1 = await daftar(page, { nama: "Budi Contoh Uji" });
    assert.equal(await page.getByRole("button", { name: LAIN }).count(), 0);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    assert.equal(await page.locator("#bilah-nama").textContent(), "Budi");
    assert.equal(await page.getByRole("button", { name: LAIN }).count(), 0);
    const token1 = await tokenDari(page);

    await selesaikanLewatApi(token1);
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
    await tekan(page, LAIN);
    await judul(page, "Ujian Seleksi Admin").waitFor();
    assert.equal(await page.getByLabel("Kode ujian").inputValue(), "UJICOBA");
    assert.equal(new URL(page.url()).searchParams.get("k"), "UJICOBA");
    assert.equal(await tokenDari(page), null);
    await tekan(page, "Lanjut");
    await judul(page, "Data diri").waitFor();
    const hp2 = await isiData(page, { nama: "Sari Contoh Uji" });
    await tekan(page, "Daftar");
    await judul(page, "Sebelum mulai").waitFor();
    const token2 = await tokenDari(page);
    assert.notEqual(token2, token1);
    const r = await pool.query(
      "select hp_norm, token::text as token, klien_id::text as klien from ujian.peserta where hp_norm = any($1) order by daftar_at",
      [[hp1.slice(1), hp2.slice(1)]],
    );
    assert.deepEqual(r.rows.map((x) => x.token), [token1, token2]);
    // Revision 3 point 2: the button also forgets the browser id, so the next person gets a fresh one.
    assert.ok(r.rows[0].klien && r.rows[1].klien && r.rows[0].klien !== r.rows[1].klien, `a fresh browser id: ${r.rows.map((x) => x.klien)}`);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    assert.equal(await page.locator("#bilah-nama").textContent(), "Sari");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("after the button, the earlier candidate's phone is refused (SUDAH_TERDAFTAR), not logged back in", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const LAIN = "Daftarkan peserta lain di HP ini";
    const hp = await daftar(page, { nama: "Budi Contoh Uji" });
    const token1 = await tokenDari(page);
    await selesaikanLewatApi(token1);
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
    await tekan(page, LAIN);
    assert.equal(await page.evaluate(() => localStorage.getItem("ujian.klien")), null, "the browser id is forgotten");
    await tekan(page, "Lanjut");
    await judul(page, "Data diri").waitFor();
    await isiData(page, { nama: "Budi Contoh Uji", hp });
    await tekan(page, "Daftar");
    await page.locator(".kotak-galat").filter({ hasText: PESAN_SUDAH_TERDAFTAR }).waitFor();
    assert.equal(await judul(page, "Data diri").isVisible(), true);
    assert.equal(await tokenDari(page), null);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a stale finished screen cannot wipe the next candidate's registration (the button reloads instead)", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const LAIN = "Daftarkan peserta lain di HP ini";
    await daftar(page, { nama: "Budi Contoh Uji" });
    const tokenA = await tokenDari(page);
    await selesaikanLewatApi(tokenA);
    await page.reload();
    await judul(page, "Terima kasih").waitFor();

    // A second tab on the same phone shows the same finished screen; person B registers there.
    const dua = await ctx.newPage();
    await dua.goto(`${dasar}/?k=UJICOBA`);
    await judul(dua, "Terima kasih").waitFor();
    await tekan(dua, LAIN);
    await tekan(dua, "Lanjut");
    await judul(dua, "Data diri").waitFor();
    await isiData(dua, { nama: "Sari Contoh Uji" });
    await tekan(dua, "Daftar");
    await judul(dua, "Sebelum mulai").waitFor();
    const tokenB = await tokenDari(dua);
    const klienB = await dua.evaluate(() => localStorage.getItem("ujian.klien"));
    assert.ok(tokenB && tokenB !== tokenA && klienB);

    // Someone presses the button in the stale first tab: nothing is deleted, the tab reloads and shows B's state
    // (a reload goes to the section intro, not to the rules screen that follows a registration).
    await tekan(page, LAIN);
    await judul(page, "Logika berhitung").waitFor(); // B's current state: the intro of the first section
    assert.equal(await tokenDari(page), tokenB);
    assert.equal(await page.evaluate(() => localStorage.getItem("ujian.klien")), klienB);
    assert.equal(await judul(page, "Data diri").count(), 0);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a registration that returns the token of a finished test lands on the finished screen", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const hp = await daftar(page);
    const token = await tokenDari(page);
    await selesaikanLewatApi(token);
    // The browser keeps its id but loses the token (e.g. the token key was cleared); the same person
    // registers again and the database returns the first token.
    await page.evaluate(() => localStorage.removeItem("ujian.token"));
    await page.goto(`${dasar}/?k=UJICOBA`);
    await judul(page, "Data diri").waitFor();
    await isiData(page, { hp });
    await tekan(page, "Daftar");
    await judul(page, "Terima kasih").waitFor();
    assert.equal(await tokenDari(page), token);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a forward jump of the phone's wall clock alone never sends the running section; it re-syncs once", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    const token = await tokenDari(page);
    let sinkron = 0;
    page.on("request", (q) => {
      if (q.url().endsWith("/rpc/ujian_mulai_bagian")) sinkron += 1;
    });
    await page.evaluate(() => {
      const asli = Date.now;
      Date.now = () => asli() + 600000;
    });
    await new Promise((r) => setTimeout(r, 2500));
    const sb = await sesiDb(token, "numerik");
    assert.equal(sb.kirim_at, null, "the section is still running");
    assert.equal(await page.locator(".soal-area").isVisible(), true);
    assert.ok((await detikTampil(page)) > 300, "the countdown is re-based on the server's answer");
    assert.equal(sinkron, 1, "one re-sync, not one per tick");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("after a wall-clock jump the 60 s warning is still announced when the server's time gets there", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    const token = await tokenDari(page);
    let sinkron = 0;
    page.on("request", (q) => {
      if (q.url().endsWith("/rpc/ujian_mulai_bagian")) sinkron += 1;
    });
    await page.evaluate(() => {
      const asli = Date.now;
      Date.now = () => asli() + 600000;
    });
    // The page saw the jump (it asked the server) and has re-based its timers on the answer.
    await tungguSampai(() => sinkron >= 1, "re-sync after the jump");
    await new Promise((r) => setTimeout(r, 800));
    assert.ok((await detikTampil(page)) > 300, "the countdown is re-based on the server's answer");
    assert.doesNotMatch(await page.locator("#waktu-umum").textContent(), /Sisa waktu/);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 296 }); // about 64 s left on the server
    await sembunyikanTab(page); // the page is visible again: syncs with the server
    await tungguSampai(async () => (await detikTampil(page)) < 70, "re-synced to the server's time");
    await tungguSampai(async () => /Sisa waktu/.test(await page.locator("#waktu-umum").textContent()), "announcement", 15000);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a wall-clock jump when the server's time really is over sends the section", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 365 }); // over, within the grace
    await page.evaluate(() => {
      const asli = Date.now;
      Date.now = () => asli() + 600000;
    });
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    const sb = await sesiDb(token, "numerik");
    assert.ok(sb.kirim_at);
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a wall-clock jump with no network for every re-sync try sends the section (the server decides)", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    const token = await tokenDari(page);
    await hook("putus", { kali: 3 });
    await page.evaluate(() => {
      const asli = Date.now;
      Date.now = () => asli() + 600000;
    });
    await judul(page, "Penalaran").waitFor({ timeout: 20000 });
    assert.ok((await sesiDb(token, "numerik")).kirim_at);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("pasangan rows are compact at 320x568 and a double tap keeps the answer", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    for (const j of ["Logika berhitung", "Penalaran"]) {
      await mulaiBagian(page, j);
      await tekan(page, "Lanjut");
      await kirim(page);
    }
    await mulaiBagian(page, "Ketelitian");
    await page.setViewportSize({ width: 320, height: 568 });
    const m = await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => {
            const baris = [...document.querySelectorAll(".pasangan")].map((e) => e.getBoundingClientRect());
            const bawahBilah = document.getElementById("bilah").getBoundingClientRect().bottom;
            r({
              layar: window.innerHeight,
              terbuka: document.querySelector("details.petunjuk")?.open,
              utuh: baris.filter((b) => b.top >= bawahBilah && b.bottom <= window.innerHeight).length,
              bawah: baris.map((b) => Math.round(b.bottom)),
              bilah: document.getElementById("bilah").getBoundingClientRect().height,
              jarak: baris[1].top - baris[0].top,
              tombol: [...document.querySelectorAll(".pasangan .pilih, .petunjuk summary, .kirim-area button")].map(
                (e) => e.getBoundingClientRect().height,
              ),
              lebar: [document.documentElement.scrollWidth, window.innerWidth],
            });
          }),
        ),
    );
    const muat = (m.layar - m.bilah) / m.jarak;
    assert.ok(muat >= 2.5, `rows below the bar: ${muat.toFixed(2)} (bar ${m.bilah}px, row pitch ${m.jarak}px)`);
    assert.equal(m.terbuka, false, "the petunjuk box starts closed");
    assert.ok(m.utuh >= 2, `full rows on the first screen: ${m.utuh} (row bottoms ${m.bawah}, screen ${m.layar}px)`);
    assert.ok(m.tombol.length >= 5 && m.tombol.every((h) => h >= 44), `tap targets: ${m.tombol}`);
    assert.ok(m.lebar[0] <= m.lebar[1], `horizontal scroll at 320 px (${m.lebar})`);
    assert.equal(await page.locator(".pasangan .label-kecil").count(), 0, "no separate label lines");
    if (process.env.UJIAN_LAYAR === "1") {
      fs.mkdirSync(path.join(AKAR, "private"), { recursive: true });
      await page.screenshot({ path: path.join(AKAR, "private/layar-pasangan-320.png") });
    }

    const baris = page.locator(".pasangan");
    const sama = baris.nth(0).getByRole("button", { name: "Sama" });
    const beda = baris.nth(0).getByRole("button", { name: "Beda" });
    await sama.dblclick();
    assert.equal(await sama.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Terjawab 1 dari 2");
    await sama.click();
    assert.equal(await sama.getAttribute("aria-pressed"), "true", "tapping the chosen button again keeps it");
    await beda.click();
    assert.equal(await beda.getAttribute("aria-pressed"), "true");
    assert.equal(await sama.getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Terjawab 1 dari 2");
    const token = await tokenDari(page);
    await kirim(page);
    await judul(page, "Rekap dan pengarsipan").waitFor();
    assert.deepEqual((await jawabanDb(token)).ct1.jawaban, { sama: false });
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the service worker serves the shell offline and never caches API calls", async () => {
    const { ctx, page, galat } = await halamanBaru({ sw: true });
    await page.goto(`${dasar}/?k=UJICOBA`);
    await judul(page, "Data diri").waitFor();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await tungguSampai(() => page.evaluate(() => !!navigator.serviceWorker.controller), "page controlled by the worker");
    const disimpan = await page.evaluate(async () => {
      const hasil = [];
      for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) hasil.push(r.url);
      return hasil;
    });
    assert.ok(disimpan.some((u) => u.endsWith("/app.js")), JSON.stringify(disimpan));
    assert.ok(!disimpan.some((u) => u.includes("/rest/")), JSON.stringify(disimpan));

    await ctx.setOffline(true);
    await page.goto(`${dasar}/`);
    await judul(page, "Ujian Seleksi Admin").waitFor();
    await ctx.setOffline(false);
    assert.deepEqual(galat, []);
    await ctx.close();
  });
});

// ---------------------------------------------------------------------------------------------------------
// Revision 4: the test keeps working while the phone is offline for a while
// ---------------------------------------------------------------------------------------------------------

const TEKS_KIRIM_MENUNGGU =
  "Belum ada sambungan internet. Jawaban Anda sudah tersimpan di HP ini dan akan terkirim otomatis begitu tersambung. Jangan tutup halaman ini.";
// Revision 5 point 4: the wording no longer claims that the clock is not running.
const TEKS_MULAI_MENUNGGU = "Belum ada sambungan internet. Bagian ini terbuka otomatis begitu tersambung.";
const TEKS_LURING = "Offline: jawaban tersimpan di HP ini";

/** Waits until the service worker controls the page, so a reload works without a connection. */
async function tungguSw(page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await tungguSampai(() => page.evaluate(() => !!navigator.serviceWorker.controller), "page controlled by the worker");
}

/** The phone's stored copy of the running section (null when there is none). */
const salinanDari = (page, token) => page.evaluate((t) => JSON.parse(localStorage.getItem(`ujian.sesi.${t}`)), token);

/** Every stored copy or draft key of this token. */
const kunciPeserta = (page, token) =>
  page.evaluate(
    (t) => Object.keys(localStorage).filter((k) => k.startsWith(`ujian.sesi.${t}`) || k.startsWith(`ujian.draf.${t}.`)),
    token,
  );

/** Moves the page's wall clock forward (as if the phone had been offline that long). */
const majukanJam = (page, ms) =>
  page.evaluate((x) => {
    const asli = Date.now;
    Date.now = () => asli() + x;
  }, ms);

describe("revision 4: offline", () => {
  test("offline past the deadline: the frozen section is sent once the connection is back, late and scored", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    await ctx.setOffline(true);
    // The server's deadline passes by 5 minutes while the phone is offline, and so does the phone's clock.
    await hook("geser-waktu", { token, bagian: "numerik", detik: 360 + 300 });
    await majukanJam(page, 600000);
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator("#tirai").isVisible(), true, "answers are frozen while the send waits");
    assert.equal((await sesiDb(token, "numerik")).kirim_at, null);
    await ctx.setOffline(false);
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Mulai bagian ini", exact: true }).waitFor();
    const sb = await sesiDb(token, "numerik");
    assert.ok(sb.kirim_at);
    assert.ok(sb.telat_detik >= 300 && sb.telat_detik <= 320, `telat_detik ${sb.telat_detik}`);
    const j = await jawabanDb(token);
    assert.deepEqual(j.cn1.jawaban, { pilih: 1 });
    assert.equal(Number(j.cn1.poin), 1);
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a reload without a connection re-opens the running section from the phone's copy, re-based once online", async () => {
    const { ctx, page, galat } = await halamanBaru({ sw: true });
    await daftar(page);
    await tungguSw(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "6");
    await tekan(page, "Lanjut");
    const token = await tokenDari(page);
    // The server's clock moves on 100 s and the page syncs: the copy's deadline follows the server.
    await hook("geser-waktu", { token, bagian: "numerik", detik: 100 });
    await sembunyikanTab(page);
    await tungguSampai(async () => (await detikTampil(page)) <= 262, "synced with the server");
    await tungguSampai(async () => (await salinanDari(page, token))?.tenggat < Date.now() + 262000, "copy refreshed");
    const salinan = await salinanDari(page, token);
    assert.equal(salinan.kode, "numerik");
    assert.deepEqual(salinan.soal.map((x) => x.id), ["cn1", "cn2"]);

    await ctx.setOffline(true);
    await page.reload();
    await page.locator(".soal-area").waitFor({ timeout: 15000 });
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 2 dari 2");
    const harapan = Math.ceil((salinan.tenggat - Date.now()) / 1000);
    const sisa = await detikTampil(page);
    assert.ok(Math.abs(sisa - harapan) <= 3 && sisa < 300, `countdown ${sisa}, stored deadline says ${harapan}`);
    await page.locator("#bilah-luring").filter({ hasText: TEKS_LURING }).waitFor();
    await tekan(page, "Kembali");
    assert.match(await page.locator("label.opsi.dipilih").textContent(), /^[A-D]6$/);

    // While offline the server's clock moves on another 60 s; back online the countdown is re-based on it.
    await hook("geser-waktu", { token, bagian: "numerik", detik: 60 });
    await ctx.setOffline(false);
    await tungguSampai(async () => (await detikTampil(page)) <= 202, "re-based on the server's time", 15000);
    await tungguSampai(async () => !(await page.locator("#bilah-luring").isVisible()), "offline notice removed");
    await tekan(page, "Lanjut");
    await kirim(page);
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    const j = await jawabanDb(token);
    assert.deepEqual(j.cn1.jawaban, { pilih: 2 });
    assert.equal((await sesiDb(token, "numerik")).pindah_tab, 2, "one tab switch plus one for the reload");
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a reload without a connection after the local time is over waits, then sends by itself", async () => {
    const { ctx, page, galat } = await halamanBaru({ sw: true });
    await daftar(page);
    await tungguSw(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    assert.ok(await salinanDari(page, token), "the running section has a copy on the phone");
    await ctx.setOffline(true);
    // As if the phone had been closed past the deadline: the copy's deadline is over, and so is the server's
    // (within the grace).
    await hook("geser-waktu", { token, bagian: "numerik", detik: 365 });
    await page.evaluate((t) => {
      const k = `ujian.sesi.${t}`;
      const v = JSON.parse(localStorage.getItem(k));
      v.tenggat = Date.now() - 5000;
      localStorage.setItem(k, JSON.stringify(v));
    }, token);
    await page.reload();
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    assert.equal((await sesiDb(token, "numerik")).kirim_at, null);
    await ctx.setOffline(false);
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    const sb = await sesiDb(token, "numerik");
    assert.ok(sb.kirim_at);
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the browser's online event retries a waiting send at once", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    await tekan(page, "Lanjut");
    const token = await tokenDari(page);
    let gagal = 0;
    page.on("requestfailed", (q) => {
      if (q.url().endsWith("/rpc/ujian_kirim_bagian")) gagal += 1;
    });
    await ctx.setOffline(true);
    await kirim(page);
    // Tries at about 0, 1, 3 and 7 s; after the fourth failure the next pause is 8 s.
    await tungguSampai(() => gagal >= 4, "four failed sends", 15000);
    await new Promise((r) => setTimeout(r, 300));
    const t = Date.now();
    await ctx.setOffline(false);
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    const ms = Date.now() - t;
    assert.ok(ms < 3000, `sent ${ms} ms after the connection came back (the pause had about 7.7 s left)`);
    assert.ok((await sesiDb(token, "numerik")).kirim_at);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("more than 30 minutes late: the section is over, and the copy and the draft are gone", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    await ctx.setOffline(true);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 360 + 1900 });
    await majukanJam(page, 3000000);
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    assert.ok(await salinanDari(page, token), "the copy is kept while the send waits");
    assert.ok(await page.evaluate((t) => localStorage.getItem(`ujian.draf.${t}.numerik`), token), "and the draft");
    await ctx.setOffline(false);
    await judul(page, "Waktu bagian ini sudah lewat").waitFor({ timeout: 15000 });
    assert.equal(await page.locator("#tirai").isVisible(), false);
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(await jawabanDb(token), {});
    await tekan(page, "Lanjut");
    await judul(page, "Penalaran").waitFor();
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("\"Daftarkan peserta lain di HP ini\" leaves no copy or draft of the previous candidate", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    assert.ok(await salinanDari(page, token), "the running section has a copy on the phone");
    await selesaikanLewatApi(token);
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
    assert.deepEqual(await kunciPeserta(page, token), [], "the finished screen leaves no copy");
    // A copy written late (e.g. by another tab of this phone) is removed by the button as well.
    await page.evaluate((t) => {
      localStorage.setItem(`ujian.sesi.${t}`, JSON.stringify({ kode: "tulis" }));
      localStorage.setItem(`ujian.draf.${t}.tulis`, "{}");
    }, token);
    await tekan(page, "Daftarkan peserta lain di HP ini");
    await judul(page, "Ujian Seleksi Admin").waitFor();
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.equal(await tokenDari(page), null);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the top bar says offline while the background sync fails; answering stays possible", async () => {
    const { ctx, page, galat } = await halamanBaru({ init: () => (window.__ujianSinkronMs = 1000) });
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    const token = await tokenDari(page);
    assert.equal(await page.locator("#bilah-luring").isVisible(), false);
    await ctx.setOffline(true);
    await page.locator("#bilah-luring").filter({ hasText: TEKS_LURING }).waitFor({ timeout: 10000 });
    await tungguSampai(async () => (await page.locator("#umum").textContent()) === TEKS_LURING, "announced");
    await pilih(page, "5");
    assert.equal(await page.locator("label.opsi.dipilih").count(), 1);
    const draf = await page.evaluate((t) => JSON.parse(localStorage.getItem(`ujian.draf.${t}.numerik`)), token);
    assert.deepEqual(draf.jawaban.cn1, { pilih: 1 });
    await ctx.setOffline(false);
    await tungguSampai(async () => !(await page.locator("#bilah-luring").isVisible()), "notice removed after a successful sync");
    assert.equal(await page.locator(".soal-area").isVisible(), true);
    await tekan(page, "Lanjut");
    await kirim(page);
    await judul(page, "Penalaran").waitFor();
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("starting a section without a connection waits with the clock stopped and starts by itself", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await judul(page, "Logika berhitung").waitFor();
    const token = await tokenDari(page);
    await ctx.setOffline(true);
    await tekan(page, "Mulai bagian ini");
    await page.getByText(TEKS_MULAI_MENUNGGU, { exact: true }).waitFor({ timeout: 10000 });
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(await sesiDb(token, "numerik"), undefined, "the section's clock has not started");
    await ctx.setOffline(false);
    await page.locator(".soal-area").waitFor({ timeout: 15000 });
    const sisa = await detikTampil(page);
    assert.ok(sisa >= 358, `the full time: ${sisa}`);
    assert.ok(await salinanDari(page, token), "the opened section has a copy on the phone");
    assert.deepEqual(galat, []);
    await ctx.close();
  });
});

// ---------------------------------------------------------------------------------------------------------
// Revision 5: fixes from the re-check of revision 4
// ---------------------------------------------------------------------------------------------------------

/** Waits until the page shows the questions or the frozen send overlay; returns which one ("soal"/"tirai"). */
async function soalAtauTirai(page, ms = 15000) {
  return tungguSampai(
    () =>
      page.evaluate(() =>
        document.querySelector(".soal-area") ? "soal" : !document.getElementById("tirai").hidden ? "tirai" : null,
      ),
    "questions or the send overlay",
    ms,
  );
}

/** Waits until one of the given level-1 headings is shown; returns its text. */
async function salahSatuJudul(page, daftarJudul, ms = 15000) {
  return tungguSampai(
    () =>
      page.evaluate((d) => {
        const t = document.querySelector("#utama h1")?.textContent ?? "";
        return d.includes(t) ? t : null;
      }, daftarJudul),
    `one of the headings ${daftarJudul.join(" / ")}`,
    ms,
  );
}

const blokir = (rute) => rute.abort("internetdisconnected");

describe("revision 5", () => {
  test("point 1: a section whose send reached the server is not re-opened for editing by an offline reload", async () => {
    const { ctx, page, galat } = await halamanBaru({ sw: true });
    await daftar(page);
    await tungguSw(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    await tekan(page, "Lanjut");
    const token = await tokenDari(page);
    // Every send reaches the server and is stored there, but its answer is lost on the way back.
    await hook("putus", { kali: 1000, setelah: true });
    await kirim(page);
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    await tungguSampai(async () => (await sesiDb(token, "numerik"))?.kirim_at, "the send reached the server");
    await ctx.setOffline(true);
    await hook("putus", { kali: 0 });
    await page.reload();
    assert.equal(await soalAtauTirai(page), "tirai", "the reload must not show the questions for editing");
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator(".soal-area").count(), 0);
    assert.equal((await salinanDari(page, token))?.dikirim, true, "the copy records that the send has started");
    await ctx.setOffline(false);
    assert.equal(await salahSatuJudul(page, ["Penalaran", "Waktu bagian ini sudah lewat"]), "Penalaran");
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 1: a send that has not got through yet is not re-opened for editing by a reload either", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    await tekan(page, "Lanjut");
    const token = await tokenDari(page);
    const kiriman = [];
    page.on("request", (q) => {
      if (q.url().endsWith("/rpc/ujian_kirim_bagian")) kiriman.push(q.postDataJSON());
    });
    await page.route("**/rest/v1/rpc/ujian_kirim_bagian", blokir);
    await kirim(page);
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    // ujian_status answers after the reload (the section is still running on the server); only sends fail.
    await page.reload();
    assert.equal(await soalAtauTirai(page), "tirai", "the reload must not show the questions for editing");
    await page.locator("#tirai-teks").filter({ hasText: TEKS_KIRIM_MENUNGGU }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator(".soal-area").count(), 0);
    await page.unroute("**/rest/v1/rpc/ujian_kirim_bagian", blokir);
    assert.equal(await salahSatuJudul(page, ["Penalaran", "Waktu bagian ini sudah lewat"]), "Penalaran");
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });
    assert.ok(kiriman.length >= 2);
    for (const k of kiriman) assert.deepEqual(k.p_jawaban, { cn1: { pilih: 1 } }, "every try sends the same answers");
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 2: a sync answering BAGIAN_SALAH for a section already stored sends it and goes on, not 'too late'", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "6");
    const token = await tokenDari(page);
    // The section's answers are already stored (an earlier send whose answer was lost, another tab).
    const r = await rpc("ujian_kirim_bagian", { p_token: token, p_bagian: "numerik", p_jawaban: { cn1: { pilih: 2 } }, p_pindah_tab: 0 });
    assert.equal(r.ok, true);
    let kirimDicoba = 0;
    page.on("request", (q) => {
      if (q.url().endsWith("/rpc/ujian_kirim_bagian")) kirimDicoba += 1;
    });
    await sembunyikanTab(page); // the sync on return answers BAGIAN_SALAH
    assert.equal(await salahSatuJudul(page, ["Penalaran", "Waktu bagian ini sudah lewat"]), "Penalaran");
    assert.equal(kirimDicoba, 1, "the section was sent once after the sync");
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 2 }, "the stored answers stand");
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 2: 'too late' is shown only after the send itself is refused", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 360 + 1900 });
    const kiriman = [];
    page.on("request", (q) => {
      if (q.url().endsWith("/rpc/ujian_kirim_bagian")) kiriman.push(q.postDataJSON());
    });
    await sembunyikanTab(page); // the sync answers BAGIAN_SALAH: more than 30 minutes late
    assert.equal(await salahSatuJudul(page, ["Penalaran", "Waktu bagian ini sudah lewat"]), "Waktu bagian ini sudah lewat");
    assert.equal(kiriman.length, 1, "the answers were offered to the server first");
    assert.deepEqual(kiriman[0].p_jawaban, { cn1: { pilih: 1 } });
    assert.deepEqual(await jawabanDb(token), {}, "refused: nothing stored");
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 3: status answers but the section call does not: the section opens from the copy and syncs in the background", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    await tekan(page, "Lanjut");
    const token = await tokenDari(page);
    assert.ok(await salinanDari(page, token), "the running section has a copy on the phone");
    await page.route("**/rest/v1/rpc/ujian_mulai_bagian", blokir);
    await page.reload();
    await page.locator(".soal-area").waitFor({ timeout: 8000 });
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 2 dari 2");
    const sisa = await detikTampil(page);
    assert.ok(sisa > 300 && sisa <= 360, `countdown from the copy: ${sisa}`);
    await page.locator("#bilah-luring").filter({ hasText: TEKS_LURING }).waitFor();
    await tekan(page, "Kembali");
    assert.match(await page.locator("label.opsi.dipilih").textContent(), /^[A-D]5$/);
    // The connection comes back: the background sync gets through and the notice goes.
    await hook("geser-waktu", { token, bagian: "numerik", detik: 100 });
    await page.unroute("**/rest/v1/rpc/ujian_mulai_bagian", blokir);
    await tungguSampai(async () => !(await page.locator("#bilah-luring").isVisible()), "offline notice removed", 15000);
    await tungguSampai(async () => (await detikTampil(page)) <= 262, "re-based on the server's time");
    await tekan(page, "Lanjut");
    await kirim(page);
    await judul(page, "Penalaran").waitFor({ timeout: 15000 });
    assert.deepEqual((await jawabanDb(token)).cn1.jawaban, { pilih: 1 });
    assert.equal((await sesiDb(token, "numerik")).pindah_tab, 1, "the reload counts as leaving once");
    assert.deepEqual(await kunciPeserta(page, token), []);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 3: with the phone clock ahead, a failed section call does not send a section the server still runs", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    // The phone's clock jumps 10 minutes ahead while the page is closed; ujian_status still answers.
    await ctx.addInitScript(() => {
      const asli = Date.now;
      Date.now = () => asli() + 600000;
    });
    await page.route("**/rest/v1/rpc/ujian_mulai_bagian", blokir);
    await page.reload();
    await page.locator(".soal-area").waitFor({ timeout: 8000 });
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal((await sesiDb(token, "numerik")).kirim_at, null, "the section must not be sent");
    assert.equal(await soalAtauTirai(page), "soal", "the questions stay open");
    const sisa = await detikTampil(page);
    assert.ok(sisa > 300 && sisa <= 360, `countdown from the status answer, not the phone clock: ${sisa}`);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 3: a failed section call counts down from the time ujian_status gave, not from the copy", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    const token = await tokenDari(page);
    // No sync gets through from here on, so the copy keeps its full deadline (about 355 s away).
    await page.route("**/rest/v1/rpc/ujian_mulai_bagian", blokir);
    await hook("geser-waktu", { token, bagian: "numerik", detik: 300 }); // about 60 s left on the server
    await page.reload();
    await page.locator(".soal-area").waitFor({ timeout: 8000 });
    const sisa = await detikTampil(page);
    assert.ok(sisa > 30 && sisa <= 60, `the server said about 60 s; shown ${sisa}`);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 3: a section call that fails slowly does not add its waiting time to the countdown", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    await pilih(page, "5");
    // The section call hangs for 8 s and then drops (a slow timeout on a weak signal); ujian_status answers.
    const lambat = async (route) => {
      await new Promise((r) => setTimeout(r, 8000));
      await route.abort();
    };
    await page.route("**/rest/v1/rpc/ujian_mulai_bagian", lambat);
    await page.reload();
    await page.locator(".soal-area").waitFor({ timeout: 20000 });
    const sisa = await detikTampil(page);
    // 360 s section, opened a moment before the reload, plus 8 s of waiting: the server has at most 352 s.
    assert.ok(sisa > 330 && sisa <= 352, `the 8 s of waiting must be taken off: shown ${sisa}`);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a question that is not the last one shows no stray text under its buttons", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await mulaiBagian(page, "Logika berhitung");
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 1 dari 2");
    assert.doesNotMatch(await page.locator("main").innerText(), /null|undefined/, "first render");
    await tekan(page, "Lanjut");
    await tekan(page, "Kembali");
    assert.equal(await page.locator("#bilah-posisi").textContent(), "Soal 1 dari 2");
    assert.doesNotMatch(await page.locator("main").innerText(), /null|undefined/, "after moving between questions");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("point 4: a start whose answer was lost says only that the section opens when connected, and opens by itself", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await daftar(page);
    await tekan(page, "Mulai ujian");
    await judul(page, "Logika berhitung").waitFor();
    const token = await tokenDari(page);
    // The start reaches the server (its clock runs) but the first three answers are lost.
    await hook("putus", { kali: 3, setelah: true });
    await tekan(page, "Mulai bagian ini");
    await page.getByText(TEKS_MULAI_MENUNGGU, { exact: true }).waitFor({ timeout: 10000 });
    assert.ok((await sesiDb(token, "numerik"))?.mulai_at, "the clock is running on the server");
    assert.equal(await page.getByText("Waktu bagian ini belum berjalan", { exact: false }).count(), 0);
    await page.locator(".soal-area").waitFor({ timeout: 15000 });
    assert.ok((await detikTampil(page)) <= 356, "the server's clock, not a fresh one");
    assert.ok(await salinanDari(page, token), "the opened section has a copy on the phone");
    assert.deepEqual(galat, []);
    await ctx.close();
  });
});

// ---------------------------------------------------------------------------------------------------------
// The Excel practice test (web/excel/): a page of its own, linked from the finished screen
// ---------------------------------------------------------------------------------------------------------

const alamatExcel = (p, nama) => `${dasar}/excel/?p=${p}&n=${encodeURIComponent(nama)}`;
const sel = (page, r, c) => page.locator(`td[data-r="${r}"][data-c="${c}"]`);
const lembar = (page, nama) => page.locator(`.tab button[data-s="${nama}"]`).click();
const alat = (page, nama) => page.locator(`.alat button[data-b="${nama}"]`).click();

/** From the start screen of the Excel page (name already filled in) to the running worksheet. */
async function mulaiExcel(page) {
  await page.getByRole("button", { name: "Lanjut ke pengumuman" }).click();
  await page.locator("#siap").check();
  await page.locator("#gas").click();
  await page.locator("#kerja").waitFor();
}

/** Selects the cell (0-based row and column, row 0 is the header), types into the formula bar, presses Enter. */
async function ketikSel(page, r, c, teks) {
  await sel(page, r, c).click();
  await page.locator("#fx").fill(teks);
  await page.locator("#fx").press("Enter");
}

/** The shown text of every cell of the open sheet, row by row. */
const isiLembar = (page) =>
  page.locator("#wadah tbody tr").evaluateAll((baris) => baris.map((tr) => [...tr.querySelectorAll("td")].map((t) => t.textContent)));

/** The finished code, once the page has made it. */
async function kodeHasil(page) {
  await page.locator("#akhir").waitFor();
  return tungguSampai(async () => {
    const v = await page.locator("#kode").inputValue();
    return v.startsWith("TESEXCEL") ? v : null;
  }, "result code");
}

/** A TCP relay to the test server that can be cut, so that the service worker's own requests fail too. */
async function perantara() {
  const tujuan = Number(new URL(dasar).port);
  const soket = new Set();
  const s = net.createServer((masuk) => {
    const keluar = net.connect(tujuan, "127.0.0.1");
    for (const x of [masuk, keluar]) {
      soket.add(x);
      x.on("error", () => {});
      x.on("close", () => soket.delete(x));
    }
    masuk.pipe(keluar).pipe(masuk);
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${s.address().port}`,
    putus() {
      if (s.listening) s.close();
      for (const x of soket) x.destroy();
    },
  };
}

describe("tes praktik Excel", () => {
  test("two candidates on one phone get separate work on the Excel page", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const A = alamatExcel("aaaa1111", "Budi Pertama");
    await page.goto(A);
    assert.equal(await page.locator("#nama").inputValue(), "Budi Pertama");
    await mulaiExcel(page);
    await page.locator("#selesai").click();
    await page.locator("#ya").click();
    const kodeA = await kodeHasil(page);

    await page.goto(alamatExcel("bbbb2222", "Sari Kedua"));
    assert.equal(await page.locator("#akhir").isVisible(), false, "the first candidate's finished screen");
    assert.equal(await page.locator("#awal").isVisible(), true);
    assert.equal(await page.locator("#nama").inputValue(), "Sari Kedua");

    await page.goto(A);
    assert.equal(await kodeHasil(page), kodeA);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a reload is not taken for another tab; a real second tab is", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const alamat = alamatExcel("cccc3333", "Peserta Muat Ulang");
    await page.goto(alamat);
    await mulaiExcel(page);
    for (let i = 1; i <= 6; i++) {
      await page.reload();
      await page.locator("#kerja").waitFor();
      const awal = await page.locator("#jam").textContent();
      await tungguSampai(async () => (await page.locator("#jam").textContent()) !== awal, `timer runs after reload ${i}`, 3000);
      assert.equal(await page.locator("#lain").isVisible(), false, `overlay after reload ${i}`);
    }
    // The write of the page being left can reach the reloaded page late. Headless Chromium does not do that
    // on its own, so the event is delivered here, within the first seconds after the load: what it carries
    // has the tab id of the page that was just left.
    const lama = await page.evaluate(() => sessionStorage.getItem("tes-excel-tab"));
    await page.reload();
    await page.locator("#kerja").waitFor();
    await page.evaluate((tab) => {
      const key = Object.keys(localStorage).find((k) => k.startsWith("tes-excel-2"));
      const newValue = JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), tab });
      dispatchEvent(new StorageEvent("storage", { key, newValue }));
    }, lama);
    assert.equal(await page.locator("#lain").isVisible(), false, "a late write of the page that was left");

    const dua = await ctx.newPage();
    await dua.goto(alamat);
    await dua.locator("#kerja").waitFor();
    await ketikSel(dua, 1, 8, "contoh");
    await page.locator("#lain").waitFor({ timeout: 5000 });
    assert.equal(await dua.locator("#lain").isVisible(), false);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("fill down after Enter copies the entry just made; on an empty cell it only says so", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("dddd4444", "Peserta Isi Bawah"));
    await mulaiExcel(page);
    const sebelum = await isiLembar(page);
    await ketikSel(page, 1, 6, "=E2*F2");
    assert.equal(await page.locator("#alamat").textContent(), "G3");
    await alat(page, "isi");

    // Qty x Harga of the twenty data rows, in the order the sheet starts with.
    const jumlah = [
      "70.000", "220.000", "84.000", "48.000", "350.000", "190.000", "54.000", "65.000", "250.000", "220.000",
      "180.000", "55.000", "72.000", "425.000", "50.000", "72.000", "87.500", "135.000", "250.000", "76.000",
    ];
    const harap = sebelum.map((baris, r) => baris.map((v, c) => (c === 6 && r >= 1 && r <= 20 ? jumlah[r - 1] : v)));
    assert.deepEqual(await isiLembar(page), harap);

    await sel(page, 4, 7).click(); // H5: an empty note, nothing just entered
    await alat(page, "isi");
    assert.match(await page.locator("#status").textContent(), /^Sel ini kosong/);
    assert.deepEqual(await isiLembar(page), harap);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("fill down takes the cell just entered only while the cursor has not been moved", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("a1a1a1a1", "Peserta Sel Lama"));
    await mulaiExcel(page);
    await ketikSel(page, 1, 3, "Transport");
    await sel(page, 8, 2).click(); // C9
    await sel(page, 2, 3).click(); // D3
    await alat(page, "isi");
    const kategori = (await isiLembar(page)).slice(1, 21).map((b) => b[3]);
    assert.deepEqual(kategori, ["Transport", ...Array(19).fill("Perlengkapan Kantor")]);

    // An entry that was undone is not what Ctrl+D copies. Notes (column H) are empty from H4 down.
    const sebelum = await isiLembar(page);
    await ketikSel(page, 3, 7, "sementara");
    await page.locator("#fx").press("Control+z");
    await page.locator("#fx").press("Control+d");
    assert.match(await page.locator("#status").textContent(), /^Sel ini kosong/);
    assert.deepEqual(await isiLembar(page), sebelum);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("an undone entry is not filled down over the values below", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("a2a2a2a2", "Peserta Batal Isi"));
    await mulaiExcel(page);
    await ketikSel(page, 3, 3, "sementara"); // D4 is empty at the start; the cursor moves to D5
    await page.locator("#fx").press("Control+z");
    await page.locator("#fx").press("Control+d");
    assert.equal(await sel(page, 3, 3).textContent(), "");
    assert.equal(await sel(page, 4, 3).textContent(), "Transportasi");
    // Ctrl+D then works from D5, where the cursor is.
    assert.equal(await sel(page, 5, 3).textContent(), "Transportasi");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a fill down with no row below leaves the cursor where the screen shows it", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("a3a3a3a3", "Peserta Baris Akhir"));
    await mulaiExcel(page);
    await ketikSel(page, 20, 7, "akhir"); // H21, the last data row
    await alat(page, "isi");
    await page.locator("#fx").fill("Z");
    await page.locator("#fx").press("Enter");
    assert.equal(await sel(page, 20, 7).textContent(), "akhir");
    assert.equal(await sel(page, 21, 7).textContent(), "Z");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a duplicated tab, which copies sessionStorage, is another tab", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("a4a4a4a4", "Peserta Tab Ganda"));
    await mulaiExcel(page);
    const [dua] = await Promise.all([ctx.waitForEvent("page"), page.evaluate(() => void window.open(location.href))]);
    await dua.locator("#kerja").waitFor();
    await page.waitForTimeout(3500);
    await ketikSel(dua, 1, 8, "contoh");
    await page.locator("#lain").waitFor({ timeout: 5000 });
    assert.equal(await dua.locator("#lain").isVisible(), false);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a stale page that still shows the running test cannot reopen a finished one", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const alamat = alamatExcel("a5a5a5a5", "Peserta Halaman Lama");
    // This page never hears of the other one, like a tab the phone had frozen.
    await page.addInitScript(() => addEventListener("storage", (e) => e.stopImmediatePropagation(), true));
    await page.goto(alamat);
    await mulaiExcel(page);
    const dua = await ctx.newPage();
    await dua.goto(alamat);
    await dua.locator("#kerja").waitFor();
    await dua.locator("#selesai").click();
    await dua.locator("#ya").click();
    const kode = await kodeHasil(dua);

    assert.equal(await page.locator("#kerja").isVisible(), true, "still the running test");
    await ketikSel(page, 1, 8, "terlambat");
    const tersimpan = await dua.evaluate(() => JSON.parse(localStorage.getItem("tes-excel-2:a5a5a5a5")));
    assert.ok(tersimpan.end, "the stored test is still finished");
    assert.equal(tersimpan.kode, kode);
    assert.equal(await kodeHasil(page), kode);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("an entry starting with plus or minus is a formula only when it reads as one", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("a6a6a6a6", "Peserta Tanda"));
    await mulaiExcel(page);
    const kasus = [
      ["+E2*F2", "70.000"], // 2 x 35000
      ["-(E2-F2)", "34.998"], // -(2 - 35000)
      ["- A4 kertas", "- A4 kertas"],
      ["+Rp5.000", "+Rp5.000"],
      ["-70.000", "-70.000"],
    ];
    for (const [i, [ketik]] of kasus.entries()) await ketikSel(page, i + 1, 8, ketik);
    const tampil = (await isiLembar(page)).slice(1, kasus.length + 1).map((b) => b[8]);
    assert.deepEqual(tampil, kasus.map(([, harap]) => harap));
    assert.match(await sel(page, 5, 8).getAttribute("class"), /(^| )n( |$)/, "-70.000 is a number (right-aligned)");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the bare address resumes the candidate who last used the phone", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("aaaa1111", "Budi"));
    await mulaiExcel(page);
    await ketikSel(page, 1, 8, "pekerjaan Budi");
    await page.goto(`${dasar}/excel/`);
    assert.equal(await page.locator("#kerja").isVisible(), true, "the running test, not the start screen");
    assert.equal(await page.locator("#awal").isVisible(), false);
    assert.equal(await page.locator("#siapa").textContent(), "Budi");
    assert.equal(await sel(page, 1, 8).textContent(), "pekerjaan Budi");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("formulas: a leading plus, SUMPRODUCT over a condition, and percentages typed or computed", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("eeee5555", "Peserta Rumus"));
    await mulaiExcel(page);
    await ketikSel(page, 1, 8, "+E2*F2");
    assert.equal(await sel(page, 1, 8).textContent(), "70.000");
    // Kebersihan rows of DATA (the comparison ignores case): NK-018 3 x 18000 = 54000,
    // NK-004 2 x 27500 = 55000, NK-002 ("kebersihan") 6 x 12000 = 72000; together 181000.
    await ketikSel(page, 2, 8, '=SUMPRODUCT((Data!D2:D21="Kebersihan")*Data!E2:E21*Data!F2:F21)');
    assert.equal(await sel(page, 2, 8).textContent(), "181.000");
    await lembar(page, "Rekap");
    await ketikSel(page, 1, 2, "24,4");
    assert.equal(await sel(page, 1, 2).textContent(), "24,4%");
    await ketikSel(page, 2, 2, "=1/4");
    assert.equal(await sel(page, 2, 2).textContent(), "25%");
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("sorting the Rekap sheet leaves the TOTAL row where it is", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(alamatExcel("ffff6666", "Peserta Urut"));
    await mulaiExcel(page);
    await lembar(page, "Rekap");
    const kolomA = async () => (await isiLembar(page)).slice(1, 6).map((b) => b[0]);
    await sel(page, 1, 0).click();
    await alat(page, "az");
    assert.deepEqual(await kolomA(), ["Kebersihan", "Perawatan", "Perlengkapan Kantor", "Transport", "TOTAL"]);
    await alat(page, "za");
    assert.deepEqual(await kolomA(), ["Transport", "Perlengkapan Kantor", "Perawatan", "Kebersihan", "TOTAL"]);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("the finished screen links to the Excel page with an id of the candidate, never the token", async () => {
    const hasil = [];
    for (const nama of ["Budi Contoh Tautan", "Sari Contoh Tautan"]) {
      const { ctx, page, galat } = await halamanBaru();
      await daftar(page, { nama });
      const token = await tokenDari(page);
      await selesaikanLewatApi(token);
      await page.reload();
      await judul(page, "Terima kasih").waitFor();
      const tautan = page.getByRole("link", { name: "Buka tes praktik Excel" });
      const href = await tautan.getAttribute("href");
      const m = /^excel\/\?p=([0-9a-f]{8})&n=([^&]+)$/.exec(href);
      assert.ok(m, `href "${href}"`);
      assert.equal(new URLSearchParams(href.slice(href.indexOf("?"))).get("n"), nama);
      assert.ok(!href.includes(token) && !href.includes(token.replaceAll("-", "")), "the token is not in the address");
      assert.doesNotMatch(await page.locator("main").textContent(), /\d/, "no digit on the finished screen");
      hasil.push(m[1]);
      await tautan.click();
      await page.waitForURL(/\/excel\/\?p=/);
      assert.equal(await page.title(), "Tes praktik Excel");
      assert.equal(await page.locator("#nama").inputValue(), nama);
      assert.deepEqual(galat, []);
      await ctx.close();
    }
    assert.notEqual(hasil[0], hasil[1]);
  });

  test("with the service worker, the Excel page and its engine reload without a connection", async () => {
    const jalur = await perantara();
    const { ctx, page, galat } = await halamanBaru({ sw: true });
    try {
      await page.goto(`${jalur.url}/?k=UJICOBA`);
      await judul(page, "Data diri").waitFor();
      await tungguSw(page);
      await page.goto(`${jalur.url}/excel/?p=abab7777&n=Peserta%20Luring`);
      assert.equal(await page.title(), "Tes praktik Excel");
      await mulaiExcel(page);

      jalur.putus(); // setOffline alone does not reach the worker's own requests
      await ctx.setOffline(true);
      await page.reload();
      assert.equal(await page.title(), "Tes praktik Excel");
      assert.equal(await page.evaluate(() => typeof HyperFormula !== "undefined"), true);
      await page.locator("#kerja").waitFor();
      assert.deepEqual(galat, []);
    } finally {
      jalur.putus();
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Revision 7: the visit log (?u=TAG links, ujian_catat)
// ---------------------------------------------------------------------------------------------------------

describe("revision 7: visit log", () => {
  const RUTE = "**/rest/v1/rpc/ujian_catat";
  const simpanan = (page, kunci) => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), kunci);
  const kunjungan = async (klien) =>
    (await pool.query(
      `select kejadian, tanda, klien_id::text as klien, user_agent, layar, gelombang from ujian.kunjungan
        where klien_id = $1 order by id`, [klien])).rows;

  // Only a tag that an invitation of the batch carries is stored.
  const TANDA = ["ab12", "ef56", "gh78", "cd34", "aaaa11", "bbbb22"];
  before(async () => {
    for (const [i, t] of TANDA.entries()) {
      await pool.query("insert into ujian.undangan (gelombang, hp_norm, tanda) values ('UJICOBA', $1, $2)",
        [`8128000000${i}`, t]);
    }
  });
  after(async () => {
    await pool.query("delete from ujian.undangan where gelombang = 'UJICOBA' and tanda = any($1)", [TANDA]);
  });

  /** Registers through the personal link of `tanda`, finishes the test, and stops on the finished screen. */
  async function sampaiSelesai(page, tanda, data) {
    await page.goto(`${dasar}/?k=UJICOBA&u=${tanda}`);
    await judul(page, "Data diri").waitFor();
    await tungguKunjungan(page, 1);
    await isiData(page, data);
    await tekan(page, "Daftar");
    await judul(page, "Sebelum mulai").waitFor();
    await selesaikanLewatApi(await tokenDari(page));
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
  }

  /** The rows of this phone's browser id, once there are `n` of them (the app does not wait for the report). */
  async function tungguKunjungan(page, n) {
    const klien = await tungguSampai(() => simpanan(page, "ujian.klien"), "browser id");
    return tungguSampai(async () => {
      const r = await kunjungan(klien);
      return r.length >= n ? r : null;
    }, `${n} visit rows`);
  }

  test("a personal link writes a 'buka' row with the tag, and the registration later has the same browser id", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(`${dasar}/?k=UJICOBA&u=ab12`);
    await judul(page, "Data diri").waitFor();
    const r = await tungguKunjungan(page, 1);
    assert.equal(r.length, 1);
    assert.equal(r[0].kejadian, "buka");
    assert.equal(r[0].tanda, "ab12");
    assert.equal(r[0].gelombang, "UJICOBA");
    assert.equal(r[0].user_agent, await page.evaluate(() => navigator.userAgent.slice(0, 300)));
    assert.match(r[0].layar, /^\d{2,5}x\d{2,5}@1$/);
    const hp = await isiData(page, { nama: "Peserta Tautan Pribadi" });
    await tekan(page, "Daftar");
    await judul(page, "Sebelum mulai").waitFor();
    const q = new URL(page.url()).searchParams;
    assert.equal(q.has("k"), false, page.url());
    assert.equal(q.has("u"), false, page.url());
    const p = await pool.query("select klien_id::text as klien from ujian.peserta where hp_norm = $1", [hp.slice(1)]);
    assert.equal(p.rows[0].klien, r[0].klien);
    const v = await pool.query("select nama_peserta from ujian.v_kunjungan where klien_id = $1", [r[0].klien]);
    assert.deepEqual(v.rows, [{ nama_peserta: "Peserta Tautan Pribadi" }]);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("without a tag, with a bad tag, or with the code typed by hand, the 'buka' row has an empty tag", async () => {
    for (const alamat of ["/?k=UJICOBA", "/?k=UJICOBA&u=A%20B!", `/?k=UJICOBA&u=${"a".repeat(20)}`, "/"]) {
      const { ctx, page, galat } = await halamanBaru();
      await page.goto(`${dasar}${alamat}`);
      if (alamat === "/") {
        await page.getByLabel("Kode ujian").fill("ujicoba");
        await tekan(page, "Lanjut");
      }
      await judul(page, "Data diri").waitFor();
      const r = await tungguKunjungan(page, 1);
      assert.deepEqual(r.map((x) => [x.kejadian, x.tanda, x.gelombang]), [["buka", "", "UJICOBA"]], alamat);
      assert.equal(await simpanan(page, "ujian.tanda"), null, alamat);
      assert.deepEqual(galat, [], alamat);
      await ctx.close();
    }
  });

  test("pressing the Excel button writes an 'excel' row with the tag, and the Excel page still opens", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(`${dasar}/?k=UJICOBA&u=ef56`);
    await judul(page, "Data diri").waitFor();
    await isiData(page);
    await tekan(page, "Daftar");
    await judul(page, "Sebelum mulai").waitFor();
    await selesaikanLewatApi(await tokenDari(page));
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
    await page.getByRole("link", { name: "Buka tes praktik Excel" }).click();
    await page.waitForURL(/\/excel\/\?p=/);
    assert.equal(await page.title(), "Tes praktik Excel");
    const r = await tungguKunjungan(page, 2);
    assert.deepEqual(r.map((x) => [x.kejadian, x.tanda, x.gelombang]), [["buka", "ef56", "UJICOBA"], ["excel", "ef56", "UJICOBA"]]);
    assert.equal(r[1].klien, r[0].klien);
    assert.equal(r[1].user_agent, r[0].user_agent);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a report that fails or never answers blocks nothing and shows no error", async () => {
    for (const cara of ["abort", "hang", "error"]) {
      const { ctx, page, galat } = await halamanBaru();
      let dicoba = 0;
      await page.route(RUTE, async (route) => {
        dicoba += 1;
        if (cara === "abort") await route.abort();
        else if (cara === "error") await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
        // "hang": never answered
      });
      await page.goto(`${dasar}/?k=UJICOBA&u=gh78`);
      await judul(page, "Data diri").waitFor({ timeout: 4000 });
      await tungguSampai(() => dicoba === 1, `${cara}: 'buka' was tried`);
      assert.equal(await page.locator(".kotak-galat:visible").count(), 0, cara);
      await isiData(page);
      await tekan(page, "Daftar");
      await judul(page, "Sebelum mulai").waitFor();
      const klien = await simpanan(page, "ujian.klien");
      await selesaikanLewatApi(await tokenDari(page));
      await page.reload();
      await judul(page, "Terima kasih").waitFor();
      await page.getByRole("link", { name: "Buka tes praktik Excel" }).click();
      await page.waitForURL(/\/excel\/\?p=/, { timeout: 4000 });
      assert.equal(await page.title(), "Tes praktik Excel", cara);
      await tungguSampai(() => dicoba === 2, `${cara}: 'excel' was tried once, 'buka' not retried`);
      assert.deepEqual(await kunjungan(klien), [], cara);
      assert.deepEqual(galat, [], cara);
      await ctx.close();
    }
  });

  test("\"Daftarkan peserta lain di HP ini\" forgets the tag of the personal link", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await page.goto(`${dasar}/?k=UJICOBA&u=cd34`);
    await judul(page, "Data diri").waitFor();
    const lama = await tungguKunjungan(page, 1);
    await isiData(page);
    await tekan(page, "Daftar");
    await judul(page, "Sebelum mulai").waitFor();
    assert.equal(await simpanan(page, "ujian.tanda"), "cd34");
    await selesaikanLewatApi(await tokenDari(page));
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
    await tekan(page, "Daftarkan peserta lain di HP ini");
    await judul(page, "Ujian Seleksi Admin").waitFor();
    assert.equal(await simpanan(page, "ujian.tanda"), null);
    await tekan(page, "Lanjut");
    await judul(page, "Data diri").waitFor();
    const baru = await tungguKunjungan(page, 1);
    assert.deepEqual(baru.map((x) => [x.kejadian, x.tanda]), [["buka", ""]]);
    assert.notEqual(baru[0].klien, lama[0].klien);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("another tab that pressed \"Daftarkan peserta lain\" leaves this tab without the earlier browser id", async () => {
    const { ctx, page, galat } = await halamanBaru();
    const dua = await ctx.newPage();
    dua.on("pageerror", (e) => galat.push(String(e)));
    await dua.goto(`${dasar}/?k=UJICOBA`);
    await judul(dua, "Data diri").waitFor();
    await tungguKunjungan(dua, 1); // the second tab has read (or made) the browser id

    const hp = await daftar(page, { nama: "Peserta Tab Satu" });
    await selesaikanLewatApi(await tokenDari(page));
    await page.reload();
    await judul(page, "Terima kasih").waitFor();
    await tekan(page, "Daftarkan peserta lain di HP ini");
    await judul(page, "Ujian Seleksi Admin").waitFor();

    await isiData(dua, { nama: "Peserta Tab Dua", hp });
    await tekan(dua, "Daftar");
    const hasil = await tungguSampai(async () => {
      if (await dua.locator(".kotak-galat:visible").filter({ hasText: PESAN_SUDAH_TERDAFTAR }).count()) return "ditolak";
      for (const j of ["Terima kasih", "Sebelum mulai"]) if (await judul(dua, j).isVisible()) return j;
      return null;
    }, "answer to the second tab");
    assert.equal(hasil, "ditolak", "the second tab must not get person one's test");
    assert.equal(await tokenDari(dua), null);

    const hp2 = await isiData(dua, { nama: "Peserta Tab Dua" });
    await tekan(dua, "Daftar");
    await judul(dua, "Sebelum mulai").waitFor();
    const r = await pool.query("select klien_id::text as klien from ujian.peserta where hp_norm = any($1) order by daftar_at",
      [[hp.slice(1), hp2.slice(1)]]);
    assert.equal(r.rowCount, 2);
    assert.notEqual(r.rows[0].klien, r.rows[1].klien);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("another person's link does not replace the registered candidate's tag (Excel button)", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await sampaiSelesai(page, "aaaa11");
    await page.goto(`${dasar}/?k=UJICOBA&u=bbbb22`);
    await judul(page, "Terima kasih").waitFor();
    await page.getByRole("link", { name: "Buka tes praktik Excel" }).click();
    await page.waitForURL(/\/excel\/\?p=/);
    const r = await tungguKunjungan(page, 2);
    assert.deepEqual(r.map((x) => [x.kejadian, x.tanda]), [["buka", "aaaa11"], ["excel", "aaaa11"]]);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("another person's link waits and tags the next person registered on the phone", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await sampaiSelesai(page, "aaaa11");
    const klienA = await simpanan(page, "ujian.klien");
    await page.goto(`${dasar}/?k=UJICOBA&u=bbbb22`);
    await judul(page, "Terima kasih").waitFor();
    await tekan(page, "Daftarkan peserta lain di HP ini");
    await tekan(page, "Lanjut");
    await judul(page, "Data diri").waitFor();
    const r = await tungguKunjungan(page, 1);
    assert.deepEqual(r.map((x) => [x.kejadian, x.tanda]), [["buka", "bbbb22"]]);
    assert.notEqual(r[0].klien, klienA);
    await isiData(page, { nama: "Peserta Tautan Kedua" });
    await tekan(page, "Daftar");
    await judul(page, "Sebelum mulai").waitFor();
    const v = await pool.query("select tanda, nama_peserta from ujian.v_kunjungan where klien_id = $1", [r[0].klien]);
    assert.deepEqual(v.rows, [{ tanda: "bbbb22", nama_peserta: "Peserta Tautan Kedua" }]);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("reopening the candidate's own link gives the next person no tag", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await sampaiSelesai(page, "aaaa11");
    await page.goto(`${dasar}/?k=UJICOBA&u=aaaa11`);
    await judul(page, "Terima kasih").waitFor();
    await tekan(page, "Daftarkan peserta lain di HP ini");
    await tekan(page, "Lanjut");
    await judul(page, "Data diri").waitFor();
    const r = await tungguKunjungan(page, 1);
    assert.deepEqual(r.map((x) => [x.kejadian, x.tanda]), [["buka", ""]]);
    assert.equal(await simpanan(page, "ujian.tanda"), null);
    assert.deepEqual(galat, []);
    await ctx.close();
  });

  test("a middle-button click on the Excel button writes an 'excel' row", async () => {
    const { ctx, page, galat } = await halamanBaru();
    await sampaiSelesai(page, "ef56");
    await page.getByRole("link", { name: "Buka tes praktik Excel" }).click({ button: "middle" });
    const r = await tungguKunjungan(page, 2);
    assert.deepEqual(r.map((x) => [x.kejadian, x.tanda]), [["buka", "ef56"], ["excel", "ef56"]]);
    assert.deepEqual(galat, []);
    await ctx.close();
  });
});
