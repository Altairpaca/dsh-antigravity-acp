# DSH Web Chat compatibility build (0.2.2-rc.5 only)

> **Retired in 0.6.0.** DSH 0.3.0 removed the per-block assistant-placement hook
> this patch targeted and rewrote the Chat node contracts around it, so the patch
> no longer applies to a supported DSH release. It is kept only as a record of the
> 0.2.x timeline integration; the plugin no longer ships it, references it from the
> README, or expects it to be installed.

`native-chat.patch` adds browser-only assistant block placement to the matching `@deepseek-ai/dsh-client-ui-chat` package. The ACP plugin annotates tool rows with their observed block boundaries and uses native tool renderers where the receipt matches their input. Without the patch it keeps the ordinary tool rows, with no duplicate activity view. The patch does not change ACP execution, create DSH tool events, or change session persistence.

## Build an isolated artifact

Use Node 24.9 or later, Git, the installed `@deepseek-ai/dsh@0.2.2-rc.5` distribution, Rolldown `1.0.0-rc.17`, and Lightning CSS `1.32.0`. The script only reads the installation and build dependencies. It never installs dependencies, starts DSH, changes a profile, publishes anything, or writes to the installed package. No Harness monorepo checkout is needed. The separately installed AGY plugin is not rebuilt here.

From the AGY repository root, with `DSH_INSTALL_DIR` set to the installed CLI package directory (or pass `--install-dir`):

```sh
node compat/build-native-chat.mjs --tool-dir "$tool_dir"
```

The optional `--tool-dir` is the parent of a prepared `node_modules` containing the tools. By default the build resolves tools from this project. For example, when Lightning CSS and its native dependencies are already in the local Bun cache on Linux x64 with glibc, you can prepare only that tool in a temporary directory and use Rolldown already present in the project:

```sh
tool_dir=$(mktemp -d /tmp/agy-chat-tools.XXXXXX)
mkdir -p "$tool_dir/node_modules"
cache="$HOME/.bun/install/cache"
cp -a "$cache/lightningcss@1.32.0@@@1" "$tool_dir/node_modules/lightningcss"
cp -a "$cache/lightningcss-linux-x64-gnu@1.32.0@@@1" "$tool_dir/node_modules/lightningcss-linux-x64-gnu"
cp -a "$cache/detect-libc@2.1.2@@@1" "$tool_dir/node_modules/detect-libc"
node compat/build-native-chat.mjs --tool-dir "$tool_dir"
```

If those files are unavailable, prepare the exact tool versions in a disposable dependency prefix before running the build. Do not replace the install's dependencies. An alternate destination can be passed with `--output`; its parent must already exist in this project (not `node_modules`) or `/tmp`, and the destination must not exist. `--no-patch` rebuilds the unmodified release as a baseline. `--prepatched <dir>` copies an existing rc.5 Chat source snapshot and is for development only; the normal path applies the version-controlled patch to a fresh copy of the installed package.

After building, run `node compat/test-native-chat.mjs <staged-package>` with the same `DSH_INSTALL_DIR` to exercise native grouping and receipt presentation against the staged source.

The output JSON names the staged package, browser entry, SHA-256, CSS count, and asset requests. The build preserves the shipped host entry, manifest, locales and assets, and only rebuilds `lib/client.js` plus `lib/client.js.map`. It uses the rc.5 `window.__ModuleLoader__.load` factory and exact module-table imports. CSS modules keep the release's style ownership, style order and asset routes; class mappings are generated together with their styles. The in-process smoke test compares exports, injection keys, requested modules, style tags and asset requests against the installed factory. It does not launch Web or validate graphical layout.

## Deployment boundary

A staged directory is not loaded by the existing Web process merely because it was built. Client HMR reloads the path already resolved by the host Loader. This build does not remap that path or provide a live installer. A future isolated composition that loads the new package must have just one active `@deepseek-ai/dsh-client-ui-chat` client factory, use compatible DSH modules, and resolve the copied Node entry's existing dependencies. Keep the original package and profile intact; a new DSH version needs a separately reviewed patch and build contract.
