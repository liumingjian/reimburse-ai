import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { App } from '../App';
import { BLOCKER_TABLE_COLUMNS } from '@baox/contract';
import { AppProvider } from '../adapter/context';
import { AppStore } from '../adapter/store';
import { t1Snapshot } from '../mock/fixtures/tasks';
import { createMockAdapter } from '../mock/mock-adapter';
import type { Fault, MockOptions, SeedStage } from '../mock/options';
import { InventoryPage } from './InventoryPage';

function renderAt(hash: string, seed: SeedStage | null, fault: Fault | null = null, extra: Partial<MockOptions> = {}) {
  window.location.hash = hash;
  // 60ms per phase: long enough to see the progress state, short enough not to slow the suite.
  const adapter = createMockAdapter({ inventoryPhaseMs: 60, ...extra, seed, fault });
  render(<App adapter={adapter} />);
  return adapter;
}

const FIXTURE_FILES = [
  '全季酒店_发票.pdf',
  '全季酒店_结账单.pdf',
  '高德打车_发票.pdf',
  '高德打车_行程单.pdf',
  '曹操出行_发票.pdf',
  '曹操出行_行程单.pdf',
  '铁路电子客票_0809.pdf',
  '铁路电子客票_0822.pdf',
  'IMG_4871.jpg',
  'IMG_4906.jpg',
  '办公用品_发票.pdf',
];

// Summary bar fields: label -> value.
function summaryFields(): Record<string, string> {
  const bar = screen.getByRole('group', { name: '盘点摘要' });
  return Object.fromEntries(Array.from(bar.querySelectorAll('.app-summary-field')).map((field) => [field.querySelector('dt')?.textContent ?? '', field.querySelector('dd')?.textContent ?? '']));
}

function chooseFiles(names: string[]) {
  const input = screen.getByLabelText('拖入文件，或点击选择');
  const files = names.map((name) => new File([`fixture ${name}`], name, { type: name.endsWith('.jpg') ? 'image/jpeg' : 'application/pdf' }));
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  fireEvent.change(input);
}

