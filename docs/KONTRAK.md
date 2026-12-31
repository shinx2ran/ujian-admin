# Ujian seleksi admin: design contract

A small, separate app (not part of the POS). Candidates (fresh SMK graduates) take a 20-minute selection test on
their own phone. Answers are stored in Supabase (PostgreSQL). Objective parts are scored by the database; the
written answer is graded later by Claude, which also writes a summary for the owner.

UI text: Bahasa Indonesia. Code, comments, docs: English. No build step for the web app.

## Security rules (the reason for this shape)

- This repository is PUBLIC. It never contains a question, an answer key, a rubric or any candidate data.
  Questions and keys live only in the database. `private/` is git-ignored.
- The browser uses the public (publishable) Supabase key, so every candidate can call the API freely.
  Therefore: all tables are in schema `ujian`, which PostgREST does not expose; RLS is enabled on every table
  with NO policy; `anon` and `authenticated` get no table privilege. The only door is a handful of
  `security definer` functions in `public`, each with `set search_path = ''`, execute revoked from `public`
  and granted to `anon, authenticated`.
- No function ever returns a key, a score, a rubric, another candidate's data, or whether a given answer was
  right. A candidate never sees their result.
- Every candidate action is authorised by the secret `token` (uuid) given at registration. Unknown token:
  the same refusal as any other (no detail).
- Text from candidates is data: the web app sets it with textContent only.

## Tables (schema `ujian`)

- `gelombang` (kode text pk, nama text, aktif boolean, dibuat_at). A batch; `kode` is the access code the owner
  hands out (6-12 chars, upper case letters and digits; compared case-insensitively, trimmed).
- `bagian` (kode text pk, urut int unique, judul text, petunjuk text, jenis text check in
  ('pg','pasangan','sikap','tulis'), detik int > 0, bobot int >= 0).
- `soal` (id text pk, bagian text references bagian, urut int, isi jsonb, kunci jsonb, aktif boolean default true,
  unique (bagian, urut)).
  - pg: isi {teks, tabel?: {kepala: [..], baris: [[..]]}, opsi: [4 strings]}, kunci {kunci: 0..3}
  - pasangan: isi {kiri, kanan}, kunci {sama: bool}
  - sikap: isi {teks, opsi: [4 strings]}, kunci {skor: [4 ints 0..3]}
  - tulis: isi {teks}, kunci {rubrik: [..], contoh_baik, contoh_lemah}
- `peserta` (id uuid pk, token uuid unique not null, gelombang text references gelombang, nama text, hp text,
  hp_norm text, sekolah text, jurusan text, tahun_lulus int, kota text, setuju boolean, user_agent text,
  daftar_at timestamptz, selesai_at timestamptz null, unique (gelombang, hp_norm)).
  `hp_norm` = digits only, a leading 62 or 0 removed.
- `sesi_bagian` (peserta_id, bagian, mulai_at, kirim_at null, telat_detik int null, pindah_tab int default 0,
  primary key (peserta_id, bagian)).
- `jawaban` (peserta_id, soal_id, jawaban jsonb, poin numeric null, maks numeric, primary key (peserta_id, soal_id)).
  jawaban: pg/sikap {pilih: 0..3 | null}, pasangan {sama: bool | null}, tulis {teks}.
  poin: pg 1/0; pasangan +1 right, -1 wrong, 0 blank; sikap = skor of the chosen option (0 when blank); tulis null
  until graded. maks: pg 1, pasangan 1, sikap 3, tulis 4.
- `penilaian` (peserta_id pk, skor_tulis numeric null check 0..4, alasan_tulis text, ringkasan text,
  kekuatan text, perhatian text, rekomendasi text check in ('lanjut','pertimbangkan','tidak'), dinilai_at,
  dinilai_oleh text). Written only by the grader (service role / SQL editor), never through the API.
- View `ujian.v_hasil`: one row per peserta with, per bagian, raw points, max, the weighted score
  (pasangan: greatest(sum,0)/count*bobot; others sum(poin)/sum(maks)*bobot; tulis uses penilaian.skor_tulis/4*bobot,
  null until graded), total (null-safe: tulis counts 0 until graded, plus a flag `tulis_dinilai`), the signals
  (total telat_detik, total pindah_tab, minutes used), and the penilaian columns. `ujian.v_belum_dinilai`:
  finished candidates without a penilaian row, with the written question, rubric and their text.

