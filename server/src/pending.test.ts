import { randomUUID } from 'node:crypto';
import { ActionFailureSchema, OCCUPANCY_COPY, type PendingItem, type TaskSnapshot } from '@baox/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inlineExecutor } from './parse/executor';
import { einvoice } from './parse/layouts/einvoice';
import { LAYOUTS } from './parse/layouts';
import { api, byFileName, sample, type Upload } from './test/api';
import type { TestClient, TestServerOptions } from './test/harness';
import { presetParser, sha256 } from './test/parse-presets';
import { scenario, scenarioServer, type ScenarioServer } from './test/scenario';

// Slice 08 (#187): 待确认项 (pending items) answered through `answer-pending`, edit classes, 重复发票 (duplicate
// invoices) inside a task, and cross-task invoice occupancy (发票占用), all through `app.request()`. Samples replay
// their preset parse outcomes unless a test swaps in a (real, altered-layout) parser.

// A synthetic non-invoice PDF that stays unrecognised under ADR-0045 (where all valid 全电发票 including m12 are recognised).
const UNKNOWN_PDF: Upload = { name: '其他凭证.pdf', bytes: Buffer.from('%PDF-1.4\n% unrecognised synthetic voucher\n'), type: 'application/pdf' };

let server: ScenarioServer;
let signedIn: TestClient;
async function boot(options: TestServerOptions = {}) {
  server = await scenarioServer({
    ...options,
    parser: options.parser ?? presetParser({ [sha256(UNKNOWN_PDF.bytes)]: { outcome: 'unrecognised', reason: 'no_layout' } }),
  });
  signedIn = await server.signIn();
}
beforeEach(() => boot());
afterEach(() => server.close());
const client = api(() => signedIn);

async function rebooted(options: TestServerOptions) {
  await server.close();
  await boot(options);
}

// The inventoried snapshot of a task with `materials`. The 住宿 trio (#213) is tested in stay-trio.test.ts; here its
// items are answered with 确认没有.
const inventory = async (stage: 'inventory' | 'pending' | 'project', materials: ReadonlyArray<string | Upload>, who = signedIn) =>
  (await scenario(server, who).at(stage, { materials, stayTrio: 'answered' })).reached;

const item = (snapshot: TaskSnapshot, itemId: string): PendingItem => {
  const found = snapshot.pendingItems.find((candidate) => candidate.itemId === itemId);
  if (!found) throw new Error(`no pending item ${itemId} in ${snapshot.pendingItems.map((i) => i.itemId).join(', ')}`);
  return found;
};
const answer = (snapshot: TaskSnapshot, itemId: string, value: unknown) => client.act(snapshot, 'answer-pending', { itemId, answer: value });
const answered = async (snapshot: TaskSnapshot, itemId: string, value: unknown) => client.accepted(await answer(snapshot, itemId, value));
async function refused(response: Response, code: string) {
  expect(response.status).toBe(400);
  const failure = ActionFailureSchema.parse(await response.json());
  expect(failure.error.code).toBe(code);
  return failure;
}

const M12 = {
  invoiceNumber: '26312000000103317791',
  issueDate: '2026-08-14',
  invoiceType: '普票',
  sellerName: '上海某某办公用品有限公司',
  itemName: '*办公用品*文具',
  netAmount: '226.42',
  taxAmount: '13.58',
  totalAmount: '240.00',
};

