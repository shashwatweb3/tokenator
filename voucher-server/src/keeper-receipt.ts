import type { FinalizedCheckpoint, KeeperIdentity, Receipt, ReceiptIntent, Refund } from './keeper-ledger.ts'
import { hexToU8a, u8aConcat, u8aToHex, u8aEq } from '@polkadot/util'
import { decodeAddress } from '@polkadot/util-crypto'
import type { GearApi } from '@gear-js/api'
import { canVerifyCharge, type KeeperCharge } from './rate-limit.ts'

/** Verify canonical inclusion independently of the submit callback. No balance inference here. */
export async function finalizedInclusion(api: GearApi, signer: Uint8Array, entry: KeeperCharge): Promise<boolean> {
	if (!canVerifyCharge(entry)) return false
	const chain = api.rpc.chain
	const tip = await chain.getHeader(await chain.getFinalizedHead())
	const { block } = await chain.getBlock(entry.blockHash!)
	const height = block.header.number.toNumber()
	if (height > tip.number.toNumber() || block.header.hash.toHex() !== entry.blockHash) return false
	if ((await chain.getBlockHash(height)).toHex() !== entry.blockHash) return false
	return block.extrinsics.some(tx => tx.isSigned && tx.hash.toHex() === entry.txHash &&
		tx.nonce.toNumber() === entry.nonce && u8aEq(decodeAddress(tx.signer.toString()), signer))
}

// The installed Sails builder sends one zero-value Gear message with one ActorId argument.
// Treat incompatible metadata or absent evidence as an accounting stop, never as zero cost.
function requireEvidence(ok: unknown): asserts ok {
	if (!ok) throw new Error('Keeper receipt evidence is incomplete or inconsistent')
}

async function canonicalBlock(api: GearApi, hash: string) {
	const chain = api.rpc.chain
	const tip = await chain.getHeader(await chain.getFinalizedHead())
	const { block } = await chain.getBlock(hash)
	const height = block.header.number.toNumber()
	requireEvidence(block.header.hash.toHex() === hash)
	if (height > tip.number.toNumber()) return null
	requireEvidence((await chain.getBlockHash(height)).toHex() === hash)
	return block
}

async function evidenceAt(api: GearApi, hash: string) {
	const at = await api.at(hash)
	const [events, bank] = await Promise.all([at.query.system.events(), at.query.gearBank.bankAddress()])
	return { events: Array.from(events), bank: bank.toHex() }
}

async function nonceAt(api: GearApi, who: KeeperIdentity, hash: string) {
	const state = await api.at(hash)
	return (await state.query.system.account(who.signer)).nonce.toNumber()
}

export async function readKeeperFinalized(api: GearApi, who: KeeperIdentity, prior?: FinalizedCheckpoint) {
	requireEvidence(api.genesisHash.toHex() === who.genesis)
	const chain = api.rpc.chain
	const hash = (await chain.getFinalizedHead()).toHex()
	const height = (await chain.getHeader(hash)).number.toNumber()
	requireEvidence((await chain.getBlockHash(height)).toHex() === hash)
	if (prior) {
		requireEvidence(prior.height <= height && (await chain.getBlockHash(prior.height)).toHex() === prior.hash &&
			await nonceAt(api, who, prior.hash) === prior.nonce)
	}
	const nonce = await nonceAt(api, who, hash)
	requireEvidence(!prior || nonce >= prior.nonce)
	return { hash, height, nonce }
}

export async function recoverKeeperReceipt(api: GearApi, who: KeeperIdentity, p: ReceiptIntent,
	prior: FinalizedCheckpoint | undefined, tip: FinalizedCheckpoint): Promise<Receipt | null> {
	requireEvidence(api.genesisHash.toHex() === who.genesis && p.txHash && p.nonce < tip.nonce &&
		p.nonce >= (prior?.nonce ?? 0))
	if (p.status === 'included') {
		requireEvidence(p.blockHash)
		const height = (await api.rpc.chain.getHeader(p.blockHash)).number.toNumber()
		requireEvidence(height > (prior?.height ?? 0) && height <= tip.height)
		return readKeeperReceipt(api, who, p)
	}
	requireEvidence(p.status === 'unknown')
	// Find the first finalized height whose account nonce passed the intent. A nonce
	// locates the candidate block only. Exact transaction and event evidence must follow.
	let low = (prior?.height ?? 0) + 1
	let high = tip.height
	requireEvidence(low <= high)
	const chain = api.rpc.chain
	while (low < high) {
		const mid = low + Math.floor((high - low) / 2)
		const hash = (await chain.getBlockHash(mid)).toHex()
		if (await nonceAt(api, who, hash) > p.nonce) high = mid
		else low = mid + 1
	}
	const blockHash = (await chain.getBlockHash(low)).toHex()
	requireEvidence(!p.blockHash || p.blockHash === blockHash)
	return readReceiptInBlock(api, who, p, blockHash)
}

export async function readKeeperReceipt(api: GearApi, who: KeeperIdentity, p: ReceiptIntent): Promise<Receipt | null> {
	requireEvidence(api.genesisHash.toHex() === who.genesis && p.status === 'included' &&
		p.blockHash && p.txHash && p.msgId)
	return readReceiptInBlock(api, who, p, p.blockHash)
}

