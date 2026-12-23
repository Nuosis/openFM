// Native FileMaker calculation compiler (k5 source tokens + k6 executable prefix-Polish bytecode)
// and the `set_field_calculation` design operation.
//
// Parses with vendor/fmp12-calc/src/parser.ts, resolves names against the planning context, and emits:
//   k4  context table occurrence reference (`03 d0 hi lo`, or `01 00` without a context)
//   k5  the source token stream decoded by decodeCalc() in vendor/fmp12-reader/src/calc.ts
//   k6  the executable form FileMaker evaluates
//
// k6 grammar (read off FileMaker-written formulas in fixtures/inputs/{Flicks,Charts}.fmp12, the
// fixtures/originals set and a FileMaker 26 customer file; 2057 of 2171 distinct k6 streams parse under it,
// the rest are non-calculation nodes):
//   operators and fixed-arity functions   <op> <args in order>                (unary minus is 2c, k5 26)
//   If                                    4b <test> <then> <else | 00>
//   Case                                  4c u16(pairs) <test result>... [10..1 <default>]
//   Choose                                4d u16(n-1) <index> <results...>
//   variadic / optional-argument calls    <op> u16(n) <args reversed>      (Substitute, List, Sum, ExecuteSQL, ...)
//   [ a ; b ]                             19 u16(n) <items reversed>
//   plug-in / design function             1d u16(n) 15 owner(4) index(2) <args reversed>  (k5: 1d 00 00 15 ...)
//   custom function                       1c u16(n) 14 len n id <args reversed>          (k5: 1b 14 len n id)
//   Evaluate                              dc u16(n) 00 00 <args reversed>
//   GetField                              dd 00 00 <arg>
//   Get ( p )                             9b p                                 (k5: 9b ( 9c p ))
//   Let                                   df u16(n) <binding>... <body>
//   While                                 f8 00 u16(n) <binding>... <cond> u16(m) <binding>... <result>
//     new Let/While name                  <value>  (takes the next slot; slots are numbered across the formula)
//     rebinding a name of the same scope  e3 <value> <rep> 18 u16(slot)
//     $variable binding                   e3 <value> <rep> 1a n name
//   Let / While name reference            18 u16(slot)                         (k5: 0b n name 00 00)
//   Field[rep]                            89 17<field> <rep>                   (k5: 16<field> [ rep ])
//   $var[rep]                             e4 <rep> 1a n name                   (k5: 1a n name [ rep ])
//   field argument of Count/Max/Min/StDev/Sum/GetSummary/List/Extend/GetNthRecord: 17<field> instead of 16<field>
//   number literal                        10 02 u16(int limbs) 00 10 limbs... frac(2 limbs)  (k5 adds 00 20)

import { NameTable, parse, type Node as AstNode } from '../../vendor/fmp12-calc/src/parser.ts';
import { CalcDecodeError, decodeCalc, getParameterName } from '../../vendor/fmp12-reader/src/calc.ts';
import type { Node as TreeNode } from '../../vendor/fmp12-reader/src/index.ts';
import { catalogCollationWeights, encodeToRef, type CatalogEdit } from './catalog-chunks.ts';
import { encodeSerialKey, encodeText, MAX_INLINE_VALUE } from './encode.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { encPathInt } from './split.ts';

// ---------------------------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------------------------

export interface CalcFieldInfo {
  readonly id: number;
  readonly name: string;
  readonly kind: string;
  readonly type: string;
}

export interface CalcOccurrenceInfo {
  readonly id: number;
  readonly name: string;
  /** Fields of the occurrence's base table: lower-cased field name -> field. */
  readonly fields: ReadonlyMap<string, CalcFieldInfo>;
}

export interface CalcCustomFunctionInfo {
  readonly id: number;
  readonly name: string;
  /** Declared parameter count, when known (checked against the call). */
  readonly parameterCount?: number;
}

export interface CalcCompileContext {
  readonly contextOccurrenceId?: number;
  readonly contextOccurrenceName?: string;
  /** Local fields on the context base table: lower-cased field name -> field id. */
  readonly localFields?: ReadonlyMap<string, CalcFieldInfo>;
  /** Optional target field id to reject direct self-reference cycles. */
  readonly targetFieldId?: number;
  /** Every table occurrence keyed by lower-cased name, for `TO::Field` references. */
  readonly occurrences?: ReadonlyMap<string, CalcOccurrenceInfo>;
  /** Custom functions keyed by lower-cased name. */
  readonly customFunctions?: ReadonlyMap<string, CalcCustomFunctionInfo>;
}

export interface CompiledCalc {
  readonly k4: Buffer;
  readonly k5: Buffer;
  readonly k6: Buffer;
  readonly referencedFieldIds: readonly number[];
}

