#!/usr/bin/env node
// Builds the owner's results page (one self-contained HTML file) from an export of the database.
//
//   node tools/buat-rangkuman.mjs <data.json> <keluar.html>
//
// <data.json> is the single JSON value returned by the export query in docs/PENILAIAN.md:
//   {dibuat_at, gelombang: [{kode, nama}], bagian: [{kode, judul, bobot, detik, jenis}], peserta: [row of v_hasil
//    plus jawaban_tulis and sesi]}
// The output holds candidates' names, phone numbers and answers: keep it out of the repository (private/ is
// git-ignored) and publish it only as a page that is private to the owner.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** JSON that is safe inside a <script> element (no "</script" or "<!--" can end it early). */
function jsonAman(nilai) {
  return JSON.stringify(nilai).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function buatHalaman(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.peserta) || !Array.isArray(data.bagian)) {
    throw new Error("input must be {dibuat_at, gelombang, bagian, peserta}");
  }
  return HALAMAN.replace("/*DATA*/null", () => jsonAman(data));
}

const HALAMAN = String.raw`<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hasil seleksi admin</title>
<meta name="claude:search" content="Rangkuman hasil ujian seleksi calon admin. Menampilkan peringkat peserta, nilai tiap bagian, jawaban tertulis beserta penilaiannya, dan tanda perhatian seperti terlambat mengirim. Halaman baca saja dengan tabel peringkat dan kartu rincian per peserta.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Sans+Condensed:wght@600&display=swap" rel="stylesheet">
<style>
/* Layout idea: a ledger. One ranking table on top, then one card per candidate; numbers in a mono face. */
:root {
  --kertas: #f5f7f6;
  --lembar: #ffffff;
  --tinta: #17211e;
  --redup: #5b6a65;
  --garis: #d5dcd9;
  --aksen: #1d6b57;
  --aksen-lembut: #dcebe6;
  --baik: #1f7a4d;
  --awas: #9a6200;
  --buruk: #b3372f;
  --baik-lembut: #dff1e6;
  --awas-lembut: #f6ead0;
  --buruk-lembut: #f7dedb;
  --huruf-judul: "IBM Plex Sans Condensed", "Arial Narrow", sans-serif;
  --huruf: "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
  --huruf-angka: "IBM Plex Mono", ui-monospace, "SFMono-Regular", Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --kertas: #111614; --lembar: #19201d; --tinta: #e6ece9; --redup: #9aa8a3; --garis: #2e3a36;
    --aksen: #6cc3a8; --aksen-lembut: #1f352e; --baik: #6fce98; --awas: #e3b256; --buruk: #f08a80;
    --baik-lembut: #1c3327; --awas-lembut: #3a2f17; --buruk-lembut: #40211e;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --kertas: #111614; --lembar: #19201d; --tinta: #e6ece9; --redup: #9aa8a3; --garis: #2e3a36;
  --aksen: #6cc3a8; --aksen-lembut: #1f352e; --baik: #6fce98; --awas: #e3b256; --buruk: #f08a80;
  --baik-lembut: #1c3327; --awas-lembut: #3a2f17; --buruk-lembut: #40211e;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--kertas); color: var(--tinta); font: 400 16px/1.5 var(--huruf); }
main { max-width: 1040px; margin: 0 auto; padding: 24px 16px 56px; display: grid; gap: 24px; }
h1, h2, h3 { font-family: var(--huruf-judul); font-weight: 600; text-wrap: balance; margin: 0; line-height: 1.2; }
h1 { font-size: 30px; }
h2 { font-size: 21px; }
h3 { font-size: 17px; }
p { margin: 0; }
.redup { color: var(--redup); }
.kecil { font-size: 14px; }
.angka { font-family: var(--huruf-angka); font-variant-numeric: tabular-nums; }
header { display: grid; gap: 12px; }
.ringkas { display: flex; flex-wrap: wrap; gap: 8px 24px; }
.ringkas b { font-family: var(--huruf-angka); font-weight: 500; }
.saring { display: flex; flex-wrap: wrap; gap: 8px; }
.saring button {
  font: 500 15px var(--huruf); color: var(--tinta); background: var(--lembar); border: 1px solid var(--garis);
  border-radius: 6px; padding: 8px 12px; cursor: pointer; min-height: 40px;
}
.saring button[aria-pressed="true"] { background: var(--aksen); border-color: var(--aksen); color: var(--lembar); }
button:focus-visible, a:focus-visible, summary:focus-visible { outline: 3px solid var(--aksen); outline-offset: 2px; }
.lembar { background: var(--lembar); border: 1px solid var(--garis); border-radius: 8px; }
.gulir { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 720px; }
th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--garis); vertical-align: top; }
th { font: 500 13px var(--huruf); color: var(--redup); white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
td.kanan, th.kanan { text-align: right; }
td a { color: inherit; text-decoration-color: var(--aksen); text-underline-offset: 3px; font-weight: 500; }
.pil { display: inline-block; font: 500 13px var(--huruf); padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.pil.lanjut { background: var(--baik-lembut); color: var(--baik); }
.pil.pertimbangkan { background: var(--awas-lembut); color: var(--awas); }
.pil.tidak { background: var(--buruk-lembut); color: var(--buruk); }
.pil.netral { background: var(--aksen-lembut); color: var(--aksen); }
.pil.tanda { background: var(--awas-lembut); color: var(--awas); }
.tanda-baris { display: flex; flex-wrap: wrap; gap: 4px; }
.kartu-daftar { display: grid; gap: 16px; }
.kartu { padding: 20px; display: grid; gap: 16px; }
.kartu-kepala { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: baseline; justify-content: space-between; }
.total { font: 500 28px var(--huruf-angka); font-variant-numeric: tabular-nums; }
.total small { font-size: 15px; color: var(--redup); }
.bagian-daftar { display: grid; gap: 8px; }
.bagian-baris { display: grid; grid-template-columns: minmax(120px, 200px) 1fr auto; gap: 12px; align-items: center; }
.batang { height: 10px; background: var(--aksen-lembut); border-radius: 5px; overflow: hidden; }
.batang i { display: block; height: 100%; background: var(--aksen); border-radius: 5px; }
.bagian-angka { font: 400 14px var(--huruf-angka); font-variant-numeric: tabular-nums; white-space: nowrap; text-align: right; min-width: 232px; }
.dua { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.kotak { display: grid; gap: 4px; align-content: start; }
.kotak h3 { font: 500 13px var(--huruf); color: var(--redup); }
.kutipan { background: var(--kertas); border-left: 3px solid var(--aksen); padding: 12px 14px; border-radius: 0 6px 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 70ch; }
.catatan { display: grid; gap: 8px; max-width: 70ch; }
.catatan ul { margin: 0; padding-left: 20px; display: grid; gap: 4px; }
.kosong { padding: 24px; }
@media (max-width: 520px) {
  .bagian-baris { grid-template-columns: 1fr auto; }
  .bagian-baris .batang { grid-column: 1 / -1; order: 3; }
  .bagian-angka { min-width: 0; }
}
</style>
</head>
<body>
<main>
  <header>
    <h1>Hasil seleksi admin</h1>
    <p class="redup" id="waktu"></p>
    <div class="saring" id="saring" role="group" aria-label="Pilih gelombang"></div>
    <div class="ringkas" id="ringkas"></div>
  </header>
  <section aria-labelledby="j-peringkat" style="display:grid;gap:12px">
    <h2 id="j-peringkat">Peringkat</h2>
    <div class="lembar gulir" id="peringkat"></div>
  </section>
  <section aria-labelledby="j-rincian" style="display:grid;gap:12px">
    <h2 id="j-rincian">Rincian per peserta</h2>
    <div class="kartu-daftar" id="kartu"></div>
  </section>
  <section class="catatan" aria-labelledby="j-cara">
    <h2 id="j-cara">Cara membaca</h2>
    <ul>
      <li>Nilai total 0 sampai 100. Bobot tiap bagian: <span id="bobot"></span>.</li>
      <li>Pilihan ganda dan sikap kerja dinilai otomatis oleh sistem saat peserta mengirim. Ketelitian: benar +1, salah -1, kosong 0.</li>
      <li>Jawaban tertulis dinilai Claude dengan rubrik 4 butir (0 sampai 4). Teks jawaban ditampilkan apa adanya supaya Anda bisa menilai sendiri.</li>
      <li>Rekomendasi adalah saran awal: lanjut bila total 70 atau lebih, pertimbangkan bila 55 sampai di bawah 70, tidak bila di bawah 55. Keputusan tetap pada Anda.</li>
      <li>Tanda "telat" berarti jawaban suatu bagian tiba di server setelah waktunya habis, misalnya karena sambungan putus. Tanda "pindah tab" berarti peserta sempat meninggalkan halaman ujian. Keduanya hanya petunjuk, tidak mengurangi nilai.</li>
    </ul>
  </section>
</main>
<script type="application/json" id="data">/*DATA*/null</script>
<script>
(function () {
  var D = JSON.parse(document.getElementById("data").textContent) || { peserta: [], bagian: [], gelombang: [] };
  var bagian = D.bagian || [];
  var namaGel = {};
  (D.gelombang || []).forEach(function (g) { namaGel[g.kode] = g.nama; });

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "text") e.textContent = attrs[k];
      else if (k === "class") e.className = attrs[k];
      else e.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return e;
  }
  function angka(n, d) {
    if (n === null || n === undefined || isNaN(Number(n))) return "-";
    return Number(n).toLocaleString("id-ID", { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 });
  }
  function waktu(s) {
    if (!s) return "-";
    try {
      return new Date(s).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " WIB";
    } catch (e) { return String(s); }
  }
  function menit(detik) {
    var m = Math.round(Number(detik) / 60);
    return m < 1 ? "kurang dari 1 menit" : m + " menit";
  }
  var LABEL = { lanjut: "Lanjut", pertimbangkan: "Pertimbangkan", tidak: "Tidak" };

  function status(p) {
    if (p.rekomendasi) return el("span", { class: "pil " + p.rekomendasi, text: LABEL[p.rekomendasi] || p.rekomendasi });
    if (!p.tuntas) return el("span", { class: "pil netral", text: "Belum selesai" });
    return el("span", { class: "pil netral", text: "Belum dinilai" });
  }
  function tanda(p) {
    var w = el("div", { class: "tanda-baris" });
    if (Number(p.telat_detik_total) > 0) w.appendChild(el("span", { class: "pil tanda", text: "Telat " + menit(p.telat_detik_total) }));
    if (Number(p.pindah_tab_total) > 0) w.appendChild(el("span", { class: "pil tanda", text: "Pindah tab " + p.pindah_tab_total + "x" }));
    if (p.tuntas && Number(p.bagian_terkirim) < bagian.length) w.appendChild(el("span", { class: "pil tanda", text: (bagian.length - Number(p.bagian_terkirim)) + " bagian tidak terkirim" }));
    return w;
  }
  function persen(p, kode) {
    var r = (p.rincian || []).filter(function (x) { return x.bagian === kode; })[0];
    if (!r || r.skor === null || r.skor === undefined || !r.bobot) return null;
    return Math.round(Number(r.skor) / Number(r.bobot) * 100);
  }

  var pilihan = null; // gelombang kode, or null for all

  function gambar() {
    var daftar = D.peserta.filter(function (p) { return !pilihan || p.gelombang === pilihan; });
    daftar.sort(function (a, b) { return Number(b.total) - Number(a.total); });

    var ringkas = document.getElementById("ringkas");
    ringkas.textContent = "";
    [["Terdaftar", daftar.length],
     ["Selesai", daftar.filter(function (p) { return p.tuntas; }).length],
     ["Sudah dinilai", daftar.filter(function (p) { return p.rekomendasi; }).length]].forEach(function (x) {
      ringkas.appendChild(el("span", {}, [x[0] + " ", el("b", { text: String(x[1]) })]));
    });

    var wadah = document.getElementById("peringkat");
    wadah.textContent = "";
    var kartu = document.getElementById("kartu");
    kartu.textContent = "";
    if (!daftar.length) {
      wadah.appendChild(el("p", { class: "kosong redup", text: "Belum ada peserta pada pilihan ini." }));
      return;
    }
    var kepala = el("tr", {}, [el("th", { text: "No" }), el("th", { text: "Nama" }), el("th", { class: "kanan", text: "Total" })]
      .concat(bagian.map(function (b) { return el("th", { class: "kanan", title: b.judul, text: b.judul.split(" ")[0] + " %" }); }))
      .concat([el("th", { text: "Saran" }), el("th", { text: "Tanda" })]));
    var badan = el("tbody");
    daftar.forEach(function (p, i) {
      var id = "p-" + (i + 1);
      badan.appendChild(el("tr", {}, [
        el("td", { class: "angka", text: String(i + 1) }),
        el("td", {}, [el("a", { href: "#" + id, text: p.nama }), el("div", { class: "kecil redup", text: p.sekolah || "" })]),
        el("td", { class: "kanan angka", text: angka(p.total, 2) })]
        .concat(bagian.map(function (b) { var v = persen(p, b.kode); return el("td", { class: "kanan angka", text: v === null ? "-" : String(v) }); }))
        .concat([el("td", {}, [status(p)]), el("td", {}, [tanda(p)])])));

      var baris = el("div", { class: "bagian-daftar" });
      bagian.forEach(function (b) {
        var r = (p.rincian || []).filter(function (x) { return x.bagian === b.kode; })[0] || {};
        var v = persen(p, b.kode);
        baris.appendChild(el("div", { class: "bagian-baris" }, [
          el("span", { text: b.judul }),
          el("span", { class: "batang", role: "img", "aria-label": b.judul + " " + (v === null ? "belum dinilai" : v + " persen") }, [el("i", { style: "width:" + (v === null ? 0 : Math.max(0, Math.min(100, v))) + "%" })]),
          el("span", { class: "bagian-angka", text: (r.poin === null || r.poin === undefined ? "-" : angka(r.poin)) + "/" + angka(r.maks) + " poin · " + (r.skor === null || r.skor === undefined ? "-" : angka(r.skor, 2)) + " dari " + b.bobot }),
        ]));
      });
      var sesiTelat = (p.sesi || []).filter(function (x) { return Number(x.telat_detik) > 0; }).map(function (x) {
        var b = bagian.filter(function (y) { return y.kode === x.bagian; })[0];
        return (b ? b.judul : x.bagian) + " telat " + menit(x.telat_detik);
      });
      kartu.appendChild(el("article", { class: "lembar kartu", id: id }, [
        el("div", { class: "kartu-kepala" }, [
          el("div", {}, [
            el("h3", { text: (i + 1) + ". " + p.nama }),
            el("p", { class: "kecil redup", text: [p.sekolah, p.jurusan, p.tahun_lulus ? "lulus " + p.tahun_lulus : "", p.kota].filter(Boolean).join(" · ") }),
            el("p", { class: "kecil", text: "WhatsApp " + (p.hp || "-") + (pilihan ? "" : " · " + (namaGel[p.gelombang] || p.gelombang)) }),
          ]),
          el("div", { style: "text-align:right" }, [el("div", { class: "total" }, [angka(p.total, 2), el("small", { text: " / 100" })]), status(p)]),
        ]),
        baris,
        el("div", { class: "dua" }, [
          el("div", { class: "kotak" }, [el("h3", { text: "Ringkasan" }), el("p", { text: p.ringkasan || "Belum dinilai." })]),
          el("div", { class: "kotak" }, [el("h3", { text: "Kekuatan" }), el("p", { text: p.kekuatan || "-" })]),
          el("div", { class: "kotak" }, [el("h3", { text: "Perlu diperhatikan" }), el("p", { text: p.perhatian || "-" })]),
        ]),
        el("div", { class: "kotak" }, [
          el("h3", { text: "Jawaban tertulis peserta" + (p.skor_tulis === null || p.skor_tulis === undefined ? "" : " · nilai " + angka(p.skor_tulis) + " dari 4") }),
          el("p", { class: "kutipan", text: p.jawaban_tulis ? p.jawaban_tulis : "(kosong)" }),
          p.alasan_tulis ? el("p", { class: "kecil", text: "Alasan nilai: " + p.alasan_tulis }) : null,
        ]),
        el("p", { class: "kecil redup", text: [
          "Daftar " + waktu(p.daftar_at),
          p.selesai_at ? "selesai " + waktu(p.selesai_at) : "belum menekan selesai",
          "waktu terpakai " + angka(p.menit_dipakai, 1) + " menit",
          Number(p.pindah_tab_total) > 0 ? "pindah tab " + p.pindah_tab_total + " kali" : "",
        ].concat(sesiTelat).filter(Boolean).join(" · ") }),
      ]));
    });
    wadah.appendChild(el("table", {}, [el("thead", {}, [kepala]), badan]));
  }

  document.getElementById("waktu").textContent = "Data per " + waktu(D.dibuat_at) + ". Halaman ini dibuat ulang setiap kali penilaian dijalankan.";
  document.getElementById("bobot").textContent = bagian.map(function (b) { return b.judul + " " + b.bobot; }).join(", ");
  var saring = document.getElementById("saring");
  var adaData = {};
  D.peserta.forEach(function (p) { adaData[p.gelombang] = true; });
  var tombol = [[null, "Semua"]].concat((D.gelombang || []).map(function (g) { return [g.kode, g.nama]; }));
  // Start on the first batch that is not the trial batch and has candidates; otherwise show everything.
  var awal = (D.gelombang || []).filter(function (g) { return adaData[g.kode] && !/^COBA/.test(g.kode); })[0];
  pilihan = awal ? awal.kode : null;
  tombol.forEach(function (t) {
    var b = el("button", { type: "button", "aria-pressed": String(t[0] === pilihan), text: t[1] });
    b.addEventListener("click", function () {
      pilihan = t[0];
      Array.prototype.forEach.call(saring.children, function (c) { c.setAttribute("aria-pressed", String(c === b)); });
      gambar();
    });
    saring.appendChild(b);
  });
  gambar();
})();
</script>
</body>
</html>
`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , masuk, keluar] = process.argv;
  if (!masuk || !keluar) {
    console.error("usage: node tools/buat-rangkuman.mjs <data.json> <keluar.html>");
    process.exit(2);
  }
  try {
    let data = JSON.parse(fs.readFileSync(masuk, "utf8"));
    // Accept the raw answer of the SQL tool too: [{data: {...}}] or {data: {...}}.
    if (Array.isArray(data) && data.length === 1 && data[0]?.data) data = data[0].data;
    else if (data?.data && !data.peserta) data = data.data;
    fs.writeFileSync(keluar, buatHalaman(data));
    console.log(`Written ${keluar} (${data.peserta.length} candidates)`);
  } catch (e) {
    console.error(`buat-rangkuman: ${e.message}`);
    process.exit(1);
  }
}
