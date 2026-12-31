-- Ujian seleksi admin: database schema for Supabase (PostgreSQL 17; tested on PostgreSQL 16).
-- Design: docs/KONTRAK.md. Re-runnable: tables are created if missing; views and functions are dropped and
-- recreated; privileges are reset on every run. Contains no question text and no answer key.
--
-- Security shape: every table lives in schema `ujian`, which PostgREST does not expose. RLS is on for every
-- table with no policy, and anon/authenticated get no privilege on the schema or its tables. The only door
-- for the browser is the six `security definer` functions public.ujian_* at the bottom of this file.
-- The roles anon, authenticated and service_role must exist (Supabase has them; the tests create them).

create schema if not exists ujian;

-- ---------------------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------------------

-- A batch of candidates; `kode` is the access code handed out by the owner.
create table if not exists ujian.gelombang (
  kode text primary key check (kode ~ '^[A-Z0-9]{6,12}$'),
  nama text not null,
  aktif boolean not null default true,
  dibuat_at timestamptz not null default now(),
  hanya_diundang boolean not null default false
);

-- Revision 6: a batch with `hanya_diundang` registers only the phones listed in ujian.undangan (none listed:
-- nobody). Added here too for databases created before the column existed.
alter table ujian.gelombang add column if not exists hanya_diundang boolean not null default false;

create table if not exists ujian.undangan (
  gelombang text not null references ujian.gelombang (kode),
  hp_norm text not null check (hp_norm ~ '^[1-9][0-9]{8,12}$'),
  primary key (gelombang, hp_norm)
);

-- Revision 7: who opened the link. An invitation may carry a short tag (`tanda`) that the owner puts in that
-- candidate's link as `&u=TAG`, and a name for the owner's own reading. Both stay in the database only.
alter table ujian.undangan add column if not exists tanda text check (tanda ~ '^[a-z0-9]{4,12}$');
alter table ujian.undangan add column if not exists nama text check (char_length(nama) <= 80);
create unique index if not exists undangan_gelombang_tanda_unik on ujian.undangan (gelombang, tanda);

-- Revision 7: one row each time the app reports that the link was opened (`buka`) or that the candidate went
-- on to the Excel practice test (`excel`). Written only by public.ujian_catat. Anybody can call that function,
-- so a row is a hint for the owner, never proof of who it was. `tanda` is empty or the tag of an invitation
-- of that batch. Rows go with their batch when it is deleted.
create table if not exists ujian.kunjungan (
  id bigint generated always as identity primary key,
  gelombang text not null references ujian.gelombang (kode) on delete cascade,
  kejadian text not null check (kejadian in ('buka', 'excel')),
  tanda text not null default '' check (tanda ~ '^[a-z0-9]{0,12}$'),
  saat timestamptz not null default now(),
  klien_id uuid,
  user_agent text not null default '' check (char_length(user_agent) <= 300),
  layar text not null default '' check (char_length(layar) <= 20)
);
create index if not exists kunjungan_gelombang_saat on ujian.kunjungan (gelombang, saat);

-- A section of the test. Sections are taken strictly in `urut` order.
create table if not exists ujian.bagian (
  kode text primary key,
  urut int not null unique,
  judul text not null,
  petunjuk text not null default '',
  jenis text not null check (jenis in ('pg', 'pasangan', 'sikap', 'tulis')),
  detik int not null check (detik > 0),
  bobot int not null check (bobot >= 0)
);

-- Questions and keys (shapes per jenis: see docs/KONTRAK.md). `kunci` never leaves the database.
create table if not exists ujian.soal (
  id text primary key,
  bagian text not null references ujian.bagian (kode),
  urut int not null,
  isi jsonb not null,
  kunci jsonb not null,
  aktif boolean not null default true,
  unique (bagian, urut)
);

create table if not exists ujian.peserta (
  id uuid primary key default gen_random_uuid(),
  token uuid not null unique default gen_random_uuid(),
  gelombang text not null references ujian.gelombang (kode),
  nama text not null,
  hp text not null,
  hp_norm text not null,
  sekolah text not null,
  jurusan text not null default '',
  tahun_lulus int not null,
  kota text not null default '',
  setuju boolean not null,
  user_agent text,
  daftar_at timestamptz not null default now(),
  selesai_at timestamptz,
  klien_id uuid,
  constraint peserta_gelombang_hp_unik unique (gelombang, hp_norm)
);

-- Revision 2: the browser's own id (p_data.klien_id), so a lost registration answer can be retried.
-- Added here too for databases created before the column existed.
alter table ujian.peserta add column if not exists klien_id uuid;

create table if not exists ujian.sesi_bagian (
  peserta_id uuid not null references ujian.peserta (id) on delete cascade,
  bagian text not null references ujian.bagian (kode),
  mulai_at timestamptz not null,
  kirim_at timestamptz,
  telat_detik int,
  pindah_tab int not null default 0,
  primary key (peserta_id, bagian)
);

create table if not exists ujian.jawaban (
  peserta_id uuid not null references ujian.peserta (id) on delete cascade,
  soal_id text not null references ujian.soal (id),
  jawaban jsonb not null,
  poin numeric,
  maks numeric not null,
  primary key (peserta_id, soal_id)
);

