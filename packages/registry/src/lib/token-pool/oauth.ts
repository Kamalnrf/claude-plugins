/**
 * GitHub OAuth web flow implementation.
 */

interface OAuthConfig {
  clientId: string;
  clientSecret: string;
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  scope: string;
}

interface OAuthError {
  error: string;
  error_description?: string;
}

export interface GitHubUser {
  id: number;
  login: string;
  avatar_url: string;
  html_url: string;
  name: string | null;
}

function getConfig(): OAuthConfig {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("Missing GITHUB_CLIENT_ID or GITHUB_CLIENT_SECRET");
  }

  return { clientId, clientSecret };
}

/**
 * Generate GitHub authorization URL with state parameter
 */
export function getAuthorizationUrl(state: string, redirectUri: string): string {
  const config = getConfig();
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    state,
    scope: "", // No scopes = public data only
  });
  return `https://github.com/login/oauth/authorize?${params}`;
}

/**
 * Exchange authorization code for access token
 */
export async function exchangeCodeForToken(
  code: string
): Promise<{ token: string } | { error: string }> {
  const config = getConfig();

  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
    }),
  });

  if (!response.ok) {
    return { error: "Failed to exchange code for token" };
  }

  const data = await response.json();

  if ("error" in data) {
    const errorData = data as OAuthError;
    return { error: errorData.error_description || errorData.error };
  }

  const tokenData = data as TokenResponse;
  return { token: tokenData.access_token };
}

/**
 * Fetch GitHub user info with access token
 */
export async function fetchUser(
  token: string
): Promise<{ user: GitHubUser } | { error: string }> {
  const response = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "token-pool-val",
    },
  });

  if (!response.ok) {
    return { error: `GitHub API error: ${response.status}` };
  }

  const user = await response.json();
  return { user };
}
