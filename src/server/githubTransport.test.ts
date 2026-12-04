import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { readGithubResponse, readGraphqlData, readSecurityResponse } from "./githubTransport";

it("fails closed on a real HTTP non-JSON response and a disconnected transport", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/disconnected") {
      request.socket.destroy();
    } else {
      response.writeHead(502, { "content-type": "text/html" });
      response.end("<html>Bad Gateway</html>");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("No HTTP listener address");
    }
    for (const path of ["/html", "/disconnected"]) {
      const response = fetch(`http://127.0.0.1:${address.port}${path}`).then(
        readGithubResponse<unknown>,
      );
      expect(await readSecurityResponse(response)).toBeUndefined();
    }
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

it("does not accept HTTP, partial GraphQL, or missing-data failures", async () => {
  await expect(
    readGraphqlData(new Response("<html>Bad Gateway</html>", { status: 502 })),
  ).rejects.toThrow("GitHub GraphQL request failed with status 502");
  await expect(
    readGraphqlData(
      Response.json({
        data: { repository: { refs: [] } },
        errors: [{ message: "GraphQL failed" }],
      }),
    ),
  ).rejects.toThrow("GraphQL failed");
  for (const data of [undefined, null, false, 0, "", [], "not an object"]) {
    await expect(readGraphqlData(Response.json({ data }))).rejects.toThrow(
      "GitHub GraphQL response data is missing",
    );
  }
  await expect(readGraphqlData(Response.json({ data: { repository: null } }))).resolves.toEqual({
    repository: null,
  });
});
