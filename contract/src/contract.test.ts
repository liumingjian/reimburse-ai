// Pure schema tests that depend on the contract alone. Fixture-snapshot and mock-behaviour consistency tests live in web/src/mock/contract-consistency.test.ts.
import { describe, expect, test } from 'vitest';
import { CREATE_TASK_ERRORS, CreateTaskInputSchema, PENDING_ANSWER_ERRORS, REPARSE_MATERIAL_ERRORS, isRealDate, validatePendingAnswer } from './actions';
import { STAGE_DEFAULT_PAGE, pageAllowed, stageReached, type TaskStage } from './stage';
import { UrlSchema } from './primitives';
import { CHANNEL_ERRORS, PAIRING_ERRORS, PAIRING_STATUS_LABELS, executorVersionRefusal } from './channel';
import {
  CANDIDATE_SOURCE_PATTERN,
  CONFIRMATION_NO_COLUMN,
  CONFIRMATION_TABLE_COLUMNS,
  ERP_SAVED_OUTCOME_NOTICE,
  ERP_STEPS,
  FieldCandidateSchema,
  LineReviewFieldSchema,
  LineSchema,
  PHOTO_RETAKE_COPY,
  PendingItemSchema,
  REVIEW_HIGHLIGHT_COPY,
  isModelSource,
} from './snapshot';
import { KERNEL_PHASES } from './stage';

describe('整单确认表', () => {
  test('13 列的列名与顺序与内核 preparationConfirmationTable（next.mjs:522-535）逐字一致，No. 另加在最前', () => {
    expect(CONFIRMATION_TABLE_COLUMNS.join(' | ')).toBe('发票 | 项目号 | 起始日期 | 结束日期 | 住宿地/城市 | 出发点 | 目的地 | 费用分类 | 费用项目 | 发票类型 | 费用金额 | 税额 | 总额');
    expect(CONFIRMATION_TABLE_COLUMNS).toHaveLength(13);
    expect(CONFIRMATION_NO_COLUMN).toBe('No.');
  });
});

describe('契约 schema', () => {
  test('新建任务输入：只有常驻城市，去掉空白后必填', () => {
    const messages = (input: unknown) => {
      const result = CreateTaskInputSchema.safeParse(input);
      return result.success ? [] : result.error.issues.map((issue) => issue.message);
    };
    expect(messages({ homeCity: '  ' })).toEqual([CREATE_TASK_ERRORS.homeCityRequired]);
    expect(messages({ homeCity: '' })).toEqual([CREATE_TASK_ERRORS.homeCityRequired]);
    expect(messages({ homeCity: '杭州' })).toEqual([]);
    expect(CreateTaskInputSchema.parse({ homeCity: ' 上海 ' })).toEqual({ homeCity: '上海' });
    expect(isRealDate('2024-02-29')).toBe(true);
    expect(isRealDate('2026-02-29')).toBe(false);
    expect(isRealDate('2026/09/03')).toBe(false);
  });

  test('待确认项答复校验：必填、HH:MM、日期与选择', () => {
    const form = {
      kind: 'form' as const,
      fields: [
        { key: 'alightTime', label: '下车时间', placeholder: '', required: true, format: 'time' as const },
        { key: 'origin', label: '起点', placeholder: '', required: true, format: 'text' as const },
        { key: 'day', label: '日期', placeholder: '', required: false, format: 'date' as const },
      ],
      choices: [],
    };
    expect(validatePendingAnswer(form, { alightTime: '19:06', origin: ' 静安寺 ' })).toEqual({});
    expect(validatePendingAnswer(form, { alightTime: '90:60', origin: '' })).toEqual({ alightTime: PENDING_ANSWER_ERRORS.time, origin: PENDING_ANSWER_ERRORS.required });
    expect(validatePendingAnswer(form, { alightTime: '24:00', origin: 'x', day: '2026-02-30' })).toEqual({ alightTime: PENDING_ANSWER_ERRORS.time, day: PENDING_ANSWER_ERRORS.date });
    const choice = { kind: 'choice' as const, fields: [], choices: [{ key: 'exclude', label: '排除此材料' }] };
    expect(validatePendingAnswer(choice, { choice: 'exclude' })).toEqual({});
    expect(validatePendingAnswer(choice, { choice: 'nope' })).toEqual({ choice: PENDING_ANSWER_ERRORS.choice });
  });
});

describe('地址字段', () => {
  test('只收同源地址：伪协议与站外地址进不了 href / src', () => {
    const accepts = (value: string) => UrlSchema.safeParse(value).success;
    // 服务端与 mock 真正用到的形状。
    for (const good of ['/api/tasks/t1/erp-capture', 'fixtures/m09-taxi-photo.jpg', 'fixtures/print-pg1.png', 'mock/screenshot/s1']) {
      expect(accepts(good), good).toBe(true);
    }
    // 页面会把这些直接放进 href / src，伪协议就是以本源身份执行脚本。
    for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'http://evil.example.com/x', 'https://evil.example.com/x', '//evil.example.com/x']) {
      expect(accepts(bad), bad).toBe(false);
    }
    // 页面自己用 URL.createObjectURL 造的支付截图预览地址，不来自服务端。
    expect(accepts('blob:http://127.0.0.1:4319/6f1b-4c2a')).toBe(true);
  });
});

