# Issue 29 — W1 diagnosis: DSH 0.3.0-rc.3 / Cordis 4.2.1 probe install failure

Spike performed 2026-12-17 on branch `compat/dsh-0.3.0-rc.3` (HEAD `fe645fd`), Node `v24.22.3`, pnpm `11.7.0`.
The checkout was only read. All work happened in the retained scratch workspace:

- **Scratch workspace:** `/root/scratch/compat29-1797493671/ws`. It was produced by `node scripts/prepare-compatibility.mjs` and then changed as described below. `node_modules`, `pnpm-lock.yaml` and the built `lib/` are installed and kept for reuse.
  - `package.prepared.json` and `pnpm-workspace.prepared.yaml` are the untouched outputs of the prepare script.
  - `upstream-versions.json` is the prepare-script evidence file.
- Old-family tarballs used for API diffs: `/root/scratch/compat29-1797493671/old/` (`dsh-subagent`, `cordis@4.1.0`, `dsh-tools`, `dsh-tool-executor-native`, `dsh-agent` at `0.2.2-rc.1`).
- Test logs: `/root/scratch/compat29-1797493671/test-run.log` (run 1, src patch only) and `test-run2.log` (run 2, src patch plus test-fixture updates).
- `/root/scratch/compat29-1797493671/enginecheck/` is a throwaway copy used for the engine and override experiments.

## 1. Reproduced install error and root cause

```
$ node scripts/prepare-compatibility.mjs /root/scratch/compat29-1797493671/ws   # dsh → 0.3.0-rc.3, cordis → 4.2.1
$ cd …/ws && pnpm install --no-frozen-lockfile
Progress: resolved 1, reused 0, downloaded 0, added 0
[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for @deepseek-ai/dsh-tool-executor-native@0.3.0-rc.3 while fetching it from https://registry.npmjs.org/

This error happened while installing a direct dependency of /root/scratch/compat29-1797493671/ws

The latest release of @deepseek-ai/dsh-tool-executor-native is "0.2.2-alpha.2".

Other releases are:
  * next: 0.2.2-rc.5
  * alpha: 0.2.3-alpha.2
```

