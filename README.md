# secret-check

A GitHub Action that catches secret leaks in pull requests.

It scans the files a pull request changes, comments the findings on the pull request, and fails the check when a key looks real. Your code never leaves your runner.

![secret-check comment on a pull request](assets/comment-demo.png)

[![CI](https://github.com/0xfirewalldev/secret-check/actions/workflows/ci.yml/badge.svg)](https://github.com/0xfirewalldev/secret-check/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-c9f75a.svg)](LICENSE)
[![No telemetry](https://img.shields.io/badge/telemetry-none-000000.svg)](#privacy-and-permissions)

---

## The problem

- A key that reaches a pull request is already exposed.
- Full-repo scanners are noisy and slow on every push.
- Reviewers miss one `.env` line in a 40-file diff.

secret-check looks only at what the pull request changes. It posts one short comment and fails the check when a key looks real.

## Quick start

Create `.github/workflows/secret-check.yml` in your repository and paste this:

```yaml
name: secret check

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  secret-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: 0xfirewalldev/secret-check@v1
        with:
          fail-on: high
```

That is all you need.

- No API key is needed. The action uses the `GITHUB_TOKEN` from the workflow.
- Pin `@v1` for stable code. Use `@main` only if you want the newest code.
- `pull-requests: write` lets the action post the comment. Without it, the action still fails the check and prints the findings to the job log.

## What the comment looks like

When the action finds a leak, it posts this comment:

> ### secret-check found 3 leaks in this pull request
>
> | Severity | File | Line | Detector | Value |
> | --- | --- | --- | --- | --- |
> | Critical | `demo/leak.env` | 3 | Database URL with password | `Zq7•••••••9wK` |
> | High | `demo/leak.env` | 4 | High-entropy secret assignment | `b7f3••••••••••••••••1b3c` |
> | Medium | `demo/leak.env` | 5 | High-entropy password assignment | `Qw8r••••••••••••••••X0cV` |
>
> Rotate each key, then remove it from the branch. A key in a pull request is public as soon as the branch is pushed.
>
> <sub>This comment updates automatically on new commits.</sub>

Every value is masked. You can paste the comment into a ticket without leaking the key again.

When a later commit is clean, the action removes the old comment. A fixed pull request looks fixed.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `paths` | changed files | Files or folders to scan. Space separated. |
| `fail-on` | `high` | Lowest severity that fails the check: `critical`, `high`, `medium`, `low`, or `none`. |
| `comment` | `true` | Set to `false` to skip the pull request comment. |
| `max-size` | `1024` | Skip files larger than this, in kilobytes. |
| `exclude` | empty | File patterns to skip, such as `*.lock docs/**`. |

## Outputs

| Output | Meaning |
| --- | --- |
| `findings` | Number of findings at or above `fail-on`. |
| `report` | Path to a JSON report file. Use it to save the full findings. |

This example saves the report as a file in the workflow run:

```yaml
      - uses: 0xfirewalldev/secret-check@v1
        id: scan
        with:
          fail-on: high

      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: secret-check-report
          path: ${{ steps.scan.outputs.report }}
```

## How it behaves

- It scans only the files changed in the pull request, unless you set `paths`.
- It posts one comment per pull request. New commits edit that same comment.
- It never prints a full secret. Every value is masked.
- It fails the check with exit code 1 when findings reach `fail-on`.
- It fails with exit code 2 on bad input. A typo never passes the check.

## What it detects

secret-check uses the LeakLens engine. It has 37 detectors across these groups:

- Cloud: AWS, Google Cloud, Azure, DigitalOcean, Cloudflare
- Source control and CI: GitHub, GitLab, npm, PyPI, Docker Hub
- Payments: Stripe, Shopify
- AI providers: OpenAI, Anthropic, Hugging Face, Replicate, Groq
- Email and webhooks: SendGrid, Mailgun, Mailchimp, Resend, Slack, Discord, Telegram, Twilio
- Databases and auth: Postgres, MySQL, Mongo and Redis URLs, Supabase keys, private key blocks, bearer tokens
- Heuristics: high-entropy values with names like `secret`, `api_key`, or `token`

The action drops placeholders and low-entropy values before it reports anything.

The full list lives in [LeakLens](https://github.com/0xfirewalldev/leaklens/blob/main/src/core/rules.ts).

## Limits

- It matches patterns. It does not check if a key is still live.
- It reads the pull request, not git history. Use [gitleaks](https://github.com/gitleaks/gitleaks) for history.
- It cannot catch a key written in plain prose with no key name or prefix.
- False positives can happen. Use `exclude` or the allowlist file below.
- Comments on pull requests from forks need one extra step. See the questions below.

## Privacy and permissions

- The action ships with the LeakLens engine in `engine/leaklens.js`. Setup downloads nothing.
- The scan runs on your own runner. The only network call is to the GitHub API, to post the comment.
- The action asks for two permissions. `contents: read` lets it read the changed files. `pull-requests: write` lets it post and update the comment.
- It has no analytics and no telemetry. It does not send your code anywhere.

## Questions

**Why does the comment fail on pull requests from forks?**

Pull requests from forks get a read-only token. Set `comment: false` for those runs. The check result and the job log still work. The action only sends a warning when the comment fails.

```yaml
      - uses: 0xfirewalldev/secret-check@v1
        with:
          fail-on: high
          comment: ${{ github.event.pull_request.head.repo.full_name == github.repository }}
```

**How is this different from LeakLens?**

They share one engine. LeakLens is the browser tool, the CLI, and a full-repo check. This action is made for pull requests: it scans only changed files and writes one comment.

**A finding is a fake test key.**

Add a path pattern to `.secret-checkignore` at the repo root. One pattern per line. You can also put the file in `exclude`.

```text
samples/**
fixtures/**
```

**A real key was committed.**

Rotate the key first. Then remove it from the branch history. A new commit that deletes the line is not enough, because the old commit still holds the key.

**Can I scan more than the changed files?**

Yes. Set `paths` to the files or folders you want:

```yaml
      - uses: 0xfirewalldev/secret-check@v1
        with:
          paths: src config .env.example
          fail-on: critical
```

## Contributing

- Detectors live in LeakLens. A new detector is about 10 lines of code plus one test.
- The action code is small. Keep the file parser and the comment builder tested.
- Look for issues with the `good first issue` label.

### Updating the engine

`engine/leaklens.js` is a build of LeakLens at one pinned commit. The commit is in `engine/LEAKLENS_COMMIT`. To update it, run the script, then test and commit:

```bash
scripts/update-engine.sh <commit-sha>
npm test
```

### Running the tests

`npm test` needs Node 22 or newer. It runs the syntax checks and the end-to-end tests. The tests use the bundled engine and a mock GitHub API, so they need no network access.

## Roadmap

- An allowlist file for safe test keys
- A severity label on the pull request
- A SARIF report for GitHub code scanning (SARIF is a report format that code scanning reads)
- Scanning only the added lines in a diff

## License

[MIT](LICENSE) © Kesiena Micah Irikefe

Built on [LeakLens](https://github.com/0xfirewalldev/leaklens). Try it in your browser: https://leaklens-psi.vercel.app
