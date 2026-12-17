import { execFile } from 'node:child_process'
import { readdirSync, watch } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tool-jobs'
import { JobId, type JobEvent } from '@deepseek-ai/dsh-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMPOSITION_TERMINATION_GRACE_MS, composeHarness, assembledPrompt, executeTool, observeJobSettlement, packageRoot, type RealHarness } from './fixtures/harness-composition.ts'
import { calls, holdModel, releaseModel } from './fixtures/loader/model-provider.ts'
import { controlWatchdog, exitedParentEvaluator, exitingParentMarker, observeExitingEvaluators, operationDeadline, processIsRunning, type ExitedParentMarker } from './fixtures/evaluator-quiescence.ts'
import { EvaluatorArtifactWriter } from '../src/evaluator-artifacts.ts'
import { StateLayout } from '../src/state-layout.ts'
import type { EvaluatorPersistence } from '../src/evaluator.ts'
import type * as EvaluatorModule from '../src/evaluator.ts'
import type { DurableTracker } from '../src/tracker.ts'

const run = promisify(execFile)
const active: RealHarness[] = []
const evaluator = new URL('./fixtures/loader/evaluator.mjs', import.meta.url).pathname
const holdingEvaluator = new URL('./fixtures/loader/evaluator-hold.mjs', import.meta.url).pathname
async function evaluatorMarker(prefix: string): Promise<{ path: string; ready: Promise<number>; dispose(): Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), `${prefix}-`))
  const path = join(directory, 'evaluator.pid')
  const ready = Promise.withResolvers<number>()
  const watcher = watch(directory, (_event, filename) => {
    if (filename !== 'evaluator.pid') return
    void readFile(path, 'utf8').then(text => {
      const pid = Number(text.trim())
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('evaluator published an invalid PID')
      ready.resolve(pid)
    }).catch(ready.reject)
  })
  watcher.once('error', ready.reject)
  void ready.promise.catch(() => undefined)
  return { path, ready: ready.promise, dispose: async () => { watcher.close(); await rm(directory, { recursive: true, force: true }) } }
}


function evaluatorConfig(commandArgs: string[], direction: 'minimize' | 'maximize' = 'maximize') {
  return { evaluatorRegistrations: [{ id: 'judge', command: process.execPath, args: commandArgs, metricName: 'score', metricDirection: direction, metricParserVersion: 'final-line-json-v1', evaluatorFiles: [] }] }
}
afterEach(async () => {
  calls.length = 0
  releaseModel()
  const outcomes = await Promise.allSettled(active.splice(0).map(harness => harness.dispose()))
  const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(failure => failure.reason), 'composition harness cleanup failed')
})

async function repository(root: string): Promise<string> {
  const cwd = join(root, 'repository')
  await mkdir(cwd)
  await writeFile(join(cwd, 'score.txt'), '1\n')
  await run('git', ['init', '-q'], { cwd })
  await run('git', ['config', 'user.name', 'Loader Integration'], { cwd })
  await run('git', ['config', 'user.email', 'loader@example.invalid'], { cwd })
  await run('git', ['add', 'score.txt'], { cwd })
  await run('git', ['commit', '-qm', 'fixture'], { cwd })
  return cwd
}

async function parentAgent(harness: RealHarness, cwd: string, suffix = 'owner', preset?: 'standard'): Promise<AgentHandle> {
  return harness.ctx.agents.create({
    sessionId: SessionId(`${suffix}-${crypto.randomUUID()}`),
    meta: { cwd },
    agentOptions: { provider: 'autoresearch-test', model: 'bounded-model', maxTokens: 512 },
    ...(preset === undefined ? {} : {
      setup: async agentCtx => { await harness.ctx.agentPresets.mount(agentCtx, preset) },
    }),
  })
}

function stringProperty(value: unknown, property: string): string {
  if (value === null || typeof value !== 'object' || !(property in value)) throw new Error(`tool result is missing ${property}`)
  const field = value[property]
  if (typeof field !== 'string') throw new Error(`tool result ${property} must be a string`)
  return field
}

async function execute(harness: RealHarness, name: string, args: unknown, agent: Agent) {
  return executeTool(harness.ctx, name, args, agent)
}

function request(cwd: string, mode: 'background' | 'foreground' = 'background') {
  return {
    repository: cwd,
    run_tag: `loader-${crypto.randomUUID().slice(0, 8)}`,
    evaluator_id: 'judge',
    objective: 'Increase the strict fixture score',
    mutable_globs: ['score.txt'],
    max_experiments: 1,
    timeout_ms: 10_000,
    mode,
  }
}
async function waitUntil(predicate: () => boolean | Promise<boolean>, message: string | (() => string), timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(typeof message === 'function' ? message() : message)
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 10)
    await promise
  }
}


async function processState(pid: number): Promise<string | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ', 1)[0]
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ESRCH') return undefined
    throw error
  }
}

function persistedBackgroundJobIds(cwd: string): string[] {
  const runs = join(cwd, '.git', 'dsh-autoresearch', 'runs')
  let files: string[]
  try { files = readdirSync(runs, { recursive: true, encoding: 'utf8' }) } catch { return [] }
  const ids: string[] = []
  for (const file of files.filter(file => file.endsWith('tracker.sqlite'))) {
    const database = new DatabaseSync(join(runs, file), { readOnly: true })
    try {
      const rows = database.prepare("SELECT outcome_json FROM transitions WHERE outcome_json LIKE '%background-job-registered%'").all() as { outcome_json: string }[]
      for (const row of rows) {
        const outcome = JSON.parse(row.outcome_json) as { jobId?: unknown }
        if (typeof outcome.jobId === 'string') ids.push(outcome.jobId)
      }
    } finally { database.close() }
  }
  return ids
}