-- Written only by the grader (service role / SQL editor), never through the API.
create table if not exists ujian.penilaian (
  peserta_id uuid primary key references ujian.peserta (id) on delete cascade,
  skor_tulis numeric check (skor_tulis between 0 and 4),
  alasan_tulis text,
  ringkasan text,
  kekuatan text,
  perhatian text,
  rekomendasi text check (rekomendasi in ('lanjut', 'pertimbangkan', 'tidak')),
  dinilai_at timestamptz not null default now(),
  dinilai_oleh text
);

alter table ujian.gelombang enable row level security;
alter table ujian.undangan enable row level security;
alter table ujian.kunjungan enable row level security;
alter table ujian.bagian enable row level security;
alter table ujian.soal enable row level security;
alter table ujian.peserta enable row level security;
alter table ujian.sesi_bagian enable row level security;
alter table ujian.jawaban enable row level security;
alter table ujian.penilaian enable row level security;

-- ---------------------------------------------------------------------------------------------------------
-- Drop everything that is recreated below (views first, then functions)
-- ---------------------------------------------------------------------------------------------------------

drop view if exists ujian.v_kunjungan;
drop view if exists ujian.v_belum_dinilai;
drop view if exists ujian.v_hasil;

drop function if exists public.ujian_info(text);
drop function if exists public.ujian_daftar(text, jsonb);
drop function if exists public.ujian_status(uuid);
drop function if exists public.ujian_mulai_bagian(uuid, text);
drop function if exists public.ujian_kirim_bagian(uuid, text, jsonb, int);
drop function if exists public.ujian_selesai(uuid);
drop function if exists public.ujian_catat(text, jsonb);
drop function if exists ujian.atur_ulang_peserta(text, text);
drop function if exists ujian._tuntas(uuid, timestamptz);
drop function if exists ujian._hp_norm(text);
drop function if exists ujian._bagian_peserta(uuid, timestamptz);
drop function if exists ujian._acak_opsi(uuid, text, jsonb);
drop function if exists ujian._teks(jsonb);

-- ---------------------------------------------------------------------------------------------------------
-- Internal helpers (schema ujian: not reachable through the API; execute revoked below)
-- ---------------------------------------------------------------------------------------------------------

-- Every section for one candidate at time p_now, in order, with its status:
-- 'belum' (not started), 'berjalan' (running), 'selesai' (sent, or its time plus the 1800 s grace has passed).
-- The 1800 s grace (Revision 4) lives only here; ujian_kirim_bagian relies on status 'berjalan'.
create function ujian._bagian_peserta(p_peserta uuid, p_now timestamptz)
returns table (kode text, urut int, judul text, petunjuk text, jenis text, jumlah int, detik int, status text,
               sisa_detik int)
language sql
stable
set search_path = ''
as $$
  select b.kode,
         b.urut,
         b.judul,
         b.petunjuk,
         b.jenis,
         (select count(*)::int from ujian.soal s where s.bagian = b.kode and s.aktif),
         b.detik,
         case
           when sb.mulai_at is null then 'belum'
           when sb.kirim_at is not null then 'selesai'
           when p_now > sb.mulai_at + make_interval(secs => b.detik + 1800) then 'selesai'
           else 'berjalan'
         end,
         case
           when sb.mulai_at is null then b.detik
           when sb.kirim_at is not null then 0
           when p_now > sb.mulai_at + make_interval(secs => b.detik + 1800) then 0
           else greatest(0, floor(extract(epoch from (sb.mulai_at + make_interval(secs => b.detik)) - p_now)))::int
         end
    from ujian.bagian b
    left join ujian.sesi_bagian sb on sb.peserta_id = p_peserta and sb.bagian = b.kode
   order by b.urut
$$;

