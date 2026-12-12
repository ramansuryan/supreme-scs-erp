// Practice simulator for SIM tracking: the driver "replies Y" on the first status check, and the truck moves from
// the starting branch towards the destination at about 40 km/h. Nothing is sent to any provider.
// Test numbers: ending 0000 → driver refuses consent; ending 1111 → phone out of coverage (no location).
const CITY = { delhi: [28.61, 77.21], 'new delhi': [28.61, 77.21], mumbai: [19.08, 72.88], bhiwandi: [19.30, 73.06], bengaluru: [12.97, 77.59], bangalore: [12.97, 77.59],
  ahmedabad: [23.02, 72.57], chennai: [13.08, 80.27], kolkata: [22.57, 88.36], pune: [18.52, 73.86], hyderabad: [17.39, 78.49], jaipur: [26.91, 75.79] };
const coord = (lat, lng, city, fallback) => (lat != null && lng != null ? [lat, lng] : CITY[String(city || '').toLowerCase()] || fallback);
function create() {
  const s = {
    now: () => new Date(),
    handle(action, t) {
      if (action === 'CONSENT') return { ref: 'SIM-' + t.id, consent: 'PENDING' };
      if (action === 'STATUS') return { consent: t.mobile.endsWith('0000') ? 'DENIED' : 'ALLOWED' };
      if (action === 'STOP') return { ok: true };
      if (t.mobile.endsWith('1111')) return { lat: null, lng: null };
      const a = coord(t.from_lat, t.from_lng, t.from_city, CITY.delhi); const b = coord(t.to_lat, t.to_lng, t.to_city, CITY.mumbai);
      const total = Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1]) * 111 * 1.25);
      const hours = Math.max(0, (s.now().getTime() - new Date(String(t.started_at).replace(' ', 'T') + '+05:30').getTime()) / 3600000);
      const f = Math.min(1, (hours * 40) / total);
      const lat = a[0] + (b[0] - a[0]) * f + (f > 0 && f < 1 ? 0.03 * Math.sin(f * 9) : 0); const lng = a[1] + (b[1] - a[1]) * f;
      return { lat: Math.round(lat * 1e5) / 1e5, lng: Math.round(lng * 1e5) / 1e5, time: s.now().getTime(),
        address: f >= 1 ? `At ${t.to_city || t.to_name || 'destination'}` : `About ${Math.round(f * total)} km from ${t.from_city || t.from_name || 'start'} towards ${t.to_city || t.to_name || 'destination'}` };
    },
  };
  return s;
}
module.exports = { create, CITY };
