import type {
  GitHubRefResponse,
  GitHubTreeItem,
  GitHubTreeResponse,
  ParsedGitHubUrl,
} from "./types.ts";
import {
  getToken,
  syncTokenHealth,
} from "../lib/token-pool/pool.ts";

/** Everything after owner/repo/tree/, so a repo or directory named "tree" stays whole */
function afterTree(sourceUrl: string): string {
  // [\s\S] so a directory name with a line break still matches
  const path = sourceUrl.match(/github\.com\/[^/]+\/[^/]+\/tree\/([\s\S]*)$/)?.[1] ?? "";
  // GitHub's tree lists plain names, so decode a browser-copied "my%20skill". The registry's own
  // URLs aren't encoded, so a name with a literal "%" that doesn't decode is kept as it is.
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export class GitHubClient {
  private apiVersion: string = "2022-11-28";

  /**
   * Parse GitHub URL into components
   */
  parseUrl(url: string): ParsedGitHubUrl | null {
    // Support various GitHub URL formats:
    // https://github.com/owner/repo
    // https://github.com/owner/repo/tree/branch/path/to/folder
    // https://github.com/owner/repo/tree/branch

    const patterns = [
      /github\.com\/([^\/]+)\/([^\/]+)\/tree\/([^\/]+)\/(.+)/,
      /github\.com\/([^\/]+)\/([^\/]+)\/tree\/([^\/]+)\/?$/,
      /github\.com\/([^\/]+)\/([^\/]+)\/?$/,
    ];

    for (const pattern of patterns) {
      const match = url.match(pattern);
      if (match) {
        // No ref in the URL means the default branch; the zipball endpoint resolves "" to it
        const [, owner, repo, branch = "", path = ""] = match;
        return {
          owner,
          repo: repo.replace(/\.git$/, ""),
          branch,
          path: path || "",
        };
      }
    }

    return null;
  }

  /**
   * Sleep utility for retries
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Fetch with exponential backoff retry
   */
  private async fetchWithRetry(
    url: string,
    maxRetries: number = 3,
    options: RequestInit = {},
  ): Promise<Response> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const t = await getToken();
        if (!t?.token) {
          throw new Error("No Github token found");
        }

        const headers = new Headers(options.headers);
        headers.set("Authorization", `Bearer ${t.token}`);

        // Only set default Accept header if not already specified
        if (!headers.has("Accept")) {
          headers.set("Accept", "application/vnd.github+json");
        }
        headers.set("X-GitHub-Api-Version", this.apiVersion);
        // GitHub rejects requests without one, and Workers' fetch doesn't add it
        headers.set("User-Agent", "claude-plugins-registry");

        const response = await fetch(url, { ...options, headers });

        await syncTokenHealth(t.id, response);

        // Don't retry on 4xx errors (except rate limit)
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429
        ) {
          return response;
        }

        // Handle rate limiting with Retry-After
        if (response.status === 429 || response.status === 403) {
          const retryAfter = response.headers.get("retry-after");
          if (retryAfter && attempt < maxRetries) {
            const waitSeconds = parseInt(retryAfter);
            console.log(
              `Rate limited. Waiting ${waitSeconds}s before retry ${
                attempt + 1
              }...`,
            );
            await this.sleep(waitSeconds * 1000);
            continue;
          }
        }

        // Success - return response
        if (response.ok) {
          return response;
        }

        // 5xx errors - retry with backoff
        if (response.status >= 500 && attempt < maxRetries) {
          const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
          console.log(
            `Server error (${response.status}), retrying in ${delay}ms... (attempt ${
              attempt + 1
            }/${maxRetries})`,
          );
          await this.sleep(delay);
          continue;
        }

        return response;
      } catch (error) {
        lastError = error as Error;

        if (attempt < maxRetries) {
          const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
          console.log(
            `Request failed, retrying in ${delay}ms... (attempt ${
              attempt + 1
            }/${maxRetries})`,
          );
          await this.sleep(delay);
        }
      }
    }

    throw lastError || new Error("Request failed after retries");
  }

  /**
   * Get the commit SHA for a branch and the subPath
   */
  async getBranchRef(
    { owner, repo, branch, sourceUrl }: {
      owner: string;
      repo: string;
      branch: string;
      sourceUrl: string;
    },
  ): Promise<{ sha: string; branch: string; subPath: string }> {
    const url =
      `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`;
    const response = await this.fetchWithRetry(url);
    if (!response.ok) {
      throw new Error(
        `Failed to fetch branch ref: ${response.status} ${await response
          .text()}`,
      );
    }
    const data: GitHubRefResponse | GitHubRefResponse[] = await response.json();

    if (Array.isArray(data)) {
      if (!sourceUrl) {
        throw new Error(
          `Ambiguous branch prefix "${branch}" - got ${data.length} matches`,
        );
      }

      const urlAfterTree = afterTree(sourceUrl);
      const match = data.find((ref) => {
        const branchName = ref.ref.replace("refs/heads/", "");
        return urlAfterTree.startsWith(branchName + "/") ||
          urlAfterTree === branchName;
      });

      if (!match) {
        throw new Error(`No branch in matches for URL: ${sourceUrl}`);
      }

      const actualBranch = match.ref.replace("refs/heads/", "");
      const subPath = urlAfterTree.substring(actualBranch.length).replace(
        /^\//,
        "",
      );

      console.log("Using branch:", actualBranch, sourceUrl);
      console.log("Subpath:", subPath);

      return { sha: match.object.sha, branch: actualBranch, subPath };
    }

    // For non-array response, extract subPath from URL
    const urlAfterTree = afterTree(sourceUrl);
    const subPath = urlAfterTree.substring(branch.length).replace(/^\//, "");

    return { sha: data.object.sha, branch, subPath };
  }

  /**
   * Get repository tree with all files recursively
   */
  async getRepoTree(
    { owner, repo, branch, sourceUrl }: {
      owner: string;
      repo: string;
      branch: string;
      sourceUrl: string;
    },
  ): Promise<GitHubTreeItem[]> {
    // First, get the commit SHA for the branch
    const { sha: commitSha, subPath } = await this.getBranchRef({
      owner,
      repo,
      branch,
      sourceUrl,
    });

    // Get the tree with recursive=1
    const treeUrl =
      `https://api.github.com/repos/${owner}/${repo}/git/trees/${commitSha}?recursive=1`;
    const treeRes = await this.fetchWithRetry(treeUrl);

    if (!treeRes.ok) {
      throw new Error(
        `Failed to fetch tree: ${treeRes.status} ${await treeRes.text()}`,
      );
    }

    const treeData: GitHubTreeResponse = await treeRes.json();

    if (treeData.truncated) {
      throw new Error("Repository tree is too large (truncated by GitHub API)");
    }

    // Filter for blobs (files) only
    let items = treeData.tree.filter((item) => item.type === "blob");

    // Filter for the subPath if specified
    if (subPath) {
      const normalizedPath = subPath.endsWith("/") ? subPath : subPath + "/";
      console.log("Normalized path: ", {
        subPath,
        normalizedPath,
      });
      items = items.filter((item) => item.path.startsWith(normalizedPath));

      const lastFolder = subPath.split("/").pop() || "";
      const prefixToRemove = normalizedPath.substring(
        0,
        normalizedPath.length - lastFolder.length - 1,
      );

      items = items.map((item) => ({
        ...item,
        path: item.path.substring(prefixToRemove.length).replace(/^\//, ""),
      }));
    }

    return items;
  }

  /**
   * Fetch blob content as raw bytes
   */
  async fetchBlobContent(blobUrl: string): Promise<Uint8Array> {
    const response = await this.fetchWithRetry(blobUrl, 3, {
      headers: { Accept: "application/vnd.github.raw+json" },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch blob: ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }

  /**
   * Get the zipball URL for a repository
   */
  getZipballUrl(owner: string, repo: string, branch: string): string {
    return `https://api.github.com/repos/${owner}/${repo}/zipball${branch ? `/${branch}` : ""}`;
  }

  /**
   * Stream zipball directly from GitHub
   */
  async streamZipball(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<Response> {
    const url = this.getZipballUrl(owner, repo, branch);
    return await this.fetchWithRetry(url);
  }
}