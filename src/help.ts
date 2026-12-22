export const ROOT_HELP = `LPX - local browser CLI for agents

LPX drives a local Lightpanda browser through a per-user daemon. It keeps
named browser sessions alive between CLI invocations, extracts article content
with the local webxtract model, and passes native Lightpanda commands through.
All state stays on this machine. There is no network fallback and no cloud sync.
This help is complete and works offline; no README or Skill is required.

USAGE
  lpx [--session NAME] <command> [args...]
  lpx --help
  lpx -h
  lpx <native-command> [args...]
  lpx native <args...>
  lpx help <native-command> [args...]

ROOT HELP AND NATIVE HELP
  lpx --help, lpx -h, and lpx help with no arguments print this root help.
  Root help is offline and does not start the daemon or browser.
  Native help is discovered through the Lightpanda binary:
    lpx help <native-command>        passes "help <native-command>" to native
    lpx native help <command>        same, through the native passthrough
    Examples: lpx help fetch, lpx help serve, lpx help run, lpx native help agent
  Do not use lpx --help for native options; use native help for those.

GLOBAL OPTIONS
  --session NAME
      Select the LPX session for this command. Must be the leading argument,
      before the command. NAME must match ^[a-zA-Z0-9_-]{1,48}$ and defaults
      to "default". Invalid names are usage errors (exit 2). This option does
      not apply to native commands.
  --help, -h
      Print this root help and exit 0. Recognized before "--" on LPX commands.
      For a literal value that starts with "-", place it after "--".

PAGE COMMANDS
  Page commands operate on the selected session's live page. Navigation
  commands (open and read with a URL) load the URL once with networkidle
  waiting; all other page commands act on the current page without reloading.

  open URL [--wait-selector CSS]
      Navigate the selected session to URL (http or https only), waiting for
      networkidle, then optionally wait until CSS is present. Prints the
      navigation status text. The page stays live for later commands.

  read [URL] [--json] [--wait-selector CSS]
      Read the current page and extract article fields with webxtract.
      With URL: navigate once first, then extract. Without URL: read the
      current page only and never reload. --wait-selector CSS waits for the
      selector after navigation (or on the current page) before extracting.
      Plain output: bodyText, or an empty result when bodyText is null.
      --json output: one JSON object starting with "url", followed by model
      fields: modelVersion, isArticle, isArticleConfidence, title,
      titleConfidence, authors, authorConfidences, bylineConfidence,
      authorPresence, publishedAt, publishedAtRaw, publishedAtConfidence,
      bodyText, bodyConfidence, bodyBlockIds.
      isArticle:false is a successful result (exit 0), not an error. There is
      no Markdown fallback and no automatic re-fetch.

  html
      Print the full rendered HTML of the current page without reloading.

  markdown
      Print the full Markdown of the current page without reloading.

  snapshot
      Print the semantic tree with numeric backend node IDs. Use the numeric
      ID as @ID with click or fill. IDs can become stale after DOM replacement;
      run snapshot again or use a stable CSS selector.

  click CSS|@ID
      Click a CSS selector or a snapshot reference such as @12. @ID must be
      @ followed by a positive safe integer. Prints the native click text.
      Click waits only briefly; for asynchronous changes run wait CSS and then
      read. Use a fresh snapshot or CSS if an ID is stale.

  fill CSS|@ID TEXT
      Fill a field selected by CSS or @ID with TEXT. Multiple words after the
      target are joined with one space, so quote TEXT to preserve spacing.
      Use --stdin to read sensitive TEXT from standard input instead:
        printf '%s' 'secret' | lpx fill '#password' --stdin
      --stdin reads all of stdin as UTF-8 exactly, including any trailing
      newline, and cannot be combined with TEXT. Fill values are redacted from
      errors and are never logged by lpx. Use "--" before TEXT that starts
      with "-".

  press KEY
      Press a key on the current page, for example Enter, Tab, Escape,
      ArrowDown. Prints the native press text.

  scroll up|down
      Scroll the current page by about one viewport height. Direction must be
      lowercase "up" or "down"; up stops at the top of the page.

  wait CSS
      Wait until CSS is present on the current page, then print the native
      result. Use after click, fill, press, or navigation for async content.

  back
      Navigate back through the current page history and print the resulting
      URL. Lightpanda navigation resets history to one entry, so back mainly
      traverses same-document pushState entries; it does not walk across
      earlier full document navigations.

SESSION AND DAEMON MANAGEMENT
  close
      Close the selected session, flush its cookies, and end its live page.
      The session name remains usable and starts a fresh browser on next use.
      Prints nothing on success.

  session list
      List active session names, one per line, sorted. Does not create a
      session. Prints nothing when none are active.

  session close NAME
      Close session NAME, flush its cookies, and end its live page. NAME must
      match the session name rule. Uses NAME, not the leading --session value.
      Prints nothing on success.

  stop
      Flush all active sessions, close their browsers, and stop the local
      daemon. Prints nothing on success. The next LPX command starts the
      daemon again on demand.

COOKIE STATE MANAGEMENT
  State files contain sensitive cookies. lpx stores only a CDP/Puppeteer-style
  JSON cookie array, capped at 1 MiB. It does not persist localStorage,
  sessionStorage, page DOM, JavaScript state, history, or snapshot IDs across
  browser restarts. Each state command closes the selected session's live
  page first, so the page ends even when the command succeeds.

  state import FILE
      Close the live page, validate FILE, and replace the selected session's
      stored cookies with the array from FILE. FILE is resolved to an absolute
      path from the current directory. The file must be a regular file of at
      most 1 MiB containing a JSON array. Each cookie must have string name,
      value, domain, and path; optional expires (finite number), httpOnly,
      secure, session (booleans), and sameSite (string or null). Prints
      nothing on success.

  state export FILE
      Close the live page, then write the selected session's flushed cookie
      array as JSON to FILE. FILE is resolved to an absolute path from the
      current directory. The target must not be a directory, socket, or other
      special file; an existing regular file is replaced atomically with mode
      0600. Prints nothing on success.

  state clear
      Close the live page and replace the selected session's stored cookies
      with []. The empty state is persisted, so a logout does not revive old
      cookies after restart. Prints nothing on success.

DEFAULTS, STORAGE, AND LIMITS
  Session name:        default
  Session name rule:   ^[a-zA-Z0-9_-]{1,48}$
  LPX_HOME:            ~/.lpx by default; override with the LPX_HOME environment
                       variable. The daemon socket and per-session cookie files
                       live there with private permissions (0700 directories,
                       0600 files).
  Idle session close:  15 minutes. Idle close flushes cookies like close.
  Cookie persistence:  only the CDP cookie array, maximum 1 MiB per session.
                       Cookies are written on graceful close, idle close, and
                       stop. A crash or SIGKILL may lose the latest changes.
  Navigation wait:     networkidle for open and read with a URL.
  Output:              non-empty results go to stdout and end with a newline;
                       empty results print nothing. Errors go to stderr.
  Daemon:              local Unix socket, started on demand, one instance.
                       Operations in the same session run in order. Different
                       sessions are isolated and may run concurrently.

WORKFLOWS
  1. Read an article in one command:
       lpx read https://example.com/article
       lpx read https://example.com/article --json
  2. Open once and inspect or re-read the live page:
       lpx open https://example.com/article --wait-selector 'article'
       lpx read
       lpx markdown
       lpx html
       lpx snapshot
  3. Interact with a dynamic page:
       lpx open https://example.com/app --wait-selector '#app-ready'
       lpx snapshot
       lpx click @12
       lpx wait '#result'
       lpx read --json
       lpx fill '#search' 'query text'
       lpx press Enter
       lpx scroll down
       lpx back
     Refresh snapshot after actions that replace DOM nodes; numeric @IDs are
     not stable across DOM replacement.
  4. Use a named isolated session:
       lpx --session work open https://example.com/account
       lpx --session work read
       lpx session list
       lpx session close work
     Without --session, commands use the "default" session.
  5. Fill a secret safely:
       printf '%s' "$SECRET" | lpx fill '#password' --stdin
       lpx press Enter
     Prefer --stdin over putting secrets in argv or shell history.
  6. Save, restore, or clear cookies:
       lpx --session work state export /tmp/work-cookies.json
       lpx --session work state import /tmp/work-cookies.json
       lpx --session work state clear
     Each state command ends the live page; reopen the URL afterward. Only
     cookies are restored. Import validation failures leave the session without
     its live page.
  7. Stop everything:
       lpx stop
     Flushes all sessions and stops the daemon. The next command restarts it.
  8. Use native Lightpanda features:
       lpx help fetch
       lpx native help serve
       lpx fetch --dump markdown https://example.com
       lpx serve --port 9222
       lpx mcp
       lpx agent
       lpx run script.txt
       lpx version
       lpx completion bash
       lpx native <args...>

NATIVE PASSTHROUGH
  The native commands are fetch, serve, mcp, agent, run, version, completion,
  help <native-command>, and native <args...>. They are recognized as the first
  argument, before LPX global option parsing, and do not use LPX sessions,
  cookies, or the daemon. lpx finds the Lightpanda binary with the SDK
  findBinary() lookup order:
    1. $LIGHTPANDA_EXECUTABLE_PATH
    2. $LIGHTPANDA_BIN
    3. installed cache in ~/.cache/lightpanda-node
    4. bundled @lightpanda/browser platform package
    5. native lightpanda on PATH
  The native process receives the remaining argv unchanged, inherits stdin,
  stdout, and stderr unchanged, and its exit status and terminating signal are
  passed through unchanged. lpx does not parse native options, open a network
  fallback, or share LPX sessions with native commands. Native help discovery:
  use lpx help <native-command> or lpx native help <command>. If no binary is
  found, lpx exits 1 with the lookup error; install it with
  npx @lightpanda/browser install or fix the environment, with no network
  fallback from lpx.

EXIT CODES
  0  Success. Includes empty reads, isArticle:false results, and state commands.
  1  Runtime failure: daemon/socket errors, browser or navigation failures,
     timeouts, HTTP errors, extraction errors, NO_PAGE, invalid state file,
     missing native binary, or native process start failure. Error text goes to
     stderr as "lpx: <message>". No action is retried or replayed.
  2  Usage error: unknown command or option, missing or extra arguments, invalid
     URL, invalid session name, invalid @ID or CSS target, invalid scroll
     direction, conflicting fill --stdin/TEXT, or missing option value. Usage
     is validated before contacting the daemon, so no browser action occurs.
     Error text goes to stderr with a hint to run lpx --help.
  Native commands keep the native process exit status or signal; lpx does not
  remap native exit codes.

ERROR RECOVERY
  NO_PAGE or "no page is loaded":
      Run lpx open URL or lpx read URL first, then a current-page command.
  Timeout or navigation did not finish:
      The page may be slow or dynamic. Retry with lpx open URL --wait-selector
      CSS or lpx read URL --wait-selector CSS, or use lpx wait CSS after an
      action. Actions are never replayed automatically after a timeout.
  Stale snapshot ID or NodeNotFound:
      Run lpx snapshot again to get fresh @IDs, or switch to a stable CSS
      selector with click or fill.
  Empty plain read or isArticle:false:
      Extraction succeeded. Use lpx read --json to inspect metadata and
      bodyText, or lpx markdown / lpx html to inspect the rendered page.
  HTTP error or unsupported URL:
      Check the URL and use http:// or https:// only. lpx reports HTTP 4xx/5xx
      as runtime errors and does not treat error pages as successful articles.
  Fill did not appear or value leaked in a shell:
      Use lpx fill CSS --stdin with input piped from a safe source; fill values
      are redacted from lpx errors and never logged.
  State import failed:
      Ensure FILE is a regular JSON file under 1 MiB, an array of cookie
      objects with required name, value, domain, path, and valid optional
      fields. The live page was already closed; reopen it after fixing FILE.
  State export failed:
      Ensure the target path is a regular file location, not a directory,
      socket, or FIFO, and that its parent directory exists and is writable.
  Missing native binary:
      Set LIGHTPANDA_EXECUTABLE_PATH or LIGHTPANDA_BIN, install with
      npx @lightpanda/browser install, or install optional platform packages.
  Native command failed:
      lpx returns the native exit status unchanged. Run lpx help <command> or
      lpx native help <command> for native usage.
  Daemon connection or startup failure:
      Check LPX_HOME permissions, retry, or run lpx stop to clear the daemon,
      then retry. lpx never replays a click, fill, or navigation after a
      disconnect.

SAFETY
  - lpx is local-only. It does not upload pages, cookies, or prompts and has no
    network fallback for daemon, browser, or extraction failures.
  - Cookie state and exported files are sensitive. Keep them private; lpx uses
    0700 directories and 0600 files for its own storage and atomic replacement.
  - Use --stdin for passwords, tokens, and other secrets. Do not put secrets in
    command-line arguments where shells and process lists may expose them.
  - lpx redacts fill values from its errors and does not log request arguments.
  - Only cookies persist across browser restarts. Do not assume localStorage,
    sessionStorage, DOM, JavaScript variables, history, or snapshot IDs survive.
  - A graceful close, idle close, or stop flushes cookies. A crash or SIGKILL
    can lose the last changes, including a logout.
  - Snapshot IDs can become stale. Refresh the snapshot or use CSS selectors;
    never assume an old @ID still points at the same element.
  - Actions are not retried after timeout or disconnect. Check the page state
    before repeating a click, fill, or form submission.
  - Native passthrough runs the Lightpanda binary with your arguments and
    inherits your standard streams. Its own network or server behavior is the
    native command's behavior, separate from LPX sessions and state.

ENVIRONMENT
  LPX_HOME
      Base directory for the daemon socket and per-session state. Default
      ~/.lpx. Override to isolate LPX state.
  LIGHTPANDA_EXECUTABLE_PATH, LIGHTPANDA_BIN
      Native Lightpanda binary overrides used by findBinary(). The executable
      path variable has priority.
`;
