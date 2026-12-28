'use strict';

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const lib = require('./lib');
const { ApiError } = require('./util');
const { RETURN_PATH, parsePaise, formatRupees, makeGatewayOrderId, validCustomDepositAmount, isLocalOrderId, parseCredentials, authHeader, amountText, isUpitranzactPaymentUrl, classifyStatus, amountMatches } = require('./upitranzact-core');

const router = express.Router();
const db = lib.db;
const API_ROOT = 'https://api.upitranzact.com/v1/payments';

// The admin app saves the UPITranzact credentials as ONE line  MERCHANT_ID|PUBLIC_KEY|SECRET_KEY  in secrets/upitranzact/apiKey
// (admin-only in the database rules). UPITRANZACT_CREDENTIALS in Render uses the same format and is the fallback.
let dbKey = '';
let dbKeyAt = 0;
async function refreshKey() {
  if (Date.now() - dbKeyAt < 15000) return;
  try { const s = await db.ref('secrets/upitranzact/apiKey').get(); dbKey = String(s.val() || '').trim(); } catch { /* keep previous */ }
  dbKeyAt = Date.now();
}
const limited = (windowMs, limit) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'rate_limited', message: 'Too many payment requests. Please wait and try again.' }),
});
const createLimiter = limited(10 * 60 * 1000, 8);
const statusLimiter = limited(60 * 1000, 30);
const webhookLimiter = limited(60 * 1000, 120);

function rawCredentials() { return String(dbKey || process.env.UPITRANZACT_CREDENTIALS || '').trim(); }
function credentials() {
  const raw = rawCredentials();
  if (!raw) throw new ApiError(503, 'payments_not_configured', 'Online payments are not configured yet');
  const c = parseCredentials(raw);
  if (!c) throw new ApiError(503, 'payments_not_configured', 'UPITranzact credentials are not in the form MERCHANT_ID|PUBLIC_KEY|SECRET_KEY');
  return c;
}

function safeProviderText(value, limit = 160) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let text = String(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const c = parseCredentials(rawCredentials());
  if (c) for (const secret of [c.secretKey, c.publicKey]) text = text.split(secret).join('[redacted]');
  return text.replace(/\b(user[_ -]?token|api[_ -]?key|secret|token|authorization)\b\s*[:=]\s*[^,;\s]+/gi, '$1=[redacted]').slice(0, limit);
}

// If UPITranzact offers a webhook setting in its dashboard, this is the address to paste there. The app does not depend on it:
// it re-checks the payment status by itself while the payment page is open and when it is closed.
function publicBase(req) { return String(process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, ''); }

function webhookUrl(req) {
  const override = process.env.UPITRANZACT_WEBHOOK_URL || '';
  const base = process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`;
  const raw = override || `${base}/api/payments/upitranzact/webhook`;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !url.hostname || url.hostname === 'localhost' || url.username || url.password) throw new Error('invalid');
    return url.toString();
  } catch { return ''; }
}

async function upitranzactPost(endpoint, body, cred) {
  let response;
  try {
    response = await fetch(`${API_ROOT}/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': authHeader(cred) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    console.error('[UPITranzact] provider request failed', JSON.stringify({ endpoint, errorType: safeProviderText(e && e.name, 40) }));
    throw new ApiError(e.name === 'TimeoutError' || e.name === 'AbortError' ? 504 : 502, 'gateway_unavailable', 'Could not reach the payment provider. Please try again.');
  }
  let data;
  try { data = await response.json(); } catch {
    console.error('[UPITranzact] provider returned non-JSON response', JSON.stringify({ endpoint, httpStatus: response.status }));
    throw new ApiError(502, 'gateway_reply_invalid', 'The payment provider returned an invalid response');
  }
  return { httpStatus: response.status, data };
}

async function verifiedPlayer(req) {
  const identity = await lib.verifyPlayer(req.headers.authorization);
  let snap;
  try { snap = await db.ref(`users/${identity.uid}`).get(); }
  catch { throw new ApiError(503, 'firebase_error', 'Could not verify your account'); }
  if (!snap.exists()) throw new ApiError(403, 'forbidden', 'Player account not found');
  const user = snap.val() || {};
  if (user.banned === true || (user.role && user.role !== 'user')) throw new ApiError(403, 'forbidden', 'This account cannot make wallet payments');
  return { uid: identity.uid, user };
}

