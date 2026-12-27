import { describe, expect, it } from 'vitest'
import { canRedeemForRecovery, recoveryConsentKey } from '@/lib/curve/redemption'

const launch = { state: 'Aborted', pair_wvara_at_write_off: 0, curve_supply: 12, real_remaining: 2 } as const
const quote = { side: 'Sell', amount_in: 10, amount_out: 0 } as const

describe('contingent redemption', () => {
	it('binds consent to an exact token, amount and connected wallet', () => {
		const key = recoveryConsentKey('a', 'holder', BigInt(10))
		expect(key).not.toBe('')
		expect(recoveryConsentKey('b', 'holder', BigInt(10))).not.toBe(key)
		expect(recoveryConsentKey('a', 'other', BigInt(10))).not.toBe(key)
		expect(recoveryConsentKey('a', 'holder', BigInt(11))).not.toBe(key)
		expect(recoveryConsentKey('a', undefined, BigInt(10))).toBe('')
		expect(recoveryConsentKey('a', 'holder', BigInt(0))).toBe('')
	})
	it('accepts an actual zero quote up to sold supply, even with a zero snapshot', () => {
		expect(canRedeemForRecovery(launch, 'sell', BigInt(10), quote)).toBe(true)
	})
	it('requires an aborted launch and a written-off pool', () => {
		expect(canRedeemForRecovery({ ...launch, state: 'Trading' }, 'sell', BigInt(10), quote)).toBe(false)
		expect(canRedeemForRecovery({ ...launch, pair_wvara_at_write_off: null }, 'sell', BigInt(10), quote)).toBe(false)
	})
	it('rejects missing, stale, buy, empty and excessive quotes', () => {
		expect(canRedeemForRecovery(launch, 'sell', BigInt(10), undefined)).toBe(false)
		expect(canRedeemForRecovery(launch, 'sell', BigInt(9), quote)).toBe(false)
		expect(canRedeemForRecovery(launch, 'buy', BigInt(10), quote)).toBe(false)
		expect(canRedeemForRecovery(launch, 'sell', BigInt(10), { ...quote, side: 'Buy' })).toBe(false)
		expect(canRedeemForRecovery(launch, 'sell', BigInt(0), { ...quote, amount_in: 0 })).toBe(false)
		expect(canRedeemForRecovery(launch, 'sell', BigInt(11), { ...quote, amount_in: 11 })).toBe(false)
	})
})