describe('报销任务阶段', () => {
  // A task at `stage` with no action admitted: the gate falls back to the stage alone.
  const at = (stage: TaskStage) => ({ stage, allowedActions: [] });

  test('页面守卫：阶段不可跳过；项目归属在整单确认之前，打印稿在确认之后，ERP 填报在去报销之后', () => {
    expect(stageReached('review', 'inventory')).toBe(true);
    expect(stageReached('upload', 'inventory')).toBe(false);
    expect(pageAllowed(at('upload'), 'inventory')).toBe(false);
    expect(pageAllowed(at('pending'), 'project')).toBe(false);
    expect(pageAllowed(at('project'), 'project')).toBe(true);
    expect(pageAllowed(at('project'), 'review')).toBe(false);
    expect(pageAllowed(at('catalog'), 'review')).toBe(true);
    expect(pageAllowed(at('review'), 'print')).toBe(false);
    expect(pageAllowed(at('actions'), 'print')).toBe(true);
    expect(pageAllowed(at('actions'), 'project')).toBe(true);
    expect(pageAllowed(at('actions'), 'erp')).toBe(false);
    expect(pageAllowed(at('erp'), 'erp')).toBe(true);
    expect(pageAllowed(at('reconcile'), 'reconcile')).toBe(true);
    expect(pageAllowed(at('done'), 'reconcile')).toBe(false);
    expect(STAGE_DEFAULT_PAGE.catalog).toBe('review');
    expect(STAGE_DEFAULT_PAGE.preparation).toBe('review');
  });

  test('页面守卫：页面上的动作被服务端接受时，页面一定开放；作废的任务只留上传页', () => {
    expect(pageAllowed({ stage: 'erp', allowedActions: [] }, 'reconcile')).toBe(false);
    expect(pageAllowed({ stage: 'erp', allowedActions: ['reconcile'] }, 'reconcile')).toBe(true);
    expect(pageAllowed({ stage: 'review', allowedActions: ['confirm_review'] }, 'review')).toBe(true);
    expect(pageAllowed({ stage: 'voided', allowedActions: ['confirm_review'] }, 'review')).toBe(false);
    expect(pageAllowed({ stage: 'voided', allowedActions: [] }, 'upload')).toBe(true);
  });
});

describe('交接文案', () => {
  test('交接步、全部写入步骤与任务列表徽标都不再说草稿', () => {
    for (const text of [...ERP_STEPS.flatMap((step) => [step.title, step.description]), ...KERNEL_PHASES]) {
      expect(text).not.toContain('草稿');
    }
  });

  test('已保存结果只陈述报销系统实际读到的保存事实', () => {
    expect(ERP_SAVED_OUTCOME_NOTICE).toContain('已保存');
    expect(ERP_SAVED_OUTCOME_NOTICE).toContain('没有读到提交、审批或付款事实');
  });
});

// ADR-0035/0037: the 本地执行器 is the only client; one that is too old is installed again from the 设置页's command.
describe('本地执行器版本太旧的拒绝文案', () => {
  test('说本地执行器，让人回设置页生成安装命令再运行一次，不提扩展', () => {
    for (const reported of ['0.9.0', null]) {
      const refusal = executorVersionRefusal(reported, '2.0.0') ?? '';
      for (const step of ['baox 本地执行器 2.0.0', '设置页', '安装命令']) expect(refusal).toContain(step);
      expect(refusal).not.toMatch(/扩展|浏览器/);
    }
  });

  test('配对与通道的文案都说本地执行器，不提扩展', () => {
    for (const text of [...Object.values(PAIRING_ERRORS), ...Object.values(PAIRING_STATUS_LABELS), ...Object.values(CHANNEL_ERRORS)]) {
      expect(text).not.toMatch(/扩展/);
    }
    expect(PAIRING_ERRORS.notPaired).toContain('本地执行器');
    expect(CHANNEL_ERRORS.badMessage).toContain('本地执行器');
  });
});

