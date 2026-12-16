import { expect, it } from 'vitest';
import { CATEGORIES, explicitVatItemCategory, isDiningVatItem, vatItemCategory } from './slots';

it('maps printed parent-class dining descriptions to explicit hospitality (#370)', () => {
  for (const item of ['*生产生活服务*餐饮服务', '*生产生活服务*餐费', '*生产生活服务*餐饮费', '*生产生活服务*餐费（招待）']) {
    expect(explicitVatItemCategory(item)).toBe(CATEGORIES.hospitality);
    expect(vatItemCategory(item)).toBe(CATEGORIES.hospitality);
    expect(isDiningVatItem(item)).toBe(true);
  }
});

it('maps printed parent-class accommodation descriptions to explicit accommodation', () => {
  for (const item of [
    '*生产生活服务*住宿费',
    '*生产生活服务*住宿服务',
    '*生产生活服务*预订住宿费',
    '*生产生活服务*代订住宿费',
    '*生产生活服务*住宿服务（房费）',
  ]) {
    expect(explicitVatItemCategory(item)).toBe(CATEGORIES.accommodation);
    expect(vatItemCategory(item)).toBe(CATEGORIES.accommodation);
    expect(isDiningVatItem(item)).toBe(false);
  }
});

it('maps printed parent-class passenger transport and ride-booking descriptions to explicit city transport', () => {
  for (const item of [
    '*生产生活服务*代订车服务费',
    '*生产生活服务*代订车费',
    '*生产生活服务*代订车服务',
    '*生产生活服务*预订车服务费',
    '*生产生活服务*预订车费',
    '*生产生活服务*代订用车服务费',
    '*生产生活服务*预订用车费',
    '*生产生活服务*代订网约车服务费',
    '*生产生活服务*网约车服务费',
    '*生产生活服务*打车费',
    '*生产生活服务*出租车服务费',
    '*生产生活服务*客运服务费',
    '*生产生活服务*代订车服务费（网约车）',
  ]) {
    expect(explicitVatItemCategory(item)).toBe(CATEGORIES.city_transport);
    expect(vatItemCategory(item)).toBe(CATEGORIES.city_transport);
    expect(isDiningVatItem(item)).toBe(false);
  }
});

it.each([
  '餐饮设备维修',
  '餐饮服务设备',
  '住宿设备维修',
  '住宿服务设备',
  '餐具',
  '保洁服务',
  '会议费',
  '预订服务费',
  '代订服务费',
  '代订车位费',
  '代订车票',
  '代订车票服务费',
  '代订车服务设备',
  '网约车服务设备',
  '租车费',
  '停车费',
  '洗车服务',
  '修车费',
  '代驾服务费',
])(
  'defaults non-accommodation, non-transport, non-dining parent-class %s to hospitality without treating it as explicit dining (ADR-0045)',
  (description) => {
    const item = `*生产生活服务*${description}`;
    expect(explicitVatItemCategory(item)).toBeNull();
    expect(isDiningVatItem(item)).toBe(false);
    expect(vatItemCategory(item)).toBe(CATEGORIES.hospitality);
  },
);

it('defaults other non-transport, non-accommodation tax classes to hospitality without requiring dining receipts (ADR-0045)', () => {
  for (const item of ['*酒*习酒君品酱香型白酒', '*食品*茶叶礼盒', '*办公用品*文具', '*经纪代理服务*平台服务费', '*交通运输服务*货物运输费']) {
    expect(explicitVatItemCategory(item)).toBeNull();
    expect(isDiningVatItem(item)).toBe(false);
    expect(vatItemCategory(item)).toBe(CATEGORIES.hospitality);
  }
  expect(vatItemCategory('')).toBeNull();
  expect(vatItemCategory(undefined)).toBeNull();
});

it('preserves direct dining, accommodation, and passenger transport classifications', () => {
  expect(explicitVatItemCategory('*住宿服务*住宿费')).toBe(CATEGORIES.accommodation);
  expect(isDiningVatItem('*住宿服务*住宿费')).toBe(false);
  expect(explicitVatItemCategory('*餐饮服务*餐费')).toBe(CATEGORIES.hospitality);
  expect(isDiningVatItem('*餐饮服务*餐费')).toBe(true);
  expect(explicitVatItemCategory('*运输服务*客运服务费')).toBe(CATEGORIES.city_transport);
  expect(explicitVatItemCategory('*交通运输服务*客运服务费')).toBe(CATEGORIES.city_transport);
  expect(isDiningVatItem('*运输服务*客运服务费')).toBe(false);
});
