import { FetchError, type TokenSet, type TokenStore } from "../provider";
import { sanitizeId } from "../pure-helpers";
import { pollDeviceCode, startDeviceCode, type DeviceCodeStart } from "./chatgpt-auth";
import { chatgptSubProvider, parseChatgptResetCredits, parseChatgptUsage } from "./chatgpt-sub";

/**
 * A token store backed by memory.
 *
 * @param initial the stored tokens, or null
 * @returns the store plus what was saved
 */
function memoryStore(initial: TokenSet | null): TokenStore & { saved: TokenSet[] } {
  const store = {
    saved: [] as TokenSet[],
    current: initial,
    load: () => Promise.resolve(store.current),
    save: (tokens: TokenSet) => {
      store.current = tokens;
      store.saved.push(tokens);
      return Promise.resolve();
    },
    // Mirrors the real store: the compare-and-swap comes FIRST, so a sign-out that
    // landed during the refresh is not undone by the write that follows it.
    replace: (previous: TokenSet, next: TokenSet) => {
      if (store.current !== previous) {
        return Promise.resolve();
      }
      store.current = next;
      store.saved.push(next);
      return Promise.resolve();
    },
    clear: () => {
      store.current = null;
      return Promise.resolve();
    },
  };
  return store;
}

describe("parseChatgptUsage", () => {
  test("reads the 5-hour and weekly windows with their reset time", () => {
    const snapshot = parseChatgptUsage({
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 15, reset_at: 1735401600, limit_window_seconds: 18000 },
        secondary_window: { used_percent: 5, reset_at: 1735920000, limit_window_seconds: 604800 },
      },
      credits: { has_credits: true, unlimited: false, balance: 150 },
    });
    expect(snapshot.limits).toEqual([
      {
        name: "session",
        label: "Session (5 h)",
        labelKey: "nameWindowSession",
        percent: 15,
        resetAt: "2024-12-28T16:00:00.000Z",
      },
      { name: "week", label: "Week", labelKey: "nameWindowWeekShort", percent: 5, resetAt: "2025-01-03T16:00:00.000Z" },
    ]);
    // Codex credits are a unit of their own, not dollars (decision 92).
    expect(snapshot.credits).toEqual({ remaining: 150, currency: "credits", pieces: true });
  });

  test("a null window is left out instead of being reported as 0 %", () => {
    const snapshot = parseChatgptUsage({
      rate_limit: { primary_window: { used_percent: 42 }, secondary_window: null },
    });
    expect(snapshot.limits).toEqual([
      { name: "session", label: "Session (5 h)", labelKey: "nameWindowSession", percent: 42 },
    ]);
  });

  test("unlimited credits produce no credit values", () => {
    const snapshot = parseChatgptUsage({ credits: { unlimited: true, balance: 0 } });
    expect(snapshot.credits).toBeUndefined();
  });

  // The shape of an additional limit, as openai/codex models it
  // (`AdditionalRateLimitDetails`, `RateLimitStatusDetails`) and CodexBar's fixture
  // carries it. The flat `{ rate_limit: { used_percent } }` these tests used before
  // was invented — and exactly as invented as the parser it confirmed (decision 91).
  const spark = (
    primary: number | null,
    secondary: number | null,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    limit_name: "GPT-5.3-Codex-Spark",
    metered_feature: "gpt_5_3_codex_spark",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window:
        primary === null ? null : { used_percent: primary, limit_window_seconds: 18000, reset_at: 1735401600 },
      secondary_window:
        secondary === null ? null : { used_percent: secondary, limit_window_seconds: 604800, reset_at: 1735920000 },
      ...extra,
    },
  });

  test("an additional limit yields its 5-hour and its weekly window, both model-scoped", () => {
    const snapshot = parseChatgptUsage({
      rate_limit: { primary_window: { used_percent: 10 } },
      additional_rate_limits: [spark(100, 40)],
    });
    expect(snapshot.limits).toEqual([
      { name: "session", label: "Session (5 h)", labelKey: "nameWindowSession", percent: 10 },
      {
        name: "gpt_5_3_codex_spark-session",
        label: "Session (GPT-5.3-Codex-Spark)",
        labelKey: "nameWindowModelSession",
        labelArg: "GPT-5.3-Codex-Spark",
        percent: 100,
        resetAt: "2024-12-28T16:00:00.000Z",
        scoped: true,
      },
      {
        name: "gpt_5_3_codex_spark-week",
        label: "Week (GPT-5.3-Codex-Spark)",
        labelKey: "nameWindowModelWeek",
        labelArg: "GPT-5.3-Codex-Spark",
        percent: 40,
        resetAt: "2025-01-03T16:00:00.000Z",
        scoped: true,
      },
    ]);
  });

  test("the metered feature names the window, through the adapter's ONE id rule", () => {
    // The display name may be reworded; the feature is the stable key. Without one
    // the name is used, sanitised the same way as everywhere else in the tree.
    const snapshot = parseChatgptUsage({
      additional_rate_limits: [{ ...spark(60, null), metered_feature: undefined, limit_name: "GPT-5 Pro" }],
    });
    expect(snapshot.limits?.[0].name).toBe(`${sanitizeId("GPT-5 Pro")}-session`);
  });

  test("the same feature twice creates one window, not two nodes for one thing", () => {
    const snapshot = parseChatgptUsage({ additional_rate_limits: [spark(10, null), spark(99, null)] });
    expect(snapshot.limits?.map(window => [window.name, window.percent])).toEqual([
      ["gpt_5_3_codex_spark-session", 10],
    ]);
  });

  test("an additional limit whose name carries no usable characters is skipped", () => {
    const snapshot = parseChatgptUsage({
      additional_rate_limits: [{ ...spark(20, 20), metered_feature: "###", limit_name: "###" }],
    });
    expect(snapshot.limits).toBeUndefined();
  });

  test("the retired flat shape produces nothing instead of a window it never was", () => {
    const snapshot = parseChatgptUsage({
      additional_rate_limits: [{ limit_name: "GPT-5 Pro", rate_limit: { used_percent: 60 } }],
    });
    expect(snapshot.limits).toBeUndefined();
  });

  test("the provider's own stop reaches the plan-wide windows as a lock (decision 90)", () => {
    const windows = { primary_window: { used_percent: 40 }, secondary_window: { used_percent: 30 } };
    for (const [body, reason] of [
      [{ rate_limit: { ...windows, limit_reached: true } }, "usage limit reached"],
      [{ rate_limit: { ...windows, allowed: false } }, "usage limit reached"],
      [{ rate_limit: windows, spend_control: { reached: true } }, "spend control limit reached"],
      [
        { rate_limit: windows, rate_limit_reached_type: "workspace_member_credits_depleted" },
        "workspace member credits depleted",
      ],
    ] as const) {
      const snapshot = parseChatgptUsage(body);
      expect(snapshot.limits?.map(window => window.lockedReason)).toEqual([reason, reason]);
    }
    // Allowed and not reached: no lock.
    const open = parseChatgptUsage({ rate_limit: { ...windows, allowed: true, limit_reached: false } });
    expect(open.limits?.every(window => window.lockedReason === undefined)).toBe(true);
  });

  test("an additional limit that is used up carries its own lock, still model-scoped", () => {
    const snapshot = parseChatgptUsage({
      additional_rate_limits: [spark(100, 100, { allowed: false, limit_reached: true })],
    });
    expect(snapshot.limits?.map(window => [window.lockedReason, window.scoped])).toEqual([
      ["usage limit reached", true],
      ["usage limit reached", true],
    ]);
  });

  test("a body carrying NONE of the known fields is a service fault", () => {
    expect(() => parseChatgptUsage({ something_new: 1 })).toThrow(expect.objectContaining({ kind: "service" }));
  });

  test("an account with nothing used yet stays a valid empty snapshot", () => {
    const snapshot = parseChatgptUsage({ rate_limit: { primary_window: null, secondary_window: null } });
    expect(snapshot.limits).toBeUndefined();
    expect(snapshot.credits).toBeUndefined();
  });

  test("a non-object answer is a SERVICE fault, not a silent empty snapshot", () => {
    // Decision 21: it answered, we cannot read it.
    expect(() => parseChatgptUsage("nope")).toThrow(expect.objectContaining({ kind: "service" }));
  });
});

