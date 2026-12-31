import { FetchError } from "../provider";
import { SideQuery } from "./side-query";

function record(): { lines: string[]; query: SideQuery } {
  const lines: string[] = [];
  const query = new SideQuery("the shared limits", {
    debug: m => lines.push(`debug ${m}`),
    info: m => lines.push(`info ${m}`),
    warn: m => lines.push(`warn ${m}`),
    error: m => lines.push(`error ${m}`),
  });
  return { lines, query };
}

describe("SideQuery", () => {
  test("one warning when the values stop arriving, one line when they return", () => {
    const { lines, query } = record();
    query.succeeded();
    query.failed(new FetchError("service", "HTTP 500"));
    query.failed(new FetchError("service", "HTTP 503"));
    query.succeeded();
    query.succeeded();
    expect(lines).toEqual([
      "debug the shared limits are being delivered",
      "warn the shared limits could not be read — HTTP 500; the last values are kept",
      "debug the shared limits could not be read — HTTP 503; the last values are kept",
      "info the shared limits are being delivered",
      "debug the shared limits are being delivered",
    ]);
  });

  test("an account that never got the values is not warned about them", () => {
    const { lines, query } = record();
    query.failed(new FetchError("service", "HTTP 404"));
    expect(lines).toEqual(["debug the shared limits could not be read — HTTP 404; the last values are kept"]);
  });

  test("a lost connection is a state, not a warning", () => {
    const { lines, query } = record();
    query.succeeded();
    query.failed(new FetchError("network", "ECONNREFUSED"));
    expect(lines.at(-1)).toMatch(/^debug .*ECONNREFUSED/);
  });
});
