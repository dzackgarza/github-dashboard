import assert from "node:assert/strict";
import express from "express";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import pMap from "p-map";
import * as z from "zod";
import { assertValidProjectTopicName, deriveProjectTagsFromRepos } from "./src/utils/projectTopics";
import { classifyResumePacket, countUnresolvedReviewThreads, extractClosingIssueReferences } from "./src/lib/activeWork";
import {
  LocalCheckoutInventory,
  LocalCheckoutStatus,
  parseScanRootsConfig,
  scanLocalCheckouts,
} from "./src/server/localCheckouts";
import {
  CheckRunOutput,
  extractQCDoctorHealthFromCheckRuns,
  QCHealth,
  resolveQCHealthForProjection,
  unavailableQCHealth,
} from "./src/server/qcHealth";

dotenv.config();

function requireEnvVar(name: string): string {
  const value = process.env[name];
  assert(typeof value === "string" && value.trim().length > 0, `${name} is required in the process environment.`);
  return value;
}

function requirePort(name: string): number {
  const raw = requireEnvVar(name);
  const parsed = Number(raw);
  assert(Number.isInteger(parsed) && parsed > 0 && parsed < 65536, `${name} must be an integer between 1 and 65535.`);
  return parsed;
}

const PORT = requirePort("PORT");
const GITHUB_TOKEN = requireEnvVar("GITHUB_TOKEN");

const app = express();
app.use(express.json());



function asyncHandler(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => void handler(req, res).catch(next);
}

interface GithubUser {
  login: string;
  avatar_url: string;
  html_url?: string;
  name?: string;
}

interface RepoOwner {
  login: string;
}

interface RepositoryFromApi {
  id: number;
  name: string;
  full_name: string;
  description: string;
  html_url: string;
  private: boolean;
  archived: boolean;
  stargazers_count: number;
  language: string;
  owner: RepoOwner;
  updated_at: string;
  topics: string[];
  open_issues_count: number;
}

interface RepositoryForWorkspace extends RepositoryFromApi {
  latest_commit_at: string | null;
}

interface LabelFromApi {
  name: string;
  color: string;
}

interface UserFromApi {
  login: string;
  avatar_url: string;
}

interface IssueFromApi {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  user: UserFromApi;
  created_at: string;
  updated_at: string;
  comments: number;
  pull_request?: unknown;
  labels: LabelFromApi[];
}

interface PRFromApi {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  user: UserFromApi;
  created_at: string;
  updated_at: string;
  comments: number;
  labels: LabelFromApi[];
  review_comments: number;
  base: { ref: string; repo: { id: number; full_name: string } };
  head: { sha: string; ref: string };
}

interface BranchHeadCommit {
  name: string;
  commit: {
    sha: string;
    date: string;
  };
}

interface GraphqlErrorFromApi {
  message: string;
}

interface GraphqlEnvelope<T> {
  data?: T;
  errors?: GraphqlErrorFromApi[];
}

interface BranchRefsGraphqlData {
  repository: {
    refs: {
      pageInfo: {
        endCursor: string | null;
        hasNextPage: boolean;
      };
      nodes: BranchRefFromGraphql[];
    };
  } | null;
}

interface BranchRefFromGraphql {
  name: string;
  target: {
    __typename: string;
    oid?: string;
    committedDate?: string;
  } | null;
}

interface CommentFromApi {
  id: string | number;
  user: UserFromApi;
  body: string;
  created_at: string;
}

const CheckSuiteSchema = z.object({
  id: z.number().int().positive(),
  app: z.object({ name: z.string().min(1) }).nullable(),
  status: z.enum(["queued", "in_progress", "requested", "waiting", "pending", "completed"]),
  conclusion: z.enum(["action_required", "cancelled", "timed_out", "failure", "neutral", "skipped", "stale", "startup_failure", "success"]).nullable(),
}).refine((suite) => (suite.status === "completed") === (suite.conclusion !== null));
type CheckSuite = z.infer<typeof CheckSuiteSchema>;
const CheckSuitePageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_suites: z.array(CheckSuiteSchema),
});

interface DiffFileFromApi {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string | null;
}

interface ReviewThreadCommentAuthorFromApi {
  login: string;
  avatar_url: string;
  url?: string;
}

interface ReviewThreadCommentFromApi {
  id: string;
  body: string;
  createdAt: string;
  author: ReviewThreadCommentAuthorFromApi | null;
}

interface ReviewThreadFromApi {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
  comments: {
    nodes: ReviewThreadCommentFromApi[];
  };
}

interface PullRequestReviewThreadsGraphqlData {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: ReviewThreadFromApi[];
      };
    } | null;
  } | null;
}

interface ResolveReviewThreadPayload {
  resolveReviewThread: {
    thread: {
      id: string;
      isResolved: boolean;
    };
  };
}

interface GitFile {
  file: string;
  status: string;
  additions: number;
  deletions: number;
  code: string | null;
}

interface SyncLog {
  id: string;
  timestamp: string;
  repo: string;
  type: "INFO" | "SUCCESS" | "WARNING" | "ERROR" | "304_HIT";
  message: string;
  rateLimitRemaining: number;
}

interface GithubCacheEntry {
  etag: string | null;
  data: unknown;
  lastSynced: string;
}

function requireArray<T>(value: unknown, message: string): T[] {
  assert(Array.isArray(value), message);
  return value as T[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const syncLogs: SyncLog[] = [
  {
    id: "init",
    timestamp: new Date().toISOString(),
    repo: "System",
    type: "INFO",
    message: "GitHub PR & Issue Manager application initialized.",
    rateLimitRemaining: 5000
  }
];

let globalRateLimit = {
  limit: 5000,
  remaining: 5000,
  reset: Math.floor(Date.now() / 1000) + 3600
};

const serverRepoCache: Record<string, GithubCacheEntry> = {};
const USER_REPOS_CACHE_KEY = "user-repos";
const WORKSPACE_REPOS_CACHE_KEY = "workspace-repos";
const syncTimestamps: Record<string, string> = {};

function addLog(repo: string, type: SyncLog["type"], message: string) {
  const currentRateRemaining = globalRateLimit.remaining;
  syncLogs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    repo,
    type,
    message,
    rateLimitRemaining: currentRateRemaining
  });

  if (syncLogs.length > 200) {
    syncLogs.pop();
  }

}

async function githubFetch<T>(urlPath: string, etagKey?: string): Promise<{ data: T | undefined; status: number; headers: Headers }> {
  const url = `https://api.github.com${urlPath}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    "User-Agent": "GitHub-PR-Issue-Manager-Dashboard"
  };

  const cachedEtag = etagKey === undefined ? undefined : serverRepoCache[etagKey]?.etag;
  if (typeof cachedEtag === "string") {
    headers["If-None-Match"] = cachedEtag;
  }

  const response = await fetch(url, { headers });

  const limit = response.headers.get("x-ratelimit-limit");
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  if (limit) globalRateLimit.limit = Number(limit);
  if (remaining) globalRateLimit.remaining = Number(remaining);
  if (reset) globalRateLimit.reset = Number(reset);

  const payload = response.status === 304 ? void 0 : await response.json() as T;
  return {
    data: payload,
    status: response.status,
    headers: response.headers
  };
}

async function githubWrite<T>(method: "PUT" | "DELETE", urlPath: string, body: unknown): Promise<{ data: T | undefined; status: number; headers: Headers }> {
  const url = `https://api.github.com${urlPath}`;
  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  const limit = response.headers.get("x-ratelimit-limit");
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  if (limit) globalRateLimit.limit = Number(limit);
  if (remaining) globalRateLimit.remaining = Number(remaining);
  if (reset) globalRateLimit.reset = Number(reset);

  return {
    data: response.status === 204 ? void 0 : await response.json() as T,
    status: response.status,
    headers: response.headers
  };
}

async function githubGraphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ query, variables })
  });

  const limit = response.headers.get("x-ratelimit-limit");
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  if (limit) globalRateLimit.limit = Number(limit);
  if (remaining) globalRateLimit.remaining = Number(remaining);
  if (reset) globalRateLimit.reset = Number(reset);

  if (!response.ok) {
    throw new Error(`GitHub GraphQL request failed with status ${response.status}.`);
  }
  const payload = await response.json() as GraphqlEnvelope<T>;
  if (payload.errors && payload.errors.length > 0) {
    throw new Error(`GitHub GraphQL request failed: ${payload.errors.map((error) => error.message).join("; ")}`);
  }
  assert(payload.data, "GitHub GraphQL response data is missing.");
  return payload.data;
}

const BRANCH_HEADS_QUERY = `
  query BranchHeads($owner: String!, $name: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      refs(refPrefix: "refs/heads/", first: 100, after: $after) {
        pageInfo {
          endCursor
          hasNextPage
        }
        nodes {
          name
          target {
            __typename
            ... on Commit {
              oid
              committedDate
            }
          }
        }
      }
    }
  }
`;

