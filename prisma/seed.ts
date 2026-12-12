// prisma/seed.ts
import { PrismaClient, ListingCategory, Currency } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

// ------------------------------------------------------------------
// Owner accounts
// ------------------------------------------------------------------
const OWNERS = [
  {
    email: 'owner1@nyumbalink.co.tz',
    phone: '+255712000001',
    name: 'Ahmed Hassan',
    password: 'Password123!',
  },
  {
    email: 'owner2@nyumbalink.co.tz',
    phone: '+255712000002',
    name: 'Fatuma Mohammed',
    password: 'Password123!',
  },
  {
    email: 'owner3@nyumbalink.co.tz',
    phone: '+255712000003',
    name: 'Safari Adventures Ltd',
    password: 'Password123!',
  },
];

// ------------------------------------------------------------------
// Listing data
// ------------------------------------------------------------------
type SeedListing = {
  title: string;
  description: string;
  category: ListingCategory;
  price: number;
  priceUnit: 'night' | 'month' | 'sale';
  region: string;
  city: string;
  address: string;
  latitude: number;
  longitude: number;
  amenities: string[];
  bedrooms?: number;
  bathrooms?: number;
  maxGuests?: number;
  photo: string;
  ownerIndex: number; // 0, 1, or 2
};

const LISTINGS: SeedListing[] = [
  // ============ DAR ES SALAAM ============
  {
    title: 'Modern 2-Bedroom Apartment in Masaki',
    description:
      'Beautiful modern apartment with ocean views, fully furnished, close to restaurants and shopping. 5th floor with elevator access and 24/7 security.',
    category: 'SELF_CONTAINED_ROOM',
    price: 2500000,
    priceUnit: 'month',
    region: 'Dar es Salaam',
    city: 'Masaki',
    address: 'Haile Selassie Road, Masaki',
    latitude: -6.7450,
    longitude: 39.2800,
    amenities: ['WiFi', 'Parking', 'Water', 'Security', 'Kitchen', 'AC', 'Gym', 'Pool', 'Elevator'],
    bedrooms: 2,
    bathrooms: 2,
    maxGuests: 4,
    photo: 'https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },
  {
    title: 'Beachfront Lodge in Kigamboni',
    description:
      'Stunning beachfront lodge with private access to the Indian Ocean. Perfect for weekend getaways and special occasions.',
    category: 'LODGE',
    price: 250000,
    priceUnit: 'night',
    region: 'Dar es Salaam',
    city: 'Kigamboni',
    address: 'Kigamboni Beach Road',
    latitude: -6.8300,
    longitude: 39.3100,
    amenities: ['WiFi', 'Parking', 'Water', 'Security', 'Restaurant', 'Pool', 'AC', 'Beach Access'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1571003123894-1f0594d2b5d9?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Luxury Hotel Suite in Downtown Dar',
    description:
      'Five-star hotel suite in the heart of the city. Includes breakfast, gym access, and rooftop pool with panoramic views.',
    category: 'HOTEL',
    price: 450000,
    priceUnit: 'night',
    region: 'Dar es Salaam',
    city: 'Ilala',
    address: 'Samora Avenue, City Centre',
    latitude: -6.8160,
    longitude: 39.2850,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'Gym', 'Pool', 'AC', 'Breakfast', 'Elevator'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1566073771259-6a8506099945?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },
  {
    title: 'Waterfront Restaurant Dar',
    description:
      'Fine dining restaurant overlooking the Indian Ocean. Seafood specialties and international cuisine in an elegant setting.',
    category: 'RESTAURANT',
    price: 300000,
    priceUnit: 'month',
    region: 'Dar es Salaam',
    city: 'Oyster Bay',
    address: 'Toure Drive, Oyster Bay',
    latitude: -6.7500,
    longitude: 39.2800,
    amenities: ['WiFi', 'Parking', 'Water', 'Security', 'Music', 'Sea View'],
    photo: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },

  // ============ ZANZIBAR ============
  {
    title: 'Beach Bungalow in Nungwi',
    description:
      'Traditional Zanzibari bungalow steps from the beach. Includes breakfast and daily housekeeping. Perfect for couples.',
    category: 'LODGE',
    price: 200000,
    priceUnit: 'night',
    region: 'Zanzibar',
    city: 'Nungwi',
    address: 'Nungwi Beach, Zanzibar',
    latitude: -5.7260,
    longitude: 39.2960,
    amenities: ['WiFi', 'Water', 'Security', 'Restaurant', 'AC', 'Beach Access', 'Breakfast'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1582719508461-905c673771fd?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Stone Town Heritage Hotel',
    description:
      'Historic hotel in the heart of Stone Town. Experience authentic Zanzibari architecture with modern comforts.',
    category: 'HOTEL',
    price: 300000,
    priceUnit: 'night',
    region: 'Zanzibar',
    city: 'Stone Town',
    address: 'Kelele Square, Stone Town',
    latitude: -6.1620,
    longitude: 39.1920,
    amenities: ['WiFi', 'Water', 'Security', 'Restaurant', 'Breakfast', 'AC'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1602523961358-f9f03dd557db?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },
  {
    title: 'The Rock Restaurant Zanzibar',
    description:
      'Iconic restaurant built on a rock in the ocean. Famous worldwide for its spectacular setting and fresh seafood.',
    category: 'RESTAURANT',
    price: 350000,
    priceUnit: 'month',
    region: 'Zanzibar',
    city: 'Michamvi',
    address: 'Michamvi Beach, Zanzibar',
    latitude: -6.2650,
    longitude: 39.5350,
    amenities: ['WiFi', 'Water', 'Security', 'Music', 'Sea View'],
    photo: 'https://images.unsplash.com/photo-1552566626-52f8b828add9?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },
  {
    title: 'Sunset Beach Bar Nungwi',
    description:
      'Legendary beach bar with the best sunset views in Zanzibar. Live music on weekends and refreshing cocktails.',
    category: 'BAR',
    price: 35000,
    priceUnit: 'night',
    region: 'Zanzibar',
    city: 'Nungwi',
    address: 'Nungwi Beach, Zanzibar',
    latitude: -5.7250,
    longitude: 39.2950,
    amenities: ['WiFi', 'Music', 'Water', 'Security', 'Sea View'],
    photo: 'https://images.unsplash.com/photo-1436076863939-06870fe779c2?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },

  // ============ ARUSHA ============
  {
    title: 'Safari Lodge near Arusha National Park',
    description:
      'Rustic luxury lodge with stunning views of Mount Meru. Includes guided game drives and all-inclusive meals.',
    category: 'LODGE',
    price: 180000,
    priceUnit: 'night',
    region: 'Arusha',
    city: 'Arusha',
    address: 'Momella Road, Arusha',
    latitude: -3.3700,
    longitude: 36.6900,
    amenities: ['WiFi', 'Parking', 'Water', 'Security', 'Restaurant', 'Game Drives', 'Mountain View'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1516426122078-c23e76319801?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },
  {
    title: 'Mount Meru View Hotel',
    description:
      'Comfortable hotel with panoramic views of Mount Meru. Ideal for trekkers preparing for Kilimanjaro.',
    category: 'HOTEL',
    price: 200000,
    priceUnit: 'night',
    region: 'Arusha',
    city: 'Njiro',
    address: 'Njiro Road, Arusha',
    latitude: -3.3650,
    longitude: 36.6950,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'Breakfast', 'AC', 'Gym', 'Mountain View'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1445019980597-93fa8acb246c?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },
  {
    title: 'Maisha Grill Arusha',
    description:
      'Rustic Tanzanian grill serving kota, nyama choma, and fresh samosas. Local favorite for over 20 years.',
    category: 'RESTAURANT',
    price: 280000,
    priceUnit: 'month',
    region: 'Arusha',
    city: 'Arusha',
    address: 'Market Street, Arusha',
    latitude: -3.3578,
    longitude: 36.6798,
    amenities: ['WiFi', 'Parking', 'Water', 'Security'],
    photo: 'https://images.unsplash.com/photo-1414235077428-338989a2e8c0?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Via Via Cultural Bar Arusha',
    description:
      'Vibrant cultural bar with traditional Tanzanian music, dance performances, and craft beer.',
    category: 'BAR',
    price: 25000,
    priceUnit: 'night',
    region: 'Arusha',
    city: 'Arusha',
    address: 'Boma Road, Arusha',
    latitude: -3.3850,
    longitude: 36.6800,
    amenities: ['WiFi', 'Music', 'Water', 'Security', 'Garden'],
    photo: 'https://images.unsplash.com/photo-1514933651103-005eec06c04b?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },

  // ============ MWANZA ============
  {
    title: 'Lake Victoria View Lodge',
    description:
      'Beautiful lodge overlooking Lake Victoria. Watch the fishermen at sunrise from your private balcony.',
    category: 'LODGE',
    price: 160000,
    priceUnit: 'night',
    region: 'Mwanza',
    city: 'Capri Point',
    address: 'Capri Point, Mwanza',
    latitude: -2.5200,
    longitude: 32.9200,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'AC', 'Lake View'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1564501049412-61c2a3083791?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Lake Victoria Seafood Grill',
    description:
      'Specializing in fresh fish from Lake Victoria. Try the famous Mwanza tilapia grilled over open fire.',
    category: 'RESTAURANT',
    price: 250000,
    priceUnit: 'month',
    region: 'Mwanza',
    city: 'Mwanza',
    address: 'Kenyatta Road, Mwanza',
    latitude: -2.5250,
    longitude: 32.9150,
    amenities: ['WiFi', 'Parking', 'Water', 'Security', 'Lake View'],
    photo: 'https://images.unsplash.com/photo-1544025162-d76694265947?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },

  // ============ DODOMA ============
  {
    title: 'Government District Apartment',
    description:
      'Modern apartment in the capital city. Walking distance to government offices and shopping centers.',
    category: 'SELF_CONTAINED_ROOM',
    price: 600000,
    priceUnit: 'month',
    region: 'Dodoma',
    city: 'Dodoma',
    address: 'Chamwino Road, Dodoma',
    latitude: -6.1700,
    longitude: 35.7500,
    amenities: ['WiFi', 'Water', 'Security', 'Kitchen'],
    bedrooms: 2,
    bathrooms: 1,
    maxGuests: 4,
    photo: 'https://images.unsplash.com/photo-1493809842364-78817add7ffb?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },
  {
    title: 'Capital City Hotel',
    description:
      'Comfortable hotel near government offices. Popular with business travelers and government officials.',
    category: 'HOTEL',
    price: 150000,
    priceUnit: 'night',
    region: 'Dodoma',
    city: 'Dodoma',
    address: 'Independence Avenue, Dodoma',
    latitude: -6.1650,
    longitude: 35.7450,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'Breakfast', 'AC'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1568084680786-a84f91d1153c?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Prime Residential Plot in Dodoma',
    description:
      'Fully surveyed 800 sqm plot in a fast-developing residential area. Ready for immediate construction. Clean title deed.',
    category: 'LAND',
    price: 45000000,
    priceUnit: 'sale',
    region: 'Dodoma',
    city: 'Dodoma',
    address: 'Nzuguni Area, Dodoma',
    latitude: -6.2000,
    longitude: 35.7000,
    amenities: ['Water Nearby', 'Electricity Nearby', 'Road Access', 'Surveyed'],
    photo: 'https://images.unsplash.com/photo-1500382017468-9049fed747ef?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },

  // ============ MOSHI / KILIMANJARO ============
  {
    title: 'Kilimanjaro View Hotel',
    description:
      'Wake up to stunning views of Mount Kilimanjaro. Perfect base for trekkers and nature lovers.',
    category: 'HOTEL',
    price: 150000,
    priceUnit: 'night',
    region: 'Kilimanjaro',
    city: 'Moshi',
    address: 'Rindi Lane, Moshi',
    latitude: -3.3400,
    longitude: 37.3400,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'Breakfast', 'AC', 'Mountain View'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1542314831-068cd1dbfeeb?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },
  {
    title: 'The Copper Bar Moshi',
    description:
      'Cozy riverside bar with a warm rustic feel. Craft cocktails and local beer with mountain views.',
    category: 'BAR',
    price: 90000,
    priceUnit: 'night',
    region: 'Kilimanjaro',
    city: 'Moshi',
    address: 'Mwenge Market Road, Moshi',
    latitude: -3.3332,
    longitude: 37.4744,
    amenities: ['WiFi', 'Music', 'Water', 'Security', 'Mountain View'],
    photo: 'https://images.unsplash.com/photo-1514282401046-64325f224c0e?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Kilimanjaro Coffee House',
    description:
      'Charming restaurant with views of Mount Kilimanjaro. Serving locally grown coffee and fresh pastries.',
    category: 'RESTAURANT',
    price: 220000,
    priceUnit: 'month',
    region: 'Kilimanjaro',
    city: 'Moshi',
    address: 'Chagga Street, Moshi',
    latitude: -3.3420,
    longitude: 37.3420,
    amenities: ['WiFi', 'Parking', 'Water', 'Security', 'Mountain View'],
    photo: 'https://images.unsplash.com/photo-1554118811-1e0d58224f24?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },

  // ============ TANGA ============
  {
    title: 'Beach Resort Tanga',
    description:
      'Relaxing beach resort on the Indian Ocean. Just 3 hours from Dar es Salaam, perfect for weekend escapes.',
    category: 'LODGE',
    price: 170000,
    priceUnit: 'night',
    region: 'Tanga',
    city: 'Tanga',
    address: 'Tanga Beach Road',
    latitude: -5.0700,
    longitude: 39.1000,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'Pool', 'AC', 'Beach Access'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1571896349842-33c89424de2d?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
  {
    title: 'Tanga Local Table',
    description:
      'Casual eatery serving daily Tanzanian favorites. Famous for its coconut curries and fresh seafood.',
    category: 'RESTAURANT',
    price: 180000,
    priceUnit: 'month',
    region: 'Tanga',
    city: 'Tanga',
    address: 'Independence Avenue, Tanga',
    latitude: -5.0500,
    longitude: 39.1100,
    amenities: ['WiFi', 'Water', 'Security'],
    photo: 'https://images.unsplash.com/photo-1552566626-52f8b828add9?w=800&auto=format&fit=crop',
    ownerIndex: 2,
  },

  // ============ MBEYA ============
  {
    title: 'Mbeya Highlands Hotel',
    description:
      'Beautiful hotel in the Southern Highlands. Cool climate and green landscapes year-round.',
    category: 'HOTEL',
    price: 140000,
    priceUnit: 'night',
    region: 'Mbeya',
    city: 'Mbeya',
    address: 'Uyole, Mbeya',
    latitude: -8.9100,
    longitude: 33.4600,
    amenities: ['WiFi', 'Parking', 'Security', 'Restaurant', 'Breakfast', 'Mountain View'],
    bedrooms: 1,
    bathrooms: 1,
    maxGuests: 2,
    photo: 'https://images.unsplash.com/photo-1540541338287-41700207dee6?w=800&auto=format&fit=crop',
    ownerIndex: 0,
  },
  {
    title: 'Mbeya Land Plot with Title Deed',
    description:
      'Prime 1000 sqm plot in a quiet neighborhood. Ready for development, verified title deed.',
    category: 'LAND',
    price: 25000000,
    priceUnit: 'sale',
    region: 'Mbeya',
    city: 'Mbeya',
    address: 'Iyunga Area, Mbeya',
    latitude: -8.9200,
    longitude: 33.4500,
    amenities: ['Water Nearby', 'Electricity Nearby', 'Road Access', 'Surveyed', 'Title Deed'],
    photo: 'https://images.unsplash.com/photo-1500382017468-9049fed747ef?w=800&auto=format&fit=crop',
    ownerIndex: 1,
  },
];

// ------------------------------------------------------------------
// Main
// ------------------------------------------------------------------
async function main() {
  console.log('🌱 Starting database seed...\n');

  // 1. Clear existing seed data (by owner email domain)
  const seedEmails = OWNERS.map((o) => o.email);
  const existingOwners = await prisma.user.findMany({
    where: { email: { in: seedEmails } },
    select: { id: true },
  });

  if (existingOwners.length > 0) {
    console.log(
      `🧹 Removing ${existingOwners.length} previous seed owner(s) and their listings...`
    );
    await prisma.user.deleteMany({
      where: { id: { in: existingOwners.map((o) => o.id) } },
    });
  }

  // 2. Create owners
  console.log(`👤 Creating ${OWNERS.length} owners...`);
  const ownerIds: string[] = [];
  for (const o of OWNERS) {
    const passwordHash = await bcrypt.hash(o.password, 12);
    const owner = await prisma.user.create({
      data: {
        email: o.email,
        phone: o.phone,
        name: o.name,
        passwordHash,
        role: 'OWNER',
        emailVerified: true,
        phoneVerified: true,
        idVerificationStatus: 'VERIFIED',
        avatarUrl: `https://ui-avatars.com/api/?name=${encodeURIComponent(o.name)}&background=6366f1&color=fff`,
      },
    });
    ownerIds.push(owner.id);
    console.log(`   ✓ ${o.name} (${o.email})`);
  }

  // 3. Create listings + photos
  console.log(`\n🏠 Creating ${LISTINGS.length} listings...`);
  let createdCount = 0;

  for (const l of LISTINGS) {
    const listing = await prisma.listing.create({
      data: {
        ownerId: ownerIds[l.ownerIndex],
        title: l.title,
        description: l.description,
        category: l.category,
        price: l.price,
        currency: Currency.TZS,
        priceUnit: l.priceUnit,
        region: l.region,
        city: l.city,
        address: l.address,
        latitude: l.latitude,
        longitude: l.longitude,
        amenities: l.amenities,
        bedrooms: l.bedrooms,
        bathrooms: l.bathrooms,
        maxGuests: l.maxGuests,
        isActive: true,
        isVerified: true,
        viewCount: Math.floor(Math.random() * 500) + 50,
        averageRating: Number((4 + Math.random()).toFixed(2)),
        reviewCount: Math.floor(Math.random() * 50) + 5,
      },
    });

    await prisma.listingPhoto.create({
      data: {
        listingId: listing.id,
        url: l.photo,
        publicId: null,
        order: 0,
      },
    });

    createdCount++;
    console.log(`   ✓ ${l.category.padEnd(22)} ${l.title} (${l.city})`);
  }

  console.log(`\n✅ Seed complete!`);
  console.log(`   ${OWNERS.length} owners`);
  console.log(`   ${createdCount} listings\n`);

  console.log('🔐 Owner login credentials:');
  for (const o of OWNERS) {
    console.log(`   ${o.email} / ${o.password}`);
  }
  console.log('');
}

main()
  .catch((err) => {
    console.error('❌ Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });