import { formatCompactCount, formatElapsedClock } from "./Util";

describe("ui/dashboard/Util", () => {
  it("formats elapsed clock into HH:MM:SS format", () => {
    expect(formatElapsedClock(0)).toBe("00:00:00");
    expect(formatElapsedClock(-5)).toBe("00:00:00");
    expect(formatElapsedClock(45)).toBe("00:00:45");
    expect(formatElapsedClock(125)).toBe("00:02:05");
    expect(formatElapsedClock(3665)).toBe("01:01:05");
    expect(formatElapsedClock(NaN)).toBe("00:00:00");
  });

  it("formats compact counts with k and M suffixes", () => {
    expect(formatCompactCount(1000)).toBe("1k");
    expect(formatCompactCount(100000)).toBe("100k");
    expect(formatCompactCount(1000000)).toBe("1M");
    expect(formatCompactCount(5000000)).toBe("5M");
    expect(formatCompactCount(1234)).toBe("1,234");
    expect(formatCompactCount(42)).toBe("42");
  });
});