describe('an unrecognised material', () => {
  it('manual fill: one answer picks the 材料种类 (material kind) and fills its form, and the values become `user` candidates', async () => {
    const start = await inventory('pending', [UNKNOWN_PDF]);
    const unknown = byFileName(start, UNKNOWN_PDF.name);
    const id = unknown.materialId;
    const unrecognised = item(start, `unrecognised.${id}`);
    expect(unrecognised.choices.map((c) => c.key)).toEqual(['exclude', 'reference', 'manual_fill']);
    expect(unrecognised.manualKinds.map((manual) => manual.label)).toContain('全电发票');
    const form = unrecognised.manualKinds.find((manual) => manual.kind === 'vat_invoice');
    expect(form?.fields.find((f) => f.key === 'totalAmount')).toMatchObject({ format: 'money', required: true });
    expect(form?.fields.find((f) => f.key === 'issueDate')).toMatchObject({ format: 'date' });

    const done = await answered(start, `unrecognised.${id}`, { choice: 'manual_fill', kind: 'vat_invoice', ...M12 });
    expect(done.pendingItems.map((i) => i.itemId)).not.toContain(`manual_kind.${id}`);
    const material = byFileName(done, UNKNOWN_PDF.name);
    expect(material).toMatchObject({ kind: 'vat_invoice', layout: null, status: 'ok', role: 'primary_voucher' });
    expect(Object.fromEntries(material.fields.map((f) => [f.key, f.value]))).toMatchObject(M12);
    for (const field of material.fields) expect(field).toMatchObject({ source: 'user', parserVersion: null, editClass: 'fact_correctable' });
    expect(done.pendingItems.every((i) => i.status === 'resolved')).toBe(true);
    expect(done.inventory.summary?.openPendingItemCount).toBe(0);
    // ADR-0045: `*办公用品*文具` defaults to 招待费 with no dining receipt required, forming a ready candidate line.
    expect(done.lines).toEqual([expect.objectContaining({ voucherMaterialId: id, category: { code: 'hospitality', label: '招待费' }, grossAmount: '240.00' })]);
    expect(done.stage).toBe('project');
  });

  it('manual fill refuses a missing kind and values that fail the kind check, and back-calculates nothing', async () => {
    const start = await inventory('pending', [UNKNOWN_PDF]);
    const id = byFileName(start, UNKNOWN_PDF.name).materialId;
    await refused(await answer(start, `unrecognised.${id}`, { choice: 'manual_fill' }), 'invalid_answer');
    await refused(await answer(start, `unrecognised.${id}`, { choice: 'manual_fill', kind: 'boarding_pass', ...M12 }), 'invalid_answer');
    const failure = await refused(await answer(start, `unrecognised.${id}`, { choice: 'manual_fill', kind: 'vat_invoice', ...M12, totalAmount: '241.00' }), 'check_failed');
    expect(failure.error.message).toContain('不会倒算');
    expect(item(failure.snapshot ?? start, `unrecognised.${id}`).status).toBe('open');
    await refused(await answer(start, `unrecognised.${id}`, { choice: 'manual_fill', kind: 'vat_invoice', ...M12, totalAmount: '240' }), 'invalid_answer');
  });

  it('a material filled the three-step way (手工补填, then the kind, then the form) still reads as filled', async () => {
    const start = await inventory('pending', [UNKNOWN_PDF]);
    const id = byFileName(start, UNKNOWN_PDF.name).materialId;
    const taskId = start.task.taskId;
    const task = await server.db.selectFrom('task').select(['revision', 'account_id']).where('task_id', '=', taskId).executeTakeFirstOrThrow();
    const at = new Date().toISOString();
    const stored = { [`unrecognised.${id}`]: { choice: 'manual_fill' }, [`manual_kind.${id}`]: { choice: 'kind:vat_invoice' }, [`manual_fill.${id}`]: M12 };
    for (const [itemId, value] of Object.entries(stored)) {
      await server.db.insertInto('pending_answer').values({ answer_id: randomUUID(), task_id: taskId, account_id: task.account_id, item_id: itemId, material_id: id, answer: JSON.stringify(value), revision: task.revision + 1, created_at: at }).execute();
    }
    await server.db.updateTable('task').set({ revision: task.revision + 1 }).where('task_id', '=', taskId).execute();

    const done = await client.current(taskId);
    expect(item(done, `unrecognised.${id}`)).toMatchObject({ status: 'resolved', answer: { choice: 'manual_fill', kind: 'vat_invoice', ...M12 } });
    expect(byFileName(done, UNKNOWN_PDF.name)).toMatchObject({ kind: 'vat_invoice', status: 'ok', role: 'primary_voucher' });
    expect(done.inventory.summary?.openPendingItemCount).toBe(0);
  });

  it('mark as reference: resolved, the material becomes a 参考材料 and forms no line', async () => {
    const start = await inventory('pending', ['m01', 'm02', UNKNOWN_PDF]);
    const id = byFileName(start, UNKNOWN_PDF.name).materialId;
    const done = await answered(start, `unrecognised.${id}`, { choice: 'reference' });
    expect(byFileName(done, UNKNOWN_PDF.name)).toMatchObject({ role: 'reference', status: 'ok' });
    // UNKNOWN_PDF and the folio m02.
    expect(done.inventory.summary).toMatchObject({ referenceCount: 2, openPendingItemCount: 0 });
    expect(done.lines.map((line) => line.voucherMaterialId)).toEqual([byFileName(done, sample('m01').name).materialId]);
  });

  it('exclude: the answer excludes the material', async () => {
    const start = await inventory('pending', [UNKNOWN_PDF]);
    const id = byFileName(start, UNKNOWN_PDF.name).materialId;
    const done = await answered(start, `unrecognised.${id}`, { choice: 'exclude' });
    expect(byFileName(done, UNKNOWN_PDF.name)).toMatchObject({ role: 'excluded', status: 'excluded' });
    expect(done.pendingItems).toEqual([]);
  });

  it('refuses a choice the item does not offer, and a second answer to a resolved item', async () => {
    const start = await inventory('pending', [UNKNOWN_PDF]);
    const id = byFileName(start, UNKNOWN_PDF.name).materialId;
    await refused(await answer(start, `unrecognised.${id}`, { choice: 'guess' }), 'invalid_answer');
    const done = await answered(start, `unrecognised.${id}`, { choice: 'reference' });
    await refused(await answer(done, `unrecognised.${id}`, { choice: 'manual_fill' }), 'item_not_open');
    await refused(await answer(done, `nothing.${id}`, { choice: 'exclude' }), 'item_not_found');
  });
});

