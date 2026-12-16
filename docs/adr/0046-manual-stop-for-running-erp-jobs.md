# Manual stop for running ERP fill and reconcile jobs

**Status: accepted (2026-12-16).** Amends [ADR-0020](0020-reconnection-restores-the-channel-not-the-page.md), [ADR-0030](0030-any-task-can-be-voided.md), [ADR-0033](0033-headless-executor-with-hosted-erp-credentials.md), [ADR-0034](0034-automatic-re-run-before-the-draft-is-saved.md), and [ADR-0037](0037-local-executor-is-the-only-way-to-reimburse.md).

After [ADR-0037](0037-local-executor-is-the-only-way-to-reimburse.md) removed the browser extension and its `waiting_login` pause state along with `cancel-erp-write`, a running 本地执行器 fill or reconcile job had no user-initiated cancellation path. Because each application account may hold at most one open 报销任务 and [ADR-0030](0030-any-task-can-be-voided.md) blocks 任务作废 while an ERP job is running, a slow or stuck step (such as ERP sign-in) could trap an employee for up to 15 minutes (`fill` idle timeout) or 5 minutes (`reconcile` deadline) with no UI escape hatch.

## Decision

- **Cover both running ERP job types across all steps.** Both 去报销 (`fill`, across all 8 steps including step 8 暂存到报销系统) and ERP 对账 (`reconcile`) support 手动停止 using the same cancellation mechanism. Safety around ERP side effects is enforced by durable ERP 动作尝试 records and post-stop reconciliation, never by disabling the stop control during later steps.
- **Stop the execution, not the task.** 手动停止 aborts only the current background ERP job, releases ERP 自动化控制权, and leaves the 报销任务 open (distinct from 任务作废 and 转人工). A manual stop must never trigger 自动重新去报销 ([ADR-0034](0034-automatic-re-run-before-the-draft-is-saved.md)).
- **Preserve the single post-attempt reconciliation invariant and honor terminal races.**
  - Stopping a `fill` job before any ERP 动作尝试 (steps 1–4 and step 5 invoice upload before clicking 「发票导入单据」) ends the job as `aborted` and returns the task to `整单明细确认` (`actions`), navigating back with a clear manual-stop notice.
  - Stopping a `fill` job after any ERP 动作尝试 (`import`, `fill`, or `save`) preserves the invariant in [GLOSSARY.md](../../GLOSSARY.md): it transitions to ERP 写入结果未知 (`unknown`) and navigates to 对账 (`reconcile`), recording manual stop as the abort reason. Once stopped, the employee may run 对账, 重新去报销 (if unsaved), 转人工, or 任务作废.
  - Stopping a `reconcile` job (read-only) leaves the task on 对账, preserves prior reconcile evidence and breakpoint state, and re-enables the allowed disposal actions.
  - If the job concurrently reaches verified `drafted` (or `saved`) before cancellation settles, the real terminal outcome wins and is never overwritten as aborted.
- **Bidirectional cancellation with bounded server-side forced conclusion.**
  - Add a WebSocket RPC `erp.cancel` from server to 本地执行器 and plumb `AbortSignal` through `erp-executor` / `local-executor` so long waits (such as sign-in polling or page loads) abort immediately.
  - On cancellation teardown, 本地执行器 caps best-effort ERP sign-out to **3 seconds** (skipping immediately on timeout or error) before closing its dedicated Chromium (with the existing 5-second `SIGKILL` fallback) and releasing `busy`. Immediate follow-up requests reuse the existing `closing` wait so stopping and clicking 「去报销」 right away queues cleanly instead of failing with `local_executor_busy`.
  - The server waits up to **5 seconds** for executor acknowledgement/result after sending `erp.cancel`. If the executor is already offline (overriding the 2-minute reconnect window of [ADR-0020](0020-reconnection-restores-the-channel-not-the-page.md)) or does not respond within 5 seconds, the server concludes the job immediately and releases the account `ErpLease`.
  - **Why server-side forced conclusion is safe:** every mutating ERP step (`import`, `fill`, `save`) must persist `attempt_started` on the server and wait for ack before clicking ERP. Once the server concludes the job, a disconnected or slow executor cannot begin any new ERP mutation (its `attempt_started` is rejected with `unknown_job` and stops the job link); if an `attempt_started` was already acked beforehand, the server already holds the `erp_attempt` row and routes the task to 对账.
- **UI contract (following `web/DESIGN.md`).**
  - Place `停止填报` (on `ErpPage`) and `停止对账` (on `ReconcilePage`, accompanied by a running status banner and `刷新状态` in the header) in the standard sticky bottom `ActionBar` with state-accurate consequence copy, keeping the stop control away from top-header refresh/print buttons.
  - Always guard clicks with `ConfirmDialog`: standard confirmation before any ERP 动作尝试 and during read-only 对账; `ConfirmDialog danger` once an ERP 动作尝试 has started (driven purely by server snapshot state, never inferred by the page).
  - Keep stop controls exclusively on `ErpPage` and `ReconcilePage`; update the disabled-void tooltip on the task list to guide users to stop the running job on the task page first.

## Considered Options

- **Disable stop after step 5 (`import`) or step 8 (`save`).** Leaves employees trapped whenever ERP hangs during invoice import, row fill, or draft save, even though existing `erp_attempt` + 对账 already handles mid-mutation interruption safely.
- **Skip 对账 and return directly to `整单明细确认` when manually stopping during `import` / `fill` (before `save`).** Introduces a race at the `fill` → `save` boundary and breaks the single domain invariant that any interruption after an ERP 动作尝试 enters ERP 写入结果未知.
- **Cancel only on the server without `erp.cancel`, or wait indefinitely for executor confirmation.** Server-only cancel leaves Chromium running locally and holds `local_executor_busy`; waiting indefinitely traps users whenever the local executor is offline or wedged.
- **Place the stop button in `PageHeader` or stop without `ConfirmDialog`.** Conflicts with `web/DESIGN.md`'s sticky `ActionBar` pattern, increases misclick risk next to `刷新状态`, and hides whether the task remains open or enters 对账.

## Consequences

- `contract`, `channel`, `erp-executor`, `local-executor`, `server`, and `web` will add `erp.cancel`, a cancel HTTP action, and server-snapshot flags distinguishing running reconcile and whether an ERP 动作尝试 has started.
- Tightening sign-in timeouts and emitting finer-grained login sub-step activity remain deliberately out of scope for this decision and are tracked separately.
