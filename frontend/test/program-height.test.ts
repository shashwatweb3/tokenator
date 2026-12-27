import { expect, it } from 'vitest'
import { programHeight } from '@/lib/sails/program-height'

it('uses the Gear queue for program deadlines and refuses missing or malformed heights', async () => {
	const at = (height: string) =>
		({ query: { gear: { blockNumber: async () => height } } }) as unknown as Parameters<typeof programHeight>[0]
	expect(await programHeight(at('1000'))).toBe(1000)
	for (const value of ['', '-1', '1.1', '4294967296']) await expect(programHeight(at(value))).rejects.toThrow()
	await expect(programHeight({ query: {} } as Parameters<typeof programHeight>[0])).rejects.toThrow()
})
