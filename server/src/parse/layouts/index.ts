import type { Layout } from '../layout';
import { amapItinerary } from './amap-itinerary';
import { didiItinerary } from './didi-itinerary';
import { baiduItinerary } from './baidu-itinerary';
import { ruqiItinerary } from './ruqi-itinerary';
import { genericItinerary } from './generic-itinerary';
import { einvoice } from './einvoice';
import { diningReceipt } from './dining-receipt';
import { labelled } from './labelled';
import { paymentScreenshot } from './payment-screenshot';
import { rail12306 } from './rail12306';
import { machinePrinted } from './taxi';

// The 版式 (layout) registry (ADR-0017, amended by ADR-0044). Dispatch evaluates exact layouts first, then generic
// rule parsers only when zero exact layouts match. Within a band, order carries no meaning: more than one match raises
// an ambiguity pending item, never a silent first-match win.
export const LAYOUTS: readonly Layout[] = [
  einvoice,
  rail12306,
  amapItinerary,
  didiItinerary,
  baiduItinerary,
  ruqiItinerary,
  { ...labelled, band: 'generic' },
  genericItinerary,
  machinePrinted,
  paymentScreenshot,
  diningReceipt,
];
