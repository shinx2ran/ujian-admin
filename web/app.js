// The candidate's side of the selection test (docs/KONTRAK.md, "Web app"). Vanilla JS, no build step.
// Rules kept here:
// - Text from the server or the candidate is only ever set with textContent / text nodes (never innerHTML).
// - The database decides everything (order, time, scoring); the client clock is for display only.
// - The token and the answers in progress are kept in localStorage when it is available, so a refresh or a
//   dropped connection loses nothing; without localStorage the app still works, only without resume.
// - Revision 4: a copy of the running section (questions and deadline) is kept too, so a reload without a
//   connection re-opens it; sends and syncs are retried until the connection is back.
import { GalatApi, GalatJaringan, panggil, panggilUlang, sudahDiatur } from "./api.js";

// ---------------------------------------------------------------------------------------------------------
// Storage (optional)
// ---------------------------------------------------------------------------------------------------------

const penyimpanan = (() => {
  try {
    const ls = window.localStorage;
    ls.setItem("ujian.cek", "1");
    ls.removeItem("ujian.cek");
    return ls;
  } catch {
    return null;
  }
})();

function baca(kunci) {
  try {
    const v = penyimpanan?.getItem(kunci);
    return v == null ? null : JSON.parse(v);
  } catch {
    return null;
  }
}
function tulis(kunci, nilai) {
  try {
    penyimpanan?.setItem(kunci, JSON.stringify(nilai));
  } catch {
    // storage full or blocked: carry on without it
  }
}
function hapus(kunci) {
  try {
    penyimpanan?.removeItem(kunci);
  } catch {
    // ignore
  }
}

const K_TOKEN = "ujian.token";
const K_KLIEN = "ujian.klien"; // this browser's id (klien_id), so a lost registration answer can be retried
const K_TANDA = "ujian.tanda"; // the tag of a personal link (?u=TAG), Revision 7
const K_KODE = "ujian.kode"; // the code of the last registration, for "Daftarkan peserta lain di HP ini"
const kDraf = (token, bagian) => `ujian.draf.${token}.${bagian}`;
// Revision 4: the phone's copy of the running section, one per token: {kode, nama, bagian, soal, tenggat},
// tenggat = the wall-clock deadline (ms) from the server's remaining time at its last answer. It lets a reload
// without a connection re-open the section; it goes wherever the draft goes (section sent or over, token
// forgotten). Revision 5: dikirim: true once the send of the section has started (written before the first
// try); such a copy is never opened for editing again, only sent.
const kSesi = (token) => `ujian.sesi.${token}`;
const POLA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLA_KODE = /^[A-Z0-9]{6,12}$/;
const POLA_TANDA = /^[a-z0-9]{4,12}$/;

// How often the remaining time is re-synced from the server while a section runs. Tests may shorten it by
// setting window.__ujianSinkronMs before the app loads; it can never be made longer or switched off.
const SINKRON_MS = (() => {
  const v = Number(window.__ujianSinkronMs);
  return Number.isFinite(v) && v >= 500 && v < 30000 ? v : 30000;
})();

// ---------------------------------------------------------------------------------------------------------
// State and DOM helpers
// ---------------------------------------------------------------------------------------------------------

const s = {
  token: null,
  klienId: null, // see klienId()
  nama: "",
  info: null, // ujian_info answer (after the code screen)
  daftarBagian: [], // ujian_status bagian list
  sesi: null, // the running section, see bukaBagian
};

const $ = (id) => document.getElementById(id);
const utama = $("utama");

/** Builds an element. Children that are strings become text nodes; attributes "on…" become listeners. */
function el(tag, attrs = {}, ...anak) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const a of anak.flat(Infinity)) {
    if (a == null || a === false) continue;
    e.append(a instanceof Node ? a : String(a));
  }
  return e;
}

function umumkan(teks, mendesak = false) {
  const wadah = $(mendesak ? "waktu-umum" : "umum");
  wadah.textContent = "";
  setTimeout(() => {
    wadah.textContent = teks;
  }, 50);
}

/** replaceChildren would print a null or false entry as text ("null"); el() skips them, so does this. */
function adaSaja(isi) {
  return isi.flat(Infinity).filter((x) => x != null && x !== false);
}

/** Shows one screen. The history entry is replaced, never pushed: Back cannot step inside the test. */
function tampil(nama, ...isi) {
  if (nama !== "soal") sembunyikanBilah();
  utama.replaceChildren(...adaSaja(isi));
  utama.dataset.layar = nama;
  try {
    history.replaceState({ layar: nama }, "", location.href);
  } catch {
    // ignore
  }
  window.scrollTo(0, 0);
  const judul = utama.querySelector("h1");
  if (judul) {
    judul.setAttribute("tabindex", "-1");
    judul.focus({ preventScroll: true });
  }
}

function hapusKodeDariAlamat() {
  try {
    const u = new URL(location.href);
    if (u.searchParams.has("k") || u.searchParams.has("u")) {
      u.searchParams.delete("k");
      u.searchParams.delete("u");
      history.replaceState(history.state, "", u.pathname + u.search + u.hash);
    }
  } catch {
    // ignore
  }
}

function aturKodeDiAlamat(kode) {
  try {
    const u = new URL(location.href);
    u.searchParams.set("k", kode);
    history.replaceState(history.state, "", u.pathname + u.search + u.hash);
  } catch {
    // ignore
  }
}

function uuidBaru() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** This browser's id (kept in memory and, when possible, in localStorage); null when no random source works. */
function klienId() {
  // The stored id wins over the one in memory: another tab may have pressed "Daftarkan peserta lain" (which
  // removes it) since this tab last looked, and this tab must then not go on with the earlier person's id.
  const ada = baca(K_KLIEN);
  if (typeof ada === "string" && POLA_UUID.test(ada)) {
    s.klienId = ada.toLowerCase();
    s.klienTakTersimpan = false;
    return s.klienId;
  }
  // Nothing stored. Keep the id in memory only when this browser cannot store one at all.
  if (s.klienId && s.klienTakTersimpan) return s.klienId;
  try {
    s.klienId = uuidBaru();
  } catch {
    s.klienId = null;
    return null;
  }
  tulis(K_KLIEN, s.klienId);
  s.klienTakTersimpan = baca(K_KLIEN) !== s.klienId;
  return s.klienId;
}

const namaDepan = (nama) => String(nama ?? "").trim().split(/\s+/)[0] ?? "";

function tombol(teks, onclick, kelas = "tombol", lain = {}) {
  return el("button", { type: "button", class: kelas, onclick, ...lain }, teks);
}

function formatWaktu(detik) {
  const m = Math.floor(detik / 60);
  const d = detik % 60;
  return `${m}:${String(d).padStart(2, "0")}`;
}

function formatMenit(detik) {
  const m = Math.floor(detik / 60);
  const d = detik % 60;
  if (m === 0) return `${d} detik`;
  return d === 0 ? `${m} menit` : `${m} menit ${d} detik`;
}

const panjang = (t) => [...t].length;

// Runs of shape symbols are wrapped in a larger span; everything stays a text node and line breaks are kept
// by CSS (white-space: pre-wrap).
const POLA_SIMBOL = /([●○■□▲△▼▽◆◇★☆◀▶◁▷]+(?:[ \u00a0]+[●○■□▲△▼▽◆◇★☆◀▶◁▷]+)*)/u;
const POLA_SIMBOL_SAJA = /^[\s●○■□▲△▼▽◆◇★☆◀▶◁▷]+$/u;

function teksBersimbol(teks) {
  const potong = String(teks ?? "").split(POLA_SIMBOL);
  return potong.map((p, i) => (i % 2 === 1 ? el("span", { class: "simbol" }, p) : p)).filter((p) => p !== "");
}

// ---------------------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------------------

