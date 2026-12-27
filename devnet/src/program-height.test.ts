import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blockNumber, waitForBlock } from './lib.js'

test('smoke waits for program height despite a later system header', async () => {
	let height = '1000'
	const api = {
		rpc: { chain: { getHeader: async () => ({ number: { toNumber: () => 1101 } }) } },
		query: { gear: { blockNumber: async () => height } },
	} as unknown as Parameters<typeof blockNumber>[0]
	assert.equal(await blockNumber(api), 1000)
	await assert.rejects(waitForBlock(api, 1001, -1), /not reached/)
	height = '1001'
	await waitForBlock(api, 1001, -1)
	for (height of ['', '1.5', '-1', '4294967296']) await assert.rejects(blockNumber(api), /Gear/)
})
