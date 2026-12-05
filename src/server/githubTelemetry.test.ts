import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  combinePrTelemetry,
  explicitlyDisabled,
  parseCheckSuitePage,
  reconcileCheckSuitePages,
  recordSecurityPage,
  SecurityAlertCollector,
  scannerDisabledMessages,
  summarizeCheckSuites,
  validReviewCommentCount,
} from "./githubTelemetry";

const endpoint = new URL(
  "https://api.github.com/repos/owner/repo/dependabot/alerts?per_page=100&state=open",
);
const numericPath = "/repositories/12345/dependabot/alerts";
const alertRows = Array.from({ length: 100 }, (_, index) => ({
  number: index + 1,
}));
const link = (url: string) => new Headers({ link: `<${url}>; rel="next"` });
const disabledMessage = "Dependabot alerts are disabled for this repository.";

function checkPage(total_count: number, check_suites: unknown[]) {
  const page = parseCheckSuitePage({ total_count, check_suites });
  assert(page !== undefined, "Expected a valid GitHub check suite page.");
  return page;
}

function suite(
  id: number,
  conclusion: string | null,
  status = "completed",
  app: { name: string } | null = { name: "CI" },
) {
  return { id, app, status, conclusion };
}

describe("GitHub telemetry interpretation at the owned boundary", () => {
  it("requires positive disabled evidence, never infers it from permission or rate-limit failure", () => {
    const data = { message: disabledMessage };
    expect(
      explicitlyDisabled({ data, status: 403, headers: new Headers() }, [disabledMessage]),
    ).toBe(true);
    for (const [status, message, headers] of [
      [401, "Bad credentials", {}],
      [403, "Resource not accessible by personal access token", {}],
      [404, "Not Found", {}],
      [404, "no analysis found", {}],
      [403, disabledMessage, { "x-ratelimit-remaining": "0" }],
      [403, disabledMessage, { "retry-after": "60" }],
      [503, "Service unavailable", {}],
      [403, `${disabledMessage} Resource not accessible by personal access token.`, {}],
    ] as const) {
      expect(
        explicitlyDisabled({ data: { message }, status, headers: new Headers(headers) }, [
          disabledMessage,
        ]),
      ).toBe(false);
    }
  });

  it("counts all distinct alerts across numeric-repository pagination", () => {
    const numbers = new Set<number>();
    const next = recordSecurityPage(
      {
        status: 200,
        data: alertRows,
        headers: link(`https://api.github.com${numericPath}?state=open&per_page=100&page=2`),
      },
      numbers,
      endpoint,
      numericPath,
    );
    expect(next?.href).toBe(
      `${endpoint.origin}${endpoint.pathname}?page=2&per_page=100&state=open`,
    );
    expect(
      recordSecurityPage(
        { status: 200, data: [{ number: 101 }], headers: new Headers() },
        numbers,
        endpoint,
        numericPath,
      ),
    ).toBeNull();
    expect(numbers.size).toBe(101);
  });

  it.each([
    { data: [{ number: 1 }, { message: "not an alert" }] },
    { data: [{ number: 1 }, { number: 1 }] },
    { data: { message: "not an alert array" } },
  ])("rejects malformed or duplicated alert payload %j", ({ data }) => {
    expect(
      recordSecurityPage(
        { status: 200, data, headers: new Headers() },
        new Set(),
        endpoint,
        numericPath,
      ),
    ).toBeUndefined();
  });

  it("rejects overlapping pages and a failed later HTTP response", () => {
    const numbers = new Set(alertRows.map((row) => row.number));
    expect(
      recordSecurityPage(
        { status: 200, data: [{ number: 100 }], headers: new Headers() },
        numbers,
        endpoint,
        numericPath,
      ),
    ).toBeUndefined();
    expect(
      recordSecurityPage(
        { status: 403, data: { message: "Forbidden" }, headers: new Headers() },
        numbers,
        endpoint,
        numericPath,
      ),
    ).toBeUndefined();
  });

  it.each([
    "https://example.invalid/repos/owner/repo/dependabot/alerts?state=open&per_page=100&page=2",
    "https://api.github.com/repositories/99999/dependabot/alerts?state=open&per_page=100&page=2",
    `${endpoint.href}&state=dismissed&page=2`,
    `${endpoint.href}&page=2&page=3`,
    `${endpoint.href}&page=2&per_page=1`,
    `${endpoint.href}&page=2&after=abc`,
    `${endpoint.origin}${endpoint.pathname}?state=open&per_page=30&page=2`,
    endpoint.href,
    "not-a-url",
  ])("rejects unsafe or ambiguous pagination target %s", (url) => {
    expect(
      recordSecurityPage(
        { status: 200, data: alertRows, headers: link(url) },
        new Set(),
        endpoint,
        numericPath,
      ),
    ).toBeUndefined();
  });

  it("reconciles every suite and prioritizes a later failure over earlier successful suites", () => {
    const first = checkPage(
      101,
      Array.from({ length: 100 }, (_, index) => suite(index + 1, "success")),
    );
    const last = checkPage(101, [suite(101, "timed_out")]);
    const suites = reconcileCheckSuitePages([first, last]);
    assert(suites !== undefined);
    expect(summarizeCheckSuites(suites).state).toBe("failure");
    expect(summarizeCheckSuites(suites).runs).toHaveLength(101);
    expect(reconcileCheckSuitePages([first, checkPage(101, [])])).toBeUndefined();
    expect(
      reconcileCheckSuitePages([first, checkPage(101, [suite(100, "success")])]),
    ).toBeUndefined();
    expect(
      reconcileCheckSuitePages([first, checkPage(100, [suite(101, "success")])]),
    ).toBeUndefined();
  });

  it("distinguishes no suites and pending suites from completed successful/neutral suites", () => {
    const completed = checkPage(2, [suite(1, "success"), suite(2, "neutral", "completed", null)]);
    const pending = checkPage(2, [suite(1, "success"), suite(2, null, "in_progress")]);
    expect(summarizeCheckSuites(completed.check_suites)).toEqual({
      state: "success",
      runs: [
        {
          name: "CI",
          status: "completed",
          elapsed: "Active sync",
          conclusion: "success",
        },
        {
          name: null,
          status: "completed",
          elapsed: "Active sync",
          conclusion: "neutral",
        },
      ],
    });
    expect(summarizeCheckSuites(pending.check_suites).state).toBe("pending");
    expect(summarizeCheckSuites(pending.check_suites).runs[1]).toMatchObject({
      name: "CI",
      status: "in_progress",
      conclusion: null,
    });
    expect(summarizeCheckSuites([]).state).toBe("pending");
  });
});

describe("scanner pagination at the production collection boundary", () => {
  const firstUrl = new URL(endpoint.href);
  firstUrl.searchParams.sort();
  const secondUrl = new URL(firstUrl.href);
  secondUrl.searchParams.set("page", "2");
  secondUrl.searchParams.sort();
  const thirdUrl = new URL(secondUrl.href);
  thirdUrl.searchParams.set("page", "3");
  const collector = () => new SecurityAlertCollector(firstUrl, numericPath, [disabledMessage]);

  it("distinguishes explicitly disabled, readable zero and absent transport response", () => {
    expect(
      collector().accept({
        status: 403,
        data: { message: disabledMessage },
        headers: new Headers(),
      }),
    ).toEqual({ configured: false });
    expect(collector().accept({ status: 200, data: [], headers: new Headers() })).toEqual({
      configured: true,
      open: 0,
    });
    expect(collector().accept(undefined)).toBeUndefined();
  });

  it.each([
    ["Code scanning is not enabled for this repository.", 403],
    [
      "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings.",
      403,
    ],
    ["Secret scanning is disabled on this repository.", 404],
  ] as const)("accepts an exact disabled scanner message %s", (message, status) => {
    const scanner = status === 404 ? "secret-scanning" : "code-scanning";
    const scan = new SecurityAlertCollector(
      firstUrl,
      numericPath,
      scannerDisabledMessages[scanner],
    );
    expect(scan.accept({ status, data: { message }, headers: new Headers() })).toEqual({
      configured: false,
    });
    expect(
      new SecurityAlertCollector(firstUrl, numericPath, scannerDisabledMessages[scanner]).accept({
        status,
        data: { message },
        headers: new Headers({ "retry-after": "60" }),
      }),
    ).toBeUndefined();
  });

  it.each([
    [401, "Bad credentials", {}],
    [403, "Resource not accessible by personal access token", {}],
    [404, "Not Found", {}],
    [404, "no analysis found", {}],
    [403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" }],
    [403, "You have exceeded a secondary rate limit.", { "retry-after": "60" }],
    [503, "Service unavailable", {}],
  ] as const)("reports no scanner state for HTTP %s: %s", (status, message, headers) => {
    expect(
      collector().accept({ status, data: { message }, headers: new Headers(headers) }),
    ).toBeUndefined();
  });

  it("refuses a code-scanning disabled lookalike and malformed pagination header", () => {
    const code = new SecurityAlertCollector(
      firstUrl,
      numericPath,
      scannerDisabledMessages["code-scanning"],
    );
    expect(
      code.accept({
        status: 403,
        data: {
          message:
            "Code scanning is not enabled for this repository. Resource not accessible by personal access token.",
        },
        headers: new Headers(),
      }),
    ).toBeUndefined();
    expect(
      collector().accept({
        status: 200,
        data: [{ number: 1 }],
        headers: new Headers({ link: "not-a-url; rel=next" }),
      }),
    ).toBeUndefined();
  });

  it("reports the total only once all pages are consumed", () => {
    const scan = collector();
    expect(
      scan.accept({
        status: 200,
        data: alertRows,
        headers: link(secondUrl.href),
      }),
    ).toEqual(secondUrl);
    expect(
      scan.accept({
        status: 200,
        data: [{ number: 101 }],
        headers: new Headers(),
      }),
    ).toEqual({ configured: true, open: 101 });
  });

  it("rejects a unique-alert pagination cycle without requesting a repeated page", () => {
    const scan = collector();
    expect(
      scan.accept({
        status: 200,
        data: alertRows,
        headers: link(secondUrl.href),
      }),
    ).toEqual(secondUrl);
    expect(
      scan.accept({
        status: 200,
        data: [{ number: 101 }],
        headers: link(thirdUrl.href),
      }),
    ).toEqual(thirdUrl);
    expect(
      scan.accept({
        status: 200,
        data: [{ number: 102 }],
        headers: link(secondUrl.href),
      }),
    ).toBeUndefined();
  });

  it.each([
    { status: 403, data: { message: disabledMessage }, headers: new Headers() },
    {
      status: 503,
      data: { message: "Service unavailable" },
      headers: new Headers(),
    },
    { status: 200, data: [{ number: 100 }], headers: new Headers() },
    {
      status: 200,
      data: [{ number: 101 }, { message: "not an alert" }],
      headers: new Headers(),
    },
    undefined,
  ])("does not misreport a partial count or disabled state after a bad later page", (failure) => {
    const scan = collector();
    expect(
      scan.accept({
        status: 200,
        data: alertRows,
        headers: link(secondUrl.href),
      }),
    ).toEqual(secondUrl);
    expect(scan.accept(failure)).toBeUndefined();
  });
});

describe("PR telemetry requires every scanner and the complete check suite", () => {
  const zero = { configured: true, open: 0 } as const;
  const disabled = { configured: false } as const;
  const one = checkPage(1, [suite(1, "success")]).check_suites;

  it("does not conflate missing, zero and disabled telemetry", () => {
    expect(combinePrTelemetry(disabled, zero, disabled, one)?.security_alerts).toEqual({
      dependabot: disabled,
      codeScanning: zero,
      secretScanning: disabled,
      totalOpen: 0,
    });
    expect(combinePrTelemetry(zero, zero, zero, one)?.security_alerts).toEqual({
      dependabot: zero,
      codeScanning: zero,
      secretScanning: zero,
      totalOpen: 0,
    });
    expect(
      combinePrTelemetry({ configured: true, open: 101 }, zero, zero, one)?.security_alerts
        .totalOpen,
    ).toBe(101);
    expect(combinePrTelemetry(undefined, zero, zero, one)).toBeUndefined();
    expect(combinePrTelemetry(zero, undefined, zero, one)).toBeUndefined();
    expect(combinePrTelemetry(zero, zero, undefined, one)).toBeUndefined();
    expect(combinePrTelemetry(zero, zero, zero, undefined)).toBeUndefined();
  });

  it("does not invent review-comment counts", () => {
    expect(validReviewCommentCount(5)).toBe(true);
    expect(validReviewCommentCount(0)).toBe(true);
    for (const invalid of [undefined, null, "5", -1, 1.5, Infinity]) {
      expect(validReviewCommentCount(invalid)).toBe(false);
    }
  });
});
