import { writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

const API = 'https://api.elevenlabs.io'
const REFRESH_URL = 'https://securetoken.googleapis.com/v1/token?key=AIzaSyDm5AQrmfZpIiQ1TAJjS6AOijGZQ6LOZL4'
const DEFAULT_VOICE = 'r1KmysJdVYZjJCm4mL3b'
const DEFAULT_MODEL = 'eleven_v4'
const DEFAULT_FORMAT = 'mp3_44100_128'
const DEFAULT_COOLDOWN = 60000
const QUOTA_COOLDOWN = 3600000

class ElevenLabsError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ElevenLabsError'
    this.code = details.code
    this.status = details.status
    this.url = details.url
    this.body = details.body
    this.retryable = details.retryable === true
    this.quota = details.quota === true
    this.retryAfterMs = details.retryAfterMs || 0
    this.tokenIndex = details.tokenIndex ?? null
  }
}

const pool = []
let cursor = 0
let strategy = 'round-robin'
let activeState = null
let envLoaded = false

function createState(refreshToken) {
  return {
    refreshToken,
    idToken: null,
    expiresAt: 0,
    userId: null,
    projectId: null,
    promise: null,
    cooldownUntil: 0,
    requests: 0,
    successes: 0,
    failures: 0,
    characters: 0,
    lastCode: null
  }
}

function normalizeTokens(input) {
  if (input === undefined || input === null) return []
  const list = Array.isArray(input) ? input : String(input).split(/[\s,]+/)
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))]
}

function pushToken(token) {
  if (pool.some((s) => s.refreshToken === token)) return false
  pool.push(createState(token))
  return true
}

function loadEnv() {
  if (envLoaded) return
  envLoaded = true
  const raw = [process.env.ELEVENLABS_REFRESH_TOKENS, process.env.ELEVENLABS_REFRESH_TOKEN].filter(Boolean).join(',')
  for (const token of normalizeTokens(raw)) pushToken(token)
}

function ensurePool() {
  if (!pool.length) loadEnv()
  if (!pool.length) {
    throw new ElevenLabsError('refresh token missing; set ELEVENLABS_REFRESH_TOKEN or call setRefreshToken()', { code: 'no_refresh_token' })
  }
}

export function addRefreshToken(token) {
  if (!token || typeof token !== 'string') {
    throw new ElevenLabsError('refresh token must be a non-empty string', { code: 'invalid_token' })
  }
  loadEnv()
  pushToken(token.trim())
  return pool.length
}

export function addRefreshTokens(tokens) {
  for (const token of normalizeTokens(tokens)) {
    addRefreshToken(token)
  }
  return pool.length
}

export function setRefreshTokens(tokens) {
  pool.length = 0
  cursor = 0
  activeState = null
  envLoaded = true
  for (const token of normalizeTokens(tokens)) pushToken(token)
  return pool.length
}

export const setRefreshToken = (token) => {
  setRefreshTokens(token ? [token] : [])
}

export const getRefreshTokens = () => {
  loadEnv()
  return pool.map((s) => s.refreshToken)
}

export const getRefreshToken = () => {
  loadEnv()
  return (activeState || pool[0])?.refreshToken || null
}

export const getToken = () => {
  loadEnv()
  return (activeState || pool[0])?.idToken || null
}

export function setStrategy(value) {
  if (value !== 'round-robin' && value !== 'failover') {
    throw new ElevenLabsError('strategy must be round-robin or failover', { code: 'invalid_strategy' })
  }
  strategy = value
  cursor = 0
}

export const getStrategy = () => strategy

export function resetCooldowns() {
  for (const st of pool) {
    st.cooldownUntil = 0
    st.lastCode = null
  }
}

export function tokenStatus() {
  loadEnv()
  return pool.map((st, index) => ({
    index,
    userId: st.userId,
    active: st === activeState,
    requests: st.requests,
    successes: st.successes,
    failures: st.failures,
    characters: st.characters,
    expiresAt: st.expiresAt || null,
    cooldownUntil: st.cooldownUntil || null,
    lastCode: st.lastCode
  }))
}

