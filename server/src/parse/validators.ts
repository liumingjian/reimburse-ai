import { daysBetween, slotCents } from '../money-date';
import type { Finding } from './layout';

// Pure deterministic field validation predicates shared between recognition (`server/src/parse/**`) and downstream
// kind policy / inventory projection (`kind-policy.ts`, `inventory-view.ts`). Living here enforces the one-way
// layering rule documented in `slots.ts`: `kind-policy.ts` imports from `parse/`, never vice versa.

export function isVatAmountConserved(values: Readonly<Record<string, string>>): boolean {
  const [n, t, g] = [slotCents(values['netAmount']), slotCents(values['taxAmount']), slotCents(values['totalAmount'])];
  return n !== null && t !== null && g !== null && n + t === g;
}

export function checkVatInvoice(values: Readonly<Record<string, string>>): string | null {
  const number = values['invoiceNumber'];
  if (number && !/^\d{20}$/.test(number)) return '发票号码应为 20 位数字。';
  const [net, tax, total] = [values['netAmount'], values['taxAmount'], values['totalAmount']];
  const [n, t, g] = [slotCents(net), slotCents(tax), slotCents(total)];
  if (n !== null && t !== null && g !== null && n + t !== g) {
    return `不含税金额 ${net} 加税额 ${tax} 与价税合计 ${total} 对不上。系统不会倒算或调整任何金额，请对照原件重新填写。`;
  }
  return null;
}

export function checkTaxiReceipt(values: Readonly<Record<string, string>>): string | null {
  const { invoiceCode, invoiceNumber } = values;
  if (invoiceCode && !/^(?:\d{10}|\d{12})$/.test(invoiceCode)) return '发票代码应为 10 或 12 位数字。';
  if (invoiceNumber && !/^\d{8}$/.test(invoiceNumber)) return '发票号码应为 8 位数字。';
  return null;
}

export function checkPaymentScreenshot(values: Readonly<Record<string, string>>): string | null {
  const { amount, payTime } = values;
  if (amount !== undefined && (slotCents(amount) ?? 0) <= 0) return '支付金额应大于 0。';
  if (payTime && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(payTime)) return '支付时间应写成 时:分 或 时:分:秒，例如 13:01:12。';
  return null;
}

export function checkHotelFolio(values: Readonly<Record<string, string>>): string | null {
  const { checkIn, checkOut, nights } = values;
  if (checkIn && checkOut && checkOut < checkIn) return `离店日期 ${checkOut} 不能早于入住日期 ${checkIn}。`;
  if (nights !== undefined && nights !== '' && !/^\d+$/.test(nights)) return '天数应为非负整数。';
  return null;
}

// Stay-date findings owned jointly by `hotel_folio/labelled`, L2 `hotel_folio` judge, and post-edit `inventory-view.ts`.
export const HOTEL_STAY_FINDING_CODES: ReadonlySet<string> = new Set(['same_day_stay', 'dates_reversed', 'nights_mismatch']);

export function hotelFolioStayFindings(values: Readonly<Record<string, string>>): Finding[] {
  const findings: Finding[] = [];
  const checkIn = values['checkIn'];
  const checkOut = values['checkOut'];
  const nightsText = values['nights'];
  if (checkIn && checkOut && checkIn === checkOut) {
    findings.push({ kind: 'advisory', code: 'same_day_stay', message: `入住与离店同日（${checkIn}），可能为凌晨入住，请核对原件。` });
  }
  if (checkIn && checkOut && checkOut < checkIn) {
    findings.push({ kind: 'validation', code: 'dates_reversed', message: `离店日期 ${checkOut} 早于入住日期 ${checkIn}，日期颠倒。` });
  }
  const nights = nightsText !== undefined && /^\d+$/.test(nightsText) ? Number(nightsText) : null;
  if (checkIn && checkOut && nights !== null && daysBetween(checkIn, checkOut) !== nights) {
    findings.push({
      kind: 'validation',
      code: 'nights_mismatch',
      message: `入住 ${checkIn} 到离店 ${checkOut} 是 ${daysBetween(checkIn, checkOut)} 晚，结账单写的是 ${nights} 晚。`,
    });
  }
  return findings;
}
