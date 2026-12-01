import { hashPin, pinMatches, weakPinReason } from './transaction-pin';

describe('transaction PIN rules (ADR-18)', () => {
  it('accepts a plain six-digit PIN', () => {
    expect(weakPinReason('482915', '1990-03-15')).toBeUndefined();
  });

  it.each([
    ['12345', 'FORMAT'],
    ['1234567', 'FORMAT'],
    ['12a456', 'FORMAT'],
    ['', 'FORMAT'],
    ['000000', 'REPEATED'],
    ['111111', 'REPEATED'],
    ['123456', 'SEQUENTIAL'],
    ['234567', 'SEQUENTIAL'],
    ['654321', 'SEQUENTIAL'],
    ['987654', 'SEQUENTIAL'],
  ])('refuses %s as %s', (pin, reason) => {
    expect(weakPinReason(pin, null)).toBe(reason);
  });

  it('refuses the holder birth date as ddmmyy and as yymmdd, but only for that holder', () => {
    expect(weakPinReason('150390', '1990-03-15')).toBe('BIRTH_DATE');
    expect(weakPinReason('900315', '1990-03-15')).toBe('BIRTH_DATE');
    expect(weakPinReason('150390', '1991-03-15')).toBeUndefined();
    expect(weakPinReason('150390', null)).toBeUndefined();
  });

  it('hashes with the key and the user id; a hash only matches the same pin, user and key', () => {
    const key = 'k'.repeat(32);
    const stored = hashPin('482915', 'user-a', key);
    expect(stored).toHaveLength(32);
    expect(pinMatches(stored, '482915', 'user-a', key)).toBe(true);
    expect(pinMatches(stored, '482916', 'user-a', key)).toBe(false);
    expect(pinMatches(stored, '482915', 'user-b', key)).toBe(false);
    expect(pinMatches(stored, '482915', 'user-a', 'z'.repeat(32))).toBe(false);
    expect(pinMatches(null, '482915', 'user-a', key)).toBe(false);
  });
});
