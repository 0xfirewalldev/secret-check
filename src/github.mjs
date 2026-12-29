// Small GitHub REST client. Uses fetch, so there are no dependencies.

const DEFAULT_API = "https://api.github.com";
const MAX_PAGES = 30;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export function createClient({ token, repo, apiUrl }) {
  const base = String(apiUrl || DEFAULT_API).replace(/\/$/, "");
  const request = buildRequest({ base, token });
  const paginate = (path) => paginateWith(request, path);

  return {
    async getPullRequestFiles(pullNumber) {
      const files = await paginate(`/repos/${repo}/pulls/${pullNumber}/files`);
      return files.map((file) => ({ path: file.filename, status: file.status }));
    },

    async listComments(issueNumber) {
      return paginate(`/repos/${repo}/issues/${issueNumber}/comments`);
    },

    async createComment(issueNumber, body) {
      return request("POST", `/repos/${repo}/issues/${issueNumber}/comments`, { body });
    },

    async updateComment(commentId, body) {
      return request("PATCH", `/repos/${repo}/issues/comments/${commentId}`, { body });
    },

    async deleteComment(commentId) {
      return request("DELETE", `/repos/${repo}/issues/comments/${commentId}`);
    },
  };
}

function buildRequest({ base, token }) {
  return async function request(method, path, body) {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "secret-check",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new GitHubError(`${method} ${path} failed: ${error.message}`, 0);
    }

    const text = await response.text();
    let data = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const detail = data && data.message ? data.message : response.statusText;
      throw new GitHubError(`${method} ${path} failed: ${response.status} ${detail}`, response.status);
    }
    return data;
  };
}

async function paginateWith(request, path) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const sep = path.includes("?") ? "&" : "?";
    const batch = await request("GET", `${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}
