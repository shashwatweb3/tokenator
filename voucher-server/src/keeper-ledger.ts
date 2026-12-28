import type { GearApi } from '@gear-js/api'
import { reviewedBankReturn } from './keeper-receipt.ts'
import type { KeeperCharge, StateFile } from './rate-limit.ts'

export type KeeperIdentity = { genesis: string; signer: string; launchpad: string }
export type Refund = { blockHash: string; index: number; amount: string }
export type Receipt = {
	token: string; nonce: number; method: string; txHash: string; blockHash: string; msgId?: string
	fee: string; gasDebit: string; refunds: Refund[]; failed?: true
}
export type ReadReceipt = (charge: KeeperCharge) => Promise<Receipt | null>
export type FinalizedCheckpoint = { hash: string; height: number; nonce: number }
export type ReadFinalized = (prior?: FinalizedCheckpoint) => Promise<FinalizedCheckpoint>
export type ReceiptIntent = Pick<KeeperCharge, 'token' | 'method' | 'nonce' | 'status' | 'txHash' | 'blockHash' | 'msgId'>
export type ReadFinalizedReceipt = (
	charge: ReceiptIntent, prior: FinalizedCheckpoint | undefined, tip: FinalizedCheckpoint
) => Promise<Receipt | null>
export type KeeperBook = {
	version: 1
	identity: KeeperIdentity
	day: string
	closedNonce: number
	finalized?: FinalizedCheckpoint
	entries: (Receipt & { day: string })[]
}

const id = (v: unknown) => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v)
const amount = (v: unknown) => typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v)
const index = (v: number) => Number.isSafeInteger(v) && v >= 0
const method = (v?: string) => ['Graduate', 'Unwind', 'Reconcile', 'BurnDeferredLp'].includes(v ?? '')
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const validDay = (v: string) => typeof v === 'string' && day(Date.parse(v)) === v
const refundKey = (r: Refund) => r.blockHash + '/' + r.index

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error('Keeper receipt or budget mismatch. Reconcile before signing.')
}

export function netCost(r: Receipt) {
	check(amount(r.fee) && amount(r.gasDebit) && Array.isArray(r.refunds))
	let gas = BigInt(r.gasDebit)
	for (const credit of r.refunds) {
		check(id(credit.blockHash) && index(credit.index) && amount(credit.amount) && BigInt(credit.amount) > 0n)
		gas -= BigInt(credit.amount)
	}
	check(gas >= 0n)
	check(r.failed === true
		? r.msgId === undefined && BigInt(r.fee) > 0n && r.gasDebit === '0' && !r.refunds.length
		: r.failed === undefined && id(r.msgId) && BigInt(r.gasDebit) > 0n)
	return BigInt(r.fee) + gas
}

function match(p: KeeperCharge, r: Receipt) {
	check(p.txHash === r.txHash && p.method === r.method && p.token === r.token && p.nonce === r.nonce)
	if (p.status === 'included') {
		check(p.blockHash === r.blockHash && p.msgId === r.msgId)
	} else {
		check(p.status === 'unknown' && (!p.blockHash || p.blockHash === r.blockHash) &&
			(!p.msgId || p.msgId === r.msgId))
	}
}

// A single writer owns the store. Pending estimates never enter either spent total.
// The booking day is UTC at finalized recognition. A later refund belongs to that same day.
export class KeeperLedger {
	private readonly book: KeeperBook

	constructor(private readonly store: StateFile, identity: KeeperIdentity, private readonly now = Date.now) {
		check(store.ok && id(identity.genesis) && id(identity.signer) && id(identity.launchpad))
		const data = store.data
		if (data.keeperBook === undefined) {
			// A legacy pending entry can have provisional debits in either budget. Never guess.
			check(!data.keeperPending.length && data.keeperBudget.spent === '0' && !Object.keys(data.keeperLaunchBudgets).length)
			data.keeperBook = { version: 1, identity, day: day(now()), closedNonce: -1, entries: [] }
		}
		this.book = data.keeperBook
		const b = this.book
		check(b.version === 1 && b.identity.signer === identity.signer && b.identity.genesis === identity.genesis &&
			b.identity.launchpad === identity.launchpad && validDay(b.day) && b.day <= day(now()) &&
			(b.closedNonce === -1 || index(b.closedNonce)) && Array.isArray(b.entries))
		const totals = this.validate(b, data.keeperPending)
		check(data.keeperBudget.spent === String(totals.total) &&
			(data.keeperBudget.day === b.day || (!b.entries.length && data.keeperBudget.day === '')))
		const slots = Object.entries(data.keeperLaunchBudgets)
		check(slots.length === totals.launches.size && slots.every(([token, slot]) =>
			slot.day === b.day && slot.spent === totals.launches.get(token)?.toString()))
	}

