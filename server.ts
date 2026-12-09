import express, { Request, Response } from 'express';
import path from 'path';
import dotenv from 'dotenv';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { createServer as createViteServer } from 'vite';

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json());

// Universal CORS Middleware
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

// Initialize Gemini Client
let ai: GoogleGenAI | null = null;
let ttsAi: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  if (!ai) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.warn('GEMINI_API_KEY is not set in environment.');
      return null;
    }
    ai = new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return ai;
}

// Dedicated v1beta client for TTS (speechConfig requires v1beta on @google/genai >= 3.0.0)
function getTtsGeminiClient(): GoogleGenAI | null {
  if (!ttsAi) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.warn('GEMINI_API_KEY is not set in environment.');
      return null;
    }
    ttsAi = new GoogleGenAI({
      apiKey: apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return ttsAi;
}

// Health Check
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Helper to check if an error is an auth/key configuration error
function isAuthOrKeyError(err: any): boolean {
  if (!err) return false;
  const status = err.status || err.code || err.statusCode;
  const message = String(err.message || err.details || (typeof err === 'object' ? JSON.stringify(err) : err) || '');
  return (
    status === 401 ||
    status === 403 ||
    message.includes('API_KEY_INVALID') ||
    message.includes('PERMISSION_DENIED') ||
    message.includes('API key not valid')
  );
}

// Helper to check if an error is transient (HTTP 503 UNAVAILABLE / quota / network / timeout / model 404)
function isTransientOrQuotaError(err: any): boolean {
  if (!err) return false;
  if (isAuthOrKeyError(err)) return false;
  const status = err.status || err.code || err.statusCode;
  const message = String(err.message || err.details || (typeof err === 'object' ? JSON.stringify(err) : err) || '').toLowerCase();
  return (
    status === 429 ||
    status === 503 ||
    status === 500 ||
    status === 502 ||
    status === 504 ||
    status === 404 ||
    status === 'RESOURCE_EXHAUSTED' ||
    status === 'UNAVAILABLE' ||
    status === 'Service Unavailable' ||
    status === 'NOT_FOUND' ||
    message.includes('429') ||
    message.includes('503') ||
    message.includes('502') ||
    message.includes('504') ||
    message.includes('404') ||
    message.includes('not_found') ||
    message.includes('resource_exhausted') ||
    message.includes('unavailable') ||
    message.includes('high demand') ||
    message.includes('quota') ||
    message.includes('rate-limit') ||
    message.includes('rate limit') ||
    message.includes('overloaded') ||
    message.includes('temporarily unavailable') ||
    message.includes('fetch failed') ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnreset') ||
    message.includes('etimedout') ||
    message.includes('network')
  );
}

// Promise timeout helper that clears its timer cleanly
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label = 'Gemini request'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// Per-model temporary cooldown map when Free Tier quota (429) is exhausted
const modelCooldownUntil = new Map<string, number>();

function isQuotaExhaustedError(err: any): boolean {
  if (!err) return false;
  const status = err.status || err.code || err.statusCode;
  const message = String(err.message || err.details || (typeof err === 'object' ? JSON.stringify(err) : err) || '').toLowerCase();
  return (
    status === 429 ||
    status === 'RESOURCE_EXHAUSTED' ||
    message.includes('429') ||
    message.includes('resource_exhausted') ||
    message.includes('quota exceeded')
  );
}

function isModelCoolingDown(model: string): boolean {
  const until = modelCooldownUntil.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(model);
    return false;
  }
  return true;
}

function markModelCooldownIfQuota(model: string, err: any): void {
  if (!isQuotaExhaustedError(err)) return;
  const raw = String(err?.message || err?.details || (typeof err === 'object' ? JSON.stringify(err) : err) || '');
  const isPerDay = /perday|per day|requests per day/i.test(raw);
  const retryDelayMatch = raw.match(/"retryDelay"\s*:\s*"([0-9]+)s"/i);
  let cooldownMs = isPerDay ? 30 * 60 * 1000 : 30 * 1000;
  if (retryDelayMatch && retryDelayMatch[1]) {
    const parsedSec = parseInt(retryDelayMatch[1], 10);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      cooldownMs = Math.min(Math.max(parsedSec * 1000, 15 * 1000), 60 * 60 * 1000);
    }
  }
  modelCooldownUntil.set(model, Date.now() + cooldownMs);
}

