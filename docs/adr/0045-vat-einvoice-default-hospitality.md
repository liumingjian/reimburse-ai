# Generic VAT e-invoice recognition and default hospitality categorisation

**Status: accepted (2026-12-05).** Amends [ADR-0017](0017-rule-parsers-by-kind-and-layout.md), [ADR-0006](0006-category-derived-project-chosen.md), [ADR-0043](0043-reference-materials-are-optional.md), [ADR-0044](0044-tiered-recognition-with-llm-fallback.md), and [standalone-app.md](../design/standalone-app.md).

Under ADR-0017, `vat_invoice/einvoice` gated layout recognition on a narrow 税收分类 (tax class) allowlist (`住宿服务`, `运输服务`, `餐饮服务`, and guarded subsets of `生产生活服务` and `交通运输服务`). Real reimbursement batches routinely include valid national 全电发票 (fully digitalised VAT e-invoices) under other tax classes such as `*酒*`, `*食品*`, or `*办公用品*` for client hospitality. Rejecting them as `unrecognised` threw away 11 readable face fields, QR cross-checks, and 20-digit 发票占用 (invoice occupancy) duplicate detection, forcing full manual transcription or exclusion.

## Decision

- **Decouple format recognition from expense categorisation.** `vat_invoice/einvoice` recognises any valid national 全电发票 on its statutory face anchors alone (`电子发票(增值税专用发票|普通发票)` title and 20-digit `发票号码`), never by gating on an item-category allowlist. The same applies to anchored L2 OCR repair in `vat_invoice`: L2 still must never independently classify an unrecognised document as `vat_invoice` (preserving ADR-0044's invoice safety boundary), but once L1 or a valid 全电 QR anchors a photo/scan as `vat_invoice`, L2 does not reject non-allowlist tax classes.
- **Generic VAT e-invoice table & multi-page parsing.** `vat_invoice/einvoice` handles real Golden Tax Phase IV PDF layouts generally:
  - Split/overlapping `税率/征收率` headers (e.g. `"税率  征收率"` with an overlapping `"/"` run, or `"税率"`/`"征收率"` when no combined header exists), computing each column's right edge as the maximum across its observations so rate cells never bleed into `金额` and break row conservation.
  - Multi-line wrapped `项目名称` cells of 3 or more lines by advancing the item row's bottom baseline as each continuation line attaches.
  - Multi-page 全电发票: `价税合计（小写）` scans all pages, and the goods table continues across `小计` and repeated `项目名称` headers until the final `合计` row.
  - Tax-exempt / non-taxable `***` printed in the `税额` column is read as `0.00` tax while keeping exact-cent `net + tax = total` conservation enforced (no amount is ever back-calculated).
- **Default 费用类别 (expense category) is 招待费 (`hospitality`).** Explicit accommodation (`*住宿服务*`, `*生产生活服务*住宿...`) and passenger transport (`*运输服务*`, `*交通运输服务*客运/网约车/出租车/...`) keep their exact rules and always take precedence when selecting `itemName` on a multi-row invoice (so bundled fee rows like `*经纪代理服务*平台服务费` stay advisory `bundled_items` rather than overriding a ride or hotel invoice). Every other valid VAT e-invoice item defaults deterministically to 招待费 (`hospitality` → ERP `FY009001`).
- **餐饮小票 pairing stays scoped to explicit dining invoices.** Only explicit dining invoices (`*餐饮服务*` and `*生产生活服务*餐饮服务/餐饮费/餐费`) require or pair with 餐饮小票 (`dining_receipt`). Other VAT e-invoices that default to 招待费 (such as `*酒*`, `*食品*`, or `*办公用品*`) form their 招待费 candidate line directly from the invoice's `issueDate` and amounts without raising `dining_receipt_missing`.
- **Clearer dining absence confirmation.** On explicit dining invoices, missing-receipt and mismatched-receipt pending items both use 「确认没有小票」 and 「补充小票」 (matching `GLOSSARY.md`'s 餐饮小票 instead of the generic 「账单」), and `dining_amount_mismatch` also offers 「确认没有小票」 / 「手工填写」 so an unrelated unpaired receipt in the same batch never blocks confirming that a specific dining invoice has no receipt.

## Considered Options

- **Keep expanding the tax-class allowlist.** Every new real-world hospitality item (`*酒*`, `*食品*`, `*茶叶*`, `*水果*`, `*日用百货*`) would cause another false `unrecognised` failure in production.
- **Recognise any 全电发票 and raise a blocking category-selection pending item for unmapped tax classes.** Adds an extra user decision on every non-transport, non-accommodation invoice when company practice here routes all such invoices to 招待费 (`FY009001`). If more ERP expense items are added later, this fallback can be narrowed to specific categories without changing format recognition.
- **Require 餐饮小票 on all 招待费 invoices.** Non-restaurant hospitality purchases (such as liquor or gift invoices) do not come with a restaurant 餐饮小票 and should not ask employees for an 「实际用餐日期」.

## Consequences

- `fixture-m12-office-supplies-invoice` (`*办公用品*文具`) is now a recognised `vat_invoice/einvoice` defaulting to 招待费 (`hospitality`) rather than an unrecognised material; tests covering unrecognised-document flows use a genuinely non-invoice document instead.
- `server/src/parse/slots.ts` distinguishes `explicitVatItemCategory()` (accommodation, passenger transport, explicit dining) and `isDiningVatItem()` from `vatItemCategory()` (which defaults any other non-empty item to `hospitality`).
- `vat_invoice/einvoice` bumps its `parserVersion` from `'4'` to `'5'`.
