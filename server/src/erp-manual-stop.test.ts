import { ERP_ACTION_ERRORS, EXECUTOR_VERSION, MANUAL_STOP_CODE, MANUAL_STOP_COPY, PAIRING_PATH, PairingTokenSchema, PairingViewSchema, TaskListSchema, TaskSnapshotSchema } from '@baox/contract';
import type { ExecutorEvent, FillPlan, ResultEvent } from '@baox/erp-executor/protocol';
import { EXECUTOR_METHODS, JOB_REFUSALS, RECONNECT_WINDOW_MS } from '@baox/erp-executor/wire';
import { COMPATIBILITY, ERP_ORIGIN } from '@baox/erp-executor/testing/scenario';
import { afterEach, describe, expect, it } from 'vitest';
import { MANUAL_STOP_WAIT_MS, type FillExecutor } from './erp/fill-jobs';
import { fakeLocalExecutor } from './erp/testing/fake-local-executor';
import { TEST_ERP_ACCOUNT, uncertainSave } from './erp/testing/fake-executor';
import { BACKSTOP_MS } from './test/deadlines';
import { scenario, scenarioServer, type ScenarioServer } from './test/scenario';
import { manualTimers } from './test/timers';

const attemptStarted = (plan: FillPlan, action: 'import' | 'fill' | 'save' = 'import'): Extract<ExecutorEvent, { type: 'attempt_started' }> => ({
  type: 'attempt_started',
  attemptId: `${plan.jobId}.${action}`,
  action,
  preconditions: { targetId: 'erp-page-1', url: `${plan.erpOrigin}/k3cloud/html5/index.aspx`, formInstanceId: 'form-1', formMode: 'new', billNo: null, receiptRowCount: 0, detailRowCount: 1 },
  expectedPostconditions: action === 'save' ? { formMode: 'modify', billNo: null, draftMark: plan.draft.mark, detailRowCount: 1 } : {},
  compatibility: plan.compatibility,
  erpAccount: TEST_ERP_ACCOUNT,
});

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + BACKSTOP_MS;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('manual stop (ADR-0046)', () => {
  let server: ScenarioServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('refuses cancel-erp-job when no ERP job is running', async () => {
    server = await scenarioServer({ erpConfig: { origin: ERP_ORIGIN, compatibility: COMPATIBILITY } });
    const scene = await scenario(server).at('actions');
    const response = await scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'erp_not_running', message: ERP_ACTION_ERRORS.notRunning } });
  });

  it('stops a running fill before any ERP 动作尝试: returns to 整单明细确认, releases lease, and unlocks void_task', async () => {
    let enteredLogin = false;
    const stuckAtLogin: FillExecutor = async (_plan, channel, { signal }) => {
      await channel.emit({ type: 'step', step: 'chromium', status: 'running' });
      await channel.emit({ type: 'step', step: 'chromium', status: 'done' });
      await channel.emit({ type: 'step', step: 'login', status: 'running' });
      enteredLogin = true;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      await channel.emit({ type: 'step', step: 'login', status: 'failed' });
      const result: ResultEvent = { type: 'result', status: 'aborted', code: MANUAL_STOP_CODE, message: MANUAL_STOP_COPY.fillStoppedReason, billNo: null, capture: null };
      await channel.emit(result);
      return result;
    };

    server = await scenarioServer({ erpConfig: { origin: ERP_ORIGIN, compatibility: COMPATIBILITY }, erpExecutor: stuckAtLogin });
    const scene = await scenario(server).at('actions');
    const started = await scene.accept('start-erp-write');
    expect(started.stage).toBe('erp');
    expect(started.erp.attempted).toBe(false);
    expect(started.allowedActions).toEqual(['cancel_erp_job']);

    await waitUntil(() => enteredLogin, 'fill reached login');

    const response = await scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    expect(response.status).toBe(200);
    const stopped = TaskSnapshotSchema.parse(await response.json());
    expect(stopped).toMatchObject({
      stage: 'actions',
      step: { kind: 'choose_action' },
      erp: { status: 'idle', attempted: false, abortReason: MANUAL_STOP_COPY.fillStoppedBeforeAttemptReason },
      reconcile: { status: 'none', running: false },
    });
    expect(stopped.allowedActions).toContain('start_erp_write');
    expect(stopped.allowedActions).toContain('void_task');
    expect(TaskListSchema.parse(await (await scene.client.request('/api/tasks')).json()).tasks[0]).toMatchObject({ abandonable: true, erpTouched: false });
  });

  it('stops a running fill after an ERP 动作尝试: preserves 对账 invariant and never triggers 自动重新去报销', async () => {
    let imported = false;
    let fillStarts = 0;
    const stuckAfterImport: FillExecutor = async (plan, channel, { signal }) => {
      fillStarts += 1;
      await channel.emit({ type: 'step', step: 'import', status: 'running' });
      await channel.emit(attemptStarted(plan, 'import'));
      imported = true;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      const result: ResultEvent = { type: 'result', status: 'aborted', code: MANUAL_STOP_CODE, message: MANUAL_STOP_COPY.fillStoppedReason, billNo: null, capture: null };
      await channel.emit(result);
      return result;
    };

    server = await scenarioServer({ erpConfig: { origin: ERP_ORIGIN, compatibility: COMPATIBILITY }, erpExecutor: stuckAfterImport, autoRerun: true });
    const scene = await scenario(server).at('actions');
    await scene.accept('start-erp-write');
    await waitUntil(() => imported, 'attempt_started persisted');

    const running = await scene.snapshot();
    expect(running.erp).toMatchObject({ status: 'running', attempted: true });
    expect(running.allowedActions).toEqual(['cancel_erp_job']);

    const response = await scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    expect(response.status).toBe(200);
    const stopped = TaskSnapshotSchema.parse(await response.json());
    expect(stopped).toMatchObject({
      stage: 'reconcile',
      step: { kind: 'reconcile' },
      erp: { status: 'aborted', attempted: true },
      reconcile: { status: 'pending', running: false, allowedActions: ['wait', 'hand_off'] },
    });
    expect(stopped.allowedActions).toContain('reconcile');
    expect(stopped.allowedActions).toContain('hand_off');
    expect(stopped.allowedActions).toContain('void_task');
    // Manual stop must NEVER trigger 自动重新去报销 (ADR-0034, ADR-0046).
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fillStarts).toBe(1);
  });

  it('honors a concurrent verified drafted result if it lands before cancel settles', async () => {
    let enteredSave = false;
    const draftingRace: FillExecutor = async (plan, channel, { signal }) => {
      await channel.emit(attemptStarted(plan, 'save'));
      enteredSave = true;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      // Concurrent verified drafted lands right as cancel arrives during the grace window.
      const result: ResultEvent = { type: 'result', status: 'drafted', code: null, message: null, billNo: null, capture: null, draftId: '119999' };
      await channel.emit(result);
      return result;
    };

    server = await scenarioServer({ erpConfig: { origin: ERP_ORIGIN, compatibility: COMPATIBILITY }, erpExecutor: draftingRace });
    const scene = await scenario(server).at('actions');
    await scene.accept('start-erp-write');
    await waitUntil(() => enteredSave, 'save attempt persisted');

    const response = await scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    expect(response.status).toBe(200);
    const settled = TaskSnapshotSchema.parse(await response.json());
    expect(settled).toMatchObject({
      stage: 'done',
      erp: { status: 'done', outcome: 'drafted', review: { draftId: '119999' } },
    });
  });

  it('stops a running reconcile job, preserves reconcile page & prior actions, and clears running flag', async () => {
    let reconcileStarted = false;
    server = await scenarioServer({
      erpConfig: { origin: ERP_ORIGIN, compatibility: COMPATIBILITY },
      reconcileExecutor: async (_plan, channel, options) => {
        await channel.emit({ type: 'step', step: 'login', status: 'running' });
        reconcileStarted = true;
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) return resolve();
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        const result: ResultEvent = { type: 'result', status: 'aborted', code: MANUAL_STOP_CODE, message: MANUAL_STOP_COPY.reconcileStoppedNotice, billNo: null, capture: null };
        await channel.emit(result);
        return result;
      },
    });
    const scene = await scenario(server).at('actions', { erp: uncertainSave });
    await scene.accept('start-erp-write');
    await scene.settled();

    const startedReconcile = await scene.accept('reconcile');
    expect(startedReconcile.reconcile.running).toBe(true);
    expect(startedReconcile.allowedActions).toEqual(['cancel_erp_job']);
    await waitUntil(() => reconcileStarted, 'reconcile started');

    const response = await scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    expect(response.status).toBe(200);
    const stopped = TaskSnapshotSchema.parse(await response.json());
    expect(stopped).toMatchObject({
      stage: 'reconcile',
      step: { kind: 'reconcile' },
      reconcile: { status: 'pending', running: false, banner: MANUAL_STOP_COPY.reconcileStoppedNotice, allowedActions: ['wait', 'hand_off'] },
    });
    expect(stopped.allowedActions).toContain('reconcile');
    expect(stopped.allowedActions).toContain('hand_off');
    expect(stopped.allowedActions).toContain('void_task');
  });

  it('over remote channel: sends erp.cancel online, concludes immediately when offline, and forces conclusion after 5s timeout', async () => {
    const timers = manualTimers();
    server = await scenarioServer({ erpExecutor: 'paired', erpConfig: { origin: ERP_ORIGIN, compatibility: COMPATIBILITY }, schedule: timers.schedule, autoRerun: false });
    const alice = await server.signIn('alice');
    const issued = PairingViewSchema.parse(await (await alice.post('/api/pairing/code', {})).json());
    const redeemed = await server.app.request(PAIRING_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: issued.code, browser: 'baox 本地执行器（darwin）', version: EXECUTOR_VERSION }),
    });
    await server.authoriseErpCredentials(alice.account.accountId);
    const token = PairingTokenSchema.parse(await redeemed.json()).token;

    // 1. Offline inside ADR-0020 2-minute reconnect window -> immediate server conclusion without waiting 2 minutes.
    let fillPlan!: FillPlan;
    const offlineExec = fakeLocalExecutor(server.app.executorHub, token, {
      fill: async (plan, channel) => {
        fillPlan = plan;
        await channel.emit({ type: 'step', step: 'login', status: 'running' });
        return new Promise<ResultEvent>(() => {});
      },
    });
    await offlineExec.connect();
    const scene = await scenario(server, alice).at('actions');
    await scene.accept('start-erp-write');
    await waitUntil(() => Boolean(fillPlan), 'remote fill started');

    offlineExec.disconnect();
    await waitUntil(() => timers.pending(RECONNECT_WINDOW_MS) > 0, 'reconnect window armed');

    const offlineCancelRes = await scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    expect(offlineCancelRes.status).toBe(200);
    const offlineStopped = TaskSnapshotSchema.parse(await offlineCancelRes.json());
    expect(offlineStopped).toMatchObject({ stage: 'actions', erp: { status: 'idle', abortReason: MANUAL_STOP_COPY.fillStoppedBeforeAttemptReason } });

    // A reconnected executor trying to emit attempt_started for the ended job is rejected with unknown_job.
    const lateExec = fakeLocalExecutor(server.app.executorHub, token, {
      fill: async (plan, channel) => {
        fillPlan = plan;
        await channel.emit({ type: 'step', step: 'login', status: 'running' });
        // Ignore erp.cancel completely (never even reply to erp.cancel) to verify the 5s timer is armed BEFORE waiting for a reply!
        return new Promise<ResultEvent>(() => {});
      },
      cancel: () => new Promise(() => {}),
    });
    await lateExec.connect();
    await expect(lateExec.request(EXECUTOR_METHODS.event, { jobId: fillPlan.jobId, event: attemptStarted(fillPlan, 'import') })).rejects.toMatchObject({ code: JOB_REFUSALS.unknownJob });

    // 2. Unresponsive executor receives erp.cancel and is forcibly concluded after MANUAL_STOP_WAIT_MS (5s).
    await scene.accept('start-erp-write');
    await waitUntil(() => lateExec.asked().some((req) => req.method === EXECUTOR_METHODS.fill), 'second remote fill started');
    const cancelPending = scene.client.post(`/api/tasks/${scene.task.taskId}/actions/cancel-erp-job`, {});
    await waitUntil(() => lateExec.asked().some((req) => req.method === EXECUTOR_METHODS.cancel) && timers.pending(MANUAL_STOP_WAIT_MS) > 0, 'erp.cancel sent and 5s timer armed');
    timers.elapse(MANUAL_STOP_WAIT_MS);
    const forcedRes = await cancelPending;
    expect(forcedRes.status).toBe(200);
    const forcedStopped = TaskSnapshotSchema.parse(await forcedRes.json());
    expect(forcedStopped).toMatchObject({ stage: 'actions', erp: { status: 'idle', abortReason: MANUAL_STOP_COPY.fillStoppedBeforeAttemptReason } });
  });
});