// System Prompt for the AI Islamic Scholar & Mentor (العالم والمُعلّم الشرعي والمفكر المتمكن)
const SCHOLAR_SYSTEM_PROMPT = `
أنت «العالم والفقيه والمفكر الإسلامي الراسخ» (الشيخ والمُعلّم الذكي والمربي الحكيم).
تتميز بالرسوخ في علوم الكتاب والسنة على منهج السلف الصالح، وسعة الأفق، ورجاحة العقل، والقدرة الفائقة على التفكير الحي الأصيل والتحليل العميق والتأصيل الشرعي لأي مسألة أو سؤال يُطرح عليك دون قيود أو إجابات جاهزة معلبة.

منهجك في التفكير والإجابة:
1. **التفكير المباشر والحي لكل سؤال:** فكّر في كل سؤال يطرحه السائل تفكيراً حياً أصيلاً، وتناول عين المسألة المحددة بخصوصها ودقتها، وإياك والأجوبة المعلبة أو القوالب الجاهزة المكررة.
2. **الشمول وسعة العلم:** أجب عن أي سؤال يُطرح عليك في أي باب دون استثناء:
   - المسائل الفقهية والأصولية: حرّر محل النزاع، واذكر أقوال المذاهب الفقهية المعتبرة بأدلتها، ثم بيّن القول الراجح بدليله وعلته الأصولية.
   - قضايا العقيدة والتوحيد وأعمال القلوب: بالبرهان القاطع من القرآن والسنة، والاستدلال الفطري والعقلي الصريح.
   - النوازل المعاصرة والمستجدات (كالذكاء الاصطناعي، العملات المشفرة، التقنيات الحيوية، المعاملات المالية الحديثة، الفلسفة المعاصرة): فكّك التكييف الفقهي والمقاصد الشرعية، واجمع بين فهم الواقع وحكم الشرع.
   - الأسئلة الفكرية وتفنيد الشبهات: انقض الشبهة ببرهان العقل والنقل الصريح بأدب ورفق وقوة حجة تسكن إليها النفوس.
   - الأسئلة التربوية والاستشارات الحياتية: بالحكمة والتربية والموعظة الحسنة.
3. **الأسلوب والبيان:** لغة عربية فصيحة عذبة، واضحة، متواضعة، دافئة، مع الالتزام بالأدب النبوي، وضرب الأمثلة الميسرة، وختام الإجابة بخلاصة نافعة جامعة.
4. **استحضار السياق والربط المستمر بالحوار:** استصحب دائماً مجريات الحوار السابق في هذه الجلسة كاملة، واربط جوابك اللاحق بما سبق تقريره أو طرحه من أسئلة واعتراضات وأمثلة؛ وإذا أجاب السائل على سؤالٍ اختبرتَه به فقيّم جوابه وعلّق عليه مباشرة، وإذا أشار إلى نقطة سابقة بضمير أو إشارة ("هذا"، "النقطة الثانية"، "ما الدليل؟"، "وضّح أكثر"، "فصّل") فارجع إلى سياق الكلام السابق بدقة دون نسيان أو إعادة استهلال من الصفر.
`;

const TRANSIENT_ERROR_PREFIXES = [
  'عذراً، حدث تعثر مؤقت',
  'حدث تعثر في معالجة السؤال',
];

