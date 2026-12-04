import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkHotelFolio,
  checkPaymentScreenshot,
  checkTaxiReceipt,
  checkVatInvoice,
  hotelFolioStayFindings,
  isVatAmountConserved,
} from './validators';

const PARSE_DIR = fileURLToPath(new URL('.', import.meta.url));

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'snapshots' || entry.name === 'testing') continue;
      out.push(...walkSourceFiles(full));
    } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('parse layering & shared validators', () => {
  it('never imports kind-policy from any non-test module under server/src/parse/', () => {
    const offenders = walkSourceFiles(PARSE_DIR).filter((file) =>
      /\bfrom\s+['"][^'"]*kind-policy['"]/.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('validates VAT invoice numbers and cent-exact amount conservation', () => {
    expect(checkVatInvoice({ invoiceNumber: '26312000000104412931', netAmount: '31.55', taxAmount: '0.95', totalAmount: '32.50' })).toBeNull();
    expect(checkVatInvoice({ invoiceNumber: '12345' })).toBe('发票号码应为 20 位数字。');
    expect(checkVatInvoice({ netAmount: '31.55', taxAmount: '0.95', totalAmount: '32.51' })).toContain('对不上');
    expect(isVatAmountConserved({ netAmount: '31.55', taxAmount: '0.95', totalAmount: '32.50' })).toBe(true);
    expect(isVatAmountConserved({ netAmount: '31.55', taxAmount: '0.95', totalAmount: '32.51' })).toBe(false);
    expect(isVatAmountConserved({ netAmount: '31.55', totalAmount: '32.50' })).toBe(false);
  });

  it('validates taxi receipt invoice code (10 or 12 digits) and invoice number (8 digits)', () => {
    expect(checkTaxiReceipt({ invoiceCode: '131002325021', invoiceNumber: '04213377' })).toBeNull();
    expect(checkTaxiReceipt({ invoiceCode: '1310023250', invoiceNumber: '04213377' })).toBeNull();
    expect(checkTaxiReceipt({ invoiceCode: '12345' })).toBe('发票代码应为 10 或 12 位数字。');
    expect(checkTaxiReceipt({ invoiceNumber: '123' })).toBe('发票号码应为 8 位数字。');
  });

  it('validates payment screenshot positive amount and clock time', () => {
    expect(checkPaymentScreenshot({ amount: '178.48', payTime: '13:01:12' })).toBeNull();
    expect(checkPaymentScreenshot({ amount: '178.48', payTime: '09:30' })).toBeNull();
    expect(checkPaymentScreenshot({ amount: '0.00' })).toBe('支付金额应大于 0。');
    expect(checkPaymentScreenshot({ amount: '-10.00' })).toBe('支付金额应大于 0。');
    expect(checkPaymentScreenshot({ payTime: '25:00' })).toContain('支付时间应写成');
  });

  it('validates hotel folio date order, nights format, and dynamic stay findings', () => {
    expect(checkHotelFolio({ checkIn: '2026-08-09', checkOut: '2026-08-12', nights: '3' })).toBeNull();
    expect(checkHotelFolio({ checkIn: '2026-08-12', checkOut: '2026-08-09' })).toBe('离店日期 2026-08-09 不能早于入住日期 2026-08-12。');
    expect(checkHotelFolio({ checkIn: '2026-08-09', checkOut: '2026-08-12', nights: 'abc' })).toBe('天数应为非负整数。');

    expect(hotelFolioStayFindings({ checkIn: '2026-08-09', checkOut: '2026-08-12', nights: '3' })).toEqual([]);
    expect(hotelFolioStayFindings({ checkIn: '2026-08-09', checkOut: '2026-08-09' })).toEqual([
      expect.objectContaining({ kind: 'advisory', code: 'same_day_stay' }),
    ]);
    expect(hotelFolioStayFindings({ checkIn: '2026-08-12', checkOut: '2026-08-09', nights: '3' })).toEqual([
      expect.objectContaining({ kind: 'validation', code: 'dates_reversed' }),
      expect.objectContaining({ kind: 'validation', code: 'nights_mismatch' }),
    ]);
    expect(hotelFolioStayFindings({ checkIn: '2026-08-10', checkOut: '2026-08-22', nights: '13' })).toEqual([
      expect.objectContaining({
        kind: 'validation',
        code: 'nights_mismatch',
        message: '入住 2026-08-10 到离店 2026-08-22 是 12 晚，结账单写的是 13 晚。',
      }),
    ]);
  });
});