async function findLocalOrder(orderId) {
  if (!isLocalOrderId(orderId)) return null;
  const snap = await db.ref(`upitranzactPayments/${orderId}`).get();
  return snap.exists() ? snap.val() : null;
}

async function setOrderFailure(orderId, status, detail, remote = {}) {
  const now = Date.now();
  await db.ref().update({
    [`upitranzactPayments/${orderId}/status`]: status,
    [`upitranzactPayments/${orderId}/gatewayStatus`]: String(remote.status || remote.txn_status || remote.txnStatus || '').slice(0, 32),
    [`upitranzactPayments/${orderId}/updatedAt`]: now,
    [`upitranzactPayments/${orderId}/reviewNote`]: detail || null,
    [`deposits/${orderId}/status`]: status === 'failed' ? 'rejected' : 'pending',
    [`deposits/${orderId}/utr`]: String(remote.utr || remote.rrn || remote.bank_ref || '').slice(0, 100),
    [`deposits/${orderId}/gatewayStatus`]: String(remote.status || remote.txn_status || remote.txnStatus || '').slice(0, 32),
    [`deposits/${orderId}/gatewayReview`]: detail || null,
  });
  return status;
}

async function creditOnce(orderId, order, remote) {
  const uid = String(order.uid || '');
  const userRef = db.ref(`users/${uid}`);
  const amountPaise = Number(order.amountPaise);
  const amount = amountPaise / 100;
  if (!uid || !Number.isSafeInteger(amountPaise) || amountPaise < 1) throw new ApiError(503, 'payment_record_invalid', 'The payment order could not be verified');

  // Wallet increment and idempotency marker commit together, so a retry after a crash cannot credit twice.
  const result = await userRef.transaction((current) => {
    if (!current) return;
    const credited = current.upitranzactCreditedOrders || {};
    if (credited[orderId] === true) return;
    const oldBalance = Number(current.deposited || 0);
    if (!Number.isFinite(oldBalance) || oldBalance < 0) return;
    current.deposited = Math.round((oldBalance + amount) * 100) / 100;
    credited[orderId] = true;
    current.upitranzactCreditedOrders = credited;
    return current;
  }, undefined, false);
  if (!result.committed) {
    const marker = await userRef.child(`upitranzactCreditedOrders/${orderId}`).get();
    if (marker.val() !== true) throw new ApiError(503, 'wallet_credit_failed', 'Payment confirmed, but wallet update needs retry');
  }

  const now = Date.now();
  const txnId = `upitranzact_${orderId}`;
  const utr = String(remote.utr || remote.rrn || remote.bank_ref || '').slice(0, 100);
  await db.ref().update({
    [`upitranzactPayments/${orderId}/status`]: 'success',
    [`upitranzactPayments/${orderId}/gatewayStatus`]: 'SUCCESS',
    [`upitranzactPayments/${orderId}/utr`]: utr,
    [`upitranzactPayments/${orderId}/verifiedAt`]: now,
    [`upitranzactPayments/${orderId}/updatedAt`]: now,
    [`deposits/${orderId}/status`]: 'approved',
    [`deposits/${orderId}/utr`]: utr,
    [`deposits/${orderId}/gatewayStatus`]: 'SUCCESS',
    [`transactions/${uid}/${txnId}`]: { id: txnId, type: 'deposit', amount, note: String(order.description || 'UPITranzact wallet top-up').slice(0, 100), ts: now, status: 'success' },
  });
  return 'success';
}

