import { config } from '../config';

export interface RouteMetrics {
  distanceMeters: number;
  durationSeconds: number;
}

export const haversineMeters = (
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number => {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

export const estimateRouteMetrics = async (
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number
): Promise<RouteMetrics> => {
  // 1. OpenRouteService if configured
  if (config.routing.orsApiKey) {
    try {
      const res = await fetch(
        `https://api.openrouteservice.org/v2/directions/driving-car?api_key=${encodeURIComponent(
          config.routing.orsApiKey
        )}&start=${fromLng},${fromLat}&end=${toLng},${toLat}`
      );
      if (res.ok) {
        const json = (await res.json()) as {
          features?: Array<{ properties?: { summary?: { distance: number; duration: number } } }>;
        };
        const summary = json.features?.[0]?.properties?.summary;
        if (summary) {
          return {
            distanceMeters: Math.max(200, Math.round(summary.distance)),
            durationSeconds: Math.max(60, Math.round(summary.duration)),
          };
        }
      }
    } catch {
      // fall through
    }
  }

  // 2. OSRM fallback
  try {
    const res = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=false`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        routes?: Array<{ distance: number; duration: number }>;
      };
      const r = json.routes?.[0];
      if (r) {
        return {
          distanceMeters: Math.max(200, Math.round(r.distance)),
          durationSeconds: Math.max(60, Math.round(r.duration)),
        };
      }
    }
  } catch {
    // fall through
  }

  // 3. Haversine fallback with 1.3x road factor at ~30 km/h
  const straight = haversineMeters(fromLat, fromLng, toLat, toLat);
  const distanceMeters = Math.max(300, Math.round(straight * 1.3));
  const durationSeconds = Math.max(60, Math.round(distanceMeters / 8.33));
  return { distanceMeters, durationSeconds };
};

const KNOWN_TANZANIA_PLACES: Array<{
  keywords: string[];
  name: string;
  lat: number;
  lng: number;
  city: string;
}> = [
  {
    keywords: ['kilimanjaro airport', 'jro', 'kia'],
    name: 'Kilimanjaro International Airport (JRO)',
    lat: -3.4294,
    lng: 37.0745,
    city: 'Arusha',
  },
  {
    keywords: ['arusha airport', 'ark'],
    name: 'Arusha Airport (ARK)',
    lat: -3.3675,
    lng: 36.6333,
    city: 'Arusha',
  },
  {
    keywords: ['clock tower', 'arusha center', 'arusha centre', 'arusha'],
    name: 'Arusha Clock Tower, City Centre',
    lat: -3.3694,
    lng: 36.6946,
    city: 'Arusha',
  },
  {
    keywords: ['njiro'],
    name: 'Njiro, Arusha',
    lat: -3.4017,
    lng: 36.7069,
    city: 'Arusha',
  },
  {
    keywords: ['sakina'],
    name: 'Sakina, Arusha',
    lat: -3.3568,
    lng: 36.6647,
    city: 'Arusha',
  },
  {
    keywords: ['julius nyerere airport', 'dar airport', 'jnia', 'dar es salaam airport'],
    name: 'Julius Nyerere International Airport (DAR)',
    lat: -6.8781,
    lng: 39.2026,
    city: 'Dar es Salaam',
  },
  {
    keywords: ['zanzibar airport', 'znz', 'abeid amani'],
    name: 'Abeid Amani Karume International Airport (ZNZ)',
    lat: -6.222,
    lng: 39.2249,
    city: 'Zanzibar',
  },
];

export const geocodePlace = async (
  query: string,
  cityHint = 'Arusha'
): Promise<{ name: string; lat: number; lng: number } | null> => {
  const lower = query.toLowerCase();
  const known = KNOWN_TANZANIA_PLACES.find((p) =>
    p.keywords.some((k) => lower.includes(k))
  );
  if (known) {
    return { name: known.name, lat: known.lat, lng: known.lng };
  }

  try {
    const q = encodeURIComponent(`${query}, ${cityHint}, Tanzania`);
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${q}`,
      {
        headers: { 'User-Agent': 'NyumbaLink-Tanzania/1.0' },
        signal: AbortSignal.timeout(4500),
      }
    );
    if (res.ok) {
      const arr = (await res.json()) as Array<{
        display_name: string;
        lat: string;
        lon: string;
      }>;
      if (arr[0]) {
        return {
          name: arr[0].display_name,
          lat: parseFloat(arr[0].lat),
          lng: parseFloat(arr[0].lon),
        };
      }
    }
  } catch {
    // ignore
  }

  return null;
};
