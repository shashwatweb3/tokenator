import { test } from 'node:test'
import { healthProblems } from '../src/app.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GearApi } from '@gear-js/api'
import { DailyBudget, KeyedDailyBudget, StateFile, type KeeperCharge } from '../src/rate-limit.ts'
import { KeeperLedger, netCost, type Receipt, type ReadFinalizedReceipt, type ReadReceipt } from '../src/keeper-ledger.ts'
import { readKeeperFinalized, readKeeperReceipt, recoverKeeperReceipt } from '../src/keeper-receipt.ts'
import { MockLaunchpad, keeperFor, tok, VARA } from './keeper-mock.ts'

const who = { genesis: tok(100), launchpad: tok(101), signer: tok(102) }
const bank = tok(103)
const intent = (nonce = 7): KeeperCharge => ({
	token: tok(nonce), nonce, method: 'Graduate', at: 100, cost: '900', status: 'included',
	blockHash: tok(50), msgId: tok(nonce + 200), txHash: tok(nonce + 300),
})
const receipt = (p: KeeperCharge, gasDebit = '500'): Receipt => ({
	token: p.token, method: p.method!, nonce: p.nonce, txHash: p.txHash!,
	blockHash: p.blockHash!, msgId: p.msgId!, gasDebit, fee: '12', refunds: [],
})

function open(path = join(mkdtempSync(join(tmpdir(), 'keeper-book-')), 'state.json'), now = () => 100) {
	const store = new StateFile(path, () => {}, { requireKeeper: true, receiptMode: true })
	const ledger = new KeeperLedger(store, who, now)
	return { ledger, store, path, data: store.data }
}

function fixture() {
	const p = intent()
	const hex = (s: string) => ({ toHex: () => s, toString: () => s })
	const n = (v: number) => ({ toNumber: () => v })
	const codec = (s: string) => Buffer.concat([Buffer.from([s.length * 4]), Buffer.from(s)])
	const payload = Buffer.concat([codec('Launchpad'), codec('Graduate'), Buffer.from(p.token.slice(2), 'hex')])
	const tx = {
		isSigned: true, nonce: n(p.nonce), signer: who.signer, hash: hex(p.txHash!), tip: 2,
		method: { section: 'gear', method: 'sendMessage', args: [hex(who.launchpad), hex('0x' + payload.toString('hex')), 5, 0] },
	}
	const event = (ix: number, section: string, method: string, ...data: (string | number)[]) => ({
		phase: { isApplyExtrinsic: true, asApplyExtrinsic: n(ix) },
		event: { section, method, data: data.map(v => hex(String(v))) },
	})
	const events = [
		event(0, 'balances', 'Transfer', bank, who.signer, 400),
		event(1, 'balances', 'Transfer', who.signer, bank, 500),
		event(1, 'gear', 'MessageQueued', p.msgId!, who.signer, who.launchpad),
		event(1, 'transactionPayment', 'TransactionFeePaid', who.signer, 12, 2),
		event(1, 'balances', 'Transfer', bank, who.signer, 40),
		event(1, 'system', 'ExtrinsicSuccess'),
		event(2, 'balances', 'Transfer', tok(99), who.signer, 100),
		event(2, 'balances', 'Transfer', bank, who.signer, 70),
	]
	const chain = {
		getFinalizedHead: async () => hex(tok(55)),
		getHeader: async () => ({ number: n(55) }),
		getBlockHash: async (height: number) => hex(tok(height)),
		getBlock: async (hash: string) => ({ block: {
			header: { number: n(Number(BigInt(hash))), hash: hex(hash) },
			extrinsics: [{ hash: hex(tok(0)) }, tx, { method: { section: 'gear', method: 'run' } }],
		} }),
	}
	const api = {
		genesisHash: hex(who.genesis), rpc: { chain },
		registry: { createType: (_: string, s: string) => ({ toU8a: () => codec(s) }) },
		at: async (hash: string) => ({ query: { system: { events: async () => events,
			account: async () => ({ nonce: n(Number(BigInt(hash)) < 50 ? 7 : 8) }) }, gearBank: { bankAddress: async () => hex(bank) } } }),
	} as unknown as GearApi
	return { api, chain, events, p, tx }
}