export class CalcCompileError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Longest formula text accepted (FileMaker's own limit is 30,000 characters). */
export const MAX_CALC_FORMULA_LENGTH = 30_000;
/** Longest token stream FileMaker keeps as one inline segment (999 observed); longer streams go to a child node. */
export const MAX_INLINE_CALC_SEGMENT = 999;
/** Part size of a long token stream child node (FileMaker writes 1000-byte parts). */
export const CALC_LONG_PART_SIZE = 1000;

// ---------------------------------------------------------------------------------------------------------------
// Function tables (ids from vendor/fmp12-reader/src/calc.ts ONE_BYTE / TWO_BYTE)
// ---------------------------------------------------------------------------------------------------------------

type FnKind =
  | { readonly t: 'fixed'; readonly n: number }
  | { readonly t: 'if' }
  | { readonly t: 'case' }
  | { readonly t: 'choose' }
  | { readonly t: 'variadic'; readonly min: number; readonly max: number }
  | { readonly t: 'evaluate' }
  | { readonly t: 'getfield' };

interface FnSpec {
  readonly name: string;
  readonly id: number;
  readonly kind: FnKind;
  /** Direct field arguments (all, or only the first) are written as 17 (whole-field / found-set reference) in k6. */
  readonly aggregate?: true | 'first';
  /** Fixed-arity functions whose k6 bytecode evaluates arguments in reverse order (e.g., SetPrecision, SetRecursion). */
  readonly reverseK6?: true;
}

const F = (n: number): FnKind => ({ t: 'fixed', n });
const V = (min: number, max = Infinity): FnKind => ({ t: 'variadic', min, max });

const FUNCTION_SPECS: readonly FnSpec[] = [
  // One-byte math, conversion, logic, text, date, time, aggregate, finance, trig, formatting, Japanese
  { name: 'Div', id: 0x2a, kind: F(2) }, { name: 'Mod', id: 0x2b, kind: F(2) }, { name: 'Abs', id: 0x2d, kind: F(1) },
  { name: 'Exp', id: 0x2e, kind: F(1) }, { name: 'Int', id: 0x2f, kind: F(1) },
  { name: 'GetAsText', id: 0x30, kind: F(1) }, { name: 'Round', id: 0x32, kind: F(2) }, { name: 'Sign', id: 0x33, kind: F(1) },
  { name: 'Sqrt', id: 0x34, kind: F(1) }, { name: 'Truncate', id: 0x35, kind: F(2) },
  { name: 'Floor', id: 0x36, kind: F(1) }, { name: 'Ceiling', id: 0x37, kind: F(1) },
  { name: 'Lg', id: 0x38, kind: F(1) }, { name: 'Ln', id: 0x39, kind: F(1) }, { name: 'Log', id: 0x3a, kind: F(1) },
  { name: 'Factorial', id: 0x3b, kind: V(1, 2) }, { name: 'Combination', id: 0x3c, kind: F(2) },
  { name: 'SetPrecision', id: 0x3d, kind: F(2), reverseK6: true }, { name: 'GetAsBoolean', id: 0x3e, kind: F(1) },
  { name: 'GetValue', id: 0x3f, kind: F(2) }, { name: 'SetRecursion', id: 0x40, kind: F(2), reverseK6: true },
  { name: 'EvaluationError', id: 0x4a, kind: F(1) },
  { name: 'If', id: 0x4b, kind: { t: 'if' } }, { name: 'Case', id: 0x4c, kind: { t: 'case' } }, { name: 'Choose', id: 0x4d, kind: { t: 'choose' } },
  { name: 'IsEmpty', id: 0x4e, kind: F(1) }, { name: 'IsValid', id: 0x4f, kind: F(1) },
  { name: 'Exact', id: 0x51, kind: F(2) }, { name: 'Length', id: 0x52, kind: F(1) }, { name: 'WordCount', id: 0x53, kind: F(1) },
  { name: 'Lower', id: 0x54, kind: F(1) }, { name: 'Upper', id: 0x55, kind: F(1) }, { name: 'Proper', id: 0x56, kind: F(1) },
  { name: 'Left', id: 0x57, kind: F(2) }, { name: 'Middle', id: 0x58, kind: F(3) }, { name: 'Right', id: 0x59, kind: F(2) },
  { name: 'LeftWords', id: 0x5a, kind: F(2) }, { name: 'MiddleWords', id: 0x5b, kind: F(3) }, { name: 'RightWords', id: 0x5c, kind: F(2) },
  { name: 'LeftValues', id: 0x5d, kind: F(2) }, { name: 'MiddleValues', id: 0x5e, kind: F(3) }, { name: 'RightValues', id: 0x5f, kind: F(2) },
  { name: 'PatternCount', id: 0x60, kind: F(2) }, { name: 'Position', id: 0x61, kind: F(4) }, { name: 'Replace', id: 0x62, kind: F(4) },
  { name: 'Substitute', id: 0x63, kind: V(2) }, { name: 'Trim', id: 0x64, kind: F(1) }, { name: 'Filter', id: 0x65, kind: F(2) },
  { name: 'FilterValues', id: 0x66, kind: F(2) }, { name: 'SerialIncrement', id: 0x6f, kind: F(2) },
  { name: 'GetAsNumber', id: 0x68, kind: F(1) }, { name: 'GetAsTimestamp', id: 0x69, kind: F(1) }, { name: 'GetAsTime', id: 0x6a, kind: F(1) },
  { name: 'GetAsDate', id: 0x6b, kind: F(1) }, { name: 'GetAsSVG', id: 0x6c, kind: F(1) }, { name: 'GetAsCSS', id: 0x6d, kind: F(1) },
  { name: 'ValueCount', id: 0x6e, kind: F(1) },
  { name: 'Date', id: 0x70, kind: F(3) }, { name: 'Day', id: 0x71, kind: F(1) }, { name: 'DayName', id: 0x72, kind: F(1) },
  { name: 'DayOfWeek', id: 0x73, kind: F(1) }, { name: 'DayOfYear', id: 0x74, kind: F(1) }, { name: 'Month', id: 0x75, kind: F(1) },
  { name: 'MonthName', id: 0x76, kind: F(1) }, { name: 'WeekOfYear', id: 0x77, kind: F(1) }, { name: 'WeekOfYearFiscal', id: 0x78, kind: F(2) },
  { name: 'Year', id: 0x79, kind: F(1) }, { name: 'Hour', id: 0x7a, kind: F(1) }, { name: 'Minute', id: 0x7b, kind: F(1) },
  { name: 'Seconds', id: 0x7c, kind: F(1) }, { name: 'Time', id: 0x7d, kind: F(3) }, { name: 'Timestamp', id: 0x7e, kind: F(2) },
  { name: 'Average', id: 0x7f, kind: V(1), aggregate: true },
  { name: 'Count', id: 0x80, kind: V(1), aggregate: true }, { name: 'Max', id: 0x81, kind: V(1), aggregate: true },
  { name: 'Min', id: 0x82, kind: V(1), aggregate: true }, { name: 'StDev', id: 0x83, kind: V(1), aggregate: true },
  { name: 'StDevP', id: 0x84, kind: V(1), aggregate: true }, { name: 'Sum', id: 0x85, kind: V(1), aggregate: true },
  { name: 'GetSummary', id: 0x86, kind: F(2), aggregate: true }, { name: 'List', id: 0x87, kind: V(1), aggregate: true },
  { name: 'Extend', id: 0x88, kind: F(1), aggregate: true }, { name: 'GetRepetition', id: 0x89, kind: F(2), aggregate: 'first' },
  { name: 'Last', id: 0x8a, kind: F(1), aggregate: true }, { name: 'GetNthRecord', id: 0x8b, kind: F(2), aggregate: 'first' },
  { name: 'FV', id: 0x8c, kind: F(3) }, { name: 'NPV', id: 0x8d, kind: F(2), aggregate: 'first' },
  { name: 'PMT', id: 0x8e, kind: F(3) }, { name: 'PV', id: 0x8f, kind: F(3) },
  { name: 'Atan', id: 0x94, kind: F(1) }, { name: 'Cos', id: 0x95, kind: F(1) }, { name: 'Degrees', id: 0x96, kind: F(1) },
  { name: 'Radians', id: 0x98, kind: F(1) }, { name: 'Sin', id: 0x99, kind: F(1) }, { name: 'Tan', id: 0x9a, kind: F(1) },
  { name: 'Acos', id: 0x9d, kind: F(1) }, { name: 'Asin', id: 0x9e, kind: F(1) },
  { name: 'Variance', id: 0xa0, kind: V(1), aggregate: true }, { name: 'VarianceP', id: 0xa1, kind: V(1), aggregate: true },
  { name: 'TextFont', id: 0xa2, kind: V(2, 3) }, { name: 'TextSize', id: 0xa3, kind: F(2) }, { name: 'TextColor', id: 0xa4, kind: F(2) },
  { name: 'TextStyleAdd', id: 0xa5, kind: F(2) }, { name: 'TextStyleRemove', id: 0xa6, kind: F(2) }, { name: 'RGB', id: 0xa7, kind: F(3) },
  { name: 'TextColorRemove', id: 0xa8, kind: V(1, 2) }, { name: 'TextFontRemove', id: 0xa9, kind: V(1, 3) },
  { name: 'TextSizeRemove', id: 0xba, kind: V(1, 2) }, { name: 'TextFormatRemove', id: 0xbb, kind: F(1) },
  { name: 'Evaluate', id: 0xdc, kind: { t: 'evaluate' } }, { name: 'GetField', id: 0xdd, kind: { t: 'getfield' } },
  { name: 'IsValidExpression', id: 0xde, kind: F(1) },
  { name: 'Lookup', id: 0xe0, kind: V(1, 2) }, { name: 'LookupNext', id: 0xe1, kind: F(2), aggregate: 'first' },
  { name: 'Quote', id: 0xe2, kind: F(1) },
  { name: 'DayNameJ', id: 0xe6, kind: F(1) }, { name: 'MonthNameJ', id: 0xe7, kind: F(1) }, { name: 'YearName', id: 0xe8, kind: F(2) },
  { name: 'KanjiNumeral', id: 0xeb, kind: F(1) }, { name: 'NumToJText', id: 0xec, kind: F(3) },
  { name: 'Katakana', id: 0xed, kind: F(1) }, { name: 'Hiragana', id: 0xee, kind: F(1) },
  { name: 'KanaHankaku', id: 0xef, kind: F(1) }, { name: 'KanaZenkaku', id: 0xf0, kind: F(1) },
  { name: 'RomanHankaku', id: 0xf1, kind: F(1) }, { name: 'RomanZenkaku', id: 0xf2, kind: F(1) },
  { name: 'TrimAll', id: 0xf3, kind: F(3) },
  // Two-byte functions: 0xf9 (variadic)
  { name: 'GetLayoutObjectAttribute', id: 0xf901, kind: V(2, 4) }, { name: 'ExecuteSQL', id: 0xf902, kind: V(3) },
  { name: 'Base64Decode', id: 0xf903, kind: V(1, 2) }, { name: 'Furigana', id: 0xf904, kind: V(1, 2) },
  { name: 'SortValues', id: 0xf905, kind: V(1, 3) }, { name: 'UniqueValues', id: 0xf906, kind: V(1, 3) },
  { name: 'JSONSetElement', id: 0xf907, kind: V(2) }, { name: 'HexDecode', id: 0xf908, kind: V(1, 2) },
  { name: 'GetSensor', id: 0xf909, kind: V(1, 3) }, { name: 'ComputeModel', id: 0xf90a, kind: V(3) },
  { name: 'GetEmbeddingAsFile', id: 0xf90b, kind: V(1, 2) }, { name: 'ExecuteSQLe', id: 0xf90c, kind: V(3) },
  { name: 'JSONUniqueValues', id: 0xf90d, kind: V(2) }, { name: 'JSONRemoveValues', id: 0xf90e, kind: V(3) },
  { name: 'GetRecordIDsFromFoundSet', id: 0xf910, kind: F(1) },
  // Two-byte functions: 0xfb (1-arg)
  { name: 'GetAsURLEncoded', id: 0xfb00, kind: F(1) }, { name: 'GetFieldName', id: 0xfb01, kind: F(1) },
  { name: 'Code', id: 0xfb02, kind: F(1) }, { name: 'Char', id: 0xfb03, kind: F(1) },
  { name: 'GetWidth', id: 0xfb04, kind: F(1) }, { name: 'GetHeight', id: 0xfb05, kind: F(1) },
  { name: 'VerifyContainer', id: 0xfb06, kind: F(1) }, { name: 'Base64Encode', id: 0xfb07, kind: F(1) },
  { name: 'GetAVPlayerAttribute', id: 0xfb08, kind: F(1) }, { name: 'JSONFormatElements', id: 0xfb09, kind: F(1) },
  { name: 'HexEncode', id: 0xfb0a, kind: F(1) }, { name: 'GetModelAttributes', id: 0xfb0b, kind: F(1) },
  { name: 'GetLayoutObjectOwnerInfo', id: 0xfb0c, kind: F(1) }, { name: 'GetAddonInfo', id: 0xfb0d, kind: F(1) },
  { name: 'FindPersistentData', id: 0xfb0e, kind: F(1) }, { name: 'ReadQRCode', id: 0xfb0f, kind: F(1) },
  { name: 'GetBaseTableName', id: 0xfb10, kind: F(1) }, { name: 'GetEmbeddingAsText', id: 0xfb11, kind: F(1) },
  { name: 'GetTokenCount', id: 0xfb12, kind: F(1) }, { name: 'GetLayoutSchemaAsJSON', id: 0xfb13, kind: F(1) },
  // Two-byte functions: 0xfc (2-arg)
  { name: 'GetContainerAttribute', id: 0xfc00, kind: F(2) }, { name: 'JSONGetElement', id: 0xfc01, kind: F(2) },
  { name: 'JSONDeleteElement', id: 0xfc02, kind: F(2) }, { name: 'JSONListKeys', id: 0xfc03, kind: F(2) },
  { name: 'JSONListValues', id: 0xfc04, kind: F(2) }, { name: 'CryptDigest', id: 0xfc05, kind: F(2) },
  { name: 'Base64EncodeRFC', id: 0xfc06, kind: F(2) }, { name: 'TextDecode', id: 0xfc07, kind: F(2) },
  { name: 'CryptEncrypt', id: 0xfc08, kind: F(2) }, { name: 'CryptDecrypt', id: 0xfc09, kind: F(2) },
  { name: 'CryptEncryptBase64', id: 0xfc0a, kind: F(2) }, { name: 'CryptDecryptBase64', id: 0xfc0b, kind: F(2) },
  { name: 'ConvertFromFileMakerPath', id: 0xfc0c, kind: F(2) }, { name: 'ConvertToFileMakerPath', id: 0xfc0d, kind: F(2) },
  { name: 'JSONGetElementType', id: 0xfc0e, kind: F(2) }, { name: 'GetLiveText', id: 0xfc0f, kind: F(2) },
  { name: 'CosineSimilarity', id: 0xfc10, kind: F(2) }, { name: 'GetLiveTextAsJSON', id: 0xfc11, kind: F(2) },
  { name: 'GetTableDDL', id: 0xfc12, kind: V(1, 2) }, { name: 'MLRegressionPredict', id: 0xfc13, kind: F(2) },
  { name: 'GetRagSpaceInfo', id: 0xfc14, kind: F(2) },
  // Two-byte functions: 0xfd (3-arg)
  { name: 'GetThumbnail', id: 0xfd00, kind: F(3) }, { name: 'CryptAuthCode', id: 0xfd01, kind: F(3) },
  { name: 'TextEncode', id: 0xfd02, kind: F(3) }, { name: 'JSONMakeArray', id: 0xfd03, kind: F(3) },
  { name: 'GetEmbedding', id: 0xfd04, kind: F(3) }, { name: 'JSONValueExists', id: 0xfd05, kind: F(3) },
  { name: 'JSONValueCount', id: 0xfd06, kind: F(3) }, { name: 'JSONAnyValuesExist', id: 0xfd07, kind: F(3) },
  // Two-byte functions: 0xfe (4-arg)
  { name: 'CryptGenerateSignature', id: 0xfe00, kind: F(4) }, { name: 'CryptVerifySignature', id: 0xfe01, kind: F(4) },
  { name: 'SetPersistentData', id: 0xfe02, kind: F(4) }, { name: 'GetPersistentData', id: 0xfe03, kind: F(4) },
];

/** Zero-argument names written bare (constants and argument-less functions). */
const CONSTANT_SPECS: readonly { readonly name: string; readonly id: number }[] = [
  { name: 'Random', id: 0x31 }, { name: 'Pi', id: 0x97 },
  { name: 'Plain', id: 0xaa }, { name: 'Bold', id: 0xab }, { name: 'Italic', id: 0xac }, { name: 'Underline', id: 0xad },
  { name: 'Condense', id: 0xae }, { name: 'Extend', id: 0xaf }, { name: 'Strikethrough', id: 0xb0 }, { name: 'SmallCaps', id: 0xb1 },
  { name: 'Superscript', id: 0xb2 }, { name: 'Subscript', id: 0xb3 }, { name: 'Uppercase', id: 0xb4 }, { name: 'Lowercase', id: 0xb5 },
  { name: 'Titlecase', id: 0xb6 }, { name: 'WordUnderline', id: 0xb7 }, { name: 'DoubleUnderline', id: 0xb8 }, { name: 'AllStyles', id: 0xb9 },
  { name: 'Lower', id: 0xbc }, { name: 'Higher', id: 0xbd },
  { name: 'Roman', id: 0xbe }, { name: 'Greek', id: 0xbf }, { name: 'Cyrillic', id: 0xc0 }, { name: 'CentralEurope', id: 0xc1 },
  { name: 'ShiftJIS', id: 0xc2 }, { name: 'TraditionalChinese', id: 0xc3 }, { name: 'SimplifiedChinese', id: 0xc4 },
  { name: 'OEM', id: 0xc5 }, { name: 'Symbol', id: 0xc6 }, { name: 'Other', id: 0xc7 }, { name: 'HighlightYellow', id: 0xc8 },
  { name: 'LunarDate', id: 0xe9 }, { name: 'SolarDate', id: 0xea },
  { name: 'Self', id: 0xfa00 }, { name: 'JSONString', id: 0xfa01 }, { name: 'JSONNumber', id: 0xfa02 }, { name: 'JSONObject', id: 0xfa03 },
  { name: 'JSONArray', id: 0xfa04 }, { name: 'JSONBoolean', id: 0xfa05 }, { name: 'JSONNull', id: 0xfa06 }, { name: 'JSONRaw', id: 0xfa07 },
  { name: 'PosixPath', id: 0xfa08 }, { name: 'URLPath', id: 0xfa09 }, { name: 'WinPath', id: 0xfa0a }, { name: 'LayoutObjectUUID', id: 0xfa0b },
];

/** FileMaker 22+ functions whose token ids are not present in FMS 21.1.1 yet. */
const UNMAPPED_FILEMAKER_FUNCTIONS = new Set(
  ['GetTextFromPDF', 'GetFieldsOnLayout'].map((n) => n.toLowerCase()),
);

/** Owners of plug-in / design / mobile functions in calc.ts EXTERNAL (with their index range), searched by decoding on first use. */
const EXTERNAL_OWNERS: readonly (readonly [string, number])[] = [['FMDR', 0xff], ['FMMB', 0x0f], ['MBSP', 0xff], ['GyBE', 0x1fff], ['AUDI', 0xff], ['3MLR', 0xffff]];

const opBytes = (id: number): Buffer => (id > 0xff ? Buffer.of(id >> 8, id & 0xff) : Buffer.of(id));

/** Keeps only table entries whose token still decodes to the same name in the vendored decoder. */
function decodesAs(id: number, name: string): boolean {
  try {
    const r = decodeCalc(opBytes(id));
    return r.unknown.length === 0 && r.text === name;
  } catch {
    return false;
  }
}

const FUNCTIONS = new Map<string, FnSpec>();
for (const spec of FUNCTION_SPECS) if (decodesAs(spec.id, spec.name)) FUNCTIONS.set(spec.name.toLowerCase(), spec);
const CONSTANTS = new Map<string, { name: string; id: number }>();
for (const c of CONSTANT_SPECS) if (decodesAs(c.id, c.name)) CONSTANTS.set(c.name.toLowerCase(), c);

const GET_PARAMS = new Map<string, number>();
for (let id = 0; id < 256; id++) {
  const n = getParameterName(id);
  if (n) GET_PARAMS.set(n.toLowerCase(), id);
}
// Legacy FileMaker alias for Get ( LastErrorDetail ) (0x29).
GET_PARAMS.set('lastodbcerror', 0x29);

let externalCache: Map<string, { name: string; owner: string; index: number }> | undefined;
function externalFunction(lowerName: string): { name: string; owner: string; index: number } | undefined {
  if (!externalCache) {
    externalCache = new Map();
    const tok = Buffer.of(0x1d, 0, 0, 0x15, 0, 0, 0, 0, 0, 0);
    for (const [owner, maxIndex] of EXTERNAL_OWNERS) {
      tok.write(owner, 4, 'latin1');
      for (let index = 0; index <= maxIndex; index++) {
        tok[8] = index >> 8;
        tok[9] = index & 0xff;
        const r = decodeCalc(tok);
        if (r.unknown.length === 0) externalCache.set(r.text.toLowerCase(), { name: r.text, owner, index });
      }
    }
  }
  return externalCache.get(lowerName);
}

// Identity of the parser's True / False / Pi constant nodes.
const TRUE_NODE = parse('True');
const FALSE_NODE = parse('False');
const PI_NODE = parse('Pi');

// ---------------------------------------------------------------------------------------------------------------
// Resolved form
// ---------------------------------------------------------------------------------------------------------------

type Ir =
  | { t: 'str'; v: string }
  | { t: 'num'; int: string; frac: string }
  | { t: 'const'; id: number }
  | { t: 'field'; toId: number; fieldId: number; flags: number; rep?: Ir }
  | { t: 'gvar'; name: string; rep?: Ir }
  | { t: 'lvar'; name: string; slot: number }
  | { t: 'get'; id: number }
  | { t: 'unary'; op: '-' | '+' | 'not'; a: Ir }
  | { t: 'bin'; op: string; a: Ir; b: Ir }
  | { t: 'call'; fn: FnSpec; args: Ir[] }
  | { t: 'list'; items: Ir[] }
  | { t: 'cf'; idBytes: Buffer; args: Ir[]; bare: boolean }
  | { t: 'ext'; owner: string; index: number; args: Ir[]; bare: boolean }
  | { t: 'let'; binds: Bind[]; body: Ir }
  | { t: 'while'; init: Bind[]; cond: Ir; logic: Bind[]; result: Ir };

type Bind =
  | { t: 'new'; name: string; slot: number; value: Ir }
  | { t: 'reassign'; name: string; slot: number; value: Ir }
  | { t: 'gvar'; name: string; rep?: Ir; value: Ir };

const BINARY_OPS: Record<string, { k5: number; prec: number }> = {
  or: { k5: 0x20, prec: 1 }, xor: { k5: 0x21, prec: 1 },
  and: { k5: 0x1f, prec: 2 },
  '=': { k5: 0x44, prec: 4 }, '≠': { k5: 0x46, prec: 4 }, '<>': { k5: 0x45, prec: 4 }, '<': { k5: 0x41, prec: 4 },
  '<=': { k5: 0x42, prec: 4 }, '≤': { k5: 0x43, prec: 4 }, '>=': { k5: 0x47, prec: 4 }, '≥': { k5: 0x48, prec: 4 },
  '>': { k5: 0x49, prec: 4 },
  '&': { k5: 0x50, prec: 5 },
  '+': { k5: 0x25, prec: 6 }, '-': { k5: 0x26, prec: 6 },
  '*': { k5: 0x27, prec: 7 }, '/': { k5: 0x28, prec: 7 },
  '^': { k5: 0x29, prec: 8 },
};

// ---------------------------------------------------------------------------------------------------------------
// Token encoders
// ---------------------------------------------------------------------------------------------------------------

const SPACE = Buffer.from('0c13017a00', 'hex');
const SEP = Buffer.concat([Buffer.of(0x03), SPACE]);
const OPEN = Buffer.of(0x04);
const CLOSE = Buffer.of(0x05);
const u16 = (n: number): Buffer => Buffer.of((n >> 8) & 0xff, n & 0xff);

function encodeCalcText(value: string, what: string): Buffer {
  try {
    return encodeText(value);
  } catch (err) {
    throw new CalcCompileError(
      'unsupported-calc-string-characters',
      `${what} uses characters outside the supported single-byte text range (${err instanceof Error ? err.message : 'encode failed'})`,
    );
  }
}

/** `13 n text 00`: n is the UTF-16 code-unit count, one byte below 128, else two bytes with the top bit set. */
function encodeStringToken(value: string): Buffer {
  const encoded = encodeCalcText(value, 'text constant');
  const n = value.length;
  if (n > 0x7fff) throw new CalcCompileError('unsupported-calc-string-length', `text constant exceeds ${0x7fff} characters`);
  const len = n < 0x80 ? Buffer.of(n) : Buffer.of(0x80 | (n >> 8), n & 0xff);
  return Buffer.concat([Buffer.of(0x13), len, encoded, Buffer.of(0x00)]);
}

/** `1a n name` ($variable) or `0b n name 00 00` (Let / While name). */
function encodeNameToken(op: 0x1a | 0x0b, name: string): Buffer {
  const encoded = encodeCalcText(name, `variable name "${name}"`);
  if (name.length === 0 || name.length > 255) {
    throw new CalcCompileError('invalid-calc-variable', `variable name "${name}" must be 1..255 characters`);
  }
  return Buffer.concat([Buffer.of(op, name.length), encoded, op === 0x0b ? Buffer.of(0, 0) : Buffer.alloc(0)]);
}

/** Splits a number literal into integer and fraction digits (exponents expanded); limits match decodeNumber. */
function normalizeNumber(text: string): { int: string; frac: string } {
  const m = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m || (m[1] === '' && (m[2] ?? '') === '')) {
    throw new CalcCompileError('unsupported-calc-number', `"${text}" is not a plain number literal`);
  }
  const exp = m[3] ? Number(m[3]) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > 400) throw new CalcCompileError('unsupported-calc-number', `number "${text}" is out of range`);
  const digits = (m[1] ?? '') + (m[2] ?? '');
  let point = (m[1] ?? '').length + exp;
  let all = digits;
  if (point < 0) {
    all = '0'.repeat(-point) + all;
    point = 0;
  }
  if (point > all.length) all = all + '0'.repeat(point - all.length);
  const int = all.slice(0, point).replace(/^0+/, '') || '0';
  const frac = all.slice(point).replace(/0+$/, '');
  if (frac.length > 18) {
    throw new CalcCompileError('unsupported-calc-number', `number "${text}" has more than 18 decimal places`);
  }
  if (int.length > 400) throw new CalcCompileError('unsupported-calc-number', `number "${text}" has more than 400 digits`);
  return { int, frac };
}

