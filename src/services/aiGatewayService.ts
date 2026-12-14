import crypto from 'crypto';
import type { AiProvider } from '@prisma/client';
import { prisma } from '../config/database';
import { config, serviceStatus } from '../config';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { logger } from '../utils/logger';

export interface UnifiedToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface UnifiedToolTurn {
  role: 'user' | 'assistant';
  content: string;
}

export type ToolExecutor = (name: string, args: Record<string, unknown>) => Promise<unknown>;

export interface MultiAiTextResult {
  text: string | null;
  providerUsed: AiProvider;
  modelUsed: string;
  usedByok?: boolean;
}

// ------------------------------------------------------------------
// AES-256-GCM encryption for optional Owner BYOK keys
// ------------------------------------------------------------------
const deriveAesKey = (): Buffer =>
  crypto.createHash('sha256').update(config.jwt.secret).digest();

export const encryptAiApiKey = (plainKey: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainKey.trim(), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
};

export const decryptAiApiKey = (stored: string): string | null => {
  try {
    const [ivHex, tagHex, dataHex] = stored.split(':');
    if (!ivHex || !tagHex || !dataHex) return null;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      deriveAesKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
};

export const maskEncryptedKey = (stored: string | null | undefined): string | null => {
  if (!stored) return null;
  const plain = decryptAiApiKey(stored);
  if (!plain || plain.length < 6) return '••••••';
  return `${plain.slice(0, 4)}••••${plain.slice(-4)}`;
};

// ------------------------------------------------------------------
// Provider Registry & Resolution
// ------------------------------------------------------------------
export const hasPlatformKeyForProvider = (provider: AiProvider): boolean => {
  switch (provider) {
    case 'GEMINI':
      return serviceStatus.gemini;
    case 'OPENAI':
      return serviceStatus.openai;
    case 'DEEPSEEK':
      return serviceStatus.deepseek;
    case 'CLAUDE':
      return serviceStatus.claude;
    case 'BUILTIN':
      return true;
    default:
      return false;
  }
};

export const getPublicAiProviders = async () => {
  await ensurePlatformDefaults();
  const rows = await prisma.aiProviderConfig.findMany({
    where: { isEnabled: true },
    orderBy: { sortOrder: 'asc' },
  });
  return rows.map((r) => ({
    provider: r.provider,
    displayName: r.displayName,
    modelName: r.modelName,
    description: r.description,
    isDefault: r.isDefault,
    available: hasPlatformKeyForProvider(r.provider),
  }));
};

interface ResolvedCandidate {
  provider: AiProvider;
  apiKey?: string;
  modelName: string;
  isByok: boolean;
}

const getDefaultModelFor = (provider: AiProvider): string => {
  switch (provider) {
    case 'GEMINI':
      return config.gemini.model;
    case 'OPENAI':
      return config.openai.model;
    case 'DEEPSEEK':
      return config.deepseek.model;
    case 'CLAUDE':
      return config.claude.model;
    default:
      return 'nyumbalink-bilingual-v2';
  }
};

const getPlatformKeyFor = (provider: AiProvider): string | undefined => {
  switch (provider) {
    case 'GEMINI':
      return config.gemini.apiKey;
    case 'OPENAI':
      return config.openai.apiKey;
    case 'DEEPSEEK':
      return config.deepseek.apiKey;
    case 'CLAUDE':
      return config.claude.apiKey;
    default:
      return undefined;
  }
};

export const resolveProviderChain = async (opts: {
  requestedProvider?: AiProvider | null;
  userId?: string | null;
  ownerId?: string | null;
}): Promise<ResolvedCandidate[]> => {
  await ensurePlatformDefaults();

  const [configs, user, ownerCfg] = await Promise.all([
    prisma.aiProviderConfig.findMany({ where: { isEnabled: true }, orderBy: { sortOrder: 'asc' } }),
    opts.userId
      ? prisma.user.findUnique({ where: { id: opts.userId }, select: { preferredAiProvider: true } })
      : null,
    opts.ownerId
      ? prisma.ownerAgentConfig.findUnique({
          where: { ownerId: opts.ownerId },
          select: {
            preferredAiProvider: true,
            byokProvider: true,
            byokApiKeyEncrypted: true,
            byokModel: true,
          },
        })
      : null,
  ]);

  const enabledMap = new Map(configs.map((c) => [c.provider, c]));
  const chain: ResolvedCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (
    provider: AiProvider,
    overrideKey?: string,
    overrideModel?: string,
    isByok = false
  ) => {
    if (provider === 'AUTO') return;
    if (provider === 'BUILTIN') {
      if (!seen.has('BUILTIN')) {
        seen.add('BUILTIN');
        chain.push({ provider: 'BUILTIN', modelName: 'nyumbalink-bilingual-v2', isByok: false });
      }
      return;
    }

    const cfg = enabledMap.get(provider);
    if (!cfg && !isByok) return;

    const apiKey = overrideKey ?? getPlatformKeyFor(provider);
    if (!apiKey) return;

    const keyTag = `${provider}:${isByok ? 'byok' : 'plat'}`;
    if (seen.has(keyTag)) return;
    seen.add(keyTag);

    chain.push({
      provider,
      apiKey,
      modelName: overrideModel || cfg?.modelName || getDefaultModelFor(provider),
      isByok,
    });
  };

  // Owner BYOK takes top priority if requestedProvider matches or AUTO is active
  if (ownerCfg?.byokProvider && ownerCfg.byokApiKeyEncrypted) {
    const plain = decryptAiApiKey(ownerCfg.byokApiKeyEncrypted);
    if (
      plain &&
      (!opts.requestedProvider ||
        opts.requestedProvider === 'AUTO' ||
        opts.requestedProvider === ownerCfg.byokProvider)
    ) {
      pushCandidate(ownerCfg.byokProvider, plain, ownerCfg.byokModel ?? undefined, true);
    }
  }

  // Preferred choice precedence: explicit request -> owner preference -> user preference -> admin default
  const preferredOrder: Array<AiProvider | null | undefined> = [
    opts.requestedProvider,
    ownerCfg?.preferredAiProvider,
    user?.preferredAiProvider,
    configs.find((c) => c.isDefault)?.provider,
    'GEMINI',
    'DEEPSEEK',
    'OPENAI',
    'CLAUDE',
  ];

  for (const p of preferredOrder) {
    if (p && p !== 'AUTO') {
      pushCandidate(p);
    }
  }

  // Always terminate safely with Built-in bilingual engine
  pushCandidate('BUILTIN');
  return chain;
};

// ------------------------------------------------------------------
// Single-Turn Text Generation (for Owner Co-Pilot & Rent Reminders)
// ------------------------------------------------------------------
const callGeminiSimple = async (
  apiKey: string,
  model: string,
  systemText: string,
  promptText: string,
  temperature: number
): Promise<string | null> => {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
        generationConfig: { temperature },
      }),
      signal: AbortSignal.timeout(12000),
    }
  );
  if (!res.ok) return null;
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return (
    json.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('\n')
      .trim() || null
  );
};

