import type { SummaryPrintInformation } from './summary';
import type { ActionError, AssignProjectLinesInput, CreateTaskInput, PlacementSlot, ProjectAssignmentInput } from './actions';
import type { AccountList, AccountListOutcome, AccountUpdateInput, AuthOutcome, ChangePasswordInput, CredentialsInput, Session } from './auth';
import type { ErpCredentialsOutcome, ErpCredentialsView, SaveErpCredentialsInput } from './erp-credentials';
import type { ErpBrowserSettings, ErpBrowserSettingsOutcome, SaveErpBrowserSettingsInput } from './erp-browser-settings';
import type { PairingView, PairingChangeOutcome } from './channel';
import type { CreatePairingCodeInput } from './local-executor';
import type { LegacyImport, LegacyImportOutcome } from './legacy-import';
import type { ProjectBook, ProjectBookEditInput, ProjectBookIntakeInput, ProjectBookLifecycleInput, ProjectBookResult, PublicProjectConversionInput } from './project-book';
import type { Corners, PendingAnswer, TaskSnapshot } from './snapshot';
import type { TaskList } from './task-list';
import type { ProjectImportCommit, ProjectImportWorkbook, ProjectImportResult } from './project-import';

export type ProjectImportOutcome<T> = { ok: true; value: T } | { ok: false; error: ActionError };

// 任务之外、返回整份任务列表的动作（作废任务、完全重置）的结果：成功返回新任务列表；失败时 taskList 是服务端附带的最新列表（可能为 null）。
export type TaskListOutcome =
  | { ok: true; taskList: TaskList }
  | { ok: false; error: ActionError; taskList: TaskList | null };

// 个人项目簿维护动作的结果：服务端处理了请求就是 ok（结果状态可能是 rejected 等没做成的，原因在 result.note）；
// 请求本身失败（服务没响应、格式不符）才是 !ok，book 是服务端附带的最新项目簿（可能为 null）。
export type ProjectBookOutcome =
  | { ok: true; result: ProjectBookResult }
  | { ok: false; error: ActionError; book: ProjectBook | null };

// 适配器接口：前端与服务端交互的唯一缝。四类接口：任务列表、任务快照、动作端点、事件流。
// mock 适配器在浏览器内实现同一接口；HTTP 适配器按契约调用本地应用服务。

export type ActionOutcome =
  | { ok: true; snapshot: TaskSnapshot }
  | { ok: false; error: ActionError; snapshot: TaskSnapshot | null };

export type ConnectionState = 'connected' | 'disconnected';

// 接口四：SSE 事件流。服务端每次状态变化推送整份新快照；连接状态变化用于全页横幅与自动重连。
export type AdapterEvent =
  | { type: 'snapshot'; snapshot: TaskSnapshot }
  | { type: 'connection'; state: ConnectionState };

export type Unsubscribe = () => void;

// 连接类失败：本地服务没有响应（请求根本没送达）。适配器读任务列表遇到它时抛出这个错误，
// 仓库据此显示与事件流断开相同的全页横幅，并按退避自动重试；其余错误照常显示为加载失败。
export class ServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceUnavailableError';
  }
}

export function isServiceUnavailable(error: unknown): boolean {
  return error instanceof Error && error.name === 'ServiceUnavailableError';
}

// 登录失效：除账号接口外的请求没带有效会话（HTTP 401）。适配器读数据遇到它时抛出这个错误，仓库据此重读会话，页面回到登录。
export class UnauthenticatedError extends Error {
  constructor(message = '请先登录。') {
    super(message);
    this.name = 'UnauthenticatedError';
  }
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof Error && error.name === 'UnauthenticatedError';
}

