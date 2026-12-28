'use strict';

const { parsePaise, formatRupees, makeGatewayOrderId, validCustomDepositAmount } = require('./zapupi-core');

const LOCAL_ORDER_RE = /^M4UPT-[A-F0-9]{24}$/;
const RETURN_PATH = '/api/payments/upitranzact/return';

function isLocalOrderId(value) { return typeof value === 'string' && LOCAL_ORDER_RE.test(value); }

/** The admin pastes ONE line: MERCHANT_ID|PUBLIC_KEY|SECRET_KEY. Returns null when it is not in that shape. */
function parseCredentials(value) {
  let text = String(value || '').trim();
  if (text.length >= 2 && ((text[0] === '"' && text[text.length - 1] === '"') || (text[0] === "'" && text[text.length - 1] === "'"))) text = text.slice(1, -1).trim();
  const parts = text.split('|').map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !p || /\s/.test(p))) return null;
  return { mid: parts[0], publicKey: parts[1], secretKey: parts[2] };
}

function authHeader(c) { return 'Basic ' + Buffer.from(`${c.publicKey}:${c.secretKey}`).toString('base64'); }

/** Whole rupees are sent as "100", others as "100.50" (the SDK sample sends the plain form value). */
function amountText(paise) { return paise % 100 === 0 ? String(paise / 100) : formatRupees(paise); }

/** Checkout page must be HTTPS on upitranzact.com (or a host listed in UPITRANZACT_PAYMENT_HOSTS). */
function isUpitranzactPaymentUrl(value, extraHosts = '') {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'https:' || u.port !== '' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'upitranzact.com' || host.endsWith('.upitranzact.com')) return true;
    return String(extraHosts).split(',').map((h) => h.trim().toLowerCase()).filter(Boolean).includes(host);
  } catch { return false; }
}

const OK = ['SUCCESS', 'SUCCESSFUL', 'COMPLETED', 'PAID', 'CAPTURED', 'TXN_SUCCESS'];
const BAD = ['FAILED', 'FAILURE', 'FAIL', 'EXPIRED', 'CANCELLED', 'CANCELED', 'REJECTED', 'TXN_FAILURE'];

/** checkPaymentStatus reply -> { kind: 'success'|'failed'|'pending'|'invalid', data }. Only an explicit success word counts as paid. */
function classifyStatus(reply) {
  if (!reply || typeof reply !== 'object' || reply.status === false || reply.status === 'false') return { kind: 'invalid', data: null };
  const d = reply.data && typeof reply.data === 'object' ? reply.data : (reply.result && typeof reply.result === 'object' ? reply.result : null);
  if (!d) return { kind: 'invalid', data: null };
  const words = [d.status, d.txn_status, d.txnStatus, d.payment_status, d.transaction_status].map((v) => String(v === undefined || v === null ? '' : v).trim().toUpperCase()).filter(Boolean);
  if (words.length === 0) return { kind: 'invalid', data: d };
  if (words.some((w) => BAD.includes(w))) return { kind: 'failed', data: d };
  if (words.every((w) => OK.includes(w))) return { kind: 'success', data: d };
  return { kind: 'pending', data: d };
}

function amountMatches(data, expectedPaise) {
  if (!data || !Number.isSafeInteger(expectedPaise)) return false;
  return parsePaise(data.amount) === expectedPaise;
}

module.exports = { RETURN_PATH, parsePaise, formatRupees, makeGatewayOrderId, validCustomDepositAmount, isLocalOrderId, parseCredentials, authHeader, amountText, isUpitranzactPaymentUrl, classifyStatus, amountMatches };
