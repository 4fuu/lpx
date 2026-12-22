export const ROOT_HELP = `LPX - local browser CLI for agents

Local-only Lightpanda daemon with named sessions and webxtract extraction.
This offline help is complete; no README or Skill is needed. No network
fallback or cloud sync.

USAGE
  lpx [--session NAME] <command> [args...]
  lpx --help | -h | help             root help (offline)
  lpx <native-command> [args...]     native passthrough (first argument)
  lpx native <args...>               same, arguments passed unchanged
  lpx help <native-command>          native help through passthrough

GLOBAL OPTIONS AND OUTPUT
  --session NAME   Leading only, before the command; default "default";
                   must match ^[a-zA-Z0-9_-]{1,48}$; invalid exits 2.
  --help, -h       Root help before "--"; use "--" before values starting "-".
  Non-empty results print to stdout with one trailing newline; empty results
  print nothing. Errors print to stderr as "lpx: <message>".
  Exit 0 success, 1 runtime failure, 2 usage error. Usage is validated before
  reading stdin, contacting the daemon, or spawning a browser. No retry/replay.

PAGE COMMANDS (selected session's live page; navigation uses networkidle)
  open URL [--wait-selector CSS]
      Navigate http(s) URL once, optionally wait for CSS. Prints status.
  read [URL] [--json] [--wait-selector CSS]
      With URL: navigate once, then extract. Without URL: read current page
      only, never reload. Plain output is bodyText or empty. --json outputs one
      object: url plus webxtract fields including isArticle, title, authors,
      publishedAt, bodyText, confidence fields, and modelVersion.
      isArticle:false is success (exit 0). No Markdown fallback. Extraction
      input limit is 10 MiB UTF-8 (inputTooLarge).
  html | markdown       Current rendered HTML or Markdown, no reload.
  snapshot              Semantic tree with numeric backend IDs for @ID.
                        IDs go stale after DOM replacement; refresh or use CSS.
  click CSS|@ID         Click selector or @ID (positive safe integer).
  fill CSS|@ID TEXT     Fill field; multiple words join with one space.
                        --stdin reads exact UTF-8 stdin (including newline) as
                        TEXT and cannot combine with TEXT. Values are redacted
                        from errors and never logged. Serialized requests are
                        capped at 64 KiB, so keep stdin under that limit.
  press KEY             Press a key, e.g. Enter, Tab, Escape, ArrowDown.
  scroll up|down        Scroll about one viewport; up stops at top.
  wait CSS              Wait for selector, e.g. after click/fill/navigation.
  back                  Go back and print URL. Only same-document pushState
                        history is traversed; otherwise NO_HISTORY. goto
                        resets history to one entry, so earlier documents are
                        not revisited.

SESSION, DAEMON, AND COOKIE STATE
  close                 Close selected session, flush cookies, end live page.
  session list          List active session names, sorted, one per line.
  session close NAME    Close NAME (uses NAME, not --session); flush cookies.
  stop                  Flush all sessions and stop the local daemon.
  state import FILE     Validate FILE, then close live page and replace cookies.
  state export FILE     Validate FILE, then close live page and overwrite FILE.
  state clear           Close live page and persist empty cookies [].
      Invalid import/export FILE leaves the live page intact; valid state
      operations end it. FILE resolves to an absolute path from the current
      directory. Export overwrites existing regular files, refuses non-regular
      targets, and cannot target internal LPX files (socket, lock, session
      cookie files). State is only a CDP/Puppeteer cookie JSON array capped at
      1 MiB; cookie objects need string name, value, domain, path and optional
      expires, httpOnly, secure, session, sameSite. Only cookies persist across
      restarts: no localStorage, sessionStorage, DOM, JS, history, or snapshot
      IDs. Export files contain secrets; protect them and avoid shared or
      temporary locations.

DEFAULTS, LIMITS, AND STORAGE
  Session default: default. Idle close: 15 minutes (flushes cookies).
  LPX_HOME: ~/.lpx by default; private mode 0700 directories, 0600 files.
  Daemon: local Unix socket, started on demand, one instance; same-session ops
  serialized. Serialized request cap: 64 KiB. Extraction input cap: 10 MiB.
  Cookie state cap: 1 MiB. Cookies flush on graceful close, idle close, stop;
  crash/SIGKILL may lose the last changes, including logout.

WORKFLOWS
  Read an article:        lpx read https://example.com/article --json
  Dynamic page:           lpx open URL --wait-selector '#ready'
                          lpx snapshot; lpx click @12; lpx wait '#result'
                          lpx read --json; lpx scroll down; lpx back
  Named session:          lpx --session work open URL; lpx --session work read
                          lpx session list; lpx session close work
  Secret fill (env only): printf '%s' "$LPX_SECRET" | lpx fill '#password' --stdin
                          lpx press Enter
  Cookie state:           lpx --session work state export "$HOME/.lpx/work-cookies.json"
                          lpx --session work state import "$HOME/.lpx/work-cookies.json"
                          lpx --session work state clear
  Stop everything:        lpx stop

NATIVE PASSTHROUGH
  fetch, serve, mcp, agent, run, version, completion, help <native-command>,
  and native <args...> run the Lightpanda binary directly as the first
  argument, before LPX option parsing. They do not use LPX sessions, cookies,
  or the daemon. argv, stdin, stdout, stderr, exit status, and signals pass
  through unchanged. Binary lookup via SDK findBinary(): $LIGHTPANDA_EXECUTABLE_PATH,
  $LIGHTPANDA_BIN, ~/.cache/lightpanda-node, bundled @lightpanda/browser
  package, then lightpanda on PATH. Discover native options with
  lpx help <native-command> or lpx native help <command>. Missing binary exits
  1; install with npx @lightpanda/browser install or set an env override.

ERROR RECOVERY AND SAFETY
  Usage errors (exit 2): unknown command/option, missing/extra args, bad URL,
  session name, @ID, scroll direction, or fill --stdin/TEXT conflict.
  NO_PAGE: run open URL or read URL first.
  TIMEOUT / HTTP_ERROR: slow page or HTTP 4xx/5xx; retry with --wait-selector
  or wait CSS, check URL. No automatic retry or replay after timeout/disconnect.
  NO_HISTORY: back only traverses same-document pushState entries.
  NodeNotFound / stale @ID: run snapshot again or use CSS.
  isArticle:false or empty read: success; inspect with read --json, markdown,
  or html. inputTooLarge: extraction HTML exceeds 10 MiB. request too large:
  serialized request exceeds 64 KiB.
  Missing/failed native binary or command: fix lookup env or install; lpx
  returns native status unchanged and does not fall back to the daemon.
  Safety: local-only, no network fallback; cookies and exports are sensitive;
  use --stdin from an environment variable, never inline secrets in argv;
  fill values are redacted from errors and not logged; actions are not replayed;
  refresh stale snapshot IDs before repeating clicks or form submissions.
`;
