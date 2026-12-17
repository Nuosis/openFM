// Native account-name equality: unistring::CaseInsensitiveEqual's same-length UTF-16 lowercase table walk.
// Implementation: vendor/fm-auth/account-names.mjs (standard Unicode case-insensitive comparison).
// ("Zoë Ølsen" = "zoë ølsen"). Not NFC/NFKC normalisation and not full case folding.
// @ts-ignore -- untyped .mjs
import { accountNamesEqual as eq } from '../../vendor/fm-auth/account-names.mjs';

export const accountNamesEqual: (left: string, right: string) => boolean = eq;