test('only the matching finalized extrinsic charges gas and fee including tip exactly once', async () => {
	const { api, p, chain } = fixture()
	chain.getHeader = async () => ({ number: { toNumber: () => 49 } })
	assert.equal(await readKeeperReceipt(api, who, p), null)
	chain.getHeader = async () => ({ number: { toNumber: () => 50 } })
	const r = await readKeeperReceipt(api, who, p)
	assert.ok(r)
	assert.equal(netCost(r), 472n)
	assert.deepEqual(r.refunds, [{ blockHash: tok(50), index: 4, amount: '40' }])
})

test('receipt refuses wrong chain, signer, launch, method, nonce, message and orphaned inclusion', async () => {
	const { api, p, chain } = fixture()
	for (const patch of [{ signer: tok(88) }, { genesis: tok(88) }, { launchpad: tok(88) }]) {
		await assert.rejects(readKeeperReceipt(api, { ...who, ...patch }, p))
	}
	for (const patch of [{ token: tok(88) }, { method: 'Unwind' }, { nonce: 2 }, { txHash: tok(88) }, { msgId: tok(88) }]) {
		await assert.rejects(readKeeperReceipt(api, who, { ...p, ...patch }))
	}
	chain.getBlockHash = async () => ({ toHex: () => tok(77), toString: () => tok(77) })
	await assert.rejects(readKeeperReceipt(api, who, p))
})

test('missing or repeated debit, transaction fee or message cannot settle the intent', async () => {
	for (const i of [1, 2, 3]) {
		const { api, events, p } = fixture()
		events.push(events[i])
		await assert.rejects(readKeeperReceipt(api, who, p))
		events.pop()
		events.splice(i, 1)
		await assert.rejects(readKeeperReceipt(api, who, p))
	}
})

test('delayed reviewed bank credit refunds only its launch, survives restart and cannot be reused', async () => {
	const { api, p } = fixture()
	const { ledger, path, data } = open()
	const other = intent(8)
	ledger.save([p, other])
	const r = await readKeeperReceipt(api, who, p)
	assert.ok(r)
	ledger.save([], [r, receipt(other, '300')])
	const credit = { txHash: r.txHash, msgId: r.msgId, token: p.token, blockHash: tok(51), index: 7, amount: '70' }
	for (const patch of [{ token: other.token }, { amount: '90' }, { blockHash: tok(49) }, { blockHash: tok(56) },
		{ index: 6, amount: '100' }, { msgId: other.msgId! }]) {
		await assert.rejects(ledger.reconcileRefund(api, { ...credit, ...patch }))
	}
	await ledger.reconcileRefund(api, credit)
	assert.equal(data.keeperBudget.spent, '714')
	assert.equal(data.keeperLaunchBudgets[p.token].spent, '402')
	assert.equal(data.keeperLaunchBudgets[other.token].spent, '312')
	const again = open(path)
	await again.ledger.reconcileRefund(api, credit)
	assert.equal(again.data.keeperBudget.spent, '714')
	await assert.rejects(again.ledger.reconcileRefund(api, { ...credit,
		msgId: other.msgId!, token: other.token, txHash: other.txHash! }))
})

test('bank returns cannot consume fees or restore a different UTC day', async () => {
	const { api, p } = fixture()
	let now = 100
	const { ledger, data } = open(undefined, () => now)
	ledger.save([p])
	ledger.save([], [receipt(p, '90')])
	const credit = { txHash: p.txHash!, msgId: p.msgId!, token: p.token, blockHash: tok(51), index: 7, amount: '70' }
	now += 86400000
	const next = intent(8)
	ledger.save([next])
	ledger.save([], [receipt(next)])
	await ledger.reconcileRefund(api, credit)
	await assert.rejects(ledger.reconcileRefund(api, { ...credit, blockHash: tok(52) }))
	assert.equal(data.keeperBudget.spent, '512')
	assert.equal(data.keeperLaunchBudgets[p.token], undefined)
	assert.equal(netCost(data.keeperBook!.entries[0]), 32n)
})

test('restart settles every included entry in one save or leaves the original journal intact', async () => {
	const { ledger, path } = open()
	const pending = [intent(), intent(8)]
	ledger.save(pending)
	const original = readFileSync(path)
	await assert.rejects(open(path).ledger.recover(async p => p.nonce === 8 ? null : receipt(p)))
	assert.deepEqual(readFileSync(path), original)
	const restored = open(path)
	await restored.ledger.recover(async p => receipt(p))
	assert.equal(restored.data.keeperBudget.spent, '1024')
	assert.deepEqual(restored.data.keeperPending, [])
	const again = open(path)
	await again.ledger.recover(async () => assert.fail('already settled'))
	assert.equal(again.data.keeperBudget.spent, '1024')
	assert.throws(() => again.ledger.save([intent()]))
})