async function exchange(token) {
  const res = await fetch(REFRESH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token }),
    signal: AbortSignal.timeout(30000)
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.id_token) {
    throw new ElevenLabsError(`token refresh failed: ${data.error || res.status}`, {
      code: 'refresh_failed',
      status: res.status,
      url: REFRESH_URL,
      body: data,
      retryable: true
    })
  }
  return data
}

async function stateToken(st, force = false) {
  if (!force && st.idToken && Date.now() < st.expiresAt) return st.idToken
  if (st.promise) return st.promise
  st.promise = exchange(st.refreshToken)
    .then((data) => {
      st.idToken = data.id_token
      st.refreshToken = data.refresh_token || st.refreshToken
      st.expiresAt = Date.now() + (Number(data.expires_in || 3600) - 60) * 1000
      st.userId = data.user_id || st.userId
      st.projectId = data.project_id || st.projectId
      return st.idToken
    })
    .finally(() => {
      st.promise = null
    })
  return st.promise
}

export async function login(token) {
  if (token) setRefreshTokens([token])
  ensurePool()
  const picked = pickState(new Set()) || { state: pool[0], index: 0 }
  const st = picked.state
  await stateToken(st, true)
  activeState = st
  return {
    userId: st.userId,
    projectId: st.projectId,
    expiresAt: st.expiresAt,
    index: picked.index,
    tokens: pool.length
  }
}

function pickState(tried) {
  const now = Date.now()
  const size = pool.length
  const start = strategy === 'failover' ? 0 : cursor
  for (let i = 0; i < size; i += 1) {
    const index = strategy === 'failover' ? i : (start + i) % size
    if (tried.has(index)) continue
    if (pool[index].cooldownUntil > now) continue
    if (strategy !== 'failover') cursor = (index + 1) % size
    return { state: pool[index], index }
  }
  return null
}

function isQuotaError(body, text) {
  const detail = body?.detail || {}
  const value = `${detail.code || ''} ${detail.status || ''} ${detail.message || ''} ${text || ''}`
  return /quota|character[_ ]limit|exceeded your|insufficient.*credit/i.test(value)
}