The CI run [49822372998](https://github.com/EveGoodEvening/dsh-autoresearch/actions/runs/49822372998) failed **Install candidate dependencies** after 00:01, which matches this immediate resolution failure. GitHub requires authentication to download the raw job log and the artifact (HTTP 403, no `GH_TOKEN`), so the error text above is the local reproduction. The step and timing come from the GitHub API run summary.

**Root cause:** upstream renamed the package (it was retired, not delayed).
- `@deepseek-ai/dsh-tool-executor-native` is a direct peer and devDependency of this plugin. It stopped being published after `0.2.3-alpha.2` (2026-11-22); the registry lists 10 versions, with no `0.3.*`.
- DSH `0.2.3-alpha.2` replaced it with `@deepseek-ai/dsh-tool-registry-native`.
- Upstream source: `node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.md` in the installed `@deepseek-ai/dsh@0.3.0-rc.3`, which says:

  > `@deepseek-ai/dsh-tool-executor-native` and `-ptc` become `@deepseek-ai/dsh-tool-registry-native` and `-ptc` … `setExecutor()` and `ToolExecutor { … }` become `setRoot(registry)` and `ToolRegistry`.

- `scripts/prepare-compatibility.mjs` repins every `@deepseek-ai/dsh*` manifest entry to the CLI version. A retired family member therefore becomes an unresolvable exact spec, and install stops before any peer or API check runs.

This failure is not caused by infrastructure or the registry. It is a real compatibility gap: a removed package plus a removed API (`ToolsService.setExecutor`).

### Other install-time problems hidden behind the first error
Each was found by iterating in the scratch workspace after the first error was fixed.

1. **`pnpm peers check` – Schemastery.** `dsh-settings@0.3.0-rc.3` requires peer `@deepseek-ai/schemastery ~3.20.1`, but the repo pins `3.19.0`. The prepare script does not repin Schemastery because it only handles `dsh*` and `cordis*`.
2. **`pnpm peers check` – stale `zod@4.4.3: 4.6.7` override.**
   - The 0.3.0 family pins `zod` exactly to `4.6.6` itself (`dsh-agent@0.3.0-rc.3` dependency).
   - pnpm applies the override selector `zod@4.4.3` to every spec whose range *intersects* 4.4.3. That includes the peer ranges `^3.25.0 || ^4.0.0` of `@agentclientprotocol/sdk@1.4.0`, `@anthropic-ai/sdk@0.129.0` and `openai@7.59.0`.
   - The lockfile shows those peers rewritten to `zod: 4.6.7` while the installed copy is `4.6.6`, which produces `✕ unmet peer zod`.
   - `pnpm audit` reports no zod advisory against 4.6.6. Removing the override fixes the peer check.
3. **Node engine.** `@deepseek-ai/dsh@0.3.0-rc.3` declares `engines.node: "^24.22.3 || >=26.13.1"` (upstream guide `v0.2.3-alpha.1/node-24-22-3`). CI pins Node `24.22.1`.
   - pnpm 11.7.0 does **not** fail by default: with `--config.node-version=24.22.1` the install succeeds silently.
   - With `engine-strict=true` it fails: `Your Node version is incompatible with "@deepseek-ai/dsh@0.3.0-rc.3" … Expected version: ^24.22.3 || >=26.13.1 Got: 24.22.1`.
   - I found no runtime Node check in `dsh/lib`. This does not break the probe today, but the supported-version declarations are wrong.
4. **Release-age policy.** Not a factor: every 0.3.0 package is `@deepseek-ai/*` and therefore exempt, and no other transitive package was rejected.

## 2. Manifest / workspace changes that make install + `pnpm peers check` pass

Starting from the prepare-script output (`package.prepared.json`, `pnpm-workspace.prepared.yaml`). The scratch install deleted `node_modules` and `pnpm-lock.yaml` first, so resolution was fresh. Result: `pnpm install --no-frozen-lockfile` completes in about 9.7 s, and `pnpm peers check` prints `No peer dependency issues found`.

```diff
--- package.prepared.json
+++ package.json
@@ "dependencies"
-    "@deepseek-ai/schemastery": "3.19.0"
+    "@deepseek-ai/schemastery": "3.20.1"
@@ "peerDependencies"
-    "@deepseek-ai/dsh-tool-executor-native": "0.3.0-rc.3",
@@ "devDependencies"
-    "@deepseek-ai/dsh-tool-executor-native": "0.3.0-rc.3",
--- pnpm-workspace.prepared.yaml
+++ pnpm-workspace.yaml
@@ overrides:
   '@modelcontextprotocol/client@2.2.0': 2.3.0
   'fflate@0.8.2': 0.8.3
   'undici@8.11.2': 8.12.2
-  'zod@4.4.3': 4.6.7
```

No replacement package is needed: `NativeToolRegistry` is exported from `@deepseek-ai/dsh-tools/pipeline`, and `dsh-tools` is already a peer. `@deepseek-ai/dsh-tool-registry-native` only re-exports it and adds a Loader plugin. It peers `cordis ~4.2.1` and `dsh-tools 0.3.0-rc.3`.

Full diff of the repo baseline against the final scratch manifest, for the real migration (the prepare script produced the version repins):

```diff
   "dependencies": {
-    "@deepseek-ai/schemastery": "3.19.0"
+    "@deepseek-ai/schemastery": "3.20.1"
   },
   "peerDependencies": {
-    "@deepseek-ai/cordis": "~4.1.0",
-    "@deepseek-ai/dsh-*": ">=0.2.2-rc.1 <0.2.3-0",            (10 packages)
-    "@deepseek-ai/dsh-tool-executor-native": ">=0.2.2-rc.1 <0.2.3-0",
+    "@deepseek-ai/cordis": "4.2.1",                            (probe pin; real range e.g. ~4.2.1)
+    "@deepseek-ai/dsh-*": "0.3.0-rc.3",                        (9 packages; executor-native removed)
   },
   "devDependencies": {
-    "@deepseek-ai/cordis": "4.1.0",
-    "@deepseek-ai/cordis-plugin-group": "1.1.0",
-    "@deepseek-ai/cordis-plugin-hmr": "1.1.0",
-    "@deepseek-ai/cordis-plugin-include": "~1.1.0",
-    "@deepseek-ai/cordis-plugin-loader": "~1.1.0",
-    "@deepseek-ai/cordis-plugin-timer": "~1.2.0",
-    "@deepseek-ai/dsh…": "0.2.2-rc.1",                          (27 packages)
-    "@deepseek-ai/dsh-tool-executor-native": "0.2.2-rc.1",
+    "@deepseek-ai/cordis": "4.2.1",
+    "@deepseek-ai/cordis-plugin-group": "1.2.1",
+    "@deepseek-ai/cordis-plugin-hmr": "1.2.1",
+    "@deepseek-ai/cordis-plugin-include": "1.2.1",
+    "@deepseek-ai/cordis-plugin-loader": "1.2.1",
+    "@deepseek-ai/cordis-plugin-timer": "1.3.1",
+    "@deepseek-ai/dsh…": "0.3.0-rc.3",                          (26 packages)
   },
   "engines": {
-    "dsh": ">=0.2.2-rc.1 <0.2.3-0"
+    "dsh": "0.3.0-rc.3"                                        (probe pin)
   }
```

The real migration should also raise `engines.node` to `^24.22.3 || >=26.13.1`. It should update `node-version: '24.22.1'` in `.github/workflows/{audit,compatibility,publish}.yml` and the Node row in `README.md` / `README.zh.md` (all currently `24.22.1` / `^24.22.1 || >=26.12.1`).

### Override audit
Each override was removed in turn from a copy (`enginecheck/`) with a fresh install, then checked with `pnpm peers check` and `pnpm audit`.

| Override | Still needed with 0.3.0-rc.3? | Evidence |
| --- | --- | --- |
| `@opentelemetry/api@1.10.0: 1.9.1` | **yes** | Without it: `✕ unmet peer @opentelemetry/api Installed 1.10.0`, wanted `<1.10.0` by `@opentelemetry/core/sdk-metrics/sdk-trace/resources@2.11.0` |
| `@modelcontextprotocol/client@2.2.0: 2.3.0` | **yes** | Without it, `client@2.2.0` resolves and audit flags it |
| `fflate@0.8.2: 0.8.3` | **yes** | Without it, `fflate@0.8.2` resolves and audit flags it |
| `undici@8.11.2: 8.12.2` | no (dormant) | Without it the graph still resolves `undici@8.12.4` with no vulnerable copy, and peers stay clean. Its only effect now is rewriting an optional aws-sdk peer spec to `8.12.2`, which is harmless |
| `zod@4.4.3: 4.6.7` | **no — harmful** | Breaks `pnpm peers check` (§1.2) |

### Audit result (not a compatibility-workflow step; affects `audit.yml` if this family becomes the baseline)
`pnpm audit --audit-level low` on the final graph reports 25 findings (23 high, 2 moderate). All come from upstream exact pins:

- `tar@7.5.24`, via `@deepseek-ai/dsh-base > @deepseek-ai/dsh-upstream-skills > tar`. 21 advisories, patched in `>=8.0.0` (one in `>=8.0.2`), for example GHSA-343g-5v7x-x325 and GHSA-p96f-8xj2-g85p.
- `@modelcontextprotocol/server@2.2.0`, via `@deepseek-ai/dsh > @deepseek-ai/dsh-cua-mcp`. Patched in `>=2.3.0`: GHSA-46jr-4wx8-v453, GHSA-jm63-cq47-j5jp, GHSA-rvq5-wwqv-78pq.

Both fixes cross a major version (tar 7→8) or a minor version (server 2.2→2.3). If this family is promoted, each needs exact-version override assessment under the existing audit policy. Not evaluated further here.

## 3. 0.3.0-rc.3 package inventory

Dist-tags were checked 2026-12-17. `@deepseek-ai/dsh` `latest` = `next` = `0.3.0-rc.3`, published 2026-12-16T08:47Z. Earlier releases: rc.2 2026-12-14, rc.1 2026-12-12, alpha.1 2026-12-11. Service packages' own `latest` tags lag (for example `dsh-agent latest = 0.1.0-rc.6`); `next` = `0.3.0-rc.3`.

| Repo dependency (section) | 0.3.0-rc.3 published? | Notes |
| --- | --- | --- |
| `dsh` (dev) | yes | `engines.node ^24.22.3 \|\| >=26.13.1`; depends `cordis ~4.2.1`, `schemastery ~3.20.1` |
| `dsh-agent` (peer, dev) | yes | peers cordis `~4.2.1`; deps `zod 4.6.6` |
| `dsh-agent-preset`, `dsh-agent-preset-registry` (dev) | yes | peer `cordis-plugin-loader ~1.2.1` (+ `include ~1.2.1` for the registry) |
| `dsh-app-boot` (dev) | yes | peers `cordis-plugin-group/loader/include ~1.2.1` |
| `dsh-base`, `dsh-cmdline`, `dsh-hmr`, `dsh-home-paths`, `dsh-launch-environment`, `dsh-scope`, `dsh-session-projection`, `dsh-shell-env`, `dsh-subprocess-local`, `dsh-typert-protocol`, `dsh-user-approval`, `dsh-web-app` (dev) | yes | `dsh-hmr` peers `cordis-plugin-timer ~1.3.1` |
| `dsh-jobs`, `dsh-llm`, `dsh-session`, `dsh-subagent`, `dsh-subprocess`, `dsh-system-prompt`, `dsh-tool-jobs`, `dsh-tools` (peer, dev) | yes | `dsh-session` is now library-only. Its plugin moved to `dsh-session-store` (guide `v0.2.3-alpha.3/session-store-package`). Our imports (`SessionId`, `EpochHeader`) are unaffected |
| `dsh-settings` (dev) | yes | peer `schemastery ~3.20.1` |
| **`dsh-tool-executor-native`** (peer, dev) | **no — retired** | Renamed to `dsh-tool-registry-native@0.3.0-rc.3` (exports `NativeToolRegistry`, re-exported from `@deepseek-ai/dsh-tools/pipeline`) |

Packages the repo does not depend on but that are relevant here: `dsh-tool-registry-native` (replacement, above); `dsh-session-store`, `dsh-session-data` (new); `dsh-invariants` (still retired, see AGENTS lesson).

### Cordis companions required by 0.3.0-rc.3 (installed versions = npm `latest`)

| Package | Version | Peer requirements |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `4.2.1` | `cordis-plugin-include ~1.2.1`, `cordis-plugin-loader ~1.2.1` |
| `cordis-plugin-group` | `1.2.1` | `cordis ~4.2.1`, `cordis-plugin-loader ~1.2.1` |
| `cordis-plugin-loader` | `1.2.1` | `cordis ~4.2.1` |
| `cordis-plugin-include` | `1.2.1` | `cordis ~4.2.1`, `cordis-plugin-loader ~1.2.1` |
| `cordis-plugin-hmr` | `1.2.1` | `cordis ~4.2.1`, `cordis-plugin-timer ~1.3.1` |
| `cordis-plugin-timer` | `1.3.1` | `cordis ~4.2.1` |
| `@deepseek-ai/schemastery` | `3.20.1` | — (DSH requires `~3.20.1`) |

Every 0.3.0-rc.3 DSH package peers `@deepseek-ai/cordis ~4.2.1` and the other DSH packages at exactly `0.3.0-rc.3`. **Node engine:** `^24.22.3 || >=26.13.1`. It is declared only on `@deepseek-ai/dsh`, and is not stricter than this repo's security floor `24.22.1` on the 24.x line, so the new floor wins.

Supporting 0.2.2 and 0.3.0 with one range is not feasible:
- the peer Cordis ranges are disjoint (`~4.1.0` vs `~4.2.1`);
- the executor package and API exist in only one of the two families;
- the Schemastery peers differ (`3.19` vs `~3.20.1`).

## 4. Typecheck errors (`pnpm run typecheck`, after install fixes)

There are 7 errors, all in `src/agent.ts`, from 4 API changes. Test files are not part of `tsconfig.json`, so they are covered in §5.

| # | File:line (checkout) | Error | Upstream change | Replacement |
| --- | --- | --- | --- | --- |
| A | `src/agent.ts:7` | `TS2307 Cannot find module '@deepseek-ai/dsh-tool-executor-native'` | Package retired (guide `v0.2.3-alpha.2/tool-registry-roots`) | `import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'` (`node_modules/@deepseek-ai/dsh-tools/lib/types/pipeline.d.ts:225`, class at `lib/types/native-registry.d.ts:10`, ctor `(label?: string)`) |
| A | `src/agent.ts:348` | `TS2339 Property 'setExecutor' does not exist on type 'ToolsService'` | `setExecutor(executor)` → `setRoot(registry: ToolRegistry): () => void` (`dsh-tools/lib/types/index.d.ts:202`). `setRoot` throws if the calling scope already has a live root, or if the root reads `ctx.tools` | `childCtx.tools.setRoot(new NativeToolRegistry('autoresearch.proposal'))` (migration step 2 of the guide) |
| B | `src/agent.ts:292` (×2), `:294` (×2) | `TS2576 Property 'root' does not exist on type 'Context'` | Cordis 4.2 removed the string-keyed instance property `root` (4.1.0 `lib/types/context.d.ts:21` `root: this`). The root context is now `ctx[Context.root]`, where `Context.root` is the static `unique symbol` (`cordis/lib/types/context.d.ts:17,42`; runtime `Symbol.for("cordis.root")`). Guide `v0.2.2-rc.2/cordis-root-and-intercept-metadata`: *"Inside a plugin, reading `ctx.root` throws `cannot get property "root" without inject`"*, so **the current code would also throw at runtime**, not just fail to compile | Import `Context` as a value and compare `request.parent.ctx[Context.root]` with `ctx[Context.root]`. Keep the identity fallback when either side is undefined (see §5 note 2) |
| C | `src/agent.ts:300` | `TS2345 Argument of type 'boolean' is not assignable to parameter of type 'string'` | `childSessionMeta(parent, childDepth, isSeeded, selectedPreset?)` → `childSessionMeta(parent, childDepth, selectedPreset?)` (`dsh-subagent/lib/types/child-agent.d.ts:64`; guide `v0.2.3-alpha.4/subagent-continuable-provider`, step 3). The returned meta no longer contains `isSeeded: false`; the manager marks seeded children itself | `childSessionMeta(request.parent, childDepth)` |

Not a compile error, but a semantic change in the same area (D):
- `resolveChildAgentOptions()` / `parentAgentOptionsForDelegation()` now take the parent route from `parent.model.current()` (`dsh-agent/lib/types/model-selection.d.ts:37`, `AgentModel.current(): Readonly<ModelSelection> | undefined`).
- They used to take it from `parent.session.requestHeader()?.config` (compare `old/dsh-subagent/package/lib/index.js:294-302` with `ws/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:279-284`).
- Created `provider`/`model`/`reasoningEffort` are always dropped from `parent.options`.
- `src` does not call this API itself (it goes through the upstream helper), but the AGENTS lesson about inheriting the `session.requestHeader()` route is now stale.

`legacyRuntimeOwner()` (`src/agent.ts:259`, spreading `parentAgent`) still compiles, because `CreateAgentOptions` has no `parentAgent` and the value is typed `object`. It is dead code once 0.2.x support is dropped.

Source patch applied in scratch (typecheck clean afterwards):

```diff
-import type { Context } from '@deepseek-ai/cordis'
+import { Context } from '@deepseek-ai/cordis'
-import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
+import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
@@ requestProposal
-  const sameAuthority = request.parent.ctx.root === undefined || ctx.root === undefined
-    ? request.parent.ctx === ctx
-    : request.parent.ctx.root === ctx.root
+  const sameAuthority = request.parent.ctx[Context.root] === ctx[Context.root]
-  const meta = { ...childSessionMeta(request.parent, childDepth, false), cwd: request.workspace.worktree }
+  const meta = { ...childSessionMeta(request.parent, childDepth), cwd: request.workspace.worktree }
@@ setup
-        childCtx.tools.setExecutor(new NativeToolExecutor(childCtx))
+        childCtx.tools.setRoot(new NativeToolRegistry('autoresearch.proposal'))
```

## 5. Build and test results

- `pnpm run typecheck`: passes after the §4 patch.
- `pnpm run build`: passes.
- Full suite: `VITEST_MAX_WORKERS=1 heavy-gate -m 6G -- pnpm exec vitest run --coverage --maxWorkers=1 --no-file-parallelism`.

**Run 1** (src patch only; `test-run.log`): 164 failed, 539 passed, 10 skipped (713). The failures group into 3 causes:

1. **Test fakes missing `Agent.model`.** 14 failures plus about 52 secondary ones, mostly `controller.spec.ts` `round-failed` instead of the expected status.
   - Error: `TypeError: Cannot read properties of undefined (reading 'current')` at `parentAgentOptionsForDelegation` (change D).
   - The fake parents in `tests/agent.spec.ts:97,259,274` and `tests/controller.spec.ts:474` need `model: { current: () => ({ provider, model }) }`.
2. **Removed `ToolsService.schemas()`.** About 21 failures across composition, background-output and release-scenarios.
   - Error: `TypeError: ctx.get(...)?.schemas is not a function` at `tests/fixtures/harness-composition.ts:162` and `tests/composition.integration.spec.ts:167,171,180,521,656`.
   - The guide says *"`schemas()` and `definitions()` have no replacement: `ctx.tools.getAll()` lists the root's entries"*, so use `.getAll()`.
   - Test mocks also need `setExecutor` → `setRoot` (`tests/agent.spec.ts:115`, `tests/controller.spec.ts:479`).
3. **Web composition change.** 1 failure: `shipped Web Host agent prerequisites are missing` (`tests/fixtures/harness-composition.ts:70`).
   - `dsh-web-app/cordis.patch.yml` still *inserts* `subagent-model-selection-settings` (line 63).
   - `agent-preset-registry` is now a top-level *modify* row (`- id: agent-preset-registry\n  disabled: false\n  config: { default: standard }`, line 711) over the disabled row inserted by `dsh-base/cordis.patch.yml:185`.

**Run 2** (same src patch, plus the fixture fixes for causes 1–3 in scratch; `test-run2.log`): **6 failed, 697 passed, 10 skipped**. No coverage-threshold error was printed.

| Test | Cause | Kind |
| --- | --- | --- |
| `agent.spec.ts` "creates a fresh isolated child…" (`:220`) | Expects `meta.isSeeded: false`; `childSessionMeta` no longer emits it (change C) | test expectation update |
| `agent.spec.ts` "rejects split Context authorities…" (`:268`) | Plain-object fake contexts have no `Context.root` symbol, so `undefined === undefined` passes the new check and fails later with `parent.ctx.get is not a function` | **src design note:** keep the old fallback (`a === undefined \|\| b === undefined ? request.parent.ctx === ctx : a === b`) so missing roots stay fail-closed, or give the fakes a root symbol |
| `agent.spec.ts` "inherits the latest request route…" (`:287`) | Route now comes from `parent.model.current()`, not `session.requestHeader()` (change D) | test rewrite (drive the route through `model.current()`) |
| `composition.integration.spec.ts` "runs through the Web standard Agent preset…" | `RemoteError: tool-cordis (@deepseek-ai/dsh-tool-cordis): waiting for cordisInspect`. The standard preset now includes `tool-cordis`, which needs the Host `cordisInspect` providers row (guide `v0.2.3-alpha.2/cordis-inspect-providers-host-runner`) | fixture: add the shipped Host row that provides `cordisInspect` |
| `composition.integration.spec.ts` "follows the real working_directory tool…" (`:256`) | The `working_directory` model tool was removed (guide `v0.2.2-rc.3/working-directory-tool-removed`: *"only Host operations move a Session's directory"*), so the call errors | test redesign: move the effective directory through a Host operation or `ctx.workingDirectory`. The src effective-vs-original containment logic remains relevant |
| `release.spec.ts` "requires the packed manifest to keep the DSH compatibility range" (`:25`) | The probe runs CLI `0.3.0-rc.3`, so the "future" range `>=0.2.3-0` is no longer future and is accepted | Probe-only artifact. Once the baseline moves to 0.3.x, the test's "future" range must move with it (for example `>=0.3.1-0`) |

`release:smoke` was not run. The suite is not green, and the smoke boots a real Web profile.

Out-of-scope note: tests are not typechecked by the project (pre-existing errors such as `Promise.withResolvers` under `ES2023` lib). A scratch tests-included `tsc` also flagged a new upstream type change: `SubprocessHandle` requires a `control` member (`tests/agent.spec.ts:15` `SettledHandle`).

## 6. Recommended migration (for the design step)

1. Drop `@deepseek-ai/dsh-tool-executor-native` from peers and devDependencies. Import `NativeToolRegistry` from `@deepseek-ai/dsh-tools/pipeline` and call `setRoot`; no new peer is needed.
2. Move all DSH pins to `0.3.0-rc.3` and Cordis to `4.2.1` with the companions in §3. Set Schemastery to `3.20.1`, and the peer/engine range to a 0.3.0 window (for example `>=0.3.0-rc.3 <0.3.1-0`; earlier 0.3.0 prereleases were not tested).
3. Remove the `zod@4.4.3` override and (optionally) the dormant `undici@8.11.2` override. Keep the OTel, MCP client and fflate overrides. Assess `tar@7.5.24` and `@modelcontextprotocol/server@2.2.0` for the audit gate.
4. Raise the Node floor to `^24.22.3 || >=26.13.1` in `engines`, the workflows and the READMEs.
5. Apply the §4 src patch with a fail-closed root fallback. Delete `legacyRuntimeOwner` if 0.2.x support ends.
6. Update the test fixtures and tests per §5, then run the full gate including `release:smoke`.
7. Update the AGENTS lessons: the route comes from `Agent.model.current()`; `ctx.root` → `ctx[Context.root]`; the executor → registry rename; the zod override rewrites intersecting peer ranges.
