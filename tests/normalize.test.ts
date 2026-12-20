import { describe, expect, it } from "vitest";
import { baseTitle, normalizeTitle, rawItemId } from "../src/worker/pipeline/normalize";

describe("normalizeTitle", () => {
  it("lowercases and strips accents, punctuation and a leading article", () => {
    expect(normalizeTitle("The Lord of the Rings!")).toBe("lord of the rings");
    expect(normalizeTitle("Amélie")).toBe("amelie");
    expect(normalizeTitle("Pride & Prejudice")).toBe("pride and prejudice");
  });
  it("keeps the subtitle", () => {
    expect(normalizeTitle("Dune: Part Two")).not.toBe(normalizeTitle("Dune"));
  });
});

describe("baseTitle", () => {
  it("drops the subtitle", () => {
    expect(baseTitle("Dune: Part Two")).toBe("dune");
  });
});

describe("rawItemId", () => {
  it("is stable across case and punctuation", async () => {
    expect(await rawItemId("book", "The Hobbit")).toBe(await rawItemId("book", "the hobbit!"));
  });
  it("differs by type", async () => {
    expect(await rawItemId("book", "Dune")).not.toBe(await rawItemId("movie", "Dune"));
  });
  it("has the raw: prefix", async () => {
    expect(await rawItemId("tv", "Severance")).toMatch(/^raw:[0-9a-f]{16}$/);
  });
});
