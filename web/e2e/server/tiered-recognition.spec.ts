import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GENERATED_DIR, SAMPLE_MATERIALS } from '@baox/fixtures';
import { DETAIL_CHANGED_NOTICE, REVIEW_HIGHLIGHT_COPY, TaskSnapshotSchema, type TaskSnapshot } from '@baox/contract';
import type { Browser } from '@playwright/test';
import { startFakeOpenAiServer, type FakeOpenAiServer } from '../../../server/src/parse/testing/fake-openai';
import { expect, signIn, test as base } from './fixture';

// End-to-end browser journey for ADR-0044 / #486 against the real built server + local fake OpenAI-compatible server:
// long-tail PDF 行程单 (text_model) + photographed 结账单 PNG (vision_model) -> automatic L2 completion ->
// per-material 「用 AI 重新识别」 cache bypass -> non-blocking review highlight & side-by-side original comparison ->
// inline fact_correctable edit -> confirmation -> 打印稿 -> post-confirmation edit invalidation -> re-confirm & ERP readiness.

const test = base.extend<{ fakeOpenAi: FakeOpenAiServer }>({
  fakeOpenAi: async ({}, use) => {
    const fake = await startFakeOpenAiServer();
    await use(fake);
    await fake.close();
  },
  serverEnv: async ({ fakeOpenAi }, use) => {
    await use({
      BAOX_LLM_BASE_URL: fakeOpenAi.baseUrl,
      BAOX_LLM_API_KEY: 'e2e-test-key',
      BAOX_LLM_TEXT_MODEL: 'fake-text-model',
      BAOX_LLM_VISION_MODEL: 'fake-vision-model',
      BAOX_LLM_TIMEOUT_MS: '15000',
      BAOX_ERP_FAKE: 'drafted',
    });
  },
});

type Upload = { name: string; mimeType: string; buffer: Buffer };

const sample = (prefix: string): Upload => {
  const found = SAMPLE_MATERIALS.find((candidate) => candidate.file.startsWith(prefix));
  if (!found) throw new Error(`fixture ${prefix} is missing from @baox/fixtures`);
  return { name: found.fileName, mimeType: 'application/pdf', buffer: readFileSync(join(GENERATED_DIR, found.file)) };
};

// Unusual non-table text-layer PDF itinerary (no 序号 header) so L1 leaves it unrecognised and L2 routes it to text_model.
async function longTailItineraryPdf(browser: Browser): Promise<Upload> {
  const page = await browser.newPage();
  await page.setContent(`<html><body style="font-family:'PingFang SC','STHeiti','Arial Unicode MS',sans-serif;font-size:14px;padding:48px">
    <h1 style="font-size:20px">小众专车电子回执</h1>
    <p>乘客手机：13899998888</p>
    <p>本次共计 2 段行程，实付总额 69.19 元</p>
    <p>第一程 2026-08-10 08:30 上海市 虹桥枢纽 至 漕河泾 39.19</p>
    <p>第二程 2026-08-10 18:10 上海市 漕河泾 至 静安寺 30.00</p>
  </body></html>`);
  const buffer = await page.pdf({ format: 'A4' });
  await page.close();
  return { name: '小众专车_行程单.pdf', mimeType: 'application/pdf', buffer };
}

// Photographed hotel receipt using bare 到达/离开/合计 labels so L1 leaves it unrecognised and L2 routes it to vision_model.
async function photographedFolioPng(browser: Browser): Promise<Upload> {
  const page = await browser.newPage();
  await page.setViewportSize({ width: 750, height: 900 });
  await page.setContent(`<html><body style="margin:0;background:#fff;font-family:'PingFang SC','STHeiti',sans-serif;font-size:32px;padding:64px">
    <div style="font-size:42px;margin-bottom:40px">某某商务宾馆</div>
    <div style="margin:24px 0">到达 2026-08-09</div>
    <div style="margin:24px 0">离开 2026-08-22</div>
    <div style="margin:24px 0">合计 3640.00</div>
  </body></html>`);
  const buffer = await page.screenshot({ type: 'png' });
  await page.close();
  return { name: '宾馆水单照片.png', mimeType: 'image/png', buffer };
}

