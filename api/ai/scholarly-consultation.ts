import { ThinkingLevel } from '@google/genai';
import {
  setCorsHeaders,
  getGeminiClient,
  buildScholarSystemInstruction,
  buildGeminiContents,
  isAuthOrKeyError,
  isQuotaExhaustedError,
  isModelCoolingDown,
  markModelCooldownIfQuota,
  withTimeout,
} from '../geminiHelper.js';

export default async function handler(req: any, res: any) {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const { prompt, mode = 'thinking', lessonContext, chatHistory = [], sessionTitle, stream = false } = body;

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'الرجاء إدخال سؤالك أو استفسارك الشرعي.' });
  }

  const client = getGeminiClient();
  if (!client) {
    return res.status(500).json({
      error: 'لم يتم العثور على مفتاح الذكاء الاصطناعي (GEMINI_API_KEY) في متغيرات البيئة.',
      reply: 'الرجاء التأكد من إضافة GEMINI_API_KEY في إعدادات البيئة (Vercel Environment Variables).',
    });
  }

  const contents = buildGeminiContents(prompt, chatHistory, lessonContext);
  const isStreamRequest = stream === true || req.url?.includes('/stream') || req.query?.stream === 'true';

  const baseAttempts = [
    { model: 'gemini-4-hydrogen', useTools: mode === 'search', useThinking: mode !== 'search', delayMs: 0, timeoutMs: mode === 'search' ? 16000 : 24000, variant: 'stream' as const, modeTag: mode },
    { model: 'gemini-3.1-flash-lite', useTools: false, useThinking: false, delayMs: 0, timeoutMs: 20000, variant: 'fallback' as const, modeTag: `${mode}-resilient` },
    { model: 'gemini-3.1-flash-lite', useTools: false, useThinking: false, delayMs: 900, timeoutMs: 20000, variant: 'fallback' as const, modeTag: `${mode}-resilient` },
  ];

  // Skip models currently in 429 cooldown unless all models are in cooldown
  const activeAttempts = baseAttempts.filter(a => !isModelCoolingDown(a.model));
  const attempts = activeAttempts.length > 0 ? activeAttempts : baseAttempts;

  if (isStreamRequest) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    res.write(': connected\n\n');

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
  }

  // Non-streaming consultation with resilient cascade
  let lastError: any = null;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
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
          attempt.variant === 'stream' ? 'standard' : 'fallback'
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
        attempt.timeoutMs + 4000,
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

      return res.status(200).json({
        reply: replyText,
        ...(mode === 'search' ? { sources } : {}),
        mode: attempt.modeTag,
      });
    } catch (err: any) {
      lastError = err;
      markModelCooldownIfQuota(attempt.model, err);
      if (i < attempts.length - 1 && !isAuthOrKeyError(err)) {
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
}
