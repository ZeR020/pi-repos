# pi-repos

Read GitHub repositories as if they were local in Pi.

[![npm version](https://img.shields.io/npm/v/@zer020/pi-repos)](https://www.npmjs.com/package/@zer020/pi-repos)
[![Monthly npm downloads](https://img.shields.io/npm/dm/@zer020/pi-repos)](https://www.npmjs.com/package/@zer020/pi-repos)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Pi Packages](https://img.shields.io/badge/Pi-Packages-8b5cf6)](https://pi.dev/packages/@zer020/pi-repos)

`pi-repos` gives agents a small set of repository tools for finding GitHub repos, searching code examples, listing files, reading code, finding files by glob, and grepping source. It uses GitHub APIs plus a local archive cache so repeated reads/searches are fast without cloning into your current project.

## Requirements

- Pi 1.4.0 or newer.
- Node.js 22.19.0 or newer.

## Installation

Install from npm:

```bash
pi install npm:@zer020/pi-repos
```

Or install from GitHub:

```bash
pi install git:github.com/ZeR020/pi-repos
```

For local development:

```bash
pi -e /absolute/path/to/pi-repos
# or
pi install /absolute/path/to/pi-repos
```

## Tools

| Tool | Purpose |
| --- | --- |
| `repo_find` | Search GitHub repositories by query. |
| `repo_code_search` | Search code across GitHub for examples, APIs, symbols, or implementation patterns. |
| `repo_list` | List a directory in a remote GitHub repository. Accepts GitHub tree URLs. |
| `repo_read` | Read a file from a remote repository, using cached archives when possible. Accepts GitHub blob URLs. |
| `repo_find_files` | Find files in a remote repository by glob. |
| `repo_grep` | Search file contents in a remote repository with archive + ripgrep acceleration when available. |

## Examples

```text
Find the React repository and inspect its package layout.
```

```text
Find TypeScript examples of virtualized tables across open source projects.
```

```text
Use repo_grep to search vercel/next.js for createIncrementalCache.
```

```text
Read README.md from github.com/earendil-works/pi-mono.
```

```text
Read https://github.com/owner/repo/blob/main/src/example.ts.
```

## Configuration

The extension reads these optional environment variables:

| Variable | Description |
| --- | --- |
| `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PAT`, `GITHUB_PERSONAL_ACCESS_TOKEN` | Token for higher GitHub API limits. If absent, the extension tries `gh auth token`. |
| `PI_REPOS_CACHE_DIR` | Cache root for downloaded repository archives. Defaults to `~/.cache/pi-repos`. |
| `PI_REPOS_REF_REFRESH_MS` | How long cached ref-to-commit lookups are considered fresh. Defaults to 5 minutes. |

## Caching and local commands

List and find use Git metadata on a miss. Read fetches only the requested file and uses Pi's native reader. No file contents are persisted by these requests. Missing or truncated metadata produces an explicit error rather than a partial search. Only `repo_grep` downloads full archives:

- `auto` (default) reuses a warm archive. Cold filtered searches scan up to five candidate files via REST; broader searches use an archive. Unfiltered repository searches go straight to the archive. Archive failures can fall back to a bounded REST scan.
- `files` uses REST only. The scan allows 20 file requests including raw retries, excluding ref/tree lookups. Narrow the path/glob or use `archive` if over budget.
- `archive` requires a complete snapshot; acquisition errors are reported.

`/pi-repos` shows usage. `/pi-repos cache` reports verified logical bytes, duplicates and largest repositories. `/pi-repos clear` confirms the target and refuses busy or changed caches. A separate confirmation includes verified legacy artifacts **only after all older clients stop**. Both commands use Pi's UI and local filesystem, without model or GitHub calls. No automatic expiry or eviction: different commits accumulate until cleared. Ref freshness only controls branch updates.

Use a private, absolute, canonical local cache directory (no symlink ancestors, home itself or filesystem roots). New data uses `.pi-repos-v1`; the previous `github` layout is not silently migrated. Unknown files and snapshots without matching completion and tree evidence are skipped. Clear never removes the root. Do not modify the directory while clearing. Coordination requires local atomic directory creation and cooperating clients, not network mounts. A crash may leave private staging or markers. If busy persists, stop all clients using that root, verify no work is running, then remove only confirmed abandoned empty `activity-*`, `create-*` or `clear` directories in `.pi-repos-control` before retrying. Locks are never stolen based on age.

## Support

Report problems or request changes in [GitHub issues](https://github.com/ZeR020/pi-repos/issues).

## Development

Development dependencies are development-only. Pi supplies the runtime host packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox`); they are declared as optional peers and are never bundled.

```bash
npm ci --ignore-scripts          # install the locked toolchain without lifecycle scripts
npm run check                    # typecheck + node:test suite
npm audit --audit-level=high     # fail on high or critical advisories
npm pack --dry-run --ignore-scripts
pi -e .                          # load this checkout in Pi
```

Pull requests and pushes to `main` run the same checks on Node 22 and 24 in GitHub Actions (`.github/workflows/ci.yml`): locked install with scripts disabled, typecheck and tests, full dependency audit, and validation of the files `npm pack` would publish.

## Releases

Matching `vMAJOR.MINOR.PATCH` tags release the same verified tarball on GitHub and npm as `@zer020/pi-repos`. The repository's `NPM_TOKEN` Actions secret must have publish access to the `@zer020` scope.

1. Set `version` in `package.json` and refresh the lockfile with `npm install --package-lock-only --ignore-scripts`.
2. Merge the version change to `main`.
3. Tag that commit and push the tag:

```bash
git tag v0.3.0
git push origin v0.3.0
```

`.github/workflows/release.yml` checks the tag, package identity, lockfile and ancestry on `main`, then runs typecheck, tests, the dependency audit and package validation on Node 22 and 24. After both legs pass, Actions verifies the Node 24 tarball and checksum, publishes that tarball to npm with scripts disabled, and attaches it and `SHA256SUMS` to the GitHub release.

## Notes

- The package uses Pi's package manifest under the `pi` key and exposes `./src/index.ts` as the extension entry point.
- Runtime GitHub archive caches are kept outside the package directory.
- Extensions run with full local permissions; review third-party Pi packages before installing them.
