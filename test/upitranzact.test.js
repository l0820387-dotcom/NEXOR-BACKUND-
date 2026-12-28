'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isLocalOrderId, parseCredentials, authHeader, amountText, isUpitranzactPaymentUrl, classifyStatus, amountMatches } = require('../upitranzact-core');

test('local order ids', () => {
  assert.ok(isLocalOrderId('M4UPT-0123456789ABCDEF01234567'));
  assert.ok(!isLocalOrderId('M4TRZ-0123456789ABCDEF01234567'));
  assert.ok(!isLocalOrderId('../x'));
});

test('credentials must be MID|PUBLIC|SECRET', () => {
  assert.deepEqual(parseCredentials('M1|pub|sec'), { mid: 'M1', publicKey: 'pub', secretKey: 'sec' });
  assert.deepEqual(parseCredentials('"M1 | pub | sec"'), { mid: 'M1', publicKey: 'pub', secretKey: 'sec' });
  for (const bad of ['', 'M1|pub', 'M1|pub|sec|x', 'M1||sec', 'M1|pu b|sec', null]) assert.equal(parseCredentials(bad), null);
});

test('Basic auth header is base64(public:secret)', () => {
  assert.equal(authHeader({ publicKey: 'pub', secretKey: 'sec' }), 'Basic ' + Buffer.from('pub:sec').toString('base64'));
});

test('amount text', () => { assert.equal(amountText(10000), '100'); assert.equal(amountText(10050), '100.50'); assert.equal(amountText(1005), '10.05'); });

test('checkout URL host check', () => {
  assert.ok(isUpitranzactPaymentUrl('https://pay.upitranzact.com/x'));
  assert.ok(!isUpitranzactPaymentUrl('http://upitranzact.com/x'));
  assert.ok(!isUpitranzactPaymentUrl('https://upitranzact.com.evil.io/x'));
  assert.ok(isUpitranzactPaymentUrl('https://co.example.org/x', 'co.example.org'));
});

test('status classification: only explicit success words count', () => {
  assert.equal(classifyStatus({ status: true, data: { status: 'SUCCESS' } }).kind, 'success');
  assert.equal(classifyStatus({ status: true, data: { status: 'success', txn_status: 'COMPLETED' } }).kind, 'success');
  assert.equal(classifyStatus({ status: true, data: { status: 'PENDING' } }).kind, 'pending');
  assert.equal(classifyStatus({ status: true, data: { status: 'FAILED' } }).kind, 'failed');
  assert.equal(classifyStatus({ status: true, data: { status: 'SUCCESS', txn_status: 'PENDING' } }).kind, 'pending');
  assert.equal(classifyStatus({ status: false, message: 'x' }).kind, 'invalid');
  assert.equal(classifyStatus({ status: true }).kind, 'invalid');
  assert.equal(classifyStatus({ status: true, data: {} }).kind, 'invalid');
});

test('amount must match exactly', () => { assert.ok(amountMatches({ amount: '100' }, 10000)); assert.ok(!amountMatches({ amount: '100.01' }, 10000)); assert.ok(!amountMatches({}, 10000)); });