const PESAN_SUDAH_TERDAFTAR = "Nomor ini sudah terdaftar untuk ujian ini. Hubungi panitia bila ini keliru.";
// Revision 4 point 3.
const PESAN_KIRIM_MENUNGGU =
  "Belum ada sambungan internet. Jawaban Anda sudah tersimpan di HP ini dan akan terkirim otomatis begitu tersambung. Jangan tutup halaman ini.";
// Revision 5 point 4: when only the answer was lost the clock is running, which the phone cannot know.
const PESAN_MULAI_MENUNGGU = "Belum ada sambungan internet. Bagian ini terbuka otomatis begitu tersambung.";
const PESAN_LURING = "Offline: jawaban tersimpan di HP ini";

function tahunIni() {
  return new Date(Date.now() + 7 * 3600 * 1000).getUTCFullYear(); // WIB, like the database
}

function pesanKolom(kolom) {
  switch (kolom) {
    case "nama":
      return "Tulis nama lengkap Anda (3 sampai 80 huruf).";
    case "hp":
      return "Nomor HP tidak valid atau tidak terdaftar. Pakai nomor WhatsApp yang menerima tautan ujian, contoh 0812 3456 7890.";
    case "sekolah":
      return "Tulis nama sekolah Anda (3 sampai 100 huruf).";
    case "jurusan":
      return "Jurusan paling banyak 60 huruf.";
    case "tahun_lulus":
      return `Tahun lulus harus 4 angka, antara 2015 dan ${tahunIni() + 1}.`;
    case "kota":
      return "Kota paling banyak 60 huruf.";
    case "setuju":
      return "Centang persetujuan ini untuk melanjutkan.";
    default:
      return "Data ini tidak valid. Periksa lagi.";
  }
}

function pesanKode(kode) {
  switch (kode) {
    case "KODE_SALAH":
      return "Kode ujian tidak dikenal atau pendaftaran sudah ditutup. Periksa lagi kode dari panitia.";
    case "SUDAH_TERDAFTAR":
      return PESAN_SUDAH_TERDAFTAR;
    case "TOKEN_SALAH":
      return "Sesi ujian di HP ini tidak dikenali. Masukkan kode ujian lagi, atau hubungi panitia.";
    case "SUDAH_SELESAI":
      return "Ujian Anda sudah selesai dan jawaban sudah tersimpan.";
    case "BAGIAN_SALAH":
      return "Bagian ini sudah ditutup atau belum bisa dibuka. Lanjutkan ke bagian berikutnya.";
    case "DATA_TIDAK_VALID":
      return "Ada data yang belum benar. Periksa lagi.";
    default:
      return "Terjadi gangguan. Coba lagi sebentar lagi.";
  }
}

// ---------------------------------------------------------------------------------------------------------
// Calls (with the "Menyambung ulang…" notice while retrying)
// ---------------------------------------------------------------------------------------------------------

let jumlahMenunggu = 0;

/** saatMenunggu (optional) runs before each pause between tries, after the notice is shown. */
async function panggilAman(fn, args, { saatMenunggu } = {}) {
  let menunggu = false;
  try {
    const r = await panggilUlang(fn, args, {
      saatMenunggu() {
        if (!menunggu) {
          menunggu = true;
          jumlahMenunggu += 1;
          $("sambung").hidden = false;
        }
        saatMenunggu?.();
      },
    });
    tandaLuring(false);
    return r;
  } finally {
    if (menunggu) {
      jumlahMenunggu -= 1;
      if (jumlahMenunggu <= 0) $("sambung").hidden = true;
    }
  }
}

/**
 * Revision 4: the small top-bar notice while a section runs and the server cannot be reached. Announced once
 * each time it appears; removed after the next successful call. It never blocks answering.
 */
function tandaLuring(ada) {
  const e = $("bilah-luring");
  if (!e || ada === !e.hidden) return;
  e.hidden = !ada;
  if (ada) umumkan(PESAN_LURING);
}

/** Removes every draft and the section copy of this token from the phone. */
function hapusSimpananPeserta(token) {
  if (!penyimpanan || !token) return;
  try {
    const awalan = `ujian.draf.${token}.`;
    const salinan = kSesi(token);
    for (let i = penyimpanan.length - 1; i >= 0; i--) {
      const k = penyimpanan.key(i);
      if (k && (k.startsWith(awalan) || k === salinan)) penyimpanan.removeItem(k);
    }
  } catch {
    // ignore
  }
}

/** The stored copy of the running section of this token, or null when there is none or it is unusable. */
function bacaSalinan(token) {
  const v = token ? baca(kSesi(token)) : null;
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.kode !== "string" ||
    !v.bagian ||
    typeof v.bagian !== "object" ||
    v.bagian.kode !== v.kode ||
    !Number.isFinite(v.bagian.detik) ||
    v.bagian.detik <= 0 ||
    !Array.isArray(v.soal) ||
    !Number.isFinite(v.tenggat)
  ) {
    return null;
  }
  return v;
}

function simpanSalinan(d) {
  if (!d || !s.token) return;
  tulis(kSesi(s.token), {
    kode: d.kode,
    nama: s.nama,
    bagian: d.bagian,
    soal: d.soal,
    tenggat: d.tenggat,
    ...(d.dikirim ? { dikirim: true } : {}),
  });
}

/** The section is sent or over: its draft and the copy go. */
function hapusBagianTersimpan(kode) {
  hapus(kDraf(s.token, kode));
  hapus(kSesi(s.token));
}

/** Runs a screen action; an unexpected error shows a screen with "Coba lagi". */
async function jalankan(aksi) {
  try {
    await aksi();
  } catch (e) {
    console.error(e);
    layarGalat(e instanceof GalatApi ? "Permintaan ditolak oleh server." : "Terjadi gangguan.", () => jalankan(aksi));
  }
}

function lupakanPeserta(pesan) {
  if (s.token) {
    hapus(K_TOKEN);
    hapusSimpananPeserta(s.token);
  }
  s.token = null;
  s.sesi = null;
  layarKode(pesan);
}

// ---------------------------------------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------------------------------------

function layarMemuat(teks = "Memuat…") {
  tampil("memuat", el("p", { class: "memuat", role: "status" }, teks));
}

function layarGalat(pesan, ulang) {
  tampil(
    "galat",
    el("h1", {}, "Ada gangguan"),
    el("p", {}, pesan),
    el("p", {}, "Periksa koneksi internet Anda, lalu coba lagi. Jawaban yang sudah diisi tetap tersimpan di HP ini."),
    tombol("Coba lagi", () => (ulang ? ulang() : location.reload())),
  );
}

// 1. Access code ------------------------------------------------------------------------------------------

function normalKode(k) {
  return String(k ?? "").trim().toUpperCase();
}

function layarKode(pesan = "", nilaiAwal = "") {
  const masukan = el("input", {
    id: "kode",
    name: "kode",
    type: "text",
    autocomplete: "off",
    autocapitalize: "characters",
    spellcheck: "false",
    maxlength: "20",
    "aria-describedby": "kode-galat",
    "aria-invalid": pesan ? "true" : null,
  });
  masukan.value = nilaiAwal;
  const galat = el("p", { id: "kode-galat", class: "galat", role: "alert" }, pesan);
  const kirim = el("button", { type: "submit", class: "tombol" }, "Lanjut");
  const form = el(
    "form",
    {
      class: "kartu",
      novalidate: true,
      onsubmit: (ev) => {
        ev.preventDefault();
        const kode = normalKode(masukan.value);
        if (!POLA_KODE.test(kode)) {
          galat.textContent = "Kode ujian terdiri dari 6 sampai 12 huruf atau angka. Periksa lagi kode dari panitia.";
          masukan.setAttribute("aria-invalid", "true");
          masukan.focus();
          return;
        }
        kirim.disabled = true;
        jalankan(() => cekKode(kode));
      },
    },
    el("label", { for: "kode" }, "Kode ujian"),
    masukan,
    galat,
    kirim,
  );
  tampil(
    "kode",
    el("h1", {}, "Ujian Seleksi Admin"),
    el("p", {}, "Masukkan kode ujian yang diberikan panitia."),
    form,
  );
}