export interface AppAdapter {
  // App accounts (应用账号, ADR-0018): the first account is an authorized administrator. Later registration
  // submits a pending application and returns a signed-out session; administrator approval is required for login.
  getSession(): Promise<Session>;
  setupAdmin(input: CredentialsInput): Promise<AuthOutcome>;
  register(input: CredentialsInput): Promise<AuthOutcome>;
  login(input: CredentialsInput): Promise<AuthOutcome>;
  logout(): Promise<AuthOutcome>;
  listTasks(): Promise<TaskList>;
  // 作废任务：服务端判定能否作废（已开始写入报销系统的不能），成功返回不再含这个任务的任务列表。
  abandonTask(taskId: string): Promise<TaskListOutcome>;
  // 完全重置：清空当前账号自己的数据（任务、项目簿、常驻城市），返回重置后的任务列表；别的账号与登录状态不变。
  resetAll(): Promise<TaskListOutcome>;
  // Personal project books (个人项目簿) are outside tasks and scoped to an app account. Members enter a number and
  // name explicitly; affected task options update through the event stream.
  getProjectBook(): Promise<ProjectBook>;
  previewProjectImport(scope: 'personal' | 'public', file: File, sheet?: string): Promise<ProjectImportOutcome<ProjectImportWorkbook>>;
  commitProjectImport(scope: 'personal' | 'public', input: ProjectImportCommit): Promise<ProjectImportOutcome<ProjectImportResult>>;
  intakeProject(input: ProjectBookIntakeInput): Promise<ProjectBookOutcome>;
  editProject(input: ProjectBookEditInput): Promise<ProjectBookOutcome>;
  deactivateProject(input: ProjectBookLifecycleInput): Promise<ProjectBookOutcome>;
  restoreProject(input: ProjectBookLifecycleInput): Promise<ProjectBookOutcome>;
  deleteProject(input: ProjectBookLifecycleInput): Promise<ProjectBookOutcome>;
  // 改密码（#194）：用临时密码登录后必须先改；成功返回新会话（signed_in）。
  changePassword(input: ChangePasswordInput): Promise<AuthOutcome>;
  // 管理员的账号管理：列出账号；设为管理员 / 取消管理员、停用 / 启用、设置临时密码，一次一项，成功返回新的账号列表。
  // 取消或停用最后一位在用的管理员会被拒绝（last_admin）。非管理员一律 403 forbidden。
  listAccounts(): Promise<AccountList>;
  updateAccount(accountId: string, change: AccountUpdateInput): Promise<AccountListOutcome>;
  // The public project book (公共项目簿) is readable by every account; only administrators may maintain it. Its
  // result shape matches a personal project book.
  getPublicProjectBook(): Promise<ProjectBook>;
  intakePublicProject(input: ProjectBookIntakeInput): Promise<ProjectBookOutcome>;
  editPublicProject(input: ProjectBookEditInput): Promise<ProjectBookOutcome>;
  confirmPublicProjectConversion(input: PublicProjectConversionInput): Promise<ProjectBookOutcome>;
  deactivatePublicProject(input: ProjectBookLifecycleInput): Promise<ProjectBookOutcome>;
  restorePublicProject(input: ProjectBookLifecycleInput): Promise<ProjectBookOutcome>;
  deletePublicProject(input: ProjectBookLifecycleInput): Promise<ProjectBookOutcome>;
  // 旧数据导入（ADR-0018，只在创建第一个管理员时跑一次）：读这个账号看到的导入结果；旧数据损坏时报告里有逐个文件的原因，
  // 由这个账号修好后重试，或明确跳过。跳过之后导入就此结束。
  getLegacyImport(): Promise<LegacyImport>;
  retryLegacyImport(): Promise<LegacyImportOutcome>;
  skipLegacyImport(): Promise<LegacyImportOutcome>;
  // 配对 (pairing, ADR-0019): read this account's pairing; issue a 配对码 (pairing code), which voids
  // the old pairing; revoke the pairing. Pairing and login are independent: revoking signs nobody out, and signing out
  // revokes nothing.
  getPairing(): Promise<PairingView>;
  // `system`: the one-command install's choice of Mac or Windows, stored with the code (`/install/<配对码>`).
  createPairingCode(input?: CreatePairingCodeInput): Promise<PairingChangeOutcome>;
  revokePairing(): Promise<PairingChangeOutcome>;
  // ERP 凭据 (ADR-0033): read the view (never the password); save, which runs a 试登录 through the paired baox 本地执行器;
  // run the 试登录 again; clear, which deletes them.
  getErpCredentials(): Promise<ErpCredentialsView>;
  getErpBrowserSettings(): Promise<ErpBrowserSettings>;
  saveErpBrowserSettings(input: SaveErpBrowserSettingsInput): Promise<ErpBrowserSettingsOutcome>;
  saveErpCredentials(input: SaveErpCredentialsInput): Promise<ErpCredentialsOutcome>;
  testErpCredentials(): Promise<ErpCredentialsOutcome>;
  clearErpCredentials(): Promise<ErpCredentialsOutcome>;
  getSnapshot(taskId: string): Promise<TaskSnapshot>;
  subscribe(taskId: string, onEvent: (event: AdapterEvent) => void): Unsubscribe;

