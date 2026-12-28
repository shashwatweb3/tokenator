import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ZERO_ADDRESS } from 'sails-js'

import { formatVara } from '@/lib/curve'
import { CONTRACT_ERRORS } from '@/lib/curve/errors'
import { FAILED_LAUNCH_KEY, claimButtonText, claimable, heldPayouts, payoutsSummary } from '@/lib/curve/claims'

const src = (file: string) => readFileSync(`${__dirname}/../src/${file}`, 'utf8')
const VARA = BigInt(10) ** BigInt(12)

describe('re-check RCF-04: VARA held for a failed launch can be seen and claimed', () => {
	it('the failed-launch entry is the zero token, the key the contract parks it under', () => {
		expect(FAILED_LAUNCH_KEY).toBe(ZERO_ADDRESS)
		// contracts/launchpad/launchpad/app/src/service.rs: `self.pay(ActorId::zero(), creator, value)` and the trap hook's `credit_payout(ActorId::zero(), …)`.
		const contract = readFileSync(`${__dirname}/../../contracts/launchpad/launchpad/app/src/service.rs`, 'utf8')
		expect(contract).toMatch(/pay(_or_park)?\(ActorId::zero\(\), creator, value\)|credit_payout\(ActorId::zero\(\)/)
	})

	it('the My tokens page pages at a finalized block and guards oversized legacy claims', () => {
		const card = src('components/sections/tokens/my-coins/launch-refunds.tsx')
		expect(card).toMatch(/usePayoutsOf\(CURVE_ENABLED \? me : undefined\)/)
		expect(card).toMatch(/await claimAllPayouts\(\)/)
		expect(src('components/sections/tokens/my-coins/my-coins.tsx')).toMatch(/<LaunchRefunds \/>/)
		const hook = src('lib/sails/use-launchpad.ts')
		expect(hook).toContain('payoutPage(who!, start).withAddress(ZERO_ADDRESS).atBlock(at)')
		expect(card).toContain('hasNextPage || keys > 1023')
		expect(card).toContain('if (blocked) return')
		expect(hook).toMatch(/program\.launchpad\.claimAllPayouts\(\)/)
		// The calls exist in the launchpad's interface.
		const idl = readFileSync(`${__dirname}/../../contracts/launchpad/idl/launchpad.idl`, 'utf8')
		expect(idl).toMatch(/query PayoutsOf : \(who: actor_id\) -> vec struct \{ actor_id, u128 \};/)
		expect(idl).toMatch(/ClaimAllPayouts : \(\) -> result \(u128, LaunchpadError\);/)
	})

	it('sums what is held under every launch; the failed-launch part is told apart', () => {
		const tok = '0x' + 'ab'.repeat(32)
		const held = heldPayouts([
			[FAILED_LAUNCH_KEY, (VARA * BigInt(3)).toString()],
			[tok.toUpperCase().replace('0X', '0x'), 400_000_000_000],
			['0x' + 'cd'.repeat(32), BigInt(0)],
		])
		expect(held).toEqual([
			{ token: FAILED_LAUNCH_KEY, amount: VARA * BigInt(3) },
			{ token: tok, amount: BigInt(400_000_000_000) },
		])
		expect(payoutsSummary(held)).toEqual({ total: VARA * BigInt(3) + BigInt(400_000_000_000), failed: VARA * BigInt(3), launches: 1 })
		// Two small sells below the deposit each, claimable together (RCB-02, OD-1).
		const small = payoutsSummary(heldPayouts([[tok, VARA / BigInt(2)], ['0x' + 'cd'.repeat(32), VARA / BigInt(2)]]))
		expect(claimable(small.total, VARA)).toBe(true)
		expect(payoutsSummary([])).toEqual({ total: BigInt(0), failed: BigInt(0), launches: 0 })
	})

	it('no longer says "nothing was charged" for a failed spawn, and points to the claim', () => {
		expect(CONTRACT_ERRORS.SpawnFailed).not.toMatch(/Nothing was charged/)
		expect(CONTRACT_ERRORS.SpawnFailed).toMatch(/held for you: claim them under My tokens/)
	})

	it('the claim threshold is the chain’s existential deposit, not a hard-coded 1 VARA (RCF-09)', () => {
		for (const ed of [VARA, VARA / BigInt(100), VARA * BigInt(10)]) {
			expect(claimable(ed, ed)).toBe(true)
			expect(claimable(ed - BigInt(1), ed)).toBe(false)
			expect(claimButtonText(ed - BigInt(1), ed, (v) => formatVara(v))).toBe(`At ${formatVara(ed)} VARA`)
			expect(claimButtonText(ed, ed, (v) => formatVara(v))).toBe('Claim')
		}
		const view = src('components/sections/tokens/curve/curve-token-view.tsx')
		expect(view).not.toMatch(/ONE_VARA|'At 1 VARA'/)
		expect(view).toMatch(/useExistentialDeposit\(\)/)
		expect(CONTRACT_ERRORS.BelowExistentialDeposit).not.toMatch(/1 VARA/)
	})
})

it('payout cursor walks 1,025 keys with no omissions, counts pending rows and rejects a repeated cursor', async () => {
	const { payoutWindow } = await import('@/lib/curve/claims')
	const keys = Array.from({ length: 1025 }, (_, i) => [
		`0x${i.toString(16).padStart(64, '0')}` as const, i === 64 ? BigInt(0) : VARA,
	] as const)
	const held = []
	let count = 0
	for (let i = 0; i < keys.length; i += 64) {
		const window = payoutWindow(keys.slice(i, i + 65), keys[i][0])
		expect(window.next).toBe(keys[i + 64]?.[0])
		held.push(...window.held)
		count += window.count
	}
	expect(count).toBe(1025)
	expect(held).toEqual(heldPayouts(keys))
	expect(() => payoutWindow(keys.slice(0, 65), keys[64][0])).toThrow()
	expect(() => payoutWindow(keys.slice(0, 66), keys[0][0])).toThrow()
})

it('protects an unread dust tail and falls back to an eligible aggregate only after enumeration', async () => {
	const { payoutPage } = await import('@/lib/curve/claims')
	const held = Array.from({ length: 65 }, (_, i) => ({
		token: `0x${i.toString(16).padStart(64, '0')}` as const, amount: BigInt(1),
	}))
	expect(payoutPage(held.slice(0, 64), BigInt(64), true)).toEqual([])
	expect(payoutPage(held, BigInt(64))).toEqual([])
	expect(payoutPage(held, BigInt(65))).toEqual([])
	expect(payoutPage(held, BigInt(32), true)).toHaveLength(33)
})
