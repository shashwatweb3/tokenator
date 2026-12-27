import { encodeAddress } from '@polkadot/util-crypto'
import { finalizedInclusion } from '../src/keeper-receipt.ts'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateFile, type KeeperCharge, DailyBudget, KeyedDailyBudget } from '../src/rate-limit.ts'
import { MockLaunchpad, keeperFor, VARA, tok } from './keeper-mock.ts'

function file() {
	return join(mkdtempSync(join(tmpdir(), 'journal-')), 'state.json')
}

test('a lost state file cannot silently recreate an empty or stale volume', () => {
	const path = file()
	const store = StateFile.forService(path, true, true, true)
	unlinkSync(path)
	assert.throws(() => store.save())
	assert.equal(store.ok, false)
})

test('an uncertain submission stays recorded through flat reads and blocks more signing', async () => {
	const lp = new MockLaunchpad()
	const token = lp.add(1, { state: 'Ready' })
	lp.outcome = () => 'stall'
	let saved: KeeperCharge[] = []
	const { keeper } = keeperFor(lp, { submitTimeoutMs: 15, persistAccounting: p => { saved = p } }, undefined,
		{ finalizedInclusion: async () => false })
	await keeper.tick(1000)
	await keeper.idle()
	lp.launches.get(token)!.state = 'Graduated'
	lp.add(2, { state: 'Ready' })
	await keeper.tick(1001)
	await keeper.idle()
	assert.equal(saved[0]?.token, token)
	assert.equal(saved[0]?.status, 'unknown')
	assert.equal(lp.calls.filter(c => c.sent).length, 1)
	assert.match(keeper.problems().join(' '), /reconciliation/)
})

test('included transactions survive flat reads and restart until metered and finalized', async () => {
	const path = file()
	const store = StateFile.forService(path, true, true, true)
	const lp = new MockLaunchpad()
	const token = lp.add(1, { state: 'Ready' })
	let balance = 10000n * VARA
	let final = false
	const verify = async (p: KeeperCharge) => final && p.txHash === tok(0) && p.blockHash === tok(111)
	const old = lp.port.bind(lp)
	lp.port = () => {
		const port = old()
		const build = port.functions.Graduate
		port.functions.Graduate = t => {
			const tx = build(t)
			const send = tx.signAndSend
			tx.signAndSend = async () => ({ ...await send(), txHash: tok(0), blockHash: tok(111) })
			return tx
		}
		return port
	}
	const { keeper } = keeperFor(lp, {
		budget: new DailyBudget(500n * VARA, store.data.keeperBudget),
		launchBudget: new KeyedDailyBudget(100n * VARA, store.data.keeperLaunchBudgets),
		persistAccounting: pending => { store.data.keeperPending = pending; store.save() },
	}, balance, { balance: async () => balance, finalizedInclusion: verify })
	await keeper.tick(1000)
	await keeper.idle()
	lp.launches.get(token)!.state = 'Graduated'
	await keeper.tick(1001)
	assert.equal(store.data.keeperPending.length, 1)
	balance -= VARA
	await keeper.tick(1002)
	assert.equal(store.data.keeperPending[0]?.observed, VARA.toString())
	await assert.rejects(StateFile.recoverKeeper(path, true, false, verify), /reconcil/i)
	final = true
	const recovered = await StateFile.recoverKeeper(path, true, false, verify)
	assert.deepEqual(recovered.data.keeperPending, [])
	assert.equal(recovered.data.keeperBudget.spent, VARA.toString())
	assert.equal(recovered.data.keeperLaunchBudgets[token].spent, VARA.toString())
	assert.equal((await StateFile.recoverKeeper(path, true, false, verify)).data.keeperBudget.spent, VARA.toString())
})

test('production rejects malformed journal fields without rewriting evidence', () => {
	const path = file()
	const s = StateFile.forService(path, true, true, true)
	for (const entry of [{token: tok(1), nonce: 1, cost: '1', at: 1, observed: '-1'}, {token: '', nonce: 1, cost: '1', at: 1}]) {
		const bytes = JSON.stringify({...s.data, keeperPending:[entry]})
		writeFileSync(path, bytes)
		assert.throws(() => StateFile.forService(path, true, false, true), /persistent budget/)
		assert.equal(readFileSync(path, 'utf8'), bytes)
	}
})