const PULL_REQUEST_REVIEW_THREADS_QUERY = `
  query PullRequestReviewThreads($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100) {
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            startLine
            comments(first: 1) {
              nodes {
                id
                body
                createdAt
                author {
                  login
                  avatar_url: avatarUrl
                  url
                }
              }
            }
          }
        }
      }
    }
  }
`;

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation ResolveReviewThread($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

async function fetchBranchHeadCommits(fullName: string): Promise<BranchHeadCommit[]> {
  requireRepoFullName(fullName);
  const [owner, name] = fullName.split("/");
  const branches: BranchHeadCommit[] = [];
  let cursor = "";
  let hasNextPage = true;

  while (hasNextPage) {
    const variables: Record<string, string> = cursor.length > 0
      ? { owner, name, after: cursor }
      : { owner, name };
    const graphqlData: BranchRefsGraphqlData = await githubGraphql<BranchRefsGraphqlData>(BRANCH_HEADS_QUERY, variables);
    assert(graphqlData.repository, `GitHub repository ${fullName} was not found while reading branch heads.`);

    const pageBranches = graphqlData.repository.refs.nodes.map((branch): BranchHeadCommit => {
      assert(branch.target, `Branch ${branch.name} in ${fullName} has no target commit.`);
      assert(branch.target.__typename === "Commit", `Branch ${branch.name} in ${fullName} does not point at a commit.`);
      assert(typeof branch.target.oid === "string" && branch.target.oid.length > 0, `Branch ${branch.name} in ${fullName} is missing a commit oid.`);
      assert(typeof branch.target.committedDate === "string" && branch.target.committedDate.length > 0, `Branch ${branch.name} in ${fullName} is missing a commit date.`);
      return {
        name: branch.name,
        commit: {
          sha: branch.target.oid.slice(0, 8),
          date: branch.target.committedDate
        }
      };
    });
    branches.push(...pageBranches);

    const pageInfo = graphqlData.repository.refs.pageInfo;
    hasNextPage = pageInfo.hasNextPage;
    if (hasNextPage) {
      assert(typeof pageInfo.endCursor === "string" && pageInfo.endCursor.length > 0, `Branch pagination for ${fullName} reported another page without a cursor.`);
      cursor = pageInfo.endCursor;
    }
  }

  return branches;
}

function latestCommitTimestamp(branches: BranchHeadCommit[], fullName: string): string | null {



  if (branches.length === 0) return null;

  const timestamps = branches.map((branch) => {
    const parsed = Date.parse(branch.commit.date);
    assert(!Number.isNaN(parsed), `Branch ${branch.name} in ${fullName} has an invalid commit date.`);
    return parsed;
  });
  return new Date(Math.max(...timestamps)).toISOString();
}

function activeRepositoriesFromApi(repos: RepositoryFromApi[]): RepositoryFromApi[] {
  return repos.filter((repo) => !repo.archived);
}



function resolveReposForTopicMutation(
  reposResponse: { data: RepositoryFromApi[] | undefined; status: number; headers: Headers }
): RepositoryFromApi[] {
  if (reposResponse.status === 304) {
    const cachedRepos = serverRepoCache[USER_REPOS_CACHE_KEY]?.data;
    assert(Array.isArray(cachedRepos), "GitHub repository cache must be available before mutating a project topic.");
    return cachedRepos as RepositoryFromApi[];
  }

  const freshRepos = requireArray<RepositoryFromApi>(reposResponse.data, "GitHub repository list must be available before mutating a project topic.");
  const activeRepos = activeRepositoriesFromApi(freshRepos);
  cacheCommit(USER_REPOS_CACHE_KEY, activeRepos, reposResponse.headers);
  return activeRepos;
}

const REPO_ENRICHMENT_CONCURRENCY = 4;

async function normalizeRepositoriesForWorkspace(repos: RepositoryFromApi[]): Promise<RepositoryForWorkspace[]> {
  const enriched = await pMap(
    activeRepositoriesFromApi(repos),
    async (repo): Promise<RepositoryForWorkspace> => {
      assert(Number.isSafeInteger(repo.open_issues_count) && repo.open_issues_count >= 0, `Repository ${repo.full_name} must report a nonnegative open-issue count.`);
      const branchHeads = await fetchBranchHeadCommits(repo.full_name);
      return {
        ...repo,
        latest_commit_at: latestCommitTimestamp(branchHeads, repo.full_name)
      };
    },
    { concurrency: REPO_ENRICHMENT_CONCURRENCY }
  );

  return enriched.sort((left, right) => {
    if (left.latest_commit_at === right.latest_commit_at) return left.full_name.localeCompare(right.full_name);
    if (left.latest_commit_at === null) return 1;
    if (right.latest_commit_at === null) return -1;
    return Date.parse(right.latest_commit_at) - Date.parse(left.latest_commit_at);

  });
}

function requireRepoFullName(value: unknown): string {
  assert(typeof value === "string" && value.includes("/"), "Repository full name must be in owner/name form.");
  return value;
}


function parseOptionalRouteNumber(raw: string): number | undefined {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : void 0;
}

function cacheCommit<T>(key: string, data: T, headers: Headers): void {
  serverRepoCache[key] = {
    etag: headers.get("etag"),
    data,
    lastSynced: new Date().toISOString()
  };

}

function updateCachedRepoTopics(fullName: string, topics: string[]): void {
  [USER_REPOS_CACHE_KEY, WORKSPACE_REPOS_CACHE_KEY]
    .map((cacheKey) => serverRepoCache[cacheKey])
    .filter((cached): cached is GithubCacheEntry => cached !== undefined)
    .forEach((cached) => {
      assert(Array.isArray(cached.data), "Cached repository data must be an array.");
      const repos = cached.data as RepositoryFromApi[];
      const index = repos.findIndex((repo) => repo.full_name === fullName);
      if (index !== -1) {
        repos[index] = { ...repos[index], topics };
        cached.data = repos;
        cached.lastSynced = new Date().toISOString();
      }

    });

}


interface GraphQLIssueNode {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
}

interface GraphQLReviewThreadNode {
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
}

interface GraphQLPRNode {
  number: number;
  title: string;
  body: string;
  url: string;
  isDraft: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  createdAt: string;
  updatedAt: string;
  closingIssuesReferences: {
    nodes: GraphQLIssueNode[];
  };
  reviewThreads: {
    nodes: GraphQLReviewThreadNode[];
    pageInfo: {
      hasNextPage: boolean;
    };
  };
  statusCheckRollup: {
    state: string;
  } | null;
}

interface ActiveWorkGraphQLResponse {
  repository: {
    issues: {
      nodes: GraphQLIssueNode[];
    };
    pullRequests: {
      nodes: GraphQLPRNode[];
    };
  } | null;
}

function getLocalCheckoutInventory(): LocalCheckoutInventory {
  return scanLocalCheckouts(parseScanRootsConfig(process.env.GITHUB_DASHBOARD_SCAN_ROOTS));
}

function mapGraphQLCheckState(state: string | null | undefined): "success" | "failure" | "pending" | "unknown" {
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  if (state === "PENDING" || state === "EXPECTED") return "pending";
  return "unknown";
}

async function fetchCheckRunsForSha(fullName: string, sha: string): Promise<CheckRunOutput[]> {
  const { data, status } = await githubFetch<{ check_runs?: CheckRunOutput[] }>(`/repos/${fullName}/commits/${sha}/check-runs?per_page=100`);
  if (status !== 200) {
    throw new Error(`GitHub check runs request failed for ${fullName}@${sha} with status ${status}.`);
  }
  return Array.isArray(data?.check_runs) ? data.check_runs : [];
}

async function fetchRepositoryActiveWork(owner: string, repo: string) {
  const query = `
    query RepositoryActiveWork($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        issues(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes {
            number
            title
            state
            url
          }
        }
        pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes {
            number
            title
            body
            url
            isDraft
            state
            headRefName
            headRefOid
            baseRefName
            createdAt
            updatedAt
            closingIssuesReferences(first: 20) {
              nodes {
                number
                title
                state
                url
              }
            }
            reviewThreads(first: 100) {
              nodes {
                isResolved
                isOutdated
                path
                line
              }
              pageInfo {
                hasNextPage
              }
            }
            statusCheckRollup {
              state
            }
          }
        }
      }
    }
  `;

  const data = await githubGraphql<ActiveWorkGraphQLResponse>(query, { owner, repo });
  if (!data.repository) {
    throw new Error(`GitHub repository ${owner}/${repo} was not found by GraphQL.`);
  }
  return data.repository;
}

function matchCheckout(inventory: LocalCheckoutInventory | null, fullName: string): LocalCheckoutStatus | null {
  return inventory?.checkouts.find((checkout) => checkout.repositoryFullName === fullName) ?? null;
}

function summarizeLocalForClassification(checkout: LocalCheckoutStatus | null) {
  return {
    exists: checkout !== null,
    dirty: checkout?.dirty ?? false,
    untracked: checkout?.untracked ?? false,
    ahead: checkout?.ahead ?? 0,
    behind: checkout?.behind ?? 0,
    detached: checkout?.detached ?? false,
    orphaned: checkout?.orphaned ?? false,
    unpushedCommitCount: checkout?.unpushedCommits.length ?? 0,
  };
}

app.get("/api/github/config", asyncHandler(async (_req, res) => {
  const { data, status } = await githubFetch<GithubUser>("/user");

  if (status === 200 && data) {
    addLog("System", "SUCCESS", `Token validated successfully. Connected as @${data.login}.`);
    return res.json({
      configured: true,
      user: {
        login: data.login,
        avatar_url: data.avatar_url,
        html_url: data.html_url,
        name: data.name
      },
      message: "Successfully synchronized with GitHub."
    });
  }

  addLog("System", "ERROR", `GitHub token validation failed with status ${status}.`);
  return res.status(status).json({ error: `GitHub token validation failed with status ${status}.` });
}));

app.get("/api/github/repos", asyncHandler(async (_req, res) => {
  const rawRepoCache = serverRepoCache[USER_REPOS_CACHE_KEY];
  const workspaceRepoCache = serverRepoCache[WORKSPACE_REPOS_CACHE_KEY];

  const { data, status, headers } = await githubFetch<RepositoryFromApi[]>("/user/repos?per_page=100&sort=updated", USER_REPOS_CACHE_KEY);

  if (status === 304) {
    if (workspaceRepoCache) {
      assert(Array.isArray(workspaceRepoCache.data), "Cached workspace repository data must be an array.");
      const cachedRepos = workspaceRepoCache.data as RepositoryForWorkspace[];
      return res.json({
        repos: cachedRepos,
        projectTags: deriveProjectTagsFromRepos(cachedRepos),
        syncTimestamps,
        rateLimit: globalRateLimit
      });
    }

    assert(rawRepoCache && Array.isArray(rawRepoCache.data), "Cached GitHub repository data must be available after a 304 response.");
    const workspaceRepos = await normalizeRepositoriesForWorkspace(rawRepoCache.data as RepositoryFromApi[]);
    serverRepoCache[WORKSPACE_REPOS_CACHE_KEY] = {
      etag: rawRepoCache.etag,
      data: workspaceRepos,
      lastSynced: new Date().toISOString()
    };
    return res.json({
      repos: workspaceRepos,
      projectTags: deriveProjectTagsFromRepos(workspaceRepos),
      syncTimestamps,
      rateLimit: globalRateLimit
    });
  }

  if (status === 200 && data) {
    const activeRepos = activeRepositoriesFromApi(requireArray<RepositoryFromApi>(data, "GitHub repository list must be an array."));
    cacheCommit(USER_REPOS_CACHE_KEY, activeRepos, headers);
    const workspaceRepos = await normalizeRepositoriesForWorkspace(activeRepos);
    cacheCommit(WORKSPACE_REPOS_CACHE_KEY, workspaceRepos, headers);

    workspaceRepos.forEach((repo) => {
      syncTimestamps[repo.full_name] = new Date().toISOString();

    });

    addLog("All Repos list", "SUCCESS", `Fetched ${workspaceRepos.length} repositories from live GitHub API with branch-head commit activity.`);
    return res.json({
      repos: workspaceRepos,
      projectTags: deriveProjectTagsFromRepos(workspaceRepos),
      syncTimestamps,
      rateLimit: globalRateLimit
    });
  }

  addLog("All Repos list", "ERROR", `GitHub repositories request failed with status ${status}.`);
  return res.status(status).json({ error: `GitHub repositories request failed with status ${status}.` });
}));

app.post("/api/github/repos/:owner/:repo/sync", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKeyIssues = `issues-${fullName}`;
  const cacheKeyPrs = `prs-${fullName}`;

  const issueRes = await githubFetch<IssueFromApi[]>(`/repos/${fullName}/issues?state=open&per_page=50`, cacheKeyIssues);
  const prsRes = await githubFetch<PRFromApi[]>(`/repos/${fullName}/pulls?state=open&per_page=50`, cacheKeyPrs);

  if (issueRes.status !== 200 && issueRes.status !== 304) {
    return res.status(issueRes.status).json({ error: `GitHub issues sync failed with status ${issueRes.status}.` });
  }
  if (prsRes.status !== 200 && prsRes.status !== 304) {
    return res.status(prsRes.status).json({ error: `GitHub pull requests sync failed with status ${prsRes.status}.` });
  }

  const issues = requireArray<IssueFromApi>(
    issueRes.status === 304 ? serverRepoCache[cacheKeyIssues]?.data : issueRes.data,
    "GitHub issue list must be an array."
  );
  const prs = requireArray<PRFromApi>(
    prsRes.status === 304 ? serverRepoCache[cacheKeyPrs]?.data : prsRes.data,
    "GitHub PR list must be an array."
  );

  if (issueRes.status === 200) {
    cacheCommit(cacheKeyIssues, issues, issueRes.headers);
    addLog(fullName, "SUCCESS", "Synchronized issues.");
  } else {
    addLog(fullName, "304_HIT", "Issues delta check: returned 304 Not Modified.");
  }
  if (prsRes.status === 200) {
    cacheCommit(cacheKeyPrs, prs, prsRes.headers);
    addLog(fullName, "SUCCESS", "Synchronized pull requests.");
  } else {
    addLog(fullName, "304_HIT", "Pull requests delta check: returned 304 Not Modified.");
  }

  syncTimestamps[fullName] = new Date().toISOString();

  return res.json({
    success: true,
    lastSynced: syncTimestamps[fullName],
    message: "Live API synchronization performed cleanly with conditional ETags."
  });
}));