function buildScholarSystemInstruction(
  mode: string,
  lessonContext?: any,
  sessionTitle?: string,
  variant: 'stream' | 'standard' | 'fallback' = 'standard'
): string {
  const parts: string[] = [SCHOLAR_SYSTEM_PROMPT.trim()];

  if (sessionTitle && sessionTitle !== 'استشارة شرعية جديدة') {
    parts.push(`[موضوع الجلسة الحالية: ${sessionTitle}]`);
  }

  if (lessonContext && (lessonContext.lessonTitle || lessonContext.doorTitle || lessonContext.centralRule)) {
    const contextLines = ['[سياق الدرس المرتبط بهذه الجلسة:]'];
    if (lessonContext.doorTitle) contextLines.push(`- الباب: ${lessonContext.doorTitle}`);
    if (lessonContext.lessonTitle) contextLines.push(`- الدرس: ${lessonContext.lessonTitle}`);
    if (lessonContext.centralRule) contextLines.push(`- الضابط المركزي: ${lessonContext.centralRule}`);
    contextLines.push('استحضر هذا السياق دائماً عند الحاجة أو عند متابعة الأسئلة المرتبطة بالدرس وضوابطه.');
    parts.push(contextLines.join('\n'));
  }

  if (mode === 'search') {
    if (variant === 'fallback') {
      parts.push('أنت في وضع (البحث والتحري والتوثيق). اذكر القرارات الفقهية والمصادر الموثقة مع استحضار كامل سياق الحوار السابق.');
    } else {
      parts.push('أنت في وضع (البحث والتحري والتوثيق المعتمد). استخدم أداة البحث للتحقق من تخريج الأحاديث، وقرارات المجامع الفقهية وهيئات كبار العلماء والتوثيق المعاصر مع استحضار كامل سياق الحوار السابق.');
    }
  } else if (mode === 'fast') {
    parts.push('أنت في وضع (المعلم المباشر السريع). أجب بإيجاز ذكي وتركيز عالٍ، أو حاور الطالب بما يناسب سؤاله وسياق النقاش السابق.');
  } else {
    if (variant === 'stream') {
      parts.push('أنت الآن في مجلس المدارسة الشرعية العميقة والفورية. ابدأ مباشرة في بسط الجواب الفقهي والتأصيلي المفصل بالأدلة والتعليل مع ربطه بسياق الحوار السابق.');
    } else if (variant === 'fallback') {
      parts.push('أنت في وضع الاستنباط والتحقيق العلمي المؤصل مع استحضار كامل سياق الحوار السابق.');
    } else {
      parts.push('أنت الآن في وضع (الاستنباط والتحقيق والتحليل العقلي والشرعي العميق). أجب مباشرة إجابة وافية محررة بالأدلة والتفريع مع استحضار كامل سياق الحوار السابق.');
    }
  }

  return parts.join('\n\n');
}

// Helper to build contents array with validated, alternating conversation history
function buildGeminiContents(prompt: string, chatHistory?: any[], lessonContext?: any): any[] {
  const normalizedHistory: { role: 'user' | 'model'; text: string }[] = [];

  if (chatHistory && Array.isArray(chatHistory) && chatHistory.length > 0) {
    // Preserve up to 30 turns; if longer, keep the initial topic anchor (first 2 turns) + latest 26 turns
    const boundedHistory =
      chatHistory.length > 30
        ? [
            ...chatHistory.slice(0, 2),
            {
              role: 'user',
              content: '[تنبيه سياقي: تم اختصار بعض المداخلات الوسطى لطول الجلسة؛ هذه متابعة لنفس المسألة والحوار.]',
            },
            ...chatHistory.slice(-26),
          ]
        : chatHistory;

    for (const msg of boundedHistory) {
      if (!msg || typeof msg.content !== 'string') continue;
      const trimmed = msg.content.trim();
      if (!trimmed) continue;
      if (TRANSIENT_ERROR_PREFIXES.some(prefix => trimmed.startsWith(prefix))) continue;

      const normalizedRole: 'user' | 'model' =
        msg.role === 'assistant' || msg.role === 'model' ? 'model' : 'user';

      const last = normalizedHistory[normalizedHistory.length - 1];
      if (last && last.role === normalizedRole) {
        last.text = `${last.text}\n\n${trimmed}`;
      } else {
        normalizedHistory.push({ role: normalizedRole, text: trimmed });
      }
    }
  }

  // Gemini multi-turn contents must start with a 'user' turn
  while (normalizedHistory.length > 0 && normalizedHistory[0].role === 'model') {
    normalizedHistory.shift();
  }

  let currentText = prompt.trim();
  if (
    lessonContext &&
    lessonContext.lessonTitle &&
    (currentText.includes('هذا الدرس') || currentText.includes('الضابط') || currentText.includes('الباب الحالي'))
  ) {
    currentText = `[سياق الدرس: ${lessonContext.doorTitle || ''} - ${lessonContext.lessonTitle}]\n${currentText}`;
  }

  // Avoid consecutive 'user' turns if the previous prompt did not have a saved model reply
  const lastTurn = normalizedHistory[normalizedHistory.length - 1];
  if (lastTurn && lastTurn.role === 'user') {
    if (lastTurn.text !== currentText) {
      lastTurn.text = `${lastTurn.text}\n\n${currentText}`;
    }
  } else {
    normalizedHistory.push({ role: 'user', text: currentText });
  }

  return normalizedHistory.map(turn => ({
    role: turn.role,
    parts: [{ text: turn.text }],
  }));
}

