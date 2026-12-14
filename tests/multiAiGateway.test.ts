import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { prisma } from '../src/config/database';
import {
  decryptAiApiKey,
  encryptAiApiKey,
  getPublicAiProviders,
  maskEncryptedKey,
  resolveProviderChain,
} from '../src/services/aiGatewayService';
import {
  getOrCreateOwnerAgentConfig,
  updateOwnerAgentConfig,
} from '../src/services/ownerAgentService';

async function main() {
  const suffix = Date.now().toString(36);
  const hash = await bcrypt.hash('AiTest123!', 10);
  let ownerId = '';

  try {
    // 1. Encryption / Decryption / Masking
    const sampleSecret = 'sk-deepseek-test-1234567890abcdef';
    const enc = encryptAiApiKey(sampleSecret);
    assert.notEqual(enc, sampleSecret);
    assert.equal(decryptAiApiKey(enc), sampleSecret);
    const masked = maskEncryptedKey(enc);
    assert.equal(masked, 'sk-d••••cdef');

    // 2. Public AI providers seeded properly
    const providers = await getPublicAiProviders();
    const names = providers.map((p) => p.provider);
    assert.ok(names.includes('GEMINI'));
    assert.ok(names.includes('OPENAI'));
    assert.ok(names.includes('DEEPSEEK'));
    assert.ok(names.includes('CLAUDE'));
    assert.ok(names.includes('BUILTIN'));

    // 3. Owner BYOK persistence & safe masked read
    const owner = await prisma.user.create({
      data: {
        name: 'AI Test Owner',
        email: `ai_owner_${suffix}@test.nyumbalink`,
        phone: `+255753${Math.floor(100000 + Math.random() * 899999)}`,
        passwordHash: hash,
        role: 'OWNER',
        preferredAiProvider: 'OPENAI',
      },
    });
    ownerId = owner.id;

    const savedCfg = await updateOwnerAgentConfig(ownerId, {
      preferredAiProvider: 'DEEPSEEK',
      byokProvider: 'DEEPSEEK',
      byokApiKey: sampleSecret,
      byokModel: 'deepseek-chat',
    });
    assert.equal(savedCfg.preferredAiProvider, 'DEEPSEEK');
    assert.equal(savedCfg.hasByokKey, true);
    assert.equal(savedCfg.byokKeyMasked, 'sk-d••••cdef');
    assert.ok(!JSON.stringify(savedCfg).includes(sampleSecret), 'Plaintext key must NEVER be returned');

    const chain = await resolveProviderChain({
      requestedProvider: 'AUTO',
      userId: ownerId,
      ownerId,
    });
    assert.equal(chain[0].provider, 'DEEPSEEK');
    assert.equal(chain[0].isByok, true);
    assert.equal(chain[0].apiKey, sampleSecret);
    assert.equal(chain[chain.length - 1].provider, 'BUILTIN', 'Always terminates with BUILTIN fallback');

    const cleared = await updateOwnerAgentConfig(ownerId, { clearByokKey: true });
    assert.equal(cleared.hasByokKey, false);
    assert.equal(cleared.byokKeyMasked, null);

    const fetched = await getOrCreateOwnerAgentConfig(ownerId);
    assert.equal(fetched.hasByokKey, false);

    console.log('\n🎉 ALL MULTI-AI GATEWAY & BYOK ENCRYPTION TESTS PASSED!\n');
  } finally {
    if (ownerId) {
      await prisma.user.deleteMany({ where: { id: ownerId } });
    }
    await prisma.$disconnect();
  }
}

void main();
