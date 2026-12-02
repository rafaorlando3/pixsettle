import { createHash } from 'node:crypto'
import type { Ctx } from '../context.js'
import { txLock, withTx } from '../db.js'
import { DomainError } from '../flows/orders.js'

export type ExceptionStatus = 'open' | 'resolved' | 'all'
const operation = 'affiliate_exception_resolve'
const uncertainAttempts = ['broadcast_pending', 'broadcast_sent', 'unknown', 'manual_review']
export const possiblySentAffiliateAttempts = [...uncertainAttempts, 'confirmed']

// O primeiro registro representa replays legados da mesma confirmação ou divergência da mesma revisão.
const incident = `t.entity='affiliate_exception' AND t.to_state<>'resolved' AND NOT EXISTS (
  SELECT 1 FROM state_transitions earlier
  WHERE earlier.entity='affiliate_exception' AND earlier.entity_id=t.entity_id AND earlier.id<t.id
    AND earlier.source=t.source AND earlier.to_state=t.to_state AND lower(earlier.reason)=lower(t.reason)
    AND ((t.source='reconcile' AND t.to_state='affiliate_clawback_needed')
      OR (t.source='apply' AND t.exception_fact_key IS NULL AND earlier.exception_fact_key IS NULL))
)`

const exceptionsFrom = `
  FROM state_transitions t
  JOIN affiliate_commissions c ON c.id=t.entity_id
  LEFT JOIN state_transitions resolution ON resolution.resolved_exception_id=t.id
  WHERE c.merchant_id=$1 AND ${incident}`

export async function exceptionSummary(db: Ctx['db'], merchantId: string) {
  return (await db.query<{ open: number; total: number; oldest_open_at: Date | null }>(
    `SELECT count(*) FILTER (WHERE resolution.id IS NULL)::int AS open, count(*)::int AS total,
            min(t.created_at) FILTER (WHERE resolution.id IS NULL) AS oldest_open_at
     ${exceptionsFrom}`, [merchantId])).rows[0]!
}

export async function listExceptions(db: Ctx['db'], merchantId: string, status: ExceptionStatus, afterId: string, limit: number) {
  const rows = (await db.query<{
    id: string; commission_id: string; reason: string | null; exception_code: string | null; to_state: string; created_at: Date
    commission_status: string; amount_minor: string; usd_units: string; network_status: 'confirmed' | 'not_sent' | 'unknown'
    resolved_at: Date | null; resolved_by: string | null; note: string | null
  }>(
    `SELECT t.id::text AS id, c.id AS commission_id, t.reason, t.to_state, t.created_at,
            coalesce(t.exception_code, CASE WHEN t.source<>'api' THEN t.to_state END) AS exception_code,
            c.status AS commission_status, c.amount_minor::text, c.usd_units::text,
            CASE WHEN (t.source='reconcile' AND t.to_state='affiliate_clawback_needed') OR c.status='settled'
                    OR EXISTS (SELECT 1 FROM settlement_attempts a WHERE a.settlement_id=c.settlement_id AND a.status='confirmed')
                    OR EXISTS (SELECT 1 FROM affiliate_receipts r WHERE r.commission_id=c.id)
                 THEN 'confirmed'
                 WHEN EXISTS (SELECT 1 FROM settlement_attempts a WHERE a.settlement_id=c.settlement_id
                               AND a.status = ANY($5::text[]))
                    OR EXISTS (SELECT 1 FROM settlements s WHERE s.id=c.settlement_id AND s.status IN ('confirmed','manual_review'))
                    OR t.exception_code='withdrawal_in_progress'
                    OR (c.custody='pool' AND (c.released_at IS NOT NULL OR c.status IN ('released','settling'))
                        AND EXISTS (SELECT 1 FROM affiliate_withdrawals w WHERE w.beneficiary_id=c.beneficiary_id
                                    AND w.status IN ('requested','paid','settling','settled')))
                 THEN 'unknown'
                 ELSE 'not_sent' END AS network_status,
            resolution.created_at AS resolved_at, resolution.exception_actor AS resolved_by, resolution.reason AS note
      ${exceptionsFrom} AND t.id>$2::bigint
      AND ($3='all' OR ($3='open' AND resolution.id IS NULL) OR ($3='resolved' AND resolution.id IS NOT NULL))
      ORDER BY t.id LIMIT $4`, [merchantId, afterId, status, limit + 1, uncertainAttempts])).rows
  const page = rows.slice(0, limit)
  return {
    exceptions: page.map(r => ({
      id: r.id, commission_id: r.commission_id, reason: r.reason, exception_code: r.exception_code, to_state: r.to_state, created_at: r.created_at,
      commission_status: r.commission_status, amount_brl: { amount: r.amount_minor, currency: 'BRL', scale: 2 },
      amount_usd: { amount: r.usd_units, currency: 'USD', scale: 6 }, network_status: r.network_status,
      resolution: r.resolved_at ? { resolved_by: r.resolved_by, resolved_at: r.resolved_at, note: r.note } : null,
    })),
    next_after_id: rows.length > limit ? page[page.length - 1]!.id : null,
  }
}

type Resolution = { id: string; resolved_by: string; resolved_at: string; note: string }

export async function resolveException(db: Ctx['db'], merchantId: string, id: string, key: string, actor: string, note: string): Promise<Resolution> {
  const requestHash = createHash('sha256').update(JSON.stringify([id, actor, note])).digest('hex')
  return withTx(db, async tx => {
    const target = (await tx.query<{ entity_id: string; to_state: string }>(
      `SELECT t.entity_id, t.to_state FROM state_transitions t
        JOIN affiliate_commissions c ON c.id=t.entity_id
        WHERE t.id=$2::bigint AND c.merchant_id=$1 AND ${incident}`, [merchantId, id])).rows[0]
    if (!target) throw new DomainError('exception_not_found', 'exceção desconhecida', 404)

    // Mesma chave serializa colisões entre IDs. O índice único arbitra chaves distintas para a mesma exceção.
    await txLock(tx, JSON.stringify([operation, merchantId, key]))
    const prior = (await tx.query<{ request_hash: string; response: Resolution }>(
      `SELECT request_hash, response FROM idempotency_keys WHERE merchant_id=$1 AND operation=$2 AND key=$3`,
      [merchantId, operation, key])).rows[0]
    if (prior) {
      if (prior.request_hash !== requestHash) throw new DomainError('idempotency_conflict', 'mesma Idempotency-Key com exceção ou conteúdo diferente', 409)
      return prior.response
    }
    const { rows } = await tx.query<{ created_at: Date }>(
      `INSERT INTO state_transitions (entity, entity_id, from_state, to_state, source, reason, resolved_exception_id, exception_actor)
       VALUES ('affiliate_exception',$1,$2,'resolved','merchant_review',$3,$4,$5)
       ON CONFLICT (resolved_exception_id) WHERE resolved_exception_id IS NOT NULL DO NOTHING
       RETURNING created_at`, [target.entity_id, target.to_state, note, id, actor])
    if (!rows[0]) throw new DomainError('exception_already_resolved', 'exceção já resolvida', 409)
    const result = { id, resolved_by: actor, resolved_at: rows[0].created_at.toISOString(), note }
    await tx.query(
      `INSERT INTO idempotency_keys (merchant_id, operation, key, request_hash, status_code, response)
       VALUES ($1,$2,$3,$4,200,$5)`, [merchantId, operation, key, requestHash, JSON.stringify(result)])
    return result
  })
}