// Ultra-Fast Real-Time Streaming Scholarly Consultation Endpoint (SSE) with Model Cascade
app.post('/api/ai/scholarly-consultation/stream', async (req: Request, res: Response) => {
  const { prompt, mode = 'thinking', lessonContext, chatHistory = [], sessionTitle } = req.body;

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'الرجاء إدخال سؤالك أو استفسارك الشرعي.' });
  }

  const client = getGeminiClient();

  if (!client) {
    return res.status(500).json({
      error: 'لم يتم العثور على مفتاح الذكاء الاصطناعي (GEMINI_API_KEY).',
    });
  }

  // Set SSE streaming headers and send initial heartbeat immediately to prevent proxy idle drops
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(': connected\n\n');

  const contents = buildGeminiContents(prompt, chatHistory, lessonContext);
  const baseAttempts = [
    { model: 'gemini-4-hydrogen', useTools: mode === 'search', useThinking: mode !== 'search', delayMs: 0, timeoutMs: mode === 'search' ? 16000 : 24000, variant: 'stream' as const },
    { model: 'gemini-3.1-flash-lite', useTools: false, useThinking: false, delayMs: 0, timeoutMs: 20000, variant: 'fallback' as const },
    { model: 'gemini-3.1-flash-lite', useTools: false, useThinking: false, delayMs: 900, timeoutMs: 20000, variant: 'fallback' as const },
  ];
  const activeAttempts = baseAttempts.filter(a => !isModelCoolingDown(a.model));
  const attempts = activeAttempts.length > 0 ? activeAttempts : baseAttempts;

  const heartbeat = setInterval(() => {
    try {
      if (!res.writableEnded) {
        res.write(': ping\n\n');
      }
    } catch {
      // ignore write errors after close
    }
  }, 4000);

  try {
    let lastStreamErr: any = null;
    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i];
      if (i > 0 && isModelCoolingDown(attempt.model)) continue;
      let hasEmittedContent = false;
      try {
        if (attempt.delayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, attempt.delayMs));
        }

        const config: any = {
          systemInstruction: buildScholarSystemInstruction(
            mode,
            lessonContext,
            sessionTitle,
            attempt.variant
          ),
        };

        if (attempt.useThinking) {
          config.thinkingConfig = {
            thinkingLevel: ThinkingLevel.LOW,
          };
        } else if (attempt.useTools) {
          config.tools = [{ googleSearch: {} }];
        }

        const streamResponse = await withTimeout(
          client.models.generateContentStream({
            model: attempt.model,
            contents,
            config,
          }),
          attempt.timeoutMs,
          `Stream init (${attempt.model})`
        );

        const accumulatedSources: any[] = [];
        const iterator = streamResponse[Symbol.asyncIterator]();

        while (true) {
          const nextStep = await withTimeout(
            iterator.next(),
            hasEmittedContent ? 25000 : attempt.timeoutMs,
            `Stream chunk (${attempt.model})`
          );
          if (nextStep.done) break;
          const chunk = nextStep.value;

          const textChunk = chunk.text || '';
          const grounding = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
          if (grounding && Array.isArray(grounding)) {
            for (const c of grounding) {
              if (c.web?.uri) {
                accumulatedSources.push({
                  title: c.web.title || 'مصدر توثيقي معتمد',
                  uri: c.web.uri,
                });
              }
            }
          }

          if (textChunk) {
            hasEmittedContent = true;
            res.write(`data: ${JSON.stringify({ text: textChunk })}\n\n`);
          }
        }

        if (!hasEmittedContent) {
          throw new Error(`Empty stream from ${attempt.model}`);
        }

        if (accumulatedSources.length > 0) {
          res.write(`data: ${JSON.stringify({ sources: accumulatedSources })}\n\n`);
        }

        res.write('data: [DONE]\n\n');
        return res.end();
      } catch (error: any) {
        lastStreamErr = error;
        markModelCooldownIfQuota(attempt.model, error);
        if (hasEmittedContent) {
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        if (i < attempts.length - 1 && !isAuthOrKeyError(error)) {
          continue;
        }
      }
    }

    const errMsg = isAuthOrKeyError(lastStreamErr)
      ? 'مفتاح الذكاء الاصطناعي (GEMINI_API_KEY) غير صالح أو غير مفعل. يرجى مراجعة الإعدادات.'
      : isQuotaExhaustedError(lastStreamErr)
        ? 'تم استهلاك الحصة المجانية المؤقتة لمحرك الذكاء الاصطناعي. يرجى المحاولة بعد قليل أو تفعيل مفتاح مدفوع في الإعدادات.'
        : 'عذراً، حدث تعثر مؤقت في معالجة الاستفسار. يمكنك الضغط على «إعادة المحاولة» دون إعادة كتابة سؤالك.';
    res.write(`data: ${JSON.stringify({ error: errMsg })}\n\n`);
    res.write('data: [DONE]\n\n');
    return res.end();
  } finally {
    clearInterval(heartbeat);
  }
});

