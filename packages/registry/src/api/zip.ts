/**
 * GitHub ZIP API, ported from the github-zip-api val.
 * GET /zip?source=<github-url> streams a repository or subdirectory as a ZIP.
 */
import { Hono } from "hono";
import * as fflate from "fflate";
import { GitHubClient } from "../zip/github.ts";
import { getLogger } from "../lib/logger.ts";

export const zip = new Hono();
const githubClient = new GitHubClient();

zip.get("/zip", async (c) => {
  const sourceUrl = c.req.query("source");
  if (!sourceUrl) {
    return c.json({ error: "Source URL Missing" }, 400);
  }

  const parsed = githubClient.parseUrl(sourceUrl);
  if (!parsed) {
    return c.json({ error: "Invalid GitHub URL" }, 400);
  }

  const { owner, repo, branch, path } = parsed;
  const filename = path ? path.split("/").pop() || repo : repo;
  const headers = {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${filename}.zip"`,
  };

  try {
    if (!path) {
      const zipballResponse = await githubClient.streamZipball(owner, repo, branch);
      if (!zipballResponse.ok) {
        return c.json({ error: "Failed to fetch zipball" }, 502);
      }
      return new Response(zipballResponse.body, { headers });
    }

    // For subdirectories, fetch files individually and compress
    const files = await githubClient.getRepoTree({ owner, repo, branch, sourceUrl });
    if (files.length === 0) {
      return c.json({ error: "No files found in the specified path" }, 400);
    }

    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    const archive = new fflate.Zip((err, data, final) => {
      if (err) {
        writer.abort(err);
        return;
      }
      writer.write(data);
      if (final) writer.close();
    });

    // Stream files into the archive in the background, one blob at a time. Waiting on
    // writer.ready stops fetching while a slow client catches up, and fails once it disconnects.
    (async () => {
      try {
        for (const file of files) {
          await writer.ready;
          const content = await githubClient.fetchBlobContent(file.url);
          const entry = new fflate.ZipPassThrough(file.path);
          archive.add(entry);
          entry.push(content, true);
        }
        archive.end();
      } catch (err) {
        writer.abort(err);
      }
    })();

    return new Response(readable, { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    getLogger(c).error("Error creating ZIP", { error: message, sourceUrl });
    return c.json({ error: message }, message.includes("Failed to fetch") ? 502 : 500);
  }
});
