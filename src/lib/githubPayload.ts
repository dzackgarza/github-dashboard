import * as z from "zod";
import type { ActiveWorkProjection, Comment, Issue, PullRequest, Repo, SyncLog } from "../types";
import { CheckSuiteConclusionSchema } from "./checkSuiteState";
import {
  QC_DOCTOR_GLOBAL_STATUSES,
  QCDoctorFindingSchema,
  QCDoctorPayloadSchema,
} from "./qcDoctor";

const displayText = z
  .string()
  .nullable()
  .transform((value) => (value === null ? "" : value));
const optionalText = z
  .string()
  .nullish()
  .transform((value) => (value === null ? undefined : value));
const UserSchema = z.object({
  login: z.string(),
  avatar_url: z.string(),
  html_url: z.string().optional(),
  name: optionalText,
});
const LabelSchema = z.object({ name: z.string(), color: z.string() });
export const CommentSchema = z.object({
  id: z.union([z.string(), z.number()]),
  user: UserSchema,
  body: z.string(),
  created_at: z.string(),
}) satisfies z.ZodType<Comment>;
export const IssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: displayText,
  state: z.enum(["open", "closed"]),
  html_url: z.string(),
  user: UserSchema,
  created_at: z.string(),
  updated_at: z.string(),
  comments: z.union([z.number().int().nonnegative(), z.array(CommentSchema)]).optional(),
  labels: z.array(LabelSchema),
}) satisfies z.ZodType<Issue>;
const SecurityClassSchema = z.discriminatedUnion("configured", [
  z.strictObject({
    configured: z.literal(true),
    open: z.number().int().nonnegative(),
  }),
  z.strictObject({ configured: z.literal(false) }),
]);
const SecurityAlertsSchema = z
  .object({
    dependabot: SecurityClassSchema,
    codeScanning: SecurityClassSchema,
    secretScanning: SecurityClassSchema,
    totalOpen: z.number().int().nonnegative(),
  })
  .refine(
    (alerts) =>
      alerts.totalOpen ===
      [alerts.dependabot, alerts.codeScanning, alerts.secretScanning].reduce(
        (count, scanner) => count + (scanner.configured ? scanner.open : 0),
        0,
      ),
    "Security alert total does not match configured scanners",
  );
