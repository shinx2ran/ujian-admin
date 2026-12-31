// Talks to Supabase's REST interface (PostgREST) directly: POST {url}/rest/v1/rpc/<fn> with the named
// arguments as the JSON body. No supabase-js and no third-party script, so the app runs from any static host.
import config from "./config.js";

/**
 * No answer, or a temporary server error: the call may be repeated (every call is idempotent; ujian_daftar is
 * when it carries the browser's klien_id).
 */
export class GalatJaringan extends Error {}

/** A definite error answer from the API layer (HTTP 4xx): repeating it will not help. */
export class GalatApi extends Error {
  constructor(status, body) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

const BATAS_MS = 15000;
const JEDA_AWAL_MS = 1000;
const JEDA_MAKS_MS = 10000;

export function sudahDiatur() {
  return (
    !!config &&
    typeof config.url === "string" &&
    typeof config.kunci === "string" &&
    /^https?:\/\//.test(config.url) &&
    !/GANTI/.test(config.url + config.kunci)
  );
}

/** One call (opsi.keepalive: let it finish after the page is left). Returns the function's jsonb answer ({ok, ...}); throws GalatJaringan or GalatApi. */
export async function panggil(fn, args, opsi = {}) {
  const ctl = new AbortController();
  const waktuHabis = setTimeout(() => ctl.abort(), BATAS_MS);
  try {
    let res;
    try {
      res = await fetch(`${config.url.replace(/\/+$/, "")}/rest/v1/rpc/${fn}`, {
        method: "POST",
        headers: {
          apikey: config.kunci,
          Authorization: `Bearer ${config.kunci}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
        cache: "no-store",
        // keepalive: the call may outlive the page (a report sent while the candidate leaves for another page)
        keepalive: opsi.keepalive === true,
        signal: ctl.signal,
      });
    } catch (e) {
      throw new GalatJaringan(String(e?.message || e));
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) throw new GalatJaringan(`HTTP ${res.status}`);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new GalatJaringan("jawaban tidak terbaca");
    }
    if (!res.ok || !body || typeof body !== "object") throw new GalatApi(res.status, body);
    return body;
  } finally {
    clearTimeout(waktuHabis);
  }
}

/**
 * Waits ms, or less when the browser reports that the connection is back (the `online` event, Revision 4).
 * Resolves to true when the `online` event ended the pause.
 */
function tidur(ms) {
  return new Promise((r) => {
    const selesai = (tersambung) => {
      clearTimeout(t);
      globalThis.removeEventListener?.("online", saatOnline);
      r(tersambung);
    };
    const saatOnline = () => selesai(true);
    const t = setTimeout(() => selesai(false), ms);
    globalThis.addEventListener?.("online", saatOnline);
  });
}

/**
 * Repeats an idempotent call on network errors with a growing pause (1 s, 2 s, 4 s, ... up to 10 s), without
 * a limit: the server decides when it is too late. The browser's `online` event ends a pause at once and
 * starts the pauses again from 1 s. saatMenunggu() runs before each pause. When masihPerlu() is given and
 * returns false (checked before and after each pause), the call is given up and null returned.
 */
export async function panggilUlang(fn, args, { saatMenunggu, masihPerlu } = {}) {
  let jeda = JEDA_AWAL_MS;
  for (;;) {
    try {
      return await panggil(fn, args);
    } catch (e) {
      if (!(e instanceof GalatJaringan)) throw e;
      if (masihPerlu && !masihPerlu()) return null;
      saatMenunggu?.();
      const tersambung = await tidur(jeda);
      if (masihPerlu && !masihPerlu()) return null;
      jeda = tersambung ? JEDA_AWAL_MS : Math.min(jeda * 2, JEDA_MAKS_MS);
    }
  }
}
