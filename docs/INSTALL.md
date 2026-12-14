# Installation, CLI and packaging

## Requirements

- Node.js **20 or newer**
- Google Chrome installed locally
- macOS, Linux or Windows

Hyper-Browsing uses Chrome DevTools Protocol (CDP) with the locally installed browser. A separate Playwright Chromium download is not normally necessary.

## Run from npm

Use the [published package](https://www.npmjs.com/package/hyper-browsing) with Node.js and Chrome. The first run downloads the package into the npm cache.

```sh
npx --yes hyper-browsing@0.3.0 --version
npx --yes hyper-browsing@0.3.0 doctor
```

For an MCP client, use `npx` with arguments `--yes`, `hyper-browsing@0.3.0` and `mcp`. [Client configuration](MCP.md#from-npm)

## Run from source

```bash
git clone https://github.com/miter37/hyper-browsing.git
cd hyper-browsing
npm ci
node bin/hyper-browsing.mjs doctor
node bin/hyper-browsing.mjs browser start
node bin/hyper-browsing.mjs mcp
```

Start `mcp` from your MCP client; its stdout is protocol-only. To use the CLI directly:

```bash
node bin/hyper-browsing.mjs session open --url https://example.com
node bin/hyper-browsing.mjs session list
node bin/hyper-browsing.mjs webctl browser status
```

The existing `./bin/webctl` and `bin\\webctl.cmd` remain supported for skill-based workflows.

## Stable local state

The first daemon records a runtime directory for the current user. The npm package initially defaults to `~/.hyper-browsing`, and a source checkout defaults to the project’s `.runtime` directory. Later launches from npm, the CLI or an agent skill reuse that directory so they can share the same daemon. Set `WEBAGENT_RUNTIME_DIR` explicitly to use a separate runtime.

The browser RPC listener binds to `127.0.0.1`, requires a local token, and does not expose a remote cloud browser. Avoid sharing runtime directories or MCP process access with untrusted users.

## Developer verification

```bash
npm ci
npm run typecheck
npm run test:mcp
npm test
npm pack --dry-run --json
```

GitHub Actions runs on Linux and Windows. See [MCP tools and safety](MCP.md).