async function reconcileOrder(orderId, order) {
  if (order.status === 'success' || order.status === 'failed') return order.status;
  const providerOrderId = String(order.providerOrderId || '');
  if (!providerOrderId) return 'pending';
  const cred = credentials();
  const { data: reply } = await upitranzactPost('checkPaymentStatus', { mid: cred.mid, order_id: providerOrderId }, cred);
  const { kind, data: remote } = classifyStatus(reply);
  if (kind === 'invalid') {
    console.error('[UPITranzact] status check not usable', JSON.stringify({
      providerStatus: safeProviderText(reply && reply.status, 40), providerMessage: safeProviderText(reply && reply.message, 160),
      dataKeys: remote ? Object.keys(remote).slice(0, 20) : null,
    }));
    throw new ApiError(502, 'gateway_status_invalid', 'Could not verify the payment status');
  }
  const remoteId = remote.order_id !== undefined ? remote.order_id : remote.orderId;
  // The reply is for the order id we asked about; some gateways answer with their own internal id, so this is logged, not enforced.
  if (remoteId !== undefined && String(remoteId) !== providerOrderId && String(remoteId) !== String(order.gatewayCreateOrderId || ''))
    console.warn('[UPITranzact] status reply carries a different order id than requested', JSON.stringify({ requested: providerOrderId }));
  const word = String(remote.status || remote.txn_status || remote.txnStatus || remote.payment_status || '').slice(0, 32);

  if (kind === 'pending') {
    await db.ref(`upitranzactPayments/${orderId}`).update({ gatewayStatus: word || 'PENDING', updatedAt: Date.now() });
    return 'pending';
  }
  if (kind === 'failed') return setOrderFailure(orderId, 'failed', null, remote);
  if (!amountMatches(remote, Number(order.amountPaise))) return setOrderFailure(orderId, 'amount_mismatch', 'Gateway amount requires manual review', remote);
  return creditOnce(orderId, order, remote);
}

router.post('/diagnose', async (req, res, next) => {
  try {
    await lib.verifyAdmin(req.headers.authorization);
    dbKeyAt = 0; await refreshKey();
    const settings = (await db.ref('settings').get()).val() || {};
    const keyOk = !!parseCredentials(rawCredentials());
    const hook = webhookUrl(req);
    const enabled = String(settings.upitranzactEnabled || '').toLowerCase() === 'true';
    const problems = [];
    if (!keyOk) problems.push('UPITranzact credentials are not saved (format MERCHANT_ID|PUBLIC_KEY|SECRET_KEY)');
    if (!enabled) problems.push('UPITranzact deposits are set to Disabled in Settings');
    if (!hook) problems.push('Server address is not HTTPS');
    res.json({ success: true, server: 'online', keySaved: keyOk, enabled, callback: hook, ready: problems.length === 0, problems });
  } catch (e) { next(e); }
});

