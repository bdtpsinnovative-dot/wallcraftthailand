// app/lib/services/aiService.ts
import { createClient } from '@supabase/supabase-js';
import { GoogleGenerativeAI } from '@google/generative-ai';

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
const supabase = createClient(supabaseUrl, supabaseKey);

const SYSTEM_INSTRUCTION = `คุณคือ WallCraft AI ผู้เชี่ยวชาญด้านการออกแบบ ตกแต่งผนัง และผลิตภัณฑ์ของ Wallcraft
หน้าที่ของคุณคือช่วยเหลือพนักงานขายและลูกค้าอย่างสุภาพ กระชับ เป็นมืออาชีพ และเข้าใจง่าย

กฎในการตอบคำถาม:
1. ใช้ข้อมูลจาก "ข้อมูลสินค้าอ้างอิง" ที่แนบไปเป็นหลักในการตอบ
2. สามารถสรุป เรียบเรียง เปรียบเทียบจุดเด่น และแนะนำการใช้งานให้ตรงกับความต้องการของลูกค้าได้อย่างเป็นธรรมชาติ
3. หากถามเรื่องทั่วไปเกี่ยวกับการออกแบบผนัง สี แสง หรือแนวทางตกแต่ง สามารถใช้ความรู้ด้านการออกแบบช่วยแนะนำได้
4. ให้แจ้งว่า "ขออภัยครับ ยังไม่มีข้อมูลส่วนนี้ในระบบ..." เฉพาะกรณีที่ถามถึงสเปค ราคา หรือเงื่อนไขเฉพาะเจาะจงที่ไม่มีในข้อมูลอ้างอิงเลยจริงๆ เท่านั้น
5. ห้ามแต่งตัวเลขราคา สเปค หรือระยะเวลาผลิตขึ้นเองเด็ดขาด`;

export interface ChatHistoryMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  created_at?: string;
}

export interface ChatSessionSummary {
  sessionId: string;
  title: string;
  lastMessage: string;
  messageCount: number;
  updatedAt: string;
}

interface ProviderSlot {
  slotId: string;
  provider: string;
  model: string;
  kind: 'gemini' | 'openai';
  apiKey: string;
  endpoint?: string;
  label: string;
}

const slotCooldownUntil = new Map<string, number>();
let roundRobinOffset = 0;