-- Options as [{k: original index, t: text}] in an order that is shuffled per candidate and question and
-- stable across calls: sorted by md5(peserta_id || soal_id || ':' || k).
create function ujian._acak_opsi(p_peserta uuid, p_soal_id text, p_opsi jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(
           jsonb_agg(jsonb_build_object('k', o.i - 1, 't', o.t)
                     order by md5(p_peserta::text || p_soal_id || ':' || (o.i - 1)::text)),
           '[]'::jsonb)
    from jsonb_array_elements_text(case when jsonb_typeof(p_opsi) = 'array' then p_opsi else '[]'::jsonb end)
         with ordinality as o (t, i)
$$;

-- A JSON string value, trimmed of surrounding white space; null for anything that is not a JSON string.
create function ujian._teks(p_nilai jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(p_nilai) = 'string' then btrim(p_nilai #>> '{}', E' \t\r\n') end
$$;

-- The one phone rule (revision 2; the web app has a copy): digits only, then leading zeros removed, then one
-- leading 62, then leading zeros again. 0812.., 62812.., +62 0812.., +62 (0)812.. and 0062 812.. all give 812..
-- Used by registration, by the owner's recovery function and to bring stored rows up to date below.
create function ujian._hp_norm(p_hp text)
returns text
language sql
immutable
strict
set search_path = ''
as $$
  select ltrim(regexp_replace(ltrim(regexp_replace(p_hp, '[^0-9]', '', 'g'), '0'), '^62', ''), '0')
$$;

-- Revision 2: a candidate is complete ('tuntas') at p_now when selesai_at is set or every section is 'selesai'
-- in the sense of ujian._bagian_peserta (sent, or its time plus the grace has passed).
create function ujian._tuntas(p_peserta uuid, p_now timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from ujian.peserta p where p.id = p_peserta and p.selesai_at is not null)
         or not exists (select 1 from ujian._bagian_peserta(p_peserta, p_now) x where x.status <> 'selesai')
$$;

-- Rows stored under an earlier phone rule are brought up to date, earliest registration first. A row whose
-- new value is already held by another candidate of its batch keeps its stored value (a notice names it);
-- a row that is already right is never changed.
do $$
declare
  r record;
begin
  for r in
    select p.id, p.gelombang, ujian._hp_norm(p.hp) as baru
      from ujian.peserta p
     where p.hp_norm is distinct from ujian._hp_norm(p.hp)
     order by p.daftar_at, p.id
  loop
    begin
      update ujian.peserta p set hp_norm = r.baru where p.id = r.id;
    exception when unique_violation then
      raise notice 'ujian.peserta %: hp_norm left unchanged, its new value is already used in batch %',
        r.id, r.gelombang;
    end;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------
-- Views for the owner and the grader (security_invoker: the caller's own privileges apply)
-- ---------------------------------------------------------------------------------------------------------

-- One row per candidate. tuntas: complete (see ujian._tuntas). Per section: raw points (poin_*), maximum (maks_*) and weighted score (skor_*).
--   pg:       sum(poin) / number of active questions * bobot          (1 point each)
--   sikap:    sum(poin) / (3 * number of active questions) * bobot    (0..3 each)
--   pasangan: greatest(sum(poin), 0) / number of active questions * bobot  (+1 right, -1 wrong, 0 blank)
--   tulis:    penilaian.skor_tulis / 4 * bobot, null until graded
-- The maximum is taken from the section's active questions, so a section never sent scores 0 of its maximum.
-- total = sum of the weighted scores with an ungraded tulis counted as 0 (see tulis_dinilai); weighted scores
-- and the total are rounded to 2 decimals (the total from the unrounded parts).
-- Signals: total lateness (s), total tab switches, minutes used, sections sent.
create view ujian.v_hasil with (security_invoker = on) as
with dasar as (
  select p.id as peserta_id,
         b.kode,
         b.urut,
         b.jenis,
         b.bobot,
         count(s.id) as jumlah_soal,
         coalesce(sum(j.poin), 0) as jumlah_poin
    from ujian.peserta p
   cross join ujian.bagian b
    left join ujian.soal s on s.bagian = b.kode and s.aktif
    left join ujian.jawaban j on j.peserta_id = p.id and j.soal_id = s.id
   group by p.id, b.kode, b.urut, b.jenis, b.bobot
),
nilai as (
  select d.peserta_id,
         d.kode,
         d.urut,
         d.jenis,
         d.bobot,
         case when d.jenis = 'tulis' then pn.skor_tulis else d.jumlah_poin end as poin,
         case d.jenis when 'tulis' then 4 when 'sikap' then 3 * d.jumlah_soal else d.jumlah_soal end as maks,
         case
           when d.jenis = 'tulis' then pn.skor_tulis / 4 * d.bobot
           when d.jumlah_soal = 0 then null
           when d.jenis = 'pasangan' then greatest(d.jumlah_poin, 0) / d.jumlah_soal * d.bobot
           when d.jenis = 'sikap' then d.jumlah_poin / (3 * d.jumlah_soal) * d.bobot
           else d.jumlah_poin / d.jumlah_soal * d.bobot
         end as skor
    from dasar d
    left join ujian.penilaian pn on pn.peserta_id = d.peserta_id
),
sinyal as (
  select sb.peserta_id,
         sum(coalesce(sb.telat_detik, 0)) as telat_detik_total,
         sum(sb.pindah_tab) as pindah_tab_total,
         count(sb.kirim_at) as bagian_terkirim,
         round(sum(extract(epoch from
                 coalesce(sb.kirim_at, least(now(), sb.mulai_at + make_interval(secs => b.detik))) - sb.mulai_at
               )) / 60, 1) as menit_dipakai
    from ujian.sesi_bagian sb
    join ujian.bagian b on b.kode = sb.bagian
   group by sb.peserta_id
)
select p.id as peserta_id,
       p.gelombang,
       p.nama,
       p.hp,
       p.sekolah,
       p.jurusan,
       p.tahun_lulus,
       p.kota,
       p.daftar_at,
       p.selesai_at,
       ujian._tuntas(p.id, now()) as tuntas,
       max(n.poin) filter (where n.kode = 'numerik') as poin_numerik,
       max(n.maks) filter (where n.kode = 'numerik') as maks_numerik,
       round(max(n.skor) filter (where n.kode = 'numerik'), 2) as skor_numerik,
       max(n.poin) filter (where n.kode = 'penalaran') as poin_penalaran,
       max(n.maks) filter (where n.kode = 'penalaran') as maks_penalaran,
       round(max(n.skor) filter (where n.kode = 'penalaran'), 2) as skor_penalaran,
       max(n.poin) filter (where n.kode = 'teliti') as poin_teliti,
       max(n.maks) filter (where n.kode = 'teliti') as maks_teliti,
       round(max(n.skor) filter (where n.kode = 'teliti'), 2) as skor_teliti,
       max(n.poin) filter (where n.kode = 'arsip') as poin_arsip,
       max(n.maks) filter (where n.kode = 'arsip') as maks_arsip,
       round(max(n.skor) filter (where n.kode = 'arsip'), 2) as skor_arsip,
       max(n.poin) filter (where n.kode = 'sikap') as poin_sikap,
       max(n.maks) filter (where n.kode = 'sikap') as maks_sikap,
       round(max(n.skor) filter (where n.kode = 'sikap'), 2) as skor_sikap,
       max(n.poin) filter (where n.kode = 'tulis') as poin_tulis,
       max(n.maks) filter (where n.kode = 'tulis') as maks_tulis,
       round(max(n.skor) filter (where n.kode = 'tulis'), 2) as skor_tulis_bobot,
       round(coalesce(sum(coalesce(n.skor, 0)), 0), 2) as total,
       (pn.skor_tulis is not null) as tulis_dinilai,
       coalesce(si.telat_detik_total, 0) as telat_detik_total,
       coalesce(si.pindah_tab_total, 0) as pindah_tab_total,
       coalesce(si.menit_dipakai, 0) as menit_dipakai,
       coalesce(si.bagian_terkirim, 0) as bagian_terkirim,
       pn.skor_tulis,
       pn.alasan_tulis,
       pn.ringkasan,
       pn.kekuatan,
       pn.perhatian,
       pn.rekomendasi,
       pn.dinilai_at,
       pn.dinilai_oleh,
       coalesce(jsonb_agg(jsonb_build_object('bagian', n.kode, 'jenis', n.jenis, 'bobot', n.bobot,
                                             'poin', n.poin, 'maks', n.maks, 'skor', round(n.skor, 2))
                          order by n.urut) filter (where n.kode is not null), '[]'::jsonb) as rincian
  from ujian.peserta p
  left join nilai n on n.peserta_id = p.id
  left join ujian.penilaian pn on pn.peserta_id = p.id
  left join sinyal si on si.peserta_id = p.id
 group by p.id, pn.peserta_id, si.telat_detik_total, si.pindah_tab_total, si.menit_dipakai, si.bagian_terkirim;

-- Complete candidates (tuntas: selesai_at set, or every section selesai) without a penilaian row: one row per
-- active written question, with the question, its rubric and examples, and the candidate's text (empty when
-- never sent). The grader's work list.
create view ujian.v_belum_dinilai with (security_invoker = on) as
select p.id as peserta_id,
       p.gelombang,
       p.nama,
       p.selesai_at,
       s.id as soal_id,
       s.urut,
       s.isi ->> 'teks' as pertanyaan,
       s.kunci -> 'rubrik' as rubrik,
       s.kunci ->> 'contoh_baik' as contoh_baik,
       s.kunci ->> 'contoh_lemah' as contoh_lemah,
       coalesce(j.jawaban ->> 'teks', '') as jawaban_teks
  from ujian.peserta p
  join ujian.bagian b on b.jenis = 'tulis'
  join ujian.soal s on s.bagian = b.kode and s.aktif
  left join ujian.jawaban j on j.peserta_id = p.id and j.soal_id = s.id
 where ujian._tuntas(p.id, now())
   and not exists (select 1 from ujian.penilaian pn where pn.peserta_id = p.id);

-- Revision 7: the visits with what the owner knows about them: the invitation's name for a tagged link, and
-- the registration made later from the same browser (klien_id), if any.
create view ujian.v_kunjungan with (security_invoker = on) as
select k.id,
       k.gelombang,
       k.saat,
       k.kejadian,
       k.tanda,
       u.nama as nama_undangan,
       p.nama as nama_peserta,
       k.user_agent,
       k.layar,
       k.klien_id
  from ujian.kunjungan k
  left join ujian.undangan u on u.gelombang = k.gelombang and u.tanda = k.tanda and k.tanda <> ''
  -- one candidate at most (the first to register from that browser), so a visit is always one row
  left join lateral (
    select p1.nama
      from ujian.peserta p1
     where p1.gelombang = k.gelombang and p1.klien_id = k.klien_id
     order by p1.daftar_at, p1.id
     limit 1
  ) p on true;

-- ---------------------------------------------------------------------------------------------------------
-- API (schema public, reachable by the browser). Every answer is jsonb; refusals are {ok:false, kode}.
-- ---------------------------------------------------------------------------------------------------------

-- 1. Batch info and the list of sections for the rules screen.
create function public.ujian_info(p_kode text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_nama text;
begin
  select g.nama into v_nama
    from ujian.gelombang g
   where g.kode = upper(btrim(coalesce(p_kode, ''), E' \t\r\n'))
     and g.aktif;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'KODE_SALAH');
  end if;

  return jsonb_build_object(
    'ok', true,
    'gelombang', v_nama,
    'bagian', coalesce((
      select jsonb_agg(jsonb_build_object('kode', x.kode, 'urut', x.urut, 'judul', x.judul, 'petunjuk', x.petunjuk,
                                          'jenis', x.jenis, 'jumlah', x.jumlah, 'detik', x.detik) order by x.urut)
        from ujian._bagian_peserta(null, clock_timestamp()) x), '[]'::jsonb),
    'total_detik', coalesce((select sum(b.detik) from ujian.bagian b), 0));
end;
$$;

-- 2. Registration. Returns the secret token; never returns the token of an earlier registration, except to
--    the same browser (same p_data.klien_id) repeating it.
create function public.ujian_daftar(p_kode text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kode text;
  v_diundang boolean;
  v_d jsonb;
  v_nama text;
  v_hp text;
  v_hp_norm text;
  v_sekolah text;
  v_jurusan text;
  v_tahun_teks text;
  v_tahun int;
  v_kota text;
  v_ua text;
  v_klien_teks text;
  v_klien uuid;
  v_token uuid;
  v_tahun_ini int := extract(year from (clock_timestamp() at time zone 'Asia/Jakarta'))::int;
  v_constraint text;
begin
  select g.kode, g.hanya_diundang into v_kode, v_diundang
    from ujian.gelombang g
   where g.kode = upper(btrim(coalesce(p_kode, ''), E' \t\r\n'))
     and g.aktif;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'KODE_SALAH');
  end if;

  v_d := case when jsonb_typeof(p_data) = 'object' then p_data else '{}'::jsonb end;

  v_nama := ujian._teks(v_d -> 'nama');
  if v_nama is null or char_length(v_nama) not between 3 and 80 then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'nama');
  end if;

  -- Raw phone: digits and the usual separators only; normalised with ujian._hp_norm, then 9-13 digits.
  v_hp := ujian._teks(v_d -> 'hp');
  if v_hp is null or char_length(v_hp) > 20 or v_hp !~ '^[0-9+() .-]+$' then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'hp');
  end if;
  v_hp_norm := ujian._hp_norm(v_hp);
  if char_length(v_hp_norm) not between 9 and 13 then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'hp');
  end if;
  -- Revision 6: an invitation-only batch. Same refusal as an invalid number.
  if v_diundang and not exists (
    select 1 from ujian.undangan u where u.gelombang = v_kode and u.hp_norm = v_hp_norm
  ) then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'hp');
  end if;

  v_sekolah := ujian._teks(v_d -> 'sekolah');
  if v_sekolah is null or char_length(v_sekolah) not between 3 and 100 then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'sekolah');
  end if;

  -- jurusan and kota are optional (missing or null is stored as '').
  if coalesce(jsonb_typeof(v_d -> 'jurusan'), 'null') not in ('null', 'string') then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'jurusan');
  end if;
  v_jurusan := coalesce(ujian._teks(v_d -> 'jurusan'), '');
  if char_length(v_jurusan) > 60 then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'jurusan');
  end if;

  -- tahun_lulus: a JSON number or a string of 4 digits, 2015 .. current year (WIB) + 1.
  v_tahun_teks := case jsonb_typeof(v_d -> 'tahun_lulus')
                    when 'number' then v_d ->> 'tahun_lulus'
                    when 'string' then ujian._teks(v_d -> 'tahun_lulus')
                  end;
  if v_tahun_teks is null or v_tahun_teks !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'tahun_lulus');
  end if;
  v_tahun := v_tahun_teks::int;
  if v_tahun not between 2015 and v_tahun_ini + 1 then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'tahun_lulus');
  end if;

  if coalesce(jsonb_typeof(v_d -> 'kota'), 'null') not in ('null', 'string') then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'kota');
  end if;
  v_kota := coalesce(ujian._teks(v_d -> 'kota'), '');
  if char_length(v_kota) > 60 then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'kota');
  end if;

  if (v_d -> 'setuju') is distinct from 'true'::jsonb then
    return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'setuju');
  end if;

  -- klien_id (revision 2) is optional: missing or null is no id; otherwise a uuid in its usual 8-4-4-4-12 form.
  if coalesce(jsonb_typeof(v_d -> 'klien_id'), 'null') <> 'null' then
    v_klien_teks := ujian._teks(v_d -> 'klien_id');
    if v_klien_teks is null
       or v_klien_teks !~ '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$' then
      return jsonb_build_object('ok', false, 'kode', 'DATA_TIDAK_VALID', 'kolom', 'klien_id');
    end if;
    v_klien := v_klien_teks::uuid;
  end if;

  v_ua := left(ujian._teks(v_d -> 'user_agent'), 300);

  begin
    insert into ujian.peserta (gelombang, nama, hp, hp_norm, sekolah, jurusan, tahun_lulus, kota, setuju,
                               user_agent, daftar_at, klien_id)
    values (v_kode, v_nama, v_hp, v_hp_norm, v_sekolah, v_jurusan, v_tahun, v_kota, true,
            v_ua, clock_timestamp(), v_klien)
    returning token into v_token;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'peserta_gelombang_hp_unik' then
      -- The same browser repeating its registration (its answer was lost): the first token, nothing changed.
      -- A concurrent identical request lands here too once the first insert has committed (read committed:
      -- this statement sees that row). Anyone else: refused, never the old token.
      select p.token into v_token
        from ujian.peserta p
       where p.gelombang = v_kode and p.hp_norm = v_hp_norm and p.klien_id = v_klien;
      if found then
        return jsonb_build_object('ok', true, 'token', v_token);
      end if;
      return jsonb_build_object('ok', false, 'kode', 'SUDAH_TERDAFTAR');
    end if;
    raise;
  end;

  return jsonb_build_object('ok', true, 'token', v_token);
