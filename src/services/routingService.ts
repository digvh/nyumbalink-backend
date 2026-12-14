import { config } from '../config';
import { fuzzyHas, tokenize } from './fuzzyText';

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
    keywords: ['sekei', 'sekai'],
    name: 'Sekei, Arusha',
    lat: -3.3636,
    lng: 36.6953,
    city: 'Arusha',
  },
  {
    keywords: ['mount meru hotel', 'mt meru hotel'],
    name: 'Mount Meru Hotel, Sekei, Arusha',
    lat: -3.3642,
    lng: 36.6976,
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

const GEO_CACHE_TTL_MS = 15 * 60 * 1000;
const reverseGeoCache = new Map<
  string,
  { expiresAt: number; value: { displayName: string; region?: string; city?: string; address?: string } }
>();

export const reverseGeocodeCoords = async (
  lat: number,
  lng: number
): Promise<{
  displayName: string;
  region?: string;
  city?: string;
  address?: string;
}> => {
  const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cached = reverseGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  // Check closest known Tanzania hub within 12km
  let closestHub: { name: string; city: string; dist: number } | null = null;
  for (const place of KNOWN_TANZANIA_PLACES) {
    const d = haversineMeters(lat, lng, place.lat, place.lng);
    if (d <= 12000 && (!closestHub || d < closestHub.dist)) {
      closestHub = { name: place.name, city: place.city, dist: d };
    }
  }

  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=16&addressdetails=1`,
      {
        headers: { 'User-Agent': 'NyumbaLink-Tanzania/1.0' },
        signal: AbortSignal.timeout(4500),
      }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        display_name?: string;
        address?: {
          road?: string;
          suburb?: string;
          neighbourhood?: string;
          village?: string;
          town?: string;
          city?: string;
          county?: string;
          state?: string;
          region?: string;
        };
      };
      const addr = json.address ?? {};
      const city =
        addr.suburb ||
        addr.village ||
        addr.town ||
        addr.neighbourhood ||
        addr.city ||
        closestHub?.city;
      const region =
        addr.state ||
        addr.region ||
        addr.city ||
        closestHub?.city;
      const streetParts = [addr.road, addr.neighbourhood, addr.suburb].filter(Boolean);
      const result = {
        displayName: json.display_name || closestHub?.name || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
        region: region?.replace(/\s+Region$/i, ''),
        city,
        address: streetParts.length > 0 ? streetParts.join(', ') : json.display_name,
      };
      if (reverseGeoCache.size > 500) reverseGeoCache.clear();
      reverseGeoCache.set(cacheKey, { expiresAt: Date.now() + GEO_CACHE_TTL_MS, value: result });
      return result;
    }
  } catch {
    // fallback below
  }

  return {
    displayName: closestHub?.name ?? `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
    region: closestHub?.city,
    city: closestHub?.city,
    address: closestHub?.name,
  };
};

export const geocodePlace = async (
  query: string,
  cityHint = 'Tanzania'
): Promise<{ name: string; lat: number; lng: number } | null> => {
  const lower = query.toLowerCase();
  const tokens = tokenize(query);

  const keywordMatches = (k: string) => {
    if (k.length <= 3) {
      return tokens.includes(k);
    }
    return lower.includes(k);
  };

  const known = KNOWN_TANZANIA_PLACES.find((p) => p.keywords.some(keywordMatches));
  if (known) {
    return { name: known.name, lat: known.lat, lng: known.lng };
  }

  // Fuzzy / incomplete-word match for typos & shorthand (e.g. "njro", "sakin", "arsha", "kilimnjro")
  if (tokens.length > 0) {
    const fuzzyKnown = KNOWN_TANZANIA_PLACES.find((p) =>
      fuzzyHas(tokens, p.keywords.filter((k) => !k.includes(' ') && k.length > 3), {
        allowPrefixFrom: 4,
        exactShort: ['jro', 'ark', 'kia'],
      })
    );
    if (fuzzyKnown) {
      return { name: fuzzyKnown.name, lat: fuzzyKnown.lat, lng: fuzzyKnown.lng };
    }
  }

  try {
    const q = encodeURIComponent(
      lower.includes('tanzania') ? query : `${query}${cityHint && cityHint !== 'Tanzania' ? `, ${cityHint}` : ''}, Tanzania`
    );
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=tz&q=${q}`,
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

export interface PlaceSuggestion {
  label: string;
  lat: number;
  lng: number;
  source: 'hub' | 'osm';
}

export const suggestTanzaniaPlaces = async (
  query: string,
  cityHint?: string
): Promise<PlaceSuggestion[]> => {
  const lower = query.toLowerCase().trim();
  const tokens = tokenize(query);
  const results: PlaceSuggestion[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: PlaceSuggestion) => {
    const key = `${item.label.toLowerCase()}|${item.lat.toFixed(3)}|${item.lng.toFixed(3)}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(item);
    }
  };

  for (const p of KNOWN_TANZANIA_PLACES) {
    if (
      p.keywords.some((k) => k.includes(lower) || lower.includes(k)) ||
      p.name.toLowerCase().includes(lower) ||
      (tokens.length > 0 &&
        fuzzyHas(tokens, p.keywords.filter((k) => !k.includes(' ')), { allowPrefixFrom: 3 }))
    ) {
      pushUnique({ label: p.name, lat: p.lat, lng: p.lng, source: 'hub' });
    }
  }

  try {
    const q = encodeURIComponent(
      lower.includes('tanzania')
        ? query
        : `${query}${cityHint && cityHint !== 'Tanzania' ? `, ${cityHint}` : ''}, Tanzania`
    );
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=tz&q=${q}`,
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
      for (const item of arr) {
        const shortLabel = item.display_name.split(',').slice(0, 3).join(',').trim();
        pushUnique({
          label: shortLabel || item.display_name,
          lat: parseFloat(item.lat),
          lng: parseFloat(item.lon),
          source: 'osm',
        });
      }
    }
  } catch {
    // keep known hubs if Nominatim times out
  }

  return results.slice(0, 6);
};