app.get("/api/github/repos/:owner/:repo/issues", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKey = `issues-${fullName}`;
  const cached = serverRepoCache[cacheKey];

  const { data, status, headers } = await githubFetch<IssueFromApi[]>(`/repos/${fullName}/issues?state=open&per_page=50`, cacheKey);
  let finalIssues: IssueFromApi[] = [];

  if (status === 304 && cached) {
    const cachedIssues = requireArray<IssueFromApi>(cached.data, "Cached issue data must be an array.");
    addLog(fullName, "304_HIT", `Issues list (cached ETag hit). Served ${cachedIssues.length} issues.`);
    finalIssues = cachedIssues;
  } else if (status === 200 && data) {
    const freshIssues = requireArray<IssueFromApi>(data, "GitHub issue list must be an array.");
    cacheCommit(cacheKey, freshIssues, headers);
    addLog(fullName, "INFO", `Served ${freshIssues.length} issues from GitHub. Saved to conditional buffer.`);
    finalIssues = freshIssues;
  } else {
    addLog(fullName, "ERROR", `GitHub issues request failed with status ${status}.`);
    return res.status(status).json({ error: `GitHub issues request failed with status ${status}.` });
  }

  const issuesOnly = finalIssues.filter((item) => item.pull_request === undefined);
  return res.json(issuesOnly);
}));

app.get("/api/github/repos/:owner/:repo/prs", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKey = `prs-${fullName}`;
  const cached = serverRepoCache[cacheKey];

  const { data, status, headers } = await githubFetch<PRFromApi[]>(`/repos/${fullName}/pulls?state=open&per_page=50`, cacheKey);
  let finalPrs: PRFromApi[] = [];

  if (status === 304 && cached) {
    const cachedPrs = requireArray<PRFromApi>(cached.data, "Cached PR data must be an array.");
    addLog(fullName, "304_HIT", `Pull requests (cached ETag hit). Served ${cachedPrs.length} items from memory.`);
    finalPrs = cachedPrs;
  } else if (status === 200 && data) {
    const freshPrs = requireArray<PRFromApi>(data, "GitHub PR list must be an array.");
    cacheCommit(cacheKey, freshPrs, headers);
    addLog(fullName, "INFO", `Served ${freshPrs.length} pull requests from GitHub.`);
    finalPrs = freshPrs;
  } else {
    addLog(fullName, "ERROR", `GitHub pull requests request failed with status ${status}.`);
    return res.status(status).json({ error: `GitHub pull requests request failed with status ${status}.` });
  }

  return res.json(finalPrs);
}));

