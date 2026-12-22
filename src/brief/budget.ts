import type { BriefSection } from "./assemble.js";

/**
 * A brief's total character budget (SPEC 11.1), shared by the context_brief tool call (BS-AC-1)
 * and the SessionStart hook cap (BS-AC-5). The counted text is the non-empty notices joined with
 * spaces, then each body section, separated by blank lines; section headings and "(more: ...)"
 * hints are part of the section text. The header (scope, as_of, node, sync, session) is metadata,
 * not body text, so it never counts.
 */

/** SPEC 11.1 priorities 1 to 3 (header, notices, open signals) are never dropped. */
export const LAST_PROTECTED_PRIORITY = 3;
const CUT_MARKER = "\n…";

export function composeBriefText(notices: readonly string[], sections: readonly BriefSection[]): string {
  return [notices.join(" "), ...sections.map((s) => s.text)].filter((s) => s.length > 0).join("\n\n");
}

/** Drop whole sections from the lowest priority upward until the composed text fits `maxChars`; protected sections stay even when they alone are over. */
export function dropSectionsToFit(notices: readonly string[], sections: readonly BriefSection[], maxChars: number): BriefSection[] {
  const kept = [...sections];
  while (composeBriefText(notices, kept).length > maxChars) {
    const droppable = kept.filter((s) => s.priority > LAST_PROTECTED_PRIORITY);
    if (droppable.length === 0) break;
    const lowest = droppable.reduce((a, b) => (b.priority >= a.priority ? b : a));
    kept.splice(kept.indexOf(lowest), 1);
  }
  return kept;
}

/** Cut text to `maxChars`, marker included, so the result never exceeds it. Only reached when protected content alone is over the budget. */
export function cutToFit(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return maxChars > CUT_MARKER.length ? `${text.slice(0, maxChars - CUT_MARKER.length)}${CUT_MARKER}` : text.slice(0, Math.max(0, maxChars));
}
