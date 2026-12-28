'use strict';

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const lib = require('./lib');
const { ApiError } = require('./util');
const { RETURN_URL, parsePaise, formatRupees, makeGatewayOrderId, validCustomDepositAmount, isLocalOrderId, isTranzupiPaymentUrl, classifyStatus, amountMatches } = require('./tranzupi-core');

const router = express.Router();
const db = lib.db;
const API_ROOT = 'https://tranzupi.com/api';

// The admin app saves the TranZUPI user_token in secrets/tranzupi/apiKey (admin-only in the database rules).
// TRANZUPI_USER_TOKEN in Render is used when nothing is saved there.
let dbKey = '';
let dbKeyAt = 0;
async function refreshKey() {
  if (Date.now() - dbKeyAt < 15000) return;
  try { const s = await db.ref('secrets/tranzupi/apiKey').get(); dbKey = String(s.val() || '').trim(); } catch { /* keep previous */ }
  dbKeyAt = Date.now();
}
const limited = (windowMs, limit) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'rate_limited', message: 'Too many payment requests. Please wait and try again.' }),
});
const createLimiter = limited(10 * 60 * 1000, 8);
const statusLimiter = limited(60 * 1000, 30);
const webhookLimiter = limited(60 * 1000, 120);

function rawToken() {
  let key = String(dbKey || process.env.TRANZUPI_USER_TOKEN || '').trim();
  if (key.length >= 2 && ((key[0] === '"' && key[key.length - 1] === '"') || (key[0] === "'" && key[key.length - 1] === "'"))) key = key.slice(1, -1).trim();
  return key;
}
function userToken() {
  const key = rawToken();
  if (!key) throw new ApiError(503, 'payments_not_configured', 'Online payments are not configured yet');
  return key;
}

function safeProviderText(value, limit = 160) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let text = String(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const secret = rawToken();
  if (secret) text = text.split(secret).join('[redacted]');
  return text.replace(/\b(user[_ -]?token|api[_ -]?key|secret|token|authorization)\b\s*[:=]\s*[^,;\s]+/gi, '$1=[redacted]').slice(0, limit);
}

// TranZUPI sends its webhook to the URL saved in the TranZUPI dashboard (the create-order API has no per-order webhook field).
// This is only shown to the admin by "TEST PAYMENT SETUP" so they know what to paste there.
function webhookUrl(req) {
  const override = process.env.TRANZUPI_WEBHOOK_URL || '';
  const base = process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`;
  const raw = override || `${base}/api/payments/tranzupi/webhook`;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !url.hostname || url.hostname === 'localhost' || url.username || url.password) throw new Error('invalid');
    return url.toString();
  } catch { return ''; }
}

async function tranzupiPost(endpoint, form) {
  let response;
  try {
    response = await fetch(`${API_ROOT}/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    console.error('[TranZUPI] provider request failed', JSON.stringify({ endpoint, errorType: safeProviderText(e && e.name, 40) }));
    throw new ApiError(e.name === 'TimeoutError' || e.name === 'AbortError' ? 504 : 502, 'gateway_unavailable', 'Could not reach the payment provider. Please try again.');
  }
  let data;
  try { data = await response.json(); } catch {
    console.error('[TranZUPI] provider returned non-JSON response', JSON.stringify({ endpoint, httpStatus: response.status }));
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
  const snap = await db.ref(`tranzupiPayments/${orderId}`).get();
  return snap.exists() ? snap.val() : null;
}

