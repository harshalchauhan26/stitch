// Money and measurements as people write them (lib/amounts.js), and that the AI layer's checks use them. No database.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseAmount, parseInches, toMinorUnits } from '../src/lib/amounts.js';
import { parseFieldValue } from '../src/lib/fields.js';

describe('amounts', () => {
  test('rupees written the common ways are read exactly', () => {
    const cases = [[250000, 250000], ['250000', 250000], ['2,45,000', 245000], ['₹2,45,000', 245000], ['Rs. 85,000/-', 85000], ['INR 1,20,000', 120000],
      ['2 lakh', 200000], ['2.5 lakh', 250000], ['2.5L', 250000], ['1.8 lakh', 180000], ['2 lac', 200000], ['70k', 70000], ['70 K', 70000],
      ['1.2 cr', 12000000], ['1 crore', 10000000], ['around 2 lakh', 200000], ['approx 90k', 90000], ['$1,200', 1200], ['£950', 950], ['1.5 million', 1500000]];
    for (const [input, want] of cases) assert.equal(parseAmount(input), want, `${input} -> ${want}`);
  });

  test('1.8 lakh is exactly 180000 paise-safe (no floating point dust)', () => {
    assert.equal(toMinorUnits('1.8 lakh'), 18000000);
    assert.equal(toMinorUnits(2450.5), 245050);
    assert.equal(toMinorUnits('₹2.45 lakh'), 24500000);
  });

  test('anything unclear is NOT guessed: ranges, words, negatives, unknown units', () => {
    for (const bad of ['2-3 lakh', 'two lakh', '', 'abc', '2 lakh rupees max please', '5 xyz', null, undefined, -5, NaN]) assert.equal(parseAmount(bad), null, String(bad));
    assert.equal(toMinorUnits('2-3 lakh'), '2-3 lakh', 'comes back untouched so the normal check refuses it');
  });

  test('a currency field takes "2.5 lakh" and refuses a range with a readable message', () => {
    const def = { key: 'budget_max', label: 'Budget to', type: 'currency' };
    assert.equal(parseFieldValue(def, toMinorUnits('2.5 lakh')), 25000000);
    assert.throws(() => parseFieldValue(def, toMinorUnits('2-3 lakh')), /Budget to must be a whole amount/);
  });
});

describe('measurements', () => {
  test('inches in any common spelling, and fractions', () => {
    const cases = [[28, 28], ['28', 28], ['28 in', 28], ['28"', 28], ['28.5 inches', 28.5], ['28 1/2', 28.5], ['28-1/2', 28.5], ['1/2', 0.5], ['34 3/4 in', 34.75]];
    for (const [input, want] of cases) assert.equal(parseInches(input), want, `${input} -> ${want}`);
  });

  test('centimetres and millimetres convert to the nearest quarter inch', () => {
    assert.equal(parseInches('71 cm'), 28);        // 27.95
    assert.equal(parseInches('86.4 cm'), 34);      // 34.02
    assert.equal(parseInches('96.5 cm'), 38);      // 37.99
    assert.equal(parseInches('710 mm'), 28);
    assert.equal(parseInches('72.4 cm'), 28.5);    // 28.5
  });

  test('feet and inches (heights)', () => {
    assert.equal(parseInches(`5'4"`), 64);
    assert.equal(parseInches('5 ft 6 in'), 66);
    assert.equal(parseInches('5 feet'), 60);
  });

  test('unreadable measurements are null, never guessed', () => {
    for (const bad of ['', 'abc', '28 xyz', '1/0', '34-28-38']) assert.equal(parseInches(bad), null, bad);
  });

  test('a measurement field applies the same reading and its own limits (a bare 71 waist is refused, "71 cm" is 28)', () => {
    const waist = { key: 'waist', label: 'Waist', type: 'number', unit: 'in', min: 18, max: 70 };
    assert.equal(parseFieldValue(waist, '71 cm'), 28);
    assert.equal(parseFieldValue(waist, '28 1/2'), 28.5);
    assert.throws(() => parseFieldValue(waist, '71'), /Waist must be between 18 and 70/);
    assert.throws(() => parseFieldValue(waist, '34-28-38'), /Waist must be a number in in/);
    const other = { key: 'quantity', label: 'Quantity', type: 'number', min: 1, max: 50 };           // a number that is not a measurement
    assert.equal(parseFieldValue(other, '3'), 3);
  });
});

describe('currency from the amount itself', () => {
  test('symbols and words name the currency, whatever the customer\'s country', async () => {
    const { detectCurrency } = await import('../src/lib/amounts.js');
    const cases = [['$12200', 'USD'], ['US$ 500', 'USD'], ['500 dollars', 'USD'], ['USD 99', 'USD'], ['₹2.5 lakh', 'INR'], ['Rs. 85,000/-', 'INR'], ['2 lakh rupees', 'INR'],
      ['£950', 'GBP'], ['€80', 'EUR'], ['AED 900', 'AED'], ['900 dirhams', 'AED']];
    for (const [input, want] of cases) assert.equal(detectCurrency(input), want, input);
    for (const none of ['2.5 lakh', '250000', 250000, '70k', null, '$100 or ₹8000']) assert.equal(detectCurrency(none), null, String(none));
    assert.equal(parseAmount('US$ 500'), 500);
    assert.equal(parseAmount('500 dollars'), 500);
  });
});