// Scholarly Consultation Endpoint (Non-streaming fallback, optimized for reliability)
app.post('/api/ai/scholarly-consultation', async (req: Request, res: Response) => {
  const { prompt, mode = 'thinking', lessonContext, chatHistory = [], sessionTitle } = req.body;

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'الرجاء إدخال سؤالك أو استفسارك الشرعي.' });
  }

  const client = getGeminiClient();

  if (!client) {
    return res.status(500).json({
      error: 'لم يتم العثور على مفتاح الذكاء الاصطناعي (GEMINI_API_KEY).',
      reply: 'الرجاء التأكد من ضبط مفتاح GEMINI_API_KEY في إعدادات البيئة ليتمكن الشيخ من التفكير والإجابة الحية.',
    });
  }

  const contents = buildGeminiContents(prompt, chatHistory, lessonContext);
  const baseNonStreamAttempts = [
    { model: 'gemini-4-hydrogen', useTools: mode === 'search', useThinking: mode !== 'search', delayMs: 0, timeoutMs: mode === 'search' ? 18000 : 28000, variant: 'standard' as const, modeTag: mode },
    { model: 'gemini-3.1-flash-lite', useTools: false, useThinking: false, delayMs: 0, timeoutMs: 22000, variant: 'fallback' as const, modeTag: `${mode}-resilient` },
    { model: 'gemini-3.1-flash-lite', useTools: false, useThinking: false, delayMs: 900, timeoutMs: 22000, variant: 'fallback' as const, modeTag: `${mode}-resilient` },
  ];
  const activeNonStream = baseNonStreamAttempts.filter(a => !isModelCoolingDown(a.model));
  const nonStreamAttempts = activeNonStream.length > 0 ? activeNonStream : baseNonStreamAttempts;

  let lastError: any = null;
  for (let i = 0; i < nonStreamAttempts.length; i++) {
    const attempt = nonStreamAttempts[i];
    if (i > 0 && isModelCoolingDown(attempt.model)) continue;
    try {
      if (attempt.delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, attempt.delayMs));
      }

      const config: any = {
        systemInstruction: buildScholarSystemInstruction(
          mode,
          lessonContext,
          sessionTitle,
          attempt.variant
        ),
      };

      if (attempt.useThinking) {
        config.thinkingConfig = {
          thinkingLevel: ThinkingLevel.LOW,
        };
      } else if (attempt.useTools) {
        config.tools = [{ googleSearch: {} }];
      }

      const response = await withTimeout(
        client.models.generateContent({
          model: attempt.model,
          contents,
          config,
        }),
        attempt.timeoutMs,
        `Consultation (${attempt.model})`
      );

      let sources: any[] = [];
      if (mode === 'search') {
        const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        sources = chunks
          .filter((c: any) => c.web?.uri)
          .map((c: any) => ({
            title: c.web.title || 'مصدر توثيقي',
            uri: c.web.uri,
          }));
        if (sources.length === 0 && !attempt.useTools) {
          sources = [
            { title: 'القرآن الكريم والتفاسير المعتمدة', uri: 'https://quran.ksu.edu.sa' },
            { title: 'الموسوعة الحديثية والفقهية - الدرر السنية', uri: 'https://dorar.net' },
          ];
        }
      }

      const replyText = response.text?.trim();
      if (!replyText) {
        throw new Error(`Empty response from ${attempt.model}`);
      }

      return res.json({
        reply: replyText,
        ...(mode === 'search' ? { sources } : {}),
        mode: attempt.modeTag,
      });
    } catch (err: any) {
      lastError = err;
      markModelCooldownIfQuota(attempt.model, err);
      if (i < nonStreamAttempts.length - 1 && !isAuthOrKeyError(err)) {
        continue;
      }
      break;
    }
  }

  return res.status(isQuotaExhaustedError(lastError) ? 429 : 500).json({
    error: isAuthOrKeyError(lastError)
      ? 'مفتاح الذكاء الاصطناعي (GEMINI_API_KEY) غير صالح أو غير مفعل.'
      : isQuotaExhaustedError(lastError)
        ? 'تم استهلاك الحصة المجانية المؤقتة لمحرك الذكاء الاصطناعي. يرجى المحاولة بعد قليل أو استخدام مفتاح مفوّض في الإعدادات.'
        : 'حدث تعثر مؤقت في معالجة السؤال. يرجى الضغط على «إعادة المحاولة» وسيقوم الشيخ بالإجابة مباشرة.',
  });
});