describe("device-code sign-in", () => {
  test("the interval arrives as a string and is never faster than one second", async () => {
    const start = await startDeviceCode(
      () => Promise.resolve({ device_auth_id: "d1", user_code: "ABCD-1234", interval: "0" }),
      1_000,
    );
    expect(start.userCode).toBe("ABCD-1234");
    expect(start.intervalSec).toBeGreaterThanOrEqual(1);
    expect(start.expiresAt).toBeGreaterThan(1_000);
  });

  test("'not confirmed yet' arrives as an auth error and counts as waiting", async () => {
    const handle: DeviceCodeStart = { userCode: "A", deviceAuthId: "d", intervalSec: 5, expiresAt: 0 };
    const result = await pollDeviceCode(handle, () => Promise.reject(new FetchError("auth", "HTTP 403")));
    expect(result.status).toBe("pending");
  });

  test("a 404 before the confirmation is waiting too — the way Codex polls", async () => {
    // openai/codex `poll_for_token`: `FORBIDDEN || NOT_FOUND` → keep polling. The
    // shared classifier files a 404 as a service fault; its status says otherwise.
    const handle: DeviceCodeStart = { userCode: "A", deviceAuthId: "d", intervalSec: 5, expiresAt: 0 };
    const result = await pollDeviceCode(handle, () =>
      Promise.reject(new FetchError("service", "HTTP 404", { status: 404 })),
    );
    expect(result.status).toBe("pending");
    await expect(
      pollDeviceCode(handle, () => Promise.reject(new FetchError("service", "HTTP 500", { status: 500 }))),
    ).rejects.toMatchObject({ kind: "service" });
  });

  test("a transport failure is NOT swallowed as waiting", async () => {
    const handle: DeviceCodeStart = { userCode: "A", deviceAuthId: "d", intervalSec: 5, expiresAt: 0 };
    const failure = pollDeviceCode(handle, () => Promise.reject(new FetchError("network", "boom")));
    await expect(failure).rejects.toMatchObject({ kind: "network" });
    await expect(failure).rejects.toThrow("boom");
  });
});

