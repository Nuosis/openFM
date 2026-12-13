// Account status (key 10): a DBDateTimeKey whose microseconds carry status bits (0x80000 disabled, 0x40000 must change).
// Implementation: vendor/fm-auth/account-status.mjs (from the handoff's unreviewed patch).
//
// Reconciliation (R1, 2026-12-10): the reader's schema.ts substring heuristic (k10 contains "635399" => inactive) and
// this structured decoder agree on every observed account: NativeCore/NativeOther (disabled_reader and [Guest]
// disabled; others active), Charts and Flicks (tool_admin, tool-full-access, [Guest] disabled; matches the Flicks DDR).
// FMDeveloperTool 21.1.1 returned (210) for disabled_reader. The structured decoder is adopted; the substring
// heuristic is not used. Any decode error denies sign-in. must-change and expiry have no native fixture yet (R1 open).
// @ts-ignore -- untyped .mjs
import { decodeAccountStatus as decode } from '../../vendor/fm-auth/account-status.mjs';

export interface AccountStatus {
  year: number;
  month: number;
  day: number;
  /** Days since 0001-01-01 (proleptic Gregorian), as the decoder counts them. */
  days: number;
  microseconds: number;
  disabled: boolean;
  mustChangePassword: boolean;
}

export const decodeAccountStatus: (data: Uint8Array | undefined) => AccountStatus = decode;
