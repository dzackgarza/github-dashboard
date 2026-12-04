import type { PRReviewThread } from "../lib/githubPayload";

type Location = Pick<PRReviewThread, "startLine" | "line" | "isOutdated">;

function locationLabel({ startLine, line }: Location): string {
  if (startLine === null) {
    return line === null ? "File-level thread" : `Line ${line}`;
  }
  if (line === startLine) {
    return `Line ${line}`;
  }
  return `Lines ${startLine}-${line === null ? "" : line}`;
}

export default function ReviewThreadLocation({ thread }: { thread: Location }) {
  return (
    <>
      {locationLabel(thread)}
      {thread.isOutdated ? " · outdated" : ""}
    </>
  );
}
