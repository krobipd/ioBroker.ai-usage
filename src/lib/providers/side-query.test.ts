import { FetchError } from "../provider";
import { SideQuery } from "./side-query";

function record(): { lines: string[]; query: SideQuery } {
  const lines: string[] = [];
  const query = new SideQuery("the shared limits", {
    debug: m => lines.push(`debug ${m}`),
    info: m => lines.push(`info ${m}`),
    warn: m => lines.push(`warn ${m}`),
  });
  return { lines, query };
}

describe("SideQuery", () => {
  test("one warning when the values stop arriving, one line when they return", () => {
    const { lines, query } = record();
    query.succeeded();
    query.failed(new FetchError("service", "HTTP 500"));
    query.failed(new FetchError("service", "HTTP 500"));
    query.succeeded();
    query.succeeded();
    expect(lines).toEqual([
      "warn the shared limits could not be read — HTTP 500; the last values are kept",
      "debug the shared limits could not be read — HTTP 500; the last values are kept",
      "info the shared limits are being delivered again",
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
    expect(lines[0]).toMatch(/^debug /);
  });
});