  createTask(input: CreateTaskInput): Promise<ActionOutcome>;
  uploadBatch(taskId: string, files: readonly File[], onProgress?: (progress: UploadTransferProgress) => void): Promise<ActionOutcome>;
  startInventory(taskId: string, stepToken: string): Promise<ActionOutcome>;
  answerPendingItem(taskId: string, itemId: string, answer: PendingAnswer, stepToken: string): Promise<ActionOutcome>;
  confirmReview(taskId: string, digest: string, stepToken: string, acceptDeadlineWarnings?: boolean): Promise<ActionOutcome>;
  // 确认后追加材料：先经页面二次确认，再请服务端使整单明细确认失效并回到上传阶段。
  reopenUpload(taskId: string, stepToken: string): Promise<ActionOutcome>;
  // 在住宿发票的支付截图待确认项里上传（ADR-0032）：这些截图作为新的上传批次、归到这张发票，并立即重新盘点；带 stepToken。
  // 整单明细确认后或已开始写入报销系统后被拒绝（screenshot_locked / erp_started）。
  addPaymentScreenshots(taskId: string, voucherMaterialId: string, files: readonly File[], stepToken: string): Promise<ActionOutcome>;
  supplementDiningEvidence(taskId: string, input: { pendingItemId: string; files: readonly File[] }, stepToken: string): Promise<ActionOutcome>;
  // #331 存在 payment_screenshot 表里的旧截图组：只能删、只能点「已传齐」，不带 stepToken。
  removePaymentScreenshot(taskId: string, screenshotId: string): Promise<ActionOutcome>;
  // 「已传齐」：这张住宿发票的支付截图组已传完整，缺支付截图的待确认项随之处理完毕。组里至少要有一张。
  completePaymentScreenshots(taskId: string, voucherMaterialId: string): Promise<ActionOutcome>;
  resolveReimbursementSummary(taskId: string, input: import('./summary').SummaryResolution): Promise<ActionOutcome>;
  generateReimbursementSummary(taskId: string, printInformation?: SummaryPrintInformation): Promise<ActionOutcome>;
  generatePrintSheet(taskId: string): Promise<ActionOutcome>;
  rotatePlacement(taskId: string, pageId: string, slot: PlacementSlot, rotate: boolean): Promise<ActionOutcome>;
  cropPlacement(taskId: string, pageId: string, slot: PlacementSlot, corners: Corners): Promise<ActionOutcome>;
  // 「归入」：只改本次正在编辑的归属（projectAssignment.working），服务端随之给出「本次已归入」的条数与金额；不是提交。
  assignProjectLines(taskId: string, input: AssignProjectLinesInput, stepToken: string): Promise<ActionOutcome>;
  submitProjectAssignment(taskId: string, input: ProjectAssignmentInput, stepToken: string): Promise<ActionOutcome>;
  // 材料包有缺项（step resolve_preparation）时排除相关材料；服务端随后重新准备材料包。
  restoreMaterial(taskId: string, materialId: string, stepToken: string): Promise<ActionOutcome>;
  excludeMaterial(taskId: string, materialId: string, stepToken: string): Promise<ActionOutcome>;
  // Per-material 「用 AI 重新识别」 (ADR-0044 / #484): bypasses L2 cache for one material and refreshes the task snapshot.
  reparseMaterial(taskId: string, materialId: string, stepToken: string): Promise<ActionOutcome>;
  // 修改当前任务的常驻城市：第一次写入报销系统之前可改；服务端重新推导费用类别，并记为这个账号的常驻城市。
  setTaskHomeCity(taskId: string, homeCity: string, stepToken: string): Promise<ActionOutcome>;
  startErpWrite(taskId: string, stepToken: string): Promise<ActionOutcome>;
  // 手动停止（ADR-0046）：中止当前正在运行的去报销或对账；不带 stepToken，避免运行中 SSE 进度刷新导致误判过期。
  cancelErpJob(taskId: string): Promise<ActionOutcome>;
  // 重新对账：只读 ERP 再判定一次，不发起任何写入。转人工：终止后续 ERP 写入，交给用户接管。两者都回传当前对账 step 的 stepToken。
  reconcile(taskId: string, stepToken: string): Promise<ActionOutcome>;
  handOff(taskId: string, stepToken: string): Promise<ActionOutcome>;
  // 重新去报销：发票已导入、明细还没写、报销系统里还没有单据编号时的那条出路。重开一张单据，从头走一遍去报销。
  refill(taskId: string, stepToken: string): Promise<ActionOutcome>;
}

// Ephemeral transport measurements. Acceptance and recognition come from the returned or reloaded task snapshot,
// never from a completed byte counter.
export type UploadTransferProgress =
  | { phase: 'transferring'; loadedBytes: number; totalBytes: number | null }
  | { phase: 'awaiting_acceptance' };
