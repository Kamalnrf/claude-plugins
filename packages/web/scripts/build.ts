// Production build without deploying. Alchemy injects the Cloudflare adapter on deploy,
// so a bare `astro build` fails; this adds the same adapter for a local check.
import { build } from "astro";
import { distilledCloudflare } from "@alchemy.run/frontend-frameworks/astro/cloudflare";

await build({ root: process.cwd(), integrations: [distilledCloudflare()] });
