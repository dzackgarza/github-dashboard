const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== "https://api.github.com") {
    return nativeFetch(input, init);
  }
  const [, , owner, repo, ...parts] = url.pathname.split("/");
  if (owner !== "fixture") throw new Error("Unexpected GitHub owner");
  const path = parts.join("/");
  if (path === "pulls/1") {
    return Response.json({
      number: 1, title: "Security telemetry", body: "", state: "open",
      user: { login: "fixture", avatar_url: "" },
      html_url: "https://github.com/fixture/" + repo + "/pull/1",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
      head: { sha: "0123456789abcdef", ref: "branch" }, base: { ref: "main", repo: { id: 12345, full_name: "fixture/" + repo } },
      review_comments: 0,
    });
  }
  if (path === "pulls/1/files") return Response.json([]);
  if (path === "commits/0123456789abcdef/check-suites") {
    return Response.json({ check_suites: [{ status: "completed", conclusion: "success", app: { name: "CI" } }] });
  }
  if (path === "code-scanning/alerts") {
    if (repo === "no-analysis") return Response.json({ message: "no analysis found" }, { status: 404 });
    if (repo === "code-disabled") return Response.json({ message: "Code scanning is not enabled for this repository." }, { status: 403 });
    return Response.json([]);
  }
  if (path === "secret-scanning/alerts") {
    if (repo === "disabled") return Response.json({ message: "Secret scanning is disabled on this repository." }, { status: 404 });
    return Response.json([]);
  }
  if (path !== "dependabot/alerts") throw new Error("Unexpected API path: " + path);
  switch (repo) {
    case "disabled":
      return Response.json({ message: "Dependabot alerts are disabled for this repository." }, { status: 403 });
    case "forbidden":
      return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    case "hidden":
      return Response.json({ message: "Not Found" }, { status: 404 });
    case "unauthenticated":
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    case "rate-limited":
      return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    case "secondary-limit":
      return Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403, headers: { "retry-after": "60" } });
    case "unavailable":
      return Response.json({ message: "Service unavailable" }, { status: 503 });
    case "numeric-link":
    case "wrong-repository":
    case "malformed-link":
    case "changed-filter":
    case "multipage":
    case "later-page-failure":
    case "cycle":
    case "foreign-link": {
      if (url.searchParams.get("page") === "2") {
        if (repo === "later-page-failure") return Response.json({ message: "Forbidden" }, { status: 403 });
        if (repo === "cycle") return Response.json([{ number: 101 }], { headers: { link: "<" + url.href + '>; rel="next"' } });
        return Response.json([{ number: 101 }]);
      }
      const next = new URL(url);
      next.searchParams.set("page", "2");
      if (repo === "foreign-link") next.hostname = "example.invalid";
      if (repo === "numeric-link") next.pathname = "/repositories/12345/dependabot/alerts";
      if (repo === "wrong-repository") next.pathname = "/repositories/99999/dependabot/alerts";
      if (repo === "changed-filter") next.searchParams.set("state", "dismissed");
      if (repo === "malformed-link") return Response.json([{ number: 1 }], { headers: { link: "not-a-url; rel=next" } });
      return Response.json(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })), {
        headers: { link: "<" + next.href + '>; rel="next", <' + next.href + '>; rel="last"' },
      });
    }
    case "no-analysis":
    case "code-disabled":
    case "zero":
      return Response.json([]);
    default:
      throw new Error("Unexpected fixture repository: " + repo);
  }
};
