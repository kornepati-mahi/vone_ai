const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { VoBizProvider } = require('./telephony/vobiz');
const { TwilioProvider } = require('./telephony/twilio');
const { MockTelephonyProvider } = require('./telephony/mock');
const { SarvamProvider } = require('./voice/sarvam');
const { CartesiaProvider } = require('./voice/cartesia');
const { DeepgramProvider } = require('./voice/deepgram');
const { MockVoiceProvider } = require('./voice/mock');
const { LLMProvider } = require('./ai/llm');
const { GroqProvider } = require('./ai/groq');
const { GeminiProvider } = require('./ai/gemini');
const { MockAIProvider } = require('./ai/mock');
const { RazorpayProvider } = require('./payment/razorpay');
const { StripeProvider } = require('./payment/stripe');
const { MockPaymentProvider } = require('./payment/mock');

let cache = {};

function getSTTProvider(name = null) {
  // Primary STT: Sarvam AI (Saaras v4 / v3) for Indian + codemix speech accuracy
  const chosen = name || (config.providers.sarvam.apiKey ? 'sarvam' : (config.providers.deepgram.apiKey ? 'deepgram' : 'mock'));
  const cacheKey = `stt_${chosen}`;
  if (!cache[cacheKey]) {
    if (chosen === 'sarvam' && config.providers.sarvam.apiKey) {
      cache[cacheKey] = new SarvamProvider();
    } else if (chosen === 'deepgram' && config.providers.deepgram.apiKey) {
      cache[cacheKey] = new DeepgramProvider();
    } else if (config.providers.sarvam.apiKey) {
      cache[cacheKey] = new SarvamProvider();
    } else if (config.providers.deepgram.apiKey) {
      cache[cacheKey] = new DeepgramProvider();
    } else {
      cache[cacheKey] = new SarvamProvider();
    }
  }
  return cache[cacheKey];
}


function getTelephonyProvider(name = null) {
  const chosen = name || config.telephonyProvider || (config.providers.twilio.accountSid ? 'twilio' : (config.providers.vobiz.authId ? 'vobiz' : 'mock'));
  if (!cache[chosen]) {
    if (config.mockMode && !config.providers.twilio.accountSid && !config.providers.vobiz.authId) {
      cache[chosen] = new MockTelephonyProvider();
    } else if (chosen === 'twilio' && config.providers.twilio.accountSid && config.providers.twilio.authToken) {
      cache[chosen] = new TwilioProvider();
    } else if (chosen === 'vobiz' && config.providers.vobiz.authId && config.providers.vobiz.authToken) {
      cache[chosen] = new VoBizProvider();
    } else if (config.providers.twilio.accountSid && config.providers.twilio.authToken) {
      cache[chosen] = new TwilioProvider();
    } else if (config.providers.vobiz.authId && config.providers.vobiz.authToken) {
      cache[chosen] = new VoBizProvider();
    } else {
      cache[chosen] = new MockTelephonyProvider();
    }
  }
  return cache[chosen];
}

function getVoiceProvider(name = null) {
  // Primary TTS: Cartesia Sonic 3.6 for natural human-like conversation audio
  const key = name || (config.providers.cartesia.apiKey ? 'cartesia' : (config.providers.sarvam.apiKey ? 'sarvam' : 'mock'));
  if (!cache[key]) {
    if (config.mockMode && key !== 'sarvam' && key !== 'cartesia') {
      cache[key] = new MockVoiceProvider();
    } else if (key === 'cartesia' && config.providers.cartesia.apiKey) {
      cache[key] = new CartesiaProvider();
    } else if (key === 'sarvam' && config.providers.sarvam.apiKey) {
      cache[key] = new SarvamProvider();
    } else if (config.providers.cartesia.apiKey) {
      cache[key] = new CartesiaProvider();
    } else if (config.providers.sarvam.apiKey) {
      cache[key] = new SarvamProvider();
    } else {
      cache[key] = new MockVoiceProvider();
    }
  }
  return cache[key];
}

function getAIProvider(preferred = null) {
  if (preferred === 'mock') {
    if (!cache.mockAi) cache.mockAi = new MockAIProvider();
    return cache.mockAi;
  }
  // Groq API key ONLY is used as the primary LLM brain for conversation & reporting
  if (process.env.GROQ_API_KEY || config.providers.llm.baseUrl?.includes('groq') || preferred === 'groq') {
    if (!cache.groq) cache.groq = new GroqProvider();
    return cache.groq;
  }
  if (!cache.ai) {
    const hasKey = !!(config.providers.llm.apiKey);
    cache.ai = (!config.mockMode && hasKey) || hasKey ? new LLMProvider() : new MockAIProvider();
  }
  return cache.ai;
}

function getPaymentProvider() {
  if (!cache.payment) {
    const p = config.providers.payment.provider;
    if (p === 'razorpay' && config.providers.payment.keyId && config.providers.payment.secret) {
      cache.payment = new RazorpayProvider();
    } else if (p === 'stripe' && config.providers.payment.secret) {
      cache.payment = new StripeProvider();
    } else {
      cache.payment = new MockPaymentProvider();
    }
  }
  return cache.payment;
}

