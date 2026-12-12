import bcrypt from 'bcryptjs';
import { prisma } from '../src/config/database';
import { ensurePlatformDefaults } from '../src/config/seedPlatformDefaults';

async function main() {
  await ensurePlatformDefaults();

  const superAdminEmail = process.env.SUPER_ADMIN_EMAIL || 'superadmin@nyumbalink.co.tz';
  const superAdminPhone = process.env.SUPER_ADMIN_PHONE || '+255700000001';
  const superAdminPassword = process.env.SUPER_ADMIN_PASSWORD || 'SuperAdmin123!';

  const existing = await prisma.user.findFirst({
    where: {
      OR: [{ email: superAdminEmail }, { role: 'SUPER_ADMIN' }],
    },
  });

  if (!existing) {
    const passwordHash = await bcrypt.hash(superAdminPassword, 12);
    await prisma.user.create({
      data: {
        email: superAdminEmail,
        phone: superAdminPhone,
        name: 'NyumbaLink Super Admin',
        passwordHash,
        role: 'SUPER_ADMIN',
        emailVerified: true,
        phoneVerified: true,
        idVerificationStatus: 'VERIFIED',
      },
    });
    console.log(`✅ Created Super Admin: ${superAdminEmail} / ${superAdminPassword}`);
  } else {
    console.log(`ℹ️ Super Admin already exists: ${existing.email || existing.phone}`);
  }
}

main()
  .catch((e) => {
    console.error('❌ seedPlatform failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
