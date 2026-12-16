import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Button, InlineNotification, ProgressBar } from '@carbon/react';
import { CheckmarkFilled, ErrorFilled, InProgress, Renew, WarningAlt } from '@carbon/icons-react';
import { DRAFT_HANDOVER_NOTICE, ERP_EXTERNAL_WAIT_COPY, ERP_SAVED_OUTCOME_NOTICE, MANUAL_STOP_COPY, type ErpStep, type TaskSnapshot, STAGE_DEFAULT_PAGE } from '@baox/contract';
import { useAppStore } from '../adapter/context';
import { navigate, taskHash } from '../router';
import { ActionBar } from '../shell/ActionBar';
import { ActionGroup } from '../shell/ActionGroup';
import { ConfirmDialog } from '../shell/Dialog';
import { PageHeader } from '../shell/PageHeader';
import { useAction } from '../shell/useAction';
import { DraftReview, UnverifiedDraftReview } from './DraftReview';
import { PAGE_COPY } from './page-copy';
import { ErpDetailActivity } from './ErpDetailActivity';

// The page renders the server's recorded ERP read state. Refresh reads that state only; it never dispatches another
// fill. Nothing here waits for the employee: the 本地执行器 signs in by itself and ends at 暂存 (ADR-0037).
// While a fill runs, 手动停止 (ADR-0046) lives in the sticky ActionBar guarded by ConfirmDialog.

const STATUS_LABEL: Readonly<Record<ErpStep['status'], string>> = {
  todo: '',
  running: '进行中',
  done: '完成',
  failed: '已中止',
};

const STATUS_ICON: Readonly<Record<ErpStep['status'], ComponentType | null>> = {
  todo: null,
  running: InProgress,
  done: CheckmarkFilled,
  failed: ErrorFilled,
};

// Stopped: aborted, or idle with the reason it stopped before writing.
function progressStatus(erp: TaskSnapshot['erp']): 'active' | 'finished' | 'error' {
  if (erp.status === 'aborted' || (erp.status === 'idle' && erp.abortReason)) return 'error';
  return erp.status === 'done' ? 'finished' : 'active';
}