end;
$$;

-- 2b. Revision 7: the app reports that the link was opened, or that the candidate went on to the Excel test.
-- It always answers {ok:true}: it tells the caller nothing (not even whether the code or the tag exists), and
-- a report that does not fit, or cannot be stored, is dropped without an error. Bounds against flooding: a
-- repeat of the same report from the same browser within a minute is not stored; reports without an
-- invitation's tag share 2000 rows per batch; each invitation's tag has 200 rows of its own, so a flood of
-- untagged reports cannot stop the personal links from being logged.
create function public.ujian_catat(p_kode text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kode text;
  v_d jsonb;
  v_kejadian text;
  v_tanda text;
  v_klien_teks text;
  v_klien uuid;
  v_ua text;
  v_layar text;
  v_now timestamptz := clock_timestamp();
begin
  select g.kode into v_kode
    from ujian.gelombang g
   where g.kode = upper(btrim(coalesce(p_kode, ''), E' \t\r\n'))
     and g.aktif;
  if not found then
    return jsonb_build_object('ok', true);
  end if;

  v_d := case when jsonb_typeof(p_data) = 'object' then p_data else '{}'::jsonb end;

  v_kejadian := ujian._teks(v_d -> 'kejadian');
  if v_kejadian is null or v_kejadian not in ('buka', 'excel') then
    return jsonb_build_object('ok', true);
  end if;

  -- A tag counts only when an invitation of this batch carries it; any other is stored as no tag.
  v_tanda := lower(coalesce(ujian._teks(v_d -> 'tanda'), ''));
  if v_tanda !~ '^[a-z0-9]{4,12}$'
     or not exists (select 1 from ujian.undangan u where u.gelombang = v_kode and u.tanda = v_tanda) then
    v_tanda := '';
  end if;

  v_klien_teks := ujian._teks(v_d -> 'klien_id');
  if v_klien_teks ~ '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$' then
    v_klien := v_klien_teks::uuid;
  end if;

  v_ua := coalesce(left(ujian._teks(v_d -> 'user_agent'), 300), '');
  v_layar := coalesce(ujian._teks(v_d -> 'layar'), '');
  if v_layar !~ '^[0-9]{2,5}x[0-9]{2,5}(@[0-9]{1,2}(\.[0-9]{1,2})?)?$' then
    v_layar := '';
  end if;

  -- One at a time per batch, so two calls at once cannot both pass the bounds below.
  perform pg_advisory_xact_lock(hashtextextended('ujian.kunjungan:' || v_kode, 0));

  if (select count(*) from ujian.kunjungan k where k.gelombang = v_kode and k.tanda = v_tanda)
     >= (case when v_tanda = '' then 2000 else 200 end) then
    return jsonb_build_object('ok', true);
  end if;
  if exists (
    select 1 from ujian.kunjungan k
     where k.gelombang = v_kode and k.kejadian = v_kejadian and k.tanda = v_tanda
       and k.klien_id is not distinct from v_klien
       and k.user_agent = v_ua
       and k.saat > v_now - interval '60 seconds'
  ) then
    return jsonb_build_object('ok', true);
  end if;

  insert into ujian.kunjungan (gelombang, kejadian, tanda, saat, klien_id, user_agent, layar)
  values (v_kode, v_kejadian, v_tanda, v_now, v_klien, v_ua, v_layar);
  return jsonb_build_object('ok', true);
exception
  -- A report that cannot be stored (a read-only transaction, a check that refuses it) is dropped like any
  -- other: the answer stays the same, so it tells the caller nothing.
  when others then
    return jsonb_build_object('ok', true);
end;
$$;

-- 3. Where the candidate stands (used on every page load to resume).
create function public.ujian_status(p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_p ujian.peserta%rowtype;
begin
  select * into v_p from ujian.peserta p where p.token = p_token;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'TOKEN_SALAH');
  end if;

  return jsonb_build_object(
    'ok', true,
    'nama', v_p.nama,
    'selesai', v_p.selesai_at is not null,
    'bagian', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.urut)
        from ujian._bagian_peserta(v_p.id, clock_timestamp()) x), '[]'::jsonb));
