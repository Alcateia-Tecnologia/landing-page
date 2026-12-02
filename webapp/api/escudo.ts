import { createHash, createHmac } from 'node:crypto'

/**
 * Escudo Maringá: relatos de falta de luz, falta de água, alagamento e via bloqueada, por região.
 *
 * GET  /api/escudo → { updatedAt, cells: { "q_r": { luz: { on, last } } } }
 * POST /api/escudo { cell, type, status: "on" | "off", device, at }
 *
 * O celular manda só a região (um hexágono de ~1,4 km), nunca a localização. O código do aparelho
 * vira um resumo irreversível, usado para contar cada celular uma vez. Não há texto nem foto.
 * Os relatos somem sozinhos (WINDOW_MS) e são apagados do banco em até 24 h.
 *
 * Banco: Upstash Redis pela API REST (KV_REST_API_URL e KV_REST_API_TOKEN, criados pela
 * integração da Vercel). Sem elas, responde 503 e o app mostra que o Escudo está desligado.
 */

export const TYPES = ['luz', 'agua', 'alagamento', 'via'] as const
export type ReportType = (typeof TYPES)[number]

const HOUR = 60 * 60 * 1000
/** Por quanto tempo um relato vale se ninguém confirmar. */
export const WINDOW_MS: Record<ReportType, number> = {
  luz: 4 * HOUR,
  agua: 8 * HOUR,
  alagamento: 3 * HOUR,
  via: 8 * HOUR,
}
const KEEP_MS = 24 * HOUR
/** Relato feito sem sinal pode chegar depois, até este limite. */
const MAX_DELAY_MS = 2 * HOUR

const MAX_REPORTS_PER_DEVICE_HOUR = 12
const MAX_CELLS_PER_DEVICE_DAY = 4
/** Alto porque as operadoras põem muitos celulares no mesmo endereço. */
const MAX_REPORTS_PER_IP_HOUR = 120

/** Mesma grade do app (app-mobile/src/lib/escudoGrid.ts): hexágonos em volta do centro. */
const HEX_KM = 0.8
const CITY_KM = 9.5

export function validCell(cell: unknown): cell is string {
  const match = typeof cell === 'string' ? /^(-?\d{1,2})_(-?\d{1,2})$/.exec(cell) : null
  if (!match) return false
  const q = Number(match[1])
  const r = Number(match[2])
  if (`${q}_${r}` !== cell) return false
  const x = HEX_KM * Math.sqrt(3) * (q + r / 2)
  const y = HEX_KM * 1.5 * r
  return Math.hypot(x, y) <= CITY_KM
}

type Command = (string | number)[]
export type Redis = (commands: Command[]) => Promise<unknown[]>

function redisFromEnv(): { run: Redis; secret: string } | null {
  const url = process.env.KV_REST_API_URL
  const token = process.env.KV_REST_API_TOKEN
  if (!url || !token) return null
  const run: Redis = async (commands) => {
    const response = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) throw new Error(`Banco HTTP ${response.status}`)
    const results = (await response.json()) as { result?: unknown; error?: string }[]
    const failed = results.find((item) => item.error)
    if (failed) throw new Error(`Banco: ${failed.error}`)
    return results.map((item) => item.result)
  }
  return { run, secret: createHash('sha256').update(`escudo:${token}`).digest('hex') }
}

const ON = 'escudo:on'
const OFF = 'escudo:off'

export interface Mark {
  type: ReportType
  cell: string
  device: string
  at: number
}

/** Membros "tipo|região|aparelho" com a hora do relato. */
function parsePairs(raw: unknown): Mark[] {
  const list = Array.isArray(raw) ? raw.map(String) : []
  const out: Mark[] = []
  for (let i = 0; i + 1 < list.length; i += 2) {
    const [type, cell, device] = list[i].split('|')
    if ((TYPES as readonly string[]).includes(type) && validCell(cell) && device) {
      out.push({ type: type as ReportType, cell, device, at: Number(list[i + 1]) })
    }
  }
  return out
}

export type Cells = Record<string, Partial<Record<ReportType, { on: number; last: number }>>>

/**
 * Conta os celulares com problema agora. Vale o último relato de cada celular; quem disse
 * "voltou" sem ter relatado antes anula um dos relatos. Zerou, a região sai do mapa.
 */
export function summarize(on: Mark[], off: Mark[], now: number): Cells {
  const groups = new Map<string, Map<string, { on: number; off: number }>>()
  const add = (list: Mark[], side: 'on' | 'off') => {
    for (const mark of list) {
      if (now - mark.at > WINDOW_MS[mark.type]) continue
      const id = `${mark.type}|${mark.cell}`
      const devices = groups.get(id) ?? new Map<string, { on: number; off: number }>()
      const seen = devices.get(mark.device) ?? { on: 0, off: 0 }
      seen[side] = mark.at
      devices.set(mark.device, seen)
      groups.set(id, devices)
    }
  }
  add(on, 'on')
  add(off, 'off')

  const cells: Cells = {}
  for (const [id, devices] of groups) {
    const all = [...devices.values()]
    const active = all.filter((seen) => seen.on > seen.off)
    if (active.length === 0) continue
    const start = Math.min(...active.map((seen) => seen.on))
    const against = all.filter((seen) => seen.on === 0 && seen.off >= start).length
    const left = active.length - against
    if (left <= 0) continue
    const [type, cell] = id.split('|') as [ReportType, string]
    ;(cells[cell] ??= {})[type] = { on: left, last: Math.max(...active.map((seen) => seen.on)) }
  }
  return cells
}