/**
 * Revision 7: tells the server that the link was opened ("buka") or that the candidate goes on to the Excel
 * test ("excel"), with the link's tag and the kind of phone. For the owner's overview only: it is never
 * waited for, never retried and never shown, and the test works the same when it fails.
 */
function catat(kejadian, kode) {
  try {
    const tanda = baca(K_TANDA);
    const klien = klienId();
    const layar = `${screen.width}x${screen.height}@${Math.round((devicePixelRatio || 1) * 100) / 100}`;
    panggil(
      "ujian_catat",
      {
        p_kode: kode,
        p_data: {
          kejadian,
          ...(typeof tanda === "string" && POLA_TANDA.test(tanda) ? { tanda } : {}),
          ...(klien ? { klien_id: klien } : {}),
          user_agent: navigator.userAgent.slice(0, 300),
          layar,
        },
      },
      { keepalive: true },
    ).catch(() => {});
  } catch {
    // a report is never worth an error
  }
}

async function cekKode(kode) {
  layarMemuat("Memeriksa kode…");
  const r = await panggilAman("ujian_info", { p_kode: kode });
  if (!r.ok) {
    layarKode(pesanKode(r.kode), kode);
    return;
  }
  catat("buka", kode);
  s.info = { ...r, kode };
  layarData();
}

// 2. Personal data ----------------------------------------------------------------------------------------

const KOLOM = [
  { id: "nama", label: "Nama lengkap", attrs: { autocomplete: "name", maxlength: "80", autocapitalize: "words" } },
  { id: "hp", label: "Nomor HP (WhatsApp)", attrs: { type: "tel", autocomplete: "tel", inputmode: "tel", maxlength: "20" } },
  { id: "sekolah", label: "Asal sekolah", attrs: { maxlength: "100", autocapitalize: "words" } },
  { id: "jurusan", label: "Jurusan", opsional: true, attrs: { maxlength: "60", autocapitalize: "words" } },
  { id: "tahun_lulus", label: "Tahun lulus", attrs: { inputmode: "numeric", maxlength: "4", placeholder: String(tahunIni()) } },
  { id: "kota", label: "Kota tempat tinggal", opsional: true, attrs: { maxlength: "60", autocapitalize: "words" } },
];

/** The database's rule: digits only, leading zeros off, one leading 62 off, leading zeros off again. */
function hpNormal(hp) {
  let d = hp.replace(/[^0-9]/g, "").replace(/^0+/, "");
  if (d.startsWith("62")) d = d.slice(2);
  return d.replace(/^0+/, "");
}

/** The same rules as ujian_daftar, checked early for quick feedback. The database still decides. */
function periksaData(d) {
  const salah = {};
  if (panjang(d.nama) < 3 || panjang(d.nama) > 80) salah.nama = true;
  const n = hpNormal(d.hp);
  if (!d.hp || panjang(d.hp) > 20 || !/^[0-9+() .-]+$/.test(d.hp) || n.length < 9 || n.length > 13) salah.hp = true;
  if (panjang(d.sekolah) < 3 || panjang(d.sekolah) > 100) salah.sekolah = true;
  if (panjang(d.jurusan) > 60) salah.jurusan = true;
  if (!/^[0-9]{4}$/.test(d.tahun_lulus) || +d.tahun_lulus < 2015 || +d.tahun_lulus > tahunIni() + 1) salah.tahun_lulus = true;
  if (panjang(d.kota) > 60) salah.kota = true;
  if (d.setuju !== true) salah.setuju = true;
  return salah;
}

function layarData() {
  const masukan = {};
  const galat = {};
  const baris = KOLOM.map((k) => {
    galat[k.id] = el("p", { id: `${k.id}-galat`, class: "galat" });
    masukan[k.id] = el("input", {
      id: k.id,
      name: k.id,
      type: "text",
      "aria-describedby": `${k.id}-galat`,
      ...k.attrs,
    });
    return el(
      "div",
      { class: "isian" },
      el("label", { for: k.id }, k.label, k.opsional ? el("span", { class: "opsional" }, " (boleh dikosongkan)") : null),
      masukan[k.id],
      galat[k.id],
    );
  });
  const setuju = el("input", { id: "setuju", name: "setuju", type: "checkbox", "aria-describedby": "setuju-galat" });
  galat.setuju = el("p", { id: "setuju-galat", class: "galat" });
  masukan.setuju = setuju;
  const pesanUmum = el("div", { class: "kotak-galat", role: "alert", hidden: true });
  const kirim = el("button", { type: "submit", class: "tombol" }, "Daftar");

  function tandai(salah, fokus = true) {
    let pertama = null;
    for (const id of Object.keys(galat)) {
      const ada = !!salah[id];
      galat[id].textContent = ada ? pesanKolom(id) : "";
      if (ada) masukan[id].setAttribute("aria-invalid", "true");
      else masukan[id].removeAttribute("aria-invalid");
      if (ada && !pertama) pertama = masukan[id];
    }
    if (pertama && fokus) pertama.focus();
  }

  function tampilkanPesan(teks) {
    pesanUmum.textContent = teks;
    pesanUmum.hidden = !teks;
  }

  const form = el(
    "form",
    {
      class: "kartu",
      novalidate: true,
      onsubmit: async (ev) => {
        ev.preventDefault();
        tampilkanPesan("");
        const d = {
          nama: masukan.nama.value.trim(),
          hp: masukan.hp.value.trim(),
          sekolah: masukan.sekolah.value.trim(),
          jurusan: masukan.jurusan.value.trim(),
          tahun_lulus: masukan.tahun_lulus.value.trim(),
          kota: masukan.kota.value.trim(),
          setuju: setuju.checked,
        };
        const salah = periksaData(d);
        tandai(salah);
        if (Object.keys(salah).length) return;
        kirim.disabled = true;
        kirim.textContent = "Mendaftar…";
        let r;
        try {
          // Retried on network errors like every other call: with the same klien_id a repeat returns the
          // first registration's token instead of SUDAH_TERDAFTAR.
          const klien = klienId();
          r = await panggilAman("ujian_daftar", {
            p_kode: s.info.kode,
            p_data: { ...d, user_agent: navigator.userAgent.slice(0, 300), ...(klien ? { klien_id: klien } : {}) },
          });
        } catch {
          tampilkanPesan("Terjadi gangguan. Coba lagi sebentar lagi.");
          kirim.disabled = false;
          kirim.textContent = "Daftar";
          return;
        }
        kirim.disabled = false;
        kirim.textContent = "Daftar";
        if (r.ok) {
          s.token = r.token;
          s.nama = d.nama;
          tulis(K_TOKEN, r.token);
          tulis(K_KODE, s.info.kode);
          hapusKodeDariAlamat();
          // Routed by ujian_status: a returned token of a test already under way or finished resumes there.
          jalankan(() => arahkan({ aturan: true }));
          return;
        }
        if (r.kode === "DATA_TIDAK_VALID") {
          tandai({ [r.kolom in galat ? r.kolom : "nama"]: true });
          return;
        }
        if (r.kode === "KODE_SALAH") {
          layarKode(pesanKode(r.kode), s.info.kode);
          return;
        }
        tampilkanPesan(pesanKode(r.kode));
        pesanUmum.focus?.();
      },
    },
    pesanUmum,
    baris,
    el(
      "div",
      { class: "isian" },
      el("label", { class: "centang", for: "setuju" }, setuju, el("span", {}, "Data saya dipakai hanya untuk seleksi ini")),
      galat.setuju,
    ),
    kirim,
  );
  pesanUmum.setAttribute("tabindex", "-1");

  tampil(
    "data",
    el("h1", {}, "Data diri"),
    el("p", { class: "redup" }, s.info.gelombang),
    el("p", {}, "Isi data diri Anda dengan benar. Nomor HP dipakai panitia untuk menghubungi Anda."),
    form,
  );
}

