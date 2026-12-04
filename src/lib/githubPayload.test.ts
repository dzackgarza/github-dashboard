import { expect, it } from "vitest";
import * as z from "zod";
import { CommentSchema, readCommentsResult, readPayload } from "./githubPayload";

it("rejects a malformed comment at the response parser used by issue and PR details", async () => {
  const valid = {
    id: 1,
    body: "A valid comment",
    created_at: "2026-01-01T00:00:00Z",
    user: { login: "user", avatar_url: "" },
  };
  expect(await readPayload(Response.json([valid]), z.array(CommentSchema))).toEqual([valid]);
  const invalid = { ...valid, id: false, body: "unvalidated comment" };
  await expect(readPayload(Response.json([invalid]), z.array(CommentSchema))).rejects.toThrow(
    /Invalid response payload: 0\.id/,
  );
  const failure = await readCommentsResult(Promise.resolve(Response.json([invalid])));
  expect(failure).toEqual({ error: expect.stringMatching(/Failed to load comments:.*0\.id/) });
  expect(failure).not.toHaveProperty("comments");
  await expect(readPayload(Response.json(invalid), CommentSchema)).rejects.toThrow(
    /Invalid response payload: id/,
  );
});