test('reject missing, mismatched and duplicate ledger evidence before rewriting it', async () => {
	const { ledger, data, path } = open()
	ledger.save([intent()])
	ledger.save([], [receipt(intent())])
	const book = data.keeperBook!
	for (const patch of [
		{ keeperPending: undefined }, { keeperBook: undefined },
		{ keeperBook: { ...book, identity: { ...who, genesis: tok(98) } } },
		{ keeperBook: { ...book, entries: [...book.entries, ...book.entries] } },
		{ keeperLaunchBudgets: {} }, { keeperBudget: { day: book.day, spent: '511' } },
	]) {
		const bytes = JSON.stringify({ ...data, ...patch })
		writeFileSync(path, bytes)
		assert.throws(() => open(path))
		assert.equal(readFileSync(path, 'utf8'), bytes)
	}
})

test('an unknown, pre-sign or legacy proportional charge needs review and cannot disappear', async () => {
	for (const status of ['signing', 'unknown'] as const) {
		const { ledger, path } = open()
		ledger.save([{ ...intent(), status, txHash: undefined, msgId: undefined, blockHash: undefined }])
		const bytes = readFileSync(path)
		await assert.rejects(open(path).ledger.recover(async () => assert.fail('cannot verify')))
		assert.throws(() => ledger.save([]))
		assert.deepEqual(readFileSync(path), bytes)
	}
	const { ledger } = open()
	assert.throws(() => ledger.save([{ ...intent(), observed: '15' }]))
})

test('volume loss or replacement before settlement stops the writer', () => {
	for (const lost of [false, true]) {
		const { ledger, path, store } = open()
		ledger.save([intent()])
		if (lost) unlinkSync(path)
		else writeFileSync(path, 'replaced')
		assert.throws(() => ledger.save([], [receipt(intent())]))
		assert.equal(store.ok, false)
		if (!lost) assert.equal(readFileSync(path, 'utf8'), 'replaced')
	}
})

function service(read: ReadReceipt, budgetLimit = 100n * VARA, delay?: Promise<void>, verifySigning?: (nonce: number) => Promise<boolean>) {
	const { ledger, data, store, path } = open()
	const lp = new MockLaunchpad()
	const a = lp.add(1, { state: 'Ready' })
	const b = lp.add(2, { state: 'Ready' })
	const original = lp.port.bind(lp)
	lp.port = () => {
		const port = original()
		const build = port.functions.Graduate
		port.functions.Graduate = token => {
			const tx = build(token)
			tx.transactionFee = async () => 500n
			const send = tx.signAndSend
			tx.signAndSend = async () => {
				assert.ok(data.keeperPending.some(p => p.token === token && p.status === 'signing'))
				const included = await send()
				if (delay) await delay
				return { ...included, txHash: tx.extrinsic!.hash.toHex(),
					blockHash: tok(50), msgId: tok(token === a ? 41 : 42) }
			}
			return tx
		}
		return port
	}
	let balance = 1000n * VARA
	const { keeper } = keeperFor(lp, {
		budget: new DailyBudget(budgetLimit, data.keeperBudget, undefined, () => 100),
		launchBudget: new KeyedDailyBudget(50n * VARA, data.keeperLaunchBudgets, undefined, () => 100),
		persistAccounting: (pending, receipts) => ledger.save(pending, receipts),
		budgetAvailable: () => store.ok, now: () => 100, submitTimeoutMs: delay ? 80 : 5000,
	}, balance, { readReceipt: read, verifySigning, balance: async () => balance })
	return { lp, keeper, a, b, data, path, setBalance: (n: bigint) => { balance = n } }
}