describe('a recognised material with gaps', () => {
  it('missing_required uses the same form for just the gaps; the values join as `user` candidates', async () => {
    // The e-invoice layout, minus the seller's name.
    const gappy = { ...einvoice, parse: (doc: Parameters<typeof einvoice.parse>[0]) => ({ ...einvoice.parse(doc), candidates: einvoice.parse(doc).candidates.filter((c) => c.key !== 'sellerName') }) };
    await rebooted({ parser: inlineExecutor([gappy, ...LAYOUTS.filter((layout) => layout !== einvoice)]) });
    const start = await inventory('pending', ['m01', 'm02']);
    const id = byFileName(start, sample('m01').name).materialId;
    const gap = item(start, `missing_required.${id}`);
    expect(gap).toMatchObject({ kind: 'form', status: 'open' });
    expect(gap.fields.map((f) => f.key)).toEqual(['sellerName']);
    expect(start.lines).toEqual([]);
    // The 校验 column used to be empty here, which the inventory renders as 无; it now names the slot that is missing.
    expect(byFileName(start, sample('m01').name).checkText.split('；')).toContain('缺少必填字段：销售方名称');

    // Clean now, so it pairs with its folio m02 and the 住宿 trio (#213) asks for its screenshot: answered with 确认没有.
    const done = await client.withoutStayGaps(await answered(start, gap.itemId, { sellerName: '上海某某酒店管理有限公司' }));
    const hotel = byFileName(done, sample('m01').name);
    expect(hotel).toMatchObject({ status: 'ok', role: 'primary_voucher' });
    expect(hotel.fields.find((f) => f.key === 'sellerName')).toMatchObject({ source: 'user', editClass: 'fact_correctable' });
    expect(hotel.fields.find((f) => f.key === 'totalAmount')).toMatchObject({ source: 'rule:vat_invoice/einvoice', editClass: 'fact_locked' });
    expect(hotel.checkText).not.toContain('缺少必填字段');
    expect(done.lines).toHaveLength(1);
  });
});

describe('ambiguous layouts', () => {
  it('choosing one of the matching layouts resolves the material with that layout', async () => {
    await rebooted({ parser: inlineExecutor([...LAYOUTS, { ...einvoice, name: 'einvoice_copy', label: '全电发票（另一版式）' }]) });
    const start = await inventory('pending', ['m01', 'm02']);
    const id = byFileName(start, sample('m01').name).materialId;
    const done = await client.withoutStayGaps(await answered(start, `ambiguous_layout.${id}`, { choice: 'layout:vat_invoice/einvoice_copy' }));
    expect(byFileName(done, sample('m01').name)).toMatchObject({ kind: 'vat_invoice', layout: 'einvoice_copy', status: 'ok' });
    expect(done.lines).toHaveLength(1);
  });
});

