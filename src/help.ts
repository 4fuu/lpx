export const ROOT_HELP = `LPX - local browser CLI for agents

Local-only Lightpanda daemon with named sessions and webxtract extraction.
This offline help is complete; no README or Skill is needed. LPX workflows
have no network fallback or cloud sync.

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
  Non-empty results end with one newline; empty results print nothing. Errors
  go to stderr as "lpx: <message>". Exit 0 success, 1 runtime, 2 usage error;
  usage is validated before stdin, daemon, or browser side effects.

PAGE COMMANDS (selected session's live page; navigation uses networkidle)
  open URL [--wait-selector CSS]
      Navigate http(s) URL once, optionally wait for CSS. Prints status.
  read [URL] [--json] [--wait-selector CSS]
      With URL: navigate once, then extract. Without URL: read current page
      only, never reload. Plain output is bodyText or empty. --json outputs one
      object: url plus webxtract fields including isArticle, title, authors,
      publishedAt, bodyText, confidence fields, and modelVersion.
      isArticle:false is success (exit 0). No Markdown fallback. Extraction
      input limit: 10 MiB UTF-8.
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
                        history is traversed; otherwise NO_HISTORY. goto resets
                        history to one entry, so earlier documents are not revisited.

SESSION, DAEMON, AND COOKIE STATE
  close                 Close selected session, flush cookies, end live page.
  session list          List active session names, sorted, one per line.
  session close NAME    Close NAME (uses NAME, not --session); flush cookies.
  stop                  Flush all sessions and stop the local daemon.
  state import FILE     Validate FILE, then close live page and replace cookies.
  state export FILE     Validate FILE, then close live page and overwrite FILE.
  state clear           Close live page and persist empty cookies [].
      Invalid import/export target, including missing export parent, is rejected
      before close (live page intact). Valid state ops end it; later export
      write failures may still end the page. FILE resolves to an absolute path
      from the current directory. Export overwrites existing regular files,
      refuses non-regular targets, and cannot target internal LPX files (socket,
      lock, session cookie files). State is a CDP/Puppeteer cookie JSON array
      capped at 1 MiB; cookie objects need string name, value, domain, path and
      optional expires, httpOnly, secure, session, sameSite. Only cookies
      persist across restarts: no localStorage, sessionStorage, DOM, JS,
      history, or snapshot IDs.

DEFAULTS, LIMITS, AND STORAGE
  Session default: default. Idle close: 15 minutes; LPX_IDLE_MS overrides in ms.
  LPX_HOME: ~/.lpx default; private mode 0700 dirs, 0600 files; keep it short.
  Unix socket path limit 107 bytes Linux / 103 macOS ("Unix socket path is too long").
  Daemon: local Unix socket, started on demand, one instance; same-session ops
  serialized. Serialized request cap: 64 KiB. Extraction cap: 10 MiB. Cookie
  cap: 1 MiB. Cookies flush on close/idle/stop; crash/SIGKILL may lose changes.

WORKFLOWS
  Read an article:        lpx read https://example.com/article --json
  Dynamic page:           lpx open URL --wait-selector '#ready'
                          lpx snapshot; lpx click @12; lpx wait '#result'
                          lpx read --json; lpx scroll down; lpx back
  Named session:          lpx --session work open URL; lpx --session work read
                          lpx session list; lpx session close work
  Secret fill (stdin):    read -r -s LPX_SECRET
                          printf '%s' "$LPX_SECRET" | lpx fill '#password' --stdin
                          lpx press Enter
  Cookie state:           lpx --session work state export "$HOME/.lpx/work-cookies.json"
                          lpx --session work state import "$HOME/.lpx/work-cookies.json"
                          lpx --session work state clear
  Stop everything:        lpx stop

NATIVE PASSTHROUGH
  fetch, serve, mcp, agent, run, version, completion, help <native-command>,
  and native <args...> run the Lightpanda binary directly as the first argument,
  before LPX option parsing; they do not use LPX sessions, cookies, or daemon.
  argv, stdin, stdout, stderr, exit status, and signals pass through unchanged.
  Binary lookup via SDK findBinary(): $LIGHTPANDA_EXECUTABLE_PATH, $LIGHTPANDA_BIN,
  ~/.cache/lightpanda-node, bundled @lightpanda/browser package, then PATH.
  Discover native options with lpx help <native-command> or
  lpx native help <command>. Missing binary exits 1; install with
  npx @lightpanda/browser install or set an env override. Native agent may
  contact an external LLM provider unless --no-llm; LPX workflows make no calls.

ERROR RECOVERY AND SAFETY
  Usage errors (exit 2): unknown command/option, missing/extra args, bad URL,
  session name, @ID, scroll direction, or fill --stdin/TEXT conflict.
  NO_PAGE: run open URL or read URL first.
  NavigationTimeout/TIMEOUT: slow navigation; retry with --wait-selector or
  wait CSS after inspecting. HTTP_ERROR: 4xx/5xx; fix URL/server and run open
  or read URL for a new navigation; wait/current read does not clear it.
  Inspect with snapshot/html/read before repeating any click, fill, or submit;
  lpx never retries or replays actions.
  NO_HISTORY: back only traverses same-document pushState entries.
  NodeNotFound: missing CSS selector (wait/open --wait-selector) or stale @ID; verify selector, refresh snapshot, or use CSS.
  isArticle:false or empty read is success; inspect with read --json/markdown/
  html. Extraction over 10 MiB fails with "html exceeds the 10 MB limit".
  request too large: serialized request exceeds 64 KiB.
  Missing/failed native binary/command: fix lookup env or install; native status
  is returned unchanged and there is no daemon fallback.
  Safety: cookies/exports are sensitive; protect them and avoid shared paths.
  Use --stdin from a non-exported shell variable, never inline secrets in argv
  or export them to LPX; fill values are redacted from errors and never logged.
`;