test('overlapping launches settle out of order by exact receipt despite a balance drop and unrelated top-up', async () => {
	let final = false
	const s = service(async p => p.token === tok(2) ? receipt(p, '150') : final ? receipt(p, '800') : null)
	const { keeper, a, b, data, lp } = s
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(data.keeperPending.length, 2)
	assert.ok(data.keeperPending.every(p => p.status === 'included' && p.method === 'Graduate'))
	lp.launches.get(b)!.state = 'Graduated'
	s.setBalance(960n * VARA)
	await keeper.tick(1001)
	await keeper.idle()
	assert.equal(data.keeperBudget.spent, '162')
	assert.equal(data.keeperLaunchBudgets[b].spent, '162')
	assert.equal(data.keeperPending[0].token, a)
	assert.equal(lp.node.included.length, 2)
	lp.launches.get(a)!.state = 'Graduated'
	s.setBalance(1100n * VARA)
	final = true
	await keeper.tick(1002)
	assert.equal(data.keeperBudget.spent, '974')
	assert.equal(data.keeperLaunchBudgets[a].spent, '812')
	assert.equal(keeper.status().unsettled, 0)
	assert.equal(open(s.path).data.keeperBudget.spent, '974')
})

test('fee reservations cover pending launches before and after inclusion', async () => {
	const { lp, data, keeper } = service(async () => null, 15n * VARA + 100n)
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(data.keeperPending.length, 1)
	assert.equal(data.keeperPending[0].cost, String(7500000000000n + 500n + 10n))
	await keeper.tick(1001)
	await keeper.idle()
	assert.equal(lp.node.included.length, 1)
	assert.equal(data.keeperBudget.spent, '0')
})

test('finality errors preserve both records, block readiness and recover without a second send', async () => {
	let offline = true
	const { keeper, lp, data, a, b } = service(async p => {
		if (offline && p.token === tok(2)) throw new Error('archive unavailable')
		return receipt(p)
	})
	await keeper.tick(1000)
	await keeper.idle()
	await assert.rejects(keeper.tick(1001), /archive unavailable/)
	assert.equal(data.keeperPending.length, 2)
	assert.equal(keeper.status().canSend, false)
	assert.match(keeper.problems().join(' '), /reconciliation/)
	offline = false
	for (const token of [a, b]) lp.launches.get(token)!.state = 'Graduated'
	await keeper.tick(1002)
	assert.equal(data.keeperBudget.spent, '1024')
	assert.equal(lp.node.included.length, 2)
	assert.equal(keeper.status().unsettled, 0)
})

test('idle state loss is detected before the next save and a replacement cannot re-enable the writer', () => {
	const { store, path } = open()
	assert.equal(store.checkKeeperVolume(), true)
	const previous = readFileSync(path)
	unlinkSync(path)
	assert.equal(store.checkKeeperVolume(), false)
	writeFileSync(path, previous)
	assert.equal(store.checkKeeperVolume(), false)
})

test('delayed credit excludes a transfer from another extrinsic and an expired review', async () => {
	let now = 100
	const { ledger, data } = open(undefined, () => now)
	const { api, p } = fixture()
	const r = await readKeeperReceipt(api, who, p)
	assert.ok(r)
	ledger.save([p])
	ledger.save([], [r])
	const binding = { txHash: r.txHash, msgId: r.msgId, token: r.token, blockHash: tok(50), index: 0, amount: '400' }
	await assert.rejects(ledger.reconcileRefund(api, binding))
	now += 2 * 86400000
	await assert.rejects(ledger.reconcileRefund(api, { ...binding, index: 7, amount: '70' }))
	assert.equal(data.keeperBudget.spent, '472')
})

test('late callback after timeout remains bound to the pre-sign intent through exact receipt recovery', async () => {
	let release!: () => void
	const delay = new Promise<void>(resolve => { release = resolve })
	const { lp, a, b, data, path, keeper } = service(async () => null, 100n * VARA, delay)
	lp.launches.get(b)!.state = 'Graduated'
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(data.keeperPending[0].status, 'unknown')
	assert.equal(keeper.status().canSend, false)
	await assert.rejects(open(path).ledger.recover(async () => assert.fail('unknown must stay blocked')))
	await keeper.tick(1001)
	assert.equal(lp.node.included.length, 1)
	release()
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(data.keeperPending[0].status, 'included')
	assert.equal(data.keeperPending[0].msgId, tok(41))
	await keeper.tick(1002)
	assert.equal(lp.node.included.length, 1)
	const restart = open(path)
	await restart.ledger.recover(async p => receipt(p, '337'))
	assert.equal(restart.data.keeperLaunchBudgets[a].spent, '349')
	assert.equal(restart.data.keeperBudget.spent, '349')
	assert.equal(restart.data.keeperPending.length, 0)
})