// 3. Rules ------------------------------------------------------------------------------------------------

function layarAturan() {
  const info = s.info;
  const daftar = el(
    "ol",
    { class: "daftar-bagian" },
    (info?.bagian ?? []).map((b) =>
      el("li", {}, el("span", { class: "tebal" }, b.judul), el("span", { class: "redup" }, ` · ${b.jumlah} soal · ${formatMenit(b.detik)}`)),
    ),
  );
  tampil(
    "aturan",
    el("h1", {}, "Sebelum mulai"),
    info
      ? el(
          "section",
          { class: "kartu" },
          el("h2", {}, `Ujian ini terdiri dari ${info.bagian.length} bagian`),
          daftar,
          el("p", { class: "tebal" }, `Waktu seluruhnya: ${formatMenit(info.total_detik)}`),
        )
      : null,
    el(
      "section",
      { class: "kartu" },
      el("h2", {}, "Aturan"),
      el(
        "ul",
        { class: "aturan" },
        el("li", {}, "Setiap bagian punya waktu sendiri. Waktu berjalan terus sejak bagian dimulai, juga bila halaman ditutup."),
        el("li", {}, "Bagian yang sudah dikirim tidak bisa dibuka lagi. Anda tidak bisa kembali ke bagian sebelumnya."),
        el("li", {}, "Jangan menutup halaman ini selama ujian. Bila koneksi terputus, buka lagi tautan yang sama: jawaban Anda tersimpan."),
        el("li", {}, "Kerjakan sendiri, tanpa bantuan orang lain."),
        el("li", {}, "Kalkulator boleh dipakai."),
        el("li", {}, "Bila waktu bagian habis, jawaban dikirim otomatis."),
      ),
    ),
    el(
      "section",
      { class: "kartu" },
      el("h2", {}, "Setelah ujian ini"),
      el("p", {}, "Ada tahap kedua: tes praktik Excel, 10 tugas dalam 35 menit. Tombolnya muncul setelah ujian ini selesai, dan boleh langsung dikerjakan."),
    ),
    tombol("Mulai ujian", () => jalankan(arahkan)),
  );
}

// Where the candidate stands: decided by the database on every load. --------------------------------------

/**
 * masuk: the page has just loaded; landing in a running section then counts as leaving the page once.
 * aturan: just registered; when no section has been started yet, the rules screen comes first.
 */
async function arahkan({ masuk = false, aturan = false } = {}) {
  layarMemuat();
  // Revision 4: with a copy of a running section on the phone, a server that cannot be reached opens that
  // section from the copy (the background sync keeps trying). Without one the app waits as before.
  const salinan = bacaSalinan(s.token);
  let st;
  if (salinan) {
    try {
      st = await panggil("ujian_status", { p_token: s.token });
    } catch (e) {
      if (!(e instanceof GalatJaringan)) throw e;
      await bukaDariSalinan(salinan, { masuk });
      return;
    }
  } else {
    st = await panggilAman("ujian_status", { p_token: s.token });
  }
  const saatStatus = performance.now(); // st's sisa_detik counts from here
  if (!st.ok) {
    lupakanPeserta(pesanKode(st.kode));
    return;
  }
  s.nama = st.nama;
  s.daftarBagian = st.bagian;
  const b = st.bagian.find((x) => x.status !== "selesai");
  // A copy of a section that is no longer running is stale (sent, or over on the server).
  if (salinan && !(b?.status === "berjalan" && b.kode === salinan.kode)) hapus(kSesi(s.token));
  if (st.selesai) {
    layarSelesai();
    return;
  }
  if (!b) {
    await selesaikan();
    return;
  }
  if (b.status === "berjalan") {
    await bukaBagian(b.kode, { masuk, sisaServer: b.sisa_detik, saatSisa: saatStatus });
    return;
  }
  if (aturan && st.bagian.every((x) => x.status === "belum")) {
    layarAturan();
    return;
  }
  layarPengantar(b);
}

async function selesaikan() {
  layarMemuat("Menyimpan…");
  const r = await panggilAman("ujian_selesai", { p_token: s.token });
  if (r.ok || r.kode === "SUDAH_SELESAI") layarSelesai();
  else if (r.kode === "TOKEN_SALAH") lupakanPeserta(pesanKode(r.kode));
  else await arahkan();
}

// 4a. Section intro card ----------------------------------------------------------------------------------

const PANDUAN_JENIS = {
  pg: "Setiap soal tampil satu per satu. Pilih satu jawaban, lalu tekan Lanjut.",
  sikap: "Setiap soal tampil satu per satu. Pilih tindakan yang paling sesuai dengan cara Anda bekerja.",
  pasangan:
    "Bandingkan tulisan kiri dan kanan. Tekan Sama bila persis sama, Beda bila ada perbedaan sekecil apa pun. Jawaban salah mengurangi nilai, jadi bila ragu lebih baik dikosongkan.",
  tulis: "Jawab dengan kalimat Anda sendiri, singkat dan jelas.",
};

// Revision 3: the intro card of a pg section shows this line under the section's petunjuk.
const BOLEH_KEMBALI = "Di dalam bagian ini Anda boleh kembali ke soal sebelumnya.";

function layarPengantar(b) {
  const urutan = s.daftarBagian.findIndex((x) => x.kode === b.kode) + 1;
  const tombolMulai = tombol("Mulai bagian ini", () => {
    tombolMulai.disabled = true;
    jalankan(() => bukaBagian(b.kode, { baru: true }));
  });
  tampil(
    "pengantar",
    el("p", { class: "redup" }, `Bagian ${urutan} dari ${s.daftarBagian.length}`),
    el("h1", {}, b.judul),
    el(
      "section",
      { class: "kartu" },
      el(
        "dl",
        { class: "ringkas" },
        el("div", {}, el("dt", {}, "Jumlah soal"), el("dd", {}, String(b.jumlah))),
        el("div", {}, el("dt", {}, "Waktu"), el("dd", {}, formatMenit(b.detik))),
      ),
      el("p", { class: "petunjuk-bagian" }, b.petunjuk || PANDUAN_JENIS[b.jenis] || ""),
      b.jenis === "pg" ? el("p", { class: "petunjuk-bagian" }, BOLEH_KEMBALI) : null,
      el("p", { class: "catatan" }, "Waktu mulai berjalan saat Anda menekan tombol di bawah."),
    ),
    el("p", { class: "redup" }, "Peserta: ", el("span", { class: "nama-peserta" }, s.nama)),
    tombolMulai,
  );
}

// 4b. Questions -------------------------------------------------------------------------------------------

/**
 * Opens a section on the server (the first call starts its clock). baru: started from the intro card; while
 * that call waits for a connection the screen says so (Revision 4; wording of Revision 5 point 4).
 * Revision 5: with the phone's copy of this section, a copy whose send has started is only sent (point 1),
 * and a network error on the first try opens the section from the copy at once (point 3).
 */
async function bukaBagian(kode, { masuk = false, baru = false, sisaServer = null, saatSisa = null } = {}) {
  layarMemuat("Membuka soal…");
  const salinan = bacaSalinan(s.token);
  const dariSalinan = salinan?.kode === kode ? salinan : null;
  if (dariSalinan?.dikirim === true) {
    await bukaDariSalinan(dariSalinan, { masuk });
    return;
  }
  let r;
  if (dariSalinan) {
    try {
      r = await panggil("ujian_mulai_bagian", { p_token: s.token, p_bagian: kode });
    } catch (e) {
      if (!(e instanceof GalatJaringan)) throw e;
      await bukaDariSalinan(dariSalinan, { masuk, sisaServer, saatSisa });
      return;
    }
  } else {
    let menunggu = false;
    r = await panggilAman(
      "ujian_mulai_bagian",
      { p_token: s.token, p_bagian: kode },
      {
        saatMenunggu() {
          if (baru && !menunggu) {
            menunggu = true;
            layarMemuat(PESAN_MULAI_MENUNGGU);
          }
        },
      },
    );
  }
  if (!r.ok) {
    if (r.kode === "SUDAH_SELESAI") layarSelesai();
    else if (r.kode === "TOKEN_SALAH") lupakanPeserta(pesanKode(r.kode));
    else await arahkan();
    return;
  }
  pasangSesi(kode, r.bagian, r.soal, r.sisa_detik, Date.now() + r.sisa_detik * 1000, { masuk });
}