test('receipt requires canonical finality, a signed extrinsic, signer, nonce and hash', async () => {
	const entry: KeeperCharge = {token:tok(1), nonce:7, cost:'8', at:1, status:'included', observed:'3', txHash:tok(2), blockHash:tok(3)}
	const signer = new Uint8Array(32)
	let height = 9
	let canonical = tok(3)
	const tx = { isSigned:true, hash:{ toHex:()=>tok(2) }, nonce:{toNumber:()=>7}, signer:{ toString:()=>encodeAddress(signer, 42) } }
	const api = {rpc:{chain:{
		getFinalizedHead: async () => tok(4),
		getHeader: async () => ({number:{toNumber:()=>height}}),
		getBlock: async () => ({block:{header:{number:{toNumber:()=>10}, hash:{toHex:()=>tok(3)}}, extrinsics:[tx]}}),
		getBlockHash: async () => ({toHex:()=>canonical}),
	}}} as unknown as Parameters<typeof finalizedInclusion>[0]
	assert.equal(await finalizedInclusion(api, signer, entry), false)
	height = 10
	assert.equal(await finalizedInclusion(api, signer, entry), true)
	for (const patch of [{nonce:8}, {txHash:tok(8)}, {blockHash:tok(9)}, {observed:'0'}]) {
		assert.equal(await finalizedInclusion(api, signer, {...entry,...patch}), false)
	}
	assert.equal(await finalizedInclusion(api, new Uint8Array(32).fill(1), entry), false)
	canonical = tok(5)
	assert.equal(await finalizedInclusion(api, signer, entry), false)
	canonical = tok(3)
	tx.isSigned = false
	assert.equal(await finalizedInclusion(api, signer, entry), false)
})

test('a late inclusion after timeout retires only after both debit and finality without resubmitting', async () => {
	const lp = new MockLaunchpad()
	const token = lp.add(1, { state: 'Ready' })
	let balance = 10000n * VARA
	let saved: KeeperCharge[] = []
	let release!: () => void
	const gate = new Promise<void>(resolve => { release = resolve })
	const build = lp.port.bind(lp)
	lp.port = () => {
		const port = build()
		const graduate = port.functions.Graduate
		port.functions.Graduate = t => {
			const tx = graduate(t)
			const send = tx.signAndSend
			tx.signAndSend = async () => {
				const included = await send()
				await gate
				return { ...included, txHash: tok(0), blockHash: tok(15) }
			}
			return tx
		}
		return port
	}
	let finalized = false
	const { keeper } = keeperFor(lp, {
		submitTimeoutMs: 25, persistAccounting: p => { saved = p },
	}, balance, { balance: async () => balance, finalizedInclusion: async p => finalized && p.blockHash === tok(15) })
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(saved[0]?.status, 'unknown')
	lp.launches.get(token)!.state = 'Graduated'
	balance -= VARA
	await keeper.tick(1001)
	release()
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(saved[0]?.status, 'included')
	await keeper.tick(1002)
	assert.equal(saved[0]?.observed, VARA.toString())
	finalized = true
	await keeper.tick(1003)
	assert.deepEqual(saved, [])
	assert.equal(lp.node.included.length, 1)
})

test('a process exiting after its pre-sign save leaves a blocking journal', async () => {
	const path = file()
	const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
		import { StateFile } from './src/rate-limit.ts'
		const store = StateFile.forService(process.argv[1], true, true, true)
		store.data.keeperPending = [{token:'0x'+'01'.repeat(32),nonce:9,cost:'100',at:1,status:'signing'}]
		store.save()
		process.exit(17)
	`, path])
	assert.equal(child.status, 17, child.stderr.toString())
	await assert.rejects(StateFile.recoverKeeper(path, true, true, async () => true), /reconcil/i)
	assert.equal(JSON.parse(readFileSync(path, 'utf8')).keeperPending[0].nonce, 9)
})