const callOpenAiCompatSimple = async (
  baseUrl: string,
  apiKey: string,
  model: string,
  systemText: string,
  promptText: string,
  temperature: number
): Promise<string | null> => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature,
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: promptText },
      ],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  return json.choices?.[0]?.message?.content?.trim() || null;
};

const callClaudeSimple = async (
  apiKey: string,
  model: string,
  systemText: string,
  promptText: string,
  temperature: number
): Promise<string | null> => {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 800,
      temperature,
      system: systemText,
      messages: [{ role: 'user', content: promptText }],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as {
    content?: Array<{ type: string; text?: string }>;
  };
  return (
    json.content
      ?.filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n')
      .trim() || null
  );
};

export const generateTextWithAi = async (params: {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  requestedProvider?: AiProvider | null;
  userId?: string | null;
  ownerId?: string | null;
}): Promise<MultiAiTextResult> => {
  const chain = await resolveProviderChain({
    requestedProvider: params.requestedProvider,
    userId: params.userId,
    ownerId: params.ownerId,
  });
  const temp = params.temperature ?? 0.2;

  for (const cand of chain) {
    if (cand.provider === 'BUILTIN') {
      return {
        text: null,
        providerUsed: 'BUILTIN',
        modelUsed: cand.modelName,
        usedByok: false,
      };
    }

    try {
      let out: string | null = null;
      if (cand.provider === 'GEMINI' && cand.apiKey) {
        out = await callGeminiSimple(cand.apiKey, cand.modelName, params.systemPrompt, params.userPrompt, temp);
      } else if (cand.provider === 'OPENAI' && cand.apiKey) {
        out = await callOpenAiCompatSimple(
          'https://api.openai.com/v1/chat/completions',
          cand.apiKey,
          cand.modelName,
          params.systemPrompt,
          params.userPrompt,
          temp
        );
      } else if (cand.provider === 'DEEPSEEK' && cand.apiKey) {
        out = await callOpenAiCompatSimple(
          'https://api.deepseek.com/chat/completions',
          cand.apiKey,
          cand.modelName,
          params.systemPrompt,
          params.userPrompt,
          temp
        );
      } else if (cand.provider === 'CLAUDE' && cand.apiKey) {
        out = await callClaudeSimple(cand.apiKey, cand.modelName, params.systemPrompt, params.userPrompt, temp);
      }

      if (out && out.trim().length > 0) {
        return {
          text: out.trim(),
          providerUsed: cand.provider,
          modelUsed: cand.modelName,
          usedByok: cand.isByok,
        };
      }
    } catch (err) {
      logger.warn(`AI provider ${cand.provider} failed, trying fallback:`, err);
    }
  }

  return {
    text: null,
    providerUsed: 'BUILTIN',
    modelUsed: 'nyumbalink-bilingual-v2',
    usedByok: false,
  };
};

