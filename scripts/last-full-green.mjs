import { execFileSync } from "node:child_process";

// Reporting is optional for local alpha builds, shallow clones and offline releases.
const read = (program, ...args) => execFileSync(program, args, {
  timeout: 5000, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
}).trim();
let summary = "unknown";
try {
  const sha = read("gh", "api", "repos/{owner}/{repo}/actions/artifacts?name=mau-full-green&per_page=100",
    "--jq", '[.artifacts[] | select(.workflow_run.head_branch == "main" and .workflow_run.head_repository_id == .workflow_run.repository_id)][0].workflow_run.head_sha');
  if (/^[a-f0-9]{40}$/.test(sha)) {
    const base = read("git", "merge-base", sha, "HEAD");
    const count = read("git", "rev-list", "--count", base + "..HEAD");
    summary = `commit ${sha}, ${count} commits ago`;
  }
} catch { /* No release dependency on GitHub Actions history. */ }
console.log("last full green: " + summary);
