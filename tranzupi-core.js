'use strict';

const { parsePaise, formatRupees, makeGatewayOrderId, validCustomDepositAmount } = require('./zapupi-core');

const LOCAL_ORDER_RE = /^M4TRZ-[A-F0-9]{24}$/;

// TranZUPI has a single redirect_url. The Android payment page watches for it and closes itself when the gateway sends the
// player back; the wallet is still credited only after the server-side check-order-status call.
const RETURN_URL = 'https://tranzupi.com/?esportsop_return=1';

function isLocalOrderId(value) {
  return typeof value === 'string' && LOCAL_ORDER_RE.test(value);
}

/** Checkout page must be HTTPS on tranzupi.com (or a host you list in TRANZUPI_PAYMENT_HOSTS, comma separated). */
function isTranzupiPaymentUrl(value, extraHosts = '') {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'https:' || u.port !== '' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'tranzupi.com' || host.endsWith('.tranzupi.com')) return true;
    return String(extraHosts).split(',').map((h) => h.trim().toLowerCase()).filter(Boolean).includes(host);
  } catch { return false; }
}

/**
 * Maps the check-order-status reply to 'success' | 'failed' | 'pending' | 'invalid'.
 * The outer `status` ("COMPLETED") only means the API call worked; the payment result is result.txnStatus / result.status.
 */
function classifyStatus(reply) {
  if (!reply || typeof reply !== 'object') return 'invalid';
  if (String(reply.status || '').toUpperCase() !== 'COMPLETED') return 'invalid';
  const r = reply.result;
  if (!r || typeof r !== 'object') return 'invalid';
  const words = [r.txnStatus, r.status].map((v) => String(v || '').trim().toUpperCase()).filter(Boolean);
  if (words.length === 0) return 'invalid';
  if (words.some((w) => ['FAILED', 'FAILURE', 'FAIL', 'EXPIRED', 'CANCELLED', 'CANCELED', 'REJECTED'].includes(w))) return 'failed';
  if (words.every((w) => ['SUCCESS', 'SUCCESSFUL', 'COMPLETED', 'PAID'].includes(w))) return 'success';
  return 'pending';
}

function amountMatches(result, expectedPaise) {
  if (!result || !Number.isSafeInteger(expectedPaise)) return false;
  return parsePaise(result.amount) === expectedPaise;
}

module.exports = { RETURN_URL, parsePaise, formatRupees, makeGatewayOrderId, validCustomDepositAmount, isLocalOrderId, isTranzupiPaymentUrl, classifyStatus, amountMatches };
