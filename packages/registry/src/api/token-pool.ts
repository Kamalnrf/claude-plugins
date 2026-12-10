/**
 * GitHub Token Pool - OAuth endpoints and web UI
 *
 * Collects GitHub tokens from authenticated users to distribute
 * API rate limits across a pool of contributors.
 */

import { Hono } from "hono";
import { escapeHtml } from "../lib/utils.ts";

import { getContributors, getPoolStats, upsertToken } from "../lib/token-pool/db.ts";
import {
  exchangeCodeForToken,
  fetchUser,
  getAuthorizationUrl,
} from "../lib/token-pool/oauth.ts";
import {
  clearStateCookie,
  createStateCookie,
  generateState,
  getStateFromCookie,
} from "../lib/token-pool/session.ts";


// HTML template helpers
const htmlHead = (title: string) => `
<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@picocss/pico@2/css/pico.min.css">
  <style>
    :root {
      --color-healthy: #22c55e;
      --color-warning: #eab308;
      --color-exhausted: #ef4444;
    }
    .hero {
      text-align: center;
      padding: 3rem 0;
    }
    .hero svg {
      width: 80px;
      height: 80px;
      margin-bottom: 1rem;
    }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 1rem;
      margin: 2rem 0;
    }
    .stat-card {
      text-align: center;
      padding: 1.5rem;
      background: var(--pico-card-background-color);
      border-radius: var(--pico-border-radius);
      border: 1px solid var(--pico-muted-border-color);
    }
    .stat-value {
      font-size: 2rem;
      font-weight: 700;
      line-height: 1;
    }
    .stat-value.healthy { color: var(--color-healthy); }
    .stat-value.warning { color: var(--color-warning); }
    .stat-value.exhausted { color: var(--color-exhausted); }
    .stat-label {
      font-size: 0.875rem;
      color: var(--pico-muted-color);
      margin-top: 0.5rem;
    }
    .info-box {
      background: var(--pico-card-background-color);
      border-left: 4px solid var(--pico-primary);
      padding: 1rem 1.5rem;
      border-radius: 0 var(--pico-border-radius) var(--pico-border-radius) 0;
      margin: 1.5rem 0;
    }
    .contributors {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-top: 1rem;
    }
    .contributor {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.25rem 0.75rem 0.25rem 0.25rem;
      background: var(--pico-muted-border-color);
      border-radius: 2rem;
      font-size: 0.875rem;
      text-decoration: none;
      color: inherit;
      transition: background 0.2s;
    }
    .contributor:hover {
      background: var(--pico-muted-color-translucent, rgba(0, 0, 0, 0.05));
    }
    .contributor img {
      width: 24px;
      height: 24px;
      border-radius: 50%;
    }
    footer {
      text-align: center;
      padding: 2rem;
      color: var(--pico-muted-color);
      font-size: 0.875rem;
    }
    footer a { color: inherit; }
    .success-box {
      background: #d1fae5;
      border: 1px solid var(--color-healthy);
      padding: 1.5rem;
      border-radius: var(--pico-border-radius);
      text-align: center;
      margin: 2rem 0;
    }
    .success-box h2 { color: #065f46; margin-bottom: 0.5rem; }
  </style>
</head>
<body>
  <main class="container">
`;

const htmlFoot = `
  </main>
  <footer>
    <a href="https://github.com/Kamalnrf/claude-plugins/tree/main/packages/registry" target="_blank">View source on GitHub</a>
    · Inspired by <a href="https://shields.io/blog/token-pool" target="_blank">Shields.io</a>
  </footer>
</body>
</html>
`;

const githubLogo =
  `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/></svg>`;

