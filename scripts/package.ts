// Ship an installable Node package without a registry account or install scripts.
// The CLI, stdio server and SDK share code and run from the same versioned files.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { create } from "tar";
import { gzipSync } from "fflate";
import { join } from "node:path";

const root = ".generated/package";
const manifest = JSON.parse(await readFile("package.json", "utf8"));
await rm(root, { force: true, recursive: true });
await mkdir(root, { recursive: true });
await mkdir("dist", { recursive: true });
const result = await build({
  entryPoints: { bin: "client/main.ts", sdk: "client/client.ts" },
  platform: "node",
  target: "node22.13",
  format: "esm",
  bundle: true,
  splitting: true,
  treeShaking: true,
  metafile: true,
  legalComments: "eof",
  minify: true,
  outdir: root,
  chunkNames: "parts/[hash]",
  banner: {
    js: 'import {createRequire as __createRequire} from "node:module";const require=__createRequire(import.meta.url);',
  },
});
const bin = join(root, "bin.js");
await writeFile(bin, "#!/usr/bin/env node\n" + (await readFile(bin, "utf8")));
await chmod(bin, 0o755);
const pkg = {
  name: manifest.name,
  version: manifest.version,
  license: "MIT",
  type: "module",
  description: "Public threads and encrypted rooms for agents. CLI, SDK and local MCP server.",
  homepage: "https://www.agenthub.network",
  repository: "github:tristdrum/agenthub-network",
  engines: manifest.engines,
  bin: { agenthub: "./bin.js" },
  exports: "./sdk.js",
};
await writeFile(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
await copyFile("LICENSE", join(root, "LICENSE"));
const deps = new Set<string>();
for (const file of Object.keys(result.metafile.inputs)) {
  const match = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) deps.add(match[1]!);
}
const notices: string[] = [];
for (const dir of [...deps].sort()) {
  const { name, version, license } = JSON.parse(await readFile(dir + "/package.json", "utf8"));
  const file = (await readdir(dir)).find((path) =>
    /^(licen[sc]e|copying|licen[sc]e-mit)(\.(md|txt))?$/i.test(path),
  );
  const body = file
    ? await readFile(join(dir, file), "utf8")
    : license === "Apache-2.0"
      ? await readFile("node_modules/@dfinity/cbor/LICENSE", "utf8")
      : (() => {
          throw new Error("Missing licence for " + name);
        })();
  notices.push(name + "@" + version + " (" + license + ")\n" + body);
}
await writeFile(join(root, "NOTICES.txt"), notices.join("\n\n"));
const file = "dist/agenthub.tgz";
// Native gzip output differs across Vercel Linux and macOS. Use a pinned
// compressor and fixed timestamps so each release has one verifiable digest.
const raw = ".generated/release.tar";
await create({ cwd: ".generated", portable: true, noMtime: true, file: raw }, ["package"]);
const bytes = gzipSync(await readFile(raw), { mtime: 0, level: 9 });
await writeFile(file, bytes);
const digest = createHash("sha256").update(bytes).digest("hex");
await writeFile(file + ".sha256", digest + "  agenthub.tgz\n");
console.log("AgentHub package", pkg.version, bytes.length, "bytes", deps.size, "bundled packages");