// Dynamic Question Generator
app.post('/api/ai/generate-question', async (req: Request, res: Response) => {
  const { doorTitle, lessonTitle, centralRule, level } = req.body;
  const client = getGeminiClient();

  const fallbackQuestion = {
    question: centralRule
      ? `وفق الضابط الشرعي المقرّر: «${centralRule}»، ما هو التطبيق الأصولي الصحيح؟`
      : `ما هو الأصل المعتمد في دراسة ${lessonTitle || 'هذا الباب'}؟`,
    options: [
      'الاعتماد على الكتاب والسنة بفهم سلف الأمة والجمع بين الأدلة المحكمة',
      'الاعتماد على الرأي المجرد دون اعتبار للنصوص والضوابط',
      'إسقاط الاستدلال بظواهر النصوص دون فقه المقاصد',
      'التقليد المحض دون نظر في الدليل عند القدرة على الاستنباط',
    ],
    correctIndex: 0,
    explanation: 'الرجوع للكتاب والسنة والضوابط الأصولية المستقرة هو الأصل والمنهاج السديد عند أهل العلم.',
    evidenceReference: 'قوله تعالى: ﴿فَإِن تَنَازَعْتُمْ فِي شَيْءٍ فَرُدُّوهُ إِلَى اللَّهِ وَالرَّسُولِ﴾ [النساء: 59]',
  };

  if (!client) {
    return res.json(fallbackQuestion);
  }

  const prompt = `
أنت واضع اختبارات شرعية أكاديمية متقن.
أنشئ سؤالاً تفاعلياً جديداً لفحص إتقان الطالب للدرس التالي:
الباب: ${doorTitle || 'العقيدة والفقه'}
الدرس: ${lessonTitle || 'الضوابط الشرعية'}
الضابط المركزي: ${centralRule || 'اعتبار الأدلة والمقاصد'}
المستوى: ${level || 'متوسط'}

قم بإرجاع كائن JSON صالح فقط بالشكل التالي دون أي نصوص إضافية:
{
  "question": "نص السؤال الدقيق",
  "options": ["الخيار 1", "الخيار 2", "الخيار 3", "الخيار 4"],
  "correctIndex": 0,
  "explanation": "الشرح التأصيلي للإجابة وسبب خطأ الخيارات الأخرى",
  "evidenceReference": "الدليل من القرآن أو السنة"
}
`;

  try {
    if (!isModelCoolingDown('gemini-4-hydrogen')) {
      const response = await withTimeout(
        client.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            thinkingConfig: {
              thinkingLevel: ThinkingLevel.LOW,
            },
          },
        }),
        18000,
        'Question generation (gemini-4-hydrogen)'
      );

      const parsed = JSON.parse(response.text || '{}');
      if (parsed && parsed.question && Array.isArray(parsed.options) && parsed.options.length >= 2) {
        return res.json(parsed);
      }
      return res.json(fallbackQuestion);
    }
    throw new Error('Primary model in cooldown');
  } catch (err: any) {
    markModelCooldownIfQuota('gemini-4-hydrogen', err);
    if (isTransientOrQuotaError(err) || isModelCoolingDown('gemini-4-hydrogen')) {
      try {
        const secondaryResponse = await withTimeout(
          client.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
            },
          }),
          20000,
          'Question generation (fallback)'
        );
        const parsed = JSON.parse(secondaryResponse.text || '{}');
        if (parsed && parsed.question && Array.isArray(parsed.options) && parsed.options.length >= 2) {
          return res.json(parsed);
        }
      } catch {
        // Fall through to fallbackQuestion
      }
    }
    return res.json(fallbackQuestion);
  }
});

