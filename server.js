import { setRefreshTokens, voices, models, tts, accounts, searchVoices, getToken, API } from './elevenlabs.mjs'
let ready = false

function guard(req, res, method) {
  res.setHeader('cache-control', 'no-store')
  if (req.method !== method) {
    res.status(405).json({ error: 'Method tidak diizinkan' })
    return false
  }
  const rawTokens = process.env.ELEVENLABS_REFRESH_TOKENS || process.env.ELEVENLABS_REFRESH_TOKEN || ''
  const tokens = rawTokens.split(/[\s,;]+/).map((token) => token.trim()).filter(Boolean)
  if (!tokens.length) {
    res.status(500).json({ error: 'Isi ELEVENLABS_REFRESH_TOKENS dengan satu atau lebih refresh token di Vercel' })
    return false
  }
  if (!ready) {
    setRefreshTokens(tokens)
    ready = true
  }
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
      voices: v.map((x) => ({ id: x.voiceId, label: [x.name, x.gender, x.accent].filter(Boolean).join(' · '), preview: x.previewUrl })),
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

async function detail(req, res) {
  if (!guard(req, res, 'GET')) return
  try {
    const list = await accounts()
    const valid = list.filter(x => x.ok)
    const totalLimit = valid.reduce((n, x) => n + Number(x.characterLimit || 0), 0)
    const totalUsed = valid.reduce((n, x) => n + Number(x.characterCount || 0), 0)
    res.status(200).json({ tokens: list, detected: list.length, active: valid.length, totalLimit, totalUsed, totalRemaining: Math.max(0, totalLimit - totalUsed), nextResetUnix: valid.map(x => x.nextResetUnix).filter(Boolean).sort((a,b) => a-b)[0] || null })
  } catch (e) {
    fail(res, e)
  }
}

async function search(req, res) {
  if (!guard(req, res, 'GET')) return
  const q = new URL(req.url, 'http://x').searchParams
  try {
    const out = await searchVoices({
      query: q.get('q') || undefined,
      language: q.get('language') || undefined,
      gender: q.get('gender') || undefined,
      page: Number(q.get('page')) || 1
    })
    res.status(200).json(out)
  } catch (e) {
    fail(res, e)
  }
}

async function add(req, res) {
  if (!guard(req, res, 'POST')) return
  const { voiceId, ownerId, name } = req.body || {}
  const ok = (v) => typeof v === 'string' && /^[A-Za-z0-9]+$/.test(v)
  if (!ok(voiceId) || !ok(ownerId)) return res.status(400).json({ error: 'Data suara tidak valid' })
  try {
    await account()
    const r = await fetch(`${API}/v1/voices/add/${ownerId}/${voiceId}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${getToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ new_name: String(name || 'Suara').slice(0, 100) }),
      signal: AbortSignal.timeout(30000)
    })
    if (!r.ok) return res.status(r.status).json({ error: 'Gagal menambah: ' + (await r.text()).slice(0, 200) })
    res.status(200).json({ ok: true })
  } catch (e) {
    fail(res, e)
  }
}

export default async function handler(req, res) {
  const path = req.url.split('?')[0]
  if (path === '/api/options') return options(req, res)
  if (path === '/api/tts') return speak(req, res)
  if (path === '/api/account') return detail(req, res)
  if (path === '/api/search') return search(req, res)
  if (path === '/api/add') return add(req, res)
  res.status(404).json({ error: 'Tidak ditemukan' })
}
