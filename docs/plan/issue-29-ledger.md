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
- Diagnose (W1) — firm; unreviewed (single investigation).
- Migration design — unknown-until(W1 report).

## Work items
| Item | Kind | AC | Status | Evidence |
| --- | --- | --- | --- | --- |
| W1 reproduce probe install failure; inventory 0.3.0-rc.3 API/peer changes | spike | 1 | active | |

## Decision log
- D1: Work on existing user-created branch `compat/dsh-0.3.0-rc.3`; new ledger because no prior artifact covers #29.

## Findings and open questions

## Iteration log
- I1: ledger + W1 spike (reproduce in scratch workspace outside checkout). Rejected: direct repin without diagnosis (install failure may be registry/peer, not API). Plan changes if failure is infrastructure-only (then AC2 may reduce to range/lock work).
