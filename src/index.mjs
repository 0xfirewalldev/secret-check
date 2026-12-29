// secret-check: scan the changed files of a pull request, write one comment,
// and fail the check when findings reach the fail-on level.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  FAIL_ON_VALUES,
  MARKER,
  buildCommentBody,
  compilePatterns,
  filterFindings,
  isFailingSeverity,
  matchesPatterns,
  readIgnorePatterns,
  sortFindings,
} from "./comment.mjs";
import { GitHubError, createClient } from "./github.mjs";

const EXIT_OK = 0;
const EXIT_FINDINGS = 1;
const EXIT_BAD_INPUT = 2;
const CHUNK_SIZE = 100;

class InputError extends Error {}

function readInput(name) {
  return String(process.env[name] ?? "").trim();
}

function parseBoolean(value, name) {
  const text = value.toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  throw new InputError(`${name} must be true or false`);
}

function readEvent() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) return {};
  try {
    return JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    return {};
  }
}

function escapeData(value) {
  return String(value ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function escapeProperty(value) {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function annotate(level, finding) {
  const file = escapeProperty(finding.file);
  const line = Number(finding.line) || 1;
  const title = escapeProperty(`secret-check: ${finding.ruleName}`);
  const message = escapeData(`${finding.ruleName}: ${finding.match}. Rotate this key, then remove it from the branch.`);
  const command = `${level} file=${file},line=${line},title=${title}`;
  process.stdout.write(`\n::${command}::${message}\n`);
}

function emptyScan() {
  return {
    filesScanned: 0,
    filesSkipped: 0,
    bytes: 0,
    counts: { critical: 0, high: 0, medium: 0, low: 0 },
    findings: [],
  };
}

function runLeakLens({ cliPath, targets, maxSizeKb }) {
  const merged = emptyScan();
  if (targets.length === 0) return merged;

  for (let index = 0; index < targets.length; index += CHUNK_SIZE) {
    const batch = targets.slice(index, index + CHUNK_SIZE);
    const args = [
      cliPath,
      ...batch,
      "--json",
      "--fail-on=none",
      `--max-size=${maxSizeKb}`,
    ];
    const run = spawnSync(process.execPath, args, {
      cwd: process.cwd(),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });

    if (run.error) {
      throw new InputError(`could not start the LeakLens CLI: ${run.error.message}`);
    }
    if (run.status === 2) {
      throw new InputError(`LeakLens rejected the input: ${String(run.stderr || "").trim()}`);
    }
    if (run.status !== 0) {
      throw new InputError(`LeakLens stopped with exit code ${run.status}: ${String(run.stderr || "").trim()}`);
    }

    let result;
    try {
      result = JSON.parse(String(run.stdout || ""));
    } catch {
      throw new InputError("LeakLens did not return JSON");
    }

    merged.filesScanned += result.filesScanned ?? 0;
    merged.filesSkipped += result.filesSkipped ?? 0;
    merged.bytes += result.bytes ?? 0;
    for (const severity of Object.keys(merged.counts)) {
      merged.counts[severity] += result.counts?.[severity] ?? 0;
    }
    if (Array.isArray(result.findings)) merged.findings.push(...result.findings);
  }

  return merged;
}

async function syncComment({ client, pullNumber, findings, token }) {
  if (!token) {
    console.log("::warning::secret-check has no token, so it skipped the pull request comment.");
    return;
  }

  let existing;
  try {
    const comments = await client.listComments(pullNumber);
    existing = comments.find((comment) => {
      return typeof comment.body === "string" && comment.body.includes(MARKER);
    });

    if (findings.length === 0) {
      if (existing) {
        await client.deleteComment(existing.id);
        console.log("secret-check: removed the old comment. No findings now.");
      }
      return;
    }

    const body = buildCommentBody(findings);
    if (existing) {
      await client.updateComment(existing.id, body);
      console.log("secret-check: updated the pull request comment.");
    } else {
      await client.createComment(pullNumber, body);
      console.log("secret-check: posted a pull request comment.");
    }
  } catch (error) {
    if (error instanceof GitHubError && [403, 404, 422].includes(error.status)) {
      console.log(
        `::warning::secret-check could not write the pull request comment (${error.status}). This happens on pull requests from forks. The findings are in the job log and the step summary.`,
      );
      return;
    }
    throw error;
  }
}

async function main() {
  const failOn = (readInput("INPUT_FAIL_ON") || "high").toLowerCase();
  if (!FAIL_ON_VALUES.includes(failOn)) {
    throw new InputError(`fail-on must be one of: ${FAIL_ON_VALUES.join(", ")}`);
  }

  const maxSizeKb = Number(readInput("INPUT_MAX_SIZE") || "1024");
  if (!Number.isFinite(maxSizeKb) || maxSizeKb <= 0) {
    throw new InputError("max-size must be a positive number of kilobytes");
  }

  const wantComment = parseBoolean(readInput("INPUT_COMMENT") || "true", "comment");
  const cliPath = readInput("LEAKLENS_CLI");
  if (!cliPath) throw new InputError("LEAKLENS_CLI is not set");
  if (!existsSync(cliPath)) throw new InputError(`the LeakLens CLI was not found at ${cliPath}`);

  const repo = readInput("GITHUB_REPOSITORY");
  const token = readInput("GITHUB_TOKEN");
  const event = readEvent();
  const pullRequest = event.pull_request;
  const pullNumber = pullRequest?.number ?? null;
  const isPullRequest = process.env.GITHUB_EVENT_NAME === "pull_request" && Boolean(pullNumber);

  const client = isPullRequest && repo && token
    ? createClient({ token, repo, apiUrl: process.env.GITHUB_API_URL })
    : null;

  // Ignore patterns come from the exclude input and from .secret-checkignore.
  const excludeInput = readInput("INPUT_EXCLUDE").split(/\s+/).filter(Boolean);
  const ignorePath = join(process.cwd(), ".secret-checkignore");
  const ignoreFile = existsSync(ignorePath) ? readIgnorePatterns(readFileSync(ignorePath, "utf8")) : [];
  const exclude = compilePatterns([...excludeInput, ...ignoreFile]);

  const pathsInput = readInput("INPUT_PATHS");
  let mode;
  let targets;

  if (pathsInput) {
    mode = "paths";
    targets = pathsInput.split(/\s+/).filter(Boolean);
  } else if (isPullRequest) {
    mode = "pull-request";
    if (!client) throw new InputError("GITHUB_REPOSITORY and GITHUB_TOKEN are needed to list changed files");
    const changed = await client.getPullRequestFiles(pullNumber);
    targets = changed
      .filter((file) => file.status !== "removed")
      .map((file) => `./${file.path}`)
      .filter((target) => !matchesPatterns(target.replace(/^\.\//, ""), exclude));
  } else {
    mode = "full";
    targets = ["."];
  }

  console.log(`secret-check: mode=${mode}, files to scan=${targets.length}, fail-on=${failOn}`);

  const scan = runLeakLens({ cliPath, targets, maxSizeKb });
  const findings = sortFindings(filterFindings(scan.findings, exclude));

  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const finding of findings) {
    counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
  }
  const blocking = findings.filter((finding) => isFailingSeverity(finding.severity, failOn));

  // Job log. Values in match are already masked by LeakLens.
  if (findings.length === 0) {
    console.log(`secret-check: no findings in ${scan.filesScanned} scanned ${scan.filesScanned === 1 ? "file" : "files"}.`);
  } else {
    console.log(`secret-check found ${findings.length} ` +
      `${findings.length === 1 ? "finding" : "findings"} ` +
      `(critical ${counts.critical}, high ${counts.high}, medium ${counts.medium}, low ${counts.low}):`);
    for (const finding of findings) {
      console.log(`  ${String(finding.severity).toUpperCase()} ${finding.file}:${finding.line} ${finding.ruleName} ${finding.match}`);
      if (isFailingSeverity(finding.severity, failOn)) annotate("error", finding);
    }
  }

  // Report file, for outputs.report.
  const reportPath = join(process.env.RUNNER_TEMP || process.cwd(), "secret-check-report.json");
  const failed = blocking.length > 0;
  writeFileSync(reportPath, `${JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    mode,
    failOn,
    filesScanned: scan.filesScanned,
    filesSkipped: scan.filesSkipped,
    bytes: scan.bytes,
    counts,
    total: findings.length,
    blocking: blocking.length,
    failed,
    findings,
  }, null, 2)}\n`);

  // Action outputs.
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(outputPath, `findings=${blocking.length}\nreport=${reportPath}\n`);
  }

  // Step summary. Always available, even when the comment is not.
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const body = findings.length > 0
      ? buildCommentBody(findings)
      : `### secret-check found no leaks\n\nScanned ${scan.filesScanned} ${scan.filesScanned === 1 ? "file" : "files"}.`;
    appendFileSync(summaryPath, `${body}\n`);
  }

  if (isPullRequest && wantComment) {
    await syncComment({ client, pullNumber, findings, token });
  }

  if (failed) {
    console.log(`secret-check: check failed. ${blocking.length} ${blocking.length === 1 ? "finding is" : "findings are"} at or above ${failOn}.`);
    return EXIT_FINDINGS;
  }
  console.log(`secret-check: check passed. Nothing at or above ${failOn}.`);
  return EXIT_OK;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    const message = error instanceof InputError
      ? error.message
      : `unexpected error: ${error?.stack || error}`;
    process.stderr.write(`secret-check: ${message}\n`);
    process.exitCode = EXIT_BAD_INPUT;
  });