	private validate(b: KeeperBook, pending: KeeperCharge[]) {
		const anchor = b.finalized
		if (anchor !== undefined) {
			check(anchor && id(anchor.hash) && index(anchor.height) && index(anchor.nonce) &&
				b.closedNonce < anchor.nonce && pending.every(p => p.nonce >= anchor.nonce))
		}
		const seen = new Set<string>()
		const unique = (key: string) => { check(!seen.has(key)); seen.add(key) }
		const launches = new Map<string, bigint>()
		let total = 0n
		for (const p of [...b.entries, ...pending]) {
			check(id(p.token) && method(p.method) && index(p.nonce) && p.nonce > b.closedNonce)
			unique('nonce/' + p.nonce)
			if (p.txHash !== undefined) { check(id(p.txHash)); unique('tx/' + p.txHash) }
			if (p.blockHash !== undefined) check(id(p.blockHash))
			if (p.msgId !== undefined) { check(id(p.msgId)); unique('msg/' + p.msgId) }
		}
		for (const p of pending) {
			check(index(p.at) && amount(p.cost) && BigInt(p.cost) > 0n && p.observed === undefined)
			check(p.status === 'signing' || p.status === 'unknown' ||
				(p.status === 'included' && id(p.txHash) && id(p.blockHash) && id(p.msgId)))
		}
		for (const r of b.entries) {
			check(validDay(r.day) && r.day <= b.day && id(r.txHash) && id(r.blockHash))
			const cost = netCost(r)
			for (const refund of r.refunds) unique(refundKey(refund))
			if (r.day !== b.day) continue
			total += cost
			launches.set(r.token, (launches.get(r.token) ?? 0n) + cost)
		}
		return { total, launches }
	}

	/** Synchronous commit so an issuer save cannot interleave between the two budgets and journal. */
	save(pending: KeeperCharge[], receipts: Receipt[] = [], finalized = this.book.finalized) {
		const today = day(this.now())
		const data = this.store.data
		const next = { ...this.book, finalized, day: today, entries: [...this.book.entries] }
		try {
			check(this.store.ok && today >= this.book.day)
			for (const old of data.keeperPending) {
				const remaining = pending.find(p => p.nonce === old.nonce)
				if (!remaining) {
					check(receipts.some(r => r.nonce === old.nonce))
					continue
				}
				check(old.token === remaining.token && old.method === remaining.method &&
					old.at === remaining.at && old.cost === remaining.cost)
				if (old.status === 'included') {
					check(remaining.status === 'included' && remaining.txHash === old.txHash &&
						remaining.blockHash === old.blockHash && remaining.msgId === old.msgId)
				}
				if (old.status === 'unknown') {
					check(remaining.status !== 'signing')
					// A late callback can fill a gap, never rewrite or erase evidence.
					if (old.txHash !== undefined) check(remaining.txHash === old.txHash)
					if (old.blockHash !== undefined) check(remaining.blockHash === old.blockHash)
					if (old.msgId !== undefined) check(remaining.msgId === old.msgId)
				}
			}
			for (const r of receipts) {
				const intent = data.keeperPending.find(p => p.txHash === r.txHash)
				check(intent)
				match(intent, r)
				next.entries.push({ ...structuredClone(r), day: today })
			}
			// Keep yesterday for delayed returns. An unresolved older nonce blocks pruning.
			const yesterday = day(Date.parse(today) - 86400000)
			next.entries = next.entries.filter(r => {
				if (r.day >= yesterday) return true
				check(!finalized || r.nonce < finalized.nonce)
				next.closedNonce = Math.max(next.closedNonce, r.nonce)
				return false
			})
			const { total, launches } = this.validate(next, pending)
			Object.assign(this.book, next)
			data.keeperPending = structuredClone(pending)
			Object.assign(data.keeperBudget, { day: today, spent: total.toString() })
			const slots = data.keeperLaunchBudgets
			for (const key of Object.keys(slots)) delete slots[key]
			for (const [key, value] of launches) slots[key] = { day: today, spent: value.toString() }
			this.store.save()
		} catch (error) {
			this.store.ok = false
			throw error
		}
	}

