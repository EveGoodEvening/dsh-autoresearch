# Issue 29 — DSH 0.3.0-rc.3 / Cordis 4.2.1 compatibility ledger

Goal: fix https://github.com/EveGoodEvening/dsh-autoresearch/issues/29#issuecomment-7774509513 (latest-upstream probe: DSH `0.3.0-rc.3`, Cordis `4.2.1`, failed step **install**; [run 49822372998](https://github.com/EveGoodEvening/dsh-autoresearch/actions/runs/49822372998/attempts/1)).

## Control summary
- Adaptive loop: ASSESS ledger + repo → CHOOSE next move (log it) → EXECUTE via workers → EVALUATE vs AC → UPDATE ledger and commit.
- Coordinator: light inspection, ledger, project gates, commits. Workers: exploration, implementation, review; implementer ≠ reviewer.
- Scope = AC below; no silent shrink, no "follow-up" relabeling; items leave scope only via Replan with a decision-log citation.
- Mode: proactive (never ask the user; decide and record). Work on branch `compat/dsh-0.3.0-rc.3`; no push/publish (not requested).
- Never commit a red tree; Conventional Commits; commit each green checkpoint; protect user-owned changes.
- Final gate: Reread the ledger. The gate passes only when every AC has verified evidence or a valid recorded blocker or deferral; every dropped, weakened, superseded, or invalidated AC or work item cites its decision-log entry; no decision is open; no finding is open with triage Fix or Replan; no plan section is still unknown-until unless its trigger is recorded as blocked; a final whole-change REVIEW-LOOP has converged; and you have rerun the full project gates (build/typecheck, tests, lint as applicable) on the final tree after the last change, and they pass.

## Acceptance criteria
1. Root cause of the probe's `install` failure against DSH `0.3.0-rc.3` / Cordis `4.2.1` is identified with reproduced evidence.
2. The repository supports DSH `0.3.0-rc.3` with its synchronized Cordis family: manifest peers/dev pins/engines, lockfile, and source updated so `pnpm install`, `pnpm peers check`, typecheck, build, full coverage suite, and `release:smoke` pass.
3. The latest-upstream probe (`scripts/prepare-compatibility.mjs` workflow steps) passes locally against the then-current `latest`.
4. Security/release-age policy preserved (low-severity audit gate, `minimumReleaseAge`, no weakened tests); README/AGENTS lessons updated for supported versions and learned facts; no version bump/publish.
5. Independent whole-change review converged.

## Plan
- Diagnose (W1) — done; [diagnosis](issue-29-diagnosis.md).
- Migration (W2) — firm; single slice per Proportionality (one implementer + independent whole-change REVIEW-LOOP; PLAN-REVIEW skipped). Adopt diagnosis §6 with D2–D6.

## Work items
| Item | Kind | AC | Status | Evidence |
| --- | --- | --- | --- | --- |
| W1 reproduce probe install failure; inventory 0.3.0-rc.3 API/peer changes | spike | 1 | done | [diagnosis](issue-29-diagnosis.md): `ERR_PNPM_NO_MATCHING_VERSION dsh-tool-executor-native@0.3.0-rc.3` (package retired → `dsh-tools/pipeline` `NativeToolRegistry` + `setRoot`) |
| W2 migrate baseline to DSH 0.3.0-rc.3 / Cordis 4.2.1 | impl | 2,3,4 | done | Worker: fresh install; peers clean; typecheck/build 0; full coverage 706 pass/10 skip 886 s; release:smoke ok 231 s (Web 401/303/200); probe on fresh latest (rc.3/4.2.1) install/peers/typecheck/build pass; audit only 22 tar findings (D7 blocker), MCP server override 2.3.0 added. Coordinator re-ran peers/typecheck/build green |
| W3 independent whole-change review | review | 5 | done | Round 1 (3 independent reviewers: src correctness/security, tests/fixtures, manifest/policy/docs) over f673327..f9c8b3d: only F1 (evidence gap, fixed by coordinator run, no code change). Converged: no Fix/Replan in code, no Discards |
| W4 final gates + probe workflow evidence | review | 2,3,4 | done | Checkout @f9c8b3d code: peers clean, typecheck/build 0, coverage 706 pass/10 skip (87.85/81.91/96.95/96.66), release:smoke ok:true. Fresh probe /root/scratch/probe29-final/ws (latest DSH 0.3.0-rc.3, Cordis 4.2.1): install/peers/typecheck/build 0, coverage 706 pass/10 skip, release:smoke ok:true. Audit: only `tar` (22 advisories) — D7 external blocker |

