// Cloudflare Workers entry. Bindings reach the app through process.env (nodejs_compat).
import { app } from "./app.ts";

export default app;
