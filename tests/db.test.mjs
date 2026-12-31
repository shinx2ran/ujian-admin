// Database tests for db/skema.sql (docs/KONTRAK.md), run with node:test against a local PostgreSQL.
//
//   node /home/user/POS-INDO-HPL/tools/pg-lokal.mjs pastikan   (local PostgreSQL 16 on 127.0.0.1:54329)
//   npm run test:db
//
// The database named in UJIAN_PG_URL (default ujian_uji on the local server) is created when missing and its
// schema `ujian` is rebuilt from scratch. Its name must start with "ujian" (a guard against other databases).
// Every API call goes through panggilRpc from tools/server-lokal.mjs, i.e. as role anon, like the browser.
// All question content is invented (tests/contoh-soal.json -> db/contoh.sql).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buatSeed } from "../tools/buat-seed.mjs";
import { muatPg, urlPg } from "../tools/lib/pg.mjs";
import { buatServer, panggilRpc } from "../tools/server-lokal.mjs";

const AKAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const URL_DB = urlPg();
const URUTAN = ["numerik", "penalaran", "teliti", "arsip", "sikap", "tulis"];
const DETIK = { numerik: 360, penalaran: 240, teliti: 60, arsip: 240, sikap: 120, tulis: 180 };
const TABEL = ["gelombang", "undangan", "kunjungan", "bagian", "soal", "peserta", "sesi_bagian", "jawaban", "penilaian"];
const VIEW = ["v_hasil", "v_belum_dinilai", "v_kunjungan"];
const API = ["ujian_catat", "ujian_daftar", "ujian_info", "ujian_kirim_bagian", "ujian_mulai_bagian", "ujian_selesai", "ujian_status"];
const KATA_RAHASIA = ["kunci", "skor", "rubrik", "poin"];
const TAHUN_INI = new Date(Date.now() + 7 * 3600 * 1000).getUTCFullYear(); // WIB

let pg;
let pool;

// ---------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------

function periksaRahasia(label, body) {
  const teks = JSON.stringify(body).toLowerCase();
  for (const kata of KATA_RAHASIA) assert.ok(!teks.includes(kata), `${label} leaks "${kata}": ${teks}`);
}

/** Calls an API function as anon and checks that the answer holds no secret word. */
async function api(fn, args) {
  const { status, body } = await panggilRpc(pool, fn, args);
  assert.equal(status, 200, `${fn}: HTTP ${status} ${JSON.stringify(body)}`);
  periksaRahasia(fn, body);
  return body;
}

let nomorHp = 0;
function hpBaru() {
  nomorHp += 1;
  return `08123${String(nomorHp).padStart(6, "0")}`; // hp_norm: 8123xxxxxx (10 digits)
}

function dataPeserta(lebih = {}) {
  return {
    nama: "Peserta Contoh",
    hp: hpBaru(),
    sekolah: "SMK Contoh Satu",
    jurusan: "Akuntansi",
    tahun_lulus: 2025,
    kota: "Kota Contoh",
    setuju: true,
    user_agent: "uji-otomatis",
    ...lebih,
  };
}

async function daftar(lebih, kode = "UJICOBA") {
  const r = await api("ujian_daftar", { p_kode: kode, p_data: dataPeserta(lebih) });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.token;
}

const mulai = (token, bagian) => api("ujian_mulai_bagian", { p_token: token, p_bagian: bagian });
const kirim = (token, bagian, jawaban = {}, pindah = 0) =>
  api("ujian_kirim_bagian", { p_token: token, p_bagian: bagian, p_jawaban: jawaban, p_pindah_tab: pindah });
const status = (token) => api("ujian_status", { p_token: token });
const selesai = (token) => api("ujian_selesai", { p_token: token });

/** Simulates time passing: moves a section's start back by `detik` seconds. */
async function geser(token, bagian, detik) {
  const r = await pool.query(
    `update ujian.sesi_bagian sb set mulai_at = sb.mulai_at - make_interval(secs => $3)
       from ujian.peserta p where p.id = sb.peserta_id and p.token = $1 and sb.bagian = $2`,
    [token, bagian, detik],
  );
  assert.equal(r.rowCount, 1);
}

async function kerjakan(token, bagianList, jawaban = {}) {
  for (const b of bagianList) {
    assert.equal((await mulai(token, b)).ok, true, `mulai ${b}`);
    assert.equal((await kirim(token, b, jawaban[b] ?? {})).ok, true, `kirim ${b}`);
  }
}

async function idPeserta(token) {
  return (await pool.query("select id from ujian.peserta where token = $1", [token])).rows[0].id;
}

async function jawabanDb(token) {
  const r = await pool.query(
    `select j.soal_id, j.jawaban, j.poin, j.maks from ujian.jawaban j
       join ujian.peserta p on p.id = j.peserta_id where p.token = $1 order by j.soal_id`,
    [token],
  );
  return Object.fromEntries(r.rows.map((x) => [x.soal_id, x]));
}

async function sesiDb(token) {
  const r = await pool.query(
    `select sb.* from ujian.sesi_bagian sb join ujian.peserta p on p.id = sb.peserta_id
      where p.token = $1 order by sb.bagian`,
    [token],
  );
  return r.rows;
}

/** Runs SQL as a role inside a transaction; rolled back unless simpan is true. */
async function sebagai(peran, sql, params = [], simpan = false) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${peran}`);
    const r = await c.query(sql, params);
    await c.query(simpan ? "commit" : "rollback");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const ditolak = (kode) => ({ ok: false, kode });

/** [[kode, petunjuk], ...] of every section, in order, straight from the table. */
async function petunjukDb() {
  return (await pool.query("select kode, petunjuk from ujian.bagian order by urut")).rows.map((x) => [x.kode, x.petunjuk]);
}

/** The phone rule before revision 2 (digits only, then one leading 62 or one leading 0 removed): old rows. */
function hpNormLama(hp) {
  const d = hp.replace(/[^0-9]/g, "");
  return d.startsWith("62") ? d.slice(2) : d.startsWith("0") ? d.slice(1) : d;
}

/** Runs SQL on its own connection and returns the notices it raised. */
async function denganNotice(sql, klien = null) {
  const c = klien ?? (await pool.connect());
  const notice = [];
  const dengar = (m) => notice.push(m.message);
  c.on("notice", dengar);
  try {
    await c.query(sql);
  } finally {
    c.removeListener("notice", dengar);
    if (!klien) c.release();
  }
  return notice;
}

// ---------------------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------------------

before(async () => {
  pg = await muatPg();
  const u = new URL(URL_DB);
  const namaDb = decodeURIComponent(u.pathname.slice(1));
  if (!/^ujian[a-z0-9_]*$/.test(namaDb)) throw new Error(`refusing to use database "${namaDb}": its name must start with "ujian"`);
  u.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    const ada = await admin.query("select 1 from pg_database where datname = $1", [namaDb]);
    if (!ada.rowCount) await admin.query(`create database "${namaDb}"`);
    // Supabase's API roles do not exist on a plain PostgreSQL: create them like Supabase has them.
    await admin.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
    exception when duplicate_object or unique_violation then null; end $$`);
  } finally {
    await admin.end();
  }

  pool = new pg.Pool({ connectionString: URL_DB, max: 10 });
  await pool.query("drop schema if exists ujian cascade");
  await pool.query(`do $$ declare f regprocedure; begin
    for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.proname like 'ujian\\_%' loop
      execute 'drop function ' || f::text;
    end loop; end $$`);
  const skema = fs.readFileSync(path.join(AKAR, "db/skema.sql"), "utf8");
  await pool.query(skema);
  await pool.query(skema); // re-runnable
  await pool.query(fs.readFileSync(path.join(AKAR, "db/contoh.sql"), "utf8"));
  await pool.query(`insert into ujian.gelombang (kode, nama, aktif) values
    ('UJIKEDUA', 'Gelombang contoh kedua', true), ('UJITUTUP', 'Gelombang contoh tertutup', false)`);
});

after(async () => {
  await pool?.end();
});

// ---------------------------------------------------------------------------------------------------------
// Schema, seed tool, privileges
// ---------------------------------------------------------------------------------------------------------

