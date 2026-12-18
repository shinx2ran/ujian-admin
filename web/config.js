// The Supabase project the app talks to. The publishable ("anon") key is public by design: the database
// only exposes the six ujian_* functions to it (see docs/KONTRAK.md). Never put the service role key here.
// After changing this file, raise VERSI in sw.js so phones pick up the new file.
// tools/server-lokal.mjs serves its own /config.js (pointing at itself), so tests never use this file.
export default {
  url: "https://GANTI-DENGAN-PROJECT.supabase.co",
  kunci: "GANTI-DENGAN-KUNCI-PUBLISHABLE",
};