## API (functions in `public`; all return jsonb; refusals are {ok:false, kode:'...'} with HTTP 200)

1. `ujian_info(p_kode text)` -> {ok, gelombang: nama, bagian: [{kode, urut, judul, jenis, jumlah, detik}], total_detik}.
   Refusal: KODE_SALAH (unknown or inactive; same answer for both).
2. `ujian_daftar(p_kode text, p_data jsonb)` p_data {nama, hp, sekolah, jurusan, tahun_lulus, kota, setuju:true, user_agent}
   -> {ok, token}. Validation: nama 3-80 chars, hp_norm 9-13 digits, sekolah 3-100, jurusan <= 60, tahun_lulus
   2015..current year+1, kota <= 60, setuju must be true. Refusals: KODE_SALAH, DATA_TIDAK_VALID {kolom},
   SUDAH_TERDAFTAR (same gelombang + hp_norm; never returns the old token).
3. `ujian_status(p_token uuid)` -> {ok, nama, selesai: bool, bagian: [{kode, urut, judul, jenis, jumlah, detik,
   status: 'belum'|'berjalan'|'selesai', sisa_detik}]}. A section is 'selesai' when sent OR when its time plus
   the grace has passed (then it can no longer be opened or sent). Refusal: TOKEN_SALAH.
4. `ujian_mulai_bagian(p_token uuid, p_bagian text)` -> {ok, bagian: {kode, judul, petunjuk, jenis, detik},
   sisa_detik, soal: [{id, isi}]}. Sections go strictly in `urut` order: every earlier section must be 'selesai'.
   The first call stamps mulai_at; later calls (refresh, reconnect) return the same questions and the remaining
   time, never a fresh clock. `isi` is returned WITHOUT kunci. For pg and sikap the options are returned as
   opsi: [{k: original index, t: text}] in an order shuffled per candidate and question (stable across calls:
   derive it from md5(peserta_id || soal_id)); pasangan and tulis as stored. Refusals: TOKEN_SALAH, SUDAH_SELESAI
   (whole test finished), BAGIAN_SALAH (unknown, not next in order, or already selesai).
5. `ujian_kirim_bagian(p_token uuid, p_bagian text, p_jawaban jsonb, p_pindah_tab int)` p_jawaban
   {"<soal_id>": {pilih|sama|teks}, ...} -> {ok, berikut: kode of the next section or null}. Stores one jawaban
   row per active question of the section (missing or malformed entries are stored as blank; unknown ids are
   ignored; teks is trimmed and cut to 2000 chars), scores pg/pasangan/sikap, stamps kirim_at and
   telat_detik = greatest(0, seconds after mulai_at + detik). Late answers are STILL stored and scored
   (the owner sees the lateness), except that more than 120 s late is refused (BAGIAN_SALAH) and the section
   counts as blank. Idempotent: a second send of a section already sent returns {ok:true, berikut} and changes
   nothing. Refusals: TOKEN_SALAH, SUDAH_SELESAI, BAGIAN_SALAH (not started, or not the running one).
6. `ujian_selesai(p_token uuid)` -> {ok}. Stamps selesai_at once (idempotent). Allowed when every section is
   'selesai'; otherwise BAGIAN_SALAH.

All time comes from the database clock (`clock_timestamp()` / `now()`); the client clock is display only.
Two concurrent calls for one candidate must not double-write: lock the peserta row (`for update`).

## Web app (`web/`, static, vanilla JS, no framework, no build)

Files: index.html, app.js, api.js, gaya.css, config.js ({url, kunci} of the Supabase project; the publishable
key is public by design), manifest.webmanifest, sw.js (caches the shell only, never API calls), ikon (SVG + PNG).
Screens, one at a time, phone portrait first (works at 320 px), large tap targets, no horizontal scroll:

1. Kode ujian (also read from ?k=KODE in the link). 2. Data diri + consent checkbox ("Data saya dipakai hanya
untuk seleksi ini"). 3. Aturan: sections and minutes from ujian_info, the rules (waktu berjalan terus, tidak
bisa kembali ke bagian sebelumnya, jangan menutup halaman, kerjakan sendiri), button "Mulai ujian".
4. Per section: an intro card (judul, petunjuk, jumlah soal, waktu) with "Mulai bagian ini" (the clock starts
only then, on the server), then the questions with a sticky countdown bar. pg/sikap: one question per screen,
tap an option, "Lanjut"/"Kembali" inside the section, a progress indicator; the last screen has "Kirim bagian
ini" with the count of unanswered questions. pasangan: a scrolling list, each row shows kiri and kanan in a
large monospace face stacked vertically with two buttons "Sama" / "Beda". tulis: the question, a textarea with a
character count. When the countdown reaches 0 the section is sent automatically.
5. Selesai: thanks, "hasil akan dihubungi melalui WhatsApp"; never a score.

Robustness: the token and the current answers are kept in localStorage (key per token and section) so a refresh
or a dropped connection loses nothing; on load, ujian_status decides where to resume. Sending retries with
backoff on network errors (the call is idempotent) and shows "Menyambung ulang…" while it does; the countdown
uses the server's sisa_detik at load and a monotonic local timer after that. Tab switches
(visibilitychange to hidden) are counted and sent as p_pindah_tab. Text selection, copy and the context menu
are disabled on questions (a deterrent only). Tables in questions render as real tables with their own
horizontal scroll. Symbols such as ● ○ ■ □ ▲ △ must render large and clear.

## Tools and tests

- `db/skema.sql`: everything above, re-runnable (create if not exists / create or replace; drop-and-recreate of
  the functions), no question text.
- `db/contoh.sql`: an invented mini test (2 questions per section, obviously fake) and gelombang 'UJICOBA',
  used by tests only.
- `tools/buat-seed.mjs <soal.json> <keluar.sql> <KODE> <nama gelombang>`: turns the private question file into
  seed SQL (delete-and-insert of bagian and soal inside one transaction, upsert of the gelombang). Input format:
  {numerik: [mc], penalaran: [mc], teliti: [{id, kiri, kanan, sama}], arsip: [mc], sikap: [{id, teks, opsi, skor}],
  tulis: [{id, teks, rubrik, contoh_baik, contoh_lemah}]} where mc = {id, teks, tabel?, opsi, kunci}; other
  keys (cadangan, pembahasan, ...) are ignored. Sections, in order, with seconds and weights:
  numerik "Logika berhitung" pg 360 s 30; penalaran "Penalaran" pg 240 s 25; teliti "Ketelitian" pasangan 60 s
  10; arsip "Rekap dan pengarsipan" pg 240 s 20; sikap "Sikap kerja" sikap 120 s 10; tulis "Jawaban tertulis"
  tulis 180 s 5. Each with a short Indonesian petunjuk.
- `tools/server-lokal.mjs`: a tiny local stand-in for PostgREST for tests: serves `web/` and maps
  POST /rest/v1/rpc/<fn> with a JSON body to `select public.<fn>(named args)` on the local database, executed
  after `set role anon`, so tests exercise the same privileges as production.
- `tests/db.test.mjs` (node:test + pg): the contract above, including: anon cannot read any `ujian` table or
  view; no API answer contains "kunci", "skor", "rubrik", "poin"; order enforcement; resume keeps the clock;
  idempotent send; late and too-late sends; duplicate phone; scoring of each kind; v_hasil arithmetic on a worked
  example; two concurrent sends.
- `tests/web.test.mjs` (Playwright against server-lokal): a full run on a phone viewport, a refresh in the
  middle of a section (answers and clock survive), the automatic send at time-out, a duplicate registration,
  a wrong code, a network failure during send followed by a successful retry.
- Local PostgreSQL 16 for tests: `node /home/user/POS-INDO-HPL/tools/pg-lokal.mjs pastikan` starts it on
  127.0.0.1:54329; `node /home/user/POS-INDO-HPL/tools/pg-lokal.mjs url ujian_uji` prints a connection string
  (create the database `ujian_uji` first; never touch the POS databases posdb / pos_templat). Locally the roles
  `anon`, `authenticated`, `service_role` do not exist: the test setup creates them (nologin) before the schema.
  `pg` and `playwright` resolve from /home/user/POS-INDO-HPL/node_modules or globally; do not add dependencies
  unless needed (a package.json with "type":"module" and scripts test:db, test:web is fine).

## Revision 2 (after the first review; these override the text above)