describe("skema dan seed", () => {
  test("skema.sql runs twice and contoh.sql loads the invented mini test", async () => {
    const b = await pool.query("select kode, urut, jenis, detik, bobot from ujian.bagian order by urut");
    assert.deepEqual(b.rows.map((x) => x.kode), URUTAN);
    assert.deepEqual(b.rows.map((x) => x.detik), URUTAN.map((k) => DETIK[k]));
    assert.deepEqual(b.rows.map((x) => x.bobot), [30, 25, 10, 20, 10, 5]);
    const s = await pool.query("select bagian, count(*)::int as n from ujian.soal group by bagian");
    for (const r of s.rows) assert.equal(r.n, 2);
    assert.equal(s.rows.length, 6);
    const g = await pool.query("select nama, aktif from ujian.gelombang where kode = 'UJICOBA'");
    assert.equal(g.rows[0].aktif, true);
  });

  test("db/contoh.sql is exactly the buat-seed output for tests/contoh-soal.json; extra keys are dropped", () => {
    const data = JSON.parse(fs.readFileSync(path.join(AKAR, "tests/contoh-soal.json"), "utf8"));
    const sql = buatSeed(data, "ujicoba", "Uji coba (contoh)");
    assert.equal(sql, fs.readFileSync(path.join(AKAR, "db/contoh.sql"), "utf8"));
    assert.ok(!sql.includes("PEMBAHASAN") && !sql.includes("CADANGAN") && !sql.includes("_catatan"));
  });

  test("buat-seed refuses bad input and the CLI reports it", () => {
    const dasar = JSON.parse(fs.readFileSync(path.join(AKAR, "tests/contoh-soal.json"), "utf8"));
    const ubah = (f) => {
      const d = structuredClone(dasar);
      f(d);
      return d;
    };
    const kasus = [
      [ubah((d) => delete d.arsip), /arsip/],
      [ubah((d) => (d.tulis = [])), /tulis/],
      [ubah((d) => (d.numerik[0].kunci = 4)), /kunci/],
      [ubah((d) => (d.numerik[0].opsi = ["a", "b", "c"])), /opsi/],
      [ubah((d) => (d.penalaran[0].id = "cn1")), /duplicate/],
      [ubah((d) => (d.penalaran[0].id = "bad id!")), /id/],
      [ubah((d) => (d.teliti[0].sama = "ya")), /sama/],
      [ubah((d) => (d.teliti[0].sama = false)), /does not match/],
      [ubah((d) => (d.sikap[0].skor = [0, 1, 2, 4])), /skor/],
      [ubah((d) => (d.tulis[0].rubrik = [])), /rubrik/],
      [ubah((d) => (d.numerik[1].tabel.baris[0] = ["satu"])), /tabel/],
    ];
    for (const [data, pola] of kasus) assert.throws(() => buatSeed(data, "UJICOBA", "Contoh"), pola);
    assert.throws(() => buatSeed(dasar, "abc", "Contoh"), /KODE/);
    assert.throws(() => buatSeed(dasar, "UJICOBA", ""), /nama/);
    assert.throws(() => buatSeed(ubah((d) => (d.numerik[0].teks = "a\u0000b")), "UJICOBA", "x"), /NUL/);
    // Quotes are escaped, not executed.
    const aman = buatSeed(ubah((d) => (d.numerik[0].teks = "O'Brien'); drop table x; --")), "UJICOBA", "A'B");
    assert.ok(aman.includes("O''Brien''); drop table x; --") && aman.includes("'A''B'"));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ujian-seed-"));
    try {
      const salah = path.join(tmp, "salah.json");
      fs.writeFileSync(salah, JSON.stringify(ubah((d) => delete d.sikap)));
      const skrip = path.join(AKAR, "tools/buat-seed.mjs");
      const r1 = spawnSync(process.execPath, [skrip, salah, path.join(tmp, "o.sql"), "UJICOBA", "Contoh"], { encoding: "utf8" });
      assert.equal(r1.status, 1);
      assert.match(r1.stderr, /sikap/);
      assert.ok(!fs.existsSync(path.join(tmp, "o.sql")));
      const r2 = spawnSync(process.execPath, [skrip], { encoding: "utf8" });
      assert.equal(r2.status, 2);
      const r3 = spawnSync(process.execPath,
        [skrip, path.join(AKAR, "tests/contoh-soal.json"), path.join(tmp, "o.sql"), "UJICOBA", "Uji coba (contoh)"],
        { encoding: "utf8" });
      assert.equal(r3.status, 0, r3.stderr);
      assert.equal(fs.readFileSync(path.join(tmp, "o.sql"), "utf8"), fs.readFileSync(path.join(AKAR, "db/contoh.sql"), "utf8"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("RLS is on for every table with no policy; views are security_invoker; API functions are hardened", async () => {
    const t = await pool.query(
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'ujian' and c.relkind = 'r' order by c.relname`);
    assert.deepEqual(t.rows.map((r) => r.relname).sort(), [...TABEL].sort());
    for (const r of t.rows) assert.equal(r.relrowsecurity, true, r.relname);
    assert.equal((await pool.query("select count(*)::int as n from pg_policies where schemaname = 'ujian'")).rows[0].n, 0);

    const v = await pool.query(
      `select c.relname, c.reloptions from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'ujian' and c.relkind = 'v' order by c.relname`);
    assert.deepEqual(v.rows.map((r) => r.relname), [...VIEW].sort());
    for (const r of v.rows) assert.ok((r.reloptions || []).includes("security_invoker=on"), r.relname);

    const f = await pool.query(
      `select p.proname, p.prosecdef, p.proconfig, l.lanname,
              exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0) as untuk_public
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
        where n.nspname = 'public' and p.proname like 'ujian\\_%' order by p.proname`);
    assert.deepEqual(f.rows.map((r) => r.proname), API);
    for (const r of f.rows) {
      assert.equal(r.prosecdef, true, r.proname);
      assert.equal(r.lanname, "plpgsql", r.proname);
      assert.deepEqual(r.proconfig, ['search_path=""'], r.proname);
      assert.equal(r.untuk_public, false, r.proname);
    }
  });
});

describe("hak akses", () => {
  for (const peran of ["anon", "authenticated"]) {
    test(`${peran} cannot read or write any ujian table or view (permission denied)`, async () => {
      for (const nama of [...TABEL, ...VIEW]) {
        await assert.rejects(sebagai(peran, `select * from ujian.${nama} limit 1`), (e) => e.code === "42501", nama);
      }
      await assert.rejects(
        sebagai(peran, "insert into ujian.gelombang (kode, nama) values ('JAHAT01', 'x')"), (e) => e.code === "42501");
      await assert.rejects(sebagai(peran, "select ujian._teks('\"x\"')"), (e) => e.code === "42501");
      const h = await pool.query("select has_schema_privilege($1, 'ujian', 'usage') as u", [peran]);
      assert.equal(h.rows[0].u, false);
    });
  }

  test("the only functions in public that anon can execute and that touch ujian are the seven API functions", async () => {
    const r = await pool.query(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosrc ilike '%ujian.%' and has_function_privilege('anon', p.oid, 'execute')
        order by p.proname`);
    assert.deepEqual(r.rows.map((x) => x.proname), API);
    const helper = await pool.query(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'ujian' and (has_function_privilege('anon', p.oid, 'execute')
                                       or has_function_privilege('authenticated', p.oid, 'execute'))`);
    assert.deepEqual(helper.rows, []);
  });

  test("the API reaches only public functions by exact name: no catalog function, no function source", async () => {
    for (const [fn, args] of [
      ["pg_get_functiondef", { funcid: 1 }],
      ["ujian._teks", { p_nilai: "x" }],
      ["_teks", { p_nilai: "x" }],
      ['ujian_info"(null);--', {}],
      ["ujian_info", { p_kode: "UJICOBA", p_lain: 1 }],
      ["ujian_info", {}],
    ]) {
      const r = await panggilRpc(pool, fn, args);
      assert.equal(r.status, 404, `${fn}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, "PGRST202");
    }
  });

  test("service_role reads every table and view but writes only penilaian (and deletes peserta, for recovery)", async () => {
    for (const nama of [...TABEL, ...VIEW]) await sebagai("service_role", `select * from ujian.${nama} limit 1`);
    await assert.rejects(
      sebagai("service_role", "update ujian.peserta set nama = 'x'"), (e) => e.code === "42501");
    await assert.rejects(
      sebagai("service_role", "insert into ujian.peserta (gelombang) values ('UJICOBA')"), (e) => e.code === "42501");
    for (const nama of TABEL.filter((t) => !["peserta", "penilaian"].includes(t))) {
      await assert.rejects(sebagai("service_role", `delete from ujian.${nama}`), (e) => e.code === "42501", nama);
    }
    const hak = await pool.query(
      `select c.relname, a.privilege_type from pg_class c join pg_namespace n on n.oid = c.relnamespace
         cross join aclexplode(c.relacl) a
        where n.nspname = 'ujian' and a.grantee = 'service_role'::regrole and a.privilege_type <> 'SELECT'
        order by 1, 2`);
    assert.deepEqual(hak.rows.map((r) => `${r.relname}:${r.privilege_type}`),
      ["penilaian:DELETE", "penilaian:INSERT", "penilaian:UPDATE", "peserta:DELETE"]);
  });

  test("revision 2: a function created in public later is not executable by anon or authenticated", async () => {
    await pool.query("create function public.zz_fungsi_kemudian() returns int language sql as 'select 1'");
    try {
      const r = await pool.query(
        `select has_function_privilege('anon', 'public.zz_fungsi_kemudian()', 'execute') as anon,
                has_function_privilege('authenticated', 'public.zz_fungsi_kemudian()', 'execute') as auth,
                exists (select 1 from pg_proc p cross join aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                         where p.oid = 'public.zz_fungsi_kemudian()'::regprocedure and a.grantee = 0) as untuk_public`);
      assert.deepEqual(r.rows[0], { anon: false, auth: false, untuk_public: false });
    } finally {
      await pool.query("drop function public.zz_fungsi_kemudian()");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------------------------

describe("ujian_info", () => {
  test("a valid code (case and spaces ignored) returns the batch and its sections", async () => {
    const r = await api("ujian_info", { p_kode: "  ujicoba " });
    assert.equal(r.ok, true);
    assert.equal(r.gelombang, "Uji coba (contoh)");
    assert.equal(r.total_detik, 1200);
    assert.deepEqual(r.bagian.map((b) => b.kode), URUTAN);
    assert.deepEqual(r.bagian[0], { kode: "numerik", urut: 1, judul: "Logika berhitung", jenis: "pg", jumlah: 2, detik: 360,
      petunjuk: "Hitung dengan teliti, lalu pilih satu jawaban yang paling tepat. Boleh menghitung di kertas coretan." });
  });

  test("revision 2: every section carries its petunjuk, as stored", async () => {
    const r = await api("ujian_info", { p_kode: "UJICOBA" });
    assert.deepEqual(r.bagian.map((b) => [b.kode, b.petunjuk]), await petunjukDb());
  });

  test("unknown, inactive, empty and null codes get the same refusal", async () => {
    for (const p_kode of ["SALAH123", "UJITUTUP", "ujitutup", "", null, "UJICOBA; --"]) {
      assert.deepEqual(await api("ujian_info", { p_kode }), ditolak("KODE_SALAH"), String(p_kode));
    }
  });
});

describe("ujian_daftar", () => {
  test("registration returns a token and stores trimmed, normalised data", async () => {
    const token = await daftar({ nama: "  Ani Contoh  ", hp: "+62 812-3499-0001", jurusan: undefined, kota: undefined,
      user_agent: "u".repeat(400) });
    assert.match(token, /^[0-9a-f-]{36}$/);
    const r = await pool.query("select * from ujian.peserta where token = $1", [token]);
    const p = r.rows[0];
    assert.equal(p.nama, "Ani Contoh");
    assert.equal(p.hp, "+62 812-3499-0001");
    assert.equal(p.hp_norm, "81234990001");
    assert.equal(p.jurusan, "");
    assert.equal(p.kota, "");
    assert.equal(p.setuju, true);
    assert.equal(p.user_agent.length, 300);
    assert.equal(p.gelombang, "UJICOBA");
    assert.equal(p.selesai_at, null);
  });

  test("hp normalisation: digits only, leading zeros, one leading 62, leading zeros again", async () => {
    for (const [hp, norm] of [
      ["0812 3499 0002", "81234990002"],
      ["(0812) 3499.0003", "81234990003"],
      ["6281234990004", "81234990004"],
      ["81234990005", "81234990005"],
      ["0812345678", "812345678"], // 9 digits: the minimum
      ["+62 8123 4567 8901 2", "8123456789012"], // 13 digits: the maximum
      ["+62 0812 3499 0006", "81234990006"],
      ["+62 (0)812 3499 0007", "81234990007"],
      ["0062 812 3499 0008", "81234990008"],
      ["00812 3499 0009", "81234990009"],
      ["62 62 812 3499 01", "62812349901"], // only one 62 is removed
    ]) {
      const token = await daftar({ hp });
      const r = await pool.query("select hp_norm from ujian.peserta where token = $1", [token]);
      assert.equal(r.rows[0].hp_norm, norm, hp);
    }
  });

  test("revision 2: 0812.., 62812.., +62 0812.., +62 (0)812.. and 0062 812.. are one candidate", async () => {
    await daftar({ hp: "0812 3466 0001" });
    for (const hp of ["6281234660001", "+62 0812 3466 0001", "+62 (0)812 3466 0001", "0062 812 3466 0001", "00812-3466-0001"]) {
      assert.deepEqual(await api("ujian_daftar", { p_kode: "UJICOBA", p_data: dataPeserta({ hp }) }), ditolak("SUDAH_TERDAFTAR"), hp);
    }
    // 9..13 digits are counted after the normalisation.
    for (const hp of ["0062 0812 345 67", "+62 (0)81234567"]) {
      assert.deepEqual(await api("ujian_daftar", { p_kode: "UJICOBA", p_data: dataPeserta({ hp }) }),
        { ok: false, kode: "DATA_TIDAK_VALID", kolom: "hp" }, hp);
    }
  });

  test("revision 2: klien_id must be a uuid when present; it is stored", async () => {
    for (const klien_id of ["bukan-uuid", "", "  ", 5, true, {}, [], "123e4567-e89b-12d3-a456-42661417400",
      "{123e4567-e89b-12d3-a456-426614174000}", "123e4567e89b12d3a456426614174000"]) {
      assert.deepEqual(await api("ujian_daftar", { p_kode: "UJICOBA", p_data: dataPeserta({ klien_id }) }),
        { ok: false, kode: "DATA_TIDAK_VALID", kolom: "klien_id" }, JSON.stringify(klien_id));
    }
    const k = crypto.randomUUID();
    const t1 = await daftar({ klien_id: k.toUpperCase() });
    const t2 = await daftar({ klien_id: null });
    const t3 = await daftar({ klien_id: undefined });
    const r = await pool.query("select token, klien_id from ujian.peserta where token = any($1::uuid[])", [[t1, t2, t3]]);
    const per = Object.fromEntries(r.rows.map((x) => [x.token, x.klien_id]));
    assert.deepEqual([per[t1], per[t2], per[t3]], [k, null, null]);
  });

  test("revision 2: a repeat with the same klien_id returns the first token and changes nothing", async () => {
    const k = crypto.randomUUID();
    const data = dataPeserta({ klien_id: k, hp: "0812 3466 0101" });
    const token = await daftar(data);
    const sebelum = (await pool.query("select * from ujian.peserta where token = $1", [token])).rows[0];
    // The same request again, also with another spelling of the phone, other data or the upper-case uuid.
    for (const lebih of [{}, { hp: "+62 (0)812-3466-0101" }, { nama: "Nama Lain", sekolah: "SMK Lain" }, { klien_id: k.toUpperCase() }]) {
      assert.deepEqual(await api("ujian_daftar", { p_kode: " ujicoba", p_data: { ...data, ...lebih } }), { ok: true, token },
        JSON.stringify(lebih));
    }
    const sesudah = await pool.query("select * from ujian.peserta where gelombang = 'UJICOBA' and hp_norm = '81234660101'");
    assert.deepEqual(sesudah.rows, [sebelum]);
    // Another klien_id, or none, is SUDAH_TERDAFTAR and never shows the token.
    for (const klien_id of [crypto.randomUUID(), null, undefined]) {
      const r = await api("ujian_daftar", { p_kode: "UJICOBA", p_data: { ...data, klien_id } });
      assert.deepEqual(r, ditolak("SUDAH_TERDAFTAR"));
      assert.ok(!JSON.stringify(r).includes(token));
    }
    // A first registration without klien_id can never be repeated.
    const tanpa = dataPeserta({ hp: "0812 3466 0102" });
    await daftar(tanpa);
    assert.deepEqual(await api("ujian_daftar", { p_kode: "UJICOBA", p_data: { ...tanpa, klien_id: k } }),
      ditolak("SUDAH_TERDAFTAR"));
    // Another batch is another registration, even from the same browser.
    const lain = await daftar(data, "UJIKEDUA");
    assert.notEqual(lain, token);
  });

  test("boundary values that are valid", async () => {
    await daftar({ nama: "Ani" });
    await daftar({ nama: "N".repeat(80) });
    await daftar({ sekolah: "SMK" });
    await daftar({ sekolah: "S".repeat(100), jurusan: "J".repeat(60), kota: "K".repeat(60) });
    await daftar({ tahun_lulus: 2015 });
    await daftar({ tahun_lulus: TAHUN_INI + 1 });
    await daftar({ tahun_lulus: "2024" });
    await daftar({ jurusan: null, kota: null, user_agent: null });
  });

  test("validation of each field names the column", async () => {
    const kasus = [
      ["nama", { nama: undefined }], ["nama", { nama: "ab" }], ["nama", { nama: "  ab   " }],
      ["nama", { nama: "N".repeat(81) }], ["nama", { nama: 12345 }],
      ["hp", { hp: undefined }], ["hp", { hp: "08123" }], ["hp", { hp: "0812345678901234" }],
      ["hp", { hp: "0812-abc-4567" }], ["hp", { hp: "0".repeat(21) }], ["hp", { hp: "6212345678" }],
      ["hp", { hp: 81234567890 }],
      ["sekolah", { sekolah: undefined }], ["sekolah", { sekolah: "SM" }], ["sekolah", { sekolah: "S".repeat(101) }],
      ["jurusan", { jurusan: "J".repeat(61) }], ["jurusan", { jurusan: 5 }],
      ["tahun_lulus", { tahun_lulus: 2014 }], ["tahun_lulus", { tahun_lulus: TAHUN_INI + 2 }],
      ["tahun_lulus", { tahun_lulus: "20x5" }], ["tahun_lulus", { tahun_lulus: 2020.5 }],
      ["tahun_lulus", { tahun_lulus: undefined }], ["tahun_lulus", { tahun_lulus: true }],
      ["kota", { kota: "K".repeat(61) }], ["kota", { kota: {} }],
      ["setuju", { setuju: false }], ["setuju", { setuju: undefined }], ["setuju", { setuju: "true" }],
    ];
    for (const [kolom, lebih] of kasus) {
      const r = await api("ujian_daftar", { p_kode: "UJICOBA", p_data: dataPeserta(lebih) });
      assert.deepEqual(r, { ok: false, kode: "DATA_TIDAK_VALID", kolom }, JSON.stringify(lebih));
    }
    for (const p_data of [[], null, "teks", 5]) {
      const r = await api("ujian_daftar", { p_kode: "UJICOBA", p_data });
      assert.deepEqual(r, { ok: false, kode: "DATA_TIDAK_VALID", kolom: "nama" }, JSON.stringify(p_data));
    }
  });

  test("revision 6: an invitation-only batch registers only the listed phones, in any spelling", async () => {
    await pool.query("insert into ujian.gelombang (kode, nama, hanya_diundang) values ('UJIUNDANG', 'Undangan', true)");
    const kirimData = (hp, lebih = {}) => api("ujian_daftar", { p_kode: "UJIUNDANG", p_data: dataPeserta({ hp, ...lebih }) });
    const tolakHp = { ok: false, kode: "DATA_TIDAK_VALID", kolom: "hp" };
    // Nobody is listed yet: nobody gets in.
    assert.deepEqual(await kirimData("0812 3477 0001"), tolakHp);
    await pool.query("insert into ujian.undangan select 'UJIUNDANG', ujian._hp_norm(x) from unnest($1::text[]) x",
      [["0812 3477 0001", "+62 812-3477-0002"]]);
    // Listed for another batch only: does not count here.
    await pool.query("insert into ujian.undangan values ('UJICOBA', ujian._hp_norm('0812 3477 0003'))");
    for (const hp of ["0812 3477 0003", "0812 3477 0009", "0812 3477 00011"]) assert.deepEqual(await kirimData(hp), tolakHp, hp);
    const klien_id = crypto.randomUUID();
    const r = await kirimData("+62 (0)812 3477 0001", { klien_id });
    assert.equal(r.ok, true);
    assert.deepEqual(await kirimData("0812 3477 0001", { klien_id }), r); // a lost answer can still be retried
    assert.deepEqual(await kirimData("0812 3477 0001"), ditolak("SUDAH_TERDAFTAR"));
    assert.equal((await kirimData("62812 3477 0002")).ok, true);
    const n = await pool.query("select count(*)::int n from ujian.peserta where gelombang = 'UJIUNDANG'");
    assert.equal(n.rows[0].n, 2);
    // An ordinary batch is not limited, even with a list.
    await daftar({ hp: "0812 3477 0010" });
  });

  test("a wrong or closed code is refused before the data is checked", async () => {
    for (const p_kode of ["SALAH123", "UJITUTUP", null]) {
      assert.deepEqual(await api("ujian_daftar", { p_kode, p_data: dataPeserta() }), ditolak("KODE_SALAH"));
      assert.deepEqual(await api("ujian_daftar", { p_kode, p_data: {} }), ditolak("KODE_SALAH"));
    }
  });

  test("the same phone in the same batch is refused without the old token; another batch is fine", async () => {
    const lama = await daftar({ hp: "0812 3488 0001" });
    for (const hp of ["0812 3488 0001", "+6281234880001", "81234880001"]) {
      const r = await api("ujian_daftar", { p_kode: "ujicoba", p_data: dataPeserta({ hp, nama: "Orang Lain" }) });
      assert.deepEqual(r, ditolak("SUDAH_TERDAFTAR"));
      assert.ok(!JSON.stringify(r).includes(lama));
    }
    await daftar({ hp: "081234880001" }, "UJIKEDUA");
  });
});

describe("ujian_status", () => {
  test("an unknown or null token is refused; a malformed token is an HTTP 400 without detail", async () => {
    assert.deepEqual(await status(crypto.randomUUID()), ditolak("TOKEN_SALAH"));
    assert.deepEqual(await status(null), ditolak("TOKEN_SALAH"));
    for (const fn of ["ujian_status", "ujian_selesai"]) {
      const r = await panggilRpc(pool, fn, { p_token: "bukan-uuid" });
      assert.equal(r.status, 400);
      periksaRahasia(fn, r.body);
    }
  });

  test("a new candidate has every section 'belum' with its full time", async () => {
    const token = await daftar({ nama: "Budi Contoh" });
    const r = await status(token);
    assert.equal(r.ok, true);
    assert.equal(r.nama, "Budi Contoh");
    assert.equal(r.selesai, false);
    assert.deepEqual(r.bagian.map((b) => [b.kode, b.status, b.sisa_detik, b.jumlah]),
      URUTAN.map((k) => [k, "belum", DETIK[k], 2]));
    assert.deepEqual(Object.keys(r.bagian[0]).sort(),
      ["detik", "jenis", "judul", "jumlah", "kode", "petunjuk", "sisa_detik", "status", "urut"]);
    // Revision 2: the instructions are there before the section's clock starts.
    assert.deepEqual(r.bagian.map((b) => [b.kode, b.petunjuk]), await petunjukDb());
  });
});

describe("ujian_mulai_bagian: order, clock and questions", () => {
  test("sections go strictly in order", async () => {
    const token = await daftar();
    assert.deepEqual(await mulai(token, "penalaran"), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await mulai(token, "tidakada"), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await mulai(token, null), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await mulai(crypto.randomUUID(), "numerik"), ditolak("TOKEN_SALAH"));
    assert.deepEqual(await kirim(token, "numerik"), ditolak("BAGIAN_SALAH")); // not started
    const r = await mulai(token, "numerik");
    assert.equal(r.ok, true);
    assert.ok(r.sisa_detik >= 359 && r.sisa_detik <= 360, String(r.sisa_detik));
    assert.deepEqual(Object.keys(r.bagian).sort(), ["detik", "jenis", "judul", "kode", "petunjuk"]);
    assert.equal(r.bagian.kode, "numerik");
    assert.ok(r.bagian.petunjuk.length > 0);
    assert.deepEqual(await mulai(token, "penalaran"), ditolak("BAGIAN_SALAH")); // numerik still running
    assert.deepEqual(await kirim(token, "penalaran"), ditolak("BAGIAN_SALAH"));
    const st = await status(token);
    assert.deepEqual(st.bagian.slice(0, 2).map((b) => b.status), ["berjalan", "belum"]);
    await kirim(token, "numerik");
    assert.equal((await mulai(token, "penalaran")).ok, true);
    assert.deepEqual(await mulai(token, "numerik"), ditolak("BAGIAN_SALAH")); // already selesai
  });

  test("a resumed section keeps its clock and its questions", async () => {
    const token = await daftar();
    const a = await mulai(token, "numerik");
    const [sebelum] = await sesiDb(token);
    await geser(token, "numerik", 100);
    const b = await mulai(token, "numerik");
    assert.ok(b.sisa_detik >= 259 && b.sisa_detik <= 260, String(b.sisa_detik));
    assert.deepEqual(b.soal, a.soal);
    const [sesudah] = await sesiDb(token);
    assert.equal(sesudah.mulai_at.getTime(), sebelum.mulai_at.getTime() - 100_000); // only our shift, no new clock
    const st = await status(token);
    assert.equal(st.bagian[0].status, "berjalan");
    assert.ok(st.bagian[0].sisa_detik >= 259 && st.bagian[0].sisa_detik <= 260);
  });

  test("options come back shuffled per candidate, stable, as {k, t}, without the key", async () => {
    const soalDb = (await pool.query("select id, bagian, isi from ujian.soal order by bagian, urut")).rows;
    const isiDb = Object.fromEntries(soalDb.map((r) => [r.id, r.isi]));
    const idDb = (b) => soalDb.filter((r) => r.bagian === b).map((r) => r.id);
    const urutan = new Set();
    for (let i = 0; i < 6; i++) {
      const token = await daftar();
      const pid = await idPeserta(token);
      for (const b of URUTAN) {
        const r1 = await mulai(token, b);
        const r2 = await mulai(token, b);
        assert.deepEqual(r2.soal, r1.soal, "stable across calls");
        assert.deepEqual(r1.soal.map((s) => s.id), idDb(b));
        for (const s of r1.soal) {
          const asli = isiDb[s.id];
          if (b === "teliti" || b === "tulis") {
            assert.deepEqual(s.isi, asli);
            continue;
          }
          const ks = s.isi.opsi.map((o) => o.k);
          assert.deepEqual([...ks].sort(), [0, 1, 2, 3]);
          for (const o of s.isi.opsi) assert.deepEqual(Object.keys(o).sort(), ["k", "t"]);
          for (const o of s.isi.opsi) assert.equal(o.t, asli.opsi[o.k]);
          const harapan = [0, 1, 2, 3].sort((x, y) => {
            const hx = crypto.createHash("md5").update(`${pid}${s.id}:${x}`).digest("hex");
            const hy = crypto.createHash("md5").update(`${pid}${s.id}:${y}`).digest("hex");
            return hx < hy ? -1 : 1;
          });
          assert.deepEqual(ks, harapan, "order derived from md5(peserta_id, soal_id)");
          assert.deepEqual({ ...s.isi, opsi: undefined }, { ...asli, opsi: undefined }, "teks and tabel as stored");
          urutan.add(ks.join(""));
        }
        await kirim(token, b);
      }
    }
    assert.ok(urutan.size > 1, "orders differ between candidates and questions");
  });

  test("a section whose time + 1800 s has passed is selesai: it cannot be opened or sent, the next one can start", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    await geser(token, "numerik", 360 + 1801);
    const st = await status(token);
    assert.deepEqual([st.bagian[0].status, st.bagian[0].sisa_detik], ["selesai", 0]);
    assert.deepEqual(await mulai(token, "numerik"), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await kirim(token, "numerik", { cn1: { pilih: 1 } }), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await jawabanDb(token), {}); // counts as blank
    const [s] = await sesiDb(token);
    assert.equal(s.kirim_at, null);
    assert.equal((await mulai(token, "penalaran")).ok, true);
  });

  test("inside the 1800 s grace the section is still running with 0 s left, and a late send is stored and scored", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    await geser(token, "numerik", 360 + 30);
    const st = await status(token);
    assert.deepEqual([st.bagian[0].status, st.bagian[0].sisa_detik], ["berjalan", 0]);
    assert.equal((await mulai(token, "numerik")).sisa_detik, 0);
    assert.deepEqual(await kirim(token, "numerik", { cn1: { pilih: 1 } }), { ok: true, berikut: "penalaran" });
    const [s] = await sesiDb(token);
    assert.ok(s.telat_detik >= 30 && s.telat_detik <= 32, String(s.telat_detik));
    assert.equal((await jawabanDb(token)).cn1.poin, "1");
  });

  test("just under 1800 s late is accepted, just over is refused", async () => {
    const a = await daftar();
    await mulai(a, "numerik");
    await geser(a, "numerik", 360 + 1798);
    assert.equal((await kirim(a, "numerik")).ok, true);
    const b = await daftar();
    await mulai(b, "numerik");
    await geser(b, "numerik", 360 + 1800.5);
    assert.deepEqual(await kirim(b, "numerik"), ditolak("BAGIAN_SALAH"));
  });

  test("revision 4: a send 5 minutes late is accepted, flagged with telat_detik about 300, and scored", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    await geser(token, "numerik", 360 + 300);
    const st = await status(token);
    assert.deepEqual([st.bagian[0].status, st.bagian[0].sisa_detik], ["berjalan", 0]);
    assert.deepEqual(await kirim(token, "numerik", { cn1: { pilih: 1 }, cn2: { pilih: 0 } }),
      { ok: true, berikut: "penalaran" });
    const [s] = await sesiDb(token);
    assert.ok(s.kirim_at instanceof Date);
    assert.ok(s.telat_detik >= 300 && s.telat_detik <= 302, String(s.telat_detik));
    const j = await jawabanDb(token);
    assert.equal(j.cn1.poin, "1");
    assert.equal(j.cn2.poin, "0");
  });

  test("revision 4: a send 31 minutes late is refused and the section counts as blank", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    await geser(token, "numerik", 360 + 31 * 60);
    assert.deepEqual(await kirim(token, "numerik", { cn1: { pilih: 1 } }), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await jawabanDb(token), {});
    const [s] = await sesiDb(token);
    assert.equal(s.kirim_at, null);
    assert.equal(s.telat_detik, null);
  });

  test("revision 4: the next section cannot open while the previous one is unsent inside its grace; it can after", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    await geser(token, "numerik", 360 + 1700);
    assert.deepEqual(await mulai(token, "penalaran"), ditolak("BAGIAN_SALAH"));
    assert.deepEqual((await status(token)).bagian.slice(0, 2).map((b) => b.status), ["berjalan", "belum"]);
    await geser(token, "numerik", 101);
    assert.equal((await status(token)).bagian[0].status, "selesai");
    assert.equal((await mulai(token, "penalaran")).ok, true);
  });
});

describe("ujian_kirim_bagian: storage and scoring", () => {
  test("each kind is scored; malformed entries are blank; unknown ids ignored; teks trimmed and cut", async () => {
    const token = await daftar();
    const panjang = "x".repeat(2500);
    await kerjakan(token, URUTAN, {
      numerik: { cn1: { pilih: 1 }, cn2: { pilih: 0 } }, // right, wrong
      penalaran: { cp1: { pilih: "1" }, cp2: { pilih: 7 } }, // malformed: string, out of range
      teliti: { ct1: { sama: true }, ct2: { sama: true } }, // right (+1), wrong (-1)
      arsip: { ca1: "x", zz9: { pilih: 1 }, cn1: { pilih: 1 } }, // malformed; unknown id; id of another section
      sikap: { cs1: { pilih: 2 }, cs2: { pilih: 0 } }, // 2 and 3
      tulis: { cw1: { teks: "  \n Jawaban contoh \t " }, cw2: { teks: panjang } },
    });
    const j = await jawabanDb(token);
    assert.deepEqual(Object.keys(j).sort(),
      ["ca1", "ca2", "cn1", "cn2", "cp1", "cp2", "cs1", "cs2", "ct1", "ct2", "cw1", "cw2"]);
    const ringkas = Object.fromEntries(Object.entries(j).map(([k, v]) => [k, [v.jawaban, v.poin, v.maks]]));
    assert.deepEqual(ringkas, {
      cn1: [{ pilih: 1 }, "1", "1"],
      cn2: [{ pilih: 0 }, "0", "1"],
      cp1: [{ pilih: null }, "0", "1"],
      cp2: [{ pilih: null }, "0", "1"],
      ct1: [{ sama: true }, "1", "1"],
      ct2: [{ sama: true }, "-1", "1"],
      ca1: [{ pilih: null }, "0", "1"],
      ca2: [{ pilih: null }, "0", "1"],
      cs1: [{ pilih: 2 }, "2", "3"],
      cs2: [{ pilih: 0 }, "3", "3"],
      cw1: [{ teks: "Jawaban contoh" }, null, "4"],
      cw2: [{ teks: "x".repeat(2000) }, null, "4"],
    });
  });

  test("blank pasangan is 0 and the whole body may be missing or not an object", async () => {
    const token = await daftar();
    await kerjakan(token, ["numerik", "penalaran"]);
    assert.equal((await mulai(token, "teliti")).ok, true);
    assert.equal((await kirim(token, "teliti", null)).ok, true);
    const j = await jawabanDb(token);
    assert.deepEqual([j.ct1.jawaban, j.ct1.poin, j.ct2.poin], [{ sama: null }, "0", "0"]);
    assert.deepEqual(j.cn1.jawaban, { pilih: null });
  });

  test("an inactive question is neither shown nor stored", async () => {
    await pool.query("update ujian.soal set aktif = false where id = 'cn2'");
    try {
      const token = await daftar();
      assert.equal((await status(token)).bagian[0].jumlah, 1);
      const r = await mulai(token, "numerik");
      assert.deepEqual(r.soal.map((s) => s.id), ["cn1"]);
      await kirim(token, "numerik", { cn1: { pilih: 1 }, cn2: { pilih: 1 } });
      assert.deepEqual(Object.keys(await jawabanDb(token)), ["cn1"]);
    } finally {
      await pool.query("update ujian.soal set aktif = true where id = 'cn2'");
    }
  });

  test("berikut names the next section, null after the last; pindah_tab is clamped", async () => {
    const token = await daftar();
    const berikut = [];
    const pindah = [2, -5, 5000, null, 0, 1];
    for (const [i, b] of URUTAN.entries()) {
      await mulai(token, b);
      berikut.push((await kirim(token, b, {}, pindah[i])).berikut);
    }
    assert.deepEqual(berikut, ["penalaran", "teliti", "arsip", "sikap", "tulis", null]);
    const s = Object.fromEntries((await sesiDb(token)).map((x) => [x.bagian, x.pindah_tab]));
    assert.deepEqual(s, { numerik: 2, penalaran: 0, teliti: 1000, arsip: 0, sikap: 0, tulis: 1 });
  });

  test("sending a section again is idempotent and changes nothing", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    assert.deepEqual(await kirim(token, "numerik", { cn1: { pilih: 1 } }, 3), { ok: true, berikut: "penalaran" });
    const j1 = await jawabanDb(token);
    const s1 = await sesiDb(token);
    assert.deepEqual(await kirim(token, "numerik", { cn1: { pilih: 0 }, cn2: { pilih: 1 } }, 9), { ok: true, berikut: "penalaran" });
    assert.deepEqual(await jawabanDb(token), j1);
    assert.deepEqual(await sesiDb(token), s1);
    // Even once its time is long over.
    await geser(token, "numerik", 3600);
    assert.deepEqual(await kirim(token, "numerik", {}), { ok: true, berikut: "penalaran" });
  });

  test("a token of another candidate cannot touch this candidate's section", async () => {
    const a = await daftar();
    const b = await daftar();
    await mulai(a, "numerik");
    const sesiA = await sesiDb(a);
    // b has not started numerik: b's send is refused and a's running section is untouched.
    assert.deepEqual(await kirim(b, "numerik", { cn1: { pilih: 1 } }), ditolak("BAGIAN_SALAH"));
    assert.deepEqual(await sesiDb(a), sesiA);
    assert.deepEqual(await jawabanDb(a), {});
    // b's own start and send only write b's rows.
    await mulai(b, "numerik");
    await kirim(b, "numerik", { cn1: { pilih: 0 } });
    assert.deepEqual(await sesiDb(a), sesiA);
    assert.deepEqual(await jawabanDb(a), {});
    assert.equal((await jawabanDb(b)).cn1.poin, "0");
    // a's send still works with a's own answers.
    await kirim(a, "numerik", { cn1: { pilih: 1 } });
    assert.equal((await jawabanDb(a)).cn1.poin, "1");
    assert.equal((await jawabanDb(b)).cn1.poin, "0");
  });
});

describe("ujian_selesai", () => {
  test("refused until every section is selesai; then stamps selesai_at once", async () => {
    assert.deepEqual(await selesai(crypto.randomUUID()), ditolak("TOKEN_SALAH"));
    const token = await daftar();
    assert.deepEqual(await selesai(token), ditolak("BAGIAN_SALAH"));
    await kerjakan(token, URUTAN.slice(0, 5));
    await mulai(token, "tulis");
    assert.deepEqual(await selesai(token), ditolak("BAGIAN_SALAH")); // last section still running
    await kirim(token, "tulis", { cw1: { teks: "Contoh" } });
    assert.deepEqual(await selesai(token), { ok: true });
    const t1 = (await pool.query("select selesai_at from ujian.peserta where token = $1", [token])).rows[0].selesai_at;
    assert.ok(t1 instanceof Date);
    assert.deepEqual(await selesai(token), { ok: true });
    const t2 = (await pool.query("select selesai_at from ujian.peserta where token = $1", [token])).rows[0].selesai_at;
    assert.equal(t2.getTime(), t1.getTime());
    const st = await status(token);
    assert.equal(st.selesai, true);
    assert.ok(st.bagian.every((b) => b.status === "selesai" && b.sisa_detik === 0));
  });

  test("expired sections count as selesai; after the end nothing can be opened or sent", async () => {
    const token = await daftar();
    await kerjakan(token, URUTAN.slice(0, 5));
    await mulai(token, "tulis");
    await geser(token, "tulis", 180 + 1801);
    assert.deepEqual(await selesai(token), { ok: true });
    assert.deepEqual(await mulai(token, "tulis"), ditolak("SUDAH_SELESAI"));
    assert.deepEqual(await mulai(token, "numerik"), ditolak("SUDAH_SELESAI"));
    assert.deepEqual(await kirim(token, "tulis", { cw1: { teks: "terlambat" } }), ditolak("SUDAH_SELESAI"));
    // A retry of a section that was sent before the end still answers ok and changes nothing.
    assert.deepEqual(await kirim(token, "sikap", {}), { ok: true, berikut: "tulis" });
    assert.equal((await jawabanDb(token)).cw1, undefined);
  });
});

describe("concurrency", () => {
  test("two concurrent sends of one section write one set of answers", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    const satu = { cn1: { pilih: 1 }, cn2: { pilih: 1 } };
    const dua = { cn1: { pilih: 0 }, cn2: { pilih: 0 } };
    const hasil = await Promise.all([kirim(token, "numerik", satu, 1), kirim(token, "numerik", dua, 2)]);
    assert.deepEqual(hasil, [{ ok: true, berikut: "penalaran" }, { ok: true, berikut: "penalaran" }]);
    const j = await jawabanDb(token);
    assert.equal(Object.keys(j).length, 2);
    const disimpan = { cn1: j.cn1.jawaban, cn2: j.cn2.jawaban };
    const pemenang = JSON.stringify(disimpan) === JSON.stringify(satu) ? 1 : 2;
    assert.deepEqual(disimpan, pemenang === 1 ? satu : dua);
    assert.equal((await sesiDb(token))[0].pindah_tab, pemenang);
  });

  test("two concurrent starts give one clock", async () => {
    const token = await daftar();
    const [a, b] = await Promise.all([mulai(token, "numerik"), mulai(token, "numerik")]);
    assert.equal(a.ok && b.ok, true);
    assert.deepEqual(a.soal, b.soal);
    assert.equal((await sesiDb(token)).length, 1);
  });

  test("two concurrent registrations with one phone: one token, one refusal", async () => {
    const data = dataPeserta();
    const r = await Promise.all([1, 2].map(() => api("ujian_daftar", { p_kode: "UJICOBA", p_data: data })));
    assert.deepEqual(r.map((x) => x.ok).sort(), [false, true]);
    assert.deepEqual(r.find((x) => !x.ok), ditolak("SUDAH_TERDAFTAR"));
  });

  test("revision 2: two concurrent registrations with one phone and one klien_id: both ok, one token", async () => {
    for (let i = 0; i < 5; i++) {
      const data = dataPeserta({ klien_id: crypto.randomUUID() });
      const r = await Promise.all([1, 2].map(() => api("ujian_daftar", { p_kode: "UJICOBA", p_data: data })));
      assert.equal(r[0].ok && r[1].ok, true, JSON.stringify(r));
      assert.equal(r[0].token, r[1].token);
      const n = await pool.query("select count(*)::int as n from ujian.peserta where klien_id = $1", [data.klien_id]);
      assert.equal(n.rows[0].n, 1);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------------

describe("v_hasil and v_belum_dinilai", () => {
  // Worked example for candidate C. Weights in contoh.sql: numerik 30, penalaran 25, teliti 10, arsip 20,
  // sikap 10, tulis 5 (sum 100). Keys: cn1 1, cn2 1, cp1 1, cp2 0, ct1 sama, ct2 beda, ca1 1, ca2 0,
  // cs1 skor [0,1,2,3], cs2 skor [3,2,1,0].
  //   numerik   cn1 pilih 1 right (1), cn2 pilih 0 wrong (0)        poin 1 of 2  ->  1/2 * 30          = 15.00
  //   penalaran cp1 pilih 1 right (1), cp2 blank (0)                poin 1 of 2  ->  1/2 * 25          = 12.50
  //   teliti    ct1 "beda" wrong (-1), ct2 malformed = blank (0)    poin -1 of 2 ->  max(-1, 0)/2 * 10 =  0.00
  //   arsip     ca1 pilih 1 right (1), ca2 pilih 0 right (1)        poin 2 of 2  ->  2/2 * 20          = 20.00
  //   sikap     cs1 pilih 3 (3), cs2 pilih 2 (1)                    poin 4 of 6  ->  4/6 * 10 = 6.666.. =  6.67
  //   tulis     not graded yet                                      null, counts 0 in the total
  //   total = 15 + 12.5 + 0 + 20 + 6.6667 = 54.1667                                                -> 54.17
  //   After grading skor_tulis = 3: tulis 3/4 * 5 = 3.75; total = 54.1667 + 3.75 = 57.9167          -> 57.92
  //   Signals: arsip sent 255 s after its start with 240 s allowed -> telat 15 s (15..17 with test lag);
  //   pindah_tab 2 (numerik) + 1 (sikap) = 3; minutes used ~ 255 s / 60 = 4.25 -> 4.2 or 4.3; 6 sections sent.
  let tokenC;
  let idC;

  test("worked example before grading", async () => {
    tokenC = await daftar({ nama: "Citra Contoh" });
    idC = await idPeserta(tokenC);
    const jw = {
      numerik: { cn1: { pilih: 1 }, cn2: { pilih: 0 } },
      penalaran: { cp1: { pilih: 1 } },
      teliti: { ct1: { sama: false }, ct2: { sama: "ya" } },
      arsip: { ca1: { pilih: 1 }, ca2: { pilih: 0 } },
      sikap: { cs1: { pilih: 3 }, cs2: { pilih: 2 } },
      tulis: { cw1: { teks: "Saya kelompokkan per jenis lalu per tanggal." }, cw2: { teks: "Saya cari di map lain." } },
    };
    const pindah = { numerik: 2, sikap: 1 };
    for (const b of URUTAN) {
      await mulai(tokenC, b);
      if (b === "arsip") await geser(tokenC, "arsip", 255);
      assert.equal((await kirim(tokenC, b, jw[b], pindah[b] ?? 0)).ok, true);
    }
    assert.deepEqual(await selesai(tokenC), { ok: true });

    const h = (await sebagai("service_role", "select * from ujian.v_hasil where peserta_id = $1", [idC])).rows[0];
    assert.deepEqual(
      [h.poin_numerik, h.maks_numerik, h.skor_numerik, h.poin_penalaran, h.maks_penalaran, h.skor_penalaran],
      ["1", "2", "15.00", "1", "2", "12.50"]);
    assert.deepEqual([h.poin_teliti, h.maks_teliti, h.skor_teliti], ["-1", "2", "0.00"]);
    assert.deepEqual([h.poin_arsip, h.maks_arsip, h.skor_arsip], ["2", "2", "20.00"]);
    assert.deepEqual([h.poin_sikap, h.maks_sikap, h.skor_sikap], ["4", "6", "6.67"]);
    assert.deepEqual([h.poin_tulis, h.maks_tulis, h.skor_tulis_bobot, h.skor_tulis], [null, "4", null, null]);
    assert.equal(h.total, "54.17");
    assert.equal(h.tulis_dinilai, false);
    assert.equal(h.tuntas, true);
    assert.ok(Number(h.telat_detik_total) >= 15 && Number(h.telat_detik_total) <= 17, h.telat_detik_total);
    assert.equal(h.pindah_tab_total, "3");
    assert.ok(Number(h.menit_dipakai) >= 4.2 && Number(h.menit_dipakai) <= 4.4, h.menit_dipakai);
    assert.equal(h.bagian_terkirim, "6");
    assert.equal(h.nama, "Citra Contoh");
    assert.equal(h.rekomendasi, null);
    assert.deepEqual(h.rincian.map((r) => [r.bagian, r.bobot, r.skor]),
      [["numerik", 30, 15], ["penalaran", 25, 12.5], ["teliti", 10, 0], ["arsip", 20, 20], ["sikap", 10, 6.67], ["tulis", 5, null]]);
  });

  test("a candidate who never sent a section scores 0 of its maximum there", async () => {
    const token = await daftar();
    await kerjakan(token, ["numerik"], { numerik: { cn1: { pilih: 1 }, cn2: { pilih: 1 } } });
    const h = (await pool.query("select * from ujian.v_hasil where peserta_id = $1", [await idPeserta(token)])).rows[0];
    assert.deepEqual([h.skor_numerik, h.poin_penalaran, h.maks_penalaran, h.skor_penalaran, h.total],
      ["30.00", "0", "2", "0.00", "30.00"]);
    assert.equal(h.selesai_at, null);
    assert.equal(h.tuntas, false);
  });

  test("revision 2: tuntas = selesai_at set or every section selesai (sent, or time plus grace passed)", async () => {
    const tuntas = async (token) =>
      (await sebagai("service_role", "select tuntas from ujian.v_hasil where peserta_id = $1", [await idPeserta(token)]))
        .rows[0].tuntas;
    const diBelumDinilai = async (token) =>
      (await sebagai("service_role", "select soal_id, jawaban_teks from ujian.v_belum_dinilai where peserta_id = $1 order by urut",
        [await idPeserta(token)])).rows;

    // Every section sent, but ujian_selesai never called (the phone died at the end).
    const semuaKirim = await daftar();
    await kerjakan(semuaKirim, URUTAN, { tulis: { cw1: { teks: "Contoh terkirim" } } });
    assert.equal(await tuntas(semuaKirim), true);
    assert.deepEqual(await diBelumDinilai(semuaKirim), [
      { soal_id: "cw1", jawaban_teks: "Contoh terkirim" }, { soal_id: "cw2", jawaban_teks: "" }]);

    // The last section started and never sent: complete only once its time plus the 1800 s grace has passed.
    const habis = await daftar();
    await kerjakan(habis, URUTAN.slice(0, 5));
    await mulai(habis, "tulis");
    await geser(habis, "tulis", 180 + 1799);
    assert.equal(await tuntas(habis), false);
    assert.deepEqual(await diBelumDinilai(habis), []);
    await geser(habis, "tulis", 2);
    assert.equal((await status(habis)).bagian.at(-1).status, "selesai");
    assert.equal(await tuntas(habis), true);
    assert.deepEqual(await diBelumDinilai(habis), [{ soal_id: "cw1", jawaban_teks: "" }, { soal_id: "cw2", jawaban_teks: "" }]);

    // Registered only, or one section still to come: not complete, not listed.
    const baru = await daftar();
    assert.equal(await tuntas(baru), false);
    const separuh = await daftar();
    await kerjakan(separuh, URUTAN.slice(0, 5));
    assert.equal(await tuntas(separuh), false);
    assert.deepEqual(await diBelumDinilai(separuh), []);

    // A graded candidate leaves the list but stays tuntas.
    await sebagai("service_role", "insert into ujian.penilaian (peserta_id, skor_tulis) values ($1, 2)",
      [await idPeserta(semuaKirim)], true);
    assert.deepEqual(await diBelumDinilai(semuaKirim), []);
    assert.equal(await tuntas(semuaKirim), true);
  });

  test("v_belum_dinilai lists finished, ungraded candidates with question, rubric and their text", async () => {
    const r = await sebagai("service_role", "select * from ujian.v_belum_dinilai where peserta_id = $1 order by urut", [idC]);
    assert.deepEqual(r.rows.map((x) => [x.soal_id, x.pertanyaan, x.rubrik, x.contoh_baik, x.jawaban_teks, x.nama]), [
      ["cw1", "CONTOH: Ceritakan singkat cara Anda menyimpan dokumen agar mudah dicari.",
        ["CONTOH kriteria satu", "CONTOH kriteria dua"], "CONTOH jawaban baik",
        "Saya kelompokkan per jenis lalu per tanggal.", "Citra Contoh"],
      ["cw2", "CONTOH: Apa yang Anda lakukan jika satu dokumen tidak ketemu?",
        ["CONTOH kriteria tiga"], "CONTOH jawaban baik dua", "Saya cari di map lain.", "Citra Contoh"],
    ]);
    // Only complete (tuntas) candidates are listed.
    const semua = await pool.query(
      `select distinct v.peserta_id from ujian.v_belum_dinilai v join ujian.v_hasil h on h.peserta_id = v.peserta_id
        where not h.tuntas`);
    assert.equal(semua.rowCount, 0);
  });

  test("service_role writes a penilaian; v_hasil shows the total and the case leaves v_belum_dinilai", async () => {
    await sebagai("service_role",
      `insert into ujian.penilaian (peserta_id, skor_tulis, alasan_tulis, ringkasan, kekuatan, perhatian, rekomendasi, dinilai_oleh)
       values ($1, 3, 'contoh alasan', 'contoh ringkasan', 'contoh kekuatan', 'contoh perhatian', 'lanjut', 'uji')`,
      [idC], true);
    const h = (await sebagai("service_role", "select * from ujian.v_hasil where peserta_id = $1", [idC])).rows[0];
    assert.deepEqual([h.poin_tulis, h.maks_tulis, h.skor_tulis_bobot, h.skor_tulis], ["3", "4", "3.75", "3"]);
    assert.equal(h.total, "57.92");
    assert.equal(h.tulis_dinilai, true);
    assert.deepEqual([h.ringkasan, h.kekuatan, h.perhatian, h.rekomendasi, h.dinilai_oleh],
      ["contoh ringkasan", "contoh kekuatan", "contoh perhatian", "lanjut", "uji"]);
    assert.ok(h.dinilai_at instanceof Date);
    const r = await pool.query("select 1 from ujian.v_belum_dinilai where peserta_id = $1", [idC]);
    assert.equal(r.rowCount, 0);
    // Regrading works too.
    await sebagai("service_role", "update ujian.penilaian set skor_tulis = 4 where peserta_id = $1", [idC], true);
    assert.equal((await pool.query("select total from ujian.v_hasil where peserta_id = $1", [idC])).rows[0].total, "59.17");
  });

  test("penilaian checks its ranges", async () => {
    const token = await daftar();
    const id = await idPeserta(token);
    await assert.rejects(sebagai("service_role", "insert into ujian.penilaian (peserta_id, skor_tulis) values ($1, 5)", [id]),
      (e) => e.code === "23514");
    await assert.rejects(sebagai("service_role", "insert into ujian.penilaian (peserta_id, rekomendasi) values ($1, 'mungkin')", [id]),
      (e) => e.code === "23514");
  });
});

// ---------------------------------------------------------------------------------------------------------
// Revision 2: owner recovery, and skema.sql applied again over existing data
// ---------------------------------------------------------------------------------------------------------

describe("revision 2: ujian.atur_ulang_peserta (owner recovery)", () => {
  const aturUlang = async (gelombang, hp) =>
    (await sebagai("service_role", "select ujian.atur_ulang_peserta($1, $2) as n", [gelombang, hp], true)).rows[0].n;
  const jumlahPeserta = async () => (await pool.query("select count(*)::int as n from ujian.peserta")).rows[0].n;

  test("removes the candidate and all their rows; the person can register again", async () => {
    const hp = "0812 3444 0001";
    const token = await daftar({ hp });
    const id = await idPeserta(token);
    await kerjakan(token, ["numerik"], { numerik: { cn1: { pilih: 1 } } });
    await mulai(token, "penalaran");
    await pool.query("insert into ujian.penilaian (peserta_id, skor_tulis) values ($1, 1)", [id]);
    const kedua = await daftar({ hp }, "UJIKEDUA");

    // The phone in any spelling of the same rule; the batch code case- and space-insensitive.
    assert.equal(await aturUlang(" ujicoba ", "+62 (0)812-3444-0001"), 1);
    for (const [tabel, kolom] of [["peserta", "id"], ["sesi_bagian", "peserta_id"], ["jawaban", "peserta_id"], ["penilaian", "peserta_id"]]) {
      const n = await pool.query(`select count(*)::int as n from ujian.${tabel} where ${kolom} = $1`, [id]);
      assert.equal(n.rows[0].n, 0, tabel);
    }
    assert.deepEqual(await status(token), ditolak("TOKEN_SALAH"));
    assert.equal((await status(kedua)).ok, true); // the same phone in another batch is untouched
    const baru = await daftar({ hp });
    assert.notEqual(baru, token);

    // Nobody to remove: 0, and nothing changes.
    const n = await jumlahPeserta();
    for (const [g, h] of [["UJICOBA", "0812 3444 0099"], ["SALAH123", hp], [null, hp], ["UJICOBA", null], ["UJICOBA", ""]]) {
      assert.equal(await aturUlang(g, h), 0, `${g} ${h}`);
    }
    assert.equal(await jumlahPeserta(), n);
  });

  test("revision 3: also removes a row stored under an older phone rule (raw hp matches), returns the count", async () => {
    // A current registration and a stale row of the same batch for the same phone: the stale row keeps the
    // hp_norm of an older rule ('0628126600018'), written directly as the table owner.
    const token = await daftar({ hp: "0812 6600 018" });
    const lama = await pool.query(
      `insert into ujian.peserta (gelombang, nama, hp, hp_norm, sekolah, tahun_lulus, setuju)
       values ('UJICOBA', 'Peserta Lama', '0062 8126600018', '0628126600018', 'SMK Contoh', 2024, true) returning id`);
    const idLama = lama.rows[0].id;
    const idBaru = await idPeserta(token);
    try {
      assert.equal(await aturUlang("UJICOBA", "0062 8126600018"), 2);
      const sisa = await pool.query("select count(*)::int as n from ujian.peserta where id = any($1::uuid[])", [[idLama, idBaru]]);
      assert.equal(sisa.rows[0].n, 0);
      assert.deepEqual(await status(token), ditolak("TOKEN_SALAH"));
    } finally {
      await pool.query("delete from ujian.peserta where id = any($1::uuid[])", [[idLama, idBaru]]);
    }
  });

  test("a phone that normalises to nothing removes nobody, even with an odd raw hp stored", async () => {
    const lama = await pool.query(
      `insert into ujian.peserta (gelombang, nama, hp, hp_norm, sekolah, tahun_lulus, setuju)
       values ('UJICOBA', 'Peserta Aneh Satu', '-', 'zz-aneh-1', 'SMK Contoh', 2024, true),
              ('UJICOBA', 'Peserta Aneh Dua', '0062', 'zz-aneh-2', 'SMK Contoh', 2024, true) returning id`);
    const ids = lama.rows.map((r) => r.id);
    try {
      for (const hp of [null, "", "abc", "0", "62", "+62", "  "]) {
        assert.equal(await aturUlang("UJICOBA", hp), 0, JSON.stringify(hp));
        const n = await pool.query("select count(*)::int as n from ujian.peserta where id = any($1::uuid[])", [ids]);
        assert.equal(n.rows[0].n, 2, `both rows are still there after ${JSON.stringify(hp)}`);
      }
    } finally {
      await pool.query("delete from ujian.peserta where id = any($1::uuid[])", [ids]);
    }
  });

  test("lives in schema ujian, security invoker, executable by service_role only; anon cannot reach it", async () => {
    const f = await pool.query(
      `select p.prosecdef, p.proconfig, p.prorettype::regtype::text as hasil,
              has_function_privilege('service_role', p.oid, 'execute') as service,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as untuk_public
         from pg_proc p where p.oid = 'ujian.atur_ulang_peserta(text, text)'::regprocedure`);
    assert.deepEqual(f.rows[0], { prosecdef: false, proconfig: ['search_path=""'], hasil: "integer",
      service: true, anon: false, auth: false, untuk_public: false });
    assert.equal((await pool.query("select count(*)::int as n from pg_proc where proname = 'atur_ulang_peserta'")).rows[0].n, 1);

    const token = await daftar({ hp: "0812 3444 0002" });
    for (const peran of ["anon", "authenticated"]) {
      await assert.rejects(sebagai(peran, "select ujian.atur_ulang_peserta('UJICOBA', '081234440002')", [], true),
        (e) => e.code === "42501", peran);
    }
    for (const fn of ["atur_ulang_peserta", "ujian.atur_ulang_peserta"]) {
      const r = await panggilRpc(pool, fn, { p_gelombang: "UJICOBA", p_hp: "081234440002" });
      assert.equal(r.status, 404, fn);
      assert.equal(r.body.code, "PGRST202");
    }
    assert.equal((await status(token)).ok, true);
  });
});

describe("revision 2: skema.sql applied again over existing data", () => {
  test("stored hp_norm is recomputed; a clash keeps the earlier value and leaves the other row with a notice", async () => {
    // Rows stored under the earlier rule (batch UJIKEDUA): [label, hp, daftar_at].
    const baris = [
      ["a", "+62 (0)812 3455 0001", "2026-01-01T08:00:00+07:00"], // stale, the earlier of its pair: updated
      ["b", "0062 812 3455 0001", "2026-01-01T09:00:00+07:00"], // stale, later, same new value: left, notice
      ["c", "0812 3455 0002", "2026-01-01T10:00:00+07:00"], // already right: never changed
      ["d", "+62 0812 3455 0002", "2026-01-01T07:00:00+07:00"], // stale, its new value is held by c: left, notice
      ["e", "+62 (0)812 3455 0003", "2026-01-01T11:00:00+07:00"], // stale, no clash: updated
    ];
    const id = {};
    for (const [label, hp, waktu] of baris) {
      const r = await pool.query(
        `insert into ujian.peserta (gelombang, nama, hp, hp_norm, sekolah, tahun_lulus, setuju, daftar_at)
         values ('UJIKEDUA', 'Peserta Lama', $1, $2, 'SMK Contoh', 2024, true, $3) returning id`,
        [hp, hpNormLama(hp), waktu]);
      id[label] = r.rows[0].id;
    }
    const hpNorm = async () => {
      const r = await pool.query("select id, hp_norm from ujian.peserta where id = any($1::uuid[])", [Object.values(id)]);
      const per = Object.fromEntries(r.rows.map((x) => [x.id, x.hp_norm]));
      return Object.fromEntries(Object.entries(id).map(([label, i]) => [label, per[i]]));
    };
    const harapan = {
      a: "81234550001", b: "06281234550001", c: "81234550002", d: "081234550002", e: "81234550003",
    };
    try {
      const skema = fs.readFileSync(path.join(AKAR, "db/skema.sql"), "utf8");
      for (let kali = 0; kali < 2; kali++) {
        const notice = await denganNotice(skema);
        assert.deepEqual(await hpNorm(), harapan);
        for (const label of ["b", "d"]) assert.equal(notice.filter((m) => m.includes(id[label])).length, 1, label);
        for (const label of ["a", "c", "e"]) assert.equal(notice.filter((m) => m.includes(id[label])).length, 0, label);
      }
      for (const hp of ["0812 3455 0001", "0812 3455 0002", "0812 3455 0003"]) {
        assert.deepEqual(await api("ujian_daftar", { p_kode: "UJIKEDUA", p_data: dataPeserta({ hp }) }),
          ditolak("SUDAH_TERDAFTAR"), hp);
      }
    } finally {
      await pool.query("delete from ujian.peserta where id = any($1::uuid[])", [Object.values(id)]);
    }
  });

  test("skema.sql upgrades the reviewed version (256b683) in place: data kept, new column, new rule", async (t) => {
    const lama = spawnSync("git", ["-C", AKAR, "show", "256b683:db/skema.sql"], { encoding: "utf8" });
    if (lama.status !== 0) {
      t.skip("the git history with commit 256b683 is not available");
      return;
    }
    const uAdmin = new URL(URL_DB);
    const namaLama = `${decodeURIComponent(uAdmin.pathname.slice(1))}_lama`;
    uAdmin.pathname = "/postgres";
    const uLama = new URL(URL_DB);
    uLama.pathname = `/${namaLama}`;
    const admin = new pg.Client({ connectionString: uAdmin.toString() });
    await admin.connect();
    let c;
    try {
      await admin.query(`drop database if exists "${namaLama}" with (force)`);
      await admin.query(`create database "${namaLama}"`);
      c = new pg.Client({ connectionString: uLama.toString() });
      await c.connect();
      await c.query(lama.stdout);
      await c.query(fs.readFileSync(path.join(AKAR, "db/contoh.sql"), "utf8"));
      const panggil = async (sql, params) => (await c.query(`select ${sql} as r`, params)).rows[0].r;
      const p1 = await panggil("public.ujian_daftar('UJICOBA', $1::jsonb)", [JSON.stringify(dataPeserta({ hp: "0812 3433 0001" }))]);
      const p2 = await panggil("public.ujian_daftar('UJICOBA', $1::jsonb)", [JSON.stringify(dataPeserta({ hp: "+62 0812 3433 0002" }))]);
      assert.equal(p1.ok && p2.ok, true);
      await panggil("public.ujian_mulai_bagian($1, 'numerik')", [p1.token]);
      await panggil("public.ujian_kirim_bagian($1, 'numerik', $2::jsonb, 0)", [p1.token, JSON.stringify({ cn1: { pilih: 1 } })]);
      assert.equal((await c.query("select hp_norm from ujian.peserta where token = $1", [p2.token])).rows[0].hp_norm,
        "081234330002"); // the earlier rule

      const skema = fs.readFileSync(path.join(AKAR, "db/skema.sql"), "utf8");
      await c.query(skema);
      await c.query(skema);
      const p = await c.query("select token, hp_norm, klien_id from ujian.peserta order by daftar_at");
      assert.deepEqual(p.rows.map((r) => [r.token, r.hp_norm, r.klien_id]),
        [[p1.token, "81234330001", null], [p2.token, "81234330002", null]]);
      assert.equal((await c.query("select count(*)::int as n from ujian.jawaban")).rows[0].n, 2);
      const st = await panggil("public.ujian_status($1)", [p1.token]);
      assert.deepEqual(st.bagian.slice(0, 2).map((b) => [b.kode, b.status, typeof b.petunjuk]),
        [["numerik", "selesai", "string"], ["penalaran", "belum", "string"]]);
      assert.deepEqual(await panggil("public.ujian_daftar('UJICOBA', $1::jsonb)", [JSON.stringify(dataPeserta({ hp: "0812 3433 0002" }))]),
        ditolak("SUDAH_TERDAFTAR"));
      assert.deepEqual((await c.query("select tuntas from ujian.v_hasil order by daftar_at")).rows, [{ tuntas: false }, { tuntas: false }]);
    } finally {
      await c?.end();
      await admin.query(`drop database if exists "${namaLama}" with (force)`);
      await admin.end();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Revision 7: the visit log (public.ujian_catat, ujian.kunjungan, ujian.v_kunjungan)
// ---------------------------------------------------------------------------------------------------------

describe("revision 7: visit log", () => {
  const BATCH = ["UJILIHAT", "UJIPENUH"];
  const UA = "Mozilla/5.0 (Linux; Android 13; HP Contoh) uji";
  const KLIEN = "1b4e28ba-2fa1-4d3b-a3f5-ef19a5c1b0aa";

  const catat = (p_data, p_kode = "UJILIHAT") => api("ujian_catat", { p_kode, p_data });
  const laporan = (lebih = {}) => ({ kejadian: "buka", tanda: "ab12", klien_id: KLIEN, user_agent: UA, layar: "360x740@3", ...lebih });
  const baris = async (gelombang = "UJILIHAT") =>
    (await pool.query(
      `select kejadian, tanda, klien_id::text as klien_id, user_agent, layar, saat from ujian.kunjungan
        where gelombang = $1 order by id`, [gelombang])).rows;
  const jumlah = async () => (await pool.query("select count(*)::int as n from ujian.kunjungan")).rows[0].n;
  let nomorUndangan = 0;
  /** An invitation that carries `tanda` (only such a tag is stored by ujian_catat). */
  const undangTanda = async (tanda, gelombang = "UJILIHAT") => {
    nomorUndangan += 1;
    await pool.query("insert into ujian.undangan (gelombang, hp_norm, tanda) values ($1, $2, $3)",
      [gelombang, `8128${String(nomorUndangan).padStart(7, "0")}`, tanda]);
  };
  const bersihkan = async () => {
    for (const t of ["kunjungan", "undangan", "peserta"]) {
      await pool.query(`delete from ujian.${t} where gelombang = any($1)`, [BATCH]);
    }
  };

  before(async () => {
    await pool.query(`insert into ujian.gelombang (kode, nama, aktif) values
      ('UJILIHAT', 'Gelombang contoh kunjungan', true), ('UJIPENUH', 'Gelombang contoh penuh', true)`);
  });
  beforeEach(bersihkan);
  after(async () => {
    await bersihkan();
    await pool.query("delete from ujian.gelombang where kode = any($1)", [BATCH]);
  });

  test("a fitting report is stored with every field", async () => {
    await undangTanda("ab12");
    await undangTanda("ab12cd");
    const sebelum = Date.now();
    assert.deepEqual(await catat(laporan({ tanda: "AB12cd", user_agent: "u".repeat(400) }), " ujilihat "), { ok: true });
    assert.deepEqual(await catat(laporan({ kejadian: "excel", layar: "1366x768@1.25" })), { ok: true });
    const r = await baris();
    assert.deepEqual(r.map(({ saat, ...x }) => x), [
      { kejadian: "buka", tanda: "ab12cd", klien_id: KLIEN, user_agent: "u".repeat(300), layar: "360x740@3" },
      { kejadian: "excel", tanda: "ab12", klien_id: KLIEN, user_agent: UA, layar: "1366x768@1.25" },
    ]);
    for (const x of r) assert.ok(Math.abs(x.saat.getTime() - sebelum) < 30000, String(x.saat));
  });

  test("the answer is exactly {ok:true} whatever is sent, and a refused report writes nothing", async () => {
    assert.deepEqual(await catat(laporan()), { ok: true });
    const n = await jumlah();
    const ditolakDiam = [
      ["unknown code", "SALAH123", laporan({ tanda: "zz99" })],
      ["closed batch", "UJITUTUP", laporan()],
      ["other kejadian", "UJILIHAT", laporan({ kejadian: "hapus" })],
      ["upper-case kejadian", "UJILIHAT", laporan({ kejadian: "BUKA" })],
      ["kejadian missing", "UJILIHAT", { tanda: "ab12" }],
      ["kejadian not text", "UJILIHAT", laporan({ kejadian: ["buka"] })],
      ["p_data a string", "UJILIHAT", "buka"],
      ["p_data an array", "UJILIHAT", [laporan()]],
      ["p_data a number", "UJILIHAT", 7],
      ["p_data null", "UJILIHAT", null],
      ["code null", null, laporan({ tanda: "zz99" })],
      ["both null", null, null],
    ];
    for (const [label, p_kode, p_data] of ditolakDiam) {
      assert.deepEqual(await api("ujian_catat", { p_kode, p_data }), { ok: true }, label);
      assert.equal(await jumlah(), n, label);
    }
  });

  test("a tag, id or screen size that does not fit is stored empty while the row is still written", async () => {
    const kasus = [
      [{ tanda: "AB12" }, "tanda", "ab12"], // upper case is folded, not refused
      [{ tanda: "abc" }, "tanda", ""],
      [{ tanda: "a".repeat(13) }, "tanda", ""],
      [{ tanda: "ab'12" }, "tanda", ""],
      [{ tanda: "x'); drop table ujian.kunjungan; --" }, "tanda", ""],
      [{ tanda: 1234 }, "tanda", ""],
      [{ tanda: undefined }, "tanda", ""],
      [{ tanda: "zz99" }, "tanda", ""], // well formed, but no invitation carries it
      [{ layar: "360x740@3" }, "layar", "360x740@3"],
      [{ layar: "360x740" }, "layar", "360x740"],
      [{ layar: "abc" }, "layar", ""],
      [{ layar: "9".repeat(30) }, "layar", ""],
      [{ layar: undefined }, "layar", ""],
      [{ klien_id: "bukan-uuid" }, "klien_id", null],
      [{ klien_id: `${KLIEN}0` }, "klien_id", null],
      [{ klien_id: undefined }, "klien_id", null],
      [{ user_agent: undefined }, "user_agent", ""],
      [{ user_agent: { a: 1 } }, "user_agent", ""],
    ];
    for (const [lebih, kolom, harapan] of kasus) {
      await bersihkan();
      await undangTanda("ab12");
      const label = JSON.stringify(lebih) ?? kolom;
      assert.deepEqual(await catat(laporan(lebih)), { ok: true }, label);
      const r = await baris();
      assert.equal(r.length, 1, `${label} ${kolom}`);
      assert.equal(r[0][kolom], harapan, `${label} ${kolom}`);
    }
  });

  test("a tag is stored only when an invitation of that batch carries it", async () => {
    await undangTanda("ab12", "UJIPENUH");
    assert.deepEqual(await catat(laporan({ tanda: "ab12" })), { ok: true }); // invited, but in another batch
    assert.deepEqual(await catat(laporan({ tanda: "zz99", kejadian: "excel" })), { ok: true });
    assert.deepEqual(await catat(laporan({ tanda: "AB12" }), "UJIPENUH"), { ok: true });
    assert.deepEqual((await baris()).map((x) => [x.kejadian, x.tanda]), [["buka", ""], ["excel", ""]]);
    assert.deepEqual((await baris("UJIPENUH")).map((x) => x.tanda), ["ab12"]);
  });

  test("the same report from the same browser is stored once within 60 s, again after that", async () => {
    await undangTanda("ab12");
    await undangTanda("cd34");
    await undangTanda("ab12", "UJIPENUH");
    await catat(laporan());
    await catat(laporan());
    await catat(laporan({ layar: "400x800" })); // the screen size does not make it another report
    assert.equal((await baris()).length, 1);
    let n = 1;
    for (const lebih of [{ kejadian: "excel" }, { tanda: "cd34" }, { klien_id: "2c5f39cb-3ab2-4e4c-b4a6-fa2ab6d2c1bb" },
      { klien_id: undefined }, { user_agent: "peramban lain" }]) {
      await catat(laporan(lebih));
      n += 1;
      assert.equal((await baris()).length, n, JSON.stringify(lebih));
      await catat(laporan(lebih));
      assert.equal((await baris()).length, n, `repeat of ${JSON.stringify(lebih)}`);
    }
    await catat(laporan(), "UJIPENUH"); // another batch is another report
    assert.equal((await baris("UJIPENUH")).length, 1);

    await pool.query("update ujian.kunjungan set saat = saat - interval '61 seconds' where gelombang = 'UJILIHAT'");
    await catat(laporan());
    assert.equal((await baris()).length, n + 1);
  });

  const isiPenuh = (banyak, tanda) => pool.query(
    `insert into ujian.kunjungan (gelombang, kejadian, tanda, saat)
     select 'UJIPENUH', 'buka', $2, now() - interval '1 day' from generate_series(1, $1::int)`, [banyak, tanda]);
  const hitungTanda = async (tanda, gelombang = "UJIPENUH") =>
    (await pool.query("select count(*)::int as n from ujian.kunjungan where gelombang = $1 and tanda = $2",
      [gelombang, tanda])).rows[0].n;

  test("untagged reports share 2000 rows per batch; a tagged report is still stored then", async () => {
    await undangTanda("ab12", "UJIPENUH");
    await isiPenuh(1999, "");
    assert.deepEqual(await catat(laporan({ tanda: "" }), "UJIPENUH"), { ok: true });
    assert.equal(await hitungTanda(""), 2000, "the 2000th row is stored");
    assert.deepEqual(await catat(laporan({ tanda: "", kejadian: "excel" }), "UJIPENUH"), { ok: true });
    assert.deepEqual(await catat(laporan({ tanda: "zz99" }), "UJIPENUH"), { ok: true }); // uninvited: untagged
    assert.equal(await hitungTanda(""), 2000, "nothing above 2000");
    assert.deepEqual(await catat(laporan(), "UJIPENUH"), { ok: true });
    assert.equal(await hitungTanda("ab12"), 1);
    assert.deepEqual(await catat(laporan({ tanda: "" })), { ok: true });
    assert.equal(await hitungTanda("", "UJILIHAT"), 1, "another batch is not affected");
  });

  test("each invitation's tag has 200 rows of its own", async () => {
    await undangTanda("ab12", "UJIPENUH");
    await undangTanda("cd34", "UJIPENUH");
    await undangTanda("ab12");
    await isiPenuh(199, "ab12");
    assert.deepEqual(await catat(laporan(), "UJIPENUH"), { ok: true });
    assert.equal(await hitungTanda("ab12"), 200, "the 200th row is stored");
    assert.deepEqual(await catat(laporan({ kejadian: "excel" }), "UJIPENUH"), { ok: true });
    assert.equal(await hitungTanda("ab12"), 200, "nothing above 200");
    await catat(laporan({ tanda: "cd34" }), "UJIPENUH");
    await catat(laporan({ tanda: "" }), "UJIPENUH");
    await catat(laporan());
    assert.deepEqual([await hitungTanda("cd34"), await hitungTanda(""), await hitungTanda("ab12", "UJILIHAT")], [1, 1, 1]);
  });

  test("a report that cannot be stored (read-only transaction) gets the same answer and stores nothing", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin read only");
      await c.query("set local role anon");
      const r = await c.query("select public.ujian_catat('UJILIHAT', $1::jsonb) as r", [JSON.stringify(laporan())]);
      assert.deepEqual(r.rows[0].r, { ok: true });
      await c.query("commit");
    } finally {
      await c.query("rollback").catch(() => {});
      c.release();
    }
    assert.deepEqual(await baris(), []);
  });

  test("deleting a batch removes its visits", async () => {
    await pool.query("insert into ujian.gelombang (kode, nama, aktif) values ('UJIHAPUS', 'Gelombang contoh dihapus', true)");
    try {
      await catat(laporan(), "UJIHAPUS");
      assert.equal((await baris("UJIHAPUS")).length, 1);
      await pool.query("delete from ujian.gelombang where kode = 'UJIHAPUS'");
      assert.deepEqual(await baris("UJIHAPUS"), []);
    } finally {
      await pool.query("delete from ujian.kunjungan where gelombang = 'UJIHAPUS'");
      await pool.query("delete from ujian.gelombang where kode = 'UJIHAPUS'");
    }
  });

  test("anon and authenticated cannot touch the log, the view or the tags; service_role reads both", async () => {
    await catat(laporan());
    for (const peran of ["anon", "authenticated"]) {
      for (const sql of [
        "select * from ujian.kunjungan",
        "insert into ujian.kunjungan (gelombang, kejadian) values ('UJILIHAT', 'buka')",
        "update ujian.kunjungan set tanda = 'zz99'",
        "delete from ujian.kunjungan",
        "select * from ujian.v_kunjungan",
        "select tanda, nama from ujian.undangan",
      ]) {
        await assert.rejects(sebagai(peran, sql, [], true), (e) => e.code === "42501", `${peran}: ${sql}`);
      }
      for (const nama of ["ujian.kunjungan", "ujian.v_kunjungan", "ujian.undangan"]) {
        const h = await pool.query("select has_table_privilege($1, $2, 'select, insert, update, delete') as h", [peran, nama]);
        assert.equal(h.rows[0].h, false, `${peran} ${nama}`);
      }
    }
    assert.equal((await sebagai("service_role", "select * from ujian.kunjungan where gelombang = 'UJILIHAT'")).rowCount, 1);
    assert.equal((await sebagai("service_role", "select * from ujian.v_kunjungan where gelombang = 'UJILIHAT'")).rowCount, 1);
  });

  const lihat = async () =>
    (await sebagai("service_role",
      "select tanda, nama_undangan, nama_peserta, klien_id::text as klien_id from ujian.v_kunjungan where gelombang = 'UJILIHAT' order by id"))
      .rows;

  test("v_kunjungan adds the invitation's name and the later registration's name, one row per visit", async () => {
    await pool.query(
      `insert into ujian.undangan (gelombang, hp_norm, tanda, nama) values
       ('UJILIHAT', '81299900001', 'ab12', 'Undangan Contoh'), ('UJILIHAT', '81299900002', null, 'Tanpa Tanda'),
       ('UJILIHAT', '81299900003', null, 'Tanpa Tanda Dua'), ('UJIPENUH', '81299900001', 'ab12', 'Gelombang Lain')`);
    const lain = "2c5f39cb-3ab2-4e4c-b4a6-fa2ab6d2c1bb";
    await catat(laporan({ klien_id: KLIEN }));
    await catat(laporan({ tanda: "", klien_id: lain }));
    await catat(laporan({ tanda: "zz99", klien_id: undefined }));
    assert.deepEqual(await lihat(), [
      { tanda: "ab12", nama_undangan: "Undangan Contoh", nama_peserta: null, klien_id: KLIEN },
      { tanda: "", nama_undangan: null, nama_peserta: null, klien_id: lain },
      { tanda: "", nama_undangan: null, nama_peserta: null, klien_id: null }, // zz99: nobody's tag
    ]);

    // A registration from the same browser, made afterwards; one without a browser id matches no visit.
    await daftar({ nama: "Peserta Kunjungan", klien_id: KLIEN }, "UJILIHAT");
    await daftar({ nama: "Peserta Tanpa Klien" }, "UJILIHAT");
    assert.deepEqual((await lihat()).map((x) => [x.nama_undangan, x.nama_peserta]),
      [["Undangan Contoh", "Peserta Kunjungan"], [null, null], [null, null]]);
  });

  test("v_kunjungan keeps one row per visit when one browser registered two phone numbers", async () => {
    await catat(laporan({ tanda: "" }));
    // ujian_daftar accepts this: the same browser id with another number (e.g. a corrected typing mistake).
    await daftar({ nama: "Peserta Nomor Satu", klien_id: KLIEN }, "UJILIHAT");
    await daftar({ nama: "Peserta Nomor Dua", klien_id: KLIEN }, "UJILIHAT");
    const r = await lihat();
    assert.equal(r.length, 1, `one visit, ${r.length} rows: ${JSON.stringify(r)}`);
    assert.equal(r[0].nama_peserta, "Peserta Nomor Satu", "the first to register from that browser");
    // "First" is by registration time, not by the order the rows happen to be read in.
    await pool.query("update ujian.peserta set daftar_at = daftar_at - interval '1 hour' where nama = 'Peserta Nomor Dua'");
    assert.deepEqual((await lihat()).map((x) => x.nama_peserta), ["Peserta Nomor Dua"]);
  });

  test("a tag is unique within a batch; invitations without a tag are not limited", async () => {
    const undang = (gelombang, hp, tanda) =>
      pool.query("insert into ujian.undangan (gelombang, hp_norm, tanda) values ($1, $2, $3)", [gelombang, hp, tanda]);
    await undang("UJILIHAT", "81299900001", "ab12");
    await assert.rejects(undang("UJILIHAT", "81299900002", "ab12"), (e) => e.code === "23505");
    await undang("UJIPENUH", "81299900002", "ab12");
    await undang("UJILIHAT", "81299900003", null);
    await undang("UJILIHAT", "81299900004", null);
    for (const tanda of ["abc", "AB12", "a".repeat(13)]) {
      await assert.rejects(undang("UJILIHAT", "81299900005", tanda), (e) => e.code === "23514", tanda);
    }
  });

  test("skema.sql applied again keeps the visits and the tagged invitations", async () => {
    await pool.query(
      `insert into ujian.undangan (gelombang, hp_norm, tanda, nama) values ('UJILIHAT', '81299900001', 'ab12', 'Undangan Contoh')`);
    await catat(laporan());
    await catat(laporan({ kejadian: "excel" }));
    const isi = async () => ({
      kunjungan: (await pool.query("select * from ujian.kunjungan order by id")).rows,
      undangan: (await pool.query("select * from ujian.undangan order by gelombang, hp_norm")).rows,
    });
    const dulu = await isi();
    await pool.query(fs.readFileSync(path.join(AKAR, "db/skema.sql"), "utf8"));
    assert.deepEqual(await isi(), dulu);
    assert.equal((await lihat())[0].nama_undangan, "Undangan Contoh");
    assert.deepEqual(await catat(laporan({ tanda: "cd34" })), { ok: true });
    assert.equal((await baris()).length, 3);
  });
});

// ---------------------------------------------------------------------------------------------------------
// tools/server-lokal.mjs over HTTP
// ---------------------------------------------------------------------------------------------------------

function mentah(port, metode, jalur) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: metode, path: jalur }, (res) => {
      let isi = "";
      res.on("data", (c) => (isi += c));
      res.on("end", () => resolve({ status: res.statusCode, isi }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("server-lokal", () => {
  let srv;
  let dasar;
  let tmp;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ujian-web-"));
    fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><title>contoh</title>");
    fs.writeFileSync(path.join(tmp, "config.js"), "export default { url: 'https://contoh.invalid' };");
    fs.writeFileSync(path.join(tmp, "config.lokal.js"), "export default { url: 'lokal' };");
    srv = await buatServer({ pool, webDir: tmp, uji: true });
    await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
    dasar = `http://127.0.0.1:${srv.server.address().port}`;
  });

  after(async () => {
    await srv?.tutup();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const rpc = (fn, body) =>
    fetch(`${dasar}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: "contoh" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("rpc maps to the function as anon and returns its jsonb", async () => {
    const r = await rpc("ujian_info", { p_kode: "UJICOBA" });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    periksaRahasia("http ujian_info", j);
  });

  test("errors look like PostgREST's", async () => {
    const tidakAda = await rpc("tidak_ada", {});
    assert.equal(tidakAda.status, 404);
    assert.equal((await tidakAda.json()).code, "PGRST202");
    const jsonRusak = await rpc("ujian_info", "{rusak");
    assert.equal(jsonRusak.status, 400);
    const uuidRusak = await rpc("ujian_status", { p_token: "x" });
    assert.equal(uuidRusak.status, 400);
    assert.equal((await uuidRusak.json()).code, "22P02");
    assert.equal((await rpc("ujian_info", [1])).status, 400);
    assert.equal((await fetch(`${dasar}/rest/v1/`)).status, 404);
    assert.equal((await fetch(`${dasar}/rest/v1/gelombang`)).status, 404);
  });

  test("serves web/ statically, config.lokal.js as /config.js, nothing outside web/", async () => {
    const r = await fetch(`${dasar}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/html/);
    assert.match(await (await fetch(`${dasar}/config.js`)).text(), /lokal/);
    for (const jalur of ["/../package.json", "/..%2f..%2fpackage.json", "/%2e%2e/%2e%2e/package.json", "/tidak-ada.js"]) {
      assert.equal((await mentah(srv.server.address().port, "GET", jalur)).status, 404, jalur);
    }
  });

  test("test hook geser-waktu moves a section's start back", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    const r = await fetch(`${dasar}/__uji/geser-waktu`, {
      method: "POST", body: JSON.stringify({ token, bagian: "numerik", detik: 100 }) });
    assert.deepEqual(await r.json(), { ok: true, diubah: 1 });
    const st = await (await rpc("ujian_status", { p_token: token })).json();
    assert.ok(st.bagian[0].sisa_detik >= 259 && st.bagian[0].sisa_detik <= 260);
  });

  test("test hook putus drops the next calls; a retry then succeeds and is stored once", async () => {
    const token = await daftar();
    await mulai(token, "numerik");
    await fetch(`${dasar}/__uji/putus`, { method: "POST", body: JSON.stringify({ kali: 1 }) });
    const body = { p_token: token, p_bagian: "numerik", p_jawaban: { cn1: { pilih: 1 } }, p_pindah_tab: 0 };
    await assert.rejects(rpc("ujian_kirim_bagian", body));
    assert.deepEqual(await jawabanDb(token), {}); // dropped before running
    await fetch(`${dasar}/__uji/putus`, { method: "POST", body: JSON.stringify({ kali: 1, setelah: true }) });
    await assert.rejects(rpc("ujian_kirim_bagian", body));
    assert.equal((await jawabanDb(token)).cn1.poin, "1"); // ran, but the answer was lost
    const ulang = await rpc("ujian_kirim_bagian", { ...body, p_jawaban: { cn1: { pilih: 0 } } });
    assert.deepEqual(await ulang.json(), { ok: true, berikut: "penalaran" });
    assert.equal((await jawabanDb(token)).cn1.poin, "1");
  });

  test("test hooks do not exist without UJIAN_UJI", async () => {
    const biasa = await buatServer({ pool, webDir: tmp, uji: false });
    await new Promise((r) => biasa.server.listen(0, "127.0.0.1", r));
    try {
      const port = biasa.server.address().port;
      const r = await fetch(`http://127.0.0.1:${port}/__uji/putus`, { method: "POST", body: '{"kali":5}' });
      assert.equal(r.status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${port}/rest/v1/rpc/ujian_info`, {
        method: "POST", body: '{"p_kode":"UJICOBA"}' })).status, 200);
    } finally {
      await biasa.tutup();
    }
  });
});