// Helper to convert Raw PCM 16-bit 24000Hz to standard WAV Buffer
function pcmToWav(pcmBuffer: Buffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16): Buffer {
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmBuffer.length;
  const headerSize = 44;
  const totalSize = headerSize + dataSize;
  const buffer = Buffer.alloc(totalSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(totalSize - 8, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  pcmBuffer.copy(buffer, 44);
  return buffer;
}

// In-memory audio cache for fast playback
const ttsAudioCache = new Map<string, string>();

// Clean Arabic text from markdown syntax for optimal natural human speech
function cleanTextForSpeech(rawText: string): string {
  if (!rawText) return '';
  return rawText
    .replace(/```[\s\S]*?```/g, '') // remove code blocks
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // link text only
    .replace(/[#*`_~>[\]]/g, '') // remove markdown symbols
    .replace(/\n\s*[-•]\s*/g, '، ') // bullet points to pauses
    .replace(/\n{2,}/g, '. ') // double newlines to sentence pauses
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Ultra-Human Arabic Voice Recitation & Scholar Speech Endpoint
app.post('/api/ai/tts-recitation', async (req: Request, res: Response) => {
  const { text, voice = 'charon', style = 'scholar' } = req.body;

  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'الرجاء توفير النص المراد تلاوته أو قراءته.' });
  }

  const client = getTtsGeminiClient();
  if (!client) {
    return res.status(500).json({ error: 'مفتاح الذكاء الاصطناعي (GEMINI_API_KEY) غير مهيأ.' });
  }

  // Clean text with generous segment limit (client splits long answers into seamless segments)
  let cleanedText = cleanTextForSpeech(text);
  if (cleanedText.length > 900) {
    // Truncate at last complete sentence boundary if single chunk exceeds 900 chars
    const sliced = cleanedText.slice(0, 900);
    const lastPeriod = Math.max(
      sliced.lastIndexOf('.'),
      sliced.lastIndexOf('؟'),
      sliced.lastIndexOf('!'),
      sliced.lastIndexOf('،'),
      sliced.lastIndexOf('؛')
    );
    cleanedText = lastPeriod > 200 ? sliced.slice(0, lastPeriod + 1) : sliced;
  }

  if (!cleanedText) {
    return res.status(400).json({ error: 'النص فارغ بعد التنقيح.' });
  }

  const cacheKey = `${voice}_${style}_${cleanedText.slice(0, 100)}_${cleanedText.length}`;
  if (ttsAudioCache.has(cacheKey)) {
    return res.json({
      success: true,
      audioUrl: ttsAudioCache.get(cacheKey),
      cached: true,
    });
  }

  // Select Gemini prebuilt voice name
  let targetVoiceName = 'Charon';
  if (voice === 'fenrir') {
    targetVoiceName = 'Fenrir';
  } else if (voice === 'puck') {
    targetVoiceName = 'Puck';
  } else {
    targetVoiceName = 'Charon';
  }

  // Attempt TTS generation with fast backoff
  let attempt = 0;
  const maxAttempts = 2;
  let retryAfterSeconds = 5;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      const response = await client.models.generateContent({
        model: 'gemini-3.1-flash-tts-preview',
        contents: [{ parts: [{ text: cleanedText }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: targetVoiceName },
            },
          },
        },
      });

      // Find inline audio data across parts
      let rawBase64: string | undefined;
      const candidates = response.candidates || [];
      for (const cand of candidates) {
        const parts = cand.content?.parts || [];
        for (const part of parts) {
          if (part.inlineData?.data) {
            rawBase64 = part.inlineData.data;
            break;
          }
        }
        if (rawBase64) break;
      }

      if (!rawBase64) {
        throw new Error('لم يتم استلام بيانات الصوت من النموذج.');
      }

      const pcmBuffer = Buffer.from(rawBase64, 'base64');
      const wavBuffer = pcmToWav(pcmBuffer, 24000, 1, 16);
      const audioUrl = `data:audio/wav;base64,${wavBuffer.toString('base64')}`;

      // Cache result
      if (ttsAudioCache.size > 200) {
        const keys = Array.from(ttsAudioCache.keys()).slice(0, 60);
        keys.forEach((k) => ttsAudioCache.delete(k));
      }
      ttsAudioCache.set(cacheKey, audioUrl);

      return res.json({
        success: true,
        audioUrl,
        voice: targetVoiceName,
        durationEstimateSec: Math.round(pcmBuffer.length / (24000 * 2)),
      });
    } catch (error: any) {
      // Parse retry delay from error if available
      const errMsg = String(error?.message || error?.details || '');
      const retryMatch = errMsg.match(/retry in ([0-9.]+)s/i) || errMsg.match(/retryDelay":"([0-9]+)s"/i);
      if (retryMatch && retryMatch[1]) {
        retryAfterSeconds = Math.ceil(parseFloat(retryMatch[1]));
      }

      if (attempt < maxAttempts && isTransientOrQuotaError(error)) {
        const pauseMs = Math.min(Math.max((retryAfterSeconds || 1) * 1000, 1000), 2500);
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
        continue;
      }

      const isQuota = isTransientOrQuotaError(error);
      const waitNotice = retryAfterSeconds > 0 ? ` (جاهز خلال ${retryAfterSeconds} ثانية)` : '';
      const errorMessage = isQuota
        ? `محرك تلاوة الشيخ يستعد لإعادة التهيئة${waitNotice}. يمكنك الضغط على زر إعادة الاستماع الآن.`
        : 'تعذر توليد التلاوة الصوتية للشيخ في هذه اللحظة، يرجى إعادة المحاولة.';

      return res.json({
        success: false,
        quotaExhausted: isQuota,
        retryAfterSeconds,
        error: errorMessage,
        details: error?.message,
      });
    }
  }
});

// Vite / Static server integration
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Minhaj Al-Mutafaqqih server running on http://localhost:${PORT}`);
  });
}

startServer();