/** `10 02 u16(limbs) 00 10 <9-digit limbs, most significant first> <2 fraction limbs>`, k5 adds `00 20`. */
function encodeNumberToken(int: string, frac: string, forK6: boolean): Buffer {
  const limbs: number[] = [];
  for (let end = int.length; end > 0; end -= 9) limbs.unshift(Number(int.slice(Math.max(0, end - 9), end)));
  const f = frac.padEnd(18, '0');
  const out = Buffer.alloc(6 + (limbs.length + 2) * 4 + (forK6 ? 0 : 2));
  out[0] = 0x10;
  out[1] = 0x02; // non-negative; a minus sign is the unary operator
  out.writeUInt16BE(limbs.length, 2);
  out[4] = 0x00;
  out[5] = 0x10;
  let p = 6;
  for (const l of limbs) { out.writeUInt32BE(l, p); p += 4; }
  out.writeUInt32BE(Number(f.slice(0, 9)), p); p += 4;
  out.writeUInt32BE(Number(f.slice(9, 18)), p); p += 4;
  if (!forK6) { out[p] = 0x00; out[p + 1] = 0x20; }
  return out;
}

/** `<tok> flags 04 03 d0 hi lo <len+1> <len> <field id> u16(rep=1)`: the outer byte is the length of the ref that follows. */
function encodeFieldRefToken(tok: 0x16 | 0x17, occurrenceId: number, fieldId: number, flags: number): Buffer {
  const toRef = encodeToRef(occurrenceId);
  const fRef = encodeSerialKey(fieldId);
  return Buffer.concat([Buffer.of(tok, flags, toRef.length), toRef, Buffer.of(fRef.length), fRef, Buffer.of(0x00, 0x01)]);
}

