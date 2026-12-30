import { basename } from "node:path";
import { maskSecrets } from "../mask.js";

// Masking for recall (ahood ADR 0015, ahood#2133). The rules for text are the shared ones in ../mask.ts; what is added here is
// the order (mask first, cut afterwards) and the files whose very names and hashes are not kept.

export { maskSecrets, REMOVED } from "../mask.js";

/** `text` masked and then cut to `max` characters, so that no half of a secret is left at the end. */
export function maskAndCut(text: string, max: number): string {
  return cut(maskSecrets(text), max);
}

/** The first `max` characters, without half of a two-unit character at the end. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, /[\ud800-\udbff]/.test(text[max - 1]) ? max - 1 : max);
}

const SECRET_FILE = /^\.env|^\.netrc$|^\.pgpass$|^\.npmrc$|^\.pypirc$|^\.htpasswd$|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$|^id_|credential|secret/i;

/** Whether a file is likely to hold a secret: neither its name nor its hash is kept. */
export function isSecretFile(path: string): boolean {
  return SECRET_FILE.test(basename(path.replaceAll("\\", "/")));
}
