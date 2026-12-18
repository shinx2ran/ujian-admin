#!/usr/bin/env node
// Turns the private question file into seed SQL for the database.
//
//   node tools/buat-seed.mjs <soal.json> <keluar.sql> <KODE> <nama gelombang>
//
// Input: {numerik: [mc], penalaran: [mc], teliti: [{id, kiri, kanan, sama}], arsip: [mc],
//         sikap: [{id, teks, opsi, skor}], tulis: [{id, teks, rubrik, contoh_baik, contoh_lemah}]}
// where mc = {id, teks, tabel?, opsi, kunci}. Other top-level keys (cadangan, pembahasan, ...) and other
// fields inside an item are ignored. The output replaces every section and question (delete and insert in
// one transaction) and upserts the batch. It holds questions and answer keys: keep real input and output in
// private/ (git-ignored), never in the repository.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Sections in order: [kode, judul, jenis, detik, bobot, petunjuk]
export const BAGIAN = [
  ["numerik", "Logika berhitung", "pg", 360, 30,
    "Hitung dengan teliti, lalu pilih satu jawaban yang paling tepat. Boleh menghitung di kertas coretan."],
  ["penalaran", "Penalaran", "pg", 240, 25,
    "Perhatikan pola atau keterangan pada setiap soal, lalu pilih satu jawaban yang paling tepat."],
  ["teliti", "Ketelitian", "pasangan", 60, 10,
    "Bandingkan tulisan kiri dan kanan. Tekan Sama jika keduanya persis sama, Beda jika ada perbedaan " +
    "sekecil apa pun. Jawaban yang salah mengurangi nilai, jadi lebih baik dikosongkan daripada menebak."],
  ["arsip", "Rekap dan pengarsipan", "pg", 240, 20,
    "Soal tentang merekap data dan menyusun arsip. Pilih satu jawaban yang paling tepat."],
  ["sikap", "Sikap kerja", "sikap", 120, 10,
    "Pilih tindakan yang paling sesuai dengan cara Anda bekerja sehari-hari."],
  ["tulis", "Jawaban tertulis", "tulis", 180, 5,
    "Jawab dengan kalimat Anda sendiri, singkat dan jelas."],
];

const POLA_ID = /^[A-Za-z0-9_-]{1,40}$/;
const POLA_KODE = /^[A-Z0-9]{6,12}$/;

function teksWajib(nilai, tempat) {
  if (typeof nilai !== "string" || nilai.trim() === "") throw new Error(`${tempat}: must be a non-empty string`);
  return nilai;
}

function opsiEmpat(nilai, tempat) {
  if (!Array.isArray(nilai) || nilai.length !== 4) throw new Error(`${tempat}: opsi must be an array of 4 strings`);
  nilai.forEach((o, i) => teksWajib(o, `${tempat}.opsi[${i}]`));
  return nilai;
}

function tabelOpsional(nilai, tempat) {
  if (nilai === undefined || nilai === null) return undefined;
  const sel = (x) => typeof x === "string" || typeof x === "number";
  if (typeof nilai !== "object" || !Array.isArray(nilai.kepala) || !Array.isArray(nilai.baris)
      || !nilai.kepala.every(sel)
      || !nilai.baris.every((b) => Array.isArray(b) && b.length === nilai.kepala.length && b.every(sel))) {
    throw new Error(`${tempat}: tabel must be {kepala: [..], baris: [[..]]} with rows as long as kepala`);
  }
  return { kepala: nilai.kepala, baris: nilai.baris };
}

function bilanganBulat(nilai, min, maks, tempat) {
  if (!Number.isInteger(nilai) || nilai < min || nilai > maks) throw new Error(`${tempat}: must be an integer ${min}..${maks}`);
  return nilai;
}

