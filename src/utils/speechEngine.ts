// Authentic Arabic Scholar Voice Engine
// Exclusively powered by Gemini Studio High-Fidelity Human AI Voices:
// - Charon: صوت الشيخ الوقور الجليل
// - Fenrir: القارئ المنشد الخاشع
// - Puck: المعلم والمحاضر الفصيح
// Strictly natural human studio audio with instant in-memory and session caching.

export type StudioVoicePersona = 'charon' | 'fenrir' | 'puck';

export interface VoiceOption {
  id: StudioVoicePersona;
  label: string;
  desc: string;
  icon: string;
}

export const SCHOLAR_VOICES: VoiceOption[] = [
  {
    id: 'charon',
    label: 'صوت الشيخ الوقور (Charon)',
    desc: 'نبرة صوت بشري عربي رخيم جهوري كعالم شرعي جليل في مجلس إقراء وتأصيل',
    icon: '🎙️',
  },
  {
    id: 'fenrir',
    label: 'القارئ المنشد الخاشع (Fenrir)',
    desc: 'نبرة صوت بشري شجية عذبة تفيض بالسكينة والتأمل والخشوع',
    icon: '📿',
  },
  {
    id: 'puck',
    label: 'المعلم والمحاضر الفصيح (Puck)',
    desc: 'بيان صوتي بشري ناصع ومخارج حروف واضحة للشرح والبيان',
    icon: '📜',
  },
];

// In-memory client cache for synthesized human audio (0ms instant replay)
export const clientAudioCache = new Map<string, string>();

// Clean Arabic text from markdown syntax and clutter for clean recitation
export function sanitizeArabicForSpeech(text: string): string {
  if (!text) return '';
  return text
    .replace(/```[\s\S]*?```/g, '') // remove code blocks
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // link text only
    .replace(/[*_~`#>[\]]/g, '') // remove markdown symbols
    .replace(/^[•\-–—]\s*/gm, '، ') // bullet points to natural pauses
    .replace(/«|»|“|”|"/g, ' ') // quotes to subtle spacing
    .replace(/\n{2,}/g, '. ') // paragraph breaks to period pauses
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function hashSpeechText(str: string): string {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Splits full Arabic text into natural sentence/clause segments (~380-440 chars)
 * so the scholar reads the entire answer seamlessly from start to finish.
 */
export function splitTextIntoSpeechSegments(text: string, maxChars = 400): string[] {
  const sanitized = sanitizeArabicForSpeech(text);
  if (!sanitized) return [];
  if (sanitized.length <= maxChars) return [sanitized];

  const segments: string[] = [];
  let remaining = sanitized;

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars + 40);
    let splitIdx = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('؟ '),
      window.lastIndexOf('! '),
      window.lastIndexOf('.\n'),
      window.lastIndexOf('؟\n'),
      window.lastIndexOf('!\n')
    );

    if (splitIdx < Math.floor(maxChars * 0.4)) {
      splitIdx = Math.max(
        window.lastIndexOf('؛ '),
        window.lastIndexOf('، '),
        window.lastIndexOf(': ')
      );
    }

    if (splitIdx < Math.floor(maxChars * 0.3)) {
      splitIdx = window.lastIndexOf(' ');
    }

    if (splitIdx <= 0) {
      splitIdx = maxChars;
    }

    const chunk = remaining.slice(0, splitIdx + 1).trim();
    if (chunk) {
      segments.push(chunk);
    }
    remaining = remaining.slice(splitIdx + 1).trim();
  }

  if (remaining) {
    segments.push(remaining);
  }

  return segments;
}

/**
 * Merges multiple 24kHz mono 16-bit WAV data URLs into one playable/downloadable WAV data URL.
 */
export function mergeWavDataUrls(wavDataUrls: (string | null | undefined)[]): string | null {
  const valid = wavDataUrls.filter(
    (u): u is string => typeof u === 'string' && u.startsWith('data:audio/wav;base64,')
  );
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  const pcmChunks: Uint8Array[] = [];
  let totalPcmBytes = 0;

  for (const dataUrl of valid) {
    const base64 = dataUrl.split(',')[1];
    if (!base64) continue;
    const binaryStr = atob(base64);
    if (binaryStr.length <= 44) continue;
    const pcmLen = binaryStr.length - 44;
    const chunk = new Uint8Array(pcmLen);
    for (let i = 0; i < pcmLen; i++) {
      chunk[i] = binaryStr.charCodeAt(44 + i);
    }
    pcmChunks.push(chunk);
    totalPcmBytes += pcmLen;
  }

  if (totalPcmBytes === 0) return valid[0];

  const wavBuffer = new ArrayBuffer(44 + totalPcmBytes);
  const view = new DataView(wavBuffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalPcmBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, totalPcmBytes, true);

  const outBytes = new Uint8Array(wavBuffer);
  let offset = 44;
  for (const chunk of pcmChunks) {
    outBytes.set(chunk, offset);
    offset += chunk.length;
  }

  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < outBytes.length; i += step) {
    binary += String.fromCharCode(...outBytes.subarray(i, i + step));
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

export function extractScholarSpeechText(text: string): string {
  return sanitizeArabicForSpeech(text);
}

export function getAudioCacheKey(text: string, voice: StudioVoicePersona): string {
  const speechText = sanitizeArabicForSpeech(text);
  return `${voice}_scholar_${hashSpeechText(speechText)}_${speechText.length}`;
}

/**
 * Fetch Studio human audio from backend Gemini AI TTS for a speech segment
 */
export async function fetchNaturalScholarAudio(
  text: string,
  voice: StudioVoicePersona = 'charon'
): Promise<{ success: boolean; audioUrl?: string; error?: string; retryAfterSeconds?: number }> {
  const speechText = sanitizeArabicForSpeech(text);
  if (!speechText) {
    return { success: false, error: 'النص فارغ' };
  }

  const cacheKey = getAudioCacheKey(speechText, voice);

  // 1. Check in-memory cache for instant 0ms playback
  if (clientAudioCache.has(cacheKey)) {
    return { success: true, audioUrl: clientAudioCache.get(cacheKey)! };
  }

  // 2. Check SessionStorage cache
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      const stored = window.sessionStorage.getItem(`tts_${cacheKey}`);
      if (stored && stored.startsWith('data:audio/')) {
        clientAudioCache.set(cacheKey, stored);
        return { success: true, audioUrl: stored };
      }
    } catch {
      // Storage quota fallback
    }
  }

  // 3. Fetch from Server Gemini Studio TTS
  try {
    const res = await fetch('/api/ai/tts-recitation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: speechText,
        voice,
        style: 'scholar',
      }),
    });

    const data = await res.json();
    if (data.success && data.audioUrl) {
      clientAudioCache.set(cacheKey, data.audioUrl);
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          window.sessionStorage.setItem(`tts_${cacheKey}`, data.audioUrl);
        }
      } catch {
        // Ignore quota limits
      }
      return { success: true, audioUrl: data.audioUrl };
    }

    return {
      success: false,
      error: data.error || 'تعذر توليد صوت الشيخ في هذه اللحظة، يرجى الضغط على زر إعادة الاستماع.',
      retryAfterSeconds: data.retryAfterSeconds,
    };
  } catch (err: any) {
    return {
      success: false,
      error: 'تعذر الاتصال بمحرك صوت الشيخ، يرجى المحاولة بعد لحظات.',
    };
  }
}
