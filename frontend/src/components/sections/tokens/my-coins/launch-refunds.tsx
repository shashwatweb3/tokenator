'use client'

import { useState } from 'react'
import { HexString } from '@gear-js/api'
import { useAlert } from '@gear-js/react-hooks'

import { CURVE_ENABLED } from '@/lib/consts'
import { formatVara } from '@/lib/curve'
import { FAILED_LAUNCH_CLAIM_TEXT, SMALL_SELLS_CLAIM_TEXT, claimButtonText, claimable, payoutPage, payoutsSummary } from '@/lib/curve/claims'
import { useAuth } from '@/lib/hooks/use-auth'
import { describeError, useExistentialDeposit, useLaunchpad, usePayoutsOf } from '@/lib/sails/use-launchpad'

/**
 * VARA the launchpad holds for this wallet (audit re-check RCF-04): a launch that failed around
 * its token's creation (under the zero token, which no token page shows) and sales below the
 * existential deposit under any launch. Read with `PayoutPage`, claimed together or in reviewed batches.
 */
export function LaunchRefunds() {
	const { walletAccount } = useAuth()
	const me = walletAccount?.decodedAddress as HexString | undefined
	const { data, hasNextPage, fetchNextPage, isFetching, isError, refetch } = usePayoutsOf(CURVE_ENABLED ? me : undefined)
	const { claimAllPayouts, claimPayoutBatch } = useLaunchpad()
	const ed = useExistentialDeposit()
	const alert = useAlert()
	const [busy, setBusy] = useState(false)
	if (!CURVE_ENABLED || !me) return null
	if (isError) return <button type="button" onClick={() => void refetch()}>Could not read payouts. Retry</button>
	if (!data) return null
	const held = data.pages.flatMap(part => part.held)
	const keys = data.pages.reduce((n, part) => n + part.count, 0)
	const mustBatch = hasNextPage || keys > 1023
	const { total, failed, launches } = payoutsSummary(held)
	if (total <= BigInt(0) && !hasNextPage) return null

	const page = ed !== undefined && (mustBatch || held.length > 64) ? payoutPage(held, ed, hasNextPage) : []
	const batch = page.length > 0
	const blocked = mustBatch && !batch
	const claim = async () => {
		if (blocked) return
		setBusy(true)
		try {
			alert.success(`Claimed ${formatVara(batch ? await claimPayoutBatch(page) : await claimAllPayouts())} VARA`)
		} catch (e) {
			alert.error(describeError(e))
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="mb-6 flex flex-col gap-3 rounded-xl border border-[#B4FF69]/40 bg-[#B4FF69]/[4%] p-4 text-[13px] md:flex-row md:items-center md:justify-between">
			<div className="flex flex-col gap-1">
				{batch && <span>Next claim covers {page.length} of {held.length} loaded entries. Review the balance again after each claim.</span>}
				<span className="font-semibold text-[#B4FF69]">{hasNextPage ? 'Loaded payouts' : 'Held for you'}: {formatVara(total)} VARA</span>
				{hasNextPage && (
					<button type="button" disabled={busy || isFetching} onClick={() => void fetchNextPage()}>Load more payouts</button>
				)}
				{blocked && !hasNextPage && <span>No safe batch is available. Your payouts remain held.</span>}
				{failed > BigInt(0) && (
					<span className="text-[#FDFDFD]/75">
						{formatVara(failed)} VARA: {FAILED_LAUNCH_CLAIM_TEXT}
					</span>
				)}
				{launches > 0 && (
					<span className="text-[#FDFDFD]/75">
						{formatVara(total - failed)} VARA from {launches} {launches === 1 ? 'token' : 'tokens'}: {SMALL_SELLS_CLAIM_TEXT}
					</span>
				)}
			</div>
			<button
				type="button"
				disabled={busy || blocked || isFetching || ed === undefined || !claimable(total, ed)}
				onClick={claim}
				className="btn btn--primary shrink-0 px-5 py-2.5 disabled:bg-[#D0D3D9]"
			>
				{blocked ? (hasNextPage ? 'Load more before claiming' : 'Batch unavailable') : batch ? `Claim ${formatVara(payoutsSummary(page).total)} VARA` : ed === undefined ? 'Claim all' : claimable(total, ed) ? 'Claim all' : claimButtonText(total, ed, (v) => formatVara(v))}
			</button>
		</div>
	)
}
