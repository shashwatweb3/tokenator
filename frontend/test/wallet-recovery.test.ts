import { describe, expect, it } from 'vitest'
import { checkSale, recoveryConsentKey, checkRecoveryClaim, withWalletCheck } from '@/lib/curve/redemption'

const n = BigInt
const snapshot = {
	token: 'token', wallet: 'alice', amount: n(10), minimum: n(0), balance: n(10),
	consent: recoveryConsentKey('token', 'alice', n(10)),
	launch: { state: 'Aborted', pair_wvara_at_write_off: 0, curve_supply: 12, real_remaining: 2, busy: null },
	quote: { side: 'Sell', amount_in: 10, amount_out: 0 },
} as const

describe('wallet review at signing time', () => {
	it('checks the latest wallet and quote after approval', async () => {
		const sent: string[] = []
		let active = true
		const check = () => withWalletCheck(() => active, async () => checkSale(snapshot))
		await check()
		sent.push('approve')
		active = false
		await expect(check().then(() => sent.push('sell'))).rejects.toThrow(/wallet/i)
		expect(sent).toEqual(['approve'])
	})
	it('stops a switch during the last RPC', async () => {
		let active = true
		await expect(withWalletCheck(() => active, async () => { active = false })).rejects.toThrow(/wallet/i)
	})
	it('fails closed on stale inputs and expired zero consent', () => {
		expect(() => checkSale(snapshot)).not.toThrow()
		for (const patch of [
			{ wallet: 'bob' }, { token: 'other' }, { amount: n(11) }, { consent: '' }, { balance: n(9) },
			{ launch: null }, { launch: { ...snapshot.launch, pair_wvara_at_write_off: null } },
			{ quote: { ...snapshot.quote, amount_in: 9 } }, { quote: { ...snapshot.quote, amount_out: 1 } },
		]) expect(() => checkSale({ ...snapshot, ...patch })).toThrow()
	})
	it('preserves a positive minimum and requires it for ordinary sales', () => {
		const sale = { ...snapshot, consent: '', minimum: n(6), quote: { ...snapshot.quote, amount_out: 6 } }
		expect(() => checkSale(sale)).not.toThrow()
		expect(() => checkSale({ ...sale, minimum: n(7) })).toThrow()
		expect(() => checkSale({ ...sale, minimum: n(0) })).toThrow()
	})
	it('prevents a duplicate, changed or sub-deposit recovery claim before signing', () => {
		expect(() => checkRecoveryClaim(n(5), n(5), n(5))).not.toThrow()
		for (const amount of [0, 4, 6]) expect(() => checkRecoveryClaim(n(5), n(amount), n(5))).toThrow()
		expect(() => checkRecoveryClaim(n(4), n(4), n(5))).toThrow()
	})
})
