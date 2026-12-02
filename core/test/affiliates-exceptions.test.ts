import { createHash, randomUUID } from 'node:crypto'
import { ulid } from 'ulid'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { SimulatedQuoteSource } from '../src/affiliates/quotes.js'
import { registerAffiliates } from '../src/affiliates/routes.js'
import { newId } from '../src/ids.js'
import { rollback } from '../src/rollback.js'
import { setup } from './helpers.js'

const exceptions = '/api/v1/affiliates/exceptions'
const summary = '/api/v1/affiliates/summary'
const commissions = '/api/v1/affiliates/commissions'
const withdrawals = '/api/v1/affiliates/withdrawals'
const beneficiaryRef = 'aff_' + 'a'.repeat(32)
const firstSeen = '2026-11-30T16:06:36.402Z'
const reviewed = { note: 'Conferência de teste concluída.', resolved_by: 'operadora_teste' }
const drops: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const drop of drops.splice(0)) await drop()
})

async function env() {
  const e = await setup()
  drops.push(e.drop)
  e.ctx.affiliates = { quotes: new SimulatedQuoteSource(52000n), settle: false, lockTtlMs: 120_000 }
  const ownerKey = randomUUID()
  const otherKey = randomUUID()
  const otherId = newId('mer')
  const hash = (key: string) => createHash('sha256').update(key).digest('hex')
  await e.db.query('UPDATE merchants SET api_key_hash=$2 WHERE id=$1', [e.merchantId, hash(ownerKey)])
  await e.db.query(`INSERT INTO merchants (id, name, api_key_hash, payout_address)
                    SELECT $1, 'Outro Lojista Teste', $2, payout_address FROM merchants WHERE id=$3`,
    [otherId, hash(otherKey), e.merchantId])
  await e.db.query(`INSERT INTO affiliate_policies (merchant_id, pool_address)
                    SELECT id, payout_address FROM merchants WHERE id IN ($1, $2)`,
    [e.merchantId, otherId])

  const app = buildApp(e.ctx, { asaasWebhookToken: 'tok-webhook-teste', diagnosticsToken: 'diag-teste' })
  drops.unshift(() => app.close())
  registerAffiliates(app, e.ctx, { publicMerchantId: e.merchantId })
  const headers = (other: boolean) => ({ authorization: `Bearer ${other ? otherKey : ownerKey}` })
  const get = (url: string, other = false) => app.inject({ method: 'GET', url, headers: headers(other) })
  const post = (url: string, payload: Record<string, unknown>, other = false) =>
    app.inject({ method: 'POST', url, headers: headers(other), payload })
  const resolve = (id: string, key?: string, payload: Record<string, unknown> = reviewed, other = false) =>
    app.inject({
      method: 'POST', url: `${exceptions}/${id}/resolve`, payload,
      headers: { ...headers(other), ...(key === undefined ? {} : { 'idempotency-key': key }) },
    })

  async function createCommission(other = false) {
    const created = await post(commissions, {
      source_event_id: `case_${randomUUID()}`, beneficiary_ref: beneficiaryRef,
      amount: { amount: '5000', currency: 'BRL', scale: 2 },
    }, other)
    expect(created.statusCode).toBe(201)
    return created.json().id as string
  }

  async function releasedCommission(other = false) {
    const id = await createCommission(other)
    const released = await post(`${commissions}/${id}/release`, {}, other)
    expect(released.statusCode).toBe(200)
    expect(released.json().status).toBe('released')
    return { id, settlement: released.json().payout.settlement_id as string }
  }

  async function requestPixWithdrawal(units: string) {
    const simulated = await post(`/api/v1/affiliates/beneficiaries/${beneficiaryRef}/withdrawals/simulate`, {
      kind: 'pix', usd_units: units,
    })
    expect(simulated.statusCode).toBe(200)
    const created = await post(withdrawals, { lock_id: simulated.json().lock_id })
    expect(created.statusCode).toBe(201)
    expect(created.json().status).toBe('requested')
    return created.json().id as string
  }

  async function declarePixPaid(id: string) {
    const result = await post(`${withdrawals}/${id}/paid`, { pix_e2e_id: 'E' + randomUUID().replaceAll('-', '') })
    expect(result.statusCode).toBe(200)
    expect(result.json().status).toBe('paid')
  }

  async function refuseVoidForWithdrawal(id: string) {
    const result = await post(`${commissions}/${id}/void`, { reason_code: 'order_voided' })
    expect(result.statusCode).toBe(409)
    expect(result.json().error.code).toBe('withdrawal_in_progress')
  }

  async function legacyException(commission: string, reason = 'order_voided', at = firstSeen) {
    const { rows } = await e.db.query<{ id: string }>(
      `INSERT INTO state_transitions (entity, entity_id, from_state, to_state, reason, source, created_at)
       VALUES ('affiliate_exception', $1, 'released', 'affiliate_clawback_needed', $2, 'api', $3) RETURNING id::text`,
      [commission, reason, at],
    )
    const transition = rows[0]
    if (!transition) throw new Error('O fixture não criou a transição de exceção')
    return transition.id
  }

  async function unknownAttempt(settlement: string, number: number) {
    const id = newId('att')
    await e.db.query(
      `INSERT INTO settlement_attempts (id, settlement_id, attempt_no, chain_id, sender, nonce, status)
       SELECT $1, id, $2::int, chain_id, sender, $2::int::bigint, 'unknown' FROM settlements WHERE id=$3`,
      [id, number, settlement],
    )
    return id
  }

  async function financialState() {
    const { rows } = await e.db.query(
      `SELECT (SELECT jsonb_agg(c ORDER BY id) FROM affiliate_commissions c) AS commissions,
              (SELECT jsonb_agg(l ORDER BY id) FROM affiliate_ledger l) AS ledger,
              (SELECT jsonb_agg(w ORDER BY id) FROM affiliate_withdrawals w) AS withdrawals,
              (SELECT jsonb_agg(s ORDER BY id) FROM settlements s) AS settlements,
              (SELECT jsonb_agg(a ORDER BY id) FROM settlement_attempts a) AS attempts,
              (SELECT jsonb_agg(o ORDER BY id) FROM outbox o) AS outbox`,
    )
    return rows[0]
  }

  return {
    ...e, app, get, post, resolve, createCommission, releasedCommission, requestPixWithdrawal, declarePixPaid,
    refuseVoidForWithdrawal, legacyException, unknownAttempt, financialState,
  }
}

