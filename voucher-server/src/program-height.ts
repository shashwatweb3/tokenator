import type { GearApi } from '@gear-js/api'

// Program deadlines use the Gear queue height. Signed transaction eras and
// chain finality use system headers and must remain on their own clock.
export async function programHeight(api: Pick<GearApi, 'query'>): Promise<number> {
	const value = (await api.query.gear.blockNumber()).toString()
	const height = Number(value)
	if (!/^\d+$/u.test(value) || !Number.isSafeInteger(height) || height > 0xffff_ffff) {
		throw new Error('Invalid Gear queue height')
	}
	return height
}
