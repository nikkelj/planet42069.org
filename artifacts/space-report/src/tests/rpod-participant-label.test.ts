import { describe, it, expect } from "vitest";
import { participantLabel } from "@/lib/rpod-participant-label";

describe("participantLabel", () => {
  it("formats NAME (NORAD) when a catalog name is present", () => {
    expect(participantLabel({ name: "KOSMOS 2612", norad: 68762 })).toBe("KOSMOS 2612 (68762)");
  });

  it("falls back to the NORAD alone when the name is missing", () => {
    expect(participantLabel({ name: null, norad: 68762 })).toBe("68762");
    expect(participantLabel({ name: undefined, norad: 68762 })).toBe("68762");
    expect(participantLabel({ norad: 68762 })).toBe("68762");
  });

  it("treats a blank name as missing", () => {
    expect(participantLabel({ name: "", norad: 68762 })).toBe("68762");
    expect(participantLabel({ name: "   ", norad: 68762 })).toBe("68762");
  });
});