end;
$$;

-- 4. Open a section (first call starts its clock; later calls return the same questions and remaining time).
create function public.ujian_mulai_bagian(p_token uuid, p_bagian text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_p ujian.peserta%rowtype;
  v_b ujian.bagian%rowtype;
  v_now timestamptz;
  v_status text;
  v_mulai timestamptz;
begin
  select * into v_p from ujian.peserta p where p.token = p_token for update;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'TOKEN_SALAH');
  end if;
  if v_p.selesai_at is not null then
    return jsonb_build_object('ok', false, 'kode', 'SUDAH_SELESAI');
  end if;

  select * into v_b from ujian.bagian b where b.kode = p_bagian;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;

  v_now := clock_timestamp();
  if exists (select 1 from ujian._bagian_peserta(v_p.id, v_now) x
              where x.urut < v_b.urut and x.status <> 'selesai') then
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;

  select x.status into v_status from ujian._bagian_peserta(v_p.id, v_now) x where x.kode = v_b.kode;
  if v_status = 'selesai' then
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;
  if v_status = 'belum' then
    insert into ujian.sesi_bagian (peserta_id, bagian, mulai_at) values (v_p.id, v_b.kode, v_now);
  end if;

  select sb.mulai_at into v_mulai
    from ujian.sesi_bagian sb
   where sb.peserta_id = v_p.id and sb.bagian = v_b.kode;

  return jsonb_build_object(
    'ok', true,
    'bagian', jsonb_build_object('kode', v_b.kode, 'judul', v_b.judul, 'petunjuk', v_b.petunjuk,
                                 'jenis', v_b.jenis, 'detik', v_b.detik),
    'sisa_detik', greatest(0, floor(extract(epoch from (v_mulai + make_interval(secs => v_b.detik)) - v_now)))::int,
    'soal', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', s.id,
               'isi', case when v_b.jenis in ('pg', 'sikap')
                           then s.isi || jsonb_build_object('opsi', ujian._acak_opsi(v_p.id, s.id, s.isi -> 'opsi'))
                           else s.isi
                      end) order by s.urut)
        from ujian.soal s
       where s.bagian = v_b.kode and s.aktif), '[]'::jsonb));
