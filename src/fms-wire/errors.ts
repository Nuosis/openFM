// Bounded, safe error taxonomy for openFM's outbound FileMaker Server wire client.
// Messages must never include raw credentials, connection keys, or internal stack traces.

export type FmsWireErrorCode =
  | 'host-not-allowed'
  | 'invalid-target'
  | 'tls-untrusted'
  | 'fms-unreachable'
  | 'protocol-unsupported'
  | 'protocol-malformed'
  | 'corba-exception'
  | 'sign-in-failed'
  | 'account-disabled'
  | 'password-expired'
  | 'file-not-found'
  | 'permission-denied'
  | 'resource-limit'
  | 'timeout'
  | 'disconnected'
  | 'probe-required';

export class FmsWireError extends Error {
  readonly code: FmsWireErrorCode;
  readonly fmCode?: number;

  constructor(code: FmsWireErrorCode, message: string, fmCode?: number) {
    super(message);
    this.name = 'FmsWireError';
    this.code = code;
    if (fmCode !== undefined) this.fmCode = fmCode;
  }
}

export function mapFmErrorCode(fmCode: number, context: string): FmsWireError {
  switch (fmCode) {
    case 9:
      return new FmsWireError('permission-denied', `${context}: insufficient privileges (FM ${fmCode})`, fmCode);
    case 100:
      return new FmsWireError('file-not-found', `${context}: file is missing or not open (FM ${fmCode})`, fmCode);
    case 210:
      return new FmsWireError('account-disabled', `${context}: account is disabled (FM ${fmCode})`, fmCode);
    case 211:
      return new FmsWireError('password-expired', `${context}: password [PII:PASSWORD:31] or change required (FM ${fmCode})`, fmCode);
    case 212:
      return new FmsWireError('sign-in-failed', `${context}: invalid account or password [PII:PASSWORD:32] ${fmCode})`, fmCode);
    default:
      return new FmsWireError('protocol-unsupported', `${context}: FileMaker error ${fmCode}`, fmCode);
  }
}