1. **Phone normalisation.** `hp_norm` = digits only; then strip leading zeros; then one leading `62`; then leading
   zeros again. So `0812…`, `62812…`, `+62 0812…`, `+62 (0)812…`, `0062 812…` are one candidate. 9-13 digits after
   that. The web copy follows the same rule.
2. **Idempotent registration.** `p_data.klien_id` (uuid generated by the browser, kept in localStorage and in
   memory) is stored on `peserta.klien_id`. A repeated `ujian_daftar` for the same gelombang + hp_norm WITH the
   same klien_id returns {ok:true, token} of the first registration (so a lost answer can be retried); with a
   different or missing klien_id it is SUDAH_TERDAFTAR as before. klien_id is optional (a client without it
   simply cannot retry). The web app retries registration on network errors like every other call.
3. **Instructions before the clock.** `ujian_info` and `ujian_status` return `petunjuk` for each section, so the
   intro card shows the real instructions before "Mulai bagian ini".
4. **Who is complete.** `v_hasil` gets `tuntas boolean`: selesai_at is set OR every section is 'selesai' (sent, or
   its time plus grace has passed). `v_belum_dinilai` lists candidates who are `tuntas` (not only selesai_at)
   and have no penilaian row.
5. **Owner recovery.** `ujian.atur_ulang_peserta(p_gelombang text, p_hp text)` (not in `public`; service_role and
   the SQL editor only) deletes that candidate and all their rows so the person can register again; returns
   the number of candidates removed. Documented in the grading runbook.
6. **Later functions stay closed.** skema.sql also runs
   `alter default privileges in schema public revoke execute on functions from public, anon, authenticated`.
7. **Clock sync on the phone.** After the page becomes visible again, and every 30 s while a section runs, the
   app re-syncs the remaining time from the server; a failed sync retries with backoff until it succeeds; the
   local countdown also uses wall-clock time (Date.now) as a cross-check so a sleeping phone cannot show more
   time than has really passed (take the larger elapsed time of performance.now and Date.now).
8. **A phone that already finished.** The finished screen has a secondary button "Daftarkan peserta lain di HP
   ini" which forgets the stored token (only possible once that test is finished) and returns to the code screen
   (keeping ?k=). During a test the top bar shows the candidate's first name; there is no switch.
9. **Pasangan list.** Compact rows: one line with the number and the two values stacked right below each other
   in the large monospace face (no separate "Nomor"/"Kiri"/"Kanan" label lines; use a thin label column or
   none), then the two buttons; aim for at least 2.5 rows per 568 px screen. Tapping the selected button again
   keeps it selected (no clearing by a double tap); the other button changes the answer.
10. **Leaving the page is a signal too.** When the app loads into a section that is already running (reload,
    back from another site), the tab-switch counter is increased by one.
11. **Wording.** Finished screen: "Terima kasih. Jawaban Anda sudah kami terima. Panitia akan menghubungi Anda
    melalui WhatsApp untuk menyampaikan hasil seleksi."

## Revision 3 (after the re-check; these override the text above)

1. **A wall-clock jump never ends a section by itself.** The countdown still shows the larger elapsed time, but
   the automatic send fires only when the monotonic timer says the time is over, or when the server has just
   confirmed it. When only the wall clock says 0, the app first re-syncs with the server (retry with backoff,
   a few tries); on an answer it re-bases both timers (and sends only if the server says 0); if every try
   fails (no network) it sends as before and the server decides.
2. **A new person gets a new browser id.** "Daftarkan peserta lain di HP ini" also forgets `ujian.klien`, so the
   next registration on that phone carries a fresh klien_id (the earlier candidate's token can no longer come
   back by typing their number). After a successful registration the app routes by `ujian_status` (so a
   returned old token of a finished test lands on the finished screen, not on "Sebelum mulai").
3. **Instructions inside a section start closed.** The intro card already shows them before the clock starts;
   inside the section the petunjuk box is closed by default (the candidate can open it). The intro card of a
   pg section shows the section's petunjuk AND the line "Di dalam bagian ini Anda boleh kembali ke soal
   sebelumnya."
4. **Recovery also finds a stale row.** `ujian.atur_ulang_peserta` deletes every candidate of the batch whose
   stored `hp_norm` OR whose raw `hp` normalised with `ujian._hp_norm` equals `ujian._hp_norm(p_hp)`; it
   returns the number removed (can be more than 1).