/**
 * Revision 4: ujian_status could not be reached at start and the phone holds a copy of the running section.
 * It opens from the copy and counts down to the stored deadline (never more than the section's full time);
 * the background sync keeps asking the server and re-bases the clock on the first answer. When the time is
 * already over by the phone's clock, the answers are frozen and sent at once (the send waits for a connection).
 * Revision 5 point 1: a copy whose send has started goes straight to the frozen send of the draft answers
 * (the same payload as the first try); its questions are never shown again.
 * sisaServer: the remaining seconds ujian_status has just given for this section (the section call itself
 * failed). The countdown then starts from that answer, never from the phone's clock: a wrong phone clock
 * alone must neither send a section the server still runs nor show time the server does not give.
 * saatSisa: performance.now() when that answer arrived; the time the failing section call took since then
 * (up to its timeout) is taken off.
 */
async function bukaDariSalinan(salinan, { masuk = false, sisaServer = null, saatSisa = null } = {}) {
  if (typeof salinan.nama === "string") s.nama = salinan.nama;
  if (salinan.dikirim === true) {
    s.sesi = sesiBaru(salinan.kode, salinan.bagian, salinan.soal, 0, salinan.tenggat);
    s.sesi.dikirim = true;
    hapusKodeDariAlamat();
    layarMemuat("Mengirim jawaban…");
    await kirimBagian(false);
    return;
  }
  const dariServer = Number.isFinite(sisaServer) && sisaServer >= 0;
  const sisa = Math.min(
    salinan.bagian.detik,
    dariServer
      ? Math.max(0, Math.floor(sisaServer - (Number.isFinite(saatSisa) ? Math.max(0, performance.now() - saatSisa) / 1000 : 0)))
      : Math.max(0, Math.ceil((salinan.tenggat - Date.now()) / 1000)),
  );
  const tenggat = dariServer ? Date.now() + sisa * 1000 : salinan.tenggat;
  pasangSesi(salinan.kode, salinan.bagian, salinan.soal, sisa, tenggat, { masuk });
  const d = s.sesi;
  if (d && !d.mengirim) {
    tandaLuring(true);
    sinkronWaktu();
  }
}

/** The state of a section with its draft answers restored (masuk: the reload counts as leaving once). */
function sesiBaru(kode, bagian, soal, sisaDetik, tenggat, { masuk = false } = {}) {
  const ids = new Set(soal.map((x) => x.id));
  const draf = baca(kDraf(s.token, kode)) ?? {};
  const jawaban = {};
  for (const [id, v] of Object.entries(draf.jawaban ?? {})) if (ids.has(id) && v && typeof v === "object") jawaban[id] = v;
  return {
    kode,
    bagian,
    soal,
    jawaban,
    posisi: Math.min(Math.max(0, Number(draf.posisi) || 0), Math.max(0, soal.length - 1)),
    pindah: Math.max(0, Number(draf.pindah) || 0) + (masuk ? 1 : 0),
    sisaAwal: sisaDetik,
    t0: performance.now(),
    w0: Date.now(),
    tenggat, // wall-clock deadline (ms) of the copy, refreshed on every server answer
    tampilTerakhir: null,
    diumumkan60: false,
    diumumkan10: false,
    mengirim: false,
    dikirim: false, // Revision 5: the send has started (kept in the copy)
    pengatur: null,
    sinkron: null, // timer of the next periodic sync
    menyinkron: false,
    memeriksa: false, // cekWaktuHabis in flight
  };
}

/** Sets up the running section (draft answers restored), keeps its copy on the phone and shows it. */
function pasangSesi(kode, bagian, soal, sisaDetik, tenggat, { masuk = false } = {}) {
  s.sesi = sesiBaru(kode, bagian, soal, sisaDetik, tenggat, { masuk });
  simpanDraf();
  simpanSalinan(s.sesi);
  hapusKodeDariAlamat();
  tampilkanSoal();
  mulaiPengatur();
}

function simpanDraf() {
  const d = s.sesi;
  if (!d || !s.token) return;
  tulis(kDraf(s.token, d.kode), { jawaban: d.jawaban, posisi: d.posisi, pindah: d.pindah });
}

function terjawab(d, soal) {
  const j = d.jawaban[soal.id];
  if (!j) return false;
  if (d.bagian.jenis === "pasangan") return typeof j.sama === "boolean";
  if (d.bagian.jenis === "tulis") return typeof j.teks === "string" && j.teks.trim() !== "";
  return Number.isInteger(j.pilih);
}

const jumlahTerjawab = (d) => d.soal.filter((x) => terjawab(d, x)).length;

function perbaruiBilah() {
  const d = s.sesi;
  if (!d) return;
  const bilah = $("bilah");
  bilah.hidden = false;
  $("bilah-judul").textContent = d.bagian.judul;
  $("bilah-nama").textContent = namaDepan(s.nama);
  const n = d.soal.length;
  const sudah = jumlahTerjawab(d);
  $("bilah-posisi").textContent =
    d.bagian.jenis === "pasangan" ? `Terjawab ${sudah} dari ${n}` : `Soal ${Math.min(d.posisi + 1, n)} dari ${n}`;
  $("kemajuan-isi").style.width = n ? `${Math.round((sudah / n) * 100)}%` : "0%";
}

function sembunyikanBilah() {
  $("bilah").hidden = true;
  $("bilah").classList.remove("hampir");
}

/** The section's petunjuk inside the section: closed by default (revision 3; the intro card showed it). */
function petunjukBagian(d) {
  if (!d.bagian.petunjuk) return null;
  return el(
    "details",
    { class: "petunjuk" },
    el("summary", {}, "Petunjuk"),
    el("p", {}, d.bagian.petunjuk),
  );
}

function tabelSoal(tabel) {
  if (!tabel || !Array.isArray(tabel.baris)) return null;
  const kepala = Array.isArray(tabel.kepala) ? tabel.kepala : [];
  return el(
    "div",
    { class: "tabel-wadah", tabindex: "0", role: "region", "aria-label": "Tabel soal (bisa digeser ke samping)" },
    el(
      "table",
      {},
      kepala.length ? el("thead", {}, el("tr", {}, kepala.map((k) => el("th", { scope: "col" }, String(k))))) : null,
      el("tbody", {}, tabel.baris.map((b) => el("tr", {}, (Array.isArray(b) ? b : [b]).map((c) => el("td", {}, String(c)))))),
    ),
  );
}

function tampilkanSoal() {
  const d = s.sesi;
  if (!d) return;
  const isi = d.bagian.jenis === "pasangan" ? isiPasangan(d) : isiSatuSoal(d);
  if (utama.dataset.layar === "soal") {
    utama.replaceChildren(...adaSaja(isi));
    window.scrollTo(0, 0);
    utama.querySelector(".soal-no")?.focus({ preventScroll: true });
  } else {
    tampil("soal", ...isi);
    utama.querySelector(".soal-no")?.focus({ preventScroll: true });
  }
  perbaruiBilah();
  perbaruiWaktu();
}