end;
$$;

-- 5. Send the answers of the running section. Idempotent for a section already sent.
create function public.ujian_kirim_bagian(p_token uuid, p_bagian text, p_jawaban jsonb, p_pindah_tab int)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_p ujian.peserta%rowtype;
  v_b ujian.bagian%rowtype;
  v_sb ujian.sesi_bagian%rowtype;
  v_now timestamptz;
  v_berikut text;
  v_j jsonb;
begin
  select * into v_p from ujian.peserta p where p.token = p_token for update;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'TOKEN_SALAH');
  end if;

  select * into v_b from ujian.bagian b where b.kode = p_bagian;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;
  select b.kode into v_berikut from ujian.bagian b where b.urut > v_b.urut order by b.urut limit 1;

  select * into v_sb from ujian.sesi_bagian sb where sb.peserta_id = v_p.id and sb.bagian = v_b.kode;
  if found and v_sb.kirim_at is not null then
    -- Already sent (a retry after a lost answer): change nothing.
    return jsonb_build_object('ok', true, 'berikut', v_berikut);
  end if;
  if v_p.selesai_at is not null then
    return jsonb_build_object('ok', false, 'kode', 'SUDAH_SELESAI');
  end if;
  if v_sb.peserta_id is null then
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;

  v_now := clock_timestamp();
  if (select x.status from ujian._bagian_peserta(v_p.id, v_now) x where x.kode = v_b.kode) <> 'berjalan' then
    -- More than 1800 s (30 minutes) late: refused, the section counts as blank.
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;

  v_j := case when jsonb_typeof(p_jawaban) = 'object' then p_jawaban else '{}'::jsonb end;

  -- One row per active question; missing or malformed entries are stored as blank; unknown ids are ignored.
  insert into ujian.jawaban (peserta_id, soal_id, jawaban, poin, maks)
  select v_p.id,
         s.id,
         case v_b.jenis
           when 'tulis' then jsonb_build_object('teks', t.teks)
           when 'pasangan' then jsonb_build_object('sama', t.sama)
           else jsonb_build_object('pilih', t.pilih)
         end,
         case v_b.jenis
           when 'pg' then case when t.pilih is not null and t.pilih = (s.kunci ->> 'kunci')::int then 1 else 0 end
           when 'sikap' then coalesce((s.kunci -> 'skor' ->> t.pilih)::numeric, 0)
           when 'pasangan' then case when t.sama is null then 0
                                     when t.sama = (s.kunci ->> 'sama')::boolean then 1
                                     else -1 end
         end,
         case v_b.jenis when 'sikap' then 3 when 'tulis' then 4 else 1 end
    from ujian.soal s
   cross join lateral (select v_j -> s.id as e) m
   cross join lateral (
     select case when jsonb_typeof(m.e -> 'pilih') = 'number'
                  and (m.e ->> 'pilih') ~ '^[0-9]{1,2}$'
                  and jsonb_typeof(s.isi -> 'opsi') = 'array'
                  and (m.e ->> 'pilih')::int < jsonb_array_length(s.isi -> 'opsi')
                 then (m.e ->> 'pilih')::int end as pilih,
            case when jsonb_typeof(m.e -> 'sama') = 'boolean' then (m.e ->> 'sama')::boolean end as sama,
            coalesce(left(ujian._teks(m.e -> 'teks'), 2000), '') as teks
   ) t
   where s.bagian = v_b.kode and s.aktif;

  update ujian.sesi_bagian sb
     set kirim_at = v_now,
         telat_detik = greatest(0, floor(extract(epoch from v_now - (sb.mulai_at + make_interval(secs => v_b.detik)))))::int,
         pindah_tab = greatest(0, least(coalesce(p_pindah_tab, 0), 1000))
   where sb.peserta_id = v_p.id and sb.bagian = v_b.kode;

  return jsonb_build_object('ok', true, 'berikut', v_berikut);