export async function readCells(redis: Redis, now: number): Promise<Cells> {
  const since = now - Math.max(...Object.values(WINDOW_MS))
  const [on, off] = await redis([
    ['ZRANGE', ON, since, '+inf', 'BYSCORE', 'WITHSCORES'],
    ['ZRANGE', OFF, since, '+inf', 'BYSCORE', 'WITHSCORES'],
  ])
  return summarize(parsePairs(on), parsePairs(off), now)
}

export interface Report {
  cell: string
  type: ReportType
  status: 'on' | 'off'
  device: string
  at: number
}

export function parseReport(body: unknown, now: number): Report | null {
  if (typeof body !== 'object' || body === null) return null
  const { cell, type, status, device, at } = body as Record<string, unknown>
  if (!validCell(cell)) return null
  if (typeof type !== 'string' || !(TYPES as readonly string[]).includes(type)) return null
  if (status !== 'on' && status !== 'off') return null
  if (typeof device !== 'string' || !/^[0-9a-f]{32}$/.test(device)) return null
  const time = typeof at === 'number' && Number.isFinite(at) ? Math.min(at, now) : now
  if (now - time > MAX_DELAY_MS) return null
  return { cell, type: type as ReportType, status, device, at: Math.round(time) }
}

export type SaveResult = 'ok' | 'limit'

export async function saveReport(
  redis: Redis,
  secret: string,
  report: Report,
  ip: string,
  now: number,
): Promise<SaveResult> {
  const hash = (value: string) => createHmac('sha256', secret).update(value).digest('hex').slice(0, 20)
  const device = hash(`d:${report.device}`)
  const hour = Math.floor(now / HOUR)
  const deviceKey = `escudo:rl:d:${device}:${hour}`
  // O endereço de rede só existe como resumo, muda a cada hora e some em seguida.
  const ipKey = `escudo:rl:i:${hash(`i:${hour}:${ip}`)}`
  const cellsKey = `escudo:rl:c:${device}:${Math.floor(now / (24 * HOUR))}`

  const [byDevice, , byIp, , , cells] = await redis([
    ['INCR', deviceKey],
    ['EXPIRE', deviceKey, 3600],
    ['INCR', ipKey],
    ['EXPIRE', ipKey, 3600],
    ['SADD', cellsKey, report.cell],
    ['SCARD', cellsKey],
    ['EXPIRE', cellsKey, 86_400],
  ])
  if (Number(byDevice) > MAX_REPORTS_PER_DEVICE_HOUR || Number(byIp) > MAX_REPORTS_PER_IP_HOUR) return 'limit'
  if (Number(cells) > MAX_CELLS_PER_DEVICE_DAY) {
    // Não guarda a região recusada, para não travar quem volta para a sua.
    await redis([['SREM', cellsKey, report.cell]])
    return 'limit'
  }

  const member = `${report.type}|${report.cell}|${device}`
  await redis([
    ['ZADD', report.status === 'on' ? ON : OFF, report.at, member],
    ['ZREMRANGEBYSCORE', ON, '-inf', now - KEEP_MS],
    ['ZREMRANGEBYSCORE', OFF, '-inf', now - KEEP_MS],
  ])
  return 'ok'
}

function json(data: unknown, status = 200, cache = 'no-store'): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cache,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  })
}

export function OPTIONS(): Response {
  return json({})
}

export async function GET(): Promise<Response> {
  const db = redisFromEnv()
  if (!db) return json({ error: 'Escudo desligado' }, 503)
  try {
    const now = Date.now()
    const cells = await readCells(db.run, now)
    return json({ updatedAt: now, cells }, 200, 'public, max-age=15, s-maxage=45, stale-while-revalidate=60')
  } catch {
    return json({ error: 'Banco indisponível' }, 502)
  }
}

export async function POST(request: Request): Promise<Response> {
  const db = redisFromEnv()
  if (!db) return json({ error: 'Escudo desligado' }, 503)
  const text = await request.text()
  if (text.length > 500) return json({ error: 'Relato inválido' }, 400)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return json({ error: 'Relato inválido' }, 400)
  }
  const now = Date.now()
  const report = parseReport(body, now)
  if (!report) return json({ error: 'Relato inválido' }, 400)
  const ip = request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? ''
  try {
    const result = await saveReport(db.run, db.secret, report, ip, now)
    return result === 'ok' ? json({ ok: true }) : json({ error: 'Muitos relatos' }, 429)
  } catch {
    return json({ error: 'Banco indisponível' }, 502)
  }
}