function isiSatuSoal(d) {
  const soal = d.soal[d.posisi];
  if (!soal) return [el("p", {}, "Bagian ini tidak berisi soal."), areaKirim(d)];
  const isi = soal.isi ?? {};
  const bagianSoal = [
    petunjukBagian(d),
    el("h2", { class: "soal-no", tabindex: "-1" }, `Soal ${d.posisi + 1}`),
    el("div", { class: "soal-teks" }, teksBersimbol(isi.teks)),
    tabelSoal(isi.tabel),
  ];
  if (d.bagian.jenis === "tulis") bagianSoal.push(isianTulis(d, soal));
  else bagianSoal.push(pilihanGanda(d, soal));

  const akhir = d.posisi >= d.soal.length - 1;
  const nav = el(
    "div",
    { class: "navigasi" },
    tombol("Kembali", () => pindahSoal(-1), "tombol kedua", { disabled: d.posisi === 0 }),
    akhir ? null : tombol("Lanjut", () => pindahSoal(1)),
  );
  return [el("h1", { class: "sr" }, d.bagian.judul), el("section", { class: "soal-area" }, bagianSoal), nav, akhir ? areaKirim(d) : null];
}

function pindahSoal(arah) {
  const d = s.sesi;
  if (!d || d.mengirim) return;
  d.posisi = Math.min(Math.max(0, d.posisi + arah), d.soal.length - 1);
  simpanDraf();
  tampilkanSoal();
}

function pilihanGanda(d, soal) {
  const opsi = Array.isArray(soal.isi?.opsi) ? soal.isi.opsi : [];
  const dipilih = d.jawaban[soal.id]?.pilih;
  const nama = `opsi-${soal.id}`;
  const label = [];
  const kelompok = el(
    "fieldset",
    { class: "pilihan" },
    el("legend", { class: "sr" }, "Pilihan jawaban"),
    opsi.map((o, i) => {
      const input = el("input", { type: "radio", name: nama, value: String(o.k) });
      input.checked = dipilih === o.k;
      const teks = String(o.t ?? "");
      const lbl = el(
        "label",
        { class: `opsi${input.checked ? " dipilih" : ""}` },
        input,
        el("span", { class: "huruf", "aria-hidden": "true" }, String.fromCharCode(65 + i)),
        el("span", { class: `teks${POLA_SIMBOL_SAJA.test(teks) ? " simbol-saja" : ""}` }, teksBersimbol(teks)),
      );
      input.addEventListener("change", () => {
        if (!input.checked || d.mengirim) return;
        d.jawaban[soal.id] = { pilih: o.k };
        for (const l of label) l.classList.toggle("dipilih", l === lbl);
        simpanDraf();
        perbaruiBilah();
        perbaruiSisaJawab();
      });
      label.push(lbl);
      return lbl;
    }),
  );
  return kelompok;
}

function isianTulis(d, soal) {
  const BATAS = 2000;
  const id = `tulis-${soal.id}`;
  const area = el("textarea", { id, rows: "8", maxlength: String(BATAS), "aria-describedby": `${id}-hitung` });
  area.value = d.jawaban[soal.id]?.teks ?? "";
  const hitung = el("p", { id: `${id}-hitung`, class: "hitung" });
  const perbarui = () => {
    hitung.textContent = `${area.value.length} / ${BATAS} karakter`;
  };
  perbarui();
  area.addEventListener("input", () => {
    if (d.mengirim) return;
    d.jawaban[soal.id] = { teks: area.value };
    perbarui();
    simpanDraf();
    perbaruiBilah();
    perbaruiSisaJawab();
  });
  return el("div", { class: "isian" }, el("label", { for: id }, "Jawaban Anda"), area, hitung);
}

function isiPasangan(d) {
  const daftar = el(
    "ol",
    { class: "daftar-pasangan" },
    d.soal.map((soal, i) => {
      const nilai = d.jawaban[soal.id]?.sama;
      const baris = el("li", { class: `pasangan${typeof nilai === "boolean" ? " terjawab" : ""}` });
      const tSama = el("button", { type: "button", class: "pilih", "aria-pressed": String(nilai === true) }, "Sama");
      const tBeda = el("button", { type: "button", class: "pilih", "aria-pressed": String(nilai === false) }, "Beda");
      const atur = (v) => {
        if (d.mengirim) return;
        // Tapping the chosen button again keeps it (a double tap must not clear the answer).
        if (d.jawaban[soal.id]?.sama === v) return;
        d.jawaban[soal.id] = { sama: v };
        const baru = v;
        tSama.setAttribute("aria-pressed", String(baru === true));
        tBeda.setAttribute("aria-pressed", String(baru === false));
        baris.classList.toggle("terjawab", typeof baru === "boolean");
        simpanDraf();
        perbaruiBilah();
        perbaruiSisaJawab();
      };
      tSama.addEventListener("click", () => atur(true));
      tBeda.addEventListener("click", () => atur(false));
      // Compact: a thin number column, the two values stacked in the monospace face, then the buttons.
      baris.append(
        el("div", { class: "pasangan-no", id: `ps-${i}` }, el("span", { class: "sr" }, "Nomor "), String(i + 1)),
        el(
          "div",
          { class: "pasangan-nilai" },
          el("div", { class: "mono" }, el("span", { class: "sr" }, "Kiri: "), String(soal.isi?.kiri ?? "")),
          el("div", { class: "mono" }, el("span", { class: "sr" }, "Kanan: "), String(soal.isi?.kanan ?? "")),
        ),
        el("div", { class: "pasangan-tombol", role: "group", "aria-labelledby": `ps-${i}` }, tSama, tBeda),
      );
      return baris;
    }),
  );
  return [
    el("h1", { class: "sr" }, d.bagian.judul),
    el(
      "section",
      { class: "soal-area" },
      petunjukBagian(d),
      el("h2", { class: "soal-no", tabindex: "-1" }, `${d.soal.length} pasangan`),
      daftar,
    ),
    areaKirim(d),
  ];
}

function teksSisaJawab(d) {
  const sisa = d.soal.length - jumlahTerjawab(d);
  return sisa === 0 ? "Semua soal sudah dijawab." : `${sisa} soal belum dijawab.`;
}

function perbaruiSisaJawab() {
  const d = s.sesi;
  const p = utama.querySelector(".sisa-jawab");
  if (d && p) p.textContent = teksSisaJawab(d);
}

function areaKirim(d) {
  const wadah = el("div", { class: "kirim-area" });
  const biasa = () => {
    wadah.replaceChildren(
      el("p", { class: "sisa-jawab" }, teksSisaJawab(d)),
      tombol("Kirim bagian ini", () => konfirmasi()),
    );
  };
  const konfirmasi = () => {
    if (d.mengirim) return;
    const ya = tombol("Ya, kirim", () => jalankan(() => kirimBagian(false)));
    wadah.replaceChildren(
      el(
        "div",
        { class: "konfirmasi", role: "group", "aria-labelledby": "konfirmasi-judul" },
        el("p", { id: "konfirmasi-judul", class: "tebal" }, "Kirim bagian ini sekarang?"),
        el("p", {}, "Setelah dikirim, bagian ini tidak bisa dibuka lagi."),
        el("p", { class: "sisa-jawab" }, teksSisaJawab(d)),
        el("div", { class: "navigasi" }, tombol("Batal", () => biasa(), "tombol kedua"), ya),
      ),
    );
    ya.focus();
  };
  biasa();
  return wadah;
}

// Countdown: the server's sisa_detik at load and at every sync, then a local timer. The time shown uses the
// larger of the monotonic timer and the wall clock, so a phone that slept cannot show more time than is left.
// Revision 3: only the monotonic timer (or the server) may end a section; when only the wall clock says 0,
// cekWaktuHabis asks the server first.

/** {tampil: seconds shown, monoton: seconds left by the monotonic timer alone}. */
function sisaSekarang() {
  const d = s.sesi;
  if (!d) return { tampil: 0, monoton: 0 };
  const monoton = performance.now() - d.t0;
  const lewat = Math.max(monoton, Date.now() - d.w0);
  return {
    tampil: Math.max(0, d.sisaAwal - Math.floor(lewat / 1000)),
    monoton: Math.max(0, d.sisaAwal - Math.floor(monoton / 1000)),
  };
}

