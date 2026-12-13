// K10's DBDateTimeKey content. HBAbstractKey adds an outer length byte in memory;
// the stored first byte is the length of the remaining date/numeric content.
// DBUserAccount::GetStatusInfo/TestFMPassword use the microseconds as status bits.

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const leap = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

function dateDays(year, month, day) {
  if (year < 1 || month < 1 || month > 12 || day < 1 ||
      day > MONTH_DAYS[month - 1] + (month === 2 && leap(year) ? 1 : 0)) {
    throw new Error('Invalid account status date');
  }
  const previous = year - 1;
  let days = 365 * previous + Math.floor(previous / 4) - Math.floor(previous / 100) + Math.floor(previous / 400) + day;
  for (let m = 1; m < month; m++) days += MONTH_DAYS[m - 1] + (m === 2 && leap(year) ? 1 : 0);
  return days;
}

export function decodeAccountStatus(data) {
  // Native GetStatusInfo's absent-member default is 1024-01-01, midnight.
  if (data === undefined) return { year: 1024, month: 1, day: 1, days: dateDays(1024, 1, 1), microseconds: 0, disabled: false, mustChangePassword: false };
  if (!(data instanceof Uint8Array) || data.length < 6 || data.length > 130 || data[0] !== data.length - 1) {
    throw new Error('Invalid account status key');
  }
  const year = ((data[1] << 16 | data[2] << 8) >>> 10) & 0x1fff;
  const month = ((data[2] << 8 | data[3]) >>> 6) & 15;
  const day = data[3] & 63;
  const days = dateDays(year, month, day);
  // Time is a nonnegative DBFixPtKey: sign/exponent word, then decimal
  // nibbles encoded as digit+1. A zero low nibble is padding, not a digit.
  const word = data[4] << 8 | data[5];
  if (!(word & 0x8000)) throw new Error('Negative account status time');
  const integerDigits = word & 0x7fff;
  let digits = '';
  for (const byte of data.subarray(6)) {
    if (byte <= 15) continue;
    const high = (byte >>> 4) - 1;
    const low = (byte & 15) - 1;
    if (high > 9 || low > 9) throw new Error('Invalid account status decimal digit');
    digits += high;
    if (low >= 0) digits += low;
  }
  if (integerDigits > digits.length) throw new Error('Invalid account status decimal exponent');
  const seconds = Number(digits.slice(0, integerDigits) || '0');
  const fraction = digits.slice(integerDigits);
  // Status flags occupy integral microseconds. Reject excess precision rather
  // than guessing how a noncanonical account timestamp should be rounded.
  if (seconds >= 86400 || fraction.length > 6) throw new Error('Unsupported account status time');
  const microseconds = Number(fraction.padEnd(6, '0'));
  return { year, month, day, days, microseconds, disabled: !!(microseconds & 0x80000), mustChangePassword: !!(microseconds & 0x40000) };
}
