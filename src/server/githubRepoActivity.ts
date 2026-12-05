import assert from "node:assert/strict";

type BranchHead = { name: string; commit: { date: string } };
type RepositoryActivity = { full_name: string; latest_commit_at: string | null };

export function latestCommitTimestamp(branches: BranchHead[], fullName: string): string | null {
  if (branches.length === 0) {
    return null;
  }
  const timestamps = branches.map((branch) => {
    const parsed = Date.parse(branch.commit.date);
    assert(
      !Number.isNaN(parsed),
      `Branch ${branch.name} in ${fullName} has an invalid commit date.`,
    );
    return parsed;
  });
  return new Date(Math.max(...timestamps)).toISOString();
}

export function compareRepositoryActivity(
  left: RepositoryActivity,
  right: RepositoryActivity,
): number {
  if (left.latest_commit_at === right.latest_commit_at) {
    return left.full_name.localeCompare(right.full_name);
  }
  if (left.latest_commit_at === null) {
    return 1;
  }
  if (right.latest_commit_at === null) {
    return -1;
  }
  return Date.parse(right.latest_commit_at) - Date.parse(left.latest_commit_at);
}

export function recordIndexSync(
  repos: { full_name: string }[],
  timestamps: Record<string, string>,
  now: Date,
): void {
  for (const repo of repos) {
    timestamps[repo.full_name] = now.toISOString();
  }
}