/**
 * Re-bases both timers on the server's remaining time. The warnings at 60 s and 10 s are armed again when
 * more time than that is left (after a wall-clock jump the flags were set while only the wall clock said 0).
 */
function ambilWaktuServer(d, sisaDetik) {
  d.sisaAwal = sisaDetik;
  d.t0 = performance.now();
  d.w0 = Date.now();
  d.tenggat = d.w0 + sisaDetik * 1000;
  if (s.sesi === d) simpanSalinan(d); // the copy's deadline follows the server (Revision 4)
  if (sisaDetik > 60) d.diumumkan60 = false;
  if (sisaDetik > 10) d.diumumkan10 = false;
}

function waktuHabis() {
  umumkan("Waktu habis. Jawaban dikirim otomatis.", true);
  jalankan(() => kirimBagian(true));
}

function perbaruiWaktu() {
  const d = s.sesi;
  if (!d) return;
  const { tampil: sisa, monoton } = sisaSekarang();
  if (sisa !== d.tampilTerakhir) {
    d.tampilTerakhir = sisa;
    $("waktu").textContent = formatWaktu(sisa);
    $("waktu").setAttribute("aria-label", `Sisa waktu ${formatMenit(sisa)}`);
  }
  // Red and announced at 60 s (only for sections longer than a minute) and at 10 s.
  const batasMerah = d.bagian.detik > 60 ? 60 : 10;
  $("bilah").classList.toggle("hampir", sisa <= batasMerah);
  if (sisa <= 10 && !d.diumumkan10) {
    d.diumumkan10 = d.diumumkan60 = true;
    if (sisa > 0) umumkan(`Sisa waktu ${sisa} detik.`, true);
  } else if (sisa <= 60 && d.bagian.detik > 60 && !d.diumumkan60) {
    d.diumumkan60 = true;
    umumkan(sisa === 60 ? "Sisa waktu 1 menit." : `Sisa waktu ${sisa} detik.`, true);
  }
  if (d.mengirim) return;
  if (monoton <= 0) waktuHabis();
  else if (sisa <= 0) cekWaktuHabis(d);
}

// How many times cekWaktuHabis asks the server before it sends anyway, and the first pause between tries
// (doubled after each failure).
const CEK_KALI = 3;
const CEK_JEDA_MS = 1000;
const tidur = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Only the wall clock says the time is over (it may have been moved forward, or the phone slept while the
 * monotonic timer stood still): ask the server, a few times with backoff, one check at a time. An answer
 * re-bases both timers, and the section is sent only when the server's remaining time is 0. When every try
 * fails, the section is sent as before and the server decides (the send then waits for a connection).
 */
async function cekWaktuHabis(d) {
  if (d.memeriksa || d.mengirim) return;
  d.memeriksa = true;
  const masihPerlu = () => s.sesi === d && !d.mengirim;
  let r = null;
  try {
    let jeda = CEK_JEDA_MS;
    for (let kali = 1; kali <= CEK_KALI && masihPerlu(); kali++) {
      try {
        r = await panggil("ujian_mulai_bagian", { p_token: s.token, p_bagian: d.kode });
        break;
      } catch (e) {
        if (!(e instanceof GalatJaringan)) break; // a definite API error: retrying will not help
        if (masihPerlu()) tandaLuring(true);
        if (kali < CEK_KALI) {
          await tidur(jeda);
          jeda *= 2;
        }
      }
    }
  } finally {
    d.memeriksa = false;
  }
  if (!masihPerlu()) return;
  if (r) tandaLuring(false);
  if (r?.ok) {
    ambilWaktuServer(d, r.sisa_detik);
    perbaruiWaktu(); // sends when the server's remaining time is 0
    return;
  }
  // Every try failed, or the server refused the sync (Revision 5 point 2: BAGIAN_SALAH may mean the answers
  // are already stored): send; the send's own answer decides what the candidate is told.
  waktuHabis();
}

function mulaiPengatur() {
  const d = s.sesi;
  if (!d) return;
  clearInterval(d.pengatur);
  d.pengatur = setInterval(perbaruiWaktu, 250);
  jadwalkanSinkron(d);
  perbaruiWaktu();
}

function hentikanPengatur() {
  if (s.sesi) {
    clearInterval(s.sesi.pengatur);
    clearTimeout(s.sesi.sinkron);
  }
}

function jadwalkanSinkron(d) {
  clearTimeout(d.sinkron);
  d.sinkron = setTimeout(sinkronWaktu, SINKRON_MS);
}

/**
 * Takes the remaining time from the server again: when the page is visible again (phones may pause timers)
 * and every SINKRON_MS while the section runs. A network failure is retried with backoff until it succeeds
 * or the section is no longer running; meanwhile the local timer keeps counting and the top bar says the
 * phone is offline (Revision 4).
 */
async function sinkronWaktu() {
  const d = s.sesi;
  if (!d || d.mengirim || d.menyinkron) return;
  d.menyinkron = true;
  clearTimeout(d.sinkron);
  const masihPerlu = () => s.sesi === d && !d.mengirim;
  let r = null;
  try {
    r = await panggilUlang(
      "ujian_mulai_bagian",
      { p_token: s.token, p_bagian: d.kode },
      { masihPerlu, saatMenunggu: () => masihPerlu() && tandaLuring(true) },
    );
  } catch {
    r = null; // a definite API error: keep the local timer until the next sync
  } finally {
    d.menyinkron = false;
  }
  if (!masihPerlu()) return;
  if (r) tandaLuring(false);
  if (r?.ok) {
    ambilWaktuServer(d, r.sisa_detik);
    perbaruiWaktu();
  } else if (r && (r.kode === "BAGIAN_SALAH" || r.kode === "SUDAH_SELESAI")) {
    // Revision 5 point 2: not proof that the time has passed (the section may already be stored): send it
    // (idempotent). Only the send's own BAGIAN_SALAH shows "Waktu bagian ini sudah lewat".
    jalankan(() => kirimBagian(false));
    return;
  }
  if (masihPerlu()) jadwalkanSinkron(d);
}

// Sending -------------------------------------------------------------------------------------------------

function tirai(teks) {
  $("tirai-teks").textContent = teks ?? "";
  $("tirai").hidden = teks == null;
}

async function kirimBagian(otomatis) {
  const d = s.sesi;
  if (!d || d.mengirim) return;
  d.mengirim = true;
  hentikanPengatur();
  // Revision 5 point 1: from here on this section is never opened for editing again; the draft (frozen now)
  // is what every later try sends, also after a reload.
  if (!d.dikirim) {
    d.dikirim = true;
    simpanDraf();
    simpanSalinan(d);
  }
  const jawaban = {};
  for (const soal of d.soal) {
    const j = d.jawaban[soal.id];
    if (!j) continue;
    if (d.bagian.jenis === "tulis") jawaban[soal.id] = { teks: String(j.teks ?? "") };
    else if (d.bagian.jenis === "pasangan") {
      if (typeof j.sama === "boolean") jawaban[soal.id] = { sama: j.sama };
    } else if (Number.isInteger(j.pilih)) jawaban[soal.id] = { pilih: j.pilih };
  }
  tirai(otomatis ? "Waktu habis. Mengirim jawaban…" : "Mengirim jawaban…");
  let r;
  try {
    // Retried without a limit; while it waits the answers stay frozen and the candidate is told why.
    r = await panggilAman(
      "ujian_kirim_bagian",
      { p_token: s.token, p_bagian: d.kode, p_jawaban: jawaban, p_pindah_tab: d.pindah },
      { saatMenunggu: () => tirai(PESAN_KIRIM_MENUNGGU) },
    );
  } catch (e) {
    tirai(null);
    d.mengirim = false;
    throw e;
  }
  tirai(null);
  if (r.ok || r.kode === "BAGIAN_SALAH" || r.kode === "SUDAH_SELESAI") {
    hapusBagianTersimpan(d.kode);
    s.sesi = null;
  }
  if (r.ok) {
    if (r.berikut) await arahkan();
    else await selesaikan();
  } else if (r.kode === "BAGIAN_SALAH") layarWaktuLewat();
  else if (r.kode === "SUDAH_SELESAI") layarSelesai();
  else if (r.kode === "TOKEN_SALAH") lupakanPeserta(pesanKode(r.kode));
  else {
    d.mengirim = false;
    layarGalat(pesanKode(r.kode), () => jalankan(() => kirimBagian(otomatis)));
  }
}