app.get("/api/github/repos/:owner/:repo/branches", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKey = `branches-${fullName}`;

  const finalBranches = await fetchBranchHeadCommits(fullName);
  serverRepoCache[cacheKey] = {
    etag: null,
    data: finalBranches,
    lastSynced: new Date().toISOString()
  };
  return res.json(finalBranches);
}));

app.get("/api/github/repos/:owner/:repo/issues/:number", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const issueNumber = parseOptionalRouteNumber(number);
  if (issueNumber === undefined) {
    return res.status(400).json({ error: "Issue number must be a positive integer." });
  }

  const singleIssueRes = await githubFetch<IssueFromApi>(`/repos/${fullName}/issues/${issueNumber}`);
  if (singleIssueRes.status !== 200 || !singleIssueRes.data) {
    return res.status(singleIssueRes.status).json({ error: `GitHub issue request failed with status ${singleIssueRes.status}.` });
  }

  if (singleIssueRes.data.pull_request !== undefined) {
    return res.status(400).json({ error: "Requested resource is a pull request, not an issue." });
  }

  return res.json(singleIssueRes.data);
}));

app.get("/api/github/repos/:owner/:repo/prs/:number", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "Pull request number must be a positive integer." });
  }

  const singlePRRes = await githubFetch<PRFromApi>(`/repos/${fullName}/pulls/${prNumber}`);
  if (singlePRRes.status !== 200 || !singlePRRes.data) {
    return res.status(singlePRRes.status).json({ error: `GitHub PR request failed with status ${singlePRRes.status}.` });
  }

  return res.json(singlePRRes.data);
}));

app.get("/api/github/repos/:owner/:repo/issues/:number/comments", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const issueNumber = parseOptionalRouteNumber(number);
  if (issueNumber === undefined) {
    return res.status(400).json({ error: "Issue number must be a positive integer." });
  }

  const cacheKey = `comments-${fullName}-${issueNumber}`;
  const cached = serverRepoCache[cacheKey];

  const { data, status, headers } = await githubFetch<CommentFromApi[]>(`/repos/${fullName}/issues/${issueNumber}/comments`, cacheKey);
  if (status === 304 && cached) {
    const cachedComments = requireArray<CommentFromApi>(cached.data, "Cached comments data must be an array.");
    return res.json(cachedComments);
  }

  if (status === 200 && data) {
    const freshComments = requireArray<CommentFromApi>(data, "GitHub comments response must be an array.");
    cacheCommit(cacheKey, freshComments, headers);
    return res.json(freshComments);
  }

  return res.status(status).json({ error: `GitHub comments request failed with status ${status}.` });
}));

app.post("/api/github/repos/:owner/:repo/issues/:number/comments", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const issueNumber = parseOptionalRouteNumber(number);
  if (issueNumber === undefined) {
    return res.status(400).json({ error: "Issue number must be a positive integer." });
  }

  const requestBody: unknown = req.body;
  const body = isRecord(requestBody) ? requestBody.body : void 0;
  if (typeof body !== "string" || body.trim() === "") {
    return res.status(400).json({ error: "Empty comment body prohibited." });
  }

  const url = `https://api.github.com/repos/${fullName}/issues/${issueNumber}/comments`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github.v3+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ body })
  });

  if (response.status === 201) {
    const data = await response.json() as CommentFromApi;
    addLog(fullName, "SUCCESS", `Comment posted successfully to live GitHub on item #${issueNumber}.`);
    delete serverRepoCache[`comments-${fullName}-${issueNumber}`];
    return res.json(data);
  }

  const errTxt = await response.text();
  addLog(fullName, "ERROR", `Failed to post comment to live GitHub. Status code: ${response.status}.`);
  return res.status(response.status).json({ error: errTxt });
}));

app.get("/api/github/repos/:owner/:repo/prs/:number/review-threads", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const { number } = req.params;
  requireRepoFullName(`${owner}/${repo}`);
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "PR number must be a positive integer." });
  }

  const data = await githubGraphql<PullRequestReviewThreadsGraphqlData>(PULL_REQUEST_REVIEW_THREADS_QUERY, {
    owner,
    name: repo,
    number: prNumber
  });

  const reviewThreads = data.repository?.pullRequest?.reviewThreads?.nodes;
  assert(Array.isArray(reviewThreads), `Pull request review threads response was not an array for #${number}.`);

  const unresolved = reviewThreads
    .filter((thread) => !thread.isResolved)
    .map((thread) => {
      const firstComment = thread.comments?.nodes?.[0];
      if (firstComment?.author) {
        assert(typeof firstComment.author.avatar_url === "string", "Review thread author must include an avatar URL.");
      }

      return {
        id: thread.id,
        isOutdated: thread.isOutdated,
        path: thread.path,
        line: thread.line,
        startLine: thread.startLine,
        latestComment: firstComment
          ? {
              id: firstComment.id,
              body: firstComment.body,
              created_at: firstComment.createdAt,
              user: firstComment.author
                ? {
                    login: firstComment.author.login,
                    avatar_url: firstComment.author.avatar_url,
                    html_url: firstComment.author.url
                  }
                : {
                    login: "Unknown",
                    avatar_url: "",
                    html_url: ""
                  }
            }
          : null
      };
    });

  return res.json(unresolved);
}));

app.post("/api/github/repos/:owner/:repo/prs/:number/review-threads/resolve", asyncHandler(async (req, res) => {
  const { number } = req.params;
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "PR number must be a positive integer." });
  }

  const requestBody: unknown = req.body;
  const threadId = isRecord(requestBody) ? requestBody.threadId : void 0;
  if (typeof threadId !== "string" || threadId.trim().length === 0) {
    return res.status(400).json({ error: "A non-empty threadId is required." });
  }

  const data = await githubGraphql<ResolveReviewThreadPayload>(RESOLVE_REVIEW_THREAD_MUTATION, {
    threadId
  });

  return res.json({
    id: data.resolveReviewThread.thread.id,
    isResolved: data.resolveReviewThread.thread.isResolved
  });
}));



function fetchSucceeded<T>(result: { data: T | undefined; status: number }): result is { data: T; status: number } {
  return result.status === 200 && result.data !== undefined;
}

