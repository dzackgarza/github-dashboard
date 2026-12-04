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
