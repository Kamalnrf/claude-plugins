import { createHash } from "node:crypto";

export function computeHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

const FTS5_KEYWORDS = new Set(["AND", "OR", "NOT", "NEAR"]);

export function sanitizeFtsQuery(query: string) {
  const terms = query
    .trim()
    // Match FTS5's unicode61 token boundaries so names like
    // "frontend-design" search for "frontend design", not "frontenddesign".
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .map((term) => {
      const cleaned = term.trim();
      if (!cleaned || cleaned.length < 2) return null; // min length filter

      // Quote FTS5 keywords to treat as literals
      if (FTS5_KEYWORDS.has(cleaned.toUpperCase())) {
        return `"${cleaned}"`; // no prefix match for keywords
      }

      return cleaned.length >= 4 ? `${cleaned}*` : `"${cleaned}"`;
    })
    .filter(Boolean);

  return terms.length ? terms.join(" ") : null;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