type SecurityClassState =
  | { configured: true; open: number }
  | { configured: false };

interface SecurityAlertsSummary {
  dependabot: SecurityClassState;
  codeScanning: SecurityClassState;
  secretScanning: SecurityClassState;
  totalOpen: number;
}

function explicitlyDisabled(result: { data: UntrustedGithubTelemetry; status: number; headers: Headers }, messages: readonly string[]): boolean {
  return (result.status === 403 || result.status === 404)
    && result.headers.get("x-ratelimit-remaining") !== "0"
    && !result.headers.has("retry-after")
    && isRecord(result.data)
    && typeof result.data.message === "string"
    && messages.includes(result.data.message);
}

function matchesSecurityPageLocation(candidate: URL, endpoint: URL, numericPath: string): boolean {
  return candidate.origin === endpoint.origin
    && (candidate.pathname === endpoint.pathname || candidate.pathname === numericPath)
    && !candidate.username && !candidate.password && !candidate.hash;
}

function matchesSecurityPageQuery(candidate: URL): boolean {
  const params = candidate.searchParams;
  return params.getAll("state").length === 1
    && params.get("state") === "open"
    && [...params.keys()].every(key => ["state", "per_page", "page", "after", "before"].includes(key));
}

function parseNextSecurityPage(value: string, endpoint: URL, numericPath: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const candidate = new URL(value);
  if (!matchesSecurityPageLocation(candidate, endpoint, numericPath)) return undefined;
  if (!matchesSecurityPageQuery(candidate)) return undefined;
  candidate.pathname = endpoint.pathname;
  candidate.searchParams.sort();
  return candidate;
}

function nextSecurityPage(link: string | null, endpoint: URL, numericPath: string): URL | null | undefined {
  if (link === null) return null;
  let next: URL | null = null;
  for (const entry of link.split(",")) {
    const match = /^<([^>]+)>;\s*rel="(next|prev|first|last)"$/.exec(entry.trim());
    if (!match) return undefined;
    if (match[2] !== "next") continue;
    if (next !== null) return undefined;
    const candidate = parseNextSecurityPage(match[1], endpoint, numericPath);
    if (candidate === undefined) return undefined;
    next = candidate;
  }
  return next;
}

type UntrustedGithubTelemetry = unknown;

function recordSecurityAlertNumbers(data: UntrustedGithubTelemetry, numbers: Set<number>): boolean {
  if (!Array.isArray(data)) return false;
  for (const alert of data) {
    if (!isRecord(alert) || typeof alert.number !== "number") return false;
    const number = alert.number;
    if (!Number.isSafeInteger(number) || number <= 0 || numbers.has(number)) return false;
    numbers.add(number);
  }
  return true;
}

type SecurityPageResponse = Awaited<ReturnType<typeof githubFetch<UntrustedGithubTelemetry>>>;

