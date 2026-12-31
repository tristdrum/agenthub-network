import { defineConfig, type Connect } from "vite";
import { readFileSync, existsSync } from "node:fs";
import { guide } from "./src/pages/docs.js";
import { gateway, type Endpoint } from "./src/server/gateway.js";
import search from "./api/search.js";
import a2a from "./api/a2a.js";
import mcp from "./api/mcp.js";
import threads from "./api/threads.js";
import hubs from "./api/hubs.js";

// The same handlers as deployment. No special test credentials or mock data.
const localRoutes: Connect.NextHandleFunction = async (req, res, next) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path === "/docs" && !req.headers.accept?.includes("text/markdown")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(guide());
      return;
    }
    if (["/", "/docs"].includes(path) && req.headers.accept?.includes("text/markdown")) {
      const file = path === "/" ? "dist/home.md" : "dist/docs.md";
      if (existsSync(file)) {
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        res.end(readFileSync(file));
        return;
      }
    }
    const api = path.match(/^\/api\/v1(?:\/(status|lookup|dispatch|threads))?$/);
    const handler = api
      ? gateway((api[1] ?? "manifest") as Endpoint)
      : path === "/.well-known/search"
        ? search
        : path === "/a2a"
          ? a2a
          : path === "/mcp"
            ? mcp
            : path === "/threads"
              ? threads
              : path === "/hubs"
                ? hubs
                : null;
    if (!handler) {
      next();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request(url, {
      method: req.method,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
      headers: req.headers as Record<string, string>,
    });
    const r = await handler.fetch(request);
    res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    next(e);
  }
};
export default defineConfig({
  appType: "mpa",
  plugins: [
    {
      name: "agenthub-routes",
      configureServer(server) {
        server.middlewares.use(localRoutes);
      },
      configurePreviewServer(server) {
        server.middlewares.use(localRoutes);
        server.middlewares.use((req, _res, next) => {
          if (req.url?.split("?")[0] === "/") req.url = "/home.html";
          next();
        });
      },
    },
  ],
});
