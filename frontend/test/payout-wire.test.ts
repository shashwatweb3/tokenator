import { it, expect } from 'vitest'
import type { GearApi } from '@gear-js/api'
import { LaunchpadProgram } from '@/lib/sails/launchpad'

it('encodes a full page as an ordered SCALE vector of actor and u128 pairs, without rounding', () => {
	let bytes: Uint8Array | undefined
	const api = { query: { gearProgram: { programStorage: async () => ({ unwrap: () => ({ isExited: false, isTerminated: false }) }) } }, message: { send: ({ payload }: { payload: Uint8Array }) => { bytes = payload } } } as unknown as GearApi
	const program = new LaunchpadProgram(api, `0x${'ff'.repeat(32)}`)
	const rows: [`0x${string}`, bigint][] = Array.from({ length: 64 }, (_, i) => [
		`0x${i.toString(16).padStart(64, '0')}`, BigInt(2) ** BigInt(90) + BigInt(i),
	])
	program.launchpad.claimPayoutBatch(rows)
	const expected = Buffer.concat([
		Buffer.from([9 << 2]), Buffer.from('Launchpad'), Buffer.from([16 << 2]), Buffer.from('ClaimPayoutBatch'),
		Buffer.from([1, 1]), ...rows.map(([token, amount]) => Buffer.concat([
			Buffer.from(token.slice(2), 'hex'), Buffer.from(amount.toString(16).padStart(32, '0'), 'hex').reverse(),
		])),
	])
	expect(Buffer.from(bytes!)).toEqual(expected)
})