const CIStatusSchema = z.object({
  state: z.enum(["success", "failure", "pending"]),
  runs: z.array(
    z.object({
      name: z.string().nullable(),
      status: z.string(),
      elapsed: z.string(),
      conclusion: CheckSuiteConclusionSchema.nullable().transform((value) =>
        value === null ? undefined : value,
      ),
      logs: z.string().optional(),
    }),
  ),
  review_comment_count: z.number().int().nonnegative(),
  security_alerts: SecurityAlertsSchema,
});
const DiffFileSchema = z.object({
  file: z.string(),
  status: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  code: displayText,
});
const ActiveWorkIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED"]),
  url: z.string(),
});
const QCHealthSchema = z.object({
  global_status: z.enum(QC_DOCTOR_GLOBAL_STATUSES),
  source: z.enum(["local_doctor", "qc_doctor_check", "unavailable"]),
  source_detail: z.string(),
  findings: z.array(
    QCDoctorFindingSchema.extend({
      surface: z.union([
        QCDoctorFindingSchema.shape.surface,
        z.literal("doctor_command"),
        z.literal("qc-doctor"),
      ]),
    }),
  ),
  payload: QCDoctorPayloadSchema.optional(),
  error: z.string().optional(),
});
export const PullRequestSchema = IssueSchema.extend({
  diff: z.array(DiffFileSchema).optional(),
  ci_status: CIStatusSchema.optional(),
  is_draft: z.boolean().optional(),
  closing_issues: z.array(ActiveWorkIssueSchema).optional(),
  review_threads_truncated: z.boolean().optional(),
  qc_health: QCHealthSchema.optional(),
  base_branch: z.string().optional(),
  head_branch: z.string().optional(),
}) satisfies z.ZodType<PullRequest>;
export const PullRequestDetailSchema = PullRequestSchema.extend({
  ci_status: CIStatusSchema,
  diff: z.array(DiffFileSchema),
  is_draft: z.boolean(),
  closing_issues: z.array(ActiveWorkIssueSchema),
  closing_issue_claims_unverified: z.array(z.url()),
  review_threads_truncated: z.boolean(),
  qc_health: QCHealthSchema,
});
export type PullRequestDetail = z.infer<typeof PullRequestDetailSchema>;
export const RepoSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  full_name: z.string(),
  description: displayText,
  html_url: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
  stargazers_count: z.number().int().nonnegative(),
  language: displayText,
  owner: UserSchema,
  updated_at: z.string(),
  latest_commit_at: z.string().nullable(),
  topics: z.array(z.string()),
  open_issues_count: z.number().int().nonnegative(),
}) satisfies z.ZodType<Repo>;
export const RateLimitSchema = z.object({
  limit: z.number(),
  remaining: z.number(),
  reset: z.number(),
});
export const ReposResponseSchema = z.object({
  repos: z.array(RepoSchema),
  syncTimestamps: z.record(z.string(), z.string()),
  rateLimit: RateLimitSchema,
});
export const SyncLogSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  repo: z.string(),
  type: z.enum(["INFO", "SUCCESS", "WARNING", "ERROR", "304_HIT"]),
  message: z.string(),
  rateLimitRemaining: z.number(),
}) satisfies z.ZodType<SyncLog>;
export const ConfigResponseSchema = z.object({
  configured: z.boolean(),
  user: UserSchema.nullable(),
});
export const SyncResponseSchema = z.object({
  success: z.literal(true),
  lastSynced: z.string(),
});
export const TopicsResponseSchema = z.object({
  success: z.literal(true),
  topics: z.array(z.string()),
});
export const ReviewThreadSchema = z.object({
  id: z.string(),
  isOutdated: z.boolean(),
  path: z.string(),
  line: z.number().int().nullable(),
  startLine: z.number().int().nullable(),
  latestComment: CommentSchema.extend({ id: z.string() }).nullable(),
});
export type PRReviewThread = z.infer<typeof ReviewThreadSchema>;
export const BranchSummarySchema = z.object({
  name: z.string(),
  commit: z.object({ sha: z.string(), date: z.string() }),
});
const LocalCheckoutSchema = z.object({
  path: z.string(),
  repositoryFullName: z.string(),
  remoteName: z.string(),
  remoteUrl: z.string(),
  branch: z.string().nullable(),
  headSha: z.string(),
  dirty: z.boolean(),
  dirtyFiles: z.array(z.string()),
  untracked: z.boolean(),
  untrackedFiles: z.array(z.string()),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  detached: z.boolean(),
  orphaned: z.boolean(),
  worktree: z.boolean(),
  gitDir: z.string(),
  gitCommonDir: z.string(),
  unpushedCommits: z.array(z.object({ sha: z.string(), subject: z.string() })),
});
const WorkStateSchema = z.enum(["OPEN", "CLOSED", "MERGED"]);
const CheckStateSchema = z.enum(["success", "failure", "pending", "unknown"]);
const CheckFields = {
  checkState: CheckStateSchema,
  unresolvedReviewThreads: z.number().int().nonnegative(),
  reviewThreadsTruncated: z.boolean(),
  qc: QCHealthSchema,
};
const WorkPRSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  state: WorkStateSchema,
  headRefName: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  closingIssues: z.array(ActiveWorkIssueSchema),
  ...CheckFields,
});
const ResumePacketSchema = z.object({
  repository: z.string(),
  issue: ActiveWorkIssueSchema.nullable(),
  pullRequest: z.object({
    number: z.number().int().positive(),
    title: z.string(),
    url: z.string(),
    state: WorkStateSchema,
    draft: z.boolean(),
    headRefName: z.string(),
    headSha: z.string(),
    baseRefName: z.string(),
  }),
  local: LocalCheckoutSchema.nullable(),
  ...CheckFields,
  classification: z.enum([
    "ready",
    "active",
    "needs_local_reconciliation",
    "blocked_by_issue_or_pr",
    "waiting_for_ci_or_review",
    "ready_for_final_audit",
  ]),
});
export const ActiveWorkProjectionSchema = z.object({
  repository: z.string(),
  local: z.object({
    checkout: LocalCheckoutSchema.nullable(),
    scanRoots: z.array(z.string()),
    rootErrors: z.array(z.object({ path: z.string(), kind: z.string(), message: z.string() })),
    configError: z.object({ kind: z.string(), message: z.string() }).nullable(),
  }),
  qc: QCHealthSchema,
  activeWork: z.object({
    issues: z.array(ActiveWorkIssueSchema),
    pullRequests: z.array(WorkPRSchema),
  }),
  resumePackets: z.array(ResumePacketSchema),
}) satisfies z.ZodType<ActiveWorkProjection>;

const ErrorResponseSchema = z.object({ error: z.string() });
export async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const payload: unknown = await response.json().catch(() => undefined);
  const result = ErrorResponseSchema.safeParse(payload);
  return result.success ? result.data.error : fallback;
}

export async function readPayload<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) {
    throw new Error(
      await readErrorMessage(response, `${response.url} failed with HTTP ${response.status}`),
    );
  }
  const payload: unknown = await response.json();
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new Error(
      `Invalid response payload: ${result.error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "response"}: ${issue.message}`).join("; ")}`,
    );
  }
  return result.data;
}

export type CommentLoadResult =
  | { kind: "ready"; comments: Comment[] }
  | {
      kind: "unavailable";
      reason: "transport" | "http" | "invalid_payload";
      error: string;
    };

export async function readCommentsResult(request: Promise<Response>): Promise<CommentLoadResult> {
  let response: Response;
  try {
    response = await request;
  } catch (err) {
    return {
      kind: "unavailable",
      reason: "transport",
      error: `Failed to load comments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!response.ok) {
    return {
      kind: "unavailable",
      reason: "http",
      error: `Failed to load comments: Comments endpoint failed with ${response.status}`,
    };
  }
  try {
    return {
      kind: "ready",
      comments: await readPayload(response, z.array(CommentSchema)),
    };
  } catch (err) {
    return {
      kind: "unavailable",
      reason: "invalid_payload",
      error: `Failed to load comments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
