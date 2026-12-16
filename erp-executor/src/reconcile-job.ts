// The read-only 对账 (reconcile) job of the v1 in-process executor (ADR-0016): Chromium ready -> login probe ->
// one read of the open expense form -> `readback` (stage `reconcile`) -> `result` `read`. After 暂存 (`plan.draft`):
// the draft looked up by its ownership marker through WebAPI -> `draft_lookup` -> `result` `read`.
// It only evaluates: no click, key, scroll, navigation, upload or attempt. Origin: 50931a3:kernel/src/erpreconcile.mjs
// readReconciliation (collection half); the judgement is the server's (server/src/erp/reconcile.ts).
// The lazily rendered detail grid is not opened: opening it is a page side effect, and reconcile changes nothing.

import { MANUAL_STOP_CODE, MANUAL_STOP_COPY } from '@baox/contract';
import { ReconcilePlanSchema, type ExecutorChannel, type ResultEvent, type ResultStatus } from './protocol';
import { evalIn, withAbortSignal, type CdpSession } from './cdp';
import type { ChromiumPage } from './page';
import { NOT_SIGNED_IN_CODE, notSignedIn, type BrowserPort, type ExecutorPorts } from './job';
import { DEFAULT_PACE, throwIfAborted, type Pace } from './pace';
import { probeIdentity, sameOrigin } from './probe';
import { protocolReadings, readForm } from './reader';
import { lookupDraft } from './draft';

/** `signIn`: the headless path's, as for a fill (`ExecutorPorts`). Signing in writes nothing to any bill. */
export type ReconcilePorts = { browser: BrowserPort; channel: ExecutorChannel; pace?: Pace; probeWaitMs?: number; signIn?: ExecutorPorts['signIn']; signal?: AbortSignal };

export async function runReconcileJob(rawPlan: unknown, ports: ReconcilePorts): Promise<ResultEvent> {
  const plan = ReconcilePlanSchema.parse(rawPlan);
  const { browser, channel } = ports;
  const pace = ports.pace ?? DEFAULT_PACE;
  const signal = ports.signal;
  const attached = new Map<string, ChromiumPage & { session: CdpSession }>();
  let currentStep: 'chromium' | 'login' | 'readback' | null = null;

  const step = async (name: 'chromium' | 'login' | 'readback', status: 'running' | 'done' | 'failed') => {
    if (status !== 'failed') throwIfAborted(signal);
    currentStep = status === 'running' ? name : null;
    await channel.emit({ type: 'step', step: name, status });
  };
  const finish = async (status: ResultStatus, code: string | null, message: string | null, billNo: string | null = null) => {
    const manualStop = code === MANUAL_STOP_CODE || Boolean(signal?.aborted);
    if (currentStep && status !== 'read') {
      if (manualStop) await step(currentStep, 'failed').catch(() => {});
      else await step(currentStep, 'failed');
    }
    // Nothing was written, so there is no ERP error to capture: a failed reconcile is simply retried.
    const event: ResultEvent = { type: 'result', status, code, message, billNo, capture: null };
    if (manualStop) await channel.emit(event).catch(() => {});
    else await channel.emit(event);
    return event;
  };
  const attach = async (page: ChromiumPage) => {
    throwIfAborted(signal);
    const key = String(page.cdpTargetId ?? page.url);
    if (!attached.has(key)) {
      const bound = await browser.attach(page);
      attached.set(key, { ...bound, session: withAbortSignal(bound.session, signal) });
    }
    return attached.get(key)!;
  };

  try {
    await step('chromium', 'running');
    const pages = (await browser.listPages()).filter((page) => sameOrigin(page.url, plan.erpOrigin));
    await step('chromium', 'done');

    await step('login', 'running');
    const probeLogin = (tabs: ChromiumPage[]) => probeIdentity({
      origin: plan.erpOrigin, waitMs: ports.probeWaitMs ?? 30_000, pollMs: pace.pollMs, transport: 'chromium-cdp',
      listTabs: async () => tabs,
      evaluate: async (page, expression) => evalIn((await attach(page as ChromiumPage)).session, expression, { timeout: 10_000, ...(signal ? { signal } : {}) }),
      ...(signal ? { signal } : {}),
    });
    let probe = await probeLogin(pages);
    if (probe.status === 'not_logged_in' && probe.page && ports.signIn) {
      const signedIn = await ports.signIn((await attach(probe.page as ChromiumPage)).session);
      if (!signedIn.ok) return await finish('aborted', signedIn.code, signedIn.message);
      probe = await probeLogin((await browser.listPages()).filter((page) => sameOrigin(page.url, plan.erpOrigin)));
    }
    if (probe.status === 'no_tab') return await finish('aborted', 'erp_no_tab', '报销专用浏览器里没有报销系统页面。请重试；若仍失败，请重新启动本地执行器。');
    if (probe.status === 'not_logged_in') return await finish('aborted', NOT_SIGNED_IN_CODE, notSignedIn(probe.hint));
    if (probe.status !== 'matched' || !probe.page) return await finish('aborted', `erp_login_${probe.status}`, probe.hint ?? null);
    const { session } = await attach(probe.page as ChromiumPage);
    await step('login', 'done');

    await step('readback', 'running');
    // After 暂存 the bill is looked up by its marker; the form the fill left went with its browser.
    if (plan.draft) {
      await channel.emit(await lookupDraft(session, plan.draft));
      await step('readback', 'done');
      return await finish('read', null, null);
    }
    const form = await readForm(session);
    const readings = protocolReadings(form);
    // Which form was read: the server compares the form-instance UUID and the CDP target with the fill's attempt.
    const target = { formInstanceId: form.formInstanceId, targetId: probe.page.cdpTargetId === undefined ? null : String(probe.page.cdpTargetId) };
    await channel.emit({ type: 'readback', stage: 'reconcile', readings, form: target });
    await step('readback', 'done');
    return await finish('read', null, null, readings.billNo.value);
  } catch (error: any) {
    if (signal?.aborted || error?.code === MANUAL_STOP_CODE) {
      return await finish('aborted', MANUAL_STOP_CODE, MANUAL_STOP_COPY.reconcileStoppedNotice);
    }
    return await finish('aborted', error?.code ?? 'executor_error', error?.message ?? String(error));
  } finally {
    for (const page of attached.values()) { try { page.session.close(); } catch { /* already closed */ } }
  }
}
