import { GoogleGenAI } from '@google/genai';

// Helper to set universal CORS headers on responses to prevent any cross-origin blocks
export function setCorsHeaders(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );
}

// Initialize Gemini Client securely via process.env.GEMINI_API_KEY
let aiClient: GoogleGenAI | null = null;
let ttsAiClient: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn('GEMINI_API_KEY is not defined in process.env');
    return null;
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

// Dedicated v1beta client for TTS (speechConfig/speechMetadata require v1beta on @google/genai >= 3.0.0)
export function getTtsGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn('GEMINI_API_KEY is not defined in process.env');
    return null;
  }
  if (!ttsAiClient) {
    ttsAiClient = new GoogleGenAI({
      apiKey: apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return ttsAiClient;
}

// System Prompt for the AI Islamic Scholar & Mentor
export const SCHOLAR_SYSTEM_PROMPT = `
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

// Helper to check if an error is an auth/key configuration error (should not be masked or retried blindly)
export function isAuthOrKeyError(err: any): boolean {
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
export function isTransientOrQuotaError(err: any): boolean {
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
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label = 'Gemini request'): Promise<T> {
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

// Per-model temporary cooldown map when Free Tier daily/minute quota (429) is exhausted
const modelCooldownUntil = new Map<string, number>();

export function isQuotaExhaustedError(err: any): boolean {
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

export function isModelCoolingDown(model: string): boolean {
  const until = modelCooldownUntil.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(model);
    return false;
  }
  return true;
}

export function markModelCooldownIfQuota(model: string, err: any): void {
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

const TRANSIENT_ERROR_PREFIXES = [
  'عذراً، حدث تعثر مؤقت',
  'حدث تعثر في معالجة السؤال',
];

// Build full system instruction including session topic and active lesson context
export function buildScholarSystemInstruction(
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

// Build contents array with validated, alternating conversation history
export function buildGeminiContents(prompt: string, chatHistory?: any[], lessonContext?: any): any[] {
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

// Convert Raw PCM 16-bit 24000Hz to standard WAV Buffer
export function pcmToWav(pcmBuffer: Buffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16): Buffer {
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
  buffer.writeUInt16LE(1, 20); // PCM format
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

// Clean Arabic text from markdown syntax for optimal speech synthesis
export function cleanTextForSpeech(rawText: string): string {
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