// ------------------------------------------------------------------
// Multi-Turn Tool Calling Loop (for Ask Nyumba Booking & Ride Agent)
// ------------------------------------------------------------------

const toGeminiSchemaType = (schema: Record<string, unknown>): Record<string, unknown> => {
  const clone: Record<string, unknown> = { ...schema };
  if (typeof clone.type === 'string') {
    clone.type = clone.type.toUpperCase();
  }
  if (clone.properties && typeof clone.properties === 'object') {
    const mapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(clone.properties as Record<string, unknown>)) {
      mapped[k] = typeof v === 'object' && v !== null ? toGeminiSchemaType(v as Record<string, unknown>) : v;
    }
    clone.properties = mapped;
  }
  return clone;
};

const toJsonSchemaType = (schema: Record<string, unknown>): Record<string, unknown> => {
  const clone: Record<string, unknown> = { ...schema };
  if (typeof clone.type === 'string') {
    clone.type = clone.type.toLowerCase();
  }
  if (clone.properties && typeof clone.properties === 'object') {
    const mapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(clone.properties as Record<string, unknown>)) {
      mapped[k] = typeof v === 'object' && v !== null ? toJsonSchemaType(v as Record<string, unknown>) : v;
    }
    clone.properties = mapped;
  }
  return clone;
};

const runGeminiToolLoop = async (
  apiKey: string,
  model: string,
  systemText: string,
  history: UnifiedToolTurn[],
  userMessage: string,
  tools: UnifiedToolDeclaration[],
  executeTool: ToolExecutor
): Promise<string | null> => {
  const contents: Array<Record<string, unknown>> = [
    ...history.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    { role: 'user', parts: [{ text: userMessage }] },
  ];

  const geminiTools = [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: toGeminiSchemaType(t.parameters),
      })),
    },
  ];

  for (let step = 0; step < 6; step++) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents,
          tools: geminiTools,
          generationConfig: { temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const fnCall = parts.find((p) => p.functionCall)?.functionCall;

    if (!fnCall) {
      return parts.map((p) => p.text ?? '').join('\n').trim() || null;
    }

    const toolResult = await executeTool(fnCall.name, fnCall.args ?? {});
    contents.push({ role: 'model', parts });
    contents.push({
      role: 'user',
      parts: [{ functionResponse: { name: fnCall.name, response: toolResult } }],
    });
  }

  return null;
};

