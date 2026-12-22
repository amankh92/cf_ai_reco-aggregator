import { describe, expect, it } from "vitest";
import { formatAdded } from "../src/web/VideoList";

describe("formatAdded", () => {
  const now = new Date(2026, 11, 22, 18, 41).getTime();
  it("says Today and Yesterday for recent runs", () => {
    expect(formatAdded(new Date(2026, 11, 22, 9, 5).getTime(), now)).toMatch(/^Today, /);
    expect(formatAdded(new Date(2026, 11, 21, 23, 59).getTime(), now)).toMatch(/^Yesterday, /);
  });
  it("shows the date for older runs", () => {
    const text = formatAdded(new Date(2026, 10, 3, 8, 0).getTime(), now);
    expect(text).not.toMatch(/Today|Yesterday/);
    expect(text).toMatch(/2026/);
  });
});
