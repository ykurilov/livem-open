import { describe, expect, it } from "vitest";
import { decodePathSegment } from "./path-segment";

describe("decodePathSegment", () => {
  it("раскодирует %-запись", () => {
    expect(decodePathSegment("a%20b")).toBe("a b");
    expect(decodePathSegment("plain")).toBe("plain");
  });

  it("битый % — null, а не исключение", () => {
    expect(decodePathSegment("%E0%A4%A")).toBeNull();
    expect(decodePathSegment("%")).toBeNull();
  });
});
