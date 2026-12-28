/**
 * VARA the launchpad holds for an account (audit re-check RCF-04). Sell proceeds below the
 * existential deposit are held per launch. VARA of a launch that failed around its token's
 * creation (the launch fee and the first buy) is held under no token at all: the zero address,
 * which no token page queries. The "My tokens" page reads entries with `PayoutPage` and
 * offers bounded batches for large books. The selected sum must reach the existential
 * deposit (re-check RCB-02, OD-1).
 */
import { ZERO_ADDRESS } from 'sails-js'

/** The key the launchpad keeps a failed launch's VARA under (`ActorId::zero()`). */
export const FAILED_LAUNCH_KEY = ZERO_ADDRESS as `0x${string}`

/** A claim needs at least the chain's existential deposit (`claim_payout` refuses less). */
export const claimable = (amount: bigint, existentialDeposit: bigint) => amount >= existentialDeposit

/** Button text: "Claim", or the amount the held VARA must reach first. */
export const claimButtonText = (amount: bigint, existentialDeposit: bigint, formatVara: (v: bigint) => string) =>
	claimable(amount, existentialDeposit) ? 'Claim' : `At ${formatVara(existentialDeposit)} VARA`

export type HeldPayout = { token: `0x${string}`; amount: bigint }

/** `PayoutsOf`'s answer as `{ token, amount }`, without empty entries. */
export const heldPayouts = (entries: ReadonlyArray<readonly [string, number | string | bigint]>): HeldPayout[] =>
	entries
		.map(([token, amount]) => ({ token: token.toLowerCase() as `0x${string}`, amount: BigInt(amount) }))
		.filter((p) => p.amount > BigInt(0))

/** The extra key is the inclusive cursor. Count in-flight keys before hiding empty rows. */
export function payoutWindow(rows: ReadonlyArray<readonly [string, number | string | bigint]>, start: string) {
	let previous = ''
	if (rows.length > 65) throw new Error('Oversized payout page')
	for (const [key] of rows) {
		const token = key.toLowerCase()
		if (!/^0x[0-9a-f]{64}$/.test(token) || token < start || token <= previous) throw new Error('Invalid payout cursor')
		previous = token
	}
	const next = rows[64]?.[0].toLowerCase() as HeldPayout['token'] | undefined
	return { held: heldPayouts(rows.slice(0, 64)), count: Math.min(64, rows.length), next }
}

/** Total for the loaded rows, including the failed launch portion. */
export const payoutsSummary = (held: readonly HeldPayout[]) => {
	const failed = held.filter((p) => p.token === FAILED_LAUNCH_KEY).reduce((a, p) => a + p.amount, BigInt(0))
	const total = held.reduce((a, p) => a + p.amount, BigInt(0))
	return { total, failed, launches: held.filter((p) => p.token !== FAILED_LAUNCH_KEY).length }
}

export const SMALL_SELLS_CLAIM_TEXT =
	'Sales that paid less than the network’s existential deposit, held per token. Claim together up to 1,023 entries or in batches of up to 64. Each claim must reach the deposit. Smaller credits remain held.'

export const FAILED_LAUNCH_CLAIM_TEXT =
	'VARA from a launch that failed while its token was being created (the launch fee and any first buy). The launchpad holds it for you until you claim it.'

/** Prefer the largest amounts to reach the minimum. Leave enough for another claim
 * when moving a few small entries out of this one can prevent a stranded tail. */
export function payoutPage(held: readonly HeldPayout[], deposit: bigint, more = false): HeldPayout[] {
	const byToken = (a: HeldPayout, b: HeldPayout) => a.token < b.token ? -1 : a.token > b.token ? 1 : 0
	const sorted = [...held].sort((a, b) => a.amount === b.amount ? byToken(a, b) : a.amount > b.amount ? -1 : 1)
	const page = sorted.slice(0, 64)
	let sum = payoutsSummary(page).total
	if (sum < deposit) return []
	let tail = payoutsSummary(sorted.slice(64)).total
	while (tail > BigInt(0) && tail < deposit && page.length && sum - page[page.length - 1].amount >= deposit) {
		const moved = page.pop()!.amount
		tail += moved
		sum -= moved
	}
	// An unread tail might consist of one dust entry. Leave a payable group
	// behind, or load more before signing. A complete smaller book can use ClaimAll.
	if (tail < deposit && (more || (tail > BigInt(0) && held.length <= 1023))) return []
	return page.sort(byToken)
}
