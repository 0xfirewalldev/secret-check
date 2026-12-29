// Pure helpers for severity, ignore patterns, and the pull request comment.

export const MARKER = "<!-- secret-check:comment -->";
export const SEVERITY_ORDER = ["critical", "high", "medium", "low"];
export const FAIL_ON_VALUES = ["none", ...SEVERITY_ORDER];

const MAX_ROWS = 50;

export function severityRank(severity) {
  return SEVERITY_ORDER.indexOf(severity);
}

export function isFailingSeverity(severity, failOn) {
  if (failOn === "none") return false;
  const rank = severityRank(severity);
  if (rank === -1) return false;
  return rank <= severityRank(failOn);
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const bySeverity = rankOrLast(a.severity) - rankOrLast(b.severity);
    if (bySeverity !== 0) return bySeverity;
    const byFile = String(a.file).localeCompare(String(b.file));
    if (byFile !== 0) return byFile;
    return (a.line ?? 0) - (b.line ?? 0);
  });
}

function rankOrLast(severity) {
  const rank = severityRank(severity);
  return rank === -1 ? SEVERITY_ORDER.length : rank;
}

/**
 * Turn one ignore pattern into a regular expression.
 * Supports *, **, and ?. A pattern with no slash matches at any depth.
 */
export function globToRegExp(pattern) {
  let p = String(pattern).trim().replace(/\\/g, "/");
  if (p.startsWith("./")) p = p.slice(2);
  if (p.startsWith("/")) p = p.slice(1);
  if (p.endsWith("/")) p += "**";
  if (!p.includes("/")) p = `**/${p}`;

  let source = "^";
  for (let i = 0; i < p.length; i += 1) {
    const char = p[i];
    if (char === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        if (p[i + 1] === "/") {
          i += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if ("\\^$+?.()|{}[]".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`${source}$`);
}

export function compilePatterns(patterns) {
  return patterns
    .map((pattern) => String(pattern).trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => ({ pattern, regex: globToRegExp(pattern) }));
}

export function matchesPatterns(filePath, compiled) {
  const clean = String(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
  return compiled.some(({ regex }) => regex.test(clean));
}

export function readIgnorePatterns(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function filterFindings(findings, compiled) {
  if (compiled.length === 0) return findings;
  return findings.filter((finding) => !matchesPatterns(finding.file, compiled));
}

function capitalize(word) {
  const text = String(word ?? "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function cell(text) {
  return String(text ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|");
}

function codeCell(text) {
  return `\`${cell(text).replace(/`/g, "'")}\``;
}

export function buildCommentBody(findings) {
  const sorted = sortFindings(findings);
  const count = sorted.length;
  const rows = sorted.slice(0, MAX_ROWS).map((finding) => {
    return `| ${capitalize(finding.severity)} | ${codeCell(finding.file)} | ${finding.line} | ${cell(finding.ruleName)} | ${codeCell(finding.match)} |`;
  });

  const lines = [
    MARKER,
    `### secret-check found ${count} ${count === 1 ? "leak" : "leaks"} in this pull request`,
    "",
    "| Severity | File | Line | Detector | Value |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ];

  if (count > MAX_ROWS) {
    lines.push("", `_...and ${count - MAX_ROWS} more. See the job log or the report file._`);
  }

  lines.push(
    "",
    "Rotate each key, then remove it from the branch. A key in a pull request is public as soon as the branch is pushed.",
    "",
    "<sub>This comment updates automatically on new commits.</sub>",
  );

  return lines.join("\n");
}
