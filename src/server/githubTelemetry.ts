import * as z from "zod";
import type { SecurityAlerts, SecurityClassState } from "../types";

const CheckSuiteSchema = z
  .object({
    id: z.number().int().positive(),
    app: z.object({ name: z.string().min(1) }).nullable(),
    status: z.enum(["queued", "in_progress", "requested", "waiting", "pending", "completed"]),
    conclusion: z
      .enum([
        "action_required",
        "cancelled",
        "timed_out",
        "failure",
        "neutral",
        "skipped",
        "stale",
        "startup_failure",
        "success",
      ])
      .nullable(),
  })
  .refine((suite) => (suite.status === "completed") === (suite.conclusion !== null));
type CheckSuite = z.infer<typeof CheckSuiteSchema>;
const CheckSuitePageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_suites: z.array(CheckSuiteSchema),
});

type CheckSuitePage = z.infer<typeof CheckSuitePageSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const scannerDisabledMessages = {
  dependabot: ["Dependabot alerts are disabled for this repository."],
  "code-scanning": [
    "Code scanning is not enabled for this repository.",
    "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings.",
  ],
  "secret-scanning": ["Secret scanning is disabled on this repository."],
} as const;

export function validReviewCommentCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface SecurityPageResponse {
  data: unknown;
  status: number;
  headers: Headers;
}

export function explicitlyDisabled(
  result: SecurityPageResponse,
  messages: readonly string[],
): boolean {
  return (
    (result.status === 403 || result.status === 404) &&
    result.headers.get("x-ratelimit-remaining") !== "0" &&
    !result.headers.has("retry-after") &&
    isRecord(result.data) &&
    typeof result.data.message === "string" &&
    messages.includes(result.data.message)
  );
}

function matchesSecurityPageLocation(candidate: URL, endpoint: URL, numericPath: string): boolean {
  return (
    candidate.origin === endpoint.origin &&
    (candidate.pathname === endpoint.pathname || candidate.pathname === numericPath) &&
    !candidate.username &&
    !candidate.password &&
    !candidate.hash
  );
}

function matchesSecurityPageQuery(candidate: URL, endpoint: URL): boolean {
  const params = candidate.searchParams;
  const keys = [...params.keys()];
  const selectors = keys.filter((key) => ["page", "after", "before"].includes(key));
  return (
    params.get("state") === "open" &&
    params.get("per_page") === endpoint.searchParams.get("per_page") &&
    keys.length === new Set(keys).size &&
    selectors.length === 1 &&
    keys.every((key) => ["state", "per_page", "page", "after", "before"].includes(key))
  );
}

function parseNextSecurityPage(value: string, endpoint: URL, numericPath: string): URL | undefined {
  if (!URL.canParse(value)) {
    return undefined;
  }
  const candidate = new URL(value);
  if (!matchesSecurityPageLocation(candidate, endpoint, numericPath)) {
    return undefined;
  }
  if (!matchesSecurityPageQuery(candidate, endpoint)) {
    return undefined;
  }
  candidate.pathname = endpoint.pathname;
  candidate.searchParams.sort();
  return candidate;
}

function nextSecurityPage(
  link: string | null,
  endpoint: URL,
  numericPath: string,
): URL | null | undefined {
  if (link === null) {
    return null;
  }
  let next: URL | null = null;
  for (const entry of link.split(",")) {
    const match = /^<([^>]+)>;\s*rel="(next|prev|first|last)"$/.exec(entry.trim());
    if (!match) {
      return undefined;
    }
    if (match[2] !== "next") {
      continue;
    }
    if (next !== null) {
      return undefined;
    }
    const candidate = parseNextSecurityPage(match[1], endpoint, numericPath);
    if (candidate === undefined) {
      return undefined;
    }
    next = candidate;
  }
  return next;
}

function recordSecurityAlertNumbers(data: unknown, numbers: Set<number>): boolean {
  if (!Array.isArray(data)) {
    return false;
  }
  for (const alert of data) {
    if (!isRecord(alert) || typeof alert.number !== "number") {
      return false;
    }
    const number = alert.number;
    if (!Number.isSafeInteger(number) || number <= 0 || numbers.has(number)) {
      return false;
    }
    numbers.add(number);
  }
  return true;
}

