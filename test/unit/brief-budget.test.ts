import { describe, expect, it } from "vitest";
import { composeBriefText, cutToFit, dropSectionsToFit } from "../../src/brief/budget.js";
import { fitSessionStartBrief } from "../../src/hooks/readMoments.js";
import type { BriefSection } from "../../src/brief/assemble.js";

const section = (priority: number, text: string): BriefSection => ({ priority, text, entryIds: [] });

// The shared total-budget rules behind BS-AC-1 (context_brief) and BS-AC-5 (SessionStart), SPEC 11.1.
describe("brief budget helpers (BS-AC-1, BS-AC-5, SPEC 11.1)", () => {
  const notices = ["N1.", "N2."];
  const sections = [section(3, "S3"), section(4, "S4444"), section(9, "S9"), section(6, "S666")];

  it("counts notices joined by spaces, then sections, separated by blank lines", () => {
    expect(composeBriefText(notices, sections)).toBe("N1. N2.\n\nS3\n\nS4444\n\nS9\n\nS666");
    expect(composeBriefText([], [section(4, "A")])).toBe("A");
  });

  it("keeps everything at exactly the budget and drops the lowest priority one character under it", () => {
    const exact = composeBriefText(notices, sections).length;
    expect(dropSectionsToFit(notices, sections, exact)).toEqual(sections);
    expect(dropSectionsToFit(notices, sections, exact - 1).map((s) => s.priority)).toEqual([3, 4, 6]);
  });

  it("drops whole sections by descending priority and never drops priority 3 or below", () => {
    expect(dropSectionsToFit(notices, sections, composeBriefText(notices, [sections[0]]).length).map((s) => s.priority)).toEqual([3]);
    expect(dropSectionsToFit(notices, sections, 0).map((s) => s.priority)).toEqual([3]);
  });

  it("cuts only over-budget text, marker included, never past the budget", () => {
    expect(cutToFit("abc", 3)).toBe("abc");
    expect(cutToFit("abcdef", 4)).toBe("ab\n…");
    expect(cutToFit("abcdef", 1)).toBe("a");
  });

  it("fitSessionStartBrief composes the shared helpers (parity)", () => {
    for (const max of [0, 5, 12, 20, 40, 1000]) {
      const kept = dropSectionsToFit(notices, sections, max);
      expect(fitSessionStartBrief(notices, sections, max)).toEqual({ text: cutToFit(composeBriefText(notices, kept), max), kept });
    }
  });
});