	/** Re-read all included receipts before changing anything. Never send during recovery. */
	async recover(read: ReadReceipt) {
		const receipts: Receipt[] = []
		for (const p of this.store.data.keeperPending) {
			check(p.status === 'included')
			const r = await read(p)
			check(r)
			match(p, r)
			receipts.push(r)
		}
		this.save([], receipts)
	}

	/** Contiguous finalized signer nonces are necessary to establish that no fee was skipped. */
	private checkCoverage(from: number, to: number, entries: { nonce: number }[]) {
		const covered = entries.filter(p => p.nonce >= from && p.nonce < to)
			.sort((a, b) => a.nonce - b.nonce)
		check(to >= from && covered.length === to - from && covered.every((p, i) => p.nonce === from + i))
	}

	async recoverFinalized(readFinalized: ReadFinalized, read: ReadFinalizedReceipt) {
		const prior = this.book.finalized
		const tip = await readFinalized(prior)
		// Legacy journals have no independently checked prefix. Require complete history from nonce zero.
		check(prior || this.book.closedNonce === -1)
		const first = prior?.nonce ?? 0
		const booked = this.book.entries.filter(r => r.nonce >= first)
		const pending = this.store.data.keeperPending
		check([...booked, ...pending].every(p => p.nonce < tip.nonce))
		this.checkCoverage(first, tip.nonce, [...booked, ...pending])
		for (const r of booked) {
			const verified = await read({ ...r, status: r.failed ? 'unknown' : 'included' }, prior, tip)
			check(verified && verified.blockHash === r.blockHash && verified.txHash === r.txHash &&
				verified.msgId === r.msgId && verified.fee === r.fee && verified.gasDebit === r.gasDebit &&
				verified.failed === r.failed && verified.refunds.every(credit =>
					r.refunds.some(old => refundKey(old) === refundKey(credit) && old.amount === credit.amount)))
		}
		const receipts: Receipt[] = []
		for (const p of pending) {
			check(p.status !== 'signing' && id(p.txHash))
			const verified = await read(p, prior, tip)
			check(verified)
			match(p, verified)
			receipts.push(verified)
		}
		this.save([], receipts, tip)
	}

	async verifySigning(nonce: number, readFinalized: ReadFinalized) {
		const prior = this.book.finalized
		check(prior && this.store.ok)
		const tip = await readFinalized(prior)
		check(this.book.finalized === prior && this.store.checkKeeperVolume())
		const pending = this.store.data.keeperPending
		check(pending.every(p => p.status !== 'unknown'))
		this.checkCoverage(prior.nonce, tip.nonce, [...this.book.entries, ...pending])
		if (pending.some(p => p.nonce < tip.nonce)) return false
		// AccountNextIndex and local nonce reservations must agree with the durable journal.
		const outstanding = [...this.book.entries.filter(r => r.nonce >= tip.nonce), ...pending]
		this.checkCoverage(tip.nonce, nonce, outstanding)
		check(outstanding.every(p => p.nonce < nonce))
		// Retain an anchor before any pending nonce so its exact block remains discoverable.
		if (tip.hash !== prior.hash) this.save(pending, [], tip)
		return true
	}

	/** Offline review only. The verifier must independently establish the message-to-return link. */
	async reconcileRefund(api: GearApi, review: Pick<Receipt, 'txHash' | 'msgId' | 'token'> & Refund) {
		const { txHash, msgId } = review
		const entry = this.book.entries.find(r => r.txHash === txHash && r.msgId === msgId)
		check(id(msgId) && entry && this.store.ok && !this.store.data.keeperPending.length &&
			entry.day >= day(Date.parse(day(this.now())) - 86400000))
		const credit = await reviewedBankReturn(api, this.book.identity, entry, review)
		check(this.store.ok && !this.store.data.keeperPending.length && this.book.entries.includes(entry))
		const prior = this.book.entries.flatMap(r => r.refunds).find(r => refundKey(r) === refundKey(credit))
		if (prior) {
			check(entry.refunds.includes(prior) && prior.amount === credit.amount)
			return
		}
		const updated = { ...entry, refunds: [...entry.refunds, credit] }
		netCost(updated)
		this.book.entries[this.book.entries.indexOf(entry)] = updated
		this.save([])
	}
}
