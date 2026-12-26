import { Router } from 'express';
import { authenticate, requireRole } from '../auth.js';
import { notFound } from '../errors.js';
import { parse, supportAskSchema, delayClassifySchema } from '../validation.js';
import { canAccessOrder, getOrder } from '../store.js';
import { askSupport } from '../support/agent.js';
import { classifyAllOrders, classifyDelay, toolDefinitions } from '../support/tools.js';

export const supportRouter = Router();

supportRouter.post('/ask', authenticate, async (req, res, next) => {
  try {
    const { question, order_id } = parse(supportAskSchema, req.body);
    if (order_id) {
      const order = getOrder(order_id);
      if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
      if (!canAccessOrder(req.actor, order)) throw notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const result = await askSupport({ question, orderId: order_id, actor: req.actor });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

supportRouter.post('/delay-classification', authenticate, requireRole('admin'), (req, res, next) => {
  try {
    const { order_id, limit } = parse(delayClassifySchema, req.body || {});
    if (order_id) {
      const result = classifyDelay(order_id);
      if (!result.found) throw notFound('Order not found', 'ORDER_NOT_FOUND');
      return res.json(result);
    }
    res.json(classifyAllOrders(limit));
  } catch (err) {
    next(err);
  }
});

supportRouter.get('/tools', authenticate, requireRole('admin'), (_req, res) => {
  res.json({
    tools: Object.entries(toolDefinitions).map(([name, def]) => ({
      name, description: def.description, parameters: def.parameters,
    })),
  });
});