describe('API de exceções de afiliados', () => {
  it('inclui a exceção histórica no resumo, registra a baixa sem efeito financeiro e preserva o histórico', async () => {
    const e = await env()
    const c = await e.releasedCommission()
    const id = await e.legacyException(c.id)

    const initial = await e.get(exceptions)
    expect(initial.statusCode).toBe(200)
    const opening = {
      id, commission_id: c.id, reason: 'order_voided', exception_code: null, to_state: 'affiliate_clawback_needed',
      created_at: firstSeen, commission_status: 'released',
      amount_brl: { amount: '5000', currency: 'BRL', scale: 2 },
      amount_usd: { amount: '9615384', currency: 'USD', scale: 6 },
      network_status: 'not_sent',
    }
    expect(initial.json().exceptions).toMatchObject([{ ...opening, resolution: null }])
    expect((await e.get(summary)).json()).toMatchObject({
      exceptions: { open: 1, total: 1, oldest_open_at: firstSeen }, exceptions_for_human: 1,
    })

    const before = await e.financialState()
    const result = await e.resolve(id, 'resolve-original')
    expect(result.statusCode).toBe(200)
    const receipt = result.json()
    expect(receipt).toMatchObject({ id, ...reviewed, resolved_at: expect.any(String) })
    expect(Number.isNaN(Date.parse(receipt.resolved_at))).toBe(false)
    expect((await e.get(exceptions)).json().exceptions).toEqual([])
    expect((await e.get(`${exceptions}?status=resolved`)).json().exceptions).toMatchObject([
      { ...opening, resolution: { ...reviewed, resolved_at: receipt.resolved_at } },
    ])
    expect((await e.get(summary)).json()).toMatchObject({
      exceptions: { open: 0, total: 1, oldest_open_at: null }, exceptions_for_human: 0,
    })

    const sameRequest = await e.resolve(id, 'resolve-original')
    expect(sameRequest.statusCode).toBe(200)
    expect(sameRequest.json()).toEqual(receipt)
    expect((await e.resolve(id, 'resolve-again')).statusCode).toBe(409)
    expect((await e.resolve(id, 'resolve-original', { ...reviewed, note: 'Outra nota' })).statusCode).toBe(409)
    expect(await e.financialState()).toEqual(before)
    expect(e.chain.mined).toHaveLength(0)

    const original = (await e.db.query('SELECT to_state, reason FROM state_transitions WHERE id=$1', [id])).rows[0]
    expect(original).toEqual({ to_state: 'affiliate_clawback_needed', reason: 'order_voided' })
    const resolutionRows = (await e.db.query(
      `SELECT reason, exception_actor FROM state_transitions
       WHERE entity='affiliate_exception' AND to_state='resolved' AND resolved_exception_id=$1`, [id],
    )).rows
    expect(resolutionRows).toEqual([{ reason: reviewed.note, exception_actor: reviewed.resolved_by }])
    await expect(rollback(e.db, '018_affiliate_exception_resolution.sql')).rejects.toThrow(/affiliate exception audit exists/)
    expect((await e.resolve(id, 'resolve-original')).json()).toEqual(receipt)

    const laterSeen = '2026-12-01T12:00:00.000Z'
    const newId = await e.legacyException(c.id, 'new_order_event', laterSeen)
    expect((await e.resolve(newId, 'resolve-original')).statusCode).toBe(409)
    expect((await e.get(exceptions)).json().exceptions).toMatchObject([{ id: newId, resolution: null }])
    const all = (await e.get(`${exceptions}?status=all`)).json().exceptions
    expect(all).toHaveLength(2)
    expect(all).toEqual(expect.arrayContaining([expect.objectContaining({ id }), expect.objectContaining({ id: newId })]))
    expect((await e.get(summary)).json()).toMatchObject({
      exceptions: { open: 1, total: 2, oldest_open_at: laterSeen }, exceptions_for_human: 1,
    })

    const publicSummary = await e.app.inject({ method: 'GET', url: '/pilot/api/affiliates' })
    expect(publicSummary.statusCode).toBe(200)
    expect(publicSummary.json().exceptions).toEqual({ open: 1, total: 2 })
    expect(publicSummary.body).not.toContain(reviewed.note)
    expect(publicSummary.body).not.toContain(reviewed.resolved_by)
    expect(publicSummary.body).not.toContain(c.id)
  })

  it('retorna 401 sem autenticação, impede acesso cruzado e respeita a réplica somente leitura', async () => {
    const e = await env()
    const owner = await e.releasedCommission()
    const foreign = await e.releasedCommission(true)
    const ownerException = await e.legacyException(owner.id)
    const foreignException = await e.legacyException(foreign.id)

    expect((await e.app.inject({ method: 'GET', url: exceptions })).statusCode).toBe(401)
    expect((await e.app.inject({ method: 'POST', url: `${exceptions}/${ownerException}/resolve`, payload: reviewed })).statusCode).toBe(401)
    expect((await e.get(`${exceptions}?status=all`)).json().exceptions).toMatchObject([{ id: ownerException }])
    expect((await e.get(`${exceptions}?status=all`, true)).json().exceptions).toMatchObject([{ id: foreignException }])
    expect((await e.resolve(foreignException, 'common-key')).statusCode).toBe(404)
    expect((await e.resolve(ownerException, 'common-key', reviewed, true)).statusCode).toBe(404)
    expect((await e.resolve(ownerException, 'common-key')).statusCode).toBe(200)
    expect((await e.resolve(foreignException, 'common-key', reviewed, true)).statusCode).toBe(200)
    expect((await e.resolve(foreignException, 'common-key')).statusCode).toBe(404)

    const stillOpen = await e.legacyException(owner.id, 'new_evidence')
    e.ctx.affiliates!.writes = false
    expect((await e.get(exceptions)).statusCode).toBe(200)
    expect((await e.resolve(stillOpen, 'read-only')).statusCode).toBe(403)
    expect((await e.get(exceptions)).json().exceptions).toMatchObject([{ id: stillOpen, resolution: null }])
  })

  it('rejeita nota vazia e chave ausente, e aceita somente uma baixa concorrente', async () => {
    const e = await env()
    const c = await e.releasedCommission()
    const id = await e.legacyException(c.id)
    const validKey = 'valid-after-rejection'
    expect((await e.resolve(id, validKey, { ...reviewed, note: ' \t\n ' })).statusCode).toBe(422)
    expect((await e.resolve(id, validKey, { ...reviewed, note: '\u200b\u200d\u2060\u0001' })).statusCode).toBe(422)
    expect((await e.resolve(id, validKey, { resolved_by: reviewed.resolved_by })).statusCode).toBe(422)
    expect((await e.resolve(id)).statusCode).toBe(400)
    expect((await e.resolve(id, validKey, { note: reviewed.note, resolved_by: ' ' })).statusCode).toBe(422)
    expect((await e.get(exceptions)).json().exceptions).toMatchObject([{ id, resolution: null }])

    const rival = { ...reviewed, note: 'Revisão concorrente.' }
    const [a, b] = await Promise.all([e.resolve(id, validKey), e.resolve(id, 'rival-key', rival)])
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409])
    const stored = a.statusCode === 200 ? a.json() : b.json()
    const audit = await e.get(`${exceptions}?status=resolved`)
    expect(audit.statusCode).toBe(200)
    expect(audit.json().exceptions).toMatchObject([
      { id, resolution: { note: stored.note, resolved_by: stored.resolved_by, resolved_at: stored.resolved_at } },
    ])
    const { rows } = await e.db.query(
      `SELECT reason FROM state_transitions
       WHERE entity='affiliate_exception' AND to_state='resolved' AND resolved_exception_id=$1`, [id],
    )
    expect(rows).toEqual([{ reason: stored.note }])
  })

  it('pagina sem repetir IDs e mantém o cursor no mesmo lojista', async () => {
    const e = await env()
    const owner = await e.releasedCommission()
    const other = await e.releasedCommission(true)
    const first = await e.legacyException(owner.id)
    await e.legacyException(other.id)
    const last = await e.legacyException(owner.id, 'other_reason')

    const page = await e.get(`${exceptions}?limit=1`)
    expect(page.statusCode).toBe(200)
    expect(page.json()).toMatchObject({ exceptions: [{ id: first }], next_after_id: first })
    const next = await e.get(`${exceptions}?limit=1&after_id=${first}`)
    expect(next.statusCode).toBe(200)
    expect(next.json()).toMatchObject({ exceptions: [{ id: last }], next_after_id: null })
    expect((await e.get(`${exceptions}?after_id=9223372036854775808`)).statusCode).toBe(422)
    expect((await e.get(`${exceptions}?status=invalid`)).statusCode).toBe(422)
  })

  it('mantém o mesmo fato encerrado e reabre a mesma comissão e motivo quando outra tentativa fica incerta', async () => {
    const e = await env()
    const c = await e.releasedCommission()
    const attempt = await e.unknownAttempt(c.settlement, 1)
    const refuseVoid = async () => {
      const result = await e.post(`${commissions}/${c.id}/void`, { reason_code: 'order_voided' })
      expect(result.statusCode).toBe(409)
      expect(result.json().error.code).toBe('payout_in_flight')
    }

    await refuseVoid()
    const cases = (await e.get(exceptions)).json().exceptions
    expect(cases).toMatchObject([{ commission_id: c.id, reason: 'order_voided', exception_code: 'payout_in_flight', network_status: 'unknown' }])
    const id = cases[0].id
    expect((await e.resolve(id, 'first-attempt')).statusCode).toBe(200)

    await refuseVoid()
    expect((await e.get(exceptions)).json().exceptions).toEqual([])
    expect((await e.get(summary)).json()).toMatchObject({ exceptions: { open: 0, total: 1 } })

    await e.db.query("UPDATE settlement_attempts SET status='attempt_reverted' WHERE id=$1", [attempt])
    await e.unknownAttempt(c.settlement, 2)
    await refuseVoid()
    const newCases = (await e.get(exceptions)).json().exceptions
    expect(newCases).toMatchObject([{ commission_id: c.id, reason: 'order_voided', exception_code: 'payout_in_flight', network_status: 'unknown' }])
    expect(newCases[0].id).not.toBe(id)
    expect((await e.get(summary)).json()).toMatchObject({ exceptions: { open: 1, total: 2 } })
  })

  it('mantém encerrada a exceção quando um saque adicional só agrava o déficit definitivo', async () => {
    const e = await env()
    const target = await e.releasedCommission()
    await e.releasedCommission()
    // Saldo das duas comissões: 19,230768 USD. Sem a comissão-alvo restariam 9,615384 USD.
    // A primeira declaração de 11 USD já impede a anulação. A segunda não muda a classe desse fato.
    await e.declarePixPaid(await e.requestPixWithdrawal('11000000'))
    await e.refuseVoidForWithdrawal(target.id)
    const opening = (await e.get(exceptions)).json().exceptions
    expect(opening).toMatchObject([{ commission_id: target.id, exception_code: 'withdrawal_in_progress' }])
    const beforeResolution = await e.financialState()
    expect((await e.resolve(opening[0].id, 'review-definitive-shortfall')).statusCode).toBe(200)
    expect(await e.financialState()).toEqual(beforeResolution)

    await e.declarePixPaid(await e.requestPixWithdrawal('1000000'))
    await e.refuseVoidForWithdrawal(target.id)
    expect((await e.get(exceptions)).json().exceptions).toEqual([])
    expect((await e.get(summary)).json()).toMatchObject({ exceptions: { open: 0, total: 1 } })
  })

  it('abre um fato novo quando o saque em andamento passa a deixar um déficit definitivo', async () => {
    const e = await env()
    const target = await e.releasedCommission()
    const withdrawal = await e.requestPixWithdrawal('1000000')
    await e.refuseVoidForWithdrawal(target.id)
    const opening = (await e.get(exceptions)).json().exceptions
    expect(opening).toMatchObject([{ commission_id: target.id, exception_code: 'withdrawal_in_progress' }])
    const beforeResolution = await e.financialState()
    expect((await e.resolve(opening[0].id, 'review-pending-shortfall')).statusCode).toBe(200)
    expect(await e.financialState()).toEqual(beforeResolution)

    await e.declarePixPaid(withdrawal)
    await e.refuseVoidForWithdrawal(target.id)
    const newCase = (await e.get(exceptions)).json().exceptions
    expect(newCase).toMatchObject([{ commission_id: target.id, exception_code: 'withdrawal_in_progress' }])
    expect(newCase[0].id).not.toBe(opening[0].id)
    expect((await e.get(summary)).json()).toMatchObject({ exceptions: { open: 1, total: 2 } })
  })

  it('não atribui à comissão um saque de carteira já liquidado com saldo do beneficiário', async () => {
    const e = await env()
    const c = await e.releasedCommission()
    const legacyId = await e.legacyException(c.id, 'legacy_order_voided')
    const pending = await e.createCommission()
    await e.db.query(
      `INSERT INTO state_transitions (entity, entity_id, from_state, to_state, reason, source)
       SELECT 'affiliate_exception', id, status, 'affiliate_amount_changed', 'amount_minor (abcdeffedcba)', 'apply'
       FROM affiliate_commissions WHERE id IN ($1, $2) ORDER BY released_at NULLS LAST`,
      [c.id, pending],
    )
    const lockId = `qlk_${ulid()}`
    const settlementId = newId('stl')
    const withdrawalId = `wdr_${ulid()}`
    const { rowCount } = await e.db.query(
      `WITH commission AS (
         SELECT c.beneficiary_id, c.usd_units, s.chain_id, s.token, s.sender, s.recipient, s.beneficiary_ref
         FROM affiliate_commissions c JOIN settlements s ON s.id=c.settlement_id WHERE c.id=$1
       ), locked AS (
         INSERT INTO affiliate_quote_locks
           (id, beneficiary_id, kind, usd_units, rate_num, rate_den, quote_source, gross_minor, fee_minor, net_minor, expires_at, used_at)
         SELECT $2, beneficiary_id, 'wallet', usd_units, 0, 1, 'none', 0, 0, 0, now() + interval '2 minutes', now()
         FROM commission RETURNING id, beneficiary_id, usd_units
       ), paid AS (
         INSERT INTO settlements (id, kind, beneficiary_ref, chain_id, token, sender, recipient, amount_units, memo, status)
         SELECT $3, 'affiliate_payout', beneficiary_ref, chain_id, token, sender, recipient, usd_units, $3, 'confirmed'
         FROM commission RETURNING id
       ), withdrawn AS (
         INSERT INTO affiliate_withdrawals (id, beneficiary_id, kind, lock_id, usd_units, net_minor, fee_minor, status, settlement_id)
         SELECT $4, locked.beneficiary_id, 'wallet', locked.id, locked.usd_units, 0, 0, 'settled', paid.id
         FROM locked CROSS JOIN paid RETURNING id, beneficiary_id, usd_units
       )
       INSERT INTO affiliate_ledger (beneficiary_id, kind, usd_units, ref_kind, ref_id, op_key)
       SELECT beneficiary_id, 'withdraw_wallet', -usd_units, 'withdrawal', id, 'fixture:' || id FROM withdrawn`,
      [c.id, lockId, settlementId, withdrawalId],
    )
    expect(rowCount).toBe(1)
    const before = await e.financialState()

    await e.refuseVoidForWithdrawal(c.id)
    const list = await e.get(exceptions)
    expect(list.statusCode).toBe(200)
    expect(list.json().exceptions).toMatchObject([
      { id: legacyId, commission_id: c.id, exception_code: null, network_status: 'unknown' },
      { commission_id: c.id, commission_status: 'released', exception_code: 'affiliate_amount_changed', network_status: 'unknown' },
      { commission_id: pending, commission_status: 'pending', exception_code: 'affiliate_amount_changed', network_status: 'not_sent' },
      { commission_id: c.id, exception_code: 'withdrawal_in_progress', network_status: 'unknown' },
    ])
    expect(await e.financialState()).toEqual(before)
    expect(e.chain.mined).toHaveLength(0)
  })

  it('condensa em um caso os replays legados da mesma revisão de lote e preserva as duas transições', async () => {
    const e = await env()
    const c = await e.releasedCommission()
    const reason = 'amount_minor (abcdeffedcba)'
    const { rows } = await e.db.query<{ id: string }>(
      `INSERT INTO state_transitions (entity, entity_id, from_state, to_state, reason, source, created_at)
       VALUES ('affiliate_exception', $1, 'released', 'affiliate_amount_changed', $2, 'apply', $3),
              ('affiliate_exception', $1, 'released', 'affiliate_amount_changed', $2, 'apply', $3::timestamptz + interval '1 minute')
       RETURNING id::text`, [c.id, reason, firstSeen],
    )
    expect(rows).toHaveLength(2)
    const [first, replay] = rows.map(r => r.id)
    expect((await e.get(summary)).json()).toMatchObject({
      exceptions: { open: 1, total: 1, oldest_open_at: firstSeen }, exceptions_for_human: 1,
    })
    expect((await e.get(exceptions)).json().exceptions).toMatchObject([
      { id: first, reason, exception_code: 'affiliate_amount_changed' },
    ])
    if (!first) throw new Error('O fixture não criou a transição inicial')
    expect((await e.resolve(first, 'apply-review')).statusCode).toBe(200)
    expect((await e.get(summary)).json()).toMatchObject({
      exceptions: { open: 0, total: 1, oldest_open_at: null }, exceptions_for_human: 0,
    })
    const history = (await e.db.query(
      `SELECT id::text FROM state_transitions WHERE entity='affiliate_exception' AND entity_id=$1 AND source='apply' ORDER BY id`, [c.id],
    )).rows
    expect(history).toEqual([{ id: first }, { id: replay }])
  })

  it('distingue envio incerto de confirmação na rede a partir do diário', async () => {
    const e = await env()
    const c = await e.releasedCommission()
    const id = await e.legacyException(c.id)
    const attempt = await e.unknownAttempt(c.settlement, 1)
    expect((await e.get(exceptions)).json().exceptions).toMatchObject([{ id, network_status: 'unknown' }])

    await e.db.query("UPDATE settlement_attempts SET status='confirmed' WHERE id=$1", [attempt])
    await e.db.query("UPDATE settlements SET status='confirmed' WHERE id=$1", [c.settlement])
    expect((await e.get(exceptions)).json().exceptions).toMatchObject([{ id, network_status: 'confirmed' }])
  })
})
