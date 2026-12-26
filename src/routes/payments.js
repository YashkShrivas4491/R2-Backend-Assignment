import express from 'express';
import { Router } from 'express';
import { AppError } from '../errors.js';
import { parse, webhookSchema } from '../validation.js';
import { verifyWebhookSignature, processPaymentEvent } from '../payments.js';

export const paymentsRouter = Router();

// Raw body is required for exact HMAC verification over "<t>.<raw body>".
paymentsRouter.post('/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res, next) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const signatureTs = verifyWebhookSignature(raw, req.headers['x-signature']);
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    const event = parse(webhookSchema, payload);
    const result = processPaymentEvent(event, signatureTs);
    res.json(result);
  } catch (err) {
    next(err);
  }
});