test('mismatched late transaction identity cannot silently replace an unknown hash', () => {
	const { ledger, path } = open()
	const p = intent()
	ledger.save([{ ...p, status: 'unknown', blockHash: undefined, msgId: undefined }])
	const before = readFileSync(path)
	assert.throws(() => ledger.save([{ ...p, txHash: tok(1234) }]))
	assert.deepEqual(readFileSync(path), before)
})

test('4.3 stale checkpoint refuses an unexplained finalized nonce without rewriting the file', async () => {
	const { ledger, path, data } = open()
	const p = intent()
	ledger.save([p])
	ledger.save([], [receipt(p)], { hash: tok(55), height: 55, nonce: 8 })
	const bytes = readFileSync(path)
	const live = async () => ({ hash: tok(56), height: 56, nonce: 9 })
	await assert.rejects(open(path).ledger.recoverFinalized(live, async () => assert.fail('missing intent')))
	await assert.rejects(ledger.verifySigning(9, live))
	assert.deepEqual(readFileSync(path), bytes)
	assert.equal(data.keeperBudget.spent, '512')
})

test('4.3 restart books an exact finalized fee-only failure once and leaves other credits unbooked', async () => {
	const { api, p, events, chain } = fixture()
	const unknown = { ...p, status: 'unknown' as const, blockHash: undefined, msgId: undefined }
	const failed = { ...events[5], event: { section: 'system', method: 'ExtrinsicFailed', data: [] } }
	events.splice(1, 5, events[3], failed)
	const old = { hash: tok(49), height: 49, nonce: 7 }
	const { ledger, path } = open()
	ledger.save([unknown], [], old)
	const readTip = () => readKeeperFinalized(api, who, old)
	const tip = await readTip()
	assert.equal(tip.nonce, 8)
	for (const patch of [{ txHash: tok(98) }, { token: tok(98) }, { method: 'Unwind' }, { txHash: undefined }]) {
		await assert.rejects(recoverKeeperReceipt(api, who, { ...unknown, ...patch }, old, tip))
	}
	const originalHash = chain.getBlockHash
	chain.getBlockHash = async height => originalHash(height === 49 ? 48 : height)
	await assert.rejects(readTip())
	chain.getBlockHash = originalHash
	const read: ReadFinalizedReceipt = (entry, prior, head) => recoverKeeperReceipt(api, who, entry, prior, head)
	const missing = events.splice(1, 1)[0]
	const before = readFileSync(path)
	await assert.rejects(open(path).ledger.recoverFinalized(readTip, read))
	assert.deepEqual(readFileSync(path), before)
	events.splice(1, 0, missing)
	const recovered = open(path)
	await recovered.ledger.recoverFinalized(readTip, read)
	assert.equal(recovered.data.keeperBudget.spent, '12')
	assert.equal(recovered.data.keeperLaunchBudgets[p.token].spent, '12')
	assert.deepEqual(recovered.data.keeperPending, [])
	const [r] = recovered.data.keeperBook!.entries
	assert.equal(r.failed, true)
	assert.equal(r.msgId, undefined)
	assert.deepEqual(r.refunds, [])
	const after = readFileSync(path)
	await open(path).ledger.recoverFinalized(prior => readKeeperFinalized(api, who, prior),
		async () => assert.fail('fee already booked'))
	assert.deepEqual(readFileSync(path), after)
})

test('4.3 signing defers for known unbooked finality and checks the exact next nonce', async () => {
	const { ledger, data } = open()
	const old = { hash: tok(49), height: 49, nonce: 7 }
	const head = { hash: tok(50), height: 50, nonce: 8 }
	const p = intent()
	ledger.save([p], [], old)
	assert.equal(await ledger.verifySigning(8, async () => head), false)
	ledger.save([], [receipt(p)])
	await assert.rejects(ledger.verifySigning(9, async () => head))
	assert.equal(await ledger.verifySigning(8, async () => head), true)
	assert.deepEqual(data.keeperBook!.finalized, head)
})

test('4.3 keeper blocks submission and readiness on integrity failure', async () => {
	let checks = 0
	const s = service(async () => assert.fail('nothing submitted'), 100n * VARA, undefined, async () => {
		checks++
		throw new Error('unexplained finalized nonce')
	})
	await s.keeper.tick(1000)
	await s.keeper.idle()
	assert.equal(checks, 1)
	assert.equal(s.lp.node.included.length, 0)
	assert.deepEqual(s.data.keeperPending, [])
	assert.equal(s.keeper.status().canSend, false)
})