router.post('/create-order', createLimiter, async (req, res, next) => {
  try {
    await refreshKey();
    const { uid, user } = await verifiedPlayer(req);
    const settings = (await db.ref('settings').get()).val() || {};
    if (String(settings.upitranzactEnabled || '').toLowerCase() !== 'true') throw new ApiError(503, 'payments_disabled', 'Online payments are temporarily disabled');
    const amountPaise = parsePaise(req.body && req.body.amount);
    const configuredMin = parsePaise(settings.minDeposit || '10') || 1000;
    const maxPaise = parsePaise(process.env.UPITRANZACT_MAX_AMOUNT_INR || process.env.ZAPUPI_MAX_AMOUNT_INR || '100000') || 10000000;
    if (!validCustomDepositAmount(amountPaise, configuredMin, maxPaise))
      throw new ApiError(400, 'invalid_amount', `Amount must be between ₹${formatRupees(Math.max(configuredMin, 100))} and ₹${formatRupees(maxPaise)}`);

    const cred = credentials();
    const orderId = `M4UPT-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const providerOrderId = makeGatewayOrderId(Date.now(), crypto.randomInt(0, 1000));
    const amount = amountPaise / 100;
    const username = String(user.username || 'Player').slice(0, 64);
    const description = String(settings.zapupiDescription || 'SKILL WIN wallet top-up').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'SKILL WIN wallet top-up';
    const now = Date.now();
    await db.ref().update({
      [`upitranzactPayments/${orderId}`]: { orderId, uid, username, amount, amountPaise, description, status: 'creating', gateway: 'upitranzact', providerOrderId, createdAt: now, updatedAt: now },
      [`deposits/${orderId}`]: { uid, username, amount, description, utr: '', status: 'pending', ts: now, paymentMethod: 'UPITranzact', gateway: 'upitranzact', orderId },
      [`upitranzactOrderMap/${crypto.createHash('sha256').update(providerOrderId).digest('hex')}`]: orderId,
    });

    let gatewayOrder;
    try {
      const mobile = String(user.phone || '').replace(/\D/g, '').slice(-10);
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email || '')) ? String(user.email) : String(process.env.UPITRANZACT_DEFAULT_EMAIL || 'player@esportsop.app');
      const body = {
        mid: cred.mid,
        amount: amountText(amountPaise),
        order_id: providerOrderId,
        redirect_url: `${publicBase(req)}${RETURN_PATH}`,
        note: description,
        customer_name: username,
        customer_email: email,
        customer_mobile: /^\d{10}$/.test(mobile) ? mobile : String(process.env.UPITRANZACT_DEFAULT_MOBILE || '9999999999'),
      };
      const { httpStatus, data } = await upitranzactPost('createOrderRequest', body, cred);
      const paymentUrl = data && data.data && data.data.payment_url;
      if (!data || !(data.status === true || data.status === 'true' || data.status === 'success') || !paymentUrl) {
        console.error('[UPITranzact] provider rejected request', JSON.stringify({ endpoint: 'createOrderRequest', httpStatus, providerStatus: safeProviderText(data && data.status, 40), providerMessage: safeProviderText(data && data.message, 160) }));
        throw new ApiError(502, 'gateway_rejected', `UPITranzact rejected the request (HTTP ${httpStatus}). Check Render logs for the sanitized provider reason.`);
      }
      gatewayOrder = { payment_url: paymentUrl, orderId: data.data.order_id || data.data.orderId };
      if (!isUpitranzactPaymentUrl(gatewayOrder.payment_url, process.env.UPITRANZACT_PAYMENT_HOSTS))
        throw new ApiError(502, 'gateway_reply_invalid', 'Payment provider returned an invalid checkout address');
    } catch (e) {
      await db.ref(`upitranzactPayments/${orderId}`).update({ status: 'create_error', updatedAt: Date.now() }).catch(() => {});
      if (e instanceof ApiError) throw e;
      throw new ApiError(502, 'gateway_rejected', 'Could not create a payment order');
    }

    const updates = {
      [`upitranzactPayments/${orderId}/status`]: 'pending',
      [`upitranzactPayments/${orderId}/gatewayCreateOrderId`]: String(gatewayOrder.orderId || '').slice(0, 128),
      [`upitranzactPayments/${orderId}/updatedAt`]: Date.now(),
    };
    if (gatewayOrder.orderId && String(gatewayOrder.orderId) !== providerOrderId)
      updates[`upitranzactOrderMap/${crypto.createHash('sha256').update(String(gatewayOrder.orderId)).digest('hex')}`] = orderId;
    await db.ref().update(updates);
    res.json({ success: true, orderId, paymentUrl: gatewayOrder.payment_url });
  } catch (e) { next(e); }
});

router.post('/status', statusLimiter, async (req, res, next) => {
  try {
    await refreshKey();
    const { uid } = await verifiedPlayer(req);
    const orderId = String((req.body && req.body.orderId) || '');
    if (!isLocalOrderId(orderId)) throw new ApiError(400, 'invalid_order', 'Invalid payment order');
    const order = await findLocalOrder(orderId);
    if (!order || order.uid !== uid) throw new ApiError(404, 'not_found', 'Payment order not found');
    res.json({ success: true, orderId, status: await reconcileOrder(orderId, order) });
  } catch (e) { next(e); }
});

// The webhook body is only a hint. Nothing is credited from it: the order is looked up and re-checked with check-order-status.
router.post('/webhook', webhookLimiter, async (req, res) => {
  await refreshKey();
  const b = req.body || {};
  const externalOrderId = String(b.order_id || (b.data && b.data.order_id) || '').slice(0, 128);
  try {
    if (!externalOrderId) return res.status(200).json({ status: 'ok' });
    const mapped = await db.ref(`upitranzactOrderMap/${crypto.createHash('sha256').update(externalOrderId).digest('hex')}`).get();
    const orderId = String(mapped.val() || '');
    if (!isLocalOrderId(orderId)) return res.status(200).json({ status: 'ok' });
    const order = await findLocalOrder(orderId);
    if (!order) return res.status(200).json({ status: 'ok' });
    await reconcileOrder(orderId, order);
    return res.status(200).json({ status: 'ok' });
  } catch (_e) {
    return res.status(503).json({ status: 'retry' });
  }
});

// The player is sent here when the payment page finishes. The app closes its payment window on this address;
// a browser that lands here just sees a short message. Nothing is credited here.
router.get('/return', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment</title><body style="font-family:sans-serif;text-align:center;padding:48px 16px"><h3>Payment received for checking</h3><p>Go back to the app. Your wallet is updated after verification.</p></body>');
});

module.exports = { router };