async function renderHomePage(): Promise<string> {
  const stats = await getPoolStats();
  const contributors = await getContributors();

  const contributorBadges = contributors
    .map((c) => {
      const username = escapeHtml(c.username);
      const avatar = c.avatar_url
        ? `<img src="${escapeHtml(c.avatar_url)}&s=48" alt="${username}">`
        : "";
      return `<a href="https://github.com/${username}" target="_blank" class="contributor">${avatar}@${username}</a>`;
    })
    .join("");

  return `${htmlHead("GitHub Token Pool")}
    <div class="hero">
      ${githubLogo}
      <h1>GitHub Token Pool</h1>
      <p>Help distribute API rate limits by contributing your GitHub token to the pool.</p>
      <a href="/token-pool/auth" role="button">🐙 Contribute with GitHub</a>
    </div>

    <div class="info-box">
      <strong>Used by:</strong>
      <ul>
        <li><a href="https://claude-plugins.dev">claude-plugins.dev</a> — Agent Skills + Claude Code Plugins registry and skill downloads</li>
      </ul>
    </div>

    <div class="info-box">
      <strong>How it works:</strong>
      <ul>
        <li>Authorize a GitHub OAuth App with <strong>read-only public data</strong> access</li>
        <li>Your token joins a pool used to make GitHub API requests</li>
        <li>Requests are distributed across all contributors</li>
        <li>Revoke access anytime via <a href="https://github.com/settings/applications">GitHub Settings</a></li>
      </ul>
    </div>

    ${
    contributors.length > 0
      ? `
    <h3>Contributors</h3>
    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-value">${stats.total}</div>
        <div class="stat-label">Contributors</div>
      </div>
      <div class="stat-card">
        <div class="stat-value healthy">${stats.healthy}</div>
        <div class="stat-label">Healthy Tokens</div>
      </div>
      <div class="stat-card">
        <div class="stat-value exhausted">${stats.exhausted}</div>
        <div class="stat-label">Exhausted</div>
      </div>
    </div>
    <div class="contributors">${contributorBadges}</div>
    `
      : ""
  }
  ${htmlFoot}`;
}

function renderSuccess(username: string): string {
  return `${htmlHead("Success!")}
    <div class="success-box">
      <h2>✅ Success!</h2>
      <p>Thanks <strong>@${escapeHtml(username)}</strong>! Your token has been added to the pool.</p>
    </div>
    <p style="text-align: center;">
      You can revoke access anytime at 
      <a href="https://github.com/settings/applications">GitHub Settings</a>.
    </p>
    <p style="text-align: center;"><a href="/token-pool">← Back to pool status</a></p>
  ${htmlFoot}`;
}

function renderError(title: string, message: string): string {
  return `${htmlHead(title)}
    <div class="hero">
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
      <a href="/token-pool" role="button">← Back</a>
    </div>
  ${htmlFoot}`;
}

// Routes, mounted at /token-pool
export const tokenPool = new Hono();

tokenPool.get("/", async (c) => c.html(await renderHomePage()));

tokenPool.get("/auth", (c) => {
  const redirectUri = new URL("callback", `${new URL(c.req.url).origin}/token-pool/`).toString();
  const state = generateState();
  c.header("Set-Cookie", createStateCookie(state));
  return c.redirect(getAuthorizationUrl(state, redirectUri));
});

tokenPool.get("/callback", async (c) => {
  const { code, state, error } = c.req.query();

  if (error) {
    return c.html(renderError("Authorization Error", `GitHub returned: ${error}`), 400);
  }
  if (!code || !state) {
    return c.html(renderError("Invalid Request", "Missing authorization code or state"), 400);
  }

  const savedState = getStateFromCookie(c.req.header("cookie") ?? null);
  if (!savedState || savedState !== state) {
    return c.html(renderError("Security Error", "State mismatch - possible CSRF attack"), 400);
  }

  const tokenResult = await exchangeCodeForToken(code);
  if ("error" in tokenResult) {
    return c.html(renderError("Token Exchange Failed", tokenResult.error), 502);
  }

  const userResult = await fetchUser(tokenResult.token);
  if ("error" in userResult) {
    return c.html(renderError("GitHub API Error", userResult.error), 502);
  }

  await upsertToken(
    String(userResult.user.id),
    userResult.user.login,
    userResult.user.avatar_url,
    tokenResult.token,
  );

  c.header("Set-Cookie", clearStateCookie());
  return c.html(renderSuccess(userResult.user.login));
});

tokenPool.get("/status", async (c) => c.json(await getPoolStats()));