function retryAfter(res) {
  const raw = res.headers.get('retry-after')
  if (!raw) return 0
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(raw)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

async function readFailure(res) {
  const text = await res.text().catch(() => '')
  let body = text
  try { body = JSON.parse(text) } catch {}
  return { text, body }
}

function httpError(res, info, url) {
  const detail = info.body?.detail || {}
  const quota = isQuotaError(info.body, info.text)
  const status = res.status
  const code = detail.code || detail.status || status
  const tierLimited = /paid_plan_required|free_users_not_allowed/i.test(`${code} ${detail.message || ''}`)
  const voiceNotFound = /voice_not_found/i.test(`${code} ${detail.message || ''}`)
  const retryable = status === 401 || status === 429 || status >= 500 || quota || tierLimited || voiceNotFound
  return new ElevenLabsError(`HTTP ${status}: ${String(info.text).slice(0, 200)}`, {
    code,
    status,
    url,
    body: info.body,
    retryable,
    quota,
    retryAfterMs: status === 429 ? retryAfter(res) : 0
  })
}

async function rawRequest(st, path, options = {}) {
  const { timeout = 30000, headers, method, body } = options
  const url = API + path
  await stateToken(st)
  const send = () => fetch(url, {
    method,
    body,
    headers: {
      accept: 'application/json',
      ...headers,
      ...(st.idToken ? { authorization: `Bearer ${st.idToken}` } : {})
    },
    signal: AbortSignal.timeout(timeout)
  })
  let res = await send()
  if (res.status === 401) {
    const info = await readFailure(res)
    if (isQuotaError(info.body, info.text)) throw httpError(res, info, url)
    await stateToken(st, true)
    res = await send()
    if (!res.ok) {
      const retryInfo = await readFailure(res)
      throw httpError(res, retryInfo, url)
    }
  }
  if (!res.ok) {
    const info = await readFailure(res)
    throw httpError(res, info, url)
  }
  return res
}

async function request(path, options = {}) {
  ensurePool()
  const tried = new Set()
  let lastError = null
  for (let attempt = 0; attempt < pool.length; attempt += 1) {
    const picked = pickState(tried)
    if (!picked) break
    tried.add(picked.index)
    const st = picked.state
    st.requests += 1
    try {
      const res = await rawRequest(st, path, options)
      st.successes += 1
      st.characters += Number(res.headers.get('character-cost') || 0)
      st.lastCode = null
      activeState = st
      res.tokenIndex = picked.index
      return res
    } catch (error) {
      const err = error instanceof ElevenLabsError
        ? error
        : new ElevenLabsError(error.message || 'request failed', { code: 'network_error', retryable: true })
      if (err.tokenIndex === null) err.tokenIndex = picked.index
      st.failures += 1
      st.lastCode = err.code
      lastError = err
      if (!err.retryable) throw err
      if (err.quota) {
        st.cooldownUntil = Date.now() + QUOTA_COOLDOWN
      } else if (err.status === 429) {
        st.cooldownUntil = Date.now() + Math.max(err.retryAfterMs, 30000)
      } else if (err.status === 401 || err.code === 'refresh_failed') {
        st.cooldownUntil = Date.now() + DEFAULT_COOLDOWN
      }
    }
  }
  if (lastError) throw lastError
  throw new ElevenLabsError('all tokens are cooling down; call resetCooldowns() to retry now', { code: 'no_token_available' })
}

export async function accounts() {
  ensurePool()
  const out = []
  for (const [index, st] of pool.entries()) {
    try {
      await stateToken(st)
      const res = await rawRequest(st, '/v1/user/subscription', { timeout: 30000 })
      const d = await res.json()
      activeState = st
      out.push({
        index,
        userId: st.userId,
        ok: true,
        tier: d.tier,
        characterCount: d.character_count,
        characterLimit: d.character_limit,
        nextResetUnix: d.next_character_count_reset_unix
      })
    } catch (error) {
      out.push({
        index,
        userId: st.userId,
        ok: false,
        error: error.code || error.message
      })
    }
  }
  return out
}

export async function account() {
  const res = await request('/v1/user/subscription')
  const d = await res.json()
  return {
    userId: pool[res.tokenIndex]?.userId || null,
    tier: d.tier,
    characterCount: d.character_count,
    characterLimit: d.character_limit,
    nextResetUnix: d.next_character_count_reset_unix,
    canExtend: d.can_extend_character_limit,
    voiceSlotsUsed: d.voice_slots_used,
    professionalVoiceSlotsUsed: d.professional_voice_slots_used
  }
}

function mapVoice(v, shared = false) {
  const labels = v.labels || {}
  const category = v.category || null
  const freeUsersAllowed = shared ? v.free_users_allowed === true : (v.sharing?.free_users_allowed ?? null)
  return {
    voiceId: v.voice_id,
    name: v.name,
    category,
    isPro: category === 'professional',
    description: v.description || null,
    language: shared ? (v.language || null) : (labels.language || null),
    locale: shared ? (v.locale || null) : (labels.locale || null),
    accent: shared ? (v.accent || null) : (labels.accent || null),
    gender: shared ? (v.gender || null) : (labels.gender || null),
    age: shared ? (v.age || null) : (labels.age || null),
    useCase: shared ? (v.use_case || null) : (labels.use_case || null),
    descriptive: shared ? (v.descriptive || null) : (labels.descriptive || null),
    previewUrl: v.preview_url || null,
    imageUrl: v.image_url || null,
    freeUsersAllowed,
    rate: shared ? (v.rate ?? null) : (v.sharing?.rate ?? null),
    usageCharacterCount1y: shared ? (v.usage_character_count_1y ?? null) : null,
    featured: shared ? (v.featured === true) : null,
    publicOwnerId: shared ? (v.public_owner_id || null) : (v.sharing?.public_owner_id || null)
  }
}

export async function voices() {
  const res = await request('/v1/voices')
  const d = await res.json()
  return (d.voices || []).map((v) => mapVoice(v, false))
}

export async function searchVoices(options = {}) {
  const {
    query,
    language,
    accent,
    locale,
    region,
    gender,
    age,
    useCase,
    category,
    pro = false,
    featured,
    sort,
    page = 1,
    pageSize = 20,
    timeout = 30000
  } = options
  const params = new URLSearchParams()
  params.set('page_size', String(pageSize))
  params.set('page', String(page))
  if (query) params.set('search', query)
  let lang = language
  let acc = accent
  if (region && !lang && !acc) {
    if (/^[a-z]{2}$/i.test(region)) lang = region
    else acc = region
  }
  if (lang) params.set('language', lang)
  if (acc) params.set('accent', acc)
  if (locale) params.set('locale', locale)
  if (gender) params.set('gender', gender)
  if (age) params.set('age', age)
  if (useCase) params.set('use_cases', useCase)
  if (category) params.set('category', category)
  else if (pro) params.set('category', 'professional')
  if (featured !== undefined) params.set('featured', String(featured))
  if (sort) params.set('sort', sort)
  const res = await request(`/v1/shared-voices?${params.toString()}`, { timeout })
  const d = await res.json()
  return {
    voices: (d.voices || []).map((v) => mapVoice(v, true)),
    page,
    pageSize,
    hasMore: d.has_more === true,
    total: d.total_count ?? null,
    lastSortId: d.last_sort_id ?? null
  }
}

export async function models() {
  const res = await request('/v1/models')
  const d = await res.json()
  return (d || []).map((m) => ({
    modelId: m.model_id,
    name: m.name,
    description: m.description,
    canDoTextToSpeech: m.can_do_text_to_speech,
    tokenCostFactor: m.token_cost_factor,
    maxCharactersFreeUser: m.max_characters_request_free_user,
    maxCharactersSubscribedUser: m.max_characters_request_subscribed_user,
    languages: (m.languages || []).map((l) => l.language_id || l.language || l).filter(Boolean)
  }))
}

export async function tts(text, options = {}) {
  const {
    voiceId = DEFAULT_VOICE,
    modelId = DEFAULT_MODEL,
    outputFormat = DEFAULT_FORMAT,
    stability,
    similarityBoost,
    style,
    useSpeakerBoost,
    speed,
    languageCode,
    previousText,
    nextText,
    timeout = 120000
  } = options
  if (!text || typeof text !== 'string') throw new ElevenLabsError('text is required', { code: 'no_text' })
  const voiceSettings = {}
  if (stability !== undefined) voiceSettings.stability = stability
  if (similarityBoost !== undefined) voiceSettings.similarity_boost = similarityBoost
  if (style !== undefined) voiceSettings.style = style
  if (useSpeakerBoost !== undefined) voiceSettings.use_speaker_boost = useSpeakerBoost
  if (speed !== undefined) voiceSettings.speed = speed
  const body = { text, model_id: modelId }
  if (Object.keys(voiceSettings).length) body.voice_settings = voiceSettings
  if (languageCode) body.language_code = languageCode
  if (previousText) body.previous_text = previousText
  if (nextText) body.next_text = nextText
  const res = await request(`/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    timeout
  })
  const audio = Buffer.from(await res.arrayBuffer())
  return {
    audio,
    contentType: res.headers.get('content-type'),
    requestId: res.headers.get('request-id'),
    historyItemId: res.headers.get('history-item-id'),
    characterCost: Number(res.headers.get('character-cost') || 0),
    tokenIndex: res.tokenIndex ?? null
  }
}

export async function save(buffer, path) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, buffer)
  return { path, size: buffer.length }
}

export { API, REFRESH_URL, DEFAULT_VOICE, DEFAULT_MODEL, DEFAULT_FORMAT, ElevenLabsError }

export default {
  API,
  REFRESH_URL,
  DEFAULT_VOICE,
  DEFAULT_MODEL,
  DEFAULT_FORMAT,
  ElevenLabsError,
  login,
  account,
  accounts,
  voices,
  searchVoices,
  models,
  tts,
  save,
  addRefreshToken,
  addRefreshTokens,
  setRefreshToken,
  setRefreshTokens,
  getRefreshToken,
  getRefreshTokens,
  getToken,
  setStrategy,
  getStrategy,
  resetCooldowns,
  tokenStatus
}
