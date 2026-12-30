import { createHash, timingSafeEqual } from 'node:crypto'
import { setRefreshToken, resetCooldowns, voices, models, tts } from './elevenlabs.mjs'
let ready = false
const hash = (v) => createHash('sha256').update(String(v)).digest()

function guard(req, res, method) {
  res.setHeader('cache-control', 'no-store')
  if (req.method !== method) {
    res.status(405).json({ error: 'Method tidak diizinkan' })
    return false
  }
  const { APP_PASSWORD, ELEVENLABS_REFRESH_TOKEN } = process.env
  if (!APP_PASSWORD || !ELEVENLABS_REFRESH_TOKEN) {
    res.status(500).json({ error: 'APP_PASSWORD / ELEVENLABS_REFRESH_TOKEN belum diisi di Vercel' })
    return false
  }
  if (!timingSafeEqual(hash(req.headers['x-password'] || ''), hash(APP_PASSWORD))) {
    res.status(401).json({ error: 'Password salah' })
    return false
  }
  if (!ready) {
    setRefreshToken(ELEVENLABS_REFRESH_TOKEN.replace(/[\s"']/g, ''))
    ready = true
  }
  resetCooldowns()
  return true
}

function fail(res, e) {
  console.error(e.code, e.status, e.message)
  res.status(e.status >= 400 ? e.status : 500).json({ error: [e.message, e.body?.error?.message].filter(Boolean).join(' | ') })
}

async function options(req, res) {
  if (!guard(req, res, 'GET')) return
  try {
    const v = await voices()
    const m = await models()
    res.status(200).json({
      voices: v.map((x) => ({ id: x.voiceId, label: [x.name, x.gender, x.accent].filter(Boolean).join(' · ') })),
      models: m.filter((x) => x.canDoTextToSpeech).map((x) => ({ id: x.modelId, label: x.name }))
    })
  } catch (e) {
    fail(res, e)
  }
}

const clamp = (v, min, max, d) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : d)

async function speak(req, res) {
  if (!guard(req, res, 'POST')) return
  const b = req.body || {}
  const text = typeof b.text === 'string' ? b.text.trim() : ''
  if (!text || text.length > 2500) return res.status(400).json({ error: 'Naskah harus 1-2500 karakter' })
  try {
    const out = await tts(text, {
      voiceId: b.voiceId || undefined,
      modelId: b.modelId || undefined,
      speed: clamp(b.speed, 0.7, 1.2, 1),
      stability: clamp(b.stability, 0, 1, 0.5),
      style: clamp(b.style, 0, 1, 0),
      timeout: 55000
    })
    res.setHeader('content-type', 'audio/mpeg')
    res.status(200).send(out.audio)
  } catch (e) {
    fail(res, e)
  }
}

export default async function handler(req, res) {
  const path = req.url.split('?')[0]
  if (path === '/api/options') return options(req, res)
  if (path === '/api/tts') return speak(req, res)
  res.status(404).json({ error: 'Tidak ditemukan' })
}