describe('材料盘点', () => {
  test('?seed=inventory：费用事件可展开表格，列与表头一致，结论只说一次，不显示字段与来源；入口带待确认项数量', async () => {
    renderAt('#/task/T1/inventory', 'inventory');
    expect(await screen.findByRole('heading', { name: '材料盘点' })).toBeTruthy();
    // The next step sits in the sticky action bar; the page header carries no action (#141).
    const next = screen.getByRole('region', { name: '下一步' });
    expect(within(next).getByRole('link', { name: '处理 4 个待确认项' }).getAttribute('href')).toBe('#/task/T1/pending');
    // Summary bar under the title (same as whole-claim review); values match the server summary in the mock snapshot.
    const served = t1Snapshot('inventory').inventory;
    const counts = served.summary!;
    expect(summaryFields()).toEqual({
      材料: `${counts.materialCount} 份`,
      通过: `${counts.okCount} 份`,
      需处理: `${counts.pendingMaterialCount} 份`,
      主要报销凭证: `${counts.voucherCount} 份`,
      参考材料: `${counts.referenceCount} 份`,
      盘点版本: served.versionId,
      盘点时间: '2026-09-11 14:20',
    });
    expect(summaryFields()).toMatchObject({ 材料: '11 份', 通过: '7 份', 需处理: '4 份', 盘点版本: 'v1' });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByText(/份需要你处理/)).toBeNull();
    // Only exceptions are marked: passed materials carry no 通过 tag.
    // The summary bar's 通过 is a count label, so only the inventory list is checked.
    expect(within(screen.getByLabelText('盘点结果')).queryByText('通过', { exact: true })).toBeNull();

    const results = screen.getByLabelText('盘点结果');
    expect(document.body.textContent).not.toMatch(/rule:|user|候选/);
    // Collapsed group rows follow the headers: expand column, event, date, amount, count, status.
    const table = screen.getByRole('table', { name: '费用事件' });
    expect(within(table).getAllByRole('columnheader').slice(0, 6).map((node) => node.textContent)).toEqual(['', '费用事件', '日期', '金额', '份数', '状态']);
    // One expand button per group, named 费用事件 No.x, with its state in aria-expanded.
    const toggles = within(results).getAllByRole('button', { name: /^费用事件 No\./ });
    expect(toggles.map((toggle) => toggle.getAttribute('aria-label'))).toEqual([
      // Business numbers follow the kernel's category order: local transport, long-distance, lodging; event order within a category.
      '费用事件 No.1-3',
      '费用事件 No.4',
      '费用事件 No.5',
      '费用事件 No.6',
      '费用事件 No.7',
      '费用事件 No.8',
      '费用事件 No.9',
    ]);
    const cellsOf = (name: string) =>
      within(screen.getByRole('button', { name }).closest('tr') as HTMLElement)
        .getAllByRole('cell')
        .map((cell) => cell.textContent);

    // A fully passed group starts collapsed: date under 日期, per-event gross amounts (not summed) under 金额.
    const amapToggle = screen.getByRole('button', { name: '费用事件 No.1-3' });
    expect(cellsOf('费用事件 No.1-3')).toEqual(['', 'No.1-3 外地市内交通', '08-10 至 08-12', '26.69 + 20.85 + 21.65', '2 份', '']);
    expect(amapToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('row', { name: '费用事件 No.1-3' })).toBeNull();
    expect(within(results).queryByText('高德打车_发票.pdf')).toBeNull();
    fireEvent.click(amapToggle);
    expect(amapToggle.getAttribute('aria-expanded')).toBe('true');
    const amap = screen.getByRole('row', { name: '费用事件 No.1-3' });
    // The evidence conclusion appears once; the reference's check text, already in the conclusion, is not repeated.
    expect(within(amap).getAllByText('材料证据关联')).toHaveLength(1);
    expect(within(amap).getByText('打车发票与行程单配对：26.69 + 20.85 + 21.65 = 69.19，按分守恒')).toBeTruthy();
    expect(within(amap).queryByText('26.69 + 20.85 + 21.65 = 69.19，按分守恒')).toBeNull();
    expect(within(amap).getByText('见材料证据关联')).toBeTruthy();
    // Multi-event groups list their events; the material sub-table has four columns.
    expect(within(within(amap).getByRole('list', { name: '费用事件 No.1-3 的明细' })).getAllByRole('listitem')).toHaveLength(3);
    const materials = within(amap).getByRole('table', { name: '费用事件 No.1-3 的材料' });
    expect(within(materials).getAllByRole('columnheader').map((node) => node.textContent)).toEqual(['文件', '识别为', '校验', '状态']);
    expect(within(materials).getByText('高德打车_发票.pdf')).toBeTruthy();
    expect(within(materials).getByText('高德打车_行程单.pdf')).toBeTruthy();
    expect(within(materials).getByText('主要报销凭证')).toBeTruthy();
    expect(within(materials).getByText('参考材料')).toBeTruthy();

    // A single-event group does not list its own event line. The hotel invoice still waits for its 支付截图
    // (the 住宿 trio item), so its group opens by default.
    expect(screen.getByRole('button', { name: '费用事件 No.9' }).getAttribute('aria-expanded')).toBe('true');
    expect(cellsOf('费用事件 No.9')[5]).toBe('待确认');
    const hotel = screen.getByRole('row', { name: '费用事件 No.9' });
    expect(within(hotel).queryByRole('list')).toBeNull();
    expect(within(hotel).getByText('住宿发票 3640.00 = 结账单消费合计 3640.00；13 天 = 08-09 入住至 08-22 离店')).toBeTruthy();
    expect(within(hotel).getByText('消费合计 = 发票价税合计；13 天 = 08-09 入住至 08-22 离店')).toBeTruthy();

    // A group with a pending material opens by default and its collapsed-row status reads 待确认; only pending materials are tagged.
    expect(screen.getByRole('button', { name: '费用事件 No.5' }).getAttribute('aria-expanded')).toBe('true');
    expect(cellsOf('费用事件 No.5')[5]).toBe('待确认');
    const taxi = screen.getByRole('row', { name: '费用事件 No.5' });
    expect(within(taxi).getByText('待确认')).toBeTruthy();
    expect(within(taxi).getByText('已裁边并透视矫正；票面读数清晰；城市由发票代码 131 推断为上海')).toBeTruthy();
    expect(screen.getByRole('button', { name: '费用事件 No.6' }).getAttribute('aria-expanded')).toBe('true');
    const taxi2 = screen.getByRole('row', { name: '费用事件 No.6' });
    expect(within(taxi2).getByText('票面年份「26」已补全为 2026；下车时间读数不合法')).toBeTruthy();
    // Raw extracted field values are never shown.
    expect(within(taxi2).queryByText('90:60')).toBeNull();

    // Materials in no expense event get their own section after the table.
    const rest = screen.getByRole('region', { name: '未归入费用事件' });
    expect(table.compareDocumentPosition(rest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(rest).getByText('办公用品_发票.pdf')).toBeTruthy();
    expect(within(rest).getByText('未识别版式')).toBeTruthy();
    expect(within(rest).getByText('没有形成费用事件的材料：待确认或已排除。')).toBeTruthy();
  });

  test('全部展开与全部收起；用户点过的组记住自己的选择', async () => {
    renderAt('#/task/T1/inventory', 'inventory');
    await screen.findByRole('heading', { name: '材料盘点' });
    const toggles = () => screen.getAllByRole('button', { name: /^费用事件 No\./ });
    fireEvent.click(screen.getByRole('button', { name: '全部展开' }));
    for (const toggle of toggles()) expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('table', { name: /的材料$/ })).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: '全部收起' }));
    for (const toggle of toggles()) expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // The ungrouped section stays after collapse-all.
    expect(screen.getAllByRole('table', { name: /的材料$/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '费用事件 No.4' }));
    expect(screen.getByRole('button', { name: '费用事件 No.4' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: '费用事件 No.5' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: '全部展开' })).toBeTruthy();
  });

  test('材料行四列、状态列只放标签；每个「待确认」标签都带警示图标；页头与摘要条不拼中点串', async () => {
    renderAt('#/task/T1/inventory', 'inventory', 'unsupported-material');
    await screen.findByRole('link', { name: '处理 5 个待确认项' });
    fireEvent.click(screen.getByRole('button', { name: '全部展开' }));

    const materialRows = screen
      .getAllByRole('table', { name: /的材料$/ })
      .flatMap((table) => within(table).getAllByRole('row'))
      .filter((row) => within(row).queryAllByRole('cell').length > 0);
    expect(materialRows).toHaveLength(11);
    for (const row of materialRows) {
      const cells = within(row).getAllByRole('cell');
      expect(cells).toHaveLength(4);
      expect(['', '待确认', '已排除', '待盘点']).toContain(cells[3]?.textContent);
    }
    // The 待确认 tag's warning icon is visual only; e2e/inventory.spec.ts checks it in a real browser.
    expect(materialRows.some((row) => within(row).getAllByRole('cell')[3]?.textContent === '待确认')).toBe(true);

    // 材料证据关联 is a separate label, not run together with the conclusion.
    for (const label of screen.getAllByText('材料证据关联')) expect(label.textContent).toBe('材料证据关联');

    const head = screen.getByRole('heading', { level: 1 }).closest('.app-page-head') as HTMLElement;
    expect(head.textContent).not.toContain('·');
    expect(screen.getByRole('group', { name: '盘点摘要' }).textContent).not.toContain('·');
  });

  test('开始材料盘点后先看到分阶段进度，结束后看到结果与待确认项入口', async () => {
    // Long phases: at 60ms a loaded machine finishes the run before the progress is read.
    renderAt('#/task/T1/upload', 'upload', null, { inventoryPhaseMs: 1000 });
    await screen.findByRole('button', { name: '拖入文件，或点击选择' });
    chooseFiles(FIXTURE_FILES);
    await screen.findByRole('heading', { name: '上传批次 #1' });
    fireEvent.click(screen.getByRole('button', { name: '开始材料盘点' }));

    expect(await screen.findByRole('heading', { name: '材料盘点' })).toBeTruthy();
    expect(screen.getByLabelText('盘点进度')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/^正在盘点：/);
    // The server's phases: the PDFs, then the photos (the batch has two).
    expect(screen.getByText('读取 PDF 文本层与二维码')).toBeTruthy();
    expect(screen.getByText('读取照片票面')).toBeTruthy();

    expect(await screen.findByRole('link', { name: '处理 3 个待确认项' })).toBeTruthy();
    expect(screen.queryByLabelText('盘点进度')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '费用事件 No.1-3' }));
    expect(screen.getByText('打车发票与行程单配对：26.69 + 20.85 + 21.65 = 69.19，按分守恒')).toBeTruthy();
    // The step bar shows the pending item count.
    expect(within(screen.getByRole('list', { name: '流程阶段' })).getByText('3 项待处理')).toBeTruthy();
  });

  test('?fault=unsupported-material：曹操行程单成为不支持的版式，待确认项变成 5 个', async () => {
    renderAt('#/task/T1/inventory', 'inventory', 'unsupported-material');
    expect(await screen.findByRole('link', { name: '处理 5 个待确认项' })).toBeTruthy();
    expect(summaryFields()).toMatchObject({ 材料: '11 份', 需处理: '5 份' });
    const rest = screen.getByLabelText('未归入费用事件');
    expect(within(rest).getByText('曹操出行_行程单.pdf')).toBeTruthy();
    expect(within(rest).getAllByText('未识别版式')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '费用事件 No.4' }));
    expect(screen.getByText('没有找到可配对的行程单，按发票 1 段计一次费用')).toBeTruthy();
  });

  test('?duplicate=1：盘点后跨任务查重命中，整批停，显示重复发票表与命中的任务', async () => {
    renderAt('#/task/T1/upload', 'upload', null, { duplicateHit: true });
    await screen.findByRole('button', { name: '拖入文件，或点击选择' });
    chooseFiles(FIXTURE_FILES);
    await screen.findByRole('heading', { name: '上传批次 #1' });
    fireEvent.click(screen.getByRole('button', { name: '开始材料盘点' }));

    const table = await screen.findByRole('table', { name: '重复发票' }, { timeout: 3000 });
    expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([...BLOCKER_TABLE_COLUMNS, '操作']);
    const cells = within(table).getAllByRole('cell').map((node) => node.textContent);
    expect(cells[0]).toBe('1');
    expect(cells[1]).toBe('铁路电子客票_0809.pdf');
    expect(cells[3]).toContain('2026-06 北京培训');
    expect(cells[4]).toBe('要你处理');
    expect(within(screen.getByRole('list', { name: '命中的任务' })).getByText('2026-06 北京培训')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('整批暂停');
    // Whole batch paused: no expense events and no entry to pending items or project assignment.
    expect(screen.queryByRole('link', { name: /^处理 \d+ 个待确认项$/ })).toBeNull();
    expect(screen.queryByRole('link', { name: '进入项目归属' })).toBeNull();
    expect(screen.getByLabelText('未归入费用事件')).toBeTruthy();

    window.location.hash = '#/task/T1/pending';
    expect(await screen.findByText('这批材料整批暂停，没有形成待确认项。')).toBeTruthy();
    expect(screen.getByRole('table', { name: '重复发票' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '进入项目归属' })).toBeNull();
  });

  test('页面守卫：?seed=inventory 下直接打开后续页面显示阶段不可跳过', async () => {
    renderAt('#/task/T1/review', 'inventory');
    expect(await screen.findByRole('heading', { name: '还不能进入这一步' })).toBeTruthy();
    expect(screen.getByText('阶段不可跳过，请按顺序完成前面的步骤。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '回到当前阶段' }).getAttribute('href')).toBe('#/task/T1/inventory');
    window.location.hash = '#/task/T1/print';
    expect(await screen.findByText('阶段不可跳过，请按顺序完成前面的步骤。')).toBeTruthy();
    // Pending items open once inventory is done.
    window.location.hash = '#/task/T1/pending';
    expect(await screen.findByRole('heading', { name: '待确认项' })).toBeTruthy();
  });

  test('盘点结果页按材料提供「用 AI 重新识别」：仅对允许重新识别的适用材料展示并调用 reparseMaterial', async () => {
    const snapshot = t1Snapshot('inventory');
    const adapter = createMockAdapter({ seed: 'inventory', fault: null });
    const reparse = vi.spyOn(adapter, 'reparseMaterial');
    const wrapper = (allowedActions: typeof snapshot.allowedActions) => (
      <AppProvider store={new AppStore(adapter, { validate: true })}>
        <InventoryPage snapshot={{ ...snapshot, allowedActions }} />
      </AppProvider>
    );
    const rendered = render(wrapper(snapshot.allowedActions));

    // Ungrouped unrecognised material shows 「用 AI 重新识别」.
    const rest = screen.getByRole('region', { name: '未归入费用事件' });
    fireEvent.click(within(rest).getByRole('button', { name: '用 AI 重新识别' }));
    await waitFor(() => expect(reparse).toHaveBeenCalledWith('T1', 'm12', snapshot.step.stepToken));

    // When reparse_material is not admitted, button disappears everywhere.
    rendered.rerender(wrapper(snapshot.allowedActions.filter((action) => action !== 'reparse_material')));
    expect(screen.queryByRole('button', { name: '用 AI 重新识别' })).toBeNull();
  });
});
