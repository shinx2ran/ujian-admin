# Ujian seleksi admin

A small selection test for back-office admin candidates (fresh SMK graduates). Candidates open a web app
(PWA, Bahasa Indonesia) on their own phone, enter the access code, register, and take a timed test of about
20 minutes in six sections. Answers are stored in Supabase (PostgreSQL). The multiple-choice, matching and
attitude sections are scored by the database; the written answer is graded later by Claude, which also writes
a short summary per candidate for the owner. Candidates never see a score.

The design is in [docs/KONTRAK.md](docs/KONTRAK.md).

**This repository is public.** It holds no question, answer key, rubric or candidate data. Real questions live
only in the database; their source files belong in `private/` (git-ignored). The test content in
`tests/contoh-soal.json` and `db/contoh.sql` is invented.

## Layout

| Path | What it is |
|---|---|
| `db/skema.sql` | Tables (schema `ujian`), views for the owner and grader, the six API functions (schema `public`), the owner's recovery function (schema `ujian`), privileges. Re-runnable. |
| `db/contoh.sql` | Invented mini test (2 questions per section) and batch `UJICOBA`, for tests. Generated from `tests/contoh-soal.json`. |
| `tools/buat-seed.mjs` | Turns a question file (JSON) into seed SQL. |
| `tools/server-lokal.mjs` | Local stand-in for Supabase's API: serves `web/` and `/rest/v1/rpc/<fn>` as role `anon`. |
| `tests/db.test.mjs` | Database and API tests (node:test). |
| `web/` | The PWA (static files, no build step). |

## Running the tests

Needs Node 22+ and a local PostgreSQL 16 or 17 that allows the `postgres` superuser. The `pg` driver is
loaded from this folder's `node_modules`, else from the folder named by `UJIAN_NODE_MODULES_DARI`.

```sh
# on the development machine: start the throwaway local server (127.0.0.1:54329)
node /home/user/POS-INDO-HPL/tools/pg-lokal.mjs pastikan
npm run test:db
```

`UJIAN_PG_URL` selects the database (default `postgresql://postgres@127.0.0.1:54329/ujian_uji`). The tests
create that database if missing, create the roles `anon`, `authenticated` and `service_role` if missing, and
rebuild schema `ujian` from scratch. They refuse a database whose name does not start with `ujian`.

Local server for trying the app: `npm run serve` (port 8787; `PORT`, `HOST`, `UJIAN_PG_URL`). It never
serves the real `web/config.js`: `/config.js` is `web/config.lokal.js` when that exists, otherwise a generated
config that points the app at the local server. `UJIAN_UJI=1` enables test-only hooks (see the top of
`tools/server-lokal.mjs`).

Web tests: `npm run test:web` (Playwright with Chromium, from this folder, the POS checkout or the global
install). They rebuild the same database as `test:db`, so never run the two at the same time.
`UJIAN_LAYAR=1 npm run test:web` also writes two screenshots into `private/`.

## Deploying the web app

`web/` is static (no build step) and uses relative URLs only, so it runs from a sub-path such as GitHub Pages
`/ujian-admin/`. Put the project URL and the publishable key in `web/config.js`, and raise `VERSI` in
`web/sw.js` whenever any file in `web/` changes, so phones that opened the app before load the new files.
The candidate link is `<address of the app>?k=KODE`.

**Where it is served (since 21 Dec 2026).** Candidates get `https://rekrutmen-indohpl.web.app/?k=KODE`
(Firebase Hosting site `rekrutmen-indohpl`). The `gh-pages` branch of this repository is still the built
site (the files of `web/` with the real `config.js`) and GitHub Pages keeps serving it at the old address,
which stays valid. To publish a new build to the Firebase address: push `gh-pages`, then put its full commit
id in `ujian-situs/versi.txt` of the POS repository and push there; that repository's workflow
`situs-rekrutmen.yml` publishes exactly that commit and compares every served file with it. (It runs there
because Google accepts sign-ins from that repository only.)

## Second stage: the Excel practice test (`web/excel/`)

A page of its own (one file with an inline script, the HyperFormula engine beside it, GPL-3.0: see
`web/excel/hyperformula.LICENSE.txt`). It has no server side: the candidate works in a small spreadsheet and
at the end gets a result code to send to the examiner by WhatsApp, who scores it with a separate private
page. The exam's finish screen links to it as `excel/?p=<short hash of the token>&n=<name>`; the work is kept
in the browser under that `p`, so two candidates on one phone do not share it. The service worker precaches
the page (so `web/excel/` changes also need a new `VERSI`) and serves it network-first.

## Deploying the database (Supabase)

1. In the Supabase SQL editor, run `db/skema.sql`. Running it again later is safe: tables and their data are
   kept (new columns are added), views, functions and privileges are recreated, and every stored `hp_norm` is
   brought up to the current phone rule. If two candidates of one batch would end up with the same number,
   the earlier registration gets it and the other row is left as it was, with a NOTICE naming its id. The
   file also makes functions created later stay closed: no execute for `anon`, `authenticated` or PUBLIC
   until granted on purpose.
2. Leave the Data API's exposed schemas as they are (`public`). Never add `ujian` there.
3. Make the seed from the private question file and run the output in the SQL editor:
   `node tools/buat-seed.mjs private/soal.json private/seed.sql KODE "Nama gelombang"`.
   The seed replaces all sections and questions, so it fails (and changes nothing) once candidates have
   answers stored; deactivate a single question with `update ujian.soal set aktif = false where id = '...'`.
4. Close a batch with `update ujian.gelombang set aktif = false where kode = '...'` (no new registrations;
   candidates already registered can finish).

## Results and grading

With the SQL editor or the service role key (never in the browser):

- `select * from ujian.v_belum_dinilai` lists complete candidates whose written answer is not graded yet,
  with the question, rubric and their text. Complete (`tuntas` in `v_hasil`) means the candidate pressed the
  final button, or every section was sent or its time plus the 30-minute grace has passed (a phone that died
  at the end still gets graded).
- The grader writes one row per candidate into `ujian.penilaian` (`skor_tulis` 0..4, `alasan_tulis`,
  `ringkasan`, `kekuatan`, `perhatian`, `rekomendasi` = `lanjut` / `pertimbangkan` / `tidak`).
- `select * from ujian.v_hasil order by total desc` gives per-section points and weighted scores, the total,
  `tuntas`, lateness, tab switches and minutes used, next to the grader's notes.

### A candidate who must start again

A candidate who lost their token (another phone, cleared browser) cannot register again with the same phone
number in the same batch. The same browser can: it repeats its registration with its own `klien_id` and gets
its token back. Otherwise, after checking who it is, remove the registration in the SQL editor (or with the
service role key):

```sql
select ujian.atur_ulang_peserta('KODE', '0812 3456 7890');  -- returns the number of candidates removed
```

The phone may be written in any form (`0812…`, `+62 812…`, `+62 (0)812…`). It matches every registration of
that batch whose stored number, or whose number as typed brought up to the current phone rule, is the same,
so a row left under an older rule goes too; it usually returns 1, 0 when nobody matched, and can return more.
This deletes the candidates with all their answers, sections and grading, so they start from zero with a new
registration. It cannot be undone.
The function is not reachable from the browser.