describe('edit classes', () => {
  it('fact_locked: a PDF text-layer fact refuses edits', async () => {
    const start = await inventory('project', ['m01', 'm02']);
    const hotel = byFileName(start, sample('m01').name);
    expect(hotel.fields.every((f) => f.editClass === 'fact_locked')).toBe(true);
    const failure = await refused(await answer(start, `edit.${hotel.materialId}.totalAmount`, { value: '3000.00' }), 'fact_locked');
    expect(failure.error.message).toContain('票面事实');
    expect(failure.snapshot?.lines[0]?.grossAmount).toBe('3640.00');
  });

  it('fact_correctable: a manual value is corrected, re-checked, and nothing is back-calculated', async () => {
    const start = await inventory('pending', [UNKNOWN_PDF]);
    const id = byFileName(start, UNKNOWN_PDF.name).materialId;
    const filled = await answered(start, `unrecognised.${id}`, { choice: 'manual_fill', kind: 'vat_invoice', ...M12 });

    // Net 226.00 + tax 13.58 no longer makes 240.00; the total is not recomputed to fit.
    const failure = await refused(await answer(filled, `edit.${id}.netAmount`, { value: '226.00' }), 'check_failed');
    expect(failure.error.message).toContain('不会倒算');
    await refused(await answer(filled, `edit.${id}.issueDate`, { value: '2026-02-30' }), 'invalid_answer');

    const corrected = await answered(filled, `edit.${id}.sellerName`, { value: '上海某某办公用品销售有限公司' });
    expect(byFileName(corrected, UNKNOWN_PDF.name).fields.find((f) => f.key === 'sellerName')).toMatchObject({ value: '上海某某办公用品销售有限公司', source: 'user', editClass: 'fact_correctable' });
  });

  it('presentation: the line shows the 呈现值 while the resolved facts stay', async () => {
    const start = await inventory('project', ['m01', 'm02']);
    const id = byFileName(start, sample('m01').name).materialId;
    const done = await answered(start, `edit.${id}.description`, { value: '上海出差住宿' });
    expect(done.lines[0]).toMatchObject({ description: '上海出差住宿', grossAmount: '3640.00' });
    expect(byFileName(done, sample('m01').name).fields.find((f) => f.key === 'itemName')?.value).toBe('*住宿服务*住宿费');
  });

  it('maps a known face kind and asks once for an explicit ERP type when the face kind is unknown', async () => {
    const known = await inventory('project', ['m01', 'm02']);
    expect(known.lines[0]).toMatchObject({ invoiceType: '增值税发票', invoiceTypeSource: 'face_type_to_erp_enum' });

    const uncertain = {
      ...einvoice,
      parse(doc: Parameters<typeof einvoice.parse>[0]) {
        const parsed = einvoice.parse(doc);
        return { ...parsed, candidates: parsed.candidates.map((candidate) => (candidate.key === 'invoiceType' ? { ...candidate, value: '定额发票' } : candidate)) };
      },
    };
    await rebooted({ parser: inlineExecutor([uncertain, ...LAYOUTS.filter((layout) => layout !== einvoice)]) });

    const start = await inventory('pending', ['m01', 'm02']);
    const material = byFileName(start, sample('m01').name);
    const id = material.materialId;
    const typeItemId = `erp_invoice_type.${id}`;
    const typeItem = item(start, typeItemId);
    expect(typeItem).toMatchObject({ kind: 'choice', status: 'open' });
    expect(typeItem.choices.map((choice) => choice.key)).toEqual(['普通发票', '增值税发票', '机票', '火车票', '其他运输票', '其他']);
    expect(material.fields.find((field) => field.key === 'invoiceType')?.value).toBe('定额发票');
    expect(start.lines).toEqual([]);

    await refused(await answer(start, typeItemId, { choice: '未列出' }), 'invalid_answer');
    const done = await answered(start, typeItemId, { choice: '其他运输票' });
    expect(done.lines[0]).toMatchObject({ invoiceType: '其他运输票', invoiceTypeSource: 'employee_choice' });
    expect(byFileName(done, sample('m01').name).fields.find((field) => field.key === 'invoiceType')?.value).toBe('定额发票');
    await refused(await answer(done, typeItemId, { choice: '其他' }), 'item_not_open');
  });

  it('an unknown field is refused', async () => {
    const start = await inventory('project', ['m01', 'm02']);
    const id = byFileName(start, sample('m01').name).materialId;
    await refused(await answer(start, `edit.${id}.nothing`, { value: 'x' }), 'field_not_found');
  });
});