async function readReceiptInBlock(api: GearApi, who: KeeperIdentity, p: ReceiptIntent, blockHash: string): Promise<Receipt | null> {
	requireEvidence(p.txHash && p.method)
	const block = await canonicalBlock(api, blockHash)
	if (!block) return null
	const txIndex = block.extrinsics.findIndex(tx => tx.hash.toHex() === p.txHash)
	const tx = block.extrinsics[txIndex]
	requireEvidence(tx && tx.isSigned && tx.nonce.toNumber() === p.nonce &&
		u8aToHex(decodeAddress(tx.signer.toString())) === who.signer &&
		tx.method.section === 'gear' && tx.method.method === 'sendMessage')
	const [dest, payload, , value] = tx.method.args
	const expected = u8aConcat(api.registry.createType('String', 'Launchpad').toU8a(),
		api.registry.createType('String', p.method).toU8a(), hexToU8a(p.token))
	requireEvidence(dest.toHex() === who.launchpad && payload.toHex() === u8aToHex(expected) && value.toString() === '0')

	const { events, bank } = await evidenceAt(api, blockHash)
	let fee: string | undefined
	let gasDebit: string | undefined
	let msgId: string | undefined
	let failed = false
	let success = false
	const refunds: Refund[] = []
	for (const [index, { phase, event }] of events.entries()) {
		if (!phase.isApplyExtrinsic || phase.asApplyExtrinsic.toNumber() !== txIndex) continue
		const [a, b, c] = event.data
		switch (event.section + '.' + event.method) {
			case 'system.ExtrinsicFailed':
				requireEvidence(!failed)
				failed = true
				break
			case 'system.ExtrinsicSuccess':
				requireEvidence(!success)
				success = true
				break
			case 'gear.MessageQueued':
				requireEvidence(!msgId && (!p.msgId || a.toHex() === p.msgId) && b.toHex() === who.signer && c.toHex() === who.launchpad)
				msgId = a.toHex()
				break
			case 'transactionPayment.TransactionFeePaid':
				// actual_fee already includes the tip.
				requireEvidence(fee === undefined && a.toHex() === who.signer && c.toString() === tx.tip.toString())
				fee = b.toString()
				requireEvidence(BigInt(fee) >= BigInt(c.toString()))
				break
			case 'balances.Transfer':
				if (a.toHex() === who.signer) {
					requireEvidence(b.toHex() === bank && gasDebit === undefined && BigInt(c.toString()) > 0n)
					gasDebit = c.toString()
				} else if (a.toHex() === bank && b.toHex() === who.signer) {
					requireEvidence(gasDebit !== undefined)
					refunds.push({ blockHash, index, amount: c.toString() })
				}
				break
		}
	}
	requireEvidence(fee !== undefined && success !== failed)
	const fields = { token: p.token, method: p.method, nonce: p.nonce, txHash: p.txHash, blockHash, fee, refunds }
	if (failed) {
		requireEvidence(p.status === 'unknown' && !p.msgId && !msgId && gasDebit === undefined && BigInt(fee) > 0n)
		return { ...fields, gasDebit: '0', failed: true }
	}
	requireEvidence(msgId && gasDebit !== undefined)
	return { ...fields, msgId, gasDebit }
}

/** Offline only. A bank transfer alone cannot identify the source message. The caller must
 * supply an independently reviewed association. Never discover refunds by balance or timing. */
export async function reviewedBankReturn(api: GearApi, who: KeeperIdentity, entry: Readonly<Receipt>,
	review: Pick<Receipt, 'txHash' | 'msgId' | 'token'> & Refund): Promise<Refund> {
	requireEvidence(entry.msgId && review.txHash === entry.txHash && review.msgId === entry.msgId &&
		review.token === entry.token && api.genesisHash.toHex() === who.genesis)
	const source = await canonicalBlock(api, entry.blockHash)
	const returned = await canonicalBlock(api, review.blockHash)
	requireEvidence(source && returned && returned.header.number.toNumber() >= source.header.number.toNumber())
	// A reviewed asynchronous return must be in a later queue execution, never a
	// top-up, an earlier event in the same block or a second credit for a send.
	const { events, bank } = await evidenceAt(api, review.blockHash)
	const record = events[review.index]
	requireEvidence(record?.phase.isApplyExtrinsic)
	const ix = record.phase.asApplyExtrinsic.toNumber()
	const call = returned.extrinsics[ix]?.method
	requireEvidence(call?.section === 'gear' && call.method === 'run')
	if (entry.blockHash === review.blockHash) {
		const sent = source.extrinsics.findIndex(tx => tx.hash.toHex() === entry.txHash)
		requireEvidence(sent >= 0 && ix > sent)
	}
	const event = record.event
	requireEvidence(event.section === 'balances' && event.method === 'Transfer' &&
		event.data[0].toHex() === bank && event.data[1].toHex() === who.signer &&
		event.data[2].toString() === review.amount)
	return { blockHash: review.blockHash, index: review.index, amount: review.amount }
}
