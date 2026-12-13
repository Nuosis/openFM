// $orderby comparison. Empty values (and stored scalar date '?') sort first ascending; ROWID breaks ties. Text sorts as FileMaker Server 21's English
// index order was observed: trailing spaces are ignored except as a final tie-break, upper case sorts before lower case,
// punctuation is significant (oracle r0/S1-03 row 44, City desc: "victoria" > "Victoria " > "Victoria"; r0/S1-05
// row 5: "Kid of 1.5" < "Kid of 111"). Other index languages: NOT ASSESSED.
import { compareDecimal } from '../native/values.ts';
import type { NativeRecord } from '../native/types.ts';
import type { OrderTerm } from './ast.ts';
import { fieldScalar, isUnparsedQuestionDate, temporalKey, type Scalar } from './evaluate.ts';

const NULL_SCALAR: Scalar = { kind: 'null', v: null };
const orderScalar = (record: NativeRecord, prop: NonNullable<OrderTerm['prop']>): Scalar =>
  isUnparsedQuestionDate(record, prop) ? NULL_SCALAR : fieldScalar(record, prop);

export const collator = new Intl.Collator('en', { sensitivity: 'variant', numeric: false });
const sortCollator = new Intl.Collator('en', { sensitivity: 'variant', numeric: false, caseFirst: 'upper' });
const trimEnd = (v: string) => v.replace(/ +$/, '');
export const compareText = (a: string, b: string): number => sortCollator.compare(trimEnd(a), trimEnd(b)) || sortCollator.compare(a, b);

export function recordComparator(terms: OrderTerm[]): (a: NativeRecord, b: NativeRecord) => number {
  return (a, b) => {
    for (const t of terms) {
      let c: number;
      if (t.rowmodid) {
        if (a.modId === undefined || b.modId === undefined) throw new Error('ROWMODID sort reached an unvalidated record');
        c = a.modId - b.modId;
      }
      else if (!t.prop) c = a.id - b.id;
      else {
        const x = orderScalar(a, t.prop);
        const y = orderScalar(b, t.prop);
        if (x.v === null || y.v === null) c = x.v === y.v ? 0 : x.v === null ? -1 : 1;
        else if (x.kind === 'number') c = compareDecimal(x.v as string, y.v as string);
        else if (x.kind === 'string') c = compareText(x.v as string, y.v as string);
        else {
          const kx = temporalKey(x), ky = temporalKey(y);
          c = kx === ky ? 0 : kx < ky ? -1 : 1;
        }
      }
      if (c) return t.desc ? -c : c;
    }
    return a.id - b.id;
  };
}