describe('re-derivation', () => {
  it('a re-derived pending item keeps its earlier answer', async () => {
    const scene = await scenario(server, signedIn).at('pending', { materials: ['m01', 'm02', UNKNOWN_PDF], stayTrio: 'answered' });
    const id = byFileName(scene.reached, UNKNOWN_PDF.name).materialId;
    await answered(scene.reached, `unrecognised.${id}`, { choice: 'reference' });

    // Reopen upload, add a batch, and inventory again: every item is derived anew by the next run.
    await scene.accept('reopen-upload');
    // A rail ticket: clean on its own (a ride-hailing invoice alone would wait on category_city_missing, #188).
    await client.upload(scene.task.taskId, [sample('m07')]);
    const again = await scene.run('start-inventory');

    expect(item(again, `unrecognised.${id}`)).toMatchObject({ status: 'resolved', answer: { choice: 'reference' } });
    expect(byFileName(again, UNKNOWN_PDF.name)).toMatchObject({ role: 'reference', status: 'ok' });
    expect(again.inventory.summary?.openPendingItemCount).toBe(0);
  });
});

// A second, distinct file of the same invoice: the same PDF with a trailing comment (a different content hash).
const copyOf = (upload: Upload, name: string): Upload => ({ ...upload, name, bytes: Buffer.concat([Buffer.from(upload.bytes), Buffer.from('\n% copy\n')]) });

describe('重复发票 (duplicate invoices) inside the task', () => {
  it('the later upload gets a blocking item resolved only by exclusion', async () => {
    // The copy's bytes have no preset parse outcome: both files parse for real.
    await rebooted({ parser: inlineExecutor() });
    const hotel = sample('m01');
    const start = await inventory('pending', [hotel, sample('m02'), copyOf(hotel, '全季酒店_发票_副本.pdf')]);
    const copy = byFileName(start, '全季酒店_发票_副本.pdf');
    const duplicate = item(start, `duplicate_invoice.${copy.materialId}`);
    expect(duplicate).toMatchObject({ kind: 'choice', status: 'open' });
    expect(duplicate.choices.map((c) => c.key)).toEqual(['exclude']);
    expect(copy.status).toBe('pending');
    expect(start.lines).toHaveLength(1);
    expect(start.stage).toBe('pending');

    const done = await answered(start, duplicate.itemId, { choice: 'exclude' });
    expect(byFileName(done, '全季酒店_发票_副本.pdf').status).toBe('excluded');
    expect(done.pendingItems.filter((candidate) => candidate.status === 'open')).toEqual([]);
    expect(done.lines).toHaveLength(1);
  });
});

describe('cross-task invoice occupancy (发票占用)', () => {
  it("an invoice held by another account's non-terminal task blocks this task until excluded, naming nobody", async () => {
    const alice = await inventory('project', ['m01', 'm02']);
    const bob = await server.signIn('bob');
    const bobs = api(() => bob);
    // m07 (rail) forms a line on its own; a ride-hailing invoice alone would wait on category_city_missing (#188).
    const blocked = await inventory('inventory', ['m01', 'm07'], bob);
    const held = byFileName(blocked, sample('m01').name);
    expect(blocked.blockers).toEqual([{ kind: 'duplicate_across_tasks', materialId: held.materialId, fileName: held.fileName, reason: OCCUPANCY_COPY.otherAccount, resolver: '要你处理', tasks: [] }]);
    expect(JSON.stringify(blocked)).not.toContain(alice.task.taskId);
    expect(blocked).toMatchObject({ stage: 'inventory', step: { kind: 'none' }, pendingItems: [], events: [], lines: [] });
    // The holder is not blocked: its claim came first.
    expect((await client.current(alice.task.taskId)).blockers).toEqual([]);

    const answering = await bobs.act(blocked, 'answer-pending', { itemId: `edit.${held.materialId}.description`, answer: { value: 'x' } });
    await refused(answering, 'not_ready');
    const cleared = await bobs.accepted(await bobs.act(blocked, 'exclude-material', { materialId: held.materialId }));
    expect(cleared.blockers).toEqual([]);
    expect(cleared.lines).toHaveLength(1);
  });

  it('a voided task holds nothing', async () => {
    const alice = await inventory('project', ['m01', 'm02']);
    expect((await signedIn.request(`/api/tasks/${alice.task.taskId}/abandon`, { method: 'POST' })).status).toBe(200);
    const bob = await server.signIn('bob');
    const free = await inventory('project', ['m01', 'm02'], bob);
    expect(free.blockers).toEqual([]);
    expect(free.lines).toHaveLength(1);
  });
});
