import type { Launch, Quote } from '@/lib/sails/launchpad'

/** A zero-proceeds confirmation applies only to this wallet, token and exact quantity. */
export function recoveryConsentKey(token: string, wallet: string | undefined, amount: bigint) {
	return wallet && amount > BigInt(0) ? JSON.stringify([token, wallet, amount.toString()]) : ''
}

/** Mirrors Launch::reclaim_open and the sold-supply bound in sell_payout.
 * The write-off snapshot stays present even while a refund is in flight. */
export function canRedeemForRecovery(
	launch: Pick<Launch, 'state' | 'pair_wvara_at_write_off' | 'curve_supply' | 'real_remaining'>,
	side: 'buy' | 'sell',
	amount: bigint,
	quote: Pick<Quote, 'side' | 'amount_in' | 'amount_out'> | undefined
) {
	return (
		side === 'sell' &&
		launch.state === 'Aborted' &&
		launch.pair_wvara_at_write_off != null &&
		amount > BigInt(0) &&
		amount <= BigInt(launch.curve_supply) - BigInt(launch.real_remaining) &&
		quote?.side === 'Sell' &&
		BigInt(quote.amount_in) === amount &&
		BigInt(quote.amount_out) === BigInt(0)
	)
}

/** Check again after the RPC, immediately before the signature request. */
export async function withWalletCheck(active: () => boolean, review: () => Promise<void>) {
	const changed = 'The connected wallet or network changed. Review the transaction again.'
	if (!active()) throw new Error(changed)
	await review()
	if (!active()) throw new Error(changed)
}

export function checkSale(s: {
	token: string
	wallet: string
	amount: bigint
	minimum: bigint
	consent: string
	balance: bigint
	launch: Pick<Launch, 'state' | 'pair_wvara_at_write_off' | 'curve_supply' | 'real_remaining' | 'busy'> | null
	quote: Pick<Quote, 'side' | 'amount_in' | 'amount_out'>
}) {
	const { launch, quote, amount, minimum } = s
	const zero = BigInt(0)
	const stale = 'The balance, launch or quote changed. Review the sale again. Any previous approval may still be active.'
	if (!launch || launch.busy || !['Trading', 'Aborted'].includes(launch.state) ||
		amount <= zero || s.balance < amount || quote.side !== 'Sell' || BigInt(quote.amount_in) !== amount) throw new Error(stale)
	if (minimum > zero && BigInt(quote.amount_out) >= minimum) return
	if (minimum === zero && s.consent && s.consent === recoveryConsentKey(s.token, s.wallet, amount) &&
		canRedeemForRecovery(launch, 'sell', amount, quote)) return
	throw new Error(stale)
}

export function checkRecoveryClaim(reviewed: bigint, owed: bigint, deposit: bigint) {
	if (owed <= BigInt(0) || owed !== reviewed || owed < deposit) {
		throw new Error('Your available recovery payment changed. Refresh the amount before claiming.')
	}
}