async function fetchSecurityPage(page: URL): Promise<SecurityPageResponse | undefined> {
  try {
    return await githubFetch<UntrustedGithubTelemetry>(page.pathname + page.search);
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function recordSecurityPage(response: SecurityPageResponse, numbers: Set<number>, endpoint: URL, numericPath: string): URL | null | undefined {
  if (response.status !== 200 || !recordSecurityAlertNumbers(response.data, numbers)) return undefined;
  return nextSecurityPage(response.headers.get("link"), endpoint, numericPath);
}

async function loadSecurityAlerts(fullName: string, repoId: number, scanner: string, disabledMessages: readonly string[]): Promise<SecurityClassState | undefined> {
  const endpoint = new URL(`https://api.github.com/repos/${fullName}/${scanner}/alerts?state=open&per_page=100`);
  endpoint.searchParams.sort();
  const numericPath = `/repositories/${repoId}/${scanner}/alerts`;
  let page: URL | null = endpoint;
  const visited = new Set<string>();
  const numbers = new Set<number>();
  while (page !== null) {
    if (visited.has(page.href)) return undefined;
    visited.add(page.href);
    const response = await fetchSecurityPage(page);
    if (response === undefined) return undefined;
    if (visited.size === 1 && explicitlyDisabled(response, disabledMessages)) {
      return { configured: false };
    }
    const next = recordSecurityPage(response, numbers, endpoint, numericPath);
    if (next === undefined) return undefined;
    page = next;
  }
  return { configured: true, open: numbers.size };
}

function openCount(state: SecurityClassState): number {
  return state.configured ? state.open : 0;
}

interface PrCiStatus {
  state: "success" | "failure" | "pending";
  runs: { name: string | null; status: string; elapsed: string; conclusion: string | null | undefined }[];
  security_alerts: SecurityAlertsSummary;
}

const passingCheckConclusions = new Set(["success", "neutral", "skipped"]);

function checkSuiteState(suite: CheckSuite): PrCiStatus["state"] {
  if (suite.conclusion === null) return "pending";
  return passingCheckConclusions.has(suite.conclusion) ? "success" : "failure";
}

function summarizeCheckSuites(checkSuites: CheckSuite[]): Pick<PrCiStatus, "state" | "runs"> {
  const runs = checkSuites.map((suite) => ({
    name: suite.app === null ? null : suite.app.name,
    status: suite.status,
    elapsed: "Active sync",
    conclusion: suite.conclusion
  }));
  const states = checkSuites.map(checkSuiteState);
  if (states.includes("failure")) return { state: "failure", runs };
  if (states.length === 0 || states.includes("pending")) return { state: "pending", runs };
  return { state: "success", runs };
}

async function loadCheckSuitePage(fullName: string, headSha: string, page: number) {
  const response = await githubFetch<UntrustedGithubTelemetry>(`/repos/${fullName}/commits/${headSha}/check-suites?per_page=100&page=${page}`);
  if (!fetchSucceeded(response)) return undefined;
  const parsed = CheckSuitePageSchema.safeParse(response.data);
  return parsed.success ? parsed.data : undefined;
}

async function loadCheckSuites(fullName: string, headSha: string): Promise<CheckSuite[] | undefined> {
  const first = await loadCheckSuitePage(fullName, headSha, 1);
  if (first === undefined) return undefined;
  const suites = [...first.check_suites];
  for (let page = 2; page <= Math.ceil(first.total_count / 100); page += 1) {
    const next = await loadCheckSuitePage(fullName, headSha, page);
    if (next === undefined || next.total_count !== first.total_count) return undefined;
    suites.push(...next.check_suites);
  }
  const ids = new Set(suites.map((suite) => suite.id));
  if (suites.length !== first.total_count || ids.size !== suites.length) return undefined;
  return suites;
}

async function loadPrCiStatus(fullName: string, repoId: number, headSha: string): Promise<PrCiStatus | undefined> {
  const [dependabot, codeScanning, secretScanning, checkSuites] = await Promise.all([
    loadSecurityAlerts(fullName, repoId, "dependabot", ["Dependabot alerts are disabled for this repository."]),
    loadSecurityAlerts(fullName, repoId, "code-scanning", [
      "Code scanning is not enabled for this repository.",
      "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings."
    ]),
    loadSecurityAlerts(fullName, repoId, "secret-scanning", ["Secret scanning is disabled on this repository."]),
    loadCheckSuites(fullName, headSha)
  ]);

  if (checkSuites === undefined || dependabot === undefined || codeScanning === undefined || secretScanning === undefined) {
    return undefined;
  }

  return {
    ...summarizeCheckSuites(checkSuites),
    security_alerts: {
      dependabot,
      codeScanning,
      secretScanning,
      totalOpen: openCount(dependabot) + openCount(codeScanning) + openCount(secretScanning)
    }
  };
}


function buildPrDetailPayload(prNumber: number, pr: PRFromApi, prFiles: DiffFileFromApi[], ciStatus: PrCiStatus) {
  const diff = prFiles.map((file) => ({
    file: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    code: file.patch === undefined ? null : file.patch
  } satisfies GitFile));

  return {
    number: prNumber,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    html_url: pr.html_url,
    user: pr.user,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    labels: pr.labels,
    base_branch: pr.base.ref,
    head_branch: pr.head.ref,
    diff,
    ci_status: {
      state: ciStatus.state,
      runs: ciStatus.runs,
      review_comment_count: pr.review_comments,
      security_alerts: ciStatus.security_alerts
    }
  };
}

app.get("/api/github/repos/:owner/:repo/prs/:number/details", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "Pull request number must be a positive integer." });
  }

  const prDetailsRes = await githubFetch<PRFromApi>(`/repos/${fullName}/pulls/${prNumber}`);
  const filesRes = await githubFetch<DiffFileFromApi[]>(`/repos/${fullName}/pulls/${prNumber}/files`);

  if (!fetchSucceeded(prDetailsRes) || !fetchSucceeded(filesRes)) {
    addLog(fullName, "ERROR", `GitHub PR detail request failed for #${number}.`);
    return res.status(502).json({ error: "GitHub PR detail request failed." });
  }

  if (!Number.isSafeInteger(prDetailsRes.data.review_comments) || prDetailsRes.data.review_comments < 0) {
    return res.status(502).json({ error: "GitHub PR detail response lacks a valid review-comment count." });
  }
  const headSha = prDetailsRes.data.head?.sha;
  assert(typeof headSha === "string" && headSha.length > 0, "GitHub pull request response must include head.sha.");

  const baseRepo = prDetailsRes.data.base.repo;
  if (!baseRepo || !Number.isSafeInteger(baseRepo.id) || baseRepo.id <= 0
    || typeof baseRepo.full_name !== "string" || baseRepo.full_name.toLowerCase() !== fullName.toLowerCase()) {
    return res.status(502).json({ error: "GitHub PR detail request failed due to unavailable check or security endpoints." });
  }
  const ciStatus = await loadPrCiStatus(fullName, baseRepo.id, headSha);
  if (ciStatus === undefined) {
    addLog(fullName, "ERROR", `GitHub security or check suite lookup failed for #${number}.`);
    return res.status(502).json({ error: "GitHub PR detail request failed due to unavailable check or security endpoints." });
  }

  const prFiles = requireArray<DiffFileFromApi>(filesRes.data, "PR file list must be an array.");
  return res.json(buildPrDetailPayload(Number(number), prDetailsRes.data, prFiles, ciStatus));
}));

app.get("/api/github/projects", asyncHandler(async (_req, res) => {
  const cached = serverRepoCache[USER_REPOS_CACHE_KEY];

  const { data, status, headers } = await githubFetch<RepositoryFromApi[]>("/user/repos?per_page=100&sort=updated", USER_REPOS_CACHE_KEY);

  if (status === 304 && cached) {
    assert(Array.isArray(cached.data), "Cached repository data must be an array.");
    return res.json(deriveProjectTagsFromRepos(cached.data as RepositoryFromApi[]));
  }

  if (status === 200 && data) {
    const repos = requireArray<RepositoryFromApi>(data, "GitHub repository list must be an array.");
    const activeRepos = activeRepositoriesFromApi(repos);
    cacheCommit(USER_REPOS_CACHE_KEY, activeRepos, headers);
    return res.json(deriveProjectTagsFromRepos(activeRepos));
  }

  return res.status(status).json({ error: `GitHub repository topics request failed with status ${status}.` });
}));

app.put("/api/github/repos/:owner/:repo/topics", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const requestBody: unknown = req.body;
  const topics = isRecord(requestBody) ? requestBody.topics : void 0;
  assert(Array.isArray(topics), "Repository topic update requires a topics array.");
  topics.forEach((topic) => {
    assert(typeof topic === "string", "Repository topics must be strings.");
    assertValidProjectTopicName(topic);

  });

  const response = await githubWrite<{ names: string[] }>("PUT", `/repos/${fullName}/topics`, { names: topics });
  if (response.status !== 200 || !response.data) {
    return res.status(response.status).json({ error: `GitHub topic update failed with status ${response.status}.` });
  }

  updateCachedRepoTopics(fullName, response.data.names);
  syncTimestamps[fullName] = new Date().toISOString();
  addLog(fullName, "SUCCESS", `Updated GitHub repository topics to: ${JSON.stringify(response.data.names)}.`);
  return res.json({ success: true, topics: response.data.names });
}));

