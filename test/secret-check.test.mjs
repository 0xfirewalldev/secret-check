// End-to-end tests: run src/index.mjs with the bundled engine against a mock
// GitHub API. No network access is needed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ACTION = join(ROOT, "src", "index.mjs");
const ENGINE = join(ROOT, "engine", "leaklens.js");

// Fabricated credentials. None of these are live.
const LEAKY = `DATABASE_URL=postgres://app_user:Zq7mRt2pLx9wK@db.prod-gh.internal:5432/app
JWT_SIGNING_SECRET=b7f3c9d1e2a8465f9c0d3e7a1b5f8c2d9e4a6b0c1d3e5f7a9b2c4d6e8f0a1b3c
SMTP_PASSWORD=Qw8rT2yU4iO6pA9sD1fG3hJ5kL7zX0cV
SESSION_TOKEN=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U
`;

const DEFAULT_FILES = [
  { filename: "leaky.env", status: "added" },
  { filename: "samples/fake.env", status: "added" },
  { filename: "clean.txt", status: "modified" },
  { filename: "gone.txt", status: "removed" },
];

let server;
let baseUrl;
let workDir;
let repoDir;
let comments;
let nextId;
let changedFiles;
let denyComments;

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), "secret-check-"));
  repoDir = join(workDir, "repo");
  mkdirSync(join(repoDir, "samples"), { recursive: true });
  mkdirSync(join(workDir, "runner"), { recursive: true });

  writeFileSync(join(repoDir, "leaky.env"), LEAKY);
  writeFileSync(join(repoDir, "samples", "fake.env"), "DATABASE_URL=postgres://app_user:Zq7mRt2pLx9wK@db.prod-gh.internal:5432/app\n");
  writeFileSync(join(repoDir, "clean.txt"), "hello world\n");
  writeFileSync(join(repoDir, ".secret-checkignore"), "samples/**\n");
  writeFileSync(join(workDir, "event.json"), JSON.stringify({ pull_request: { number: 7 } }));

  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      const send = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(data === undefined ? "" : JSON.stringify(data));
      };

      if (req.method === "GET" && url.pathname === "/repos/test/repo/pulls/7/files") {
        return send(200, url.searchParams.get("page") === "1" ? changedFiles : []);
      }
      if (req.method === "GET" && url.pathname === "/repos/test/repo/issues/7/comments") {
        return send(200, url.searchParams.get("page") === "1" ? comments : []);
      }
      if (req.method === "POST" && url.pathname === "/repos/test/repo/issues/7/comments") {
        if (denyComments) return send(403, { message: "Resource not accessible by integration" });
        const comment = { id: nextId++, body: JSON.parse(body).body };
        comments.push(comment);
        return send(201, comment);
      }

      const match = url.pathname.match(/^\/repos\/test\/repo\/issues\/comments\/(\d+)$/);
      if (match && req.method === "PATCH") {
        const comment = comments.find((item) => item.id === Number(match[1]));
        if (!comment) return send(404, { message: "Not Found" });
        comment.body = JSON.parse(body).body;
        return send(200, comment);
      }
      if (match && req.method === "DELETE") {
        comments = comments.filter((item) => item.id !== Number(match[1]));
        return send(204);
      }
      send(404, { message: "Not Found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  comments = [];
  nextId = 1;
  denyComments = false;
  changedFiles = [...DEFAULT_FILES];
  const reportPath = join(workDir, "runner", "secret-check-report.json");
  if (existsSync(reportPath)) rmSync(reportPath);
});