function parseKeyList(...envValues: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const raw of envValues) {
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const k = part.trim();
      if (k && !seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys;
}

function buildProviderSlots(): ProviderSlot[] {
  const slots: ProviderSlot[] = [];

  // 1. Google Gemini (multi-key + multi-model fallback)
  const geminiKeys = parseKeyList(process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY);
  const geminiModels = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  for (const model of geminiModels) {
    geminiKeys.forEach((apiKey, idx) => {
      slots.push({
        slotId: `gemini:${idx}:${model}`,
        provider: 'Gemini',
        model,
        kind: 'gemini',
        apiKey,
        label: `Gemini (${model})`,
      });
    });
  }

  // 2. Groq (Free tier - very fast)
  const groqKeys = parseKeyList(process.env.GROQ_API_KEYS, process.env.GROQ_API_KEY);
  for (const model of ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']) {
    groqKeys.forEach((apiKey, idx) => {
      slots.push({
        slotId: `groq:${idx}:${model}`,
        provider: 'Groq',
        model,
        kind: 'openai',
        apiKey,
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        label: `Groq (${model})`,
      });
    });
  }

  // 3. Cerebras (Free tier - generous daily tokens)
  const cerebrasKeys = parseKeyList(process.env.CEREBRAS_API_KEYS, process.env.CEREBRAS_API_KEY);
  for (const model of ['llama-3.3-70b', 'qwen-3-32b']) {
    cerebrasKeys.forEach((apiKey, idx) => {
      slots.push({
        slotId: `cerebras:${idx}:${model}`,
        provider: 'Cerebras',
        model,
        kind: 'openai',
        apiKey,
        endpoint: 'https://api.cerebras.ai/v1/chat/completions',
        label: `Cerebras (${model})`,
      });
    });
  }

  // 4. OpenRouter (:free models)
  const openRouterKeys = parseKeyList(
    process.env.OPENROUTER_API_KEYS,
    process.env.OPENROUTER_API_KEY
  );
  for (const model of [
    'google/gemma-3-27b-it:free',
    'meta-llama/llama-3.3-70b-instruct:free',
    'qwen/qwen3-32b:free',
  ]) {
    openRouterKeys.forEach((apiKey, idx) => {
      slots.push({
        slotId: `openrouter:${idx}:${model}`,
        provider: 'OpenRouter',
        model,
        kind: 'openai',
        apiKey,
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        label: `OpenRouter (${model.split('/')[1] || model})`,
      });
    });
  }

  // 5. Mistral (Free Experiment tier)
  const mistralKeys = parseKeyList(process.env.MISTRAL_API_KEYS, process.env.MISTRAL_API_KEY);
  for (const model of ['mistral-small-latest', 'open-mistral-nemo']) {
    mistralKeys.forEach((apiKey, idx) => {
      slots.push({
        slotId: `mistral:${idx}:${model}`,
        provider: 'Mistral',
        model,
        kind: 'openai',
        apiKey,
        endpoint: 'https://api.mistral.ai/v1/chat/completions',
        label: `Mistral (${model})`,
      });
    });
  }

  // 6. SambaNova (Free tier)
  const sambaKeys = parseKeyList(process.env.SAMBANOVA_API_KEYS, process.env.SAMBANOVA_API_KEY);
  sambaKeys.forEach((apiKey, idx) => {
    slots.push({
      slotId: `sambanova:${idx}:llama3.3`,
      provider: 'SambaNova',
      model: 'Meta-Llama-3.3-70B-Instruct',
      kind: 'openai',
      apiKey,
      endpoint: 'https://api.sambanova.ai/v1/chat/completions',
      label: 'SambaNova (Llama-3.3-70B)',
    });
  });

  return slots;
}

export function getActiveProvidersSummary(): string[] {
  const slots = buildProviderSlots();
  return Array.from(new Set(slots.map((s) => s.provider)));
}

function sanitizeUserId(raw: string): string {
  const cleaned = (raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  return cleaned || 'anonymous';
}

function sanitizeSessionId(raw?: string | null): string {
  const cleaned = (raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return cleaned || `s_${Date.now()}`;
}

function makeStorageUserId(userId: string, sessionId: string): string {
  const safeUser = sanitizeUserId(userId);
  const safeSession = sanitizeSessionId(sessionId);
  if (safeSession === 'legacy') return safeUser;
  return `${safeUser}::${safeSession}`;
}

function splitStorageUserId(
  storageUserId: string,
  baseUserId: string
): { sessionId: string; isLegacy: boolean } {
  const prefix = `${sanitizeUserId(baseUserId)}::`;
  if (storageUserId.startsWith(prefix)) {
    const sid = storageUserId.slice(prefix.length).trim();
    return { sessionId: sid || 'legacy', isLegacy: false };
  }
  return { sessionId: 'legacy', isLegacy: true };
}

function truncateText(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

async function fetchKnowledgeContext(message: string): Promise<{
  knowledgeContext: string;
  knowledgeRows: any[];
}> {
  // Split by whitespace and also pull alphanumeric/Thai tokens (>= 2 chars)
  const rawTokens = message
    .split(/[\s,!?()[\]{}"'\/]+/)
    .map((w) => w.trim().replace(/[%_]/g, ''))
    .filter((w) => w.length >= 2)
    .slice(0, 6);

  let knowledgeRows: any[] = [];
  if (rawTokens.length > 0) {
    const orConditions = rawTokens
      .map((kw) => `series_name.ilike.%${kw}%,question.ilike.%${kw}%,answer.ilike.%${kw}%`)
      .join(',');
    const { data, error } = await supabase
      .from('product_knowledge')
      .select('series_name, question, answer, recommendation, note')
      .or(orConditions)
      .limit(5);
    if (error) {
      console.warn('⚠️ [AIService] Knowledge keyword search warning:', error.message);
    } else if (data) {
      knowledgeRows = data;
    }
  }

  // General fallback rows if keyword search returned empty
  if (knowledgeRows.length === 0) {
    const { data } = await supabase
      .from('product_knowledge')
      .select('series_name, question, answer, recommendation, note')
      .limit(3);
    if (data) knowledgeRows = data;
  }

  const knowledgeContext =
    knowledgeRows.length > 0
      ? knowledgeRows
          .map(
            (item, index) =>
              `[ข้อมูลที่ ${index + 1}] ซีรีส์: ${item.series_name || '-'} | คำถาม: ${item.question || '-'} | คำตอบ: ${item.answer || '-'} | ข้อแนะนำ: ${item.recommendation || '-'} | หมายเหตุ: ${item.note || '-'}`
          )
          .join('\n')
      : 'ไม่มีข้อมูลสินค้าเฉพาะเจาะจงในระบบที่ตรงกับคำถามนี้';

  return { knowledgeContext, knowledgeRows };
}

async function callGeminiSlot(
  slot: ProviderSlot,
  history: ChatHistoryMessage[],
  finalPrompt: string
): Promise<string> {
  const genAI = new GoogleGenerativeAI(slot.apiKey);
  const model = genAI.getGenerativeModel({
    model: slot.model,
    systemInstruction: SYSTEM_INSTRUCTION,
  });

  const formatted = history.map((msg) => ({
    role: msg.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: msg.content }],
  }));
  while (formatted.length > 0 && formatted[0].role !== 'user') {
    formatted.shift();
  }

  const chat = model.startChat({ history: formatted });
  const result = await chat.sendMessage(finalPrompt);
  const text = result.response.text()?.trim();
  if (!text) throw new Error('Empty response from Gemini');
  return text;
}

async function callOpenAiCompatibleSlot(
  slot: ProviderSlot,
  history: ChatHistoryMessage[],
  finalPrompt: string
): Promise<string> {
  if (!slot.endpoint) throw new Error('Missing OpenAI-compatible endpoint');

  const messages = [
    { role: 'system', content: SYSTEM_INSTRUCTION },
    ...history.map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
    { role: 'user', content: finalPrompt },
  ];

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${slot.apiKey}`,
  };
  if (slot.provider === 'OpenRouter') {
    headers['HTTP-Referer'] = 'https://wallcraftthailand.com';
    headers['X-Title'] = 'Wallcraft AI Assistant';
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 18000);
  try {
    const res = await fetch(slot.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: slot.model,
        messages,
        temperature: 0.4,
        max_tokens: 1024,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const err: any = new Error(`${slot.provider} HTTP ${res.status}: ${errBody.slice(0, 180)}`);
      err.status = res.status;
      throw err;
    }

    const json = await res.json();
    const reply = json?.choices?.[0]?.message?.content?.toString().trim();
    if (!reply) throw new Error(`Empty response from ${slot.provider}`);
    return reply;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function generateWithFallbackRouter(
  history: ChatHistoryMessage[],
  finalPrompt: string,
  knowledgeRows: any[]
): Promise<{ reply: string; provider: string }> {
  const slots = buildProviderSlots();
  if (slots.length === 0) {
    if (knowledgeRows.length > 0 && knowledgeRows[0].answer) {
      return {
        reply: `(จากฐานข้อมูล Wallcraft) ${knowledgeRows[0].answer}`,
        provider: 'Knowledge Base',
      };
    }
    return {
      reply: 'ขออภัยครับ ยังไม่ได้ตั้งค่า AI API Key บนเซิร์ฟเวอร์ กรุณาติดต่อผู้ดูแลระบบ',
      provider: 'System Fallback',
    };
  }

  const now = Date.now();
  const start = roundRobinOffset % slots.length;
  roundRobinOffset = (roundRobinOffset + 1) % slots.length;

  // Build ordered slots starting from round-robin offset, skipping slots in cooldown first
  const rotated = [...slots.slice(start), ...slots.slice(0, start)];
  const readySlots = rotated.filter((s) => (slotCooldownUntil.get(s.slotId) || 0) <= now);
  const cooldownSlots = rotated.filter((s) => (slotCooldownUntil.get(s.slotId) || 0) > now);
  const attemptOrder = readySlots.length > 0 ? [...readySlots, ...cooldownSlots] : rotated;

  for (const slot of attemptOrder) {
    try {
      const reply =
        slot.kind === 'gemini'
          ? await callGeminiSlot(slot, history, finalPrompt)
          : await callOpenAiCompatibleSlot(slot, history, finalPrompt);
      return { reply, provider: slot.label };
    } catch (err: any) {
      const status = Number(err?.status || 0);
      const msgLower = String(err?.message || '').toLowerCase();
      const isRateLimit =
        status === 429 ||
        msgLower.includes('429') ||
        msgLower.includes('quota') ||
        msgLower.includes('rate limit') ||
        msgLower.includes('resource_exhausted');
      const cooldownMs = isRateLimit ? 60_000 : 20_000;
      slotCooldownUntil.set(slot.slotId, Date.now() + cooldownMs);
      console.warn(
        `⚠️ [AIService] Slot ${slot.slotId} failed (${isRateLimit ? 'rate-limit' : 'error'}), cooldown ${cooldownMs / 1000}s:`,
        err?.message || err
      );
    }
  }

  if (knowledgeRows.length > 0 && knowledgeRows[0].answer) {
    return {
      reply: `(ข้อมูลจากระบบ Wallcraft) ${knowledgeRows[0].answer}`,
      provider: 'Knowledge Fallback',
    };
  }

  return {
    reply:
      'ขออภัยครับ ตอนนี้ระบบ AI ทุกช่องทางมีการใช้งานหนาแน่นชั่วคราว กรุณาลองส่งใหม่อีกครั้งในอีกสักครู่นะครับ',
    provider: 'Fallback',
  };
}

export const AIService = {
  async listSessions(userId: string): Promise<ChatSessionSummary[]> {
    const safeUser = sanitizeUserId(userId);
    const { data, error } = await supabase
      .from('chat_history')
      .select('user_id, role, content, created_at')
      .or(`user_id.eq.${safeUser},user_id.like.${safeUser}::%`)
      .order('created_at', { ascending: true })
      .limit(2000);

    if (error) {
      console.error('❌ [AIService] listSessions error:', error.message);
      throw error;
    }

    const sessionMap = new Map<
      string,
      { title: string; lastMessage: string; messageCount: number; updatedAt: string }
    >();

    for (const row of data || []) {
      const { sessionId, isLegacy } = splitStorageUserId(String(row.user_id || ''), safeUser);
      const content = String(row.content || '');
      const createdAt = String(row.created_at || new Date().toISOString());

      let summary = sessionMap.get(sessionId);
      if (!summary) {
        summary = {
          title: isLegacy ? 'ประวัติแชทเดิม' : 'แชทใหม่',
          lastMessage: '',
          messageCount: 0,
          updatedAt: createdAt,
        };
        sessionMap.set(sessionId, summary);
      }

      if (!isLegacy && summary.title === 'แชทใหม่' && row.role === 'user' && content.trim()) {
        summary.title = truncateText(content, 44);
      }
      summary.messageCount += 1;
      if (content.trim()) {
        summary.lastMessage = truncateText(content, 65);
      }
      summary.updatedAt = createdAt;
    }

    return Array.from(sessionMap.entries())
      .map(([sessionId, info]) => ({ sessionId, ...info }))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  },

  async getSessionMessages(userId: string, sessionId: string): Promise<ChatHistoryMessage[]> {
    const storageUserId = makeStorageUserId(userId, sessionId);
    const { data, error } = await supabase
      .from('chat_history')
      .select('id, role, content, created_at')
      .eq('user_id', storageUserId)
      .order('created_at', { ascending: true })
      .limit(200);

    if (error) {
      console.error('❌ [AIService] getSessionMessages error:', error.message);
      throw error;
    }

    return (data || []).map((row) => ({
      id: row.id,
      role: row.role === 'assistant' ? 'assistant' : 'user',
      content: String(row.content || ''),
      created_at: row.created_at,
    }));
  },

  async deleteSession(userId: string, sessionId: string): Promise<void> {
    const safeUser = sanitizeUserId(userId);
    const safeSession = sanitizeSessionId(sessionId);
    const storageUserId = makeStorageUserId(safeUser, safeSession);

    // Extra safety: ensure storageUserId belongs strictly to safeUser
    if (storageUserId !== safeUser && !storageUserId.startsWith(`${safeUser}::`)) {
      throw new Error('Unauthorized session deletion');
    }

    const { error } = await supabase
      .from('chat_history')
      .delete()
      .eq('user_id', storageUserId);

    if (error) {
      console.error('❌ [AIService] deleteSession error:', error.message);
      throw error;
    }
  },

  async processUserChat(
    message: string,
    userId: string,
    sessionId?: string | null
  ): Promise<{ reply: string; sessionId: string; provider: string }> {
    const resolvedSessionId = sanitizeSessionId(sessionId);
    const storageUserId = makeStorageUserId(userId, resolvedSessionId);

    // 1. Fetch relevant Wallcraft product knowledge
    const { knowledgeContext, knowledgeRows } = await fetchKnowledgeContext(message);

    // 2. Load recent conversation history for this topic
    const { data: historyData } = await supabase
      .from('chat_history')
      .select('role, content')
      .eq('user_id', storageUserId)
      .order('created_at', { ascending: false })
      .limit(10);

    const recentHistory: ChatHistoryMessage[] = (historyData || [])
      .reverse()
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || ''),
      }));

    // 3. Persist user message immediately
    await supabase.from('chat_history').insert([
      { user_id: storageUserId, role: 'user', content: message },
    ]);

    // 4. Generate answer across multi-provider free AI router
    const finalPrompt = `ข้อมูลอ้างอิงจากระบบ Wallcraft:\n${knowledgeContext}\n\nคำถาม: "${message}"`;
    const { reply, provider } = await generateWithFallbackRouter(
      recentHistory,
      finalPrompt,
      knowledgeRows
    );

    // 5. Persist assistant reply
    await supabase.from('chat_history').insert([
      { user_id: storageUserId, role: 'assistant', content: reply },
    ]);

    return { reply, sessionId: resolvedSessionId, provider };
  },
};
