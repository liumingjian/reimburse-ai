import { expect, it } from 'vitest';
import { CATEGORIES, vatItemCategory } from './slots';

it('maps printed parent-class dining descriptions to hospitality (#370)', () => {
  expect(vatItemCategory('*生产生活服务*餐饮服务')).toBe(CATEGORIES.hospitality);
  expect(vatItemCategory('*生产生活服务*餐费')).toBe(CATEGORIES.hospitality);
  expect(vatItemCategory('*生产生活服务*餐饮费')).toBe(CATEGORIES.hospitality);
  expect(vatItemCategory('*生产生活服务*餐费（招待）')).toBe(CATEGORIES.hospitality);
});

it('maps printed parent-class accommodation descriptions to accommodation', () => {
  expect(vatItemCategory('*生产生活服务*住宿费')).toBe(CATEGORIES.accommodation);
  expect(vatItemCategory('*生产生活服务*住宿服务')).toBe(CATEGORIES.accommodation);
  expect(vatItemCategory('*生产生活服务*预订住宿费')).toBe(CATEGORIES.accommodation);
  expect(vatItemCategory('*生产生活服务*代订住宿费')).toBe(CATEGORIES.accommodation);
  expect(vatItemCategory('*生产生活服务*住宿服务（房费）')).toBe(CATEGORIES.accommodation);
});

it.each(['餐饮设备维修', '餐饮服务设备', '住宿设备维修', '住宿服务设备', '餐具', '保洁服务', '会议费', '预订服务费'])(
  'does not infer accommodation or dining from parent-class %s',
  (description) => {
    expect(vatItemCategory(`*生产生活服务*${description}`)).toBeNull();
  },
);

it('preserves direct dining and accommodation classifications', () => {
  expect(vatItemCategory('*住宿服务*住宿费')).toBe(CATEGORIES.accommodation);
  expect(vatItemCategory('*餐饮服务*餐费')).toBe(CATEGORIES.hospitality);
});
