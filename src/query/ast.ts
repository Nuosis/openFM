// Typed OData query AST. No SQL and no Store types cross this boundary.
import type { NavProp, Prop } from '../odata/metadata.ts';

export type Kind = 'string' | 'number' | 'date' | 'time' | 'timestamp' | 'bool' | 'null';

export type Expr =
  | { k: 'or' | 'and'; a: Expr; b: Expr }
  | { k: 'not'; a: Expr }
  | { k: 'cmp'; op: 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le'; a: Expr; b: Expr }
  | { k: 'in'; a: Expr; list: Expr[] }
  | { k: 'call'; fn: string; args: Expr[]; kind: Kind }
  | { k: 'prop'; prop: Prop; kind: Kind }
  | { k: 'rowid'; kind: 'number' }
  | { k: 'lit'; kind: Kind; v: string | boolean | null }
  | { k: 'arith'; op: 'add' | 'sub' | 'mul' | 'div' | 'mod'; a: Expr; b: Expr; kind: 'number' }
  /** Nav/any(x: pred) and Nav/all(x: pred) over the related records of the current record. */
  | { k: 'lambda'; all: boolean; nav: NavProp; pred?: Expr; kind: 'bool' };

export interface OrderTerm {
  /** Property, or undefined for ROWID (or ROWMODID when rowmodid is set). */
  prop?: Prop;
  rowmodid?: boolean;
  desc: boolean;
}

export interface Expansion {
  nav: NavProp;
  plan: QueryPlan;
  /** The nested options as given (lower-cased keys), replayed on the navigation path for continuation links. */
  options: Map<string, string>;
}

export interface QueryPlan {
  filter?: Expr;
  orderby: OrderTerm[];
  /** Properties to return; `rowid` whether ROWID is selected explicitly. */
  select: Prop[];
  rowid: boolean;
  /** ROWMODID selected explicitly. */
  rowmodid: boolean;
  /** $select given (context URL lists the selection). */
  selected: boolean;
  top?: number;
  skip: number;
  count: boolean;
  expand: Expansion[];
  /** Offset carried by a $skiptoken continuation, and the generation it was issued for. */
  continuation?: { generation: string; offset: number };
}

export class QueryError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const bad = (message: string, code = '8310') => new QueryError(400, code, message);
export const unsupported = (message: string) => new QueryError(501, '3', message);
