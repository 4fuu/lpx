# Releasing lpx to npm

Publish **`@4fu/lpx`** to `https://registry.npmjs.org/` with public access and the `latest` tag. The executable is `lpx`. The GitHub owner is `4fuu`, but the npm scope is `@4fu`. Only publish with explicit approval. A release does not authorize changing repository visibility, pushing to `main`, or creating a GitHub release.

## Choose the calendar version

Follow [uri-agent](https://github.com/4fuu/uri-agent/blob/main/scripts/set-version.py): `YYYY.MDD.REVISION` using the [Hong Kong release date](https://github.com/4fuu/uri-agent/blob/main/.github/workflows/release.yml). Leave the month unpadded and use two digits for the day. Start at `0` each day and increment for subsequent releases: `2026.305.0` for March 5, then `2026.305.1`. December 22 starts at `2026.1222.0`.

Run the examples in Bash from a clean checkout of the intended commit. Check npm and any pending releases before choosing the revision. A missing version is not proof that a previous submission failed.

```bash
registry=https://registry.npmjs.org/
day=$(TZ=Asia/Hong_Kong node -p 'const d = new Date(); `${d.getFullYear()}.${d.getMonth()+1}${String(d.getDate()).padStart(2,"0")}`')
npm view @4fu/lpx versions dist-tags --json --prefer-online --registry="$registry"
```

Set `revision` to the next unused number. Update `package.json` and `package-lock.json` together. Do not use `npm version patch` across dates.

```bash
revision=0  # Change for a later release on the same day.
version="$day.$revision"
npm version "$version" --no-git-tag-version
git diff -- package.json package-lock.json
```

## Test the exact archive

Use a fresh build so stale files in `dist/` cannot ship. Keep credentials out of build scripts, tests, and browser processes. Stop if a check fails.

```bash
set -eo pipefail
work=$(mktemp -d)
(
  unset NPM_TOKEN
  npm ci --include=dev --include=optional
  npm test
  npm pack --pack-destination "$work"
)
archive="$work/4fu-lpx-$version.tgz"
tar -tzf "$archive"
npm publish --dry-run --access public --tag latest --registry="$registry" "$archive"
smoke() (
  unset NPM_TOKEN
  export LPX_HOME="$work/home-$1"
  cli="$work/$1/bin/lpx"
  npm install -g --prefix "$work/$1" --registry="$registry" "$2"
  "$cli" --help
  "$cli" version
  trap '"$cli" stop' EXIT
  "$cli" read https://go.dev/blog/maps --json | node -e 'const a=JSON.parse(require("fs").readFileSync(0)); if(!a.isArticle || !a.bodyText) process.exit(1); console.log(a.title, a.modelVersion)'
)
smoke local "$archive"
```

Review the archive before publishing. Expect only compiled CLI files in `dist/`, `docs/assets/`, `README.md`, and `package.json`. Never include credentials, cookies, local state, or unrelated files. `lpx version` reports Lightpanda's version, not the npm package version. Record the tested commit and rebuild if package contents change.

## Publish once

Use the environment's `NPM_TOKEN` only for npm authentication. Disable shell tracing. The temporary config below passes a literal variable reference to npm without storing the token on disk. Check that `whoami` returns the expected publisher (`4fu`) before running the publish command.

```bash
set +x
: "${NPM_TOKEN:?NPM_TOKEN is required}"
npm_auth() {
  npm_config_userconfig=<(printf '%s\n' '//registry.npmjs.org/:_authToken=${NPM_TOKEN}') npm "$@" --registry="$registry"
}
test "$(npm_auth whoami)" = 4fu
npm_auth publish "$archive" --access public --tag latest
```

## Verify the public release

An HTTP 202, a temporary `0.0.0-stage` version, or a 404 immediately after submission can mean npm is still processing the package. Wait and repeat the **read-only checks**, not `npm publish`. If the status remains unclear, check npm notices and the publisher account before taking any further action. Never overwrite or unpublish a version to retry.

```bash
(
  unset NPM_TOKEN
  test "$(npm view @4fu/lpx@latest version --prefer-online --registry="$registry")" = "$version"
  expected=$(node -e 'const fs=require("fs"); console.log("sha512-"+require("crypto").createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64"))' "$archive")
  test "$(npm view "@4fu/lpx@$version" dist.integrity --prefer-online --registry="$registry")" = "$expected"
  smoke public "@4fu/lpx@$version"
)
```

Report the [npm package](https://www.npmjs.com/package/@4fu/lpx), version, tested commit, and public install result. Keep the archive until verification succeeds. If a published version needs a fix, prepare a new revision and obtain release approval.
