import { expect, it } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'
import { signReceipt, validatePayload, verifyEnvelope, type ReceiptEnvelope } from '../../settlement/src/receipt.js'
import { exceptionSummary, listExceptions, resolveException } from '../src/affiliates/exceptions.js'
import { configureAffiliateJournal, onAffiliatePayoutConfirmed } from '../src/affiliates/journal.js'
import { SimulatedQuoteSource } from '../src/affiliates/quotes.js'
import { createCommission, releaseCommission, voidCommission } from '../src/affiliates/service.js'
import { recordTransition, withTx } from '../src/db.js'
import { setup, settleAll } from './helpers.js'

it('journals one clawback per commission and transaction, including concurrent and historical replays', async () => {
  const { db, ctx, drop, merchantId } = await setup()
  try {
    ctx.affiliates = { quotes: new SimulatedQuoteSource(52000n), settle: false, lockTtlMs: 120_000 }
    await db.query(
      "INSERT INTO affiliate_policies (merchant_id, pool_address) VALUES ($1, '0x00000000000000000000000000000000000000A1')",
      [merchantId],
    )
    async function voidedCommission(sourceEventId: string) {
      const occurredAt = ctx.now()
      const { commission } = await createCommission(ctx, merchantId, {
        sourceEventId, beneficiaryRef: 'afl_aaaaaaaaaaaa', kind: 'affiliate', amountMinor: 5000n, occurredAt,
      })
      await releaseCommission(ctx, merchantId, commission.id, occurredAt)
      const voided = await voidCommission(ctx, merchantId, commission.id, 'order_cancelled', occurredAt)
      expect(voided.payout?.settlement_id).toBeDefined()
      return { id: commission.id, settlement: { id: voided.payout!.settlement_id } }
    }
    const first = await voidedCommission('journal-a')
    const second = await voidedCommission('journal-b')
    const legacyHash = '0x' + 'AB'.repeat(32)
    const newHash = '0x' + 'cd'.repeat(32)
    const legacyId = await withTx(db, async tx => {
      await recordTransition(tx, 'affiliate_exception', first.id, 'voided', 'affiliate_clawback_needed', 'reconcile', legacyHash)
      await recordTransition(tx, 'affiliate_exception', first.id, 'voided', 'affiliate_clawback_needed', 'reconcile', legacyHash.toLowerCase())
      const { rows } = await tx.query<{ id: string }>(
        "SELECT id::text FROM state_transitions WHERE entity='affiliate_exception' AND entity_id=$1 ORDER BY id LIMIT 1",
        [first.id],
      )
      return rows[0]!.id
    })
    const confirm = (settlement: { id: string }, hash: string) =>
      withTx(db, tx => onAffiliatePayoutConfirmed(tx, settlement, hash))

    expect(await exceptionSummary(db, merchantId)).toMatchObject({ open: 1, total: 1 })
    await resolveException(db, merchantId, legacyId, 'review-legacy', 'reviewer', 'Conferência sintética de histórico')
    await confirm(first.settlement, legacyHash.toLowerCase())
    expect(await exceptionSummary(db, merchantId)).toMatchObject({ open: 0, total: 1 })
    const { replays } = await withTx(db, async gate => {
      await gate.query('SELECT id FROM affiliate_commissions WHERE id=$1 FOR UPDATE', [first.id])
      const reconcile = () => withTx(db, async tx => {
        await tx.query("SET LOCAL application_name = 'affiliate-journal-replay'")
        await onAffiliatePayoutConfirmed(tx, first.settlement, newHash)
      })
      const replays = Promise.allSettled([reconcile(), reconcile()])
      await expect.poll(async () => {
        const { rows } = await db.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = 'affiliate-journal-replay'
              AND query LIKE '%FOR UPDATE%' AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0`,
        )
        return rows[0]!.waiting
      }, { timeout: 5000 }).toBe(2)
      return { replays }
    })
    expect(await replays).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    await confirm(second.settlement, newHash)

    const { rows } = await db.query(
      "SELECT entity_id, reason FROM state_transitions WHERE entity='affiliate_exception' AND to_state='affiliate_clawback_needed' ORDER BY id",
    )
    expect(rows).toEqual([
      { entity_id: first.id, reason: legacyHash },
      { entity_id: first.id, reason: legacyHash.toLowerCase() },
      { entity_id: first.id, reason: newHash },
      { entity_id: second.id, reason: newHash },
    ])
    expect(await exceptionSummary(db, merchantId)).toMatchObject({ open: 2, total: 3 })
  } finally {
    await drop()
  }
})

it('reports chain confirmation from a retained receipt after the commission loses its active settlement link', async () => {
  const { db, ctx, chain, drop, merchantId } = await setup()
  try {
    const fixtureKey = '0x0000000000000000000000000000000000000000000000000000000000000001'
    const issuer = privateKeyToAccount(fixtureKey).address
    ctx.cfg.issuer = { id: 'pixsettle-test', address: issuer }
    chain.signReceipt = payload => {
      validatePayload(payload)
      return signReceipt(payload, fixtureKey)
    }
    ctx.affiliates = { quotes: new SimulatedQuoteSource(52000n), settle: true, lockTtlMs: 120_000 }
    configureAffiliateJournal({ settle: true })
    await db.query(
      "INSERT INTO affiliate_policies (merchant_id, pool_address) VALUES ($1, '0x00000000000000000000000000000000000000A1')",
      [merchantId],
    )

    const occurredAt = ctx.now()
    const { commission } = await createCommission(ctx, merchantId, {
      sourceEventId: 'journal-receipt', beneficiaryRef: 'afl_aaaaaaaaaaaa', kind: 'affiliate',
      amountMinor: 5000n, occurredAt,
    })
    await releaseCommission(ctx, merchantId, commission.id, occurredAt)
    await settleAll(ctx, chain)

    expect(chain.mined).toHaveLength(1)
    const confirmed = chain.mined[0]!
    expect(confirmed.status).toBe('success')
    const { rows } = await db.query<{ envelope: ReceiptEnvelope }>(
      'SELECT envelope FROM affiliate_receipts WHERE commission_id=$1', [commission.id],
    )
    expect(rows).toHaveLength(1)
    const { envelope } = rows[0]!
    expect(await verifyEnvelope(envelope, [issuer])).toEqual({ ok: true, recovered: issuer })
    expect(envelope.payload).toMatchObject({
      receipt_type: 'affiliate_commission_payout',
      commission: { id: commission.id },
      settlement: { tx_hash: confirmed.hash, block_number: String(confirmed.block), log_index: 0 },
    })

    // Isola o recibo persistido das outras fontes de evidência consultadas pela listagem.
    await db.query("UPDATE affiliate_commissions SET status='released', settlement_id=NULL WHERE id=$1", [commission.id])
    await withTx(db, tx => recordTransition(
      tx, 'affiliate_exception', commission.id, 'released', 'affiliate_amount_changed', 'apply', 'amount_minor',
    ))
    expect((await listExceptions(db, merchantId, 'open', '0', 100)).exceptions).toMatchObject([
      { commission_id: commission.id, commission_status: 'released', network_status: 'confirmed' },
    ])
  } finally {
    configureAffiliateJournal({ settle: false })
    await drop()
  }
})
