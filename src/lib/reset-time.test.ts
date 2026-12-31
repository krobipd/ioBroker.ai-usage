import { windowNotRunning } from "./reset-time";

const NOW = Date.UTC(2026, 11, 31, 13);
const HOUR = 3_600_000;

describe("windowNotRunning", () => {
  test("unused and one whole window away: it has not begun", () => {
    expect(windowNotRunning(0, NOW + 720 * HOUR, NOW, 720 * HOUR)).toBe(true);
    expect(windowNotRunning(0, NOW + 720 * HOUR - 1000, NOW, 720 * HOUR)).toBe(true);
  });

  test("a running window keeps its reset, also at 0 %", () => {
    expect(windowNotRunning(0, NOW + 4 * HOUR, NOW, 5 * HOUR)).toBe(false);
    expect(windowNotRunning(1, NOW + 5 * HOUR, NOW, 5 * HOUR)).toBe(false);
  });

  test("without a length the two usual ones count", () => {
    expect(windowNotRunning(0, NOW + 5 * HOUR, NOW)).toBe(true);
    expect(windowNotRunning(0, NOW + 168 * HOUR, NOW)).toBe(true);
    expect(windowNotRunning(0, NOW + 24 * HOUR, NOW)).toBe(false);
  });

  test("1970 is no reset at any percentage", () => {
    expect(windowNotRunning(0, 0, NOW)).toBe(true);
    expect(windowNotRunning(40, 0, NOW)).toBe(true);
  });
});