end;
$$;

-- 6. Close the test (idempotent). Allowed once every section is 'selesai'.
create function public.ujian_selesai(p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_p ujian.peserta%rowtype;
  v_now timestamptz;
begin
  select * into v_p from ujian.peserta p where p.token = p_token for update;
  if not found then
    return jsonb_build_object('ok', false, 'kode', 'TOKEN_SALAH');
  end if;
  if v_p.selesai_at is not null then
    return jsonb_build_object('ok', true);
  end if;

  v_now := clock_timestamp();
  if exists (select 1 from ujian._bagian_peserta(v_p.id, v_now) x where x.status <> 'selesai') then
    return jsonb_build_object('ok', false, 'kode', 'BAGIAN_SALAH');
  end if;

  update ujian.peserta p set selesai_at = v_now where p.id = v_p.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------
-- Owner tools (schema ujian: service_role and the SQL editor only, never the API)
-- ---------------------------------------------------------------------------------------------------------

-- Revision 2, recovery: removes the candidate of batch p_gelombang (case and spaces ignored) with phone p_hp
-- (any spelling: normalised with ujian._hp_norm) and all their rows (sessions, answers and grading go by
-- on delete cascade), so the person can register again. Revision 3: a row is matched by its stored hp_norm
-- OR by its raw hp normalised with today's rule, so a row left under an older rule (see the update above)
-- goes too. A p_hp that normalises to nothing removes nobody. Returns the number of candidates removed
-- (0, 1 or more).
-- Security invoker: the caller needs delete on ujian.peserta (service_role has it; see the privileges).
create function ujian.atur_ulang_peserta(p_gelombang text, p_hp text)
returns int
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_jumlah int;
begin
  -- A phone that normalises to nothing matches nobody (a row with an odd raw hp would otherwise match it).
  if coalesce(ujian._hp_norm(p_hp), '') = '' then
    return 0;
  end if;
  delete from ujian.peserta p
   where p.gelombang = upper(btrim(coalesce(p_gelombang, ''), E' \t\r\n'))
     and (p.hp_norm = ujian._hp_norm(p_hp) or ujian._hp_norm(p.hp) = ujian._hp_norm(p_hp));
  get diagnostics v_jumlah = row_count;
  return v_jumlah;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------
-- Privileges (reset on every run)
-- ---------------------------------------------------------------------------------------------------------

revoke all on schema ujian from public, anon, authenticated;
revoke all on all tables in schema ujian from public, anon, authenticated;
revoke all on all functions in schema ujian from public, anon, authenticated;

revoke all on function public.ujian_info(text) from public, anon, authenticated;
revoke all on function public.ujian_daftar(text, jsonb) from public, anon, authenticated;
revoke all on function public.ujian_status(uuid) from public, anon, authenticated;
revoke all on function public.ujian_mulai_bagian(uuid, text) from public, anon, authenticated;
revoke all on function public.ujian_kirim_bagian(uuid, text, jsonb, int) from public, anon, authenticated;
revoke all on function public.ujian_selesai(uuid) from public, anon, authenticated;
revoke all on function public.ujian_catat(text, jsonb) from public, anon, authenticated;

grant execute on function public.ujian_info(text) to anon, authenticated;
grant execute on function public.ujian_daftar(text, jsonb) to anon, authenticated;
grant execute on function public.ujian_status(uuid) to anon, authenticated;
grant execute on function public.ujian_mulai_bagian(uuid, text) to anon, authenticated;
grant execute on function public.ujian_kirim_bagian(uuid, text, jsonb, int) to anon, authenticated;
grant execute on function public.ujian_selesai(uuid) to anon, authenticated;
grant execute on function public.ujian_catat(text, jsonb) to anon, authenticated;

-- The grader (service role) reads everything and writes only the penilaian table; it may also remove a
-- candidate through ujian.atur_ulang_peserta (security invoker, so it needs delete on peserta; the rows of
-- the other tables go by on delete cascade). The views call the helpers with the caller's rights.
grant usage on schema ujian to service_role;
grant select on all tables in schema ujian to service_role;
grant insert, update, delete on ujian.penilaian to service_role;
grant delete on ujian.peserta to service_role;
grant execute on function ujian._bagian_peserta(uuid, timestamptz) to service_role;
grant execute on function ujian._tuntas(uuid, timestamptz) to service_role;
grant execute on function ujian._hp_norm(text) to service_role;
grant execute on function ujian.atur_ulang_peserta(text, text) to service_role;

-- Revision 2: functions created later in public stay closed until granted on purpose. The per-schema revoke
-- undoes Supabase's per-schema default grant to anon and authenticated. PostgreSQL also grants execute to
-- PUBLIC by a global default that a per-schema revoke cannot undo, so that one is revoked globally (for
-- functions created later by the role running this file, in any schema). Every function in this file is
-- granted explicitly above.
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges revoke execute on functions from public;
