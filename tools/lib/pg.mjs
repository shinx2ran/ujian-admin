// Loads the `pg` driver without adding a dependency to this project: first the normal resolution
// (node_modules here or above), then the folder named by UJIAN_NODE_MODULES_DARI (a package.json or folder
// whose node_modules has pg), then the sibling POS checkout used on the development machine.
import { createRequire } from "node:module";
import path from "node:path";

const CADANGAN = ["/home/user/POS-INDO-HPL/package.json"];

export async function muatPg() {
  try {
    return (await import("pg")).default;
  } catch {
    // fall through to the other locations
  }
  const tempat = [process.env.UJIAN_NODE_MODULES_DARI, ...CADANGAN].filter(Boolean);
  for (const t of tempat) {
    const dasar = t.endsWith(".json") ? t : path.join(t, "package.json");
    try {
      return createRequire(dasar)("pg");
    } catch {
      // try the next one
    }
  }
  throw new Error("Paket 'pg' tidak ditemukan: jalankan npm install pg, atau atur UJIAN_NODE_MODULES_DARI.");
}

export const URL_BAWAAN = "postgresql://postgres@127.0.0.1:54329/ujian_uji?sslmode=disable";

export function urlPg() {
  return process.env.UJIAN_PG_URL || URL_BAWAAN;
}