async function setOrderFailure(orderId, status, detail, remote = {}) {
  const now = Date.now();
  await db.ref().update({
    [`tranzupiPayments/${orderId}/status`]: status,
    [`tranzupiPayments/${orderId}/gatewayStatus`]: String(remote.txnStatus || remote.status || '').slice(0, 32),
    [`tranzupiPayments/${orderId}/updatedAt`]: now,
    [`tranzupiPayments/${orderId}/reviewNote`]: detail || null,
    [`deposits/${orderId}/status`]: status === 'failed' ? 'rejected' : 'pending',
    [`deposits/${orderId}/utr`]: String(remote.utr || '').slice(0, 100),
    [`deposits/${orderId}/gatewayStatus`]: String(remote.txnStatus || remote.status || '').slice(0, 32),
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
    const credited = current.tranzupiCreditedOrders || {};
    if (credited[orderId] === true) return;
    const oldBalance = Number(current.deposited || 0);
    if (!Number.isFinite(oldBalance) || oldBalance < 0) return;
    current.deposited = Math.round((oldBalance + amount) * 100) / 100;
    credited[orderId] = true;
    current.tranzupiCreditedOrders = credited;
    return current;
  }, undefined, false);
  if (!result.committed) {
    const marker = await userRef.child(`tranzupiCreditedOrders/${orderId}`).get();
    if (marker.val() !== true) throw new ApiError(503, 'wallet_credit_failed', 'Payment confirmed, but wallet update needs retry');
  }

  const now = Date.now();
  const txnId = `tranzupi_${orderId}`;
  const utr = String(remote.utr || '').slice(0, 100);
  await db.ref().update({
    [`tranzupiPayments/${orderId}/status`]: 'success',
    [`tranzupiPayments/${orderId}/gatewayStatus`]: 'SUCCESS',
    [`tranzupiPayments/${orderId}/utr`]: utr,
    [`tranzupiPayments/${orderId}/verifiedAt`]: now,
    [`tranzupiPayments/${orderId}/updatedAt`]: now,
    [`deposits/${orderId}/status`]: 'approved',
    [`deposits/${orderId}/utr`]: utr,
    [`deposits/${orderId}/gatewayStatus`]: 'SUCCESS',
    [`transactions/${uid}/${txnId}`]: { id: txnId, type: 'deposit', amount, note: String(order.description || 'TranZUPI wallet top-up').slice(0, 100), ts: now, status: 'success' },
  });
  return 'success';
}

async function reconcileOrder(orderId, order) {
  if (order.status === 'success' || order.status === 'failed') return order.status;
  const providerOrderId = String(order.providerOrderId || '');
  if (!providerOrderId) return 'pending';
  const { data } = await tranzupiPost('check-order-status', { user_token: userToken(), order_id: providerOrderId });
  const kind = classifyStatus(data);
  if (kind === 'invalid') {
    console.error('[TranZUPI] status check not usable', JSON.stringify({ providerStatus: safeProviderText(data && data.status, 40), providerMessage: safeProviderText(data && data.message, 160) }));
    throw new ApiError(502, 'gateway_status_invalid', 'Could not verify the payment status');
  }
  const remote = data.result;
  if (remote.orderId !== undefined && String(remote.orderId) !== providerOrderId) throw new ApiError(502, 'gateway_order_mismatch', 'Could not verify the payment order');

  if (kind === 'pending') {
    await db.ref(`tranzupiPayments/${orderId}`).update({ gatewayStatus: String(remote.txnStatus || remote.status || 'PENDING').slice(0, 32), updatedAt: Date.now() });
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
    const keyOk = !!rawToken();
    const hook = webhookUrl(req);
    const enabled = String(settings.tranzupiEnabled || '').toLowerCase() === 'true';
    const problems = [];
    if (!keyOk) problems.push('TranZUPI user_token is not saved');
    if (!enabled) problems.push('TranZUPI deposits are set to Disabled in Settings');
    if (!hook) problems.push('Server address is not HTTPS');
    res.json({ success: true, server: 'online', keySaved: keyOk, enabled, callback: hook, ready: problems.length === 0, problems });
  } catch (e) { next(e); }
});