function cfIdBytes(id: number): Buffer {
  return encodeSerialKey(id).subarray(1);
}

// ---------------------------------------------------------------------------------------------------------------
// Resolver: parser AST -> resolved form
// ---------------------------------------------------------------------------------------------------------------

class Resolver {
  private readonly ctx: CalcCompileContext;
  private readonly scopes: Map<string, { name: string; slot: number }>[] = [];
  private nextSlot = 0;
  readonly referenced = new Set<number>();

  constructor(ctx: CalcCompileContext) {
    this.ctx = ctx;
  }

  private lookupLocal(name: string): { name: string; slot: number } | undefined {
    const key = name.toLowerCase();
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const hit = this.scopes[i].get(key);
      if (hit) return hit;
    }
    return undefined;
  }

  private field(occurrence: string | undefined, name: string, rep: AstNode | undefined): Ir {
    const ctx = this.ctx;
    const hasContext = ctx.contextOccurrenceId !== undefined && ctx.localFields !== undefined;
    const isContextName =
      occurrence !== undefined && occurrence.toLowerCase() === (ctx.contextOccurrenceName ?? '').toLowerCase();
    if (occurrence === undefined && !hasContext) {
      throw new CalcCompileError('unsupported-calc-field-without-context', 'field reference requires a table occurrence context');
    }
    if (hasContext && (occurrence === undefined || isContextName)) {
      // Unqualified fields are written with flags 00, TO::Field with 04 (observed in FileMaker-written formulas).
      const local = ctx.localFields!.get(name.toLowerCase());
      if (!local) throw new CalcCompileError('unknown-calc-field', `field "${name}" does not exist in context table`);
      return this.fieldIr(ctx.contextOccurrenceId!, local, occurrence === undefined ? 0x00 : 0x04, rep, true);
    }
    const occ = ctx.occurrences?.get(occurrence!.toLowerCase());
    if (!occ) throw new CalcCompileError('unknown-calc-occurrence', `table occurrence "${occurrence}" does not exist`);
    const f = occ.fields.get(name.toLowerCase());
    if (!f) throw new CalcCompileError('unknown-calc-field', `field "${occurrence}::${name}" does not exist`);
    return this.fieldIr(occ.id, f, 0x04, rep, occ.id === ctx.contextOccurrenceId);
  }

  private fieldIr(toId: number, f: CalcFieldInfo, flags: number, rep: AstNode | undefined, sameOccurrence: boolean): Ir {
    if (sameOccurrence && this.ctx.targetFieldId !== undefined && f.id === this.ctx.targetFieldId) {
      throw new CalcCompileError('calc-cycle', `calculation field cannot reference itself ("${f.name}")`);
    }
    this.referenced.add(f.id);
    return { t: 'field', toId, fieldId: f.id, flags, ...(rep ? { rep: this.node(rep) } : {}) };
  }

  /** A word the parser left as a variable: Let/While name, $variable, constant, bare function, or an unknown field. */
  private variable(name: string, rep: AstNode | undefined): Ir {
    const local = this.lookupLocal(name);
    if (local) {
      if (rep) throw new CalcCompileError('unsupported-calc-repetition', `Let variable "${name}" cannot take a repetition`);
      return { t: 'lvar', name: local.name, slot: local.slot };
    }
    if (name.startsWith('$')) return { t: 'gvar', name, ...(rep ? { rep: this.node(rep) } : {}) };
    if (!rep) {
      const lower = name.toLowerCase();
      const c = CONSTANTS.get(lower);
      if (c) return { t: 'const', id: c.id };
      const cf = this.ctx.customFunctions?.get(lower);
      if (cf) return this.customCall(cf, [], true);
      const ext = externalFunction(lower);
      if (ext) return { t: 'ext', owner: ext.owner, index: ext.index, args: [], bare: true };
    }
    throw new CalcCompileError('unknown-calc-field', `field or variable "${name}" does not exist in context table`);
  }

  private customCall(cf: CalcCustomFunctionInfo, args: AstNode[], bare: boolean): Ir {
    if (cf.parameterCount !== undefined && cf.parameterCount !== args.length) {
      throw new CalcCompileError(
        'invalid-calc-arity',
        `custom function "${cf.name}" expects ${cf.parameterCount} argument(s), got ${args.length}`,
      );
    }
    return { t: 'cf', idBytes: cfIdBytes(cf.id), args: args.map((a) => this.node(a)), bare };
  }

  private bindings(binds: readonly [string, AstNode, AstNode?][], scope: Map<string, { name: string; slot: number }>): Bind[] {
    const out: Bind[] = [];
    for (const [rawName, valueNode, repNode] of binds) {
      if (rawName.startsWith('$')) {
        // The parser folds a numeric repetition into the name ("$x[2]").
        const m = /^(.*?)\[(\d+(?:\.\d+)?)\]$/.exec(rawName);
        const name = m ? m[1] : rawName;
        const rep: Ir | undefined = repNode ? this.node(repNode) : m ? { t: 'num', ...normalizeNumber(m[2]) } : undefined;
        out.push({ t: 'gvar', name, ...(rep ? { rep } : {}), value: this.node(valueNode) });
        continue;
      }
      if (repNode || /\[.*\]$/.test(rawName)) {
        throw new CalcCompileError('unsupported-calc-repetition', `Let variable "${rawName}" cannot take a repetition`);
      }
      const value = this.node(valueNode);
      const key = rawName.toLowerCase();
      const existing = scope.get(key);
      if (existing) {
        out.push({ t: 'reassign', name: existing.name, slot: existing.slot, value });
      } else {
        const slot = this.nextSlot++;
        if (slot > 0xffff) throw new CalcCompileError('unsupported-calc-let', 'too many Let variables');
        scope.set(key, { name: rawName, slot });
        out.push({ t: 'new', name: rawName, slot, value });
      }
    }
    return out;
  }

  node(n: AstNode): Ir {
    switch (n.k) {
      case 'str':
        return { t: 'str', v: n.value };
      case 'num': {
        if (n === TRUE_NODE) return { t: 'const', id: 0x22 };
        if (n === FALSE_NODE) return { t: 'const', id: 0x23 };
        if (n === PI_NODE) return { t: 'const', id: 0x97 };
        const text = n.raw ?? (n.exact !== undefined ? n.exact.toString() : String(n.value));
        return { t: 'num', ...normalizeNumber(text) };
      }
      case 'field':
        return this.field(n.occurrence, n.name, n.rep);
      case 'var':
        return this.variable(n.name, n.rep);
      case 'get': {
        const id = GET_PARAMS.get(n.param.toLowerCase());
        if (id === undefined) throw new CalcCompileError('unknown-calc-get-parameter', `Get ( ${n.param} ) is not a known Get parameter`);
        return { t: 'get', id };
      }
      case 'unary': {
        const op = n.op.toLowerCase();
        if (op !== '-' && op !== '+' && op !== 'not') throw new CalcCompileError('unsupported-calc-operator', `operator "${n.op}" is not supported`);
        return { t: 'unary', op, a: this.node(n.a) };
      }
      case 'bin': {
        const op = n.op.toLowerCase();
        if (!BINARY_OPS[op]) throw new CalcCompileError('unsupported-calc-operator', `operator "${n.op}" is not supported`);
        return { t: 'bin', op, a: this.node(n.a), b: this.node(n.b) };
      }
      case 'let': {
        const scope = new Map<string, { name: string; slot: number }>();
        this.scopes.push(scope);
        try {
          const binds = this.bindings(n.binds, scope);
          if (binds.length === 0) throw new CalcCompileError('invalid-calc-let', 'Let needs at least one variable');
          if (binds.length > 0xffff) throw new CalcCompileError('unsupported-calc-let', 'too many Let variables');
          return { t: 'let', binds, body: this.node(n.body) };
        } finally {
          this.scopes.pop();
        }
      }
      case 'call':
        return this.call(n.name, n.args);
    }
  }

  private call(name: string, args: AstNode[]): Ir {
    if (name === '[]') {
      if (args.length === 0 || args.length > 0xffff) throw new CalcCompileError('invalid-calc-arity', 'bracketed list needs 1..65535 items');
      return { t: 'list', items: args.map((a) => this.node(a)) };
    }
    const lower = name.toLowerCase();
    if (lower === 'while') {
      const [initHalf, logicHalf] = args;
      if (args.length !== 2 || initHalf?.k !== 'let' || logicHalf?.k !== 'let') {
        throw new CalcCompileError('invalid-calc-arity', 'While expects ( [ initial ] ; condition ; [ logic ] ; result )');
      }
      const scope = new Map<string, { name: string; slot: number }>();
      this.scopes.push(scope);
      try {
        const init = this.bindings(initHalf.binds, scope);
        const cond = this.node(initHalf.body);
        const logic = this.bindings(logicHalf.binds, scope);
        const result = this.node(logicHalf.body);
        return { t: 'while', init, cond, logic, result };
      } finally {
        this.scopes.pop();
      }
    }
    const cf = this.ctx.customFunctions?.get(lower);
    const fn = FUNCTIONS.get(lower);
    if (fn && !cf) return this.builtin(fn, args);
    if (cf) return this.customCall(cf, args, false);
    const ext = externalFunction(lower);
    if (ext) {
      if (args.length > 0xffff) throw new CalcCompileError('invalid-calc-arity', `too many arguments for ${ext.name}`);
      return { t: 'ext', owner: ext.owner, index: ext.index, args: args.map((a) => this.node(a)), bare: false };
    }
    if (CONSTANTS.has(lower)) throw new CalcCompileError('invalid-calc-arity', `"${name}" takes no arguments`);
    if (UNMAPPED_FILEMAKER_FUNCTIONS.has(lower)) {
      throw new CalcCompileError('unsupported-calc-function', `function "${name}" has no known FileMaker token id`);
    }
    throw new CalcCompileError('unknown-calc-function', `function "${name}" is not a FileMaker, plug-in or custom function`);
  }

  private builtin(fn: FnSpec, args: AstNode[]): Ir {
    const n = args.length;
    const bad = (expected: string): never => {
      throw new CalcCompileError('invalid-calc-arity', `function "${fn.name}" expects ${expected} argument(s), got ${n}`);
    };
    switch (fn.kind.t) {
      case 'fixed': if (n !== fn.kind.n) bad(String(fn.kind.n)); break;
      case 'if': if (n !== 2 && n !== 3) bad('2 or 3'); break;
      case 'case': if (n < 2 || n > 0x1fffe) bad('2 or more'); break;
      case 'choose': if (n < 2 || n > 0x10000) bad('2 or more'); break;
      case 'variadic': if (n < fn.kind.min || n > Math.min(fn.kind.max, 0xffff)) bad(fn.kind.max === Infinity ? `${fn.kind.min} or more` : `${fn.kind.min}..${fn.kind.max}`); break;
      case 'evaluate': if (n !== 1 && n !== 2) bad('1 or 2'); break;
      case 'getfield': if (n !== 1) bad('1'); break;
    }
    return { t: 'call', fn, args: args.map((a) => this.node(a)) };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Emitters
// ---------------------------------------------------------------------------------------------------------------

function precedence(ir: Ir): number {
  if (ir.t === 'bin') return BINARY_OPS[ir.op].prec;
  if (ir.t === 'unary') return ir.op === 'not' ? 3 : 9;
  return 100;
}

function paren(parts: Buffer[]): Buffer {
  return Buffer.concat([OPEN, ...parts, CLOSE]);
}

function joinArgs(args: Buffer[]): Buffer {
  const out: Buffer[] = [];
  args.forEach((a, i) => {
    if (i > 0) out.push(SEP);
    out.push(a);
  });
  return Buffer.concat(out);
}

function repK5(rep: Ir | undefined): Buffer {
  return rep ? Buffer.concat([Buffer.of(0x06), emitK5(rep), Buffer.of(0x07)]) : Buffer.alloc(0);
}

function bindK5(b: Bind): Buffer {
  const target =
    b.t === 'gvar' ? Buffer.concat([encodeNameToken(0x1a, b.name), repK5(b.rep)]) : encodeNameToken(0x0b, b.name);
  return Buffer.concat([target, SPACE, Buffer.of(0x44), SPACE, emitK5(b.value)]);
}

function bindListK5(binds: readonly Bind[]): Buffer {
  return Buffer.concat([Buffer.of(0x06), joinArgs(binds.map(bindK5)), Buffer.of(0x07)]);
}

/** Source token stream: spaces around binary operators and after separators, parentheses only where precedence needs them. */
function emitK5(ir: Ir): Buffer {
  switch (ir.t) {
    case 'str': return encodeStringToken(ir.v);
    case 'num': return encodeNumberToken(ir.int, ir.frac, false);
    case 'const': return opBytes(ir.id);
    case 'field': return Buffer.concat([encodeFieldRefToken(0x16, ir.toId, ir.fieldId, ir.flags), repK5(ir.rep)]);
    case 'gvar': return Buffer.concat([encodeNameToken(0x1a, ir.name), repK5(ir.rep)]);
    case 'lvar': return encodeNameToken(0x0b, ir.name);
    case 'get': return Buffer.concat([Buffer.of(0x9b), paren([Buffer.of(0x9c, ir.id)])]);
    case 'unary': {
      const a = emitK5(ir.a);
      // A sign's operand is parsed at precedence 9 and "not" at 3: lower binary operands, and a "not" under a sign
      // (which would swallow the operators after it), need parentheses.
      const needs =
        (ir.a.t === 'bin' && precedence(ir.a) <= (ir.op === 'not' ? 3 : 9)) || (ir.op !== 'not' && ir.a.t === 'unary' && ir.a.op === 'not');
      const inner = needs ? paren([a]) : a;
      if (ir.op === 'not') return Buffer.concat([Buffer.of(0x1e), SPACE, inner]);
      return Buffer.concat([Buffer.of(ir.op === '-' ? 0x26 : 0x25), inner]);
    }
    case 'bin': {
      const p = BINARY_OPS[ir.op].prec;
      const a = emitK5(ir.a);
      const b = emitK5(ir.b);
      return Buffer.concat([
        precedence(ir.a) < p ? paren([a]) : a,
        SPACE,
        Buffer.of(BINARY_OPS[ir.op].k5),
        SPACE,
        precedence(ir.b) <= p ? paren([b]) : b,
      ]);
    }
    case 'call': return Buffer.concat([opBytes(ir.fn.id), paren([joinArgs(ir.args.map(emitK5))])]);
    case 'list': return Buffer.concat([Buffer.of(0x06), joinArgs(ir.items.map(emitK5)), Buffer.of(0x07)]);
    case 'cf': {
      const head = Buffer.concat([Buffer.of(0x1b, 0x14, 1 + ir.idBytes.length, ir.idBytes.length), ir.idBytes]);
      return ir.bare ? head : Buffer.concat([head, paren([joinArgs(ir.args.map(emitK5))])]);
    }
    case 'ext': {
      const head = Buffer.concat([Buffer.of(0x1d, 0x00, 0x00, 0x15), Buffer.from(ir.owner, 'latin1'), u16(ir.index)]);
      return ir.bare ? head : Buffer.concat([head, paren([joinArgs(ir.args.map(emitK5))])]);
    }
    case 'let':
      return Buffer.concat([Buffer.of(0xdf), paren([bindListK5(ir.binds), SEP, emitK5(ir.body)])]);
    case 'while':
      return Buffer.concat([
        Buffer.of(0xf8, 0x00),
        paren([bindListK5(ir.init), SEP, emitK5(ir.cond), SEP, bindListK5(ir.logic), SEP, emitK5(ir.result)]),
      ]);
  }
}

const K6_REP_ONE = encodeNumberToken('1', '', true);
const K6_TRUE_TEST = K6_REP_ONE;

function bindK6(b: Bind): Buffer {
  switch (b.t) {
    case 'new': return emitK6(b.value);
    case 'reassign': return Buffer.concat([Buffer.of(0xe3), emitK6(b.value), K6_REP_ONE, Buffer.of(0x18), u16(b.slot)]);
    case 'gvar':
      return Buffer.concat([Buffer.of(0xe3), emitK6(b.value), b.rep ? emitK6(b.rep) : K6_REP_ONE, encodeNameToken(0x1a, b.name)]);
  }
}

/** Argument of a whole-field function: a direct field reference is written 17 in k6. */
function emitAggArgK6(ir: Ir): Buffer {
  if (ir.t === 'field' && !ir.rep) return encodeFieldRefToken(0x17, ir.toId, ir.fieldId, ir.flags);
  return emitK6(ir);
}

function reversedK6(args: readonly Ir[], agg = false): Buffer {
  return Buffer.concat([...args].reverse().map((a) => (agg ? emitAggArgK6(a) : emitK6(a))));
}

/** Executable prefix (Polish) form. */
function emitK6(ir: Ir): Buffer {
  switch (ir.t) {
    case 'str': return encodeStringToken(ir.v);
    case 'num': return encodeNumberToken(ir.int, ir.frac, true);
    case 'const': return opBytes(ir.id);
    case 'field':
      return ir.rep
        ? Buffer.concat([Buffer.of(0x89), encodeFieldRefToken(0x17, ir.toId, ir.fieldId, ir.flags), emitK6(ir.rep)])
        : encodeFieldRefToken(0x16, ir.toId, ir.fieldId, ir.flags);
    case 'gvar':
      return ir.rep
        ? Buffer.concat([Buffer.of(0xe4), emitK6(ir.rep), encodeNameToken(0x1a, ir.name)])
        : encodeNameToken(0x1a, ir.name);
    case 'lvar': return Buffer.concat([Buffer.of(0x18), u16(ir.slot)]);
    case 'get': return Buffer.of(0x9b, ir.id);
    case 'unary':
      if (ir.op === 'not') return Buffer.concat([Buffer.of(0x1e), emitK6(ir.a)]);
      if (ir.op === '-') return Buffer.concat([Buffer.of(0x2c), emitK6(ir.a)]);
      return emitK6(ir.a); // unary plus has no executable token
    case 'bin': return Buffer.concat([Buffer.of(BINARY_OPS[ir.op].k5), emitK6(ir.a), emitK6(ir.b)]);
    case 'call': {
      const fn = ir.fn;
      const op = opBytes(fn.id);
      const n = ir.args.length;
      switch (fn.kind.t) {
        case 'fixed': {
          const ordered = fn.reverseK6 ? [...ir.args].reverse() : ir.args;
          return Buffer.concat([
            op,
            ...ordered.map((a, i) => (fn.aggregate === true || (fn.aggregate === 'first' && i === 0) ? emitAggArgK6(a) : emitK6(a))),
          ]);
        }
        case 'if':
          return Buffer.concat([op, ...ir.args.map(emitK6), n === 2 ? Buffer.of(0x00) : Buffer.alloc(0)]);
        case 'case': {
          const parts: Buffer[] = [];
          for (let i = 0; i + 1 < n; i += 2) parts.push(emitK6(ir.args[i]), emitK6(ir.args[i + 1]));
          if (n % 2 === 1) parts.push(K6_TRUE_TEST, emitK6(ir.args[n - 1]));
          return Buffer.concat([op, u16(Math.ceil(n / 2)), ...parts]);
        }
        case 'choose':
          return Buffer.concat([op, u16(n - 1), ...ir.args.map(emitK6)]);
        case 'variadic':
          return Buffer.concat([op, u16(n), reversedK6(ir.args, fn.aggregate === true)]);
        case 'evaluate':
          return Buffer.concat([op, u16(n), Buffer.of(0x00, 0x00), reversedK6(ir.args)]);
        case 'getfield':
          return Buffer.concat([op, Buffer.of(0x00, 0x00), emitK6(ir.args[0])]);
      }
      break;
    }
    case 'list': return Buffer.concat([Buffer.of(0x19), u16(ir.items.length), reversedK6(ir.items)]);
    case 'cf':
      return Buffer.concat([
        Buffer.of(0x1c), u16(ir.args.length), Buffer.of(0x14, 1 + ir.idBytes.length, ir.idBytes.length), ir.idBytes,
        reversedK6(ir.args),
      ]);
    case 'ext':
      return Buffer.concat([
        Buffer.of(0x1d), u16(ir.args.length), Buffer.of(0x15), Buffer.from(ir.owner, 'latin1'), u16(ir.index), reversedK6(ir.args),
      ]);
    case 'let':
      return Buffer.concat([Buffer.of(0xdf), u16(ir.binds.length), ...ir.binds.map(bindK6), emitK6(ir.body)]);
    case 'while':
      if (ir.init.length > 0xffff || ir.logic.length > 0xffff) throw new CalcCompileError('unsupported-calc-let', 'too many While variables');
      return Buffer.concat([
        Buffer.of(0xf8, 0x00), u16(ir.init.length), ...ir.init.map(bindK6), emitK6(ir.cond),
        u16(ir.logic.length), ...ir.logic.map(bindK6), emitK6(ir.result),
      ]);
  }
  throw new CalcCompileError('unsupported-calc-node', 'calculation expression is not supported');
}

// ---------------------------------------------------------------------------------------------------------------
// Compiler entry point
// ---------------------------------------------------------------------------------------------------------------

/** `!=` is accepted as `≠` (outside text constants and comments). */
function normalizeSource(formula: string): string {
  if (!formula.includes('!=')) return formula;
  return formula.replace(/"(?:\\.|[^"\\])*"?|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|!=/g, (m) => (m === '!=' ? '≠' : m));
}