export function recordSecurityPage(
  response: SecurityPageResponse,
  numbers: Set<number>,
  endpoint: URL,
  numericPath: string,
): URL | null | undefined {
  if (response.status !== 200 || !recordSecurityAlertNumbers(response.data, numbers)) {
    return undefined;
  }
  return nextSecurityPage(response.headers.get("link"), endpoint, numericPath);
}

export class SecurityAlertCollector {
  private readonly numbers = new Set<number>();
  private readonly visited = new Set<string>();
  private pending: URL | undefined;

  constructor(
    private readonly endpoint: URL,
    private readonly numericPath: string,
    private readonly disabledMessages: readonly string[],
  ) {
    this.pending = endpoint;
  }

  accept(response: SecurityPageResponse | undefined): URL | SecurityClassState | undefined {
    const current = this.pending;
    this.pending = undefined;
    if (current === undefined || response === undefined) {
      return undefined;
    }
    this.visited.add(current.href);
    if (this.visited.size === 1 && explicitlyDisabled(response, this.disabledMessages)) {
      return { configured: false };
    }
    const next = recordSecurityPage(response, this.numbers, this.endpoint, this.numericPath);
    if (next === undefined) {
      return undefined;
    }
    if (next === null) {
      return { configured: true, open: this.numbers.size };
    }
    if (this.visited.has(next.href)) {
      return undefined;
    }
    this.pending = next;
    return next;
  }
}

export interface PrCiStatus {
  state: "success" | "failure" | "pending";
  runs: {
    name: string | null;
    status: string;
    elapsed: string;
    conclusion: string | null | undefined;
  }[];
  security_alerts: SecurityAlerts;
}

const passingCheckConclusions = new Set(["success", "neutral", "skipped"]);

function checkSuiteState(suite: CheckSuite): PrCiStatus["state"] {
  if (suite.conclusion === null) {
    return "pending";
  }
  return passingCheckConclusions.has(suite.conclusion) ? "success" : "failure";
}

export function summarizeCheckSuites(
  checkSuites: CheckSuite[],
): Pick<PrCiStatus, "state" | "runs"> {
  const runs = checkSuites.map((suite) => ({
    name: suite.app === null ? null : suite.app.name,
    status: suite.status,
    elapsed: "Active sync",
    conclusion: suite.conclusion,
  }));
  const states = checkSuites.map(checkSuiteState);
  if (states.includes("failure")) {
    return { state: "failure", runs };
  }
  if (states.length === 0 || states.includes("pending")) {
    return { state: "pending", runs };
  }
  return { state: "success", runs };
}

export function parseCheckSuitePage(data: unknown): CheckSuitePage | undefined {
  const parsed = CheckSuitePageSchema.safeParse(data);
  return parsed.success ? parsed.data : undefined;
}

export function reconcileCheckSuitePages(pages: CheckSuitePage[]): CheckSuite[] | undefined {
  const first = pages[0];
  if (first === undefined || pages.some((page) => page.total_count !== first.total_count)) {
    return undefined;
  }
  const suites = pages.flatMap((page) => page.check_suites);
  const ids = new Set(suites.map((suite) => suite.id));
  if (suites.length !== first.total_count || ids.size !== suites.length) {
    return undefined;
  }
  return suites;
}

export function combinePrTelemetry(
  dependabot: SecurityClassState | undefined,
  codeScanning: SecurityClassState | undefined,
  secretScanning: SecurityClassState | undefined,
  checkSuites: CheckSuite[] | undefined,
): PrCiStatus | undefined {
  if (
    checkSuites === undefined ||
    dependabot === undefined ||
    codeScanning === undefined ||
    secretScanning === undefined
  ) {
    return undefined;
  }
  const scanners = [dependabot, codeScanning, secretScanning];
  return {
    ...summarizeCheckSuites(checkSuites),
    security_alerts: {
      dependabot,
      codeScanning,
      secretScanning,
      totalOpen: scanners.reduce(
        (count, scanner) => count + (scanner.configured ? scanner.open : 0),
        0,
      ),
    },
  };
}
