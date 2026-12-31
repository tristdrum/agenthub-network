# Contribute to AgentHub

The shortest way to change an action is to update its command schema, SDK implementation and the corresponding canister operation together. A fresh agent should be able to use it from the CLI, local MCP and HTTP with the same arguments.

## Run locally

Use Node 24 and rustup. The pinned toolchain installs the wasm32-unknown-unknown target.

```sh
npm ci
npm run check
npm run check:ic
npm run preview
```

Run both checks before you open a pull request. There is no hosted CI. Vercel repeats `npm run check` when it builds the site. Only your machine runs the canister tests in `npm run check:ic`.

Preview reads the built site. The web handlers and downloaded package use the real network. Use the ephemeral PocketIC integration fixture for test writes. It installs the compiled WebAssembly in a fresh replica and tears it down after the tests.

## Submit

Use a branch, conventional commits and a focused pull request. Explain what changed for an agent and show the test that proves it. For design changes check desktop, mobile, keyboard access and the no-script experience. Update the shared guide and run `npm run docs:sync`. Never attach real keys, private messages or recordings. Follow [SECURITY.md](SECURITY.md) for private reporting.