test('4.3 concurrent sends see each preceding durable signing intent before taking a nonce', async () => {
	const checked: number[] = []
	const s = service(async () => null, 100n * VARA, undefined, async nonce => {
		const onDisk = JSON.parse(readFileSync(s.path, 'utf8'))
		assert.deepEqual(onDisk.keeperPending.map((p: KeeperCharge) => p.nonce), checked)
		checked.push(nonce)
		return true
	})
	const first = s.lp.node.nextIndex()
	await s.keeper.tick(1000)
	await s.keeper.idle()
	assert.deepEqual(checked, [first, first + 1])
	assert.equal(s.lp.node.included.length, 2)
})

test('4.4D readiness distinguishes suspended reconciliation from insufficient funds', async () => {
	const blocked = service(async () => null, 100n * VARA, undefined, async () => {
		throw new Error('finalized checkpoint conflict')
	})
	const poor = service(async () => null)
	poor.setBalance(0n)
	for (const { keeper } of [blocked, poor]) {
		await keeper.tick(1000)
		await keeper.idle()
		const status = keeper.status()
		assert.equal(status.canSend, false)
		const reasons = healthProblems('keeper', {
			connected: true, keeperTickAgeMs: 0, keeperMs: 6000,
			keeperCanSend: status.canSend, keeperProblems: status.problems,
		}).join(' ')
		if (keeper === blocked.keeper) {
			assert.match(reasons, /reconciliation/)
			assert.doesNotMatch(reasons, /top it up/)
		} else {
			assert.match(reasons, /top it up/)
			assert.doesNotMatch(reasons, /reconciliation/)
		}
	}
})

test('recovery evidence pins every known identity while a submission is uncertain', () => {
	for (const patch of [{ blockHash: tok(999) }, { msgId: tok(999) }, { blockHash: undefined }, { msgId: undefined }]) {
		const { ledger, path, store } = open()
		const p = { ...intent(), status: 'unknown' as const }
		ledger.save([p])
		const before = readFileSync(path)
		assert.throws(() => ledger.save([{ ...p, ...patch }]))
		assert.equal(store.ok, false)
		assert.deepEqual(readFileSync(path), before)
	}
})

test('recovery evidence rejects an invalid partial block hash before restart can use it', () => {
	const { ledger, path } = open()
	ledger.save([{ ...intent(), status: 'unknown', blockHash: undefined }])
	const doc = JSON.parse(readFileSync(path, 'utf8'))
	doc.keeperPending[0].blockHash = ''
	writeFileSync(path, JSON.stringify(doc))
	const before = readFileSync(path)
	assert.throws(() => open(path))
	assert.deepEqual(readFileSync(path), before)
})

test('recovery evidence handles delayed enrichment and two-day rollover without duplicate charges', async () => {
	let now = Date.UTC(2026, 0, 1, 23, 59)
	const { ledger, path } = open(undefined, () => now)
	const first = intent(7), second = intent(8)
	const prior = { hash: tok(49), height: 49, nonce: 7 }
	ledger.save([{ ...first, status: 'unknown', msgId: undefined }], [], prior)
	ledger.save([first])
	ledger.save([], [receipt(first)], { hash: tok(50), height: 50, nonce: 8 })
	ledger.save([{ ...second, status: 'unknown', blockHash: undefined, msgId: undefined }])
	now += 2 * 86400000
	const tip = { hash: tok(53), height: 53, nonce: 9 }
	const fresh = open(path, () => now)
	await fresh.ledger.recoverFinalized(async () => tip, async () => ({ ...receipt(second), blockHash: tip.hash }))
	const again = open(path, () => now)
	await again.ledger.recoverFinalized(async () => tip, async () => assert.fail('already booked'))
	assert.equal(again.data.keeperBook!.closedNonce, 7)
	assert.deepEqual(again.data.keeperBook!.entries.map(r => r.nonce), [8])
	assert.deepEqual(Object.keys(again.data.keeperLaunchBudgets), [second.token])
	assert.equal(again.data.keeperBudget.spent, '512')
	assert.equal(await again.ledger.verifySigning(9, async () => tip), true)
})