describe("chatgptSubProvider", () => {
  test("without stored tokens the fetch asks for the sign-in", async () => {
    const provider = chatgptSubProvider(
      memoryStore(null),
      () => Promise.resolve({}),
      () => Promise.resolve({}),
      () => 0,
    );
    await expect(provider.fetch()).rejects.toMatchObject({ kind: "no-credentials" });
  });

  test("the account id is sent as a header, and only when known", async () => {
    const seen: Record<string, string>[] = [];
    const tokens: TokenSet = { accessToken: "a", refreshToken: "r", expiresAt: 10 * 60_000, accountRef: "acc-1" };
    const provider = chatgptSubProvider(
      memoryStore(tokens),
      () => Promise.resolve({}),
      (_url, headers) => {
        seen.push(headers);
        return Promise.resolve({ rate_limit: { primary_window: { used_percent: 1 } } });
      },
      () => 0,
    );
    await provider.fetch();
    expect(seen[0]["ChatGPT-Account-Id"]).toBe("acc-1");
    // The second request of the SAME fetch is the reset-voucher inventory — it
    // carries the account id too, plus the two headers OpenAI's own client sends.
    expect(seen[1]["ChatGPT-Account-Id"]).toBe("acc-1");
    expect(seen[1]["OpenAI-Beta"]).toBe("codex-1");

    const withoutAccount = chatgptSubProvider(
      memoryStore({ accessToken: "a", refreshToken: "r", expiresAt: 10 * 60_000 }),
      () => Promise.resolve({}),
      (_url, headers) => {
        seen.push(headers);
        // A recognisable but empty answer — the drift guard rejects a body that
        // carries none of the known keys, and this test is about the header.
        return Promise.resolve({ rate_limit: {} });
      },
      () => 0,
    );
    await withoutAccount.fetch();
    expect(seen[2]["ChatGPT-Account-Id"]).toBeUndefined();
  });

  test("both calls carry the Codex identity — not our own name", async () => {
    // Design decision 20, applied to ChatGPT: the backend gates these routes on the
    // originator (openai/codex `DEFAULT_ORIGINATOR`), and before 0.11.0 the usage
    // call sent "ioBroker.ai-usage" with no originator at all while the voucher call
    // on the same route claimed to be a Codex client. One identity, both calls.
    const seen: Record<string, string>[] = [];
    const provider = chatgptSubProvider(
      memoryStore({ accessToken: "a", refreshToken: "r", expiresAt: 10 * 60_000 }),
      () => Promise.resolve({}),
      (_url, headers) => {
        seen.push(headers);
        return Promise.resolve({ rate_limit: { primary_window: { used_percent: 1 } } });
      },
      () => 0,
    );
    await provider.fetch();
    for (const headers of seen) {
      expect(headers.originator).toBe("codex_cli_rs");
      expect(headers["User-Agent"]).toMatch(/^codex_cli_rs\//);
      expect(headers["User-Agent"]).not.toContain("ioBroker");
    }
  });

  test("the voucher inventory is asked for on the first round and then hourly", async () => {
    // `/wham/usage` is IP-throttled and this second call goes into the same bucket
    // on the same host, for a value only bought and redeemed by hand. Every cycle
    // it doubled the requests of a ChatGPT account for nothing.
    const urls: string[] = [];
    const provider = chatgptSubProvider(
      memoryStore({ accessToken: "a", refreshToken: "r", expiresAt: 10 * 60_000 }),
      () => Promise.resolve({}),
      url => {
        urls.push(url);
        return Promise.resolve({ rate_limit: { primary_window: { used_percent: 3 } } });
      },
      () => 0,
      300,
    );
    const vouchers = (): number => urls.filter(url => url.includes("rate-limit-reset-credits")).length;
    await provider.fetch();
    expect(vouchers()).toBe(1);
    for (let round = 0; round < 11; round++) {
      await provider.fetch();
    }
    expect(vouchers()).toBe(1);
    // …the twelfth round of a 300 s interval is an hour later.
    await provider.fetch();
    expect(vouchers()).toBe(2);
    // The usage call itself runs every single round.
    expect(urls.filter(url => url.includes("/wham/usage"))).toHaveLength(13);
  });

  test("a failing voucher call never discards the usage snapshot", async () => {
    const tokens: TokenSet = { accessToken: "a", refreshToken: "r", expiresAt: 10 * 60_000 };
    const provider = chatgptSubProvider(
      memoryStore(tokens),
      () => Promise.resolve({}),
      url =>
        url.includes("rate-limit-reset-credits")
          ? Promise.reject(new FetchError("service", "HTTP 500"))
          : Promise.resolve({ rate_limit: { primary_window: { used_percent: 41 } } }),
      () => 0,
    );
    const snapshot = await provider.fetch();
    expect(snapshot.limits?.[0]?.percent).toBe(41);
    expect(snapshot.credits?.resetCredits).toBeUndefined();
  });

  test("vouchers from the inventory land in the snapshot's credits", async () => {
    // Expiry far beyond the test clock, or the provider would try a token refresh.
    const tokens: TokenSet = { accessToken: "a", refreshToken: "r", expiresAt: Date.parse("2027-01-01T00:00:00Z") };
    const provider = chatgptSubProvider(
      memoryStore(tokens),
      () => Promise.resolve({}),
      url =>
        url.includes("rate-limit-reset-credits")
          ? Promise.resolve({
              credits: [
                { id: "c1", reset_type: "codex_rate_limits", status: "available", expires_at: "2026-10-01T00:00:00Z" },
              ],
              available_count: 1,
            })
          : Promise.resolve({ rate_limit: { primary_window: { used_percent: 41 } } }),
      () => Date.parse("2026-09-01T00:00:00Z"),
    );
    const snapshot = await provider.fetch();
    expect(snapshot.credits?.resetCredits).toBe(1);
    expect(snapshot.credits?.resetCreditsNextExpiry).toBe("2026-10-01T00:00:00Z");
  });
});

describe("parseChatgptResetCredits", () => {
  const NOW = Date.parse("2026-09-01T12:00:00Z");

  test("counts available vouchers and finds the earliest future expiry", () => {
    const result = parseChatgptResetCredits(
      {
        credits: [
          { id: "a", status: "available", expires_at: "2026-10-05T00:00:00Z" },
          { id: "b", status: "available", expires_at: "2026-09-20T00:00:00Z" },
          { id: "c", status: "redeemed", expires_at: "2026-12-01T00:00:00Z" },
        ],
        available_count: 3,
      },
      NOW,
    );
    expect(result).toEqual({ count: 2, nextExpiry: "2026-09-20T00:00:00Z" });
  });

  test("a stale voucher still flagged available is skipped (CodexBar-verified server quirk)", () => {
    const result = parseChatgptResetCredits(
      {
        credits: [
          { id: "old", status: "available", expires_at: "2026-08-01T00:00:00Z" },
          { id: "new", status: "available", expires_at: "2026-09-30T00:00:00Z" },
        ],
        available_count: 2,
      },
      NOW,
    );
    expect(result).toEqual({ count: 1, nextExpiry: "2026-09-30T00:00:00Z" });
  });

  test("the earliest expiry is found by TIME, not by string order", () => {
    // Sorting the raw strings only works while every stamp has the same shape and
    // zone. "2026-09-13T01:00:00+02:00" is earlier than "2026-09-12T23:30:00Z" but
    // sorts after it by digits alone.
    const result = parseChatgptResetCredits(
      {
        credits: [
          { status: "available", expires_at: "2026-09-12T23:30:00Z" },
          { status: "available", expires_at: "2026-09-13T01:00:00+02:00" },
        ],
      },
      Date.UTC(2026, 8, 12, 12),
    );
    expect(result.count).toBe(2);
    expect(result.nextExpiry).toBe("2026-09-13T01:00:00+02:00");
  });

  test("a voucher without an expiry counts and leaves the companion empty", () => {
    expect(parseChatgptResetCredits({ credits: [{ id: "x", status: "available" }] }, NOW)).toEqual({
      count: 1,
      nextExpiry: "",
    });
  });

  test("without a list the server count is trusted, malformed answers yield zero", () => {
    expect(parseChatgptResetCredits({ available_count: 2 }, NOW)).toEqual({ count: 2, nextExpiry: "" });
    expect(parseChatgptResetCredits({ available_count: -1 }, NOW)).toEqual({ count: 0, nextExpiry: "" });
    expect(parseChatgptResetCredits(null, NOW)).toEqual({ count: 0, nextExpiry: "" });
    expect(parseChatgptResetCredits("nope", NOW)).toEqual({ count: 0, nextExpiry: "" });
  });
});

describe("null is not zero", () => {
  test("a window whose percentage is null is left out", () => {
    const snapshot = parseChatgptUsage({ rate_limit: { primary_window: { used_percent: null } } });
    expect(snapshot.limits).toBeUndefined();
  });

  test("a null credit balance creates no credit values", () => {
    expect(parseChatgptUsage({ credits: { balance: null } }).credits).toBeUndefined();
  });
});

describe("the device-code start", () => {
  test("an answer we cannot read is a SERVICE fault, not a missing connection", async () => {
    // Decision 21: the endpoint answered. Reported as `network` it bought three
    // tolerated attempts and hid a real fault behind the wrong badge.
    await expect(startDeviceCode(() => Promise.resolve({ nonsense: true }), 0)).rejects.toMatchObject({
      kind: "service",
    });
  });

  test("the code request asks for no auth-on-400 — a 400 there is not a rejected grant", async () => {
    const calls: { options?: unknown }[] = [];
    await startDeviceCode((_url, _body, options) => {
      calls.push({ options });
      return Promise.resolve({ device_auth_id: "d", user_code: "C", interval: "5" });
    }, 0);
    expect(calls[0].options).toBeUndefined();
  });
});

describe("a window that is not running has no reset", () => {
  const now = Date.UTC(2026, 11, 31, 13);
  const month = 2_592_000;

  test("nothing used and a whole window to go: the reset would only move along", () => {
    const at = now / 1000 + month;
    const idle = { used_percent: 0, limit_window_seconds: month, reset_after_seconds: month, reset_at: at };
    const snapshot = parseChatgptUsage(
      {
        rate_limit: { primary_window: idle },
        additional_rate_limits: [{ metered_feature: "spark", rate_limit: { primary_window: idle } }],
      },
      now,
    );
    expect(snapshot.limits?.map(window => [window.percent, window.resetAt])).toEqual([
      [0, undefined],
      [0, undefined],
    ]);
  });

  test("a running window keeps it, and a host whose clock is off changes nothing", () => {
    const window = (left: number): unknown => ({
      rate_limit: {
        primary_window: {
          used_percent: 0,
          limit_window_seconds: 18000,
          reset_after_seconds: left,
          reset_at: now / 1000 + left,
        },
      },
    });
    const oneHourOff = now - 3_600_000;
    expect(parseChatgptUsage(window(9000), oneHourOff).limits?.[0].resetAt).toBe("2026-12-31T15:30:00.000Z");
    expect(parseChatgptUsage(window(18000), oneHourOff).limits?.[0].resetAt).toBeUndefined();
  });

  test("the provider hands its clock to the parser and reports a failing voucher query once", async () => {
    const warnings: string[] = [];
    let voucherCalls = 0;
    const provider = chatgptSubProvider(
      memoryStore({ accessToken: "a", refreshToken: "r", expiresAt: now + 10 * 60_000 }),
      () => Promise.resolve({}),
      url => {
        if (url.includes("rate-limit-reset-credits")) {
          voucherCalls++;
          return voucherCalls === 1
            ? Promise.resolve({ credits: [] })
            : Promise.reject(new FetchError("service", "HTTP 500"));
        }
        return Promise.resolve({
          rate_limit: {
            primary_window: { used_percent: 0, limit_window_seconds: month, reset_at: now / 1000 + month },
          },
        });
      },
      () => now,
      3600, // the voucher query on every round
      { debug: () => undefined, info: () => undefined, warn: m => warnings.push(m), error: () => undefined },
    );
    const first = await provider.fetch();
    expect(first.limits?.[0].resetAt).toBeUndefined();
    await provider.fetch();
    await provider.fetch();
    expect(voucherCalls).toBe(3);
    expect(warnings).toEqual(["the reset credits could not be read — HTTP 500; the last values are kept"]);
  });
});

describe("a window ChatGPT names without a value", () => {
  const used = { used_percent: 12, limit_window_seconds: 604800, reset_at: 0 };

  test("a null window, a null percentage and a null block are named as empty", () => {
    const empty = (rate_limit: unknown): string[] | undefined =>
      parseChatgptUsage({
        rate_limit,
        additional_rate_limits: [{ metered_feature: "spark", rate_limit: { secondary_window: used } }],
      }).emptyWindows;
    expect(empty({ primary_window: null, secondary_window: used })).toEqual(["session"]);
    expect(empty({ primary_window: { used_percent: null }, secondary_window: used })).toEqual(["session"]);
    expect(empty(null)).toEqual(["session", "week"]);
    // Not named at all is not the same as named without a value.
    expect(empty({ secondary_window: used })).toBeUndefined();
  });

  test("the windows of a single model as well", () => {
    const snapshot = parseChatgptUsage({
      rate_limit: { primary_window: used, secondary_window: used },
      additional_rate_limits: [
        { metered_feature: "spark", rate_limit: { primary_window: null, secondary_window: used } },
        { metered_feature: "other", rate_limit: null },
      ],
    });
    expect(snapshot.emptyWindows).toEqual(["spark-session", "other-session", "other-week"]);
  });
});

describe("a stop signal without a plan-wide window to carry it", () => {
  test.each([
    ["no window named", { rate_limit: {}, spend_control: { reached: true } }, "spend control limit reached"],
    ["the block is null", { rate_limit: null, spend_control: { reached: true } }, "spend control limit reached"],
    [
      "both windows null",
      { rate_limit: { primary_window: null, secondary_window: null, allowed: false } },
      "usage limit reached",
    ],
    [
      "only a model has windows",
      {
        rate_limit: null,
        rate_limit_reached_type: "workspace_member_credits_depleted",
        additional_rate_limits: [{ metered_feature: "spark", rate_limit: { primary_window: { used_percent: 1 } } }],
      },
      "workspace member credits depleted",
    ],
  ])("%s: the account carries it", (_name, body, reason) => {
    expect(parseChatgptUsage(body).lockedReason).toBe(reason);
  });

  test("with a window the window carries it, without a stop nothing does", () => {
    const window = { used_percent: 1 };
    const carried = parseChatgptUsage({ rate_limit: { primary_window: window }, spend_control: { reached: true } });
    expect(carried.limits?.[0].lockedReason).toBe("spend control limit reached");
    expect(carried.lockedReason).toBeUndefined();
    expect(parseChatgptUsage({ rate_limit: null }).lockedReason).toBeUndefined();
  });
});
