import { z } from "zod";

/**
 * Zod schema for marketplace.json structure
 */
const PluginSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    version: z.string().optional(),
    category: z.string().optional(),
    skills: z.array(z.string()).optional(),
  })
  .passthrough(); // Allow ALL other fields

const MarketplaceSchema = z
  .object({
    name: z.string().min(1),
    plugins: z.array(PluginSchema),
  })
  .passthrough();

export type MarketplaceData = z.infer<typeof MarketplaceSchema>;
export type PluginData = z.infer<typeof PluginSchema>;

/**
 * Parse and validate marketplace.json content
 * Handles both standard marketplace format and non-standard single plugin format
 */
export function parseMarketplace(
  jsonString: string,
  repoFullName: string,
): MarketplaceData | null {
  try {
    const jsonData = JSON.parse(jsonString);

    // First, try standard marketplace.json format
    const result = MarketplaceSchema.safeParse(jsonData);

    if (result.success) {
      return result.data;
    }

    // If standard format fails, check if this is a single plugin definition
    // (no marketplace wrapper, just a plugin object)
    if (jsonData.name && !jsonData.plugins) {
      console.log(
        `Detected single plugin format in ${repoFullName}, attempting to wrap...`,
      );

      // Try to wrap it as a marketplace with one plugin
      const wrapped = {
        name: jsonData.name,
        owner: jsonData.author || jsonData.owner || { name: "Unknown" },
        plugins: [jsonData],
      };

      const wrappedResult = MarketplaceSchema.safeParse(wrapped);
      if (wrappedResult.success) {
        console.log(`Successfully wrapped single plugin from ${repoFullName}`);
        return wrappedResult.data;
      }
    }

    // Still failed - log the errors
    console.error(`Invalid marketplace.json from ${repoFullName}:`);
    console.error(
      `Validation errors: ${JSON.stringify(result.error.issues, null, 2)}`,
    );
    return null;
  } catch (error) {
    console.error(
      `Failed to parse JSON from ${repoFullName}:`,
      error instanceof Error ? error.message : String(error),
    );
    console.error(`Stack: ${error instanceof Error ? error.stack : ""}`);
    return null;
  }
}

/**
 * Transform marketplace data into database plugin records
 */
export function transformToDbPlugins(
  marketplace: MarketplaceData,
  repoOwner: string,
  repoUrl: string,
  repoStars: number = 0,
): Array<{
  id: string;
  name: string;
  namespace: string;
  gitUrl: string;
  description: string;
  keywords: string;
  skills: string;
  category: string | null;
  version: string;
  author: string;
  metadata: string;
  stars: number;
  verified: boolean;
  downloads: number;
  createdAt: string;
  updatedAt: string;
}> {
  return marketplace.plugins.map((plugin: any) => {
    // Safe getter helper
    const get = (obj: any, key: string, defaultValue: any = null) => {
      return obj?.[key] ?? defaultValue;
    };

    // Simple author extraction - just get a string
    let author = "Unknown";
    const pluginAuthor = get(plugin, "author");
    if (typeof pluginAuthor === "string") {
      author = pluginAuthor;
    } else if (pluginAuthor?.name) {
      author = pluginAuthor.name;
    } else {
      const marketplaceOwner = get(marketplace, "owner");
      const marketplacePublisher = get(marketplace, "publisher");
      if (typeof marketplacePublisher === "string") {
        author = marketplacePublisher;
      } else if (marketplaceOwner?.name) {
        author = marketplaceOwner.name;
      } else {
        author = repoOwner;
      }
    }

    // Simple version - use plugin version, fallback to marketplace, then default
    let version = get(plugin, "version");
    if (!version || !/^\d+\.\d+\.\d+/.test(version)) {
      const marketplaceVersion = get(marketplace, "version");
      version = marketplaceVersion && /^\d+\.\d+\.\d+/.test(marketplaceVersion)
        ? marketplaceVersion
        : "1.0.0";
    }

    // Extract keywords from various sources
    const keywords = get(plugin, "keywords", []);
    const tags = get(plugin, "tags", []);
    const allKeywords = [...keywords, ...tags].filter(
      (k: any) => typeof k === "string",
    );

    // Everything else goes into metadata
    const metadata = {
      homepage: get(plugin, "homepage"),
      repository: get(plugin, "repository"),
      license: get(plugin, "license"),
      commands: get(plugin, "commands"),
      agents: get(plugin, "agents"),
      mcpServers: get(plugin, "mcpServers"),
      // Include any other fields that might be useful later
      ...(plugin.bugs && { bugs: plugin.bugs }),
      ...(plugin.features && { features: plugin.features }),
      ...(plugin.requirements && { requirements: plugin.requirements }),
    };

    return {
      id: crypto.randomUUID(),
      name: plugin.name,
      namespace: `@${repoOwner}/${marketplace.name}`,
      gitUrl: repoUrl,
      description: get(plugin, "description", ""),
      keywords: JSON.stringify(allKeywords),
      category: get(plugin, "category"),
      skills: JSON.stringify(plugin.skills || []),
      version: version,
      author: author,
      metadata: JSON.stringify(metadata),
      stars: repoStars,
      verified: false,
      downloads: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });
}