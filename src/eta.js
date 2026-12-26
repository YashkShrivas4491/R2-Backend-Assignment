import { config, now } from './config.js';
import { haversineMeters } from './geo.js';
import { getOne } from './db.js';

export function computeEta(order, riderState) {
  if (order.status === 'DELIVERED') {
    return { phase: 'delivered', eta_seconds: 0, eta_minutes: 0, distance_meters: 0 };
  }
  if (order.status === 'CANCELLED') {
    return { phase: 'cancelled', eta_seconds: null, eta_minutes: null, distance_meters: null };
  }
  if (!order.assigned_rider_id) {
    return { phase: 'awaiting_rider', eta_seconds: null, eta_minutes: null, distance_meters: null };
  }
  if (!riderState || riderState.lat === null || riderState.lng === null) {
    return { phase: 'rider_location_unavailable', eta_seconds: null, eta_minutes: null, distance_meters: null };
  }

  const pickupPhase = order.status === 'READY' || order.status === 'ACCEPTED';
  const targetLat = pickupPhase ? order.pickup_lat : order.dropoff_lat;
  const targetLng = pickupPhase ? order.pickup_lng : order.dropoff_lng;
  const distance = haversineMeters(riderState.lat, riderState.lng, targetLat, targetLng);
  const reportedSpeed = riderState.speed_mps;
  const speed = reportedSpeed && reportedSpeed > 0.5
    ? Math.min(25, Math.max(2, reportedSpeed))
    : config.defaultRiderSpeedMps;

  const travelSec = (distance / speed) * config.trafficFactor;
  const prepSec = pickupPhase
    ? Math.max(0, (order.ready_at || now()) + config.prepBufferMs - now()) + 90 // pickup dwell
    : 0;
  const etaSeconds = Math.max(60, Math.round(travelSec + prepSec));

  return {
    phase: pickupPhase ? 'to_pickup' : 'to_dropoff',
    eta_seconds: etaSeconds,
    eta_minutes: Math.max(1, Math.round(etaSeconds / 60)),
    estimated_arrival_at: new Date(now() + etaSeconds * 1000).toISOString(),
    distance_meters: Math.round(distance),
    speed_mps: Number(speed.toFixed(2)),
    target: pickupPhase
      ? { lat: order.pickup_lat, lng: order.pickup_lng }
      : { lat: order.dropoff_lat, lng: order.dropoff_lng },
  };
}

export function buildTrackingSnapshot(order, riderState = undefined) {
  const rider = riderState === undefined
    ? (order.assigned_rider_id
        ? getOne('SELECT rider_id, lat, lng, heading, speed_mps, last_seen_at, online FROM rider_state WHERE rider_id = ?',
          order.assigned_rider_id)
        : null)
    : riderState;
  const eta = computeEta(order, rider);
  return {
    order_id: order.id,
    status: order.status,
    total: order.total,
    payment_status: order.payment_status,
    assigned_rider_id: order.assigned_rider_id,
    rider: rider && rider.lat !== null
      ? {
          id: rider.rider_id,
          lat: rider.lat,
          lng: rider.lng,
          heading: rider.heading,
          speed_mps: rider.speed_mps,
          online: Boolean(rider.online),
          last_seen_at: rider.last_seen_at,
        }
      : null,
    eta: eta.eta_seconds,
    eta_seconds: eta.eta_seconds,
    eta_minutes: eta.eta_minutes,
    eta_phase: eta.phase,
    estimated_arrival_at: eta.estimated_arrival_at,
    distance_meters: eta.distance_meters,
    timestamp: now(),
  };
}
