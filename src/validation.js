import { z } from 'zod';

export const lat = z.number().finite().min(-90).max(90);
export const lng = z.number().finite().min(-180).max(180);
export const coord = z.object({ lat, lng }).strict();

export const idParam = z.string().min(1).max(128);
export const roleEnum = z.enum(['customer', 'restaurant', 'rider', 'admin']);

export const createOrderSchema = z.object({
  restaurant_id: z.string().min(1).max(128).optional(),
  customer_id: z.string().min(1).max(128).optional(),
  items: z.array(z.object({
    name: z.string().min(1).max(120),
    qty: z.number().int().positive().max(100),
    price: z.number().positive().max(1_000_000),
  }).strict()).min(1).max(50).optional(),
  total: z.number().positive().max(10_000_000).optional(),
  amount: z.number().positive().max(10_000_000).optional(),
  currency: z.string().min(3).max(3).default('INR'),
  pickup: coord.optional(),
  dropoff: coord.optional(),
  note: z.string().max(500).optional(),
}).strict().refine((v) => Boolean(v.items?.length || v.total || v.amount), {
  message: 'Provide items or a positive total/amount',
});

export const statusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
}).strict();

export const locationSchema = z.object({
  lat,
  lng,
  heading: z.number().finite().min(0).max(360).optional(),
  speed: z.number().finite().min(0).max(100).optional(),
  accuracy: z.number().finite().min(0).max(1000).optional(),
}).strict();

export const actorsSchema = z.object({
  riders: z.number().int().min(0).max(400),
  restaurants: z.number().int().min(0).max(100),
  customers: z.number().int().min(0).max(400),
  near: coord,
  rider_capacity: z.number().int().min(1).max(10).default(2),
}).strict();

export const webhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().min(1).max(128),
    amount: z.number().positive().max(10_000_000),
  }).strict(),
}).strict();

export const supportAskSchema = z.object({
  question: z.string().min(1).max(1000),
  order_id: z.string().min(1).max(128).optional(),
}).strict();

export const delayClassifySchema = z.object({
  order_id: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();

export const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200),
}).strict();

export const capacitySchema = z.object({
  capacity: z.number().int().min(1).max(10),
}).strict();

export function parse(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    const err = new Error('Request validation failed');
    err.name = 'ZodError';
    err.issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw err;
  }
  return result.data;
}
