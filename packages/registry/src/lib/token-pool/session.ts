/**
 * Session and CSRF state management via cookies.
 */

// State parameter for CSRF protection
export function generateState(): string {
  return crypto.randomUUID();
}

export function createStateCookie(state: string): string {
  return `tp_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`;
}

export function getStateFromCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const cookies = Object.fromEntries(
    cookieHeader.split(";").map((c) => {
      const [key, ...rest] = c.trim().split("=");
      return [key, rest.join("=")];
    })
  );
  return cookies["tp_state"] || null;
}

export function clearStateCookie(): string {
  return `tp_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