const runOpenAiCompatToolLoop = async (
  endpoint: string,
  apiKey: string,
  model: string,
  systemText: string,
  history: UnifiedToolTurn[],
  userMessage: string,
  tools: UnifiedToolDeclaration[],
  executeTool: ToolExecutor
): Promise<string | null> => {
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemText },
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: userMessage },
  ];

  const openAiTools = tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: toJsonSchemaType(t.parameters),
    },
  }));

  for (let step = 0; step < 6; step++) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        tools: openAiTools,
        tool_choice: 'auto',
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = json.choices?.[0]?.message;
    if (!msg) return null;

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return msg.content?.trim() || null;
    }

    messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });

    for (const tc of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}');
      } catch {
        args = {};
      }
      const toolResult = await executeTool(tc.function.name, args);
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  return null;
};

const runClaudeToolLoop = async (
  apiKey: string,
  model: string,
  systemText: string,
  history: UnifiedToolTurn[],
  userMessage: string,
  tools: UnifiedToolDeclaration[],
  executeTool: ToolExecutor
): Promise<string | null> => {
  const messages: Array<Record<string, unknown>> = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: userMessage },
  ];

  const claudeTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: toJsonSchemaType(t.parameters),
  }));

  for (let step = 0; step < 6; step++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        temperature: 0.2,
        system: systemText,
        tools: claudeTools,
        messages,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      content?: Array<{
        type: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
        text?: string;
      }>;
    };

    const blocks = json.content ?? [];
    const toolUses = blocks.filter((b) => b.type === 'tool_use');

    if (toolUses.length === 0) {
      return (
        blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
          .trim() || null
      );
    }

    messages.push({ role: 'assistant', content: blocks });

    const toolResults: Array<Record<string, unknown>> = [];
    for (const tu of toolUses) {
      const result = await executeTool(tu.name ?? '', tu.input ?? {});
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: JSON.stringify(result),
      });
    }
    messages.push({ role: 'user', content: toolResults });
  }

  return null;
};

export const runToolLoopWithAi = async (params: {
  requestedProvider?: AiProvider | null;
  userId?: string | null;
  systemPrompt: string;
  history: UnifiedToolTurn[];
  userMessage: string;
  tools: UnifiedToolDeclaration[];
  executeTool: ToolExecutor;
}): Promise<MultiAiTextResult> => {
  const chain = await resolveProviderChain({
    requestedProvider: params.requestedProvider,
    userId: params.userId,
  });

  for (const cand of chain) {
    if (cand.provider === 'BUILTIN') {
      return { text: null, providerUsed: 'BUILTIN', modelUsed: cand.modelName };
    }

    try {
      let reply: string | null = null;
      if (cand.provider === 'GEMINI' && cand.apiKey) {
        reply = await runGeminiToolLoop(
          cand.apiKey,
          cand.modelName,
          params.systemPrompt,
          params.history,
          params.userMessage,
          params.tools,
          params.executeTool
        );
      } else if (cand.provider === 'OPENAI' && cand.apiKey) {
        reply = await runOpenAiCompatToolLoop(
          'https://api.openai.com/v1/chat/completions',
          cand.apiKey,
          cand.modelName,
          params.systemPrompt,
          params.history,
          params.userMessage,
          params.tools,
          params.executeTool
        );
      } else if (cand.provider === 'DEEPSEEK' && cand.apiKey) {
        reply = await runOpenAiCompatToolLoop(
          'https://api.deepseek.com/chat/completions',
          cand.apiKey,
          cand.modelName,
          params.systemPrompt,
          params.history,
          params.userMessage,
          params.tools,
          params.executeTool
        );
      } else if (cand.provider === 'CLAUDE' && cand.apiKey) {
        reply = await runClaudeToolLoop(
          cand.apiKey,
          cand.modelName,
          params.systemPrompt,
          params.history,
          params.userMessage,
          params.tools,
          params.executeTool
        );
      }

      if (reply && reply.trim().length > 0) {
        return {
          text: reply.trim(),
          providerUsed: cand.provider,
          modelUsed: cand.modelName,
          usedByok: cand.isByok,
        };
      }
    } catch (err) {
      logger.warn(`Ask Nyumba AI provider ${cand.provider} failed, trying fallback:`, err);
    }
  }

  return { text: null, providerUsed: 'BUILTIN', modelUsed: 'nyumbalink-bilingual-v2' };
};
