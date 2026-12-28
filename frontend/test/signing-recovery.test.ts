import { beforeEach, expect, it, vi } from 'vitest'
import { useLaunchpad } from '@/lib/sails/use-launchpad'
import { payoutPage, type HeldPayout } from '@/lib/curve/claims'

const h = vi.hoisted(() => ({
	disconnect: () => {}, signed: [] as string[], revoke: false, interrupted: '', allowance: 0, version: 1,
}))
vi.mock('react', () => ({
	useMemo: (f: () => unknown) => f(), useCallback: (f: unknown) => f,
	useLayoutEffect: (f: () => () => void) => { h.disconnect = f() }, useRef: (current: number) => ({ current }),
}))
vi.mock('@gear-js/react-hooks', () => ({ useApi: () => ({ isApiReady: true, api: { existentialDeposit: { toBigInt: () => BigInt(1) } } }) }))
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: {} }), useQueryClient: () => ({ invalidateQueries() {} }) }))
vi.mock('@/lib/hooks/use-auth', () => ({ useAuth: () => ({ walletAccount: { address: 'alice', decodedAddress: '0x01', signer: {} } }) }))
vi.mock('@/lib/consts', () => ({ CURVE: { DEADLINE_BLOCKS: 5 }, CURVE_ENABLED: true, LAUNCHPAD: { ADDRESS: '0x02', VOUCHER_API: '' } }))
vi.mock('@/lib/sails/program-height', () => ({ programHeight: async () => 5 }))
vi.mock('@/lib/terms', () => ({ termsHash: async () => [] }))
vi.mock('@/lib/curve/launch-rules', () => ({ launchMetaError: () => undefined }))
vi.mock('@/lib/curve/terms', () => ({
	parseLaunchpadConfig: () => ({ launchFeeVara: BigInt(1) }), termsKey: () => 'fixed', launchPayment: () => ({ value: BigInt(1) }),
}))
const query = (fn: () => unknown) => () => ({ withAddress: () => ({ call: async () => fn() }) })
const tx = (kind: string) => () => ({
	withAccount() {}, withValue() {},
	async calculateGas() {
		if (h.interrupted === kind) h.disconnect()
		if (kind === 'launch' && h.interrupted !== 'stable') h.version++
	},
	async signAndSend() {
		h.signed.push(kind)
		return { response: async () => {
			if (kind === 'approve') { if (!h.revoke) h.allowance = 10; return true }
			return { ok: kind === 'sell' ? { vara: 9 } : 12 }
		} }
	},
})
vi.mock('@/lib/sails/launchpad', () => ({
	LaunchpadProgram: class {
		launchpad = {
			claimPayout: tx('payout'), claimPayoutBatch: tx('batch'), sell: tx('sell'), launch: tx('launch'),
			termsVersion: query(() => h.version), config: query(() => ({})), queuedChanges: query(() => []),
			launchInfo: query(() => ({ state: 'Trading', busy: null })),
			quoteSell: query(() => ({ side: 'Sell', amount_in: 10, amount_out: 9 })),
		}
	},
}))
vi.mock('@/lib/sails/meme-ft', () => ({
	SailsProgram: class {
		vft = { allowance: query(() => h.allowance), balanceOf: query(() => 10), approve: tx('approve') }
	},
}))
beforeEach(() => { h.signed = []; h.interrupted = ''; h.revoke = false; h.allowance = 0; h.version = 1 })

it('stops a pending payout if the signer disconnects during estimation', async () => {
	h.interrupted = 'payout'
	await expect(useLaunchpad().claimPayout('0x01')).rejects.toThrow(/wallet/i)
	expect(h.signed).toEqual([])
})
it('refuses terms activated while the launch is being estimated', async () => {
	await expect(useLaunchpad().launch({} as never, BigInt(0), BigInt(0))).rejects.toThrow(/terms changed/i)
	expect(h.signed).toEqual([])
})
it('does not sign a sale after interrupted approval and reuses surviving allowance on review', async () => {
	h.interrupted = 'sell'
	await expect(useLaunchpad().sell('0x01', BigInt(10), BigInt(8))).rejects.toThrow(/wallet/i)
	expect(h.signed).toEqual(['approve'])
	h.interrupted = ''
	await useLaunchpad().sell('0x01', BigInt(10), BigInt(8))
	expect(h.signed).toEqual(['approve', 'sell'])
})
it('blocks selling if the approval did not result in sufficient allowance', async () => {
	h.revoke = true
	await expect(useLaunchpad().sell('0x01', BigInt(10), BigInt(8))).rejects.toThrow(/approval unavailable/i)
	expect(h.signed).toEqual(['approve'])
})
it('keeps the final dust pair together and orders batches by token without mutating the query', () => {
	const rows: HeldPayout[] = Array.from({ length: 1025 }, (_, i) => ({ token: `0x${(1025-i).toString(16).padStart(64,'0')}`, amount: BigInt(60) }))
	let remaining = rows
	const sizes = []
	while (remaining.length) {
		const page = payoutPage(remaining, BigInt(100))
		expect(page.length).toBeGreaterThan(1)
		expect(page.length).toBeLessThanOrEqual(64)
		expect(page.map(p => p.token)).toEqual(page.map(p => p.token).sort())
		sizes.push(page.length)
		remaining = remaining.filter(p => !page.includes(p))
	}
	expect(sizes.slice(-2)).toEqual([63, 2])
	expect(rows[0].token.endsWith('401')).toBe(true)
})

it('stops a batch at the signer boundary when a wallet disconnects', async () => {
	h.interrupted = 'batch'
	await expect(useLaunchpad().claimPayoutBatch([{ token: '0x01', amount: BigInt(12) }])).rejects.toThrow(/wallet/i)
	expect(h.signed).toEqual([])
})

it('cannot start an old callback after the signing session has already ended', async () => {
	const { sell } = useLaunchpad()
	h.disconnect()
	await expect(sell('0x01', BigInt(10), BigInt(8))).rejects.toThrow(/wallet or network changed/i)
	expect(h.signed).toEqual([])
})

it('requires consent to switch payers during a sponsorship outage', async () => {
	const { LAUNCHPAD } = await import('@/lib/consts')
	const fetcher = vi.fn().mockRejectedValue(new Error('offline'))
	vi.stubGlobal('fetch', fetcher)
	LAUNCHPAD.VOUCHER_API = 'https://synthetic.invalid'
	h.interrupted = 'stable'
	try {
		const { launch } = useLaunchpad()
		const run = (approveOwnGas?: () => boolean) =>
			launch({} as never, BigInt(0), BigInt(0), undefined, undefined, { approveOwnGas })
		await expect(run()).rejects.toThrow(/not approved/)
		await expect(run(() => false)).rejects.toThrow(/not approved/)
		expect(h.signed).toEqual([])
		await expect(run(() => true)).resolves.toMatchObject({ sponsored: false })
		expect(h.signed).toEqual(['launch'])
	} finally {
		LAUNCHPAD.VOUCHER_API = ''
		vi.unstubAllGlobals()
	}
})
