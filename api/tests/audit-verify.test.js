import assert from 'node:assert/strict';
import { test } from 'node:test';
import { amounts, verify } from '../src/lib/auditVerify.js';

const msgs = [{ _id: 'm1', text: '49968 ship global tracking number SG326120280 67823' }, { _id: 'm2', text: 'The lehenga is Rs 85,000 all inclusive' }];

test('amounts understands commas, lakh, k and crore', () => {
  assert.deepEqual(amounts('Rs 85,000'), [85000]);
  assert.deepEqual(amounts('around 2.5 lakh or 70k'), [250000, 70000]);
});
test('a real price, with its quote in the cited message, is verified', () => {
  assert.equal(verify({ type: 'currency', value: 8500000, evidence: 'Rs 85,000 all inclusive', source_message_id: 'm2' }, msgs).ok, true);
});
test('a quote that is not in the message, or an amount that is not in the quote, is suspect', () => {
  assert.match(verify({ type: 'text', value: 'x', evidence: 'something nobody said', source_message_id: 'm2' }, msgs).why, /not in/);
  assert.match(verify({ type: 'currency', value: 4996800, evidence: 'Rs 85,000 all inclusive', source_message_id: 'm2' }, msgs).why, /not a number in the quote/);
  assert.equal(verify({ type: 'text', value: 'x', evidence: '', source_message_id: 'm2' }, msgs).ok, false);
});