describe('字段候选来源（CANDIDATE_SOURCE_PATTERN / isModelSource）', () => {
  const candidate = (source: string) => ({
    key: 'checkIn',
    label: '入住日期',
    value: '2026-08-09',
    source,
    parserVersion: '1',
    evidence: 'explicit' as const,
    editClass: 'fact_correctable' as const,
  });

  test('接受 rule:*、model:(text|vision)/<modelId> 和 user，拒绝非法来源', () => {
    const valid = [
      'rule:vat_invoice/einvoice',
      'rule:taxi_receipt/machine_printed.year_from_suffix',
      'user',
      'model:text/qwen-plus',
      'model:vision/qwen-vl-max',
      'model:text/deepseek-ai/DeepSeek-V3:latest',
      'model:vision/gemini-2.5-flash@2026-01',
    ];
    for (const source of valid) {
      expect(CANDIDATE_SOURCE_PATTERN.test(source), source).toBe(true);
      expect(FieldCandidateSchema.safeParse(candidate(source)).success, source).toBe(true);
    }

    const invalid = [
      '',
      'model:',
      'model:text/',
      'model:vision/',
      'model:audio/whisper-1',
      'model:text/bad space',
      'model:unknown/gpt-4o',
      'rule:bad',
      'ai:gpt-4o',
    ];
    for (const source of invalid) {
      expect(CANDIDATE_SOURCE_PATTERN.test(source), source).toBe(false);
      expect(FieldCandidateSchema.safeParse(candidate(source)).success, source).toBe(false);
    }
  });

  test('isModelSource 只对合法 model:* 来源返回 true', () => {
    expect(isModelSource('model:text/qwen-plus')).toBe(true);
    expect(isModelSource('model:vision/qwen-vl-max')).toBe(true);
    expect(isModelSource('model:text/org/model:v1')).toBe(true);
    expect(isModelSource('rule:hotel_folio/labelled')).toBe(false);
    expect(isModelSource('user')).toBe(false);
    expect(isModelSource('model:text/')).toBe(false);
    expect(isModelSource('model:audio/foo')).toBe(false);
  });
});

describe('分层复核高亮与重拍提示契约 (#486)', () => {
  const baseLine = {
    lineId: 'line.m1',
    no: 1,
    voucherMaterialId: 'm1',
    invoiceLabel: '发票1',
    eventId: 'event.m1',
    date: '2026-08-09',
    endDate: '2026-08-22',
    category: { code: 'accommodation', label: '住宿' },
    description: '住宿费',
    city: '上海',
    origin: null,
    destination: null,
    route: null,
    maskedNumber: '2631************7734',
    projectCode: 'P-2307',
    projectName: '华东客户交付',
    expenseItemCode: 'FY020102',
    expenseItemName: '住宿费',
    invoiceType: '增值税发票',
    invoiceTypeSource: 'face_type_to_erp_enum',
    referenceMaterialIds: ['m2'],
    grossAmount: '3640.00',
    netAmount: '3433.96',
    taxAmount: '206.04',
  };

  test('LineSchema.reviewFields 默认为空数组并校验分层复核字段形状', () => {
    expect(LineSchema.parse(baseLine).reviewFields).toEqual([]);
    const flag = {
      lineField: 'date' as const,
      materialId: 'm2',
      fieldKey: 'checkIn',
      label: '入住日期',
      format: 'date' as const,
      reason: 'ai_fallback' as const,
    };
    expect(LineReviewFieldSchema.parse(flag)).toEqual(flag);
    expect(LineSchema.parse({ ...baseLine, reviewFields: [flag] }).reviewFields).toEqual([flag]);
    expect(LineReviewFieldSchema.safeParse({ ...flag, lineField: 'grossAmount' }).success).toBe(false);
    expect(LineReviewFieldSchema.safeParse({ ...flag, reason: 'ocr' }).success).toBe(false);
  });

  test('复核高亮、拍照重拍提示与重新识别错误文案遵守术语表且不叙述界面按钮', () => {
    expect(REVIEW_HIGHLIGHT_COPY.badge).toBe('拍照/AI 识别，请核对原件');
    for (const text of [
      REVIEW_HIGHLIGHT_COPY.badge,
      REVIEW_HIGHLIGHT_COPY.summary(2),
      PHOTO_RETAKE_COPY.unrecognised,
      PHOTO_RETAKE_COPY.missingRequired,
      PHOTO_RETAKE_COPY.validationFailure,
      ...Object.values(REPARSE_MATERIAL_ERRORS),
    ]) {
      expect(text).not.toMatch(/模型|OCR|解析器|置信度|ERP|候选|识别结果|[–—]/);
    }
    for (const text of [PHOTO_RETAKE_COPY.unrecognised, PHOTO_RETAKE_COPY.missingRequired, PHOTO_RETAKE_COPY.validationFailure]) {
      expect(text).toContain('重拍');
      expect(text).not.toContain('用 AI 重新识别');
      expect(text).not.toContain('手工补填');
    }
    for (const key of ['originalMissing', 'unconfigured', 'notApplicable', 'failed'] as const) {
      expect(REPARSE_MATERIAL_ERRORS[key]).toContain('原有读数');
    }
  });

  test('PendingItemSchema 支持可选 retakeSuggested: true 且默认省略', () => {
    const baseItem = {
      itemId: 'validation_failure.m1.dates_reversed',
      materialId: 'm1',
      title: '「水单.png」入住和离店日期颠倒',
      why: PHOTO_RETAKE_COPY.validationFailure,
      kind: 'choice' as const,
      resolver: '要你处理' as const,
      fields: [],
      choices: [{ key: 'exclude', label: '排除这份材料' }],
      allocation: null,
      screenshotGroup: null,
      manualKinds: [],
      status: 'open' as const,
      answer: null,
    };
    expect(PendingItemSchema.parse(baseItem).retakeSuggested).toBeUndefined();
    expect(PendingItemSchema.parse({ ...baseItem, retakeSuggested: true }).retakeSuggested).toBe(true);
    expect(PendingItemSchema.safeParse({ ...baseItem, retakeSuggested: false }).success).toBe(false);
  });
});
