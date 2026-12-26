export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description: `Order dispatch and live tracking backend.

Auth: Bearer JWT (HS256). Roles: customer, restaurant, rider, admin.
All errors use { "error": { "code", "message", "details"? } }.

Realtime tracking:
- SSE: GET /api/orders/{id}/track with Authorization: Bearer <token> or ?token=<token>.
  Emits "event: tracking" frames containing status, rider GPS, ETA seconds and phase.
  Also emits "event: dispatch" when an offer goes out and "event: heartbeat" every 15s.
- WebSocket (bonus): ws://<host>/ws?token=<token>, send {"type":"subscribe","order_id":"..."},
  receive {"type":"tracking","order_id":"...","data":{...}}.
- Rider offer stream (bonus): GET /api/riders/{id}/events (SSE).`,
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    schemas: {
      Error: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
            },
            required: ['code', 'message'],
          },
          request_id: { type: 'string' },
        },
        required: ['error'],
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          total: { type: 'number' },
          currency: { type: 'string' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
          pickup: { $ref: '#/components/schemas/Coord' },
          dropoff: { $ref: '#/components/schemas/Coord' },
          assigned_rider_id: { type: 'string', nullable: true },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED'] },
          payment_amount: { type: 'number', nullable: true },
          eta_seconds: { type: 'integer', nullable: true },
          eta_phase: { type: 'string' },
          placed_at: { type: 'integer' },
          accepted_at: { type: 'integer', nullable: true },
          ready_at: { type: 'integer', nullable: true },
          picked_up_at: { type: 'integer', nullable: true },
          delivered_at: { type: 'integer', nullable: true },
        },
        required: ['id', 'status', 'total'],
      },
      Coord: {
        type: 'object',
        properties: { lat: { type: 'number' }, lng: { type: 'number' } },
        required: ['lat', 'lng'],
      },
      TrackingEvent: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          status: { type: 'string' },
          assigned_rider_id: { type: 'string', nullable: true },
          rider: {
            type: 'object', nullable: true,
            properties: {
              id: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' },
              online: { type: 'boolean' }, last_seen_at: { type: 'integer' },
            },
          },
          eta_seconds: { type: 'integer', nullable: true },
          eta_phase: { type: 'string' },
          estimated_arrival_at: { type: 'string', format: 'date-time', nullable: true },
          distance_meters: { type: 'number', nullable: true },
          timestamp: { type: 'integer' },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/api/auth/login': {
      post: {
        tags: ['Auth'], security: [], summary: 'Login with seeded credentials',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } } } } },
        responses: { 200: { description: 'JWT token and actor' }, 401: { description: 'Invalid credentials', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } },
      },
    },
    '/api/auth/me': {
      get: { tags: ['Auth'], summary: 'Current authenticated actor', responses: { 200: { description: 'Actor' } } },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'], summary: 'Place an order (idempotent)',
        parameters: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object', required: ['items'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: { type: 'array', items: { type: 'object', required: ['name', 'qty', 'price'], properties: { name: { type: 'string' }, qty: { type: 'integer' }, price: { type: 'number' } } } },
                  total: { type: 'number' },
                  currency: { type: 'string', default: 'INR' },
                  pickup: { $ref: '#/components/schemas/Coord' },
                  dropoff: { $ref: '#/components/schemas/Coord' },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } }, 200: { description: 'Idempotent replay' }, 400: { description: 'Validation error' }, 409: { description: 'Idempotency conflict' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'], summary: 'Get order details, offers and events',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } }, 404: { description: 'Not found' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], summary: 'Legal state transition',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, reason: { type: 'string' } } } } } },
        responses: { 200: { description: 'Updated order' }, 409: { description: 'Illegal transition or payment required' }, 403: { description: 'Role not allowed' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Realtime'], summary: 'SSE live tracking stream',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'query', name: 'token', required: false, schema: { type: 'string' }, description: 'JWT alternative to Authorization header for EventSource' },
        ],
        responses: { 200: { description: 'text/event-stream of tracking frames', content: { 'text/event-stream': { schema: { $ref: '#/components/schemas/TrackingEvent' } } } } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'], summary: 'Ingest a rider GPS ping (every ~5s)',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' }, heading: { type: 'number' }, speed: { type: 'number' } } } } } },
        responses: { 200: { description: 'Ping accepted' }, 400: { description: 'Validation error' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch'], summary: 'List pending offers for a rider',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: '{"offers":[{"offer_id","order_id"}]}' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'], summary: 'Atomically accept an offer (30s window)',
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Assigned order' }, 409: { description: 'Offer expired, claimed, or rider at capacity' } },
      },
    },
    '/api/riders/{id}/events': {
      get: {
        tags: ['Realtime'], summary: 'SSE stream of new offers for a rider',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'text/event-stream' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], security: [], summary: 'Signed payment webhook (HMAC-SHA256)',
        parameters: [{ in: 'header', name: 'X-Signature', required: true, schema: { type: 'string', example: 't=1700000000,v1=...' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['id', 'type', 'data'], properties: { id: { type: 'string' }, type: { type: 'string', enum: ['payment.succeeded'] }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } } } } } } },
        responses: { 200: { description: 'Payment captured' }, 401: { description: 'Invalid or stale signature' }, 409: { description: 'Replayed event or already paid' } },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'], summary: 'Grounded answer from real order data via tool calls',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['question'], properties: { question: { type: 'string' }, order_id: { type: 'string' } } } } } },
        responses: { 200: { description: 'Grounded answer, tools_called, delay_classification, evidence' } },
      },
    },
    '/api/support/delay-classification': {
      post: {
        tags: ['AI Support'], summary: 'Admin: classify delay reasons for ops',
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { order_id: { type: 'string' }, limit: { type: 'integer' } } } } } },
        responses: { 200: { description: 'Classification(s) and summary counts' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'], security: [], summary: 'Create actors with JWTs (requires EVAL_ENABLED=true)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['riders', 'restaurants', 'customers', 'near'], properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: { $ref: '#/components/schemas/Coord' }, rider_capacity: { type: 'integer', default: 2 } } } } } },
        responses: { 201: { description: 'Created actors with tokens' }, 404: { description: 'Eval disabled' } },
      },
    },
    '/api/surge': {
      get: {
        tags: ['Bonus'], security: [], summary: 'Surge multiplier for an area',
        parameters: [{ in: 'query', name: 'lat', required: true, schema: { type: 'number' } }, { in: 'query', name: 'lng', required: true, schema: { type: 'number' } }, { in: 'query', name: 'radius_m', schema: { type: 'number' } }],
        responses: { 200: { description: 'Surge estimate' } },
      },
    },
    '/api/health': {
      get: { tags: ['Ops'], security: [], summary: 'Health check', responses: { 200: { description: 'OK' } } },
    },
    '/api/stats': {
      get: { tags: ['Ops'], security: [], summary: 'Queue, realtime and order stats', responses: { 200: { description: 'Stats' } } },
    },
  },
};
