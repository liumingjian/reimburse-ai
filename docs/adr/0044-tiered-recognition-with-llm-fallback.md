# Tiered recognition: generic local rules plus on-demand LLM/VLM fallback

**Status: accepted (2026-12-04).** Amends [ADR-0017](0017-rule-parsers-by-kind-and-layout.md) and [standalone-app.md](../design/standalone-app.md).

**Amended by [ADR-0045](0045-vat-einvoice-default-hospitality.md) (2026-12-05).** Anchored L2 `vat_invoice` repair accepts any valid item name (defaulting non-accommodation, non-transport items to 招待费) while keeping unanchored `vat_invoice` / `rail_ticket` classification strictly forbidden.

Per-vendor layout parsers cannot exhaustively cover long-tail ride-hailing platforms (`ride_itinerary`) or diverse hotel chains and independent hotels (`hotel_folio`). On-site printed paper folios uploaded as mobile photos also fail local PP-OCRv4 and strict geometric label rules when skewed, dimly lit, creased, or faintly printed. At the same time, running an external multimodal model on every uploaded file is too slow, too costly, and weakens determinism on the 80–90% of materials that follow standard formats.

## Decision

- **Three-tier recognition funnel (L1 → L2 → L3).**
  - **L1 — Deterministic local parsers** handle standard materials in milliseconds at zero API cost. To preserve ADR-0017's no-first-match invariant without letting generic rules collide with exact layouts, L1 dispatches in two explicit priority bands:
    1. *Exact layouts* run first (`einvoice`, `12306`, `amap`, `didi`, `baidu`, `ruqi`, etc.). Exactly one match parses; multiple matches still raise `ambiguous`.
    2. *Generic rule parsers* run **only when zero exact layouts match** (ambiguity within the generic band still blocks). This band adds a header-driven generic `ride_itinerary` table parser (synonym column headers gated by strict count, sequence, date, and cent-exact total conservation) and an upgraded `hotel_folio/labelled` parser (wider hotel label vocabulary, timestamped dates, range-in-one-field support).
    - **Photo and scanned-PDF pipeline upgrades in L1:** add small-angle deskew, 180° orientation detection, and shadow/thermal-contrast preprocessing before local OCR; rasterise image-only/scanned PDFs (empty text layer) into the image pipeline instead of returning empty text.
  - **L2 — On-demand concurrent LLM/VLM fallback (`model:*`)** handles the long-tail ~10–20% of materials that L1 cannot reliably read.
    - **Single-material escalation triggers.** L2 runs strictly per material (never using cross-material context) when any of four conditions holds: (1) L1 returns `unrecognised`; (2) required slots are missing; (3) deterministic validation fails; or (4) on a photo, any key field (`checkIn`, `checkOut`, `folioTotal`, `totalAmount`, `travelDate`, `invoiceNumber`, `paidAmount`) is backed by a low-confidence OCR observation (threshold `< 0.90`). Users also get a per-material manual 「用 AI 重新识别」 action.
    - **Modality routing and privacy.** Clean text-layer PDFs go to a fast lightweight text model (masking 11-digit mobile numbers before sending). Photos, scanned PDFs, and low-quality OCR images go directly to a multimodal VLM with the cropped original image; no pixel-level image PII masking is attempted.
    - **Integration, caching, concurrency, and degradation.** The server calls a configurable OpenAI-compatible HTTP API with separate `text_model` and `vision_model` settings (expected to use a paid zero-training-retention channel), per-request timeouts, bounded concurrency (3–4 in flight per inventory run), and content-addressed result reuse keyed by `(blob_sha256, parser/prompt version, model id)` so adding one file never re-invokes L2 on unchanged materials (explicit manual retry bypasses the cache). When unconfigured, timed out, or unavailable, recognition degrades cleanly to L1 plus manual fill.
  - **L3 — Independent deterministic judge.** Model outputs are strictly 字段候选 (`model:*`) with verbatim source quotes and pass through the exact same deterministic checks (cent-exact leg sum conservation, `checkIn <= checkOut`, date validity, invoice occupancy).
    - **Zero answer leakage:** paired invoice totals or task-level expected values are never included in the L2 prompt.
    - **No guessing (宁缺毋猜):** unreadable, blurry, or obscured fields stay empty and prompt retake or [ADR-0043](0043-reference-materials-are-optional.md) manual entry rather than emitting low-certainty guesses. L2 follows the same city-evidence rule as deterministic rules (see [baidu-ruqi-itineraries.md](../design/baidu-ruqi-itineraries.md)): extract city only when explicitly printed in a city column or municipal prefix, never infer city from landmarks.
