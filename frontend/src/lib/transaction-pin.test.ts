import { describe, expect, it } from 'vitest';
import { cleanPin, isPin, weakPinMessage } from './transaction-pin';

describe('transaction PIN', () => {
  it('keeps digits only, at most six', () => {
    expect(cleanPin('48a2-91 5 77')).toBe('482915');
    expect(cleanPin('')).toBe('');
  });

  it('knows a six-digit PIN', () => {
    expect(isPin('482915')).toBe(true);
    expect(isPin('48291')).toBe(false);
    expect(isPin('48291a')).toBe(false);
  });

  it('says nothing until something is typed, then names the problem', () => {
    expect(weakPinMessage('')).toBeUndefined();
    expect(weakPinMessage('1234')).toMatch(/đúng 6 chữ số/);
    expect(weakPinMessage('111111')).toMatch(/giống nhau/);
    expect(weakPinMessage('123456')).toMatch(/liên tiếp/);
    expect(weakPinMessage('654321')).toMatch(/liên tiếp/);
  });

  it('refuses the birth date of the card holder as ddmmyy or yymmdd', () => {
    expect(weakPinMessage('150390', '1990-03-15')).toMatch(/ngày sinh/);
    expect(weakPinMessage('900315', '1990-03-15')).toMatch(/ngày sinh/);
    expect(weakPinMessage('150390', '1991-03-15')).toBeUndefined();
    expect(weakPinMessage('482915', '1990-03-15')).toBeUndefined();
  });
});