function nameTableFor(ctx: CalcCompileContext): NameTable {
  const fieldNames = ctx.localFields ? [...ctx.localFields.values()].map((f) => f.name) : [];
  const occurrences: [string, string[]][] = [];
  const seen = new Set<string>();
  if (ctx.contextOccurrenceName && ctx.localFields) {
    occurrences.push([ctx.contextOccurrenceName, fieldNames]);
    seen.add(ctx.contextOccurrenceName.toLowerCase());
  }
  for (const occ of ctx.occurrences?.values() ?? []) {
    if (seen.has(occ.name.toLowerCase())) continue;
    seen.add(occ.name.toLowerCase());
    occurrences.push([occ.name, [...occ.fields.values()].map((f) => f.name)]);
  }
  return new NameTable({ fields: fieldNames, occurrences });
}

function compileOnce(formula: string, ctx: CalcCompileContext, names: NameTable): { k5: Buffer; k6: Buffer; referenced: number[] } {
  let ast: AstNode;
  try {
    ast = parse(normalizeSource(formula), names);
  } catch (err) {
    throw new CalcCompileError('invalid-calculation-syntax', err instanceof Error ? err.message : 'formula parse failed');
  }
  const resolver = new Resolver(ctx);
  let ir: Ir;
  try {
    ir = resolver.node(ast);
  } catch (err) {
    if (err instanceof CalcCompileError) throw err;
    if (err instanceof RangeError) throw new CalcCompileError('unsupported-calc-nesting', 'calculation is nested too deeply');
    throw err;
  }
  let k5: Buffer;
  let k6: Buffer;
  try {
    k5 = emitK5(ir);
    k6 = emitK6(ir);
  } catch (err) {
    if (err instanceof CalcCompileError) throw err;
    if (err instanceof RangeError) throw new CalcCompileError('unsupported-calc-nesting', 'calculation is nested too deeply');
    throw err;
  }
  return { k5, k6, referenced: [...resolver.referenced] };
}

