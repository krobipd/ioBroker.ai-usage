import { HostPause, PAUSE_MAX_MS, PAUSE_START_MS } from "./host-pause";

const URL_A = "https://one.example/usage";
const URL_A2 = "https://one.example/other";
const URL_B = "https://two.example/usage";
const MIN = 60_000;

describe("HostPause", () => {
  test("a throttle holds the whole host and no other one", () => {
    const pause = new HostPause();
    pause.refused(URL_A, 0, 100);
    expect(pause.remaining(URL_A2, 1000)).toBeGreaterThan(0);
    expect(pause.remaining(URL_B, 1000)).toBe(0);
  });

  test("a wait the provider named is kept to the end, counted from its answer", () => {
    const pause = new HostPause();
    pause.refused(URL_A, 0, 5000, 60 * MIN);
    expect(pause.remaining(URL_A, 5000 + 60 * MIN - 1)).toBe(1);
    expect(pause.remaining(URL_A, 5000 + 60 * MIN)).toBe(0);
  });

  test("a short named wait is not stretched to our own pause", () => {
    const pause = new HostPause();
    pause.refused(URL_A, 0, 100, 2 * MIN);
    expect(pause.remaining(URL_A, 100 + 2 * MIN)).toBe(0);
  });

  test("without a named wait the host is free when the round's own backoff ends", () => {
    // The request goes out a moment after its round started — 2 s here, for a token
    // refresh. The tick at round start + 10 min must find the host free.
    const pause = new HostPause();
    pause.refused(URL_A, 2000, 2500);
    expect(pause.remaining(URL_A, PAUSE_START_MS)).toBe(0);
    expect(pause.remaining(URL_A, PAUSE_START_MS - MIN)).toBeGreaterThan(0);
  });

  test("the pause doubles up to an hour and starts over after an answer", () => {
    const pause = new HostPause();
    let now = 0;
    const steps: number[] = [];
    for (let i = 0; i < 5; i++) {
      pause.refused(URL_A, now, now + 1);
      steps.push(Math.round(pause.remaining(URL_A, now) / MIN));
      now += PAUSE_MAX_MS;
    }
    expect(steps).toEqual([10, 20, 40, 60, 60]);
    pause.answered(URL_A, now);
    pause.refused(URL_A, now, now + 1);
    expect(Math.round(pause.remaining(URL_A, now) / MIN)).toBe(10);
  });

  test("two refusals of requests in flight together are one throttle", () => {
    const pause = new HostPause();
    pause.refused(URL_A, 0, 100);
    pause.refused(URL_A2, 50, 200);
    expect(pause.remaining(URL_A, 0)).toBeLessThanOrEqual(PAUSE_START_MS);
    // …but the longer named wait still wins.
    pause.refused(URL_A2, 60, 300, 30 * MIN);
    expect(pause.remaining(URL_A, 300)).toBe(30 * MIN);
  });

  test("an answer to a request sent before the throttle does not lift it", () => {
    const pause = new HostPause();
    pause.refused(URL_A, 0, 100);
    pause.answered(URL_A2, 50);
    expect(pause.remaining(URL_A, 1000)).toBeGreaterThan(0);
  });
});