function layarWaktuLewat() {
  tampil(
    "waktu-lewat",
    el("h1", {}, "Waktu bagian ini sudah lewat"),
    el("p", {}, "Jawaban bagian ini tidak dapat dikirim lagi. Lanjutkan ke bagian berikutnya."),
    tombol("Lanjut", () => jalankan(arahkan)),
  );
}

// 5. Finished ---------------------------------------------------------------------------------------------

/** The Excel practice test is a separate page under ./excel/; the name is passed on so it need not be typed again. */
function tautanExcel() {
  const q = new URLSearchParams();
  if (s.token) q.set("p", kodePeserta(s.token));
  if (s.nama) q.set("n", s.nama);
  const t = q.toString();
  return "excel/" + (t ? "?" + t : "");
}

/**
 * A short id of this candidate for the Excel page, so two candidates on one phone get separate work there.
 * A hash, never the token itself: the token is the candidate's key to the exam.
 */
function kodePeserta(token) {
  let h = 2166136261;
  for (const c of String(token)) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function layarSelesai() {
  s.sesi = null;
  hapusSimpananPeserta(s.token);
  hapusKodeDariAlamat();
  tampil(
    "selesai",
    el("h1", {}, "Terima kasih"),
    el(
      "section",
      { class: "kartu" },
      el(
        "p",
        { class: "tebal" },
        "Jawaban Anda sudah kami terima. Panitia akan menghubungi Anda melalui WhatsApp untuk menyampaikan hasil seleksi.",
      ),
    ),
    el(
      "section",
      { class: "kartu" },
      el("h2", {}, "Tahap berikutnya: tes praktik Excel"),
      // No digits on this screen (the tests read any digit here as a score).
      el("p", {}, "Tes ini dikerjakan di HP ini, di browser yang sama. Aturan dan lamanya dijelaskan di halaman tes. Waktu baru berjalan setelah Anda menekan tombol mulai di sana."),
      el("p", { class: "tebal" }, "Di akhir tes muncul kode: kirim kode itu ke panitia melalui WhatsApp."),
      el(
        "a",
        {
          class: "tombol",
          href: tautanExcel(),
          onclick: () => catat("excel", baca(K_KODE) ?? s.info?.kode),
          // the middle button opens the link in a new tab without a click event
          onauxclick: (e) => e.button === 1 && catat("excel", baca(K_KODE) ?? s.info?.kode),
        },
        "Buka tes praktik Excel",
      ),
    ),
    tombol("Daftarkan peserta lain di HP ini", pesertaLain, "tombol kedua"),
  );
}

/**
 * Only offered on the finished screen (the server said this test is finished): forgets the token and the
 * browser id (revision 3: the next person registers with a fresh klien_id, so the earlier candidate's token
 * cannot come back by typing their number) and goes back to the code screen with the code of the link (or
 * of the last registration) in the address.
 */
function pesertaLain() {
  // Another tab of this phone may have registered someone else since this screen was shown: wiping the stored
  // token and browser id now would lock that person out. Delete nothing and show the current state instead.
  const tersimpan = baca(K_TOKEN);
  if (tersimpan != null && tersimpan !== s.token) {
    location.reload();
    return;
  }
  const dariTautan = kodeTautan;
  const kode = POLA_KODE.test(dariTautan) ? dariTautan : normalKode(baca(K_KODE) ?? s.info?.kode);
  hapusSimpananPeserta(s.token); // Revision 4: no draft or section copy of the earlier candidate stays
  hapus(K_TOKEN);
  // The next person on this phone is not the one the stored tag was made for. If this page was opened with
  // another person's personal link, that tag is theirs.
  hapus(K_TANDA);
  if (tandaTunda) tulis(K_TANDA, tandaTunda);
  tandaTunda = null;
  hapus(K_KLIEN);
  s.klienId = null;
  s.token = null;
  s.sesi = null;
  s.nama = "";
  s.info = null;
  s.daftarBagian = [];
  if (POLA_KODE.test(kode)) {
    aturKodeDiAlamat(kode);
    layarKode("", kode);
  } else layarKode();
}

// ---------------------------------------------------------------------------------------------------------
// Page-wide behaviour
// ---------------------------------------------------------------------------------------------------------

// Tab switches while a section runs are counted (sent as p_pindah_tab); on return the clock is re-synced.
// A page being left or reloaded also turns hidden, after pagehide: that is not counted there; instead,
// loading into a running section counts once (arahkan with masuk), and so does a return from the
// back/forward cache.
let meninggalkan = false;
window.addEventListener("pagehide", () => {
  meninggalkan = true;
});
window.addEventListener("pageshow", (ev) => {
  meninggalkan = false;
  const d = s.sesi;
  if (ev.persisted && d && !d.mengirim) {
    d.pindah += 1;
    simpanDraf();
    sinkronWaktu();
  }
});
document.addEventListener("visibilitychange", () => {
  const d = s.sesi;
  if (!d || d.mengirim || meninggalkan) return;
  if (document.visibilityState === "hidden") {
    d.pindah += 1;
    simpanDraf();
  } else {
    sinkronWaktu();
  }
});

// Leaving the page while a section runs asks first (answers are kept anyway when storage works).
window.addEventListener("beforeunload", (ev) => {
  if (s.sesi) {
    ev.preventDefault();
    ev.returnValue = "";
  }
});

// Questions are not for copying (a deterrent only): no selection, copy or context menu outside text boxes.
for (const jenis of ["copy", "cut", "contextmenu", "selectstart", "dragstart"]) {
  document.addEventListener(jenis, (ev) => {
    const t = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
    if (t && t.closest(".soal-area") && !t.closest("textarea, input")) ev.preventDefault();
  });
}

function daftarkanSw() {
  try {
    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  } catch {
    // no service worker: the app works without it
  }
}

// The tag of a personal link (?u=TAG): kept on this phone, so later reports carry it too.
// While a candidate is registered on this phone the stored tag stays theirs: a different tag in the link
// belongs to whoever opened it, and waits (tandaTunda) until "Daftarkan peserta lain di HP ini" is pressed.
let tandaTunda = null;
{
  const t = String(new URLSearchParams(location.search).get("u") ?? "").trim().toLowerCase();
  if (POLA_TANDA.test(t)) {
    const token = baca(K_TOKEN);
    if (typeof token === "string" && POLA_UUID.test(token)) {
      if (t !== baca(K_TANDA)) tandaTunda = t;
    } else tulis(K_TANDA, t);
  }
}

// The code in the link this page was opened with (the address loses it once a candidate is registered).
const kodeTautan = normalKode(new URLSearchParams(location.search).get("k"));

async function mulaiAplikasi() {
  daftarkanSw();
  if (!sudahDiatur()) {
    tampil("galat", el("h1", {}, "Aplikasi belum diatur"), el("p", {}, "Hubungi panitia ujian."));
    return;
  }
  const token = baca(K_TOKEN);
  if (typeof token === "string" && POLA_UUID.test(token)) {
    s.token = token;
    await jalankan(() => arahkan({ masuk: true }));
    return;
  }
  if (token != null) hapus(K_TOKEN);
  const k = kodeTautan;
  if (POLA_KODE.test(k)) await jalankan(() => cekKode(k));
  else layarKode("", k);
}

mulaiAplikasi();
