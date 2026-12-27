import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DailyBudget, KeyedDailyBudget } from '../src/rate-limit.ts'
import { MockLaunchpad, VARA, keeperFor } from './keeper-mock.ts'

for (const early of [false, true]) {
	test(`charge a launch once when a debit is read ${early ? 'before' : 'after'} inclusion notification`, async () => {
		let balance = 10_000n * VARA
		const lp = new MockLaunchpad()
		const token = lp.add(1, { state: 'Ready' })
		const slot = { day: '', spent: '0' }
		const budget = new DailyBudget(500n * VARA, slot)
		const launchBudget = new KeyedDailyBudget(100n * VARA)
		const { keeper } = keeperFor(lp, { budget, launchBudget }, balance, { balance: async () => balance })
		let release!: () => void
		let included!: () => void
		const gate = new Promise<void>((resolve) => { release = resolve })
		const seen = new Promise<void>((resolve) => { included = resolve })
		const original = lp.node.submit.bind(lp.node)
		lp.node.submit = async (...args) => {
			await original(...args)
			included()
			await gate
		}
		assert.equal((await keeper.tick(1000)).length, 1)
		await seen
		lp.launches.get(token)!.state = 'Graduated'
		await keeper.tick(1001) // a pending transaction with no observed debit yet
		balance -= VARA
		if (early) await keeper.tick(1002)
		release()
		await keeper.idle()
		await keeper.tick(1003)
		assert.equal(BigInt(slot.spent), VARA)
		assert.equal(launchBudget.spent(token), VARA)
		balance += VARA
		await keeper.tick(1004)
		assert.equal(BigInt(slot.spent), 0n)
		assert.equal(launchBudget.spent(token), VARA)
	})
}

test('building and estimating a transaction never apply its submitted outcome', async () => {
	const lp = new MockLaunchpad()
	const token = lp.add(1, { state: 'Ready' })
	let count = 0
	lp.outcome = () => { count++; return { ok: 'WrapVara' } }
	const tx = lp.port().functions.Graduate(token)
	await tx.calculateGas()
	assert.equal(lp.calls[0].sent, false)
	assert.equal(count, 0)
})

test('two separate debits while both inclusion callbacks are pending are allocated once each', async () => {
	let balance = 10_000n * VARA
	const lp = new MockLaunchpad()
	const tokens = [lp.add(1, { state: 'Ready' }), lp.add(2, { state: 'Ready' })]
	const slot = { day: '', spent: '0' }
	const budget = new DailyBudget(500n * VARA, slot)
	const launchBudget = new KeyedDailyBudget(100n * VARA)
	const { keeper } = keeperFor(lp, { budget, launchBudget }, balance, { balance: async () => balance })
	let release!: () => void
	let both!: () => void
	let sent = 0
	const gate = new Promise<void>((resolve) => { release = resolve })
	const seen = new Promise<void>((resolve) => { both = resolve })
	const original = lp.node.submit.bind(lp.node)
	lp.node.submit = async (...args) => {
		await original(...args)
		if (++sent === 2) both()
		await gate
	}
	try {
		assert.equal((await keeper.tick(1000)).length, 2)
		await seen
		for (const token of tokens) lp.launches.get(token)!.state = 'Graduated'
		for (const head of [1001, 1002]) {
			balance -= VARA
			await keeper.tick(head)
			assert.equal(launchBudget.spent(tokens[0]) + launchBudget.spent(tokens[1]), BigInt(slot.spent))
		}
	} finally {
		release()
		await keeper.idle()
	}
	await keeper.tick(1003)
	assert.equal(BigInt(slot.spent), 2n * VARA)
	for (const token of tokens) assert.equal(launchBudget.spent(token), VARA)
})

test('submission entering the block during a balance read is attributed exactly once', async () => {
	const lp = new MockLaunchpad()
	const token = lp.add(1, { state: 'Ready' })
	const slot = { day: '', spent: '0' }
	const budget = new DailyBudget(500n * VARA, slot)
	const launchBudget = new KeyedDailyBudget(100n * VARA)
	let release!: () => void
	const gate = new Promise<void>((resolve) => { release = resolve })
	let reads = 0
	const start = 10_000n * VARA
	const { keeper } = keeperFor(lp, { budget, launchBudget }, start, {
		nextNonce: async () => { await gate; return lp.node.nextIndex() },
		balance: async (): Promise<bigint> => {
			if (++reads === 1) return start
			release()
			await keeper.idle()
			return start - VARA
		},
	})
	await keeper.tick(1000)
	lp.launches.get(token)!.state = 'Graduated'
	await keeper.tick(1001)
	await keeper.tick(1002)
	assert.equal(lp.node.included.length, 1)
	assert.equal(BigInt(slot.spent), VARA)
	assert.equal(launchBudget.spent(token), VARA)
})