export function ErpPage({ snapshot }: { snapshot: TaskSnapshot }) {
  const taskId = snapshot.task.taskId;
  const copy = PAGE_COPY.erp;
  const { erp, stage } = snapshot;
  const store = useAppStore();
  const { busy, error, errorLink, run, clearError } = useAction(taskId);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const canRefresh = erp.allowedActions.includes('refresh');
  const writing = erp.status !== 'idle' && erp.status !== 'done' && erp.status !== 'aborted';
  const allowCancel = writing && snapshot.allowedActions.includes('cancel_erp_job');
  const completedNotice = erp.outcome === 'drafted' ? DRAFT_HANDOVER_NOTICE : erp.outcome === 'saved' ? ERP_SAVED_OUTCOME_NOTICE : null;
  const stopConsequence = erp.attempted ? MANUAL_STOP_COPY.fillAfterAttemptConsequence : MANUAL_STOP_COPY.fillBeforeAttemptConsequence;

  // Follow the server-selected task stage after a terminal result. This component does not infer a result from steps.
  const previousStatus = useRef(erp.status);
  useEffect(() => {
    const was = previousStatus.current;
    previousStatus.current = erp.status;
    if (((was !== 'aborted' && erp.status === 'aborted') || (was === 'running' && erp.status === 'idle')) && stage !== 'erp') {
      navigate(taskHash(taskId, STAGE_DEFAULT_PAGE[stage]), true);
    }
  }, [erp.status, stage, taskId]);

  useEffect(() => {
    if (!allowCancel) {
      if (confirmOpen) setConfirmOpen(false);
      clearError();
    }
  }, [allowCancel, confirmOpen, clearError]);

  const openConfirm = () => {
    clearError();
    setConfirmOpen(true);
  };

  const closeConfirm = () => {
    if (busy) return;
    clearError();
    setConfirmOpen(false);
  };

  const confirmStop = async () => {
    const outcome = await run((adapter) => adapter.cancelErpJob(taskId));
    if (!outcome.ok) return;
    setConfirmOpen(false);
    if (outcome.snapshot.stage !== 'erp') navigate(taskHash(taskId, STAGE_DEFAULT_PAGE[outcome.snapshot.stage]), true);
  };

  return (
    <>
      <PageHeader
        title={copy.title}
        lead={copy.lead}
        actions={
          <>
            {canRefresh ? (
              <Button kind="secondary" renderIcon={Renew} onClick={() => void store.refreshTask(taskId)}>
                刷新状态
              </Button>
            ) : null}
            {snapshot.confirmation.status === 'confirmed' ? <Button kind="secondary" href={taskHash(taskId, 'print')}>去打印</Button> : null}
          </>
        }
      />

      {writing ? (
        <InlineNotification
          className="app-erp-writing"
          kind="warning"
          role="status"
          lowContrast
          hideCloseButton
          statusIconDescription="注意"
          title={erp.externalWait === 'none' ? '正在根据已记录的状态显示进度。' : ERP_EXTERNAL_WAIT_COPY[erp.externalWait]}
          subtitle="应用不会替你点保存或提交审批；刷新状态只会读取已经记录的进度。"
        />
      ) : null}

      {erp.rerunNotice ? (
        <InlineNotification data-testid="erp-rerun-notice" kind="info" role="status" lowContrast hideCloseButton statusIconDescription="说明" title={erp.rerunNotice} />
      ) : null}

      <ErpDetailActivity activity={erp.detailActivity} running={writing} />

      <section className="app-block" aria-label="填报进度">
        {erp.progress ? (
          // 去报销进度: the server's words and share of steps done; the page adds no estimate of its own. A run that
          // stopped keeps its bar where it stopped, marked as failed; a finished one is marked finished.
          <div className="app-erp-progress" data-testid="erp-progress">
            <div className="app-erp-progress-head" aria-hidden="true">
              <span data-testid="erp-progress-label">{erp.progress.label}</span>
              <span data-testid="erp-progress-percent">{erp.progress.percent}%</span>
            </div>
            <ProgressBar label={erp.progress.label} hideLabel value={erp.progress.percent} max={100} size="small" status={progressStatus(erp)} />
          </div>
        ) : null}
        {erp.steps.length === 0 ? (
          <p className="app-caption">还没有填报进度。</p>
        ) : (
          <ol className="app-steps">
            {erp.steps.map((item, index) => {
              const Icon = STATUS_ICON[item.status];
              return (
                <li key={item.key} className={`is-${item.status}`} aria-label={item.title}>
                  <span className="app-step-dot" aria-hidden="true">
                    {Icon ? <Icon /> : <span className="app-step-num">{index + 1}</span>}
                  </span>
                  <div>
                    <div className="step-title">{item.title}</div>
                    <div className="desc">{item.description}</div>
                  </div>
                  <span className="status">{STATUS_LABEL[item.status]}</span>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section className="app-block" aria-label="填报操作">
        {erp.status === 'idle' ? (
          <p className="app-caption">还没有开始。整单明细确认后，在确认页点「去报销」。</p>
        ) : erp.status === 'done' ? (
          <>
            {completedNotice ? (
              <InlineNotification
                kind="success"
                role="status"
                lowContrast
                hideCloseButton
                statusIconDescription="成功"
              >
                <span data-testid={erp.outcome === 'saved' ? 'saved-outcome' : 'handover-completed'}>{completedNotice}</span>
              </InlineNotification>
            ) : null}
            {erp.review ? <DraftReview review={erp.review} /> : null}
            <ActionGroup>
              <Button size="md" href={taskHash(taskId, 'done')}>
                查看完成结果
              </Button>
            </ActionGroup>
          </>
        ) : erp.status === 'aborted' ? (
          <>
            <InlineNotification kind="error" role="alert" lowContrast hideCloseButton statusIconDescription="错误" title={`写入报销系统已停止：${erp.abortReason ?? ''}`} />
            {erp.review ? <UnverifiedDraftReview review={erp.review} /> : null}
            {stage === 'reconcile' || stage === 'done' ? (
              <ActionGroup>
                <Button size="md" href={taskHash(taskId, stage)}>
                  {stage === 'reconcile' ? '进入对账' : '查看回读结果'}
                </Button>
              </ActionGroup>
            ) : null}
          </>
        ) : null}
      </section>

      {allowCancel ? (
        <ActionBar
          label={MANUAL_STOP_COPY.fillButton}
          consequenceProps={{ className: 'app-reconcile-consequence' }}
          consequence={
            <>
              <WarningAlt />
              <div>
                <p>
                  <strong>{stopConsequence}</strong>
                </p>
              </div>
            </>
          }
          actions={
            <Button kind={erp.attempted ? 'danger--tertiary' : 'secondary'} disabled={busy} onClick={openConfirm}>
              {MANUAL_STOP_COPY.fillButton}
            </Button>
          }
          error={confirmOpen ? null : error}
          errorLink={confirmOpen ? null : errorLink}
        />
      ) : null}

      {confirmOpen ? (
        <ConfirmDialog
          danger={erp.attempted}
          title={MANUAL_STOP_COPY.fillDialogTitle}
          confirmLabel={busy ? MANUAL_STOP_COPY.stoppingButton : MANUAL_STOP_COPY.fillButton}
          busy={busy}
          error={error}
          onConfirm={() => void confirmStop()}
          onCancel={closeConfirm}
        >
          <p>{stopConsequence}</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
