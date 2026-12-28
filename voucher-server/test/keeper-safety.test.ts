import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DailyBudget, KeyedDailyBudget, StateFile } from '../src/rate-limit.ts'
import { programHeight } from '../src/program-height.ts'
import { decide } from '../src/keeper.ts'
import { MockLaunchpad, keeperFor, base, VARA } from './keeper-mock.ts'

test('production keeper requires its budget file and preserves a recorded debit across restart', () => {
	const path = join(mkdtempSync(join(tmpdir(), 'keeper-')), 'state.json')
	assert.throws(() => StateFile.forService(path, true, false, true), /persistent budget/)
	assert.equal(existsSync(path), false)
	const first = StateFile.forService(path, true, true, true)
	first.data.keeperBudget.spent = '150'
	first.save()
	assert.equal(StateFile.forService(path, true, false, true).data.keeperBudget.spent, '150')
	writeFileSync(path, 'unreadable')
	assert.throws(() => StateFile.forService(path, true, true, true), /persistent budget/)
})

test('keeper declines submission after losing durable budget state', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	const { keeper } = keeperFor(lp, { budgetAvailable: () => false })
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(lp.calls.length, 1)
	assert.equal(lp.calls[0].sent, false)
})

test('program decisions follow Gear when the system header is ahead', async () => {
	const api = { query: { gear: { blockNumber: async () => 1000 } } } as unknown as Parameters<typeof programHeight>[0]
	const view = { ...base, state: 'Ready', ready_at: 100, listing_deadline_blocks: 1000 }
	assert.equal(decide(view, 1101), 'unwind')
	assert.equal(decide(view, await programHeight(api)), 'graduate')
	await assert.rejects(programHeight({ query: {} } as Parameters<typeof programHeight>[0]))
})

test('failure timeout before listing deadline pages for a recent obstruction and releases after a day', async () => {
	let now = 1_000_000
	const lp = new MockLaunchpad()
	const failed = {
		state: 'Failed', step: 'AddLiquidity', failed_since: 100, graduation_timeout_blocks: 50,
		ready_at: 90, listing_deadline_blocks: 1000,
	}
	const token = lp.add(1, failed)
	const other = lp.add(2, failed)
	const { keeper, alerts } = keeperFor(lp, {
		now: () => now,
		obstructions: { [token]: { at: now, head: 130, step: 'AddLiquidity', pair: 1, contended: 0 } },
	})
	const first = await keeper.tick(151)
	await keeper.idle()
	assert.deepEqual(first, [{ token: other, action: 'unwind' }])
	assert.ok(alerts().some((m) => m.includes(`PAGE: ${token}`) && m.includes('failure timeout')))
	lp.launches.get(other)!.state = 'Aborted'
	now += 86_399_999
	keeper.wake(token)
	assert.deepEqual(await keeper.tick(152), [])
	now++
	assert.deepEqual(await keeper.tick(153), [{ token, action: 'unwind' }])
	await keeper.idle()
	assert.equal(lp.calls.filter((c) => c.sent && c.token === token).length, 1)
})

test('production keeper rejects incomplete budget state even when initialization is requested', () => {
	const path = join(mkdtempSync(join(tmpdir(), 'keeper-')), 'state.json')
	for (const raw of [{}, { issued: {} }, { issued: {}, keeperBudget: { day: '', spent: '0' } }]) {
		writeFileSync(path, JSON.stringify(raw))
		assert.throws(() => StateFile.forService(path, true, true, true), /persistent budget/)
	}
})

test('unmetered submission survives interruption and both levels settle atomically', async () => {
	const path = join(mkdtempSync(join(tmpdir(), 'keeper-')), 'state.json')
	const store = StateFile.forService(path, true, true, true)
	const lp = new MockLaunchpad()
	const token = lp.add(1, { state: 'Ready' })
	let balance = 10_000n * VARA
	const { keeper } = keeperFor(lp, {
		budget: new DailyBudget(500n * VARA, store.data.keeperBudget),
		launchBudget: new KeyedDailyBudget(100n * VARA, store.data.keeperLaunchBudgets),
		persistAccounting: (pending) => {
			store.data.keeperPending = pending
			store.save()
		},
	}, balance, { balance: async () => balance })
	let recorded = false
	const submit = lp.node.submit.bind(lp.node)
	lp.node.submit = async (...args) => {
		const pending = new StateFile(path).data.keeperPending
		recorded = pending.length === 1 && pending[0].nonce === args[0] && pending[0].token === token
		return submit(...args)
	}
	await keeper.tick(1000)
	await keeper.idle()
	assert.ok(recorded)
	assert.throws(() => StateFile.forService(path, true, true, true), /unmetered/)
	lp.launches.get(token)!.state = 'Graduated'
	balance -= VARA
	await keeper.tick(1001)
	const saved = StateFile.forService(path, true, false, true).data
	assert.deepEqual(saved.keeperPending, [])
	assert.equal(saved.keeperBudget.spent, VARA.toString())
	assert.equal(saved.keeperLaunchBudgets[token].spent, VARA.toString())
})

test('a failed pre-sign accounting write cannot submit a transaction', async () => {
	const lp = new MockLaunchpad()
	lp.add(1, { state: 'Ready' })
	let available = true
	const { keeper } = keeperFor(lp, {
		budgetAvailable: () => available,
		persistAccounting: () => { available = false },
	})
	await keeper.tick(1000)
	await keeper.idle()
	assert.equal(available, false)
	assert.equal(lp.calls.length, 1)
	assert.equal(lp.calls[0].sent, false)
})

test('renewed obstruction across restarts stays visible and releases only after the last hold', async () => {
	let now = 1_000_000
	const lp = new MockLaunchpad()
	const token = lp.add(1, {
		state: 'Failed', step: 'AddLiquidity', failed_since: 100, graduation_timeout_blocks: 50,
		ready_at: 90, listing_deadline_blocks: 1000,
	})
	const day = 86_400_000
	for (let i = 0; i < 3; i++) {
		const { keeper, alerts } = keeperFor(lp, {
			now: () => now,
			obstructions: { [token]: { at: now, head: 149 + i, step: 'AddLiquidity', pair: i + 1, contended: 0 } },
		})
		assert.deepEqual(await keeper.tick(151 + i), [])
		await keeper.idle()
		assert.ok(alerts().some(m => m.includes('failure timeout')))
		const reason = keeper.problems().find(m => m.includes('unwind withheld for an operator'))
		assert.ok(reason && reason.includes(token))
		assert.doesNotMatch(reason, /at their listing deadline/)
		now += day - 1
		keeper.wake(token)
		assert.deepEqual(await keeper.tick(152 + i), [])
		assert.equal(lp.calls.filter(c => c.sent).length, 0)
		if (i === 2) {
			now++
			assert.deepEqual(await keeper.tick(153 + i), [{ token, action: 'unwind' }])
			await keeper.idle()
			assert.equal(lp.calls.filter(c => c.sent).length, 1)
			assert.ok(!keeper.problems().some(m => m.includes('unwind withheld')))
		}
	}
})
