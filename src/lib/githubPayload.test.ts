import { expect, it } from "vitest";
import * as z from "zod";
import { CommentSchema, readPayload } from "./githubPayload";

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
  await expect(readPayload(Response.json(invalid), CommentSchema)).rejects.toThrow(
    /Invalid response payload: id/,
  );
});