## Decision log
- D1: Work on existing user-created branch `compat/dsh-0.3.0-rc.3`; new ledger because no prior artifact covers #29.
- D2: Move the supported baseline to `>=0.3.0-rc.3 <0.3.1-0` (engines.dsh + all DSH peers), Cordis `~4.2.1` family, exact rc.3 dev pins. Options: dual 0.2.2+0.3.0 range (infeasible: required Cordis ranges `~4.1` vs `~4.2.1` do not overlap, diagnosis §3) vs move. Earlier 0.3.0 prereleases untested, excluded. `legacyRuntimeOwner` removed with 0.2.x support.
- D3: Node floor `^24.22.3 || >=26.13.1` (DSH 0.3.0-rc.3 requirement) in engines, workflows, READMEs.
- D4: Overrides: drop harmful `zod@4.4.3` and dormant `undici@8.11.2`; keep OTel/MCP-client/fflate; low-severity audit must stay green, so assess exact-version overrides for upstream pins `tar@7.5.24` and `@modelcontextprotocol/server@2.2.0` (AGENTS audit lesson). tar 7→8 crosses a major: accept only if runtime evidence (dsh-upstream-skills usage + release smoke) shows no breakage; otherwise Replan.
- D5: Agent root authority check keeps fail-closed fallback (missing `Context.root` on either side → identity comparison), per diagnosis §5.
- D6: `working_directory` model tool removed upstream (v0.2.2-rc.3); keep effective-vs-original containment logic, redesign its test to move the directory via a Host operation.

- D7 (refines D4): No tar override/patch. Evidence (W2 runtime probe): `dsh-upstream-skills@0.3.0-rc.3` lib/index.js:46 pipes into `tar.t({strict,onReadEntry})` and streams entries; tar 8.1.7 `list()` returns a Promise and throws "list needs input, or file and fs"; 7.5.24 is the last 7.x and all advisories are patched only `>=8.0.0`; every upstream-skills version through `0.3.0-rc.3` declares `tar ^7.5.22` (npm registry, 2026-12-17). Options: (a) patchedDependencies rewrite of upstream code + tar 8 override — rejected: unsupported mutation of a Host package beyond the exact-override policy, behavior risk in the real Web smoke, and no consumer effect; (b) raise audit level/ignore GHSAs — forbidden by AGENTS audit lesson; (c) record external blocker — chosen. AC4's audit sub-check is blocked on upstream (outside the repository) for tar only; all other findings must be cleared. Unblock: upstream-skills moves to tar `>=8.0.2`.
## Findings and open questions
- F1 (review29r1#3, P3): AC3 evidence lacked probe-workspace `test:coverage` + `release:smoke` (workflow lines 72, 77). Triage: Fix — coordinator runs them in a fresh probe workspace at the final gate. Status: closed (W4 evidence).
- Review round 1 (3 lenses: src correctness/security, tests/fixtures, manifest/policy/docs): no other Fix/Replan findings; no Discards.

## Iteration log
- I5: Final gate: all AC evidenced; AC4 audit sub-check for `tar` blocked externally (D7, unblock: dsh-upstream-skills adopts tar >=8.0.2); no open decisions/findings; review converged; full gates green. Stop.
- I4: Review converged except F1; ran probe coverage+smoke and checkout full gates. Rejected: second review round (no code changed since round 1).
- I3: W2 done → commit green checkpoint, start W3 review (2 lenses: correctness/security of src+tests, manifest/policy/docs accounting). Rejected: single reviewer (security-relevant root check + dependency policy). Replan if review finds design-level defect.
- I2: W1 done (root cause = retired package). Dispatch single W2 implementer (shared manifest/lock/src/tests → no parallel split). Rejected: parallel src/test workers (same files, shared lib build). Plan changes if tar override breaks runtime or audit cannot be satisfied.
- I1: ledger + W1 spike (reproduce in scratch workspace outside checkout). Rejected: direct repin without diagnosis (install failure may be registry/peer, not API). Plan changes if failure is infrastructure-only (then AC2 may reduce to range/lock work).