- **Scope and invoice safety boundary.**
  - Primary targets are cross-platform `ride_itinerary` (PDF, scanned PDF, screenshot/photo) and cross-brand `hotel_folio` (PDF, scanned PDF, photo). The upgraded photo pipeline and L2 image fallback also benefit `dining_receipt`, `payment_screenshot`, and `taxi_receipt`. Fragmented ride-hailing app order detail/list screenshots remain out of scope as `ride_itinerary`. Single file = single material remains in force; stitching multi-page paper folios photographed as separate images is deferred.
  - L2 may independently classify and extract reference materials (`ride_itinerary`, `hotel_folio`, `dining_receipt`, `payment_screenshot`) and photographed `taxi_receipt`. For `vat_invoice`, L2 VLM may only repair missing or unconserved fields on a photo/scanned invoice that L1 or its QR code has already anchored as `vat_invoice`; **L2 must never classify an unrecognised document as `vat_invoice` or `rail_ticket`**, preventing non-invoices from entering ERP import and causing irreversible 收票占用.
- **Editability and layered review.**
  - Every `model:*` face fact is `fact_correctable` (never `fact_locked`), even when extracted from a PDF text layer.
  - Hard conservation and logic failures still block. Fields without cross-voucher verification (such as hotel stay dates or ride origins/destinations) extracted via photo OCR or L2 are highlighted in 整单明细确认 for side-by-side original review and inline correction, without introducing per-material blocking popups.
- **Deferred: self-learning and rule promotion.**
  - Automatic or admin-approved distillation of confirmed L2 extractions into declarative L1 rules is explicitly deferred to a future iteration. Existing append-only SQLite facts (`parse_result` alongside `user` corrections) already preserve the model-versus-human delta for future offline analysis without adding runtime learning complexity now.

## Considered Options

- **Pure local CPU expansion without LLM.** Upgrading OCR preprocessing and adding generic table/label rules improves coverage, but irregular independent-hotel folios and creased thermal photos still hit a hard accuracy ceiling on the 8-core, 14 GiB CPU-only intranet host (`10.250.0.222`).
- **VLM-first for all itineraries and photos.** Simpler than maintaining generic L1 rules, but adds multi-second latency and continuous API cost to the 80–90% regular cases that deterministic rules handle cleanly in milliseconds.
- **Online auto-learning of declarative rules from confirmed L2 tasks.** Accelerates repeat vendors immediately, but non-conserved fields such as hotel check-in/check-out dates carry a silent misbinding risk (for example, binding a booking date that happened to match check-in on the first stay). Deferred until carefully scoped and verified.

## Consequences

- `GLOSSARY.md` adds 模型兜底 and extends 字段候选, 版式, 解析器, and 票面事实 to distinguish `rule:*` (exact and generic deterministic parsers), `model:*` (L2 fallback, always `fact_correctable`), and `user`.
- `docs/design/standalone-app.md` lifts the strict 「不调用大模型」 constraint solely for optional L2 fallback; the task state machine, deterministic checks, confirmation, printing, and ERP execution remain strictly Agent-free and deterministic.
- Processing configured L2 fallback materials permits outbound HTTPS calls to the configured OpenAI-compatible endpoint (revising the strict offline processing rule recorded in superseded ADR-0013), while L1-resolved materials never leave the intranet host.
- `server/src/quality/private-gate.ts` will need reporting for L1 local hit rate, L1+L2 end-to-end field accuracy, and per-material latency on real photos and long-tail itineraries before shipping L2 into production.
