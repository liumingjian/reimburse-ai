import type { ParseDoc, TextObservation } from './doc';
import { ocrImage } from './ocr';
import { pdfDoc, renderPdfPages } from './pdf';
import { decodeImageFile } from './qr';
import { OcrFailedError, reasonOf, UnreadableDocumentError, type DocReaders } from './readers';

// The production `DocReaders` (`readers.ts`): the only adapter that constructs the PDF, OCR and QR engines. The parse
// worker, the inline executor, the private-corpus gate and the probe use it.

// pdfjs's exceptions for a file that is not a readable PDF (corrupt, encrypted, not really a PDF).
const UNREADABLE_PDF = new Set(['InvalidPDFException', 'PasswordException', 'FormatError', 'MissingPDFException']);

async function readPdf(bytes: Uint8Array): Promise<ParseDoc> {
  let doc: ParseDoc;
  try {
    doc = await pdfDoc(bytes);
  } catch (error) {
    if (error instanceof Error && UNREADABLE_PDF.has(error.name)) throw new UnreadableDocumentError(reasonOf(error));
    throw error;
  }
  // Clean text-layer PDFs stay untouched and zero-OCR.
  if (doc.observations.length > 0) return doc;

  // Image-only / scanned PDF: rasterise each page and run the image pipeline (OCR + QR).
  let pageImages: Uint8Array[];
  try {
    pageImages = await renderPdfPages(bytes);
  } catch (error) {
    if (error instanceof Error && UNREADABLE_PDF.has(error.name)) throw new UnreadableDocumentError(reasonOf(error));
    throw new OcrFailedError(reasonOf(error));
  }

  const observations: TextObservation[] = [];
  const seenCodes = new Set(doc.codes);
  const codes = [...doc.codes];

  for (let i = 0; i < pageImages.length; i += 1) {
    const page = i + 1;
    const png = pageImages[i];
    if (!png) continue;
    const [pageObservations, pageCodes] = await Promise.all([
      ocrImage(png).catch((error: unknown) => {
        throw new OcrFailedError(reasonOf(error));
      }),
      decodeImageFile(png).catch(() => []),
    ]);
    for (let n = 0; n < pageObservations.length; n += 1) {
      const obs = pageObservations[n];
      if (obs) observations.push({ ...obs, id: `p${page}.${n}`, page });
    }
    for (const code of pageCodes) {
      if (!seenCodes.has(code)) {
        seenCodes.add(code);
        codes.push(code);
      }
    }
  }

  return { mediaType: 'image', scanned: true, pageCount: doc.pageCount, observations, codes };
}

// A photo: text observations from the in-process OCR (`ocr.ts`, loaded on the first image), plus its QR codes.
async function readImage(bytes: Uint8Array): Promise<ParseDoc> {
  const [observations, codes] = await Promise.all([
    ocrImage(bytes).catch((error: unknown) => {
      throw new OcrFailedError(reasonOf(error));
    }),
    decodeImageFile(bytes).catch(() => []),
  ]);
  return { mediaType: 'image', pageCount: 1, observations, codes };
}

export const productionReaders: DocReaders = { pdf: readPdf, image: readImage };
