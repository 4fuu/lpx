<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.svg">
    <img src="docs/assets/wordmark-light.svg" alt="lpx" width="310">
  </picture>
</p>

lpx lets coding agents browse the web from the terminal. An agent can open a JavaScript page, click a button, wait for the content to change, and read the result without reloading the page or writing a browser script.

Start with `lpx --help`. The offline guide includes commands, examples, output formats, and how to recover from errors. An agent can use it without a separate skill or this README.

## Features

- Run fully headless on servers, in containers, or in CI. [Lightpanda](https://github.com/lightpanda-io/browser) executes JavaScript without a display server, GPU, or Chromium installation.
- Inspect a page with `lpx snapshot`, then click or fill fields using the numbered elements in the output. Each command works on the same live page. lpx never automatically repeats a failed action.
- Keep accounts separate with `--session NAME`. Each session has its own page and cookies. Only cookies survive a graceful restart, and they stay on the local machine.
- Get article text with `lpx read`, or choose `--format markdown` or `--format html` for structured article content. Add `--json` for the title, authors, publication date, and, with Markdown or HTML, images, code blocks, and footnotes. The [webxtract](https://github.com/taehnkim/webxtract) model runs on your CPU using the rendered HTML. It ships with the package and needs no LLM or external extraction API.

## Requirements

- Node.js 22.23.4 or newer on macOS or Linux (glibc), x64 or arm64.
- npm installs the matching Lightpanda binary automatically through `@lightpanda/browser`. To use an existing binary, set `LIGHTPANDA_EXECUTABLE_PATH`.

## Install

```sh
npm install -g @4fu/lpx
lpx --help
```

To install from a checkout, run `npm ci` and then `npm install -g "./$(npm pack --silent)"` from the repository root.

Maintainers: follow the [npm release guide](docs/release.md) for versioning, packaging, and verification.

## Quick start

Extract the article “Go maps in action” as JSON:

```sh
lpx read https://go.dev/blog/maps --json
```

`read` without a URL extracts the current live page without reloading it. `isArticle: false` is a successful extraction; inspect the result with `--json`, `markdown`, or `html`.

Work in a named session with a live page:

```sh
lpx --session work open https://example.com
lpx --session work snapshot
lpx --session work click 'a'
lpx --session work wait 'h1'
lpx --session work read --json
lpx session list
lpx --session work close
```

Page commands include `open`, `read`, `html`, `markdown`, `snapshot`, `click`, `fill`, `press`, `scroll`, `wait`, and `back`. Targets are CSS selectors or `@ID` references from `snapshot`; snapshot IDs go stale after DOM changes.

`back` traverses only same-document `pushState` history. Opening a URL resets history to one entry, so `back` does not revisit earlier documents.

## Secrets and cookie state

Pass secrets through stdin rather than command-line arguments:

```sh
printf '%s' "$LPX_SECRET" | lpx --session work fill '#password' --stdin
lpx --session work press Enter
```

Fill values are redacted from errors and never logged.

Cookie state can be exported, imported, or cleared:

```sh
lpx --session work state export "$HOME/.lpx/work-cookies.json"
lpx --session work state import "$HOME/.lpx/work-cookies.json"
lpx --session work state clear
```

State files are CDP/Puppeteer cookie JSON arrays capped at 1 MiB. Each valid state command closes the session's live page. Invalid input, such as malformed JSON, invalid cookie fields, an oversized file, or an unsafe export target, fails before closing and leaves the live page and stored cookies unchanged.

Only cookies persist across restarts: no localStorage, sessionStorage, DOM, JavaScript state, history, or snapshot IDs. Graceful close (`close`, `session close`, idle timeout, or `stop`) persists cookies; a crash or SIGKILL may lose recent changes, including logout.

`LPX_HOME` defaults to `~/.lpx` and must be a private directory owned by you with mode `0700`, no group or other access, and no symlink. lpx creates its directories with mode `0700` and writes stored cookies and exported state files with mode `0600`. Cookie state and exports contain secrets; protect them and avoid shared or temporary locations.

## Native Lightpanda commands

`fetch`, `serve`, `mcp`, `agent`, `run`, `version`, `completion`, `help <native-command>`, and `native <args...>` run the Lightpanda binary directly with arguments, stdio, exit status, and signals passed through unchanged. They do not use lpx sessions, cookies, or the daemon, and they never fall back to the daemon. A missing binary exits 1. Discover native options with `lpx help <native-command>`.