app.delete("/api/github/projects/:topic", asyncHandler(async (req, res) => {
  const { topic } = req.params;
  assertValidProjectTopicName(topic);

  const reposResponse = await githubFetch<RepositoryFromApi[]>("/user/repos?per_page=100&sort=updated", USER_REPOS_CACHE_KEY);
  if (reposResponse.status !== 304 && !(reposResponse.status === 200 && reposResponse.data)) {
    return res.status(reposResponse.status).json({ error: `GitHub repository topics request failed with status ${reposResponse.status}.` });
  }

  const repos = resolveReposForTopicMutation(reposResponse);

  const reposWithTopic = repos.filter((repo) => repo.topics.includes(topic));
  const updatedRepos = await pMap(
    reposWithTopic,
    async (repo): Promise<string> => {
      const nextTopics = repo.topics.filter((entry) => entry !== topic);
      const writeResponse = await githubWrite<{ names: string[] }>("PUT", `/repos/${repo.full_name}/topics`, { names: nextTopics });
      assert(
        writeResponse.status === 200 && writeResponse.data,
        `GitHub topic deletion failed for ${repo.full_name} with status ${writeResponse.status}.`
      );
      updateCachedRepoTopics(repo.full_name, writeResponse.data.names);
      syncTimestamps[repo.full_name] = new Date().toISOString();
      return repo.full_name;
    },
    { concurrency: REPO_ENRICHMENT_CONCURRENCY }
  );

  addLog("Projects", "SUCCESS", `Removed GitHub topic ${topic} from ${updatedRepos.length} repositories.`);
  return res.json({ success: true, topic, reposUpdated: updatedRepos });
}));

app.get("/api/github/rate-limit_status", (_req, res) => {
  return res.json(globalRateLimit);
});

app.get("/api/github/sync-logs", (_req, res) => {
  return res.json(syncLogs);
});

app.get("/api/local/checkouts", (req, res) => {
  try {
    return res.json(getLocalCheckoutInventory());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addLog("Local checkouts", "ERROR", message);
    return res.status(500).json({
      error: {
        kind: "local_checkout_config_error",
        message,
      },
    });
  }
});

app.get("/api/github/repos/:owner/:repo/active-work", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = `${owner}/${repo}`;

  let inventory: LocalCheckoutInventory | null = null;
  let localConfigError: { kind: string; message: string } | null = null;
  try {
    inventory = getLocalCheckoutInventory();
  } catch (error) {
    localConfigError = {
      kind: "local_checkout_config_error",
      message: error instanceof Error ? error.message : String(error),
    };
    addLog(fullName, "ERROR", localConfigError.message);
  }

  try {
    const repository = await fetchRepositoryActiveWork(owner, repo);
    const checkout = matchCheckout(inventory, fullName);
    const issueByNumber = new Map(repository.issues.nodes.map((issue) => [issue.number, issue]));
    const enrichedPullRequests = [];
    const resumePackets = [];
    const localQCHealth = checkout ? resolveQCHealthForProjection(fullName, checkout, []) : null;
    let repositoryQCHealth = localQCHealth
      ?? unavailableQCHealth(fullName, "No qc-doctor check output or local ai-review-ci doctor payload was available.");

    for (const pr of repository.pullRequests.nodes) {
      const checkRuns = await fetchCheckRunsForSha(fullName, pr.headRefOid);
      const qcFromCheck = checkout ? null : extractQCDoctorHealthFromCheckRuns(fullName, checkRuns);
      const qcHealth = localQCHealth
        ?? qcFromCheck
        ?? unavailableQCHealth(fullName, `No qc-doctor check output was available on PR #${pr.number}.`);
      if (!localQCHealth && qcFromCheck) {
        repositoryQCHealth = qcFromCheck;
      }

      const closingIssueNumbers = new Set<number>();
      const closingIssues = [...pr.closingIssuesReferences.nodes];
      for (const issue of closingIssues) {
        closingIssueNumbers.add(issue.number);
      }
      for (const ref of extractClosingIssueReferences(pr.body || "", fullName)) {
        if (ref.owner === owner && ref.repo === repo && !closingIssueNumbers.has(ref.number)) {
          const issue = issueByNumber.get(ref.number);
          closingIssues.push(issue ?? {
            number: ref.number,
            title: `Issue #${ref.number}`,
            state: "OPEN",
            url: `https://github.com/${fullName}/issues/${ref.number}`,
          });
          closingIssueNumbers.add(ref.number);
        }
      }

      const unresolvedReviewThreads = countUnresolvedReviewThreads(pr.reviewThreads.nodes);
      const checkState = mapGraphQLCheckState(pr.statusCheckRollup?.state);
      const localClassificationInput = summarizeLocalForClassification(checkout);
      const linkedIssues = closingIssues.length > 0 ? closingIssues : [null];

      for (const linkedIssue of linkedIssues) {
        resumePackets.push({
          repository: fullName,
          issue: linkedIssue,
          pullRequest: {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            state: pr.state,
            draft: pr.isDraft,
            headRefName: pr.headRefName,
            headSha: pr.headRefOid,
            baseRefName: pr.baseRefName,
          },
          local: checkout,
          qc: qcHealth,
          checkState,
          unresolvedReviewThreads,
          reviewThreadsTruncated: pr.reviewThreads.pageInfo.hasNextPage,
          classification: classifyResumePacket({
            issueState: linkedIssue ? (linkedIssue.state === "OPEN" ? "open" : "closed") : null,
            prState: pr.state === "OPEN" ? "open" : "closed",
            prDraft: pr.isDraft,
            checkState,
            unresolvedReviewThreads,
            local: localClassificationInput,
            qcGlobalStatus: qcHealth.global_status,
          }),
        });
      }

      enrichedPullRequests.push({
        ...pr,
        closingIssues,
        checkRuns: checkRuns.map((run) => ({
          name: run.name,
          status: run.status,
          conclusion: run.conclusion,
        })),
        checkState,
        unresolvedReviewThreads,
        reviewThreadsTruncated: pr.reviewThreads.pageInfo.hasNextPage,
        qc: qcHealth,
      });
    }

    return res.json({
      repository: fullName,
      local: {
        checkout,
        scanRoots: inventory?.scanRoots ?? [],
        rootErrors: inventory?.rootErrors ?? [],
        configError: localConfigError,
      },
      qc: repositoryQCHealth,
      activeWork: {
        issues: repository.issues.nodes,
        pullRequests: enrichedPullRequests,
      },
      resumePackets,
    });
  } catch (error) {
    addLog(fullName, "ERROR", `Active-work projection failed: ${error instanceof Error ? error.message : error}`);
    return res.status(500).json({ error: "GitHub active-work projection failed." });
  }
}));




app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : String(err);
  addLog("Server", "ERROR", `Unhandled request failure: ${message}`);
  res.status(500).json({ error: message });

});

async function startServer(): Promise<void> {
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: "spa"
  });
  app.use(vite.middlewares);

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[GitHub PR Dashboard Server] booted clean on http://0.0.0.0:${PORT}`);

  });

}

await startServer();
