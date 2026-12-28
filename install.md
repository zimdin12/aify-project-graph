# Install

These steps are for an agent or a person. They set up the graph for [aify-dashboard](https://github.com/zimdin12/aify-dashboard),
which is how agents ask it. aify-dashboard and aify-env must already run on the computer.

## 1. Get the code

Needs Node 20 or newer and git.

```bash
git clone https://github.com/zimdin12/aify-project-graph.git
cd aify-project-graph
npm ci
node bin/apg.js --version
```

- On Windows and in WSL use one clone each: `better-sqlite3` is compiled for the system and the Node version it was
  installed with. After changing either, run `npm rebuild better-sqlite3`.
- If `npm ci` cannot compile it, install the build tools: VS Build Tools with "Desktop development with C++" on Windows,
  `xcode-select --install` on macOS, `build-essential` on Debian and Ubuntu.
- `npm ci` keeps the pinned versions. Do not use `npm install --no-package-lock`.

## 2. Point aify-env at it

In `~/.aify/config.json`, set the absolute path of the clone, and check that your projects lie inside `watchRoots`:

```json
{ "plugins": { "aify-dashboard": { "providerCheckout": "/absolute/path/to/aify-project-graph" } } }
```

aify-env starts the worker (`apg provide`) when the dashboard first asks, and ends it when no question waits and no
language server is reading. The next worker uses what the clone holds then, so an update needs no restart, but questions that
follow closely can still get the old code. An aify-env from before 22 December 2026 keeps its worker, and that one keeps
the code it started with: restart it after an update.

## 3. Give each project a graph

```bash
node <clone>/bin/apg.js index <project>
node <clone>/scripts/install-graph-hook.mjs <project>
```

The first command builds `.aify-graph/` and makes git ignore it. The second installs 4 refresh hooks: after a commit,
merge, checkout or rebase the graph is refreshed in the background. Hooks are per clone: they are not carried by git
clone, so repeat it on every computer. A worktree shares the hooks of its main checkout, but the hooks only refresh a graph
that is there, so a worktree has none unless you run the first command in it.

To take the hooks out again: `node <clone>/scripts/install-graph-hook.mjs <project> --remove`. Other lines in those hooks
stay as they are.

Files that git ignores are not read. [The README](README.md#which-files-are-read) says how to leave out more.

## 4. C++ only: clangd

TypeScript, JavaScript and Python need nothing more; their language servers come with `npm ci`. clangd does not.

- Install LLVM, version 15 or newer. Debian 12's `clangd` is 14, which does not start: install `clangd-16`.
- It is looked for in `APG_CLANGD`, then `C:/Program Files/LLVM/bin/clangd.exe` on Windows, then on `PATH`.
- The project needs a `compile_commands.json` at its top or in `build/`, made on the same system clangd runs on.
- `node <clone>/bin/apg.js code-intel doctor cpp` says what is missing.

## 5. Check

Ask through the dashboard, in a session that runs in the project: `dashboard_code` with `callers` for a function that is
called somewhere. The answer names the callers and how old the graph is.

## Remove the old agent tools

Until December 2026 this project had an MCP server and skills of its own. They are retired: the dashboard answers
instead. Nothing removes them by itself. A session that finds the old server in its settings still starts it; the server then
only says that it is gone, and stops.

1. **Make a copy** of each file below before you change it.
2. **The server's entry**, named `aify-project-graph`:

   | Agent | Where | What to take out |
   |---|---|---|
   | Claude Code | user settings (`~/.claude.json`) | `claude mcp remove --scope user aify-project-graph` |
   | Claude Code | `.mcp.json` of each project | the entry; the file goes when it holds nothing else |
   | Claude Code | `~/.claude/settings.json`, and `.claude/settings.json` of each project | the hooks that run `session-start-hint.mjs` or `post-edit-deletion-guard.mjs` |
   | Codex | `config.toml` in `$CODEX_HOME`, or `~/.codex` | `codex mcp remove aify-project-graph` |
   | Hermes | `config.yaml` in `$HERMES_HOME`, and in `~/.hermes` | the entry under `mcp_servers`, and `mcp-aify-project-graph` in every toolset list |
   | OpenCode, Pi | `opencode/opencode.json` in `$XDG_CONFIG_HOME`, or `~/.config` | the entry under `mcp` |
   | Cursor | `~/.cursor/mcp.json`, and `.cursor/mcp.json` of each project | the entry under `mcpServers` |
   | Cursor | `.cursor/rules/aify-graph.mdc` of each project | the file |

3. **The skills.** The first command lists the copies in the folders of Claude Code, Codex, Hermes and Cursor, also where
   `CODEX_HOME`, `HERMES_HOME` or `CURSOR_SKILLS_DIR` point; the second removes those that equal a version this project
   shipped. A copy that somebody changed, or one behind a link, is named and left.

   ```bash
   node scripts/remove-old-skills.mjs
   node scripts/remove-old-skills.mjs --remove
   ```

4. **Start the agents again.** An open session keeps the server it started with.

The old guides cloned this project into `plugins/aify-project-graph` in the agent's own folder. Keep that clone: the git
hooks in your projects may still run from it, and would stop without a word.