test('分层识别端到端：长尾 PDF 行程单与拍照结账单自动兜底、用 AI 重新识别、整单明细并排核对修改、打印稿与确认失效', async ({ page, browser, fakeOpenAi }) => {
  test.setTimeout(180_000);

  let visionCalls = 0;
  fakeOpenAi.setHandler((req) => {
    if (req.model === 'fake-text-model') {
      return {
        content: {
          kind: 'ride_itinerary',
          carrierLabel: { value: '小众专车', quote: '小众专车电子回执' },
          segmentCount: { value: '2', quote: '本次共计 2 段行程' },
          itineraryTotal: { value: '69.19', quote: '实付总额 69.19 元' },
          segments: [
            {
              index: 1,
              date: { value: '2026-08-10', quote: '2026-08-10 08:30' },
              time: { value: '08:30', quote: '2026-08-10 08:30' },
              city: { value: '上海市', quote: '上海市' },
              origin: { value: '虹桥枢纽', quote: '虹桥枢纽' },
              destination: { value: '漕河泾', quote: '漕河泾' },
              amount: { value: '39.19', quote: '39.19' },
            },
            {
              index: 2,
              date: { value: '2026-08-10', quote: '2026-08-10 18:10' },
              time: { value: '18:10', quote: '2026-08-10 18:10' },
              city: { value: '上海市', quote: '上海市' },
              origin: { value: '漕河泾', quote: '漕河泾' },
              destination: { value: '静安寺', quote: '静安寺' },
              amount: { value: '30.00', quote: '30.00' },
            },
          ],
        },
      };
    }

    visionCalls += 1;
    // Second vision call (triggered by per-material 「用 AI 重新识别」) returns a refreshed check-in date to prove cache bypass.
    const checkIn = visionCalls === 1 ? '2026-08-09' : '2026-08-08';
    return {
      content: {
        kind: 'hotel_folio',
        hotelName: { value: '某某商务宾馆', quote: '某某商务宾馆' },
        checkIn: { value: checkIn, quote: `到达 ${checkIn}` },
        checkOut: { value: '2026-08-22', quote: '离开 2026-08-22' },
        folioTotal: { value: '3640.00', quote: '合计 3640.00' },
      },
    };
  });

  const rideItinerary = await longTailItineraryPdf(browser);
  const hotelFolioPhoto = await photographedFolioPng(browser);
  const uploads = [sample('m01'), hotelFolioPhoto, sample('m03'), rideItinerary];

  await signIn(page);
  await page.goto('/#/tasks');
  await page.getByRole('button', { name: '新建报销任务' }).click();
  const createDialog = page.getByRole('dialog', { name: '新建报销任务' });
  await createDialog.getByLabel('常驻城市').fill('杭州');
  await createDialog.getByRole('button', { name: '创建并上传材料' }).click();
  await expect(page).toHaveURL(/#\/task\/[^/]+\/upload$/);
  const taskId = /#\/task\/([^/]+)\//.exec(page.url())?.[1] ?? '';
  const readSnapshot = async (): Promise<TaskSnapshot> => TaskSnapshotSchema.parse(await (await page.request.get(`/api/tasks/${taskId}`)).json());

  await page.getByLabel('拖入文件，或点击选择', { exact: true }).setInputFiles(uploads);
  await page.getByRole('button', { name: '开始材料盘点' }).click();
  await expect(page).toHaveURL(new RegExp(`#/task/${taskId}/inventory$`));
  await expect(page.getByRole('group', { name: '盘点摘要' })).toContainText('材料4 份', { timeout: 90_000 });

  // Automatic L2 completion: only the 2 unrecognised files hit L2 (clean m01 & m03 invoices stay pure L1).
  expect(fakeOpenAi.requests).toHaveLength(2);
  const textReq = fakeOpenAi.requests.find((r) => r.model === 'fake-text-model');
  const visionReq = fakeOpenAi.requests.find((r) => r.model === 'fake-vision-model');
  expect(textReq).toBeDefined();
  expect(visionReq).toBeDefined();
  // Privacy & anti-hallucination guardrails: 11-digit mobile masked; zero cross-voucher invoice total/number leakage.
  expect(textReq!.rawBody).not.toContain('13899998888');
  expect(textReq!.rawBody).toContain('1**********');
  expect(textReq!.rawBody).not.toContain('3640.00');
  expect(textReq!.rawBody).not.toContain('26312000000101557402');
  expect(visionReq!.rawBody).not.toContain('3640.00');
  expect(visionReq!.rawBody).not.toContain('26312000000098127734');

  const afterInventory = await readSnapshot();
  expect(afterInventory.stage).toBe('project');
  expect(afterInventory.lines).toHaveLength(3);

  // Per-material 「用 AI 重新识别」 on the photographed hotel folio bypasses cache and refreshes the read.
  await page.getByRole('button', { name: '费用事件 No.3', exact: true }).click();
  const folioRow = page.locator('tr', { hasText: hotelFolioPhoto.name });
  await folioRow.getByRole('button', { name: '用 AI 重新识别', exact: true }).click();
  await expect.poll(() => fakeOpenAi.requests.length, { timeout: 30_000 }).toBe(3);
  const stayEventRow = page.getByRole('button', { name: '费用事件 No.3', exact: true }).locator('xpath=ancestor::tr[1]');
  await expect(stayEventRow).toContainText('08-08 至 08-22');

  // Assign projects and enter 整单明细确认.
  expect((await page.request.post('/api/project-book/intake', { data: { number: 'P-2307', name: '华东客户交付' } })).ok()).toBe(true);
  const beforeAssign = await readSnapshot();
  const assigned = await page.request.post(`/api/tasks/${taskId}/actions/submit-project-assignment`, {
    data: {
      purpose: '上海客户拜访出差',
      projects: Object.fromEntries(beforeAssign.lines.map((line) => [line.lineId, 'P-2307'])),
      stepToken: beforeAssign.step.stepToken,
    },
  });
  expect(assigned.ok()).toBe(true);

  await page.goto(`/#/task/${taskId}/review`);
  await expect(page.getByRole('heading', { name: '整单明细确认' })).toBeVisible();

  // Zero blocking popups; confirmation button stays immediately usable alongside non-blocking highlights.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const confirmButton = page.getByRole('region', { name: '整单确认' }).getByRole('button', { name: '确认整单明细', exact: true });
  await expect(confirmButton).toBeEnabled();
  await expect(page.getByText(REVIEW_HIGHLIGHT_COPY.badge, { exact: false })).toBeVisible();

  // Confirmation table has no always-open inputs; cross-voucher totals are NOT highlighted.
  const reviewTable = page.getByRole('table', { name: '整单明细' });
  await expect(reviewTable.getByRole('textbox')).toHaveCount(0);
  const stayRow = page.getByTestId('confirm-row-3');
  await expect(stayRow.locator('td[data-review-field="date"]')).toHaveText('2026-08-08');
  await expect(stayRow.locator('td[data-review-field="endDate"]')).toHaveText('2026-08-22');
  await expect(stayRow.locator('td.app-gross[data-review-field]')).toHaveCount(0);

  // Click highlighted hotel check-in date -> open side-by-side original <DocViewer> & inline fact_correctable editor.
  await stayRow.getByRole('button', { name: new RegExp(`起始日期：2026-08-08，${REVIEW_HIGHLIGHT_COPY.badge}`) }).click();
  const verifyPanel = page.getByRole('region', { name: '原件核对与修改' });
  await expect(verifyPanel).toBeVisible();
  await expect(verifyPanel.getByTestId('doc-viewer')).toBeVisible();
  await expect(verifyPanel.getByRole('img', { name: `${hotelFolioPhoto.name} 原件` })).toBeVisible();
  await verifyPanel.getByLabel('入住日期', { exact: true }).fill('2026-08-09');
  await verifyPanel.getByRole('button', { name: '保存修改' }).click();

  await expect(verifyPanel).toBeHidden();
  await expect(stayRow).toContainText('2026-08-09');
  await expect(stayRow.locator('td[data-review-field="date"]')).toHaveCount(0);

  // Confirm list -> verify 打印稿 generation and ERP readiness (去报销 available).
  await confirmButton.click();
  const printLink = page.getByRole('link', { name: '去打印', exact: true });
  const erpButton = page.getByRole('button', { name: '去报销', exact: true });
  await expect(printLink).toBeVisible();
  await expect(erpButton).toBeEnabled();

  await printLink.click();
  await expect(page).toHaveURL(new RegExp(`#/task/${taskId}/print$`));
  await expect(page.getByRole('list', { name: '打印稿页面' }).locator('.page-hdr')).toHaveText(
    ['No.1-2 · 08-10 · 外地市内交通 · 69.19', 'No.3 · 08-09 · 住宿 · 3640.00'],
    { timeout: 60_000 },
  );

  // Post-confirmation inline edit of a highlighted ride field invalidates confirmation and stales 打印稿.
  await page.goto(`/#/task/${taskId}/review`);
  const rideRow = page.getByTestId('confirm-row-1');
  await rideRow.getByRole('button', { name: new RegExp(`出发点：虹桥枢纽，${REVIEW_HIGHLIGHT_COPY.badge}`) }).click();
  await expect(verifyPanel.getByText(REVIEW_HIGHLIGHT_COPY.postConfirmEditNote)).toBeVisible();
  await verifyPanel.getByLabel('第 1 段起点', { exact: true }).fill('虹桥火车站T2');
  await verifyPanel.getByRole('button', { name: '保存修改' }).click();

  await expect(page.getByText(DETAIL_CHANGED_NOTICE)).toBeVisible();
  await expect(rideRow).toContainText('虹桥火车站T2');
  const invalidated = await readSnapshot();
  expect(invalidated.confirmation).toMatchObject({ status: 'invalidated', notice: DETAIL_CHANGED_NOTICE });
  expect(invalidated.printSheet.status).toBe('stale');

  // Re-confirm -> 打印稿 regenerates and 去报销 completes cleanly!
  await page.getByRole('region', { name: '整单确认' }).getByRole('button', { name: '确认整单明细', exact: true }).click();
  await expect(page.getByRole('link', { name: '去打印', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '去报销', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/task/${taskId}/(erp|done)$`));
  await expect.poll(async () => (await readSnapshot()).stage, { timeout: 60_000 }).toBe('done');
});