/** Validates one item and returns {id, isi, kunci} for its section kind. */
function ubahSoal(kodeBagian, jenis, item, tempat) {
  if (!item || typeof item !== "object") throw new Error(`${tempat}: must be an object`);
  const id = item.id;
  if (typeof id !== "string" || !POLA_ID.test(id)) throw new Error(`${tempat}: id must match ${POLA_ID}`);
  switch (jenis) {
    case "pg": {
      const isi = { teks: teksWajib(item.teks, `${tempat}.teks`) };
      const tabel = tabelOpsional(item.tabel, `${tempat}.tabel`);
      if (tabel) isi.tabel = tabel;
      isi.opsi = opsiEmpat(item.opsi, tempat);
      return { id, isi, kunci: { kunci: bilanganBulat(item.kunci, 0, 3, `${tempat}.kunci`) } };
    }
    case "pasangan": {
      const isi = { kiri: teksWajib(item.kiri, `${tempat}.kiri`), kanan: teksWajib(item.kanan, `${tempat}.kanan`) };
      if (typeof item.sama !== "boolean") throw new Error(`${tempat}.sama: must be true or false`);
      if (item.sama !== (isi.kiri === isi.kanan)) throw new Error(`${tempat}.sama: does not match kiri/kanan`);
      return { id, isi, kunci: { sama: item.sama } };
    }
    case "sikap": {
      const isi = { teks: teksWajib(item.teks, `${tempat}.teks`), opsi: opsiEmpat(item.opsi, tempat) };
      if (!Array.isArray(item.skor) || item.skor.length !== 4) throw new Error(`${tempat}.skor: must be 4 integers 0..3`);
      item.skor.forEach((s, i) => bilanganBulat(s, 0, 3, `${tempat}.skor[${i}]`));
      return { id, isi, kunci: { skor: item.skor } };
    }
    case "tulis": {
      const isi = { teks: teksWajib(item.teks, `${tempat}.teks`) };
      if (!Array.isArray(item.rubrik) || item.rubrik.length === 0) throw new Error(`${tempat}.rubrik: must be a non-empty array`);
      item.rubrik.forEach((r, i) => teksWajib(r, `${tempat}.rubrik[${i}]`));
      return {
        id,
        isi,
        kunci: {
          rubrik: item.rubrik,
          contoh_baik: teksWajib(item.contoh_baik, `${tempat}.contoh_baik`),
          contoh_lemah: teksWajib(item.contoh_lemah, `${tempat}.contoh_lemah`),
        },
      };
    }
    default:
      throw new Error(`unknown jenis ${jenis} for ${kodeBagian}`);
  }
}

/** SQL string literal (standard_conforming_strings is on in PostgreSQL 9.1+). */
function lit(nilai) {
  const s = String(nilai);
  if (s.includes("\u0000")) throw new Error("text must not contain NUL characters");
  return `'${s.replaceAll("'", "''")}'`;
}

/** Builds the seed SQL; throws an Error naming the first problem in the input. */
export function buatSeed(data, kode, namaGelombang) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("input must be a JSON object");
  // PostgreSQL jsonb cannot hold \u0000.
  if (JSON.stringify(data).includes("\\u0000")) throw new Error("input must not contain NUL characters");
  const kodeNorm = String(kode ?? "").trim().toUpperCase();
  if (!POLA_KODE.test(kodeNorm)) throw new Error("KODE must be 6-12 upper-case letters or digits");
  teksWajib(namaGelombang, "nama gelombang");

  const dilihat = new Set();
  const barisBagian = [];
  const barisSoal = [];
  BAGIAN.forEach(([kodeBagian, judul, jenis, detik, bobot, petunjuk], i) => {
    const daftar = data[kodeBagian];
    if (!Array.isArray(daftar) || daftar.length === 0) throw new Error(`${kodeBagian}: must be a non-empty array`);
    barisBagian.push(`  (${lit(kodeBagian)}, ${i + 1}, ${lit(judul)}, ${lit(petunjuk)}, ${lit(jenis)}, ${detik}, ${bobot})`);
    daftar.forEach((item, j) => {
      const s = ubahSoal(kodeBagian, jenis, item, `${kodeBagian}[${j}]`);
      if (dilihat.has(s.id)) throw new Error(`${kodeBagian}[${j}]: duplicate id ${s.id}`);
      dilihat.add(s.id);
      barisSoal.push(`  (${lit(s.id)}, ${lit(kodeBagian)}, ${j + 1}, ${lit(JSON.stringify(s.isi))}::jsonb, ` +
        `${lit(JSON.stringify(s.kunci))}::jsonb, true)`);
    });
  });

  return [
    "-- Seed generated by tools/buat-seed.mjs. It holds questions and answer keys:",
    "-- keep real seeds in private/ (git-ignored). Run after db/skema.sql.",
    "begin;",
    "delete from ujian.soal;",
    "delete from ujian.bagian;",
    "insert into ujian.bagian (kode, urut, judul, petunjuk, jenis, detik, bobot) values",
    barisBagian.join(",\n") + ";",
    "insert into ujian.soal (id, bagian, urut, isi, kunci, aktif) values",
    barisSoal.join(",\n") + ";",
    "insert into ujian.gelombang (kode, nama) values",
    `  (${lit(kodeNorm)}, ${lit(namaGelombang.trim())})`,
    "  on conflict (kode) do update set nama = excluded.nama;",
    "commit;",
    "",
  ].join("\n");
}

function utama(argv) {
  if (argv.length !== 4) {
    console.error("Usage: node tools/buat-seed.mjs <soal.json> <keluar.sql> <KODE> <nama gelombang>");
    return 2;
  }
  const [masuk, keluar, kode, nama] = argv;
  try {
    const data = JSON.parse(fs.readFileSync(masuk, "utf8"));
    const sql = buatSeed(data, kode, nama);
    fs.mkdirSync(path.dirname(path.resolve(keluar)), { recursive: true });
    fs.writeFileSync(keluar, sql);
    console.log(`Written ${keluar}`);
    return 0;
  } catch (e) {
    console.error(`buat-seed: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = utama(process.argv.slice(2));
}