5. **Accepted as they are:** the phone rule merges a 062x landline with its local form (the form asks for a
   WhatsApp number); the tab-switch counter can count one real leave twice (it is a hint for the owner, never
   a score); the global `alter default privileges revoke execute on functions from public` (this Supabase
   project holds nothing else); `service_role` may delete from `ujian.peserta`.
6. **Key header.** The web app sends the publishable key in `apikey` and in `Authorization: Bearer`, exactly
   as supabase-js does.

## Revision 4 (owner request: the test keeps working while the phone is offline for a while)

The rule stays "the database decides": questions of a section are still handed out only when that section
starts, and the section's clock is the database's. What changes is how long a late answer is accepted and how
the phone behaves without a connection.

1. **Late answers are accepted for 30 minutes, flagged.** The grace in `ujian._bagian_peserta` is 1800 s
   (was 120 s). A section sent after its time is stored and scored as before, with `telat_detik` recorded
   (shown to the owner as a flag, never used in the score). More than 30 minutes late: refused as before
   (BAGIAN_SALAH, the section counts as blank).
2. **A running section survives without a connection.** When a section is opened, the phone keeps a copy of
   it in localStorage (one record per token: section, questions, and the wall-clock deadline computed from the
   server's remaining time), next to the draft answers. The copy is removed when the section is sent or over,
   and by "Daftarkan peserta lain di HP ini".
   - If the app is opened or reloaded and `ujian_status` cannot be reached, a stored token with such a copy
     opens that section from the copy (draft answers restored, tab-switch counter +1 as for any reload) and
     counts down to the stored deadline (never more than the section's full time). The app keeps trying to
     reach the server in the background and re-bases the clock on the first answer.
   - When the time is over (by the local clock) the answers are frozen and the send is retried until it
     succeeds, without a limit, also after the page is closed and opened again (the draft and the copy are
     still there, so the app re-enters the section and sends at once). The browser's `online` event retries
     immediately instead of waiting for the next pause.
3. **The candidate is told what is happening.**
   - While a send is waiting for a connection: "Belum ada sambungan internet. Jawaban Anda sudah tersimpan di
     HP ini dan akan terkirim otomatis begitu tersambung. Jangan tutup halaman ini."
   - Inside a running section when the background sync fails: a small notice in the top bar "Offline: jawaban
     tersimpan di HP ini" (announced once, removed after the next successful call). It never blocks answering.
   - Starting a section without a connection: "Belum ada sambungan internet. Waktu bagian ini belum berjalan.
     Bagian dimulai otomatis begitu tersambung." (the call is retried as now; the clock starts only when the
     server answers).
4. **Not offline:** registration, and starting the next section (its questions are not on the phone yet; the
   clock does not run while the phone waits, so the candidate loses nothing).
5. **Known limit, accepted:** offline, the countdown rests on the phone's own clock. Someone who changes the
   phone's clock while offline can keep a section open longer; the server then receives the section late and
   records the lateness, which the owner sees.

## Revision 5 (after the re-check of revision 4; these override the text above)

1. **A section whose send was started is never opened for editing again.** The stored copy records that the
   send of its section has started (`dikirim: true`, written before the first try). Opening from a copy with
   that mark goes straight to the frozen "waiting to send" state and retries the send; it never shows the
   questions for editing.
2. **"Too late" is said only when the server refused the answers.** When a sync (`ujian_mulai_bagian`) answers
   BAGIAN_SALAH for the section on screen, the app does not conclude that the time has passed: it sends the
   section (`ujian_kirim_bagian`, idempotent). ok: the answers are (or already were) stored, go on to the next
   section. BAGIAN_SALAH from the send: only then "Waktu bagian ini sudah lewat".
3. **A copy is also used when only the section call fails.** When `ujian_status` answered that a section is
   running but `ujian_mulai_bagian` cannot be reached (network error on the first try) and the phone holds the
   copy of that section, the section opens from the copy at once and the sync continues in the background.
4. **Honest wording when a section cannot be started.** The text is "Belum ada sambungan internet. Bagian ini
   terbuka otomatis begitu tersambung." Normally the clock has not started; when the request reached the
   server and only its answer was lost, the clock is running, which the phone cannot know. Accepted: the time
   of such an outage is lost for that section.
5. **A candidate who went away mid-test** (a later section never started) is not `tuntas` and gets no grade;
   the results page shows them as "Belum selesai" with the scores of what they sent. Unchanged; the deadline
   report names them.
6. **The point 3 path counts down from the status answer.** When `ujian_status` has just answered and only the
   section call failed, the section opened from the copy starts from the `sisa_detik` of that status answer
   (and the copy's deadline is re-based on it), never from the phone's wall clock. The wall clock is used only
   when the server could not be reached at all (Revision 4's offline resume).
7. **Known limit: two tabs of one phone.** A stale second tab that still shows an earlier section sends that
   section when its sync is refused and, while its send waits, replaces the copy of the section running in
   the first tab. An offline reload of the first tab then waits for a connection instead of reopening its
   section; no answer is lost and it clears when the connection is back. Accepted.
8. **The waiting time of the failed section call is taken off (point 6).** The status answer's `sisa_detik`
   counts from the moment that answer arrived (monotonic clock), so a section call that times out slowly
   does not add its waiting time to the countdown.
9. **Accepted limits of the phone clock (unchanged rules, written down after the second re-check).**
   (a) Revision 3 stands: when the wall clock says the time is over and three re-syncs in a row cannot reach
   the server, the section is frozen and sent. Offline this cannot tell a phone that slept (time really
   passed; the common case) from a clock changed by hand while offline (rare); the first is the one served.
   (b) A copy's deadline is kept in the phone's clock as it was at the last server answer. A clock corrected
   afterwards, followed by a fully offline reload, can show more time than the server gives (never more than
   the section's full time); the server records the lateness of such a send (`telat_detik`).

## Revision 6 (owner request: candidates must not see the questions by registering another phone number)

1. **Invitation-only batches.** `gelombang.hanya_diundang` (default false) limits registration to the phones in
   `ujian.undangan` (gelombang, hp_norm). No phone listed: nobody can register. Any other number gets
   DATA_TIDAK_VALID with kolom `hp`, the answer for an invalid number, so the web app needs no change.
2. Add a phone with `insert into ujian.undangan values ('KODE', ujian._hp_norm('0812 ...'))`. The numbers live
   only in the database, never in this repository.
3. **The trial batch stays closed while a real batch is open:** it hands out the same questions.

## Revision 7 (owner request: see who opened the link, and with what kind of phone)

1. **Personal links.** An invitation may carry a tag: `undangan.tanda` (4-12 lower-case letters or digits, unique
   per batch) and `undangan.nama` (for the owner's reading only). The candidate's link is
   `?k=KODE&u=TAG`. The app keeps the tag on the phone (`ujian.tanda`) and takes `u` out of the address together
   with `k`. "Daftarkan peserta lain di HP ini" forgets it. While a candidate is registered on the phone, a
   link with another tag does not replace theirs: it waits and becomes the tag of the next person registered
   there. Tags and names live only in the database.
2. **`public.ujian_catat(p_kode text, p_data jsonb)`**, callable like the other six: p_data
   {kejadian: 'buka' | 'excel', tanda?, klien_id?, user_agent?, layar?}. It writes one row into
   `ujian.kunjungan` (gelombang, kejadian, tanda, saat, klien_id, user_agent, layar) and always answers
   {ok:true}: nothing about the code, the tag or the row count can be learned from it. A report that does not
   fit (unknown or closed batch, other kejadian) or cannot be stored is dropped; a tag that no invitation of
   the batch carries, and an id or screen size that does not fit, are stored empty. Bounds: the same report
   from the same browser within 60 s is stored once; untagged reports share 2000 rows per batch; each
   invitation's tag has 200 rows of its own (a flood of untagged reports cannot switch the personal links'
   log off). Visits are deleted with their batch.
3. **When the app calls it:** `buka` after `ujian_info` accepted the code (link opened or code typed), `excel`
   when "Buka tes praktik Excel" is pressed. Never awaited, never retried, errors swallowed.
4. **Reading:** view `ujian.v_kunjungan` adds the invitation's name for a tagged row and the name of the
   candidate who registered from the same browser (`klien_id`; the first one when there are several), always
   one row per visit. Anyone who knows a tag can send it, so a row is a hint, not proof.