const COVERAGE_SETTLEMENT_OVERHEAD_MS = 10_000
const CANCELLATION_SETTLEMENT_TIMEOUT_MS = COMPOSITION_TERMINATION_GRACE_MS * 2 + COVERAGE_SETTLEMENT_OVERHEAD_MS

async function callerSnapshot(cwd: string) {
  const git = async (...args: string[]) => (await run('git', args, { cwd })).stdout.trimEnd()
  return { head: await git('rev-parse', 'HEAD'), branch: await git('symbolic-ref', 'HEAD'), index: await git('write-tree'), status: await git('status', '--porcelain=v1', '--untracked-files=all') }
}

function inspectCancelledRun(tracker: string, runId: string) {
  const db = new DatabaseSync(tracker, { readOnly: true })
  try {
    return {
      run: db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId)!,
      attempts: db.prepare('SELECT * FROM attempts WHERE run_id=? ORDER BY created_at, attempt_id').all(runId),
      experiments: db.prepare('SELECT * FROM experiments WHERE run_id=? ORDER BY ordinal').all(runId),
      lock: db.prepare('SELECT * FROM active_locks WHERE run_id=?').get(runId)!,
    }
  } finally { db.close() }
}

describe('real Loader/profile production composition', () => {
  it('boots the shipped base profile keylessly with the opt-in stable autoresearch row and providers', async () => {
    const without = await composeHarness({ autoresearch: false })
    active.push(without)
    expect(without.ctx.tools.getAll().map(tool => tool.name)).not.toContain('autoresearch')

    const harness = await composeHarness()
    active.push(harness)
    expect(harness.ctx.tools.getAll().map(tool => tool.name)).toEqual(expect.arrayContaining(['autoresearch', 'job_output', 'job_list', 'job_kill']))
    expect(await assembledPrompt(harness.ctx)).toContain('Use autoresearch only when the direct human explicitly requests')
    expect(harness.ctx.llm.listProviders().map(provider => provider.id)).toContain('autoresearch-test')
  }, 30_000)

  it('runs through the Web standard Agent preset while job controls remain absent from the Host tool layer', async () => {
    const harness = await composeHarness({ standardPreset: true })
    active.push(harness)
    expect(harness.entries.find(entry => entry.id === 'tool-jobs')).toMatchObject({ disabled: true })
    expect(harness.ctx.tools.getAll().map(tool => tool.name)).not.toEqual(expect.arrayContaining(['job_output', 'job_list', 'job_kill']))

    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd, 'web-standard', 'standard')
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    try {
      expect(harness.ctx.tools.getAll(parent.agent).map(tool => tool.name)).toEqual(expect.arrayContaining(['autoresearch', 'job_output', 'job_list', 'job_kill']))
      const started = await execute(harness, 'autoresearch', request(cwd), parent.agent)
      expect(started.isError).toBe(false)
      expect(started.value).toMatchObject({ kind: 'background', jobId: expect.stringMatching(/^autoresearch-/) })
      const jobId = stringProperty(started.value, 'jobId')
      expect((await terminal.settled).job.id).toBe(jobId)
      const output = await execute(harness, 'job_output', { job_id: jobId }, parent.agent)
      expect(output.isError).toBe(false)
      expect(JSON.parse(stringProperty(output.value, 'text'))).toMatchObject({ best: { metric: 1 }, status: 'round-failed' })
    } finally { terminal.dispose(); await parent.dispose() }
  }, 30_000)

  it('boots and executes autoresearch when equivalent profile entry rows are deliberately reversed', async () => {
    const harness = await composeHarness({ reverseEntries: true })
    active.push(harness)
    const ids = harness.entries.map(entry => entry.id)
    expect(ids).toEqual([...ids].sort((left, right) => right.localeCompare(left)))
    expect(ids.indexOf('autoresearch')).toBeGreaterThan(ids.indexOf('jobs'))

    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd, 'reordered')
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    try {
      const started = await execute(harness, 'autoresearch', request(cwd), parent.agent)
      expect(started.isError).toBe(false)
      expect(started.value).toMatchObject({ kind: 'background', jobId: expect.stringMatching(/^autoresearch-/) })
      const jobId = (started.value as { jobId: string }).jobId
      expect((await terminal.settled).job.id).toBe(jobId)
      const output = await execute(harness, 'job_output', { job_id: jobId }, parent.agent)
      expect(output.isError).toBe(false)
      expect(JSON.parse((output.value as { text: string }).text)).toMatchObject({ best: { metric: 1 }, status: 'round-failed' })
    } finally { terminal.dispose(); await parent.dispose() }
  }, 30_000)

  it.each(['foreground', 'background'] as const)('rejects %s external, symlink, nested, and linked-worktree targets without registering a job or creating target-side state', async mode => {
    const harness = await composeHarness(); active.push(harness)
    const ownerRoot = join(harness.root, 'owner'); const externalRoot = join(harness.root, 'external'); await mkdir(ownerRoot); await mkdir(externalRoot)
    const ownerRepository = await repository(ownerRoot)
    const externalRepository = await repository(externalRoot)
    const alias = join(ownerRepository, 'external-alias'); await symlink(externalRepository, alias)
    const nested = join(ownerRepository, 'nested'); await mkdir(nested); await run('git', ['init', '-q', nested])
    const linked = join(ownerRepository, 'linked-worktree'); await run('git', ['-C', ownerRepository, 'worktree', 'add', '--detach', linked])
    const parent = await parentAgent(harness, ownerRepository, `containment-${mode}`)
    const targets = [
      { path: externalRepository, message: 'Repository target is outside the parent Agent repository workspace' },
      { path: alias, message: 'Repository target is outside the parent Agent repository workspace' },
      { path: nested, message: 'Repository target crosses Git metadata, a nested repository, or a linked-worktree boundary' },
      { path: linked, message: 'Repository target crosses Git metadata, a nested repository, or a linked-worktree boundary' },
    ]
    try {
      for (const target of targets) {
        const jobsBefore = harness.ctx.jobs.list(parent.agent.id).map(job => job.id)
        const result = await execute(harness, 'autoresearch', request(target.path, mode), parent.agent)
        expect(result.isError).toBe(true)
        expect(result.error).toMatchObject({ message: target.message })
        expect(harness.ctx.jobs.list(parent.agent.id).map(job => job.id)).toEqual(jobsBefore)
        expect(persistedBackgroundJobIds(target.path)).toEqual([])
      }
    } finally { await parent.dispose() }
  }, 30_000)

  it('follows the real effective working directory inside the original workspace and rejects directories or Git files outside it', async () => {
    const harness = await composeHarness(); active.push(harness)
    const ownerRoot = join(harness.root, 'owner'); const externalRoot = join(harness.root, 'external'); await mkdir(ownerRoot); await mkdir(externalRoot)
    const ownerRepository = await repository(ownerRoot)
    const externalRepository = await repository(externalRoot)
    // A directory inside the original workspace whose `.git` file points at the external repository's metadata.
    const gitFileDirectory = join(ownerRoot, 'gitfile'); await mkdir(gitFileDirectory)
    await writeFile(join(gitFileDirectory, '.git'), `gitdir: ${join(externalRepository, '.git')}\n`)
    const parent = await parentAgent(harness, ownerRoot, 'effective-cwd')
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    const { repository: _repository, ...omitted } = request(ownerRepository)
    // Only Host operations move a Session's directory; the model-facing working_directory tool no longer exists.
    // dsh-working-directory is a transitive Host package, so its Context augmentation is described structurally.
    const host: { workingDirectory: { get(session: unknown): string; set(agent: unknown, path: string): Promise<string> } } = harness.ctx as never
    const { workingDirectory } = host
    try {
      for (const escapedDirectory of [externalRepository, gitFileDirectory]) {
        expect(await workingDirectory.set(parent.agent, escapedDirectory)).toBe(await realpath(escapedDirectory))
        expect(workingDirectory.get(parent.agent.session)).toBe(await realpath(escapedDirectory))
        for (const mode of ['foreground', 'background'] as const) {
          const escaped = await execute(harness, 'autoresearch', { ...omitted, mode }, parent.agent)
          expect(escaped.isError).toBe(true)
          expect(escaped.error).toMatchObject({ message: 'Effective working directory or repository is outside the Session original workspace' })
          expect(harness.ctx.jobs.list(parent.agent.id)).toEqual([])
          expect(persistedBackgroundJobIds(externalRepository)).toEqual([])
        }
      }

      await workingDirectory.set(parent.agent, ownerRepository)
      expect(parent.agent.session.header.cwd).toBe(ownerRoot)
      const started = await execute(harness, 'autoresearch', omitted, parent.agent)
      expect(started.isError).toBe(false)
      const jobId = (started.value as { jobId: string }).jobId
      expect((await terminal.settled).job.id).toBe(jobId)
      const output = await execute(harness, 'job_output', { job_id: jobId }, parent.agent)
      expect(JSON.parse((output.value as { text: string }).text)).toMatchObject({ best: { metric: 1 } })
      expect(persistedBackgroundJobIds(ownerRepository)).toContain(jobId)
    } finally { terminal.dispose(); await parent.dispose() }
  }, 30_000)

  it('constructs LocalJobRegistry hooks synchronously, returns its id before worktree side effects, persists it before evaluator spawn, and cancels execution through the job', async () => {
    const marker = await evaluatorMarker('ordered-evaluator')
    const harness = await composeHarness({ autoresearchConfig: evaluatorConfig([holdingEvaluator, marker.path]) })
    active.push(harness)
    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd, 'ordering')
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    const events: string[] = []
    let evaluatorSignal: AbortSignal | undefined
    let evaluatorHandle: SubprocessHandle | undefined
    let evaluatorHandleSettled = false
    const jobs = harness.ctx.jobs
    const originalStart = jobs.start.bind(jobs)
    const subprocess = harness.ctx.subprocess
    const originalSpawn = subprocess.spawn.bind(subprocess)
    jobs.start = spec => {
      events.push('registry-start-enter')
      const id = originalStart({ ...spec, run: () => {
        events.push('run-hook-enter')
        const hooks = spec.run()
        events.push('run-hook-return')
        return hooks
      } })
      events.push(`registry-start-return:${String(id)}`)
      return id
    }
    subprocess.spawn = spec => {
      const argv = spec.argv.map(String)
      const addsWorktree = argv.includes('worktree') && argv.includes('add')
      const startsEvaluator = argv.includes(holdingEvaluator)
      if (addsWorktree || startsEvaluator) {
        const returnedJobIds = events.filter(event => event.startsWith('registry-start-return:')).map(event => event.slice('registry-start-return:'.length))
        expect(returnedJobIds).not.toHaveLength(0)
        if (startsEvaluator) {
          expect(persistedBackgroundJobIds(cwd)).toEqual(expect.arrayContaining(returnedJobIds))
          evaluatorSignal = spec.signal
          evaluatorHandle = originalSpawn(spec)
          void evaluatorHandle.done.finally(() => { evaluatorHandleSettled = true })
          return evaluatorHandle
        }
      }
      return originalSpawn(spec)
    }
    try {
      const execution = execute(harness, 'autoresearch', request(cwd), parent.agent)
      await waitUntil(() => events.some(event => event.startsWith('registry-start-return:')), 'job registry did not return an id')
      const returned = events.find(event => event.startsWith('registry-start-return:'))!
      const jobId = returned.slice('registry-start-return:'.length)
      const pid = await Promise.race([marker.ready, terminal.settled.then(event => { throw new Error(`evaluator job settled before PID readiness (${event.job.status})`) })])
      expect(events.slice(0, 4)).toEqual(['registry-start-enter', 'run-hook-enter', 'run-hook-return', `registry-start-return:${jobId}`])
      expect(persistedBackgroundJobIds(cwd)).toContain(jobId)
      expect(evaluatorSignal?.aborted).toBe(false)

      expect(harness.ctx.jobs.kill(JobId(jobId), parent.agent.id, 'ordering test cancellation')).toBe('requested')
      let lastProcessState: string | undefined
      let lastJobStatus: string | undefined
      await waitUntil(() => evaluatorSignal?.aborted === true, 'job cancellation did not abort the evaluator-owned signal')
      await waitUntil(async () => {
        lastProcessState = await processState(pid)
        lastJobStatus = harness.ctx.jobs.get(JobId(jobId), parent.agent.id).status
        return evaluatorHandleSettled
          && (lastProcessState === undefined || lastProcessState === 'Z')
          && lastJobStatus === 'killed'
      }, () => `cancellation did not settle within provider grace plus coverage overhead (${CANCELLATION_SETTLEMENT_TIMEOUT_MS}ms): process=${lastProcessState ?? 'exited'}, subprocess=${evaluatorHandleSettled ? 'settled' : 'pending'}, job=${lastJobStatus ?? 'unknown'}`, CANCELLATION_SETTLEMENT_TIMEOUT_MS)
      expect(await evaluatorHandle?.waitForExit()).toBe(true)
      const finalProcessState = await processState(pid)
      if (finalProcessState !== undefined && finalProcessState !== 'Z') throw new Error(`evaluator orphan ${pid} remains live in process state ${finalProcessState}`)
      expect((await harness.ctx.jobs.wait(JobId(jobId), 1, parent.agent.id)).status).toBe('killed')
      const result = await execution
      expect(result.isError).toBe(false)
      expect(result.value).toMatchObject({ kind: 'background', jobId })
    } finally {
      jobs.start = originalStart
      subprocess.spawn = originalSpawn
      try { await parent.dispose() } finally { terminal.dispose(); await marker.dispose() }
    }
  }, 45_000)

  it('invokes production autoresearch through ToolRuntime with the exact real parent, child setup, evaluator, durable job, and generic controls', async () => {
    const harness = await composeHarness()
    active.push(harness)
    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd)
    const created: Agent[] = []
    const release = harness.ctx.on('agent/created', ({ agent }) => { created.push(agent) })
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    holdModel()
    try {
      const started = await execute(harness, 'autoresearch', request(cwd), parent.agent)
      expect(started.isError).toBe(false)
      if (started.value && typeof started.value === 'object' && 'kind' in started.value && started.value.kind === 'background-start-failed') throw new Error(JSON.stringify(started.value))
      expect(started.value).toMatchObject({ kind: 'background', jobId: expect.stringMatching(/^autoresearch-/), runId: expect.any(String), worktree: expect.any(String) })
      const value = started.value as { jobId: string; runId: string }
      expect(harness.ctx.jobs.get(JobId(value.jobId), parent.agent.id)).toMatchObject({ id: value.jobId, kind: 'autoresearch', status: 'running' })
      const foreign = await parentAgent(harness, cwd, 'foreign')
      await expect(Promise.resolve().then(() => harness.ctx.jobs.get(JobId(value.jobId), foreign.agent.id))).rejects.toThrow(/access|owner|unknown|session/i)
      await foreign.dispose()

      const listed = await execute(harness, 'job_list', {}, parent.agent)
      expect(listed.value).toEqual(expect.arrayContaining([expect.objectContaining({ id: value.jobId, kind: 'autoresearch' })]))
      const pendingOutput = await execute(harness, 'job_output', { job_id: value.jobId, wait: true, timeout_ms: 1 }, parent.agent)
      expect(pendingOutput.isError).toBe(false)
      expect(pendingOutput.value).toMatchObject({ text: '', job: { id: value.jobId, status: 'running' } })
      releaseModel()
      expect((await terminal.settled).job.id).toBe(value.jobId)
      const output = await execute(harness, 'job_output', { job_id: value.jobId }, parent.agent)
      expect(output.isError).toBe(false)
      const text = (output.value as { text: string }).text
      const completed = JSON.parse(text) as unknown
      if (!completed || typeof completed !== 'object' || !('best' in completed)) throw new Error(text)
      const runResult = completed as { best: { metric: number }; status: string }
      if (runResult.best.metric !== 1) throw new Error(JSON.stringify({ completed: runResult, calls }))
      expect(runResult.best.metric).toBe(1)
      expect(runResult.status).toBe('round-failed')
      expect(calls).toHaveLength(2)
      expect(calls).toEqual(calls.map(call => expect.objectContaining({ provider: 'autoresearch-test', model: 'bounded-model', tools: expect.arrayContaining(['read', 'autoresearch_report']) })))
      const child = created.find(agent => agent.session.header.cwd.includes(value.runId))
      expect(child?.session.header).toMatchObject({ parentSession: parent.agent.session.header.id, cwd: expect.stringContaining(value.runId) })
      expect(child).toBeDefined()
      expect(harness.ctx.agents.get(child!.id)).toBeUndefined()
    } finally {
      releaseModel()
      terminal.dispose()
      release()
      await parent.dispose()
    }
  }, 30_000)

  it('leaves owner completion eligible for the real job-tools notice when the producer settles', async () => {
    const harness = await composeHarness()
    active.push(harness)
    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd)
    const terminal = Promise.withResolvers<Extract<JobEvent, { type: 'settled' }>>()
    let jobId: string | undefined
    let settlements = 0
    const injected = vi.spyOn(parent.agent, 'inject')
    const followedUp = vi.spyOn(parent.agent, 'followup')
    const unsubscribe = harness.ctx.jobs.events.subscribe({ owner: parent.agent.id }, event => {
      if (event.type === 'settled' && event.job.id === jobId) {
        settlements++
        terminal.resolve(event)
      }
    })
    // The complete managed Git lifecycle has measured ~28s/236 subprocess calls
    // without coverage. Bound this operation, not all composition cases, with
    // coverage headroom and reserve the outer deadline for awaited Host cleanup.
    const operation = new AbortController()
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      const error = new Error('owner-notice managed lifecycle did not settle within 60000ms')
      operation.abort(error)
      deadline.reject(error)
    }, 60_000)
    holdModel()
    try {
      await Promise.race([deadline.promise, (async () => {
        const started = await executeTool(harness.ctx, 'autoresearch', request(cwd), parent.agent, operation.signal)
        expect(started.isError).toBe(false)
        if (started.value && typeof started.value === 'object' && 'kind' in started.value && started.value.kind === 'background-start-failed') throw new Error(JSON.stringify(started.value))
        expect(started.value).toMatchObject({ kind: 'background', jobId: expect.stringMatching(/^autoresearch-/) })
        jobId = stringProperty(started.value, 'jobId')
        releaseModel()
        const event = await terminal.promise
        expect(event.job).toMatchObject({ id: jobId, owner: parent.agent.id })
        expect(event.cause).toBe('producer')
        // Events do not consume completion, unlike a live registry wait.
        expect(event.awaited).toBe(false)
        const notices = [...injected.mock.calls, ...followedUp.mock.calls]
          .filter(([message]) => message.source?.kind === 'tool-jobs' && message.source.form === 'notice')
        expect(notices).toHaveLength(1)
      })()])
    } finally {
      clearTimeout(timer)
      releaseModel()
      // Tool signals only own startup. Host disposal also cancels an already
      // returned background job and awaits controller/subprocess settlement.
      try { await harness.dispose() } finally {
        unsubscribe()
        injected.mockRestore()
        followedUp.mockRestore()
        await parent.dispose()
      }
    }
    expect(settlements).toBe(1)
  }, 90_000)

  it('terminates an active production evaluator and its job before HMR returns', async () => {
    const marker = await evaluatorMarker('hmr-evaluator')
    const harness = await composeHarness({ autoresearchConfig: evaluatorConfig([holdingEvaluator, marker.path]) })
    active.push(harness)
    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd)
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    try {
      const execution = execute(harness, 'autoresearch', request(cwd), parent.agent)
      const pid = await Promise.race([marker.ready, terminal.settled.then(event => { throw new Error(`evaluator job settled before PID readiness (${event.job.status})`) })])
      const initialProcessState = await processState(pid)
      expect(initialProcessState).toBeDefined()
      expect(initialProcessState).not.toBe('Z')
      expect(harness.ctx.jobs.list(parent.agent.id)).toEqual([expect.objectContaining({ kind: 'autoresearch', status: 'running' })])

      await harness.reloadAutoresearch()
      await execution

      const finalProcessState = await processState(pid)
      expect(finalProcessState === undefined || finalProcessState === 'Z', `evaluator process survived HMR unload in process state ${finalProcessState ?? 'unknown'}`).toBe(true)
      const jobs = harness.ctx.jobs.list(parent.agent.id)
      if (jobs.some(job => job.status === 'running' || job.status === 'stopping')) {
        throw new Error(`autoresearch jobs survived HMR unload: ${JSON.stringify(jobs.map(job => ({ id: job.id, status: job.status, detail: job.detail, finishedAt: job.finishedAt, result: harness.ctx.jobs.read(JobId(job.id), parent.agent.id).result })))}`)
      }
      expect(jobs).toEqual([expect.objectContaining({ kind: 'autoresearch', status: 'killed', finishedAt: expect.any(Number) })])
      const output = await execute(harness, 'job_output', { job_id: jobs[0]!.id }, parent.agent)
      expect(output.isError).toBe(false)
      expect(JSON.parse(stringProperty(output.value, 'text'))).toMatchObject({ status: 'cancelled' })
      expect(harness.ctx.agents.list().map(agent => agent.id)).toEqual([parent.agent.id])
    } finally {
      try { await parent.dispose() } finally { terminal.dispose(); await marker.dispose() }
    }
  }, 30_000)

  it('HMR reloads production autoresearch only after controller, child, evaluator, and job quiescence, then reapplies unique registrations', async () => {
    const harness = await composeHarness()
    active.push(harness)
    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd)
    holdModel()
    try {
      const started = await execute(harness, 'autoresearch', { ...request(cwd), max_experiments: 20 }, parent.agent)
      expect(started.isError).toBe(false)
      if (!started.value || typeof started.value !== 'object' || !('jobId' in started.value) || typeof started.value.jobId !== 'string') throw new Error(JSON.stringify(started.value))
      const jobId = started.value.jobId
      await waitUntil(() => calls.length > 0 && harness.ctx.agents.list().length > 1, 'autoresearch child did not become active before HMR')
      expect(harness.ctx.jobs.get(JobId(jobId), parent.agent.id)).toMatchObject({ status: 'running' })

      await harness.reloadAutoresearch()
      const settled = harness.ctx.jobs.get(JobId(jobId), parent.agent.id)
      expect(settled.status).toBe('killed')
      const output = await execute(harness, 'job_output', { job_id: jobId }, parent.agent)
      expect(output.isError).toBe(false)
      expect(JSON.parse(stringProperty(output.value, 'text'))).toMatchObject({ status: 'cancelled' })
      releaseModel()
      expect(harness.ctx.agents.list().map(agent => agent.id)).toEqual([parent.agent.id])
      expect(harness.ctx.tools.getAll().filter(tool => tool.name === 'autoresearch')).toHaveLength(1)
      expect((await assembledPrompt(harness.ctx)).match(/Use autoresearch only/g)).toHaveLength(1)
    } finally {
      releaseModel()
      await parent.dispose()
    }
  }, 30_000)

  it.skipIf(process.platform !== 'linux')('times out a real fallback evaluator after direct 0/null exit but before descendant quiescence', async () => {
    const marker = await exitingParentMarker()
    const harness = await composeHarness()
    active.push(harness)
    const cwd = await repository(harness.root)
    const observation = observeExitingEvaluators(harness.ctx, marker.path, true)
    const deadline = operationDeadline(30_000)
    const watchdog = controlWatchdog(137_123)
    const runtime = await harness.ctx.loader.resolve('include').subtree!.import(join(packageRoot, 'lib/evaluator.js')) as typeof EvaluatorModule
    const evaluation = { command: process.execPath, args: [exitedParentEvaluator, marker.path, 'always'] }
    let pids: ExitedParentMarker | undefined
    let persisted: Parameters<EvaluatorPersistence['persistAttemptOutcome']> | undefined
    let settled = false
    const pending = runtime.runEvaluator({
      subprocess: harness.ctx.subprocess, worktree: cwd,
      boundary: runtime.createEvaluatorBoundary(cwd, { evaluation, normalizedPolicySha256: 'a'.repeat(64) }),
      evaluation, metricName: 'score', metricDirection: 'minimize',
      timeoutMs: 137_123, terminationGraceMs: 30, maxStdoutBytes: 128, maxStderrBytes: 128,
      artifactWriterFactory: () => EvaluatorArtifactWriter.mint(StateLayout.open(join(harness.root, 'timeout-artifacts')), 'run', 'baseline', 'attempt'),
      persistence: {
        persistSpawnIntent() {}, persistSpawnObserved() {},
        persistAttemptOutcome(...facts) {
          expect(pids).toBeDefined()
          expect(processIsRunning(pids!.child)).toBe(false)
          persisted = facts
        },
      },
    })
    void pending.then(() => { settled = true }, () => { settled = true })
    try {
      pids = await deadline.wait(Promise.race([marker.ready, pending.then(result => { throw new Error(`evaluator settled before descendant readiness: ${JSON.stringify(result)}`) })]))
      const capture = observation.captures[0]!
      expect(await deadline.wait(capture.handle.done)).toEqual({ exitCode: 0, signal: null })
      await deadline.wait(capture.waiting)
      expect(processIsRunning(pids.child)).toBe(true)
      expect(settled).toBe(false)
      expect(persisted).toBeUndefined()
      expect(capture.mode).toBe('fallback')
      watchdog.fire()
      const result = await deadline.wait(pending)
      expect(result).toMatchObject({ kind: 'failed', code: 'timeout', exit: { exitCode: 0, signal: null, timedOut: true, cancelled: false, processTreeQuiescent: true } })
      expect(result.exit).not.toHaveProperty('providerPid')
      expect(persisted?.[0]).toMatchObject({ kind: 'failed', code: 'timeout', exit: result.exit })
      expect(processIsRunning(pids.child)).toBe(false)
    } finally {
      deadline.dispose()
      const cleanup = operationDeadline(20_000)
      try { await cleanup.wait(observation.drain()); await cleanup.wait(pending) }
      finally { cleanup.dispose(); watchdog.restore(); observation.restore(); await marker.dispose() }
    }
  }, 60_000)

  it.skipIf(process.platform !== 'linux').each(['job_kill', 'hmr'] as const)('awaits real exited-parent candidate tree cancellation through %s and preserves terminal recovery', async action => {
    const marker = await exitingParentMarker()
    const harness = await composeHarness({ autoresearchConfig: evaluatorConfig([exitedParentEvaluator, marker.path], 'minimize') })
    active.push(harness)
    const cwd = await repository(harness.root)
    const before = await callerSnapshot(cwd)
    const parent = await parentAgent(harness, cwd)
    const terminal = observeJobSettlement(harness.ctx, parent.agent.id)
    const observation = observeExitingEvaluators(harness.ctx, marker.path)
    const { DurableTracker: NativeTracker } = await harness.ctx.loader.resolve('include').subtree!.import(join(packageRoot, 'lib/tracker.js')) as { DurableTracker: typeof DurableTracker }
    const record = NativeTracker.prototype.recordAttemptOutcome
    let pids: ExitedParentMarker | undefined
    let persistedCancellation = false
    const persistence = vi.spyOn(NativeTracker.prototype, 'recordAttemptOutcome').mockImplementation(function (...args) {
      const checkpoint = args[1]
      if (checkpoint.result.kind === 'failed' && checkpoint.result.code === 'cancelled') {
        expect(pids).toBeDefined()
        expect(processIsRunning(pids!.child)).toBe(false)
        expect(checkpoint.facts).toMatchObject({ exitCode: 0, signal: null, cancelled: true, timedOut: false, processTreeQuiescent: true })
        persistedCancellation = true
      }
      return record.apply(this, args)
    })
    const deadline = operationDeadline(60_000)
    const operation = new AbortController()
    const args = { ...request(cwd), objective: 'release accepted candidate', timeout_ms: 60_000 }
    const execution = executeTool(harness.ctx, 'autoresearch', args, parent.agent, operation.signal)
    let stopping: Promise<unknown> | undefined
    try {
      const started = await deadline.wait(execution)
      expect(started.isError).toBe(false)
      const ready = started.value as { jobId: string; runId: string; tracker: string; worktree: string }
      expect(ready).toMatchObject({ kind: 'background', jobId: expect.any(String), runId: expect.any(String) })
      pids = await deadline.wait(Promise.race([marker.ready, terminal.settled.then(event => { throw new Error(`job settled before descendant readiness: ${JSON.stringify(event)}`) })]))
      expect(observation.captures).toHaveLength(2)
      const capture = observation.captures[1]!
      expect(await deadline.wait(capture.handle.done)).toEqual({ exitCode: 0, signal: null })
      await deadline.wait(capture.waiting)
      expect(processIsRunning(pids.child)).toBe(true)
      expect(pids.score).toBe(0)
      process.stdout.write(`exited-parent ${action}: normal provider selection=${capture.mode}, direct=0/null, descendant live\n`)
      const running = inspectCancelledRun(ready.tracker, ready.runId)
      const candidate = running.experiments.find(row => row.kind === 'candidate')!
      expect((await run('git', ['rev-parse', 'HEAD'], { cwd: ready.worktree })).stdout.trim()).toBe(candidate.candidate_commit)
      expect(candidate.candidate_commit).not.toBe(before.head)
      expect(running.attempts.filter(attempt => attempt.outcome_json !== null)).toHaveLength(1)
      if (action === 'job_kill') {
        stopping = execute(harness, 'job_kill', { job_id: ready.jobId }, parent.agent).then(result => { expect(result.isError).toBe(false) })
      } else stopping = harness.reloadAutoresearch()
      await deadline.wait(stopping)
      expect((await deadline.wait(terminal.settled)).job).toMatchObject({ id: ready.jobId, status: 'killed' })
      expect(processIsRunning(pids.child)).toBe(false)
      expect(persistedCancellation).toBe(true)
      const output = await deadline.wait(execute(harness, 'job_output', { job_id: ready.jobId }, parent.agent))
      expect(output.isError).toBe(false)
      const cancelled = JSON.parse(stringProperty(output.value, 'text'))
      expect(cancelled).toMatchObject({ runId: ready.runId, status: 'cancelled', quiescent: true, counts: { attempts: 2 }, best: { metric: 1, commit: before.head } })
      const durable = inspectCancelledRun(ready.tracker, ready.runId)
      expect(durable.run).toMatchObject({ state: 'cancelled', terminal_quiescent: 1, best_commit: before.head })
      expect(durable.lock.released_at).not.toBeNull()
      expect(durable.attempts).toHaveLength(2)
      expect(durable.attempts.every(attempt => attempt.process_tree_quiescent === 1)).toBe(true)
      const failed = durable.attempts.find(attempt => attempt.failure_code === 'cancelled')!
      expect(failed).toMatchObject({ exit_code: 0, signal: null, timed_out: 0, process_tree_quiescent: 1, provider_pid: null })
      expect(JSON.parse(String(failed.outcome_json))).toMatchObject({ kind: 'failed', code: 'cancelled' })
      expect((await run('git', ['rev-parse', 'HEAD'], { cwd: ready.worktree })).stdout.trim()).toBe(before.head)
      expect((await run('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: ready.worktree })).stdout).toBe('')
      expect((await run('git', ['rev-parse', `refs/autoresearch/runs/${ready.runId}/accepted`], { cwd })).stdout.trim()).toBe(before.head)
      const authority = new DatabaseSync(join(String(durable.run.git_common_dir), 'dsh-autoresearch-locks.sqlite'), { readOnly: true })
      try {
        expect(authority.prepare('SELECT * FROM active_locks WHERE run_id=?').all(ready.runId)).toEqual([])
        expect(authority.prepare('SELECT * FROM controller_claims WHERE run_id=?').all(ready.runId)).toEqual([])
      } finally { authority.close() }
      expect(harness.ctx.agents.list().map(agent => agent.id)).toEqual([parent.agent.id])
      expect(harness.ctx.jobs.list(parent.agent.id).every(job => !['running', 'stopping'].includes(job.status))).toBe(true)
      expect(harness.ctx.tools.getAll().filter(tool => tool.name === 'autoresearch')).toHaveLength(1)
      expect((await assembledPrompt(harness.ctx)).match(/Use autoresearch only/g)).toHaveLength(1)
      const { run_tag: _tag, evaluator_id: _evaluator, mode: _mode, ...stable } = args
      const resumed = await deadline.wait(execute(harness, 'autoresearch', { ...stable, resume_run_id: ready.runId, mode: 'foreground' }, parent.agent))
      expect(resumed.isError).toBe(false)
      expect(resumed.value).toMatchObject({ kind: 'foreground', run: cancelled })
      if (!resumed.value || typeof resumed.value !== 'object' || !('run' in resumed.value)) throw new Error('terminal resume did not return its canonical run')
      expect(resumed.value.run).toEqual(cancelled)
      const replay = inspectCancelledRun(ready.tracker, ready.runId)
      expect(replay.attempts).toEqual(durable.attempts)
      expect(replay.experiments).toEqual(durable.experiments)
      expect(observation.captures).toHaveLength(2)
      expect(await callerSnapshot(cwd)).toEqual(before)
    } finally {
      deadline.dispose()
      const cleanup = operationDeadline(20_000)
      try {
        await cleanup.wait(observation.drain())
        operation.abort()
        await cleanup.wait(parent.dispose())
        await cleanup.wait(Promise.all([execution, stopping]))
      } finally {
        cleanup.dispose()
        observation.restore()
        persistence.mockRestore()
        terminal.dispose()
        await marker.dispose()
      }
    }
  }, 90_000)
})

async function activationFailure(options: Parameters<typeof composeHarness>[0]): Promise<string> {
  let failure: unknown
  try {
    const harness = await composeHarness(options)
    await harness.dispose()
  } catch (error) { failure = error }
  if (failure === undefined) throw new Error('expected Loader activation to fail')
  return failure instanceof Error ? failure.message : String(failure)
}

describe('Loader activation failures', () => {
  it.each([
    ['tools', 'tools'],
    ['system-prompt', 'systemPrompt'],
    ['jobs', 'jobs'],
    ['subprocess', 'subprocess'],
    ['agent', 'agents'],
  ])('fails clearly when the shipped profile omits %s', async (entry, service) => {
    expect(await activationFailure({ omitEntry: entry })).toMatch(new RegExp(service, 'i'))
  }, 30_000)

  it('rejects reserved DSH_* Host evaluator environment during real Loader activation', async () => {
    const registration = evaluatorConfig([evaluator]).evaluatorRegistrations[0]!
    expect(await activationFailure({ autoresearchConfig: { evaluatorRegistrations: [{ ...registration, environment: { DSH_TOKEN: 'reserved' } }] } })).toMatch(/environment name DSH_TOKEN is reserved/)
  }, 30_000)

  it('rejects duplicate Host evaluator registrations during real Loader activation', async () => {
    const registration = { id: 'judge', command: 'node', args: ['score.mjs'], metricName: 'score', metricDirection: 'minimize', metricParserVersion: 'final-line-json-v1', evaluatorFiles: [] }
    expect(await activationFailure({ autoresearchConfig: { evaluatorRegistrations: [registration, registration] } })).toMatch(/duplicate evaluator registration id "judge"/)
  }, 30_000)

  it('defers missing Job control validation to owner-relative background registration', async () => {
    const harness = await composeHarness({ omitEntry: 'tool-jobs' })
    active.push(harness)
    const cwd = await repository(harness.root)
    const parent = await parentAgent(harness, cwd, 'no-job-controller')
    try {
      const result = await execute(harness, 'autoresearch', request(cwd), parent.agent)
      expect(result.isError).toBe(false)
      expect(result.value).toMatchObject({ kind: 'background-start-failed', jobId: 'unregistered', status: 'failed' })
      expect(stringProperty(result.value, 'reason')).toMatch(/controller|collect|stop/i)
      expect(harness.ctx.jobs.list(parent.agent.id)).toEqual([])
    } finally { await parent.dispose() }
  }, 30_000)
})