function runAction(overrides = {}) {
  const env = {
    ...process.env,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: join(workDir, "event.json"),
    GITHUB_REPOSITORY: "test/repo",
    GITHUB_TOKEN: "test-token",
    GITHUB_API_URL: baseUrl,
    LEAKLENS_CLI: ENGINE,
    INPUT_PATHS: "",
    INPUT_FAIL_ON: "high",
    INPUT_COMMENT: "true",
    INPUT_MAX_SIZE: "1024",
    INPUT_EXCLUDE: "",
    RUNNER_TEMP: join(workDir, "runner"),
    GITHUB_OUTPUT: join(workDir, "outputs.txt"),
    GITHUB_STEP_SUMMARY: join(workDir, "summary.md"),
    ...overrides,
  };
  writeFileSync(env.GITHUB_OUTPUT, "");
  writeFileSync(env.GITHUB_STEP_SUMMARY, "");
  const reportPath = join(env.RUNNER_TEMP, "secret-check-report.json");
  if (existsSync(reportPath)) rmSync(reportPath);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ACTION], { cwd: repoDir, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (part) => (stdout += part));
    child.stderr.on("data", (part) => (stderr += part));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout,
        stderr,
        outputs: readFileSync(env.GITHUB_OUTPUT, "utf8"),
        summary: readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"),
        report: existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) : null,
      });
    });
  });
}

test("a pull request with leaks gets one masked comment and exit 1", async () => {
  const run = await runAction();

  assert.equal(run.code, 1);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /^<!-- secret-check:comment -->\n### secret-check found 4 leaks in this pull request/);
  assert.match(comments[0].body, /\| Critical \| `leaky\.env` \| 1 \|/);
  assert.ok(!comments[0].body.includes("Zq7mRt2pLx9wK"), "raw secret must not appear in the comment");
  assert.ok(comments[0].body.includes("Zq7"));
  assert.ok(!comments[0].body.includes("samples/fake.env"), "ignored paths must not be scanned");
  assert.match(run.stdout, /::error file=leaky\.env,line=1/);
  assert.match(run.outputs, /findings=2/);
  assert.match(run.summary, /secret-check found 4 leaks/);
  assert.equal(run.report.total, 4);
  assert.equal(run.report.blocking, 2);
  assert.equal(run.report.filesScanned, 2);
});

test("a later run updates the same comment", async () => {
  await runAction();
  const second = await runAction();

  assert.equal(second.code, 1);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].id, 1);
  assert.match(second.stdout, /updated the pull request comment/);
});

test("a clean pull request removes the old comment and exits 0", async () => {
  await runAction();
  assert.equal(comments.length, 1);

  changedFiles = [{ filename: "clean.txt", status: "modified" }];
  const run = await runAction();

  assert.equal(run.code, 0);
  assert.equal(comments.length, 0);
  assert.match(run.stdout, /removed the old comment/);
  assert.match(run.summary, /found no leaks/);
  assert.match(run.outputs, /findings=0/);
});

test("paths mode with comment off posts no comment", async () => {
  const run = await runAction({ INPUT_PATHS: "leaky.env", INPUT_COMMENT: "false" });

  assert.equal(run.code, 1);
  assert.equal(comments.length, 0);
  assert.match(run.stdout, /check failed/);
});

test("exclude input skips matching files and the check passes", async () => {
  const run = await runAction({ INPUT_PATHS: "leaky.env", INPUT_EXCLUDE: "leaky.env", INPUT_COMMENT: "false" });

  assert.equal(run.code, 0);
  assert.match(run.stdout, /no findings/);
});

test("a bad fail-on exits 2", async () => {
  const run = await runAction({ INPUT_FAIL_ON: "urgent" });

  assert.equal(run.code, 2);
  assert.match(run.stderr, /fail-on must be one of/);
  assert.equal(comments.length, 0);
});

test("fail-on none reports findings but does not fail", async () => {
  const run = await runAction({ INPUT_PATHS: "leaky.env", INPUT_FAIL_ON: "none", INPUT_COMMENT: "false" });

  assert.equal(run.code, 0);
  assert.equal(run.report.total, 4);
  assert.equal(run.report.failed, false);
});

test("a comment permission error is only a warning", async () => {
  denyComments = true;
  const run = await runAction();

  assert.equal(run.code, 1);
  assert.match(run.stdout, /::warning::secret-check could not write the pull request comment \(403\)/);
  assert.equal(comments.length, 0);
});