/**
 * Pick the provider that can actually serve a given voice id.
 * Sarvam clones (svc-<uuid>) only exist on Sarvam.
 * Cartesia voices use UUID format.
 * If employee has voice_provider set, honor it.
 * Otherwise auto-detect based on voice ID format and available API keys.
 */
function resolveVoiceProvider(voiceId, declaredProvider = null) {
  const { isClonedVoiceId } = require('./voice/sarvam');
  const { isCartesiaVoiceId } = require('./voice/cartesia');
  const cfg = require('../config/env');

  // Sarvam voice clones (svc-*) only exist on Sarvam
  if (isClonedVoiceId(voiceId)) return getVoiceProvider('sarvam');

  // Cartesia UUID voices always use Cartesia
  if (isCartesiaVoiceId(voiceId)) return getVoiceProvider('cartesia');

  // Honor explicit declared provider when provided (e.g. voice sample previews)
  if (declaredProvider) return getVoiceProvider(declaredProvider);

  // Default to Cartesia for human-like AI audio output
  if (cfg.providers.cartesia.apiKey) return getVoiceProvider('cartesia');
  if (cfg.providers.sarvam.apiKey) return getVoiceProvider('sarvam');

  return getVoiceProvider(null);
}

/**
 * Resolve TTS provider for live calling: Cartesia Sonic 3.6 speaks every live
 * turn like a human (unless the employee explicitly uses a Sarvam svc-* clone
 * or Cartesia is unconfigured). Ensures non-UUID legacy voices map safely to a
 * valid Cartesia Telugu/Indian voice.
 */
function resolveLiveCallVoice(employee = {}) {
  const { isClonedVoiceId } = require('./voice/sarvam');
  const { isCartesiaVoiceId } = require('./voice/cartesia');
  const rawVoice = String(employee?.voice || '').trim();
  const declared = String(employee?.voice_provider || '').toLowerCase();

  if (isClonedVoiceId(rawVoice) || (process.env.ALLOW_SARVAM_TTS === 'true' && declared === 'sarvam')) {
    return { provider: getVoiceProvider('sarvam'), voice: rawVoice || 'kavitha', fallback: getVoiceProvider('cartesia') };
  }

  if (config.providers.cartesia.apiKey) {
    const cleanVoice = rawVoice.startsWith('cartesia:') ? rawVoice.slice(9) : rawVoice;
    const isFemale = !/aditya|ashutosh|rahul|amit|dev|advait|anand|charan|pavan|vijay|rohan/i.test(cleanVoice || employee?.name || '');
    const voice = isCartesiaVoiceId(cleanVoice)
      ? cleanVoice
      : CartesiaProvider.pickDefaultVoice(employee?.language_code || 'te-IN', isFemale ? 'female' : 'male');
    return { provider: getVoiceProvider('cartesia'), voice, fallback: getVoiceProvider('sarvam') };
  }

  return { provider: getVoiceProvider('sarvam'), voice: rawVoice || 'kavitha', fallback: null };
}

async function generateLiveKitToken({ room, identity, name = null }) {
  const { apiKey, apiSecret } = config.providers.livekit;
  if (!apiKey || !apiSecret) return null;

  try {
    const { AccessToken } = require('livekit-server-sdk');
    const at = new AccessToken(apiKey, apiSecret, {
      identity: identity || `user-${Date.now()}`,
      name: name || identity || 'Caller',
      ttl: '24h',
    });
    at.addGrant({
      room: room || 'ai-calling-demo',
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
    return await at.toJwt();
  } catch (err) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: apiKey,
      sub: identity || `user-${Date.now()}`,
      name: name || identity,
      video: {
        room: room || 'ai-calling-demo',
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
      nbf: now - 5,
      exp: now + (24 * 3600),
    };
    return jwt.sign(payload, apiSecret, { algorithm: 'HS256' });
  }
}

/**
 * The voice catalogue for the picker.
 *
 * CartesiaProvider.getVoices() and SarvamProvider.getVoices() are async, so
 * they are awaited here. Returning them unawaited handed callers a Promise and
 * every consumer that iterated the result got nothing.
 */
async function listConfigurableVoices() {
  const mock = new MockVoiceProvider().getVoices();
  const [sarvam, cartesia] = await Promise.all([
    new SarvamProvider().getVoices().catch(() => []),
    new CartesiaProvider().getVoices().catch(() => []),
  ]);
  return { mock, sarvam, cartesia };
}

module.exports = {
  getTelephonyProvider,
  getVoiceProvider,
  resolveVoiceProvider,
  resolveLiveCallVoice,
  getSTTProvider,
  DeepgramProvider,
  getAIProvider,
  getPaymentProvider,
  generateLiveKitToken,
  listConfigurableVoices,
};