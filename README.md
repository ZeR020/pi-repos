# pi-repos

[![npm version](https://img.shields.io/npm/v/@zer020/pi-repos)](https://www.npmjs.com/package/@zer020/pi-repos)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/ZeR020/pi-repos/blob/main/LICENSE)
[![Pi Packages](https://img.shields.io/badge/Pi-Packages-8b5cf6)](https://pi.dev/packages/@zer020/pi-repos)

Search and read GitHub repositories in [Pi](https://pi.dev) without cloning them into your project.

## Install

```sh
pi install npm:@zer020/pi-repos
```

Requires Pi 1.4.0 or later and Node.js 22.19.0 or later. To install from GitHub instead, run `pi install git:github.com/ZeR020/pi-repos`.

## Try it in Pi

> In `nodejs/node`, find where `fs.readFile` is implemented and show me the tests for reading an empty file.

You can also paste a link to [the test file](https://github.com/nodejs/node/blob/main/test/parallel/test-fs-readfile-empty.js) and ask Pi to explain it. To inspect a specific revision, include a branch, tag, or commit SHA in your request.

## Tools

| Tool | What it does |
| --- | --- |
| `repo_find` | Find repositories by name, topic, or language. |
| `repo_code_search` | Find code examples across GitHub. |
| `repo_list` | List the contents of one directory. |
| `repo_read` | Read a file or a range of lines. |
| `repo_find_files` | Find files by glob, such as `**/*.test.ts`. |
| `repo_grep` | Search one repository for text or a regular expression. |

## GitHub access

You can browse public repositories without signing in. For GitHub code search, private repositories, or higher rate limits, sign in with `gh auth login` or set `GITHUB_TOKEN` in your environment.

The extension checks `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PAT`, and `GITHUB_PERSONAL_ACCESS_TOKEN`, in that order, before using the GitHub CLI.

## Search and caching

You can read files, list directories, and find filenames without downloading a full repository. Only `repo_grep` downloads snapshots. Ask Pi to use one of these search strategies:

- **`auto`** (default) reuses a cached snapshot when available. Otherwise, it fetches individual files if a path or glob matches at most five files. Broader searches download a snapshot of the requested commit.
- **`files`** searches individual files without downloading a snapshot. Narrow the path or glob if you reach the limit of 20 file requests, including retries.
- **`archive`** always searches a complete snapshot, downloading it if needed.

Extracting snapshots requires `tar`. The extension uses [ripgrep](https://github.com/BurntSushi/ripgrep) for local searches when available.

### Manage the cache

**Snapshots stay on disk until you clear them.** They can contain private source code. Keep the cache in a private directory on a local filesystem.

| Command | What it does |
| --- | --- |
| `/pi-repos cache` | Show disk usage and the largest cached repositories. |
| `/pi-repos clear` | Review the cache location and confirm removal of verified cache data. |

Both commands run locally without contacting GitHub or a model. If the cache is busy, wait for active operations to finish and try again. Stop older clients before confirming the separate cleanup of legacy data.

The cache defaults to `~/.cache/pi-repos`. To use a different directory, set `PI_REPOS_CACHE_DIR` to an absolute path without symlinks. Set `PI_REPOS_REF_REFRESH_MS` to change how long the extension reuses branch and tag lookups (default: five minutes). This setting does not expire snapshots.

---

[Release notes](https://github.com/ZeR020/pi-repos/releases) · [Report an issue](https://github.com/ZeR020/pi-repos/issues) · [MIT license](https://github.com/ZeR020/pi-repos/blob/main/LICENSE)

Forked from [pi-repos](https://github.com/liamvinberg/pi-repos) by [Liam Vinberg](https://github.com/liamvinberg).
