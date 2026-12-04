import assert from "node:assert/strict";

export interface GithubCacheEntry {
  etag: string | null;
  data: unknown;
  lastSynced: string;
}

export function cacheResponse(data: unknown, headers: Headers, syncedAt: Date): GithubCacheEntry {
  return { etag: headers.get("etag"), data, lastSynced: syncedAt.toISOString() };
}

export function applyConditionalEtag(
  headers: Record<string, string>,
  cached: GithubCacheEntry | undefined,
): void {
  if (typeof cached?.etag === "string") {
    headers["If-None-Match"] = cached.etag;
  }
}

interface ListResponse {
  data: unknown;
  status: number;
  headers: Headers;
}

type SyncResult =
  | { success: true; lastSynced: string }
  | { success: false; status: number; error: string };

function syncedList(
  response: ListResponse,
  cached: GithubCacheEntry | undefined,
  kind: string,
): unknown[] {
  const value = response.status === 304 ? cached?.data : response.data;
  assert(Array.isArray(value), `GitHub ${kind} list must be an array.`);
  return value;
}

export function synchronizeRepoLists(
  cache: Record<string, GithubCacheEntry>,
  timestamps: Record<string, string>,
  fullName: string,
  issuesResponse: ListResponse,
  prsResponse: ListResponse,
  now: Date,
): SyncResult {
  if (![200, 304].includes(issuesResponse.status)) {
    return {
      success: false,
      status: issuesResponse.status,
      error: `GitHub issues sync failed with status ${issuesResponse.status}.`,
    };
  }
  if (![200, 304].includes(prsResponse.status)) {
    return {
      success: false,
      status: prsResponse.status,
      error: `GitHub pull requests sync failed with status ${prsResponse.status}.`,
    };
  }
  const issuesKey = `issues-${fullName}`;
  const prsKey = `prs-${fullName}`;
  const issues = syncedList(issuesResponse, cache[issuesKey], "issue");
  const prs = syncedList(prsResponse, cache[prsKey], "PR");
  const lastSynced = now.toISOString();
  if (issuesResponse.status === 200) {
    cache[issuesKey] = cacheResponse(issues, issuesResponse.headers, now);
  }
  if (prsResponse.status === 200) {
    cache[prsKey] = cacheResponse(prs, prsResponse.headers, now);
  }
  timestamps[fullName] = lastSynced;
  return { success: true, lastSynced };
}
