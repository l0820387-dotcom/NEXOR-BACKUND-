'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isLocalOrderId, isTranzupiPaymentUrl, classifyStatus, amountMatches, RETURN_URL } = require('../tranzupi-core');

test('only generated M4TRZ IDs are accepted (and ZapUPI IDs are not)', () => {
  assert.ok(isLocalOrderId('M4TRZ-0123456789ABCDEF01234567'));
  assert.ok(!isLocalOrderId('M4ZAP-0123456789ABCDEF01234567'));
  assert.ok(!isLocalOrderId('../users'));
});

test('checkout URL must be HTTPS on tranzupi.com unless the host is explicitly allowed', () => {
  assert.ok(isTranzupiPaymentUrl('https://tranzupi.com/pay/abc'));
  assert.ok(isTranzupiPaymentUrl('https://pay.tranzupi.com/abc'));
  assert.ok(!isTranzupiPaymentUrl('http://tranzupi.com/pay'));
  assert.ok(!isTranzupiPaymentUrl('https://tranzupi.com.evil.example/pay'));
  assert.ok(!isTranzupiPaymentUrl('https://evil.example/pay'));
  assert.ok(isTranzupiPaymentUrl('https://checkout.example.org/x', 'checkout.example.org'));
});

test('status classification only trusts COMPLETED replies with an explicit result', () => {
  assert.equal(classifyStatus({ status: 'COMPLETED', result: { txnStatus: 'SUCCESS', status: 'SUCCESS' } }), 'success');
  assert.equal(classifyStatus({ status: 'COMPLETED', result: { txnStatus: 'PENDING' } }), 'pending');
  assert.equal(classifyStatus({ status: 'COMPLETED', result: { txnStatus: 'FAILED' } }), 'failed');
  assert.equal(classifyStatus({ status: 'COMPLETED', result: { txnStatus: 'SUCCESS', status: 'PENDING' } }), 'pending');
  assert.equal(classifyStatus({ status: 'ERROR', message: 'x' }), 'invalid');
  assert.equal(classifyStatus({ status: 'COMPLETED' }), 'invalid');
  assert.equal(classifyStatus(null), 'invalid');
});

test('amount must match exactly', () => {
  assert.ok(amountMatches({ amount: '100' }, 10000));
  assert.ok(amountMatches({ amount: '100.00' }, 10000));
  assert.ok(!amountMatches({ amount: '99.99' }, 10000));
  assert.ok(!amountMatches({}, 10000));
});

test('return URL is on tranzupi.com', () => { assert.equal(new URL(RETURN_URL).hostname, 'tranzupi.com'); });
