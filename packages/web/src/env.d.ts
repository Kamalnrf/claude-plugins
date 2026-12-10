// The parts of `cloudflare:workers` the site uses, with the bindings set in alchemy.run.ts.
// Declared here because @cloudflare/workers-types would replace the DOM types the client code needs.
declare module "cloudflare:workers" {
	export const env: {
		/** The registry Worker, bound when it is deployed alongside the site */
		REGISTRY?: { fetch(input: string, init?: RequestInit): Promise<Response> };
		REGISTRY_API_URL?: string;
		CF_WEB_ANALYTICS_TOKEN?: string;
	};
	export function waitUntil(promise: Promise<unknown>): void;
}
