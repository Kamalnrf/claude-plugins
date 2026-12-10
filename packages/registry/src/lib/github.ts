import {
  getToken,
  syncTokenHealth,
} from "./token-pool/pool.ts";
import { z } from "zod";

const REQUESTS_PER_INTERVAL = 80;
const INTERVAL_MS = 1000;

export type Bucket = {
  min: number;
  max: number;
  count: number;
};

/**
 * GitHub code search response types
 */
const GitHubSearchItemSchema = z.object({
  name: z.string(),
  path: z.string(),
  sha: z.string(),
  url: z.string().url(),
  html_url: z.string().url(),
  repository: z.object({
    id: z.number(),
    full_name: z.string(),
    html_url: z.string().url(),
    owner: z.object({
      login: z.string(),
    }),
  }),
});

const GitHubRepoSchema = z.object({
  id: z.number(),
  full_name: z.string(),
  stargazers_count: z.number(),
  updated_at: z.string(),
  html_url: z.string().url(),
  fork: z.boolean(),
  default_branch: z.string(),
});

const GitHubTreeSchema = z.object({
  sha: z.string(),
  truncated: z.boolean().optional(),
  tree: z.array(
    z.object({
      path: z.string(),
      type: z.enum(["blob", "tree", "commit"]),
      sha: z.string().optional(),
      size: z.number().optional(),
    }),
  ),
});

export type GitHubTree = z.infer<typeof GitHubTreeSchema>;

export type ListRepoFilesResult = {
  repoFullName: string;
  repoHtmlUrl: string;
  defaultBranch: string;
  files: Array<{ path: string; type: "blob" | "tree" }>;
  truncated: boolean;
};

const GitHubSearchResponseSchema = z.object({
  total_count: z.number(),
  incomplete_results: z.boolean(),
  items: z.array(GitHubSearchItemSchema),
});

export type GitHubSearchItem = z.infer<typeof GitHubSearchItemSchema>;
export type GitHubSearchResponse = z.infer<typeof GitHubSearchResponseSchema>;
export type GitHubRepo = z.infer<typeof GitHubRepoSchema>;

/**
 * GitHub API client with rate limit handling
 */
export class GitHubClient {
  private baseUrl = "https://api.github.com";
  private apiVersion = "2022-11-28";
  private tokens = REQUESTS_PER_INTERVAL;
  private lastRefill = Date.now();

  /**
   * Search for files matching a path pattern
   */
  async searchCode(
    query: string,
    page: number = 1,
  ): Promise<GitHubSearchResponse> {
    const url = `${this.baseUrl}/search/code?q=${
      encodeURIComponent(query)
    }&per_page=100&page=${page}`;

    const response = await this.fetchWithRetry(url);

    // Check rate limit
    const remaining = parseInt(
      response.headers.get("x-ratelimit-remaining") || "10",
    );
    const resetTime = parseInt(
      response.headers.get("x-ratelimit-reset") || "0",
    );

    console.log(
      `GitHub rate limit: ${remaining}/10 remaining, resets at ${
        new Date(resetTime * 1000).toISOString()
      }`,
    );

    if (remaining <= 2) {
      const waitSeconds = resetTime - Math.floor(Date.now() / 1000) + 5;
      if (waitSeconds > 0) {
        console.warn(
          `Rate limit low. Waiting ${waitSeconds}s before continuing...`,
        );
        await this.sleep(waitSeconds * 1000);
      }
    }

    if (!response.ok) {
      throw new Error(
        `GitHub search failed: ${response.status} ${response.statusText}`,
      );
    }

    const data = await response.json();
    return GitHubSearchResponseSchema.parse(data);
  }

