import { config } from '../config.js';
import { notFound } from '../errors.js';
import { toolCall, toolDefinitions } from './tools.js';

const OPENAI_TOOLS = Object.entries(toolDefinitions).map(([name, def]) => ({
  type: 'function',
  function: {
    name,
    description: def.description,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(
        Object.keys(def.parameters).map((key) => [key, { type: 'string' }]),
      ),
      required: Object.keys(def.parameters),
      additionalProperties: false,
    },
  },
}));

function extractOrderId(text) {
  const match = text.match(/\b(?:ord_[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
  return match ? match[0] : null;
}

const fmtTime = (ms) => ms ? new Date(ms).toISOString() : 'not recorded';
const fmtMin = (s) => s === null || s === undefined ? 'unavailable' : `${Math.max(1, Math.round(s / 60))} min`;

function deterministicAnswer({ q, order, location, timeline, classification }) {
  const id = order.order_id;
  const asksWhere = /where|location|eta|rider|track|arriv|status|order/.test(q);
  const asksWhy = /why|late|delay|slow|late\?/.test(q);

  let statusLine = `Order ${id} is currently ${order.status.toLowerCase()} (payment: ${order.payment_status.toLowerCase()}, total ${order.total}).`;
  if (order.status === 'CANCELLED') {
    statusLine += order.cancellation_reason ? ` Cancellation reason: ${order.cancellation_reason}.` : ' The order was cancelled.';
  }
  if (order.status === 'DELIVERED') statusLine += ` Delivered at ${fmtTime(order.delivered_at)}.`;

  let locationLine;
  if (order.assigned_rider_id && location.rider) {
    const age = location.location_age_seconds;
    locationLine = `Assigned rider ${location.rider.id} last reported at ${fmtTime(location.rider.last_seen_at)} (${age}s ago) at lat ${location.rider.lat}, lng ${location.rider.lng}. Current phase is ${location.eta_phase}, ETA ${fmtMin(location.eta_seconds)}, ${location.distance_meters ?? 'unknown'} metres from the ${location.eta_phase === 'to_pickup' ? 'restaurant' : 'delivery address'}.`;
  } else if (order.assigned_rider_id) {
    locationLine = `Rider ${order.assigned_rider_id} is assigned but has not sent a GPS ping yet, so no rider position or ETA can be reported.`;
  } else {
    locationLine = `No rider is assigned yet; dispatch has sent ${timeline.offers_sent} offers and ${timeline.offers_expired} expired. There is no rider location or ETA until a rider accepts.`;
  }

  const whyLine = `Delay classification: ${classification.classification} (delayed: ${classification.delayed}). ${classification.explanation} Recommended action: ${classification.recommended_action}`;

  if (asksWhy && !asksWhere) return `${statusLine} ${whyLine}`;
  if (asksWhere && !asksWhy) return `${statusLine} ${locationLine}`;
  return `${statusLine} ${locationLine} ${whyLine}`;
}

async function llmToolLoop({ question, toolsCalled }) {
  const system = [
    'You are Tomato Live support. You MUST answer strictly from tool results.',
    'Never invent an order status, rider location, ETA, or delay reason.',
    'If a tool says a value is unavailable, state that it is unavailable.',
    'Always mention the exact order_id and the exact status returned by get_order.',
    'Be concise (2-4 sentences).',
  ].join(' ');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: question },
  ];

  for (let step = 0; step < 4; step++) {
    const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.llmApiKey}`,
      },
      body: JSON.stringify({
        model: config.llmModel,
        messages,
        tools: OPENAI_TOOLS,
        tool_choice: step === 0 ? 'required' : 'auto',
        temperature: 0,
      }),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const body = await res.json();
    const msg = body.choices?.[0]?.message;
    if (!msg) throw new Error('LLM returned no message');
    if (!msg.tool_calls?.length) return msg.content?.trim() || null;
    messages.push(msg);
    for (const call of msg.tool_calls) {
      const args = JSON.parse(call.function.arguments || '{}');
      toolsCalled.add(call.function.name);
      const output = toolCall(call.function.name, args);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    }
  }
  return null;
}

/**
 * Grounded support agent. All facts are obtained by invoking read-only tools
 * against real order data; there is no hardcoded or fabricated status text.
 */
export async function askSupport({ question, orderId, actor }) {
  const q = String(question || '').toLowerCase();
  const toolsCalled = new Set();
  let resolvedOrderId = orderId || extractOrderId(question);
  let customerOrders = null;

  if (!resolvedOrderId && actor.role === 'customer') {
    toolsCalled.add('get_customer_orders');
    customerOrders = toolCall('get_customer_orders', { customer_id: actor.id });
    if (customerOrders.orders.length > 0) resolvedOrderId = customerOrders.orders[0].id;
  }
  if (!resolvedOrderId) {
    return {
      grounded: true,
      answer: 'Please provide an order_id so I can look up real order data. I will not guess an order status or location.',
      order_id: null,
      tools_called: [...toolsCalled],
    };
  }

  toolsCalled.add('get_order');
  const order = toolCall('get_order', { order_id: resolvedOrderId });
  if (!order.found) {
    throw notFound(`Order ${resolvedOrderId} does not exist`, 'ORDER_NOT_FOUND');
  }
  if (actor.role === 'customer' && order.customer_id !== undefined && order.status) {
    // Route enforces ownership; also enforce via tool data when available.
    const owned = toolCall('get_customer_orders', { customer_id: actor.id })
      .orders.some((o) => o.id === order.order_id);
    toolsCalled.add('get_customer_orders');
    if (!owned) throw notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  let answer = null;
  if (config.llmApiKey) {
    try {
      answer = await llmToolLoop({ question, toolsCalled });
    } catch (err) {
      console.warn('[support] LLM unavailable, using grounded deterministic responder:', err.message);
    }
  }

  // Always invoke the tools so evidence/classification are populated even with an LLM.
  toolsCalled.add('get_rider_location');
  toolsCalled.add('get_dispatch_timeline');
  toolsCalled.add('classify_delay');
  const location = toolCall('get_rider_location', { order_id: resolvedOrderId });
  const timeline = toolCall('get_dispatch_timeline', { order_id: resolvedOrderId });
  const classification = toolCall('classify_delay', { order_id: resolvedOrderId });

  return {
    answer: answer || deterministicAnswer({ q, order, location, timeline, classification }),
    grounded: true,
    order_id: resolvedOrderId,
    status: order.status,
    payment_status: order.payment_status,
    eta_seconds: location.eta_seconds,
    delay_classification: classification,
    tools_called: [...toolsCalled],
    evidence: { order, location, timeline },
    generated_at: Date.now(),
  };
}
