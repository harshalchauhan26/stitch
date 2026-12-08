// A photo / video / voice note comes with its media id as "content": it must be stored as a media message with no text, not as a number.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flattenPayPerWA } from '../src/services/whatsappInbound.js';

const msg = (type, content) => flattenPayPerWA({ event: 'message.received', data: { from: '919317275266', channelId: 'c', wamid: 'w1', type, content, contactName: 'A' } }).messages[0];

test('a bare media id is not text', () => {
  assert.deepEqual([msg('image', '2188638675360807').text, msg('image', '2188638675360807').media], ['', 'image']);
  assert.equal(msg('unknown', '1790899555329979').text, '');
});
test('real words and captions are kept, with or without a media type', () => {
  assert.equal(msg('text', '2188638675360807').text, '2188638675360807', 'a customer who really types a number in a text message');
  assert.equal(msg('image', { caption: 'this one please' }).text, 'this one please');
  assert.equal(msg('image', 'Photo of the dupatta').text, 'Photo of the dupatta');
});
