// Bounded, safe error taxonomy for openFM's outbound FileMaker Server HTTPS client (Data API & OData v4).
// Messages must never include raw credentials, tokens, or internal stack traces.

export type FmsHttpErrorCode =
  | 'host-not-allowed'
  | 'invalid-target'
  | 'tls-untrusted'
  | 'fms-unreachable'
  | 'protocol-unsupported'
  | 'protocol-malformed'
  | 'sign-in-failed'
  | 'account-disabled'
  | 'password-expired'
  | 'file-not-found'
  | 'permission-denied'
  | 'resource-limit'
  | 'timeout'
  | 'disconnected';

export class FmsHttpError extends Error {
  readonly code: FmsHttpErrorCode;
  readonly fmCode?: number;

  constructor(code: FmsHttpErrorCode, message: string, fmCode?: number) {
    super(message);
    this.name = 'FmsHttpError';
    this.code = code;
    if (fmCode !== undefined) this.fmCode = fmCode;
  }
}

export function mapFmErrorCode(fmCode: number, context: string): FmsHttpError {
  switch (fmCode) {
    case 9:
      return new FmsHttpError('permission-denied', `${context}: insufficient privileges (FM ${fmCode})`, fmCode);
    case 100:
      return new FmsHttpError('file-not-found', `${context}: file is missing or not open (FM ${fmCode})`, fmCode);
    case 210:
      return new FmsHttpError('account-disabled', `${context}: account is disabled (FM ${fmCode})`, fmCode);
    case 211:
      return new FmsHttpError('password-expired', `${context}: account credentials expired or change required (FM ${fmCode})`, fmCode);
    case 212:
      return new FmsHttpError('sign-in-failed', `${context}: invalid account or credentials (FM ${fmCode})`, fmCode);
    default:
      return new FmsHttpError('protocol-unsupported', `${context}: FileMaker error ${fmCode}`, fmCode);
  }
}