  /**
   * Fetch raw file content from repository
   */
  async fetchFileContent(repoFullName: string, path: string): Promise<string> {
    const url = `${this.baseUrl}/repos/${repoFullName}/contents/${path}`;

    const response = await this.fetchWithRetry(url);

    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${path} from ${repoFullName}: ${response.status}`,
      );
    }

    const data = await response.json();

    // Decode base64 content
    if (data.encoding === "base64" && data.content) {
      return atob(data.content.replace(/\n/g, ""));
    }

    throw new Error(`Unexpected content encoding: ${data.encoding}`);
  }

  /**
   * Fetch repository metadata (stars, updated_at, etc.)
   */
  async fetchRepoMetadata(repoFullName: string): Promise<GitHubRepo> {
    const url = `${this.baseUrl}/repos/${repoFullName}`;

    const response = await this.fetchWithRetry(url);

    if (!response.ok) {
      throw new Error(
        `Failed to fetch repo metadata for ${repoFullName}: ${response.status}`,
      );
    }

    const data = await response.json();
    return GitHubRepoSchema.parse(data);
  }

  async findBuckets(
    baseQuery: string,
    {
      min,
      max,
      maxPerBucket = 950,
      minSpan = 100,
    }: {
      min: number;
      max: number;
      maxPerBucket?: number;
      minSpan?: number;
    },
  ): Promise<Array<Bucket>> {
    const query = `${baseQuery} size:${min}..${max}`;
    const count = (await this.searchCode(query)).total_count ?? 0;
    console.log("Query =>", {
      query,
      count,
    });

    if (count === 0) return [];

    if (count <= maxPerBucket || (max - min) <= minSpan) {
      return [{ min, max, count }];
    }

    // Split the range and recurse
    const mid = Math.floor((min + max) / 2);
    const left = await this.findBuckets(
      baseQuery,
      { min: min, max: mid, maxPerBucket, minSpan },
    );
    const right = await this.findBuckets(
      baseQuery,
      { min: mid + 1, max: max, maxPerBucket, minSpan },
    );
    return [...left, ...right];
  }

  /**
   * Fetch with exponential backoff retry
   */
  private async fetchWithRetry(
    url: string,
    maxRetries: number = 3,
  ): Promise<Response> {
    // Throttling requests to Github before any attempts
    await this.waitForToken();

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const t = await getToken();
        if (!t?.token) {
          throw new Error("No Github token found");
        }

        const response = await fetch(url, {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${t.token}`,
            "X-GitHub-Api-Version": this.apiVersion,
            // GitHub rejects requests without one, and Workers' fetch doesn't add it
            "User-Agent": "claude-plugins-registry",
          },
        });

        await syncTokenHealth(t.id, response);
        // Handle rate limiting with Retry-After
        if (response.status === 429 || response.status === 403) {
          console.log(
            `Rate limited. with ${t.id}, retrying with new token`,
          );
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

  private async waitForToken(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    if (elapsed >= INTERVAL_MS) {
      const intervals = Math.floor(elapsed / INTERVAL_MS);
      this.tokens = Math.min(
        REQUESTS_PER_INTERVAL,
        this.tokens + intervals * REQUESTS_PER_INTERVAL,
      );
      this.lastRefill = now;
    }

    if (this.tokens > 0) {
      this.tokens--;
      return;
    }

    const delay = Math.max(0, INTERVAL_MS - (Date.now() - this.lastRefill));
    await this.sleep(delay);
    // After waiting, consume a token
    if (this.tokens > 0) this.tokens--;
    else this.tokens = Math.max(0, this.tokens - 1);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * List all files in a repository using the Git Trees API
   */
  async listRepoFiles(
    repoFullName: string,
  ): Promise<ListRepoFilesResult> {
    const repo = await this.fetchRepoMetadata(repoFullName);
    const url =
      `${this.baseUrl}/repos/${repoFullName}/git/trees/${repo.default_branch}?recursive=1`;
    const response = await this.fetchWithRetry(url);

    if (!response.ok) {
      throw new Error(
        `Failed to fetch tree for ${repoFullName}: ${response.status}`,
      );
    }

    const data = await response.json();
    const tree = GitHubTreeSchema.parse(data);

    return {
      repoFullName: repo.full_name,
      repoHtmlUrl: repo.html_url,
      defaultBranch: repo.default_branch,
      files: tree.tree
        .filter((item) => item.type === "blob" || item.type === "tree")
        .map((item) => ({
          path: item.path,
          type: item.type as "blob" | "tree",
        })),
      truncated: tree.truncated ?? false,
    };
  }

  /**
   * Fetch the date when a file was first committed using GitHub REST API.
   * Uses Link header pagination to find the last page (oldest commit).
   * Returns ISO date string or null if unable to determine.
   */
  async fetchFirstCommitDate(
    repoFullName: string,
    filePath: string,
  ): Promise<string | null> {
    try {
      // First request: get commits for this file with per_page=1 to check Link header
      const url = `${this.baseUrl}/repos/${repoFullName}/commits?path=${
        encodeURIComponent(filePath)
      }&per_page=1`;
      const response = await this.fetchWithRetry(url);

      if (!response.ok) {
        console.error(
          `Failed to fetch commits for ${repoFullName}/${filePath}: ${response.status}`,
        );
        return null;
      }

      // Parse Link header to find last page
      const linkHeader = response.headers.get("Link");
      let lastPage = 1;

      if (linkHeader) {
        // Link header format: <url>; rel="next", <url>; rel="last"
        const lastMatch = linkHeader.match(
          /<[^>]+[?&]page=(\d+)[^>]*>;\s*rel="last"/,
        );
        if (lastMatch) {
          lastPage = parseInt(lastMatch[1], 10);
        }
      }

      // If only one page, the first response already has the oldest commit
      if (lastPage === 1) {
        const commits = await response.json();
        if (commits.length === 0) {
          return null;
        }
        // Single page means this is also the oldest
        const oldestCommit = commits[0];
        return oldestCommit?.commit?.author?.date ||
          oldestCommit?.commit?.committer?.date || null;
      }

      // Fetch the last page to get the oldest commit
      const lastPageUrl = `${this.baseUrl}/repos/${repoFullName}/commits?path=${
        encodeURIComponent(filePath)
      }&per_page=1&page=${lastPage}`;
      const lastPageResponse = await this.fetchWithRetry(lastPageUrl);

      if (!lastPageResponse.ok) {
        console.error(
          `Failed to fetch last page of commits for ${repoFullName}/${filePath}: ${lastPageResponse.status}`,
        );
        return null;
      }

      const lastPageCommits = await lastPageResponse.json();
      if (lastPageCommits.length === 0) {
        return null;
      }

      const oldestCommit = lastPageCommits[0];
      return oldestCommit?.commit?.author?.date ||
        oldestCommit?.commit?.committer?.date || null;
    } catch (error) {
      console.error(
        `Failed to fetch first commit date for ${repoFullName}/${filePath}:`,
        error,
      );
      return null;
    }
  }
}