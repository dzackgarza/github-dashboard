import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SecurityAlerts } from "../types";
import { CIRunLabel, CIStatusBadge } from "./CheckSuitePresentation";
import ReviewThreadLocation from "./ReviewThreadLocation";
import SecurityAlertsPanel from "./SecurityAlertsPanel";
import { CommentCount } from "./WorkspacePrimitives";

const zero = { configured: true, open: 0 } as const;
const disabled = { configured: false } as const;

describe("telemetry presentation", () => {
  it.each([
    { startLine: null, line: null, isOutdated: false, expected: "File-level thread" },
    { startLine: null, line: 12, isOutdated: false, expected: "Line 12" },
    { startLine: 13, line: 13, isOutdated: false, expected: "Line 13" },
    { startLine: 15, line: 19, isOutdated: false, expected: "Lines 15-19" },
    { startLine: 21, line: null, isOutdated: true, expected: "Lines 21- · outdated" },
  ])("preserves the GitHub thread location $expected", ({ expected, ...thread }) => {
    expect(renderToStaticMarkup(<ReviewThreadLocation thread={thread} />)).toBe(expected);
  });

  it("distinguishes an absent comment count from a measured zero", () => {
    expect(renderToStaticMarkup(<CommentCount comments={undefined} />)).toBe(
      "Comment count unavailable",
    );
    expect(renderToStaticMarkup(<CommentCount comments={0} />)).toBe("0 comments");
    expect(renderToStaticMarkup(<CommentCount comments={5} />)).toBe("5 comments");
  });

  it("keeps unconfigured scanner labels distinct from readable zero counts", () => {
    const alerts: SecurityAlerts = {
      dependabot: disabled,
      codeScanning: zero,
      secretScanning: disabled,
      totalOpen: 0,
    };
    const html = renderToStaticMarkup(<SecurityAlertsPanel alerts={alerts} />);
    expect(html).toContain("Security scanning is not fully enabled.");
    expect(html.match(/Not enabled/g)).toHaveLength(2);
    expect(html).not.toContain("No GitHub security alerts reported.");
    const configured = renderToStaticMarkup(
      <SecurityAlertsPanel
        alerts={{ dependabot: zero, codeScanning: zero, secretScanning: zero, totalOpen: 0 }}
      />,
    );
    expect(configured).toContain("No GitHub security alerts reported.");
    expect(configured).not.toContain("Not enabled");
  });

  it("displays the complete multi-page alert count", () => {
    const alerts: SecurityAlerts = {
      dependabot: { configured: true, open: 101 },
      codeScanning: zero,
      secretScanning: zero,
      totalOpen: 101,
    };
    expect(renderToStaticMarkup(<SecurityAlertsPanel alerts={alerts} />)).toContain(
      "101 security alerts",
    );
  });
});

it.each([
  {
    state: "failure",
    name: "CI",
    status: "completed",
    conclusion: "timed_out",
    expected: "timed_out",
  },
  {
    state: "pending",
    name: "CI",
    status: "in_progress",
    conclusion: undefined,
    expected: "in_progress",
  },
  { state: "success", name: null, status: "completed", conclusion: "neutral", expected: "neutral" },
] as const)(
  "displays the actual $state badge and $expected suite outcome",
  ({ state, name, status, conclusion, expected }) => {
    expect(renderToStaticMarkup(<CIStatusBadge state={state} loading={false} />)).toContain(
      `CI Status: ${state.toUpperCase()}`,
    );
    const html = renderToStaticMarkup(
      <CIRunLabel run={{ name, status, conclusion, elapsed: "Active sync" }} />,
    );
    expect(html).toContain(name === null ? "Unattributed check suite" : name);
    expect(html).toContain(expected);
  },
);
