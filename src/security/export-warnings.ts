/**
 * Export preflight categories (TS-9, TS-AC-7; LLD Operations 12.1). `ctxd export` checks each entry
 * as rendered from storage, before it redacts the text in place, and prints a warning per category,
 * so the owner can review before sharing.
 * Personal-data markers (email, phone) wait for the owner's answer to TQ-3 and are not checked yet.
 */
import { homedir } from "node:os";
import { detectSecrets, stripInvisible } from "./redact.js";

export type ExportWarningCategory = "possible secret" | "private path";

/** The order categories are printed in. */
export const EXPORT_WARNING_CATEGORIES: readonly ExportWarningCategory[] = ["possible secret", "private path"];

/**
 * A path inside a user's home directory: this machine's own home, or any `/Users/<name>`,
 * `/home/<name>` or `<drive>:\Users\<name>` path, since those name an account. A match right after a
 * word character is a URL path (`example.com/home/docs`), not a home directory. The shared folders
 * `/Users/Shared`, `C:\Users\Public` and `C:\Users\Default` name no one and are not flagged.
 */
const HOME_PATH = /(?<![\w.-])(?:\/Users\/(?!Shared(?![\w.-]))|\/home\/|[A-Za-z]:\\Users\\(?!(?:Public|Default)(?![\w.-])))[\w.-]+/;

/** Whether `text` holds a home-directory path. `home` is this machine's home directory. */
export function hasHomePath(text: string, home: string = homedir()): boolean {
  if (HOME_PATH.test(text)) return true;
  return home.length > 1 && text.includes(home);
}

/**
 * The warning categories that apply to `text`, in print order. Empty means clean. Invisible
 * characters are stripped first, so they cannot split a secret, but `<private>` blocks are kept:
 * the export removes them, yet a secret or path stored inside one is still worth the owner's notice.
 */
export function exportWarningCategories(text: string, home: string = homedir()): ExportWarningCategory[] {
  const clean = stripInvisible(text).normalize("NFC");
  const found: ExportWarningCategory[] = [];
  if (detectSecrets(clean).length > 0) found.push("possible secret");
  if (hasHomePath(clean, home)) found.push("private path");
  return found;
}