router.post('/create-order', createLimiter, async (req, res, next) => {
  try {
    await refreshKey();
    const { uid, user } = await verifiedPlayer(req);
    const settings = (await db.ref('settings').get()).val() || {};
    if (String(settings.tranzupiEnabled || '').toLowerCase() !== 'true') throw new ApiError(503, 'payments_disabled', 'Online payments are temporarily disabled');
    const amountPaise = parsePaise(req.body && req.body.amount);
    const configuredMin = parsePaise(settings.minDeposit || '10') || 1000;
    const maxPaise = parsePaise(process.env.TRANZUPI_MAX_AMOUNT_INR || process.env.ZAPUPI_MAX_AMOUNT_INR || '100000') || 10000000;
    if (!validCustomDepositAmount(amountPaise, configuredMin, maxPaise))
      throw new ApiError(400, 'invalid_amount', `Amount must be between ₹${formatRupees(Math.max(configuredMin, 100))} and ₹${formatRupees(maxPaise)}`);

    const token = userToken();
    const orderId = `M4TRZ-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const providerOrderId = makeGatewayOrderId(Date.now(), crypto.randomInt(0, 1000));
    const amount = amountPaise / 100;
    const username = String(user.username || 'Player').slice(0, 64);
    const description = String(settings.zapupiDescription || 'SKILL WIN wallet top-up').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'SKILL WIN wallet top-up';
    const now = Date.now();
    await db.ref().update({
      [`tranzupiPayments/${orderId}`]: { orderId, uid, username, amount, amountPaise, description, status: 'creating', gateway: 'tranzupi', providerOrderId, createdAt: now, updatedAt: now },
      [`deposits/${orderId}`]: { uid, username, amount, description, utr: '', status: 'pending', ts: now, paymentMethod: 'TranZUPI', gateway: 'tranzupi', orderId },
      [`tranzupiOrderMap/${crypto.createHash('sha256').update(providerOrderId).digest('hex')}`]: orderId,
    });

    let gatewayOrder;
    try {
      // customer_mobile is required by the API. Use the player's number when it is a valid 10-digit one, else a configurable fallback.
      const mobile = String(user.phone || '').replace(/\D/g, '').slice(-10);
      const form = {
        customer_mobile: /^\d{10}$/.test(mobile) ? mobile : String(process.env.TRANZUPI_DEFAULT_MOBILE || '9999999999'),
        user_token: token,
        amount: formatRupees(amountPaise),
        order_id: providerOrderId,
        redirect_url: RETURN_URL,
        remark1: description,
        remark2: orderId,
      };
      const { httpStatus, data } = await tranzupiPost('create-order', form);
      if (!data || data.status !== true || !data.result) {
        console.error('[TranZUPI] provider rejected request', JSON.stringify({ endpoint: 'create-order', httpStatus, providerStatus: safeProviderText(data && data.status, 40), providerMessage: safeProviderText(data && data.message, 160) }));
        throw new ApiError(502, 'gateway_rejected', `TranZUPI rejected the request (HTTP ${httpStatus}). Check Render logs for the sanitized provider reason.`);
      }
      gatewayOrder = data.result;
      if (!isTranzupiPaymentUrl(gatewayOrder.payment_url, process.env.TRANZUPI_PAYMENT_HOSTS))
        throw new ApiError(502, 'gateway_reply_invalid', 'Payment provider returned an invalid checkout address');
    } catch (e) {
      await db.ref(`tranzupiPayments/${orderId}`).update({ status: 'create_error', updatedAt: Date.now() }).catch(() => {});
      if (e instanceof ApiError) throw e;
      throw new ApiError(502, 'gateway_rejected', 'Could not create a payment order');
    }

    const updates = {
      [`tranzupiPayments/${orderId}/status`]: 'pending',
      [`tranzupiPayments/${orderId}/gatewayCreateOrderId`]: String(gatewayOrder.orderId || '').slice(0, 128),
      [`tranzupiPayments/${orderId}/updatedAt`]: Date.now(),
    };
    if (gatewayOrder.orderId && String(gatewayOrder.orderId) !== providerOrderId)
      updates[`tranzupiOrderMap/${crypto.createHash('sha256').update(String(gatewayOrder.orderId)).digest('hex')}`] = orderId;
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
  const externalOrderId = String((req.body && req.body.order_id) || '').slice(0, 128);
  try {
    if (!externalOrderId) return res.status(200).json({ status: 'ok' });
    const mapped = await db.ref(`tranzupiOrderMap/${crypto.createHash('sha256').update(externalOrderId).digest('hex')}`).get();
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

module.exports = { router };