/**
 * Compiles a FileMaker calculation formula into native `k4` (context TO ref), `k5` (source token stream) and
 * `k6` (prefix Polish executable bytecode). The k5 stream is decoded back through vendor/fmp12-reader's
 * decodeCalc(); the decoded text must compile again to the identical k5 and k6 bytes.
 */
export function compileCalcFormula(formula: string, ctx: CalcCompileContext): CompiledCalc {
  if (typeof formula !== 'string' || formula.trim().length === 0 || formula.length > MAX_CALC_FORMULA_LENGTH) {
    throw new CalcCompileError(
      'invalid-calculation',
      `calculation formula must be a non-empty string (<= ${MAX_CALC_FORMULA_LENGTH} chars)`,
    );
  }
  const names = nameTableFor(ctx);
  const first = compileOnce(formula, ctx, names);
  const k4 = ctx.contextOccurrenceId !== undefined ? encodeToRef(ctx.contextOccurrenceId) : Buffer.of(0x01, 0x00);

  // Round trip: decode k5 with the reader's decoder, then recompile the decoded text.
  const toNames = new Map<number, { name: string; fields: Map<number, string> }>();
  for (const occ of ctx.occurrences?.values() ?? []) {
    toNames.set(occ.id, { name: occ.name, fields: new Map([...occ.fields.values()].map((f) => [f.id, f.name])) });
  }
  if (ctx.contextOccurrenceId !== undefined && ctx.localFields) {
    toNames.set(ctx.contextOccurrenceId, {
      name: ctx.contextOccurrenceName ?? toNames.get(ctx.contextOccurrenceId)?.name ?? '',
      fields: new Map([...ctx.localFields.values()].map((f) => [f.id, f.name])),
    });
  }
  const cfNames = new Map<number, string>([...(ctx.customFunctions?.values() ?? [])].map((c) => [c.id, c.name]));
  let decodedText: string;
  try {
    const decoded = decodeCalc(
      first.k5,
      (toId, fieldId, qualified) => {
        const to = toNames.get(toId ?? -1);
        const fname = to?.fields.get(fieldId ?? -1) ?? `⟨field:${fieldId}⟩`;
        return qualified ? `${to?.name ?? '⟨to⟩'}::${fname}` : fname;
      },
      (id) => cfNames.get(id) ?? `⟨cf:${id}⟩`,
    );
    if (decoded.unknown.length > 0 || decoded.text.trim().length === 0) {
      throw new CalcCompileError('calc-roundtrip-failed', `compiled calculation decodes with unknown tokens (${decoded.unknown.join(', ')})`);
    }
    decodedText = decoded.text;
  } catch (err) {
    if (err instanceof CalcCompileError) throw err;
    if (err instanceof CalcDecodeError) {
      throw new CalcCompileError('calc-roundtrip-failed', `compiled calculation failed native token decoding: ${err.message}`);
    }
    throw err;
  }
  let second: { k5: Buffer; k6: Buffer };
  try {
    second = compileOnce(decodedText, ctx, names);
  } catch (err) {
    throw new CalcCompileError(
      'calc-roundtrip-failed',
      `decoded calculation text does not recompile: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!second.k5.equals(first.k5) || !second.k6.equals(first.k6)) {
    throw new CalcCompileError('calc-roundtrip-failed', 'decoded calculation text recompiles to different native tokens');
  }

  return { k4, k5: first.k5, k6: first.k6, referencedFieldIds: first.referenced };
}

// ---------------------------------------------------------------------------------------------------------------
// Shared context builder & chunked calc node writer
// ---------------------------------------------------------------------------------------------------------------

const customFunctionCache = new WeakMap<DesignPlanningContext, Map<string, CalcCustomFunctionInfo>>();

function planningCustomFunctions(ctx: DesignPlanningContext): Map<string, CalcCustomFunctionInfo> {
  let out = customFunctionCache.get(ctx);
  if (out) return out;
  out = new Map();
  try {
    for (const [id, c] of readNode(ctx.db, 16, 5)?.numbered() ?? []) {
      const name = c.name;
      if (!name) continue;
      const params = c.text(33);
      const parameterCount = params === undefined || params.trim() === '' ? 0 : params.split(';').length;
      out.set(name.toLowerCase(), { id, name, parameterCount });
    }
  } catch {
    // A tree without the custom function catalog compiles without custom functions.
  }
  customFunctionCache.set(ctx, out);
  return out;
}

function tableFields(table: { fields: Map<number, { id: number; name: string; kind: string; type: string }> }): Map<string, CalcFieldInfo> {
  const m = new Map<string, CalcFieldInfo>();
  for (const f of table.fields.values()) m.set(f.name.toLowerCase(), { id: f.id, name: f.name, kind: f.kind, type: f.type });
  return m;
}

/** Calculation context from the design planning state: context fields, every occurrence's fields, custom functions. */
export function buildCalcContextFromPlanning(
  ctx: DesignPlanningContext,
  contextOccurrenceId?: number,
  targetFieldId?: number,
): CalcCompileContext {
  const occurrences = new Map<string, CalcOccurrenceInfo>();
  const fieldsByTable = new Map<number, Map<string, CalcFieldInfo>>();
  for (const occ of ctx.occurrences.values()) {
    const table = ctx.tables.get(occ.tableId);
    if (!table) continue;
    let fields = fieldsByTable.get(table.id);
    if (!fields) fieldsByTable.set(table.id, (fields = tableFields(table)));
    occurrences.set(occ.name.toLowerCase(), { id: occ.id, name: occ.name, fields });
  }
  const customFunctions = planningCustomFunctions(ctx);
  const contextOcc = contextOccurrenceId !== undefined ? ctx.occurrences.get(contextOccurrenceId) : undefined;
  const localFields = contextOcc ? fieldsByTable.get(contextOcc.tableId) : undefined;
  return {
    ...(contextOcc && localFields
      ? { contextOccurrenceId: contextOcc.id, contextOccurrenceName: contextOcc.name, localFields }
      : {}),
    ...(targetFieldId !== undefined ? { targetFieldId } : {}),
    occurrences,
    customFunctions,
  };
}

type CalcEntryKind = 'kv' | 'segment';

/** Where a calc node keeps its token streams: inline form per key, and the entries of each long-value child node. */
export interface CalcStorageState {
  readonly inline: Map<number, Set<CalcEntryKind>>;
  readonly long: Map<number, Map<number, Set<CalcEntryKind>>>;
}

function addKind<K>(m: Map<K, Set<CalcEntryKind>>, k: K, kind: CalcEntryKind): void {
  let set = m.get(k);
  if (!set) m.set(k, (set = new Set()));
  set.add(kind);
}

/** Storage state of an existing calc node (k5 and k6 inline kv / segment entries and long child node entries). */
export function calcStorageStateOf(existing: TreeNode | CalcStorageState | undefined): CalcStorageState {
  if (existing && 'inline' in existing && 'long' in existing) return existing;
  const state: CalcStorageState = { inline: new Map(), long: new Map() };
  const node = existing as TreeNode | undefined;
  if (!node) return state;
  for (const key of [5, 6]) {
    if (node.kv.has(key)) addKind(state.inline, key, 'kv');
    if (node.segments.has(key)) addKind(state.inline, key, 'segment');
    const child = node.child(key);
    if (child) {
      const parts = new Map<number, Set<CalcEntryKind>>();
      for (const k of child.kv.keys()) addKind(parts, k, 'kv');
      for (const k of child.segments.keys()) addKind(parts, k, 'segment');
      if (parts.size > 0) state.long.set(key, parts);
    }
  }
  return state;
}

const entryKey = (kind: CalcEntryKind, index: number): CatalogEdit['key'] =>
  kind === 'kv' ? { kind: 'kv', key: index } : { kind: 'segment', index };

/**
 * Writes one token stream and deletes every stale representation by its exact kind and index. Never deletes a
 * subtree: remote execution applies puts before deletes, so a delete may only name an entry that no put of
 * this call writes.
 */
function pushCalcStream(edits: CatalogEdit[], path: Buffer[], key: number, bytes: Buffer, state: CalcStorageState): void {
  const childPath = [...path, encPathInt(key)];
  const oldInline = state.inline.get(key) ?? new Set<CalcEntryKind>();
  const oldParts = state.long.get(key) ?? new Map<number, Set<CalcEntryKind>>();
  const dropInline = (keep: CalcEntryKind | undefined): void => {
    for (const kind of oldInline) if (kind !== keep) edits.push({ op: 'delete', path, key: entryKey(kind, key) });
  };
  const dropLong = (keepUpTo: number, kept: Map<number, CalcEntryKind>): void => {
    for (const idx of [...oldParts.keys()].sort((a, b) => a - b)) {
      for (const kind of oldParts.get(idx)!) {
        if (idx === 0 && kind === 'kv' && keepUpTo > 0) continue; // k0 is rewritten in place
        if (idx >= 1 && idx <= keepUpTo && kept.get(idx) === kind) continue; // replaced by a put of the same entry
        edits.push({ op: 'delete', path: childPath, key: entryKey(kind, idx) });
      }
    }
  };
  const newInline = new Map<number, Set<CalcEntryKind>>();
  const newParts = new Map<number, Set<CalcEntryKind>>();

  if (bytes.length <= MAX_INLINE_CALC_SEGMENT) {
    const kind: CalcEntryKind = bytes.length <= MAX_INLINE_VALUE ? 'kv' : 'segment';
    edits.push({ op: 'put', path, key: entryKey(kind, key), data: bytes });
    dropInline(kind);
    dropLong(0, new Map());
    addKind(newInline, key, kind);
  } else {
    // Long value: child node `key` holding k0 = total length and parts 1..N (kv when <= 228 bytes, else segment).
    dropInline(undefined);
    const count = Math.ceil(bytes.length / CALC_LONG_PART_SIZE);
    const kept = new Map<number, CalcEntryKind>();
    edits.push({ op: 'put', path: childPath, key: { kind: 'kv', key: 0 }, data: u32be(bytes.length) });
    addKind(newParts, 0, 'kv');
    for (let idx = 1; idx <= count; idx++) {
      const slice = Buffer.from(bytes.subarray((idx - 1) * CALC_LONG_PART_SIZE, idx * CALC_LONG_PART_SIZE));
      const kind: CalcEntryKind = slice.length <= MAX_INLINE_VALUE ? 'kv' : 'segment';
      kept.set(idx, kind);
      edits.push({ op: 'put', path: childPath, key: entryKey(kind, idx), data: slice });
      addKind(newParts, idx, kind);
    }
    dropLong(count, kept);
  }
  // Record the effective state so a later write of the same node in this plan deletes the right entries.
  if (newInline.size) state.inline.set(key, newInline.get(key)!);
  else state.inline.delete(key);
  if (newParts.size) state.long.set(key, newParts);
  else state.long.delete(key);
}

/**
 * Catalog edits writing a compiled calculation under `basePath` (e.g. `[table, 3, 5, field, 5]`): k4, then k5
 * and k6 inline (kv up to 228 bytes, one segment up to 999) or as a child node of 1000-byte parts that
 * calcTokens() reads back with longBytes(). `existing` (the calc node read from the file, or a storage state
 * from calcStorageStateOf) names the representations being replaced; each is deleted by its exact entry, and
 * a passed state object is updated to the written state. Without `existing`, the other inline form of each
 * stream is deleted anyway (a delete of an absent entry is a no-op); long child parts cannot be known then.
 */
export function buildCalcNodeEdits(
  basePath: readonly number[],
  compiled: CompiledCalc,
  existing?: TreeNode | CalcStorageState,
): CatalogEdit[] {
  const path = basePath.map((n) => encPathInt(n));
  const edits: CatalogEdit[] = [];
  let state: CalcStorageState;
  if (existing === undefined) {
    state = { inline: new Map(), long: new Map() };
    for (const key of [5, 6]) state.inline.set(key, new Set<CalcEntryKind>(['kv', 'segment']));
  } else {
    state = calcStorageStateOf(existing);
  }
  if (compiled.k4.length > 0) edits.push({ op: 'put', path, key: { kind: 'kv', key: 4 }, data: compiled.k4 });
  pushCalcStream(edits, path, 5, compiled.k5, state);
  pushCalcStream(edits, path, 6, compiled.k6, state);
  return edits;
}

/** Effective calc node storage per planning context, so repeated writes of one field in a batch see earlier ones. */
const calcStorageByPlan = new WeakMap<DesignPlanningContext, Map<string, CalcStorageState>>();

// ---------------------------------------------------------------------------------------------------------------
// set_field_calculation
// ---------------------------------------------------------------------------------------------------------------

export type CalcResultType = 'text' | 'number' | 'date' | 'time' | 'timestamp' | 'container';

const RESULT_TYPE_CODES: Record<CalcResultType, number> = { text: 1, number: 2, date: 3, time: 4, timestamp: 5, container: 6 };

export interface SetFieldCalculationOperation extends DesignExtensionOperation {
  readonly op: 'set_field_calculation';
  readonly handle?: string;
  readonly tableId: IdOrHandle;
  /** Provide fieldId to update an existing calculation field in place, or name to create a new one. */
  readonly fieldId?: IdOrHandle;
  readonly name?: string;
  readonly resultType?: CalcResultType;
  readonly contextOccurrenceId?: IdOrHandle;
  readonly formula: string;
  /** Stored calculation (default false when creating; an update keeps the field's current storage). */
  readonly stored?: boolean;
}

const COMPILE_VALIDATION_CODES = new Set([
  'unknown-calc-field', 'unknown-calc-occurrence', 'unknown-calc-function', 'unknown-calc-get-parameter',
]);

function handleSetFieldCalculation(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as SetFieldCalculationOperation;
  if (op.stored !== undefined && typeof op.stored !== 'boolean') {
    ctx.fail('validation-error', 'invalid-calc-stored', 'stored must be a boolean');
  }
  if (op.resultType !== undefined && !Object.hasOwn(RESULT_TYPE_CODES, op.resultType)) {
    ctx.fail('unsupported', 'unsupported-calc-result-type', `calculation result type "${String(op.resultType)}" is not supported`);
  }
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);

  // Context TO: explicit, or the first occurrence of the table.
  let contextOccId: number;
  if (op.contextOccurrenceId !== undefined) {
    contextOccId = ctx.resolveId(op.contextOccurrenceId, 'contextOccurrenceId');
  } else {
    const found = [...ctx.occurrences.values()].find((o) => o.tableId === tableId);
    if (!found) ctx.fail('validation-error', 'missing-context-occurrence', `no table occurrence found for table "${table.name}"`);
    contextOccId = found.id;
  }
  const contextOcc = ctx.occurrences.get(contextOccId);
  if (!contextOcc) ctx.fail('validation-error', 'unknown-occurrence', `context occurrence ${contextOccId} does not exist`);
  if (contextOcc.tableId !== tableId) {
    ctx.fail('validation-error', 'context-occurrence-mismatch', `occurrence "${contextOcc.name}" does not belong to table "${table.name}"`);
  }

  const populated = !table.recordsKnown || table.rowCount > 0;
  const isUpdate = op.fieldId !== undefined;
  let fieldId: number;
  let fieldName: string;
  let resultType: CalcResultType;
  let stored: boolean;
  let previousType: CalcResultType | undefined;

  if (isUpdate) {
    fieldId = ctx.resolveId(op.fieldId!, 'fieldId');
    const existing = table.fields.get(fieldId);
    if (!existing) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table.name}"`);
    if (existing.kind !== 'calculation') {
      ctx.fail('unsupported', 'cannot-convert-normal-to-calc', `field "${existing.name}" is not a calculation field`);
    }
    if (op.name !== undefined && op.name !== existing.name) {
      if (typeof op.name !== 'string' || op.name.trim().length === 0 || op.name.length > 64 || op.name.trim() !== op.name) {
        ctx.fail('validation-error', 'invalid-field-name', 'calculation field name must be 1..64 trimmed characters');
      }
      for (const f of table.fields.values()) {
        if (f.id !== fieldId && f.name.toLowerCase() === op.name.toLowerCase()) {
          ctx.fail('conflict', 'duplicate-field-name', `field "${op.name}" already exists on table "${table.name}"`);
        }
      }
      try {
        encodeText(op.name);
        catalogCollationWeights(op.name);
      } catch (err) {
        ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported field name');
      }
      fieldName = op.name;
    } else {
      fieldName = existing.name;
    }
    if (!Object.hasOwn(RESULT_TYPE_CODES, existing.type)) {
      ctx.fail('unsupported', 'unsupported-calc-result-type', `existing calculation result type "${existing.type}" is not supported`);
    }
    previousType = existing.type as CalcResultType;
    resultType = op.resultType ?? previousType;
    const wasStored = (existing.k2[9] & 0x02) === 0;
    stored = op.stored ?? wasStored;
    if ((stored || wasStored) && populated) {
      ctx.fail(
        'unsupported',
        'stored-calculation-populated-table',
        `stored calculation "${existing.name}" cannot be written on table "${table.name}" while it has (or may have) records`,
      );
    }
  } else {
    if (typeof op.name !== 'string' || op.name.trim().length === 0 || op.name.length > 64 || op.name.trim() !== op.name) {
      ctx.fail('validation-error', 'invalid-field-name', 'calculation field name must be 1..64 trimmed characters');
    }
    fieldName = op.name;
    for (const f of table.fields.values()) {
      if (f.name.toLowerCase() === fieldName.toLowerCase()) {
        ctx.fail('conflict', 'duplicate-field-name', `field "${fieldName}" already exists on table "${table.name}"`);
      }
    }
    resultType = op.resultType ?? 'text';
    stored = op.stored ?? false;
    if (stored && populated) {
      ctx.fail(
        'unsupported',
        'stored-calculation-populated-table',
        `stored calculation fields cannot be added to table "${table.name}" while it has (or may have) records`,
      );
    }
    try {
      encodeText(fieldName);
      catalogCollationWeights(fieldName);
    } catch (err) {
      ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported field name');
    }
    fieldId = table.maxFieldId + 1;
  }

  if (typeof op.formula !== 'string') ctx.fail('validation-error', 'invalid-calculation', 'formula must be a string');
  let compiled: CompiledCalc;
  try {
    compiled = compileCalcFormula(op.formula, buildCalcContextFromPlanning(ctx, contextOccId, fieldId));
  } catch (err) {
    if (err instanceof CalcCompileError) {
      const cat = err.code.startsWith('invalid-') || COMPILE_VALIDATION_CODES.has(err.code) ? 'validation-error' : 'unsupported';
      ctx.fail(cat, err.code, err.message);
    }
    throw err;
  }

  if (!isUpdate) {
    table.maxFieldId = fieldId;
    table.fieldCount += 1;
  }
  ctx.registerHandle(op.handle, fieldId);

  const T = encPathInt(tableId);
  const Fp = encPathInt(fieldId);
  const SF = encodeSerialKey(fieldId);
  const typeCode = RESULT_TYPE_CODES[resultType];
  const typeTag = typeCode * 4;
  const noRefs = compiled.referencedFieldIds.length === 0;

  let k2: Buffer;
  if (isUpdate) {
    k2 = Buffer.from(table.fields.get(fieldId)!.k2);
  } else {
    k2 = Buffer.alloc(26);
    k2[0] = 2; // calculation
    k2[7] = 0x15; // English
    k2.writeUInt32BE(1, 16);
    k2.writeUInt16BE(1, 24);
  }
  k2[1] = typeCode;
  // Byte 9: bit1 not stored, bit3 set when the formula reads no field (observed on constant calculations).
  k2[9] = (k2[9] & ~0x0a) | (stored ? 0 : 0x02) | (noRefs ? 0x08 : 0);
  if (!stored) k2[8] &= ~0xa0; // unstored calculations carry no index

  table.fieldCatalogModCount += 1;
  const edits: CatalogEdit[] = ctx.edits;
  const fieldIndexPath = [T, Buffer.of(3), Buffer.of(1), Buffer.of(6)];

  if (!isUpdate) {
    const cw = catalogCollationWeights(fieldName);
    edits.push(
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(table.maxFieldId) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(table.fieldCount) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
      {
        op: 'put',
        path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(1)],
        key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
        data: SF,
      },
      {
        op: 'put',
        path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(3)],
        key: { kind: 'kvlong', key: u32be(fieldId) },
        data: SF,
      },
      {
        op: 'put',
        path: fieldIndexPath,
        key: { kind: 'kvlong', key: Buffer.concat([Buffer.of(2, typeTag), cw, Buffer.of(0, 0)]) },
        data: SF,
      },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 2 }, data: k2 },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 16 }, data: encodeText(fieldName) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 251 }, data: encodeSerialKey(1) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
    );
    table.fields.set(fieldId, { id: fieldId, name: fieldName, kind: 'calculation', type: resultType, k2, index: 'none' });
  } else {
    edits.push(
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 2 }, data: k2 },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
    );
    const existing = table.fields.get(fieldId)!;
    const renamed = existing.name !== fieldName;
    const typeChanged = previousType !== undefined && previousType !== resultType;
    if (renamed) {
      const oldCw = catalogCollationWeights(existing.name);
      const newCw = catalogCollationWeights(fieldName);
      edits.push(
        { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), Fp], key: { kind: 'kv', key: 16 }, data: encodeText(fieldName) },
        { op: 'delete', path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(1)], key: { kind: 'kvlong', key: Buffer.concat([oldCw, Buffer.of(0, 0, 0)]) } },
        { op: 'put', path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(1)], key: { kind: 'kvlong', key: Buffer.concat([newCw, Buffer.of(0, 0, 0)]) }, data: SF },
      );
    }
    if (renamed || typeChanged) {
      // The typed field-name index key starts with (kind, type tag) followed by collation weights.
      const oldTag = RESULT_TYPE_CODES[previousType ?? resultType] * 4;
      let oldKey: Buffer | undefined;
      try {
        for (const e of readNode(ctx.db, tableId, 3, 1, 6)?.kvLong ?? []) {
          if (Buffer.from(e.data).equals(SF) && e.key[0] === 2) {
            oldKey = Buffer.from(e.key);
            break;
          }
        }
      } catch {
        oldKey = undefined;
      }
      const oldCw = catalogCollationWeights(existing.name);
      const newCw = catalogCollationWeights(fieldName);
      oldKey ??= Buffer.concat([Buffer.of(2, oldTag), oldCw, Buffer.of(0, 0)]);
      const newKey = Buffer.concat([Buffer.of(2, typeTag | (oldKey[1] & 0x03)), newCw, Buffer.of(0, 0)]);
      edits.push(
        { op: 'delete', path: fieldIndexPath, key: { kind: 'kvlong', key: oldKey } },
        { op: 'put', path: fieldIndexPath, key: { kind: 'kvlong', key: newKey }, data: SF },
      );
    }
    existing.name = fieldName;
    existing.k2 = k2;
    existing.type = resultType;
  }

  // Formula child node [T, 3, 5, F, 5]: k4 (context TO ref), k5 (source tokens), k6 (executable bytecode)
  let planStates = calcStorageByPlan.get(ctx);
  if (!planStates) calcStorageByPlan.set(ctx, (planStates = new Map()));
  const stateKey = `${tableId}/${fieldId}`;
  let storage = planStates.get(stateKey);
  if (!storage) {
    let existingCalcNode: TreeNode | undefined;
    if (isUpdate) {
      try {
        existingCalcNode = readNode(ctx.db, tableId, 3, 5, fieldId, 5);
      } catch {
        existingCalcNode = undefined;
      }
    }
    storage = calcStorageStateOf(existingCalcNode);
    planStates.set(stateKey, storage);
  }
  // `storage` is updated in place to the state these edits write.
  edits.push(...buildCalcNodeEdits([tableId, 3, 5, fieldId, 5], compiled, storage));

  ctx.results.push({
    op: 'set_field_calculation',
    ...(op.handle ? { handle: op.handle } : {}),
    id: fieldId,
    tableId,
    fieldId,
    name: fieldName,
  });
}

registerDesignExtension('set_field_calculation', handleSetFieldCalculation);
