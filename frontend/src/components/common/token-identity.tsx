import React from 'react'
import { CLASSIC_POWERS_NOTICE, classicPowers, type ClassicRoles } from '@/lib/classic/powers'
import { noRoleHolderStatement } from '@/lib/classic/code-ids'
import { isVerifiedToken } from '@/lib/tokens/verified'
import { shortAddress } from '@/lib/sanitize'

export function TokenIdentity({ id, kind, detail }: { id: string; kind?: string; detail?: boolean }) {
	const origin = kind === 'CURVE' ? 'Curve' : kind === 'CLASSIC' ? 'Classic' : 'Origin unknown'
	return (
		<span className="block break-all text-[11px] font-normal leading-snug" title={id}>
			{origin} · {isVerifiedToken(id) ? 'Listed as verified' : 'Unverified'} · {detail ? id : shortAddress(id)}
			{detail && <span className="block break-normal">Classic and Curve use separate registries. Compare the full program ID before acting.</span>}
		</span>
	)
}

/** The live powers over this token (audit M-12): read from the token program, or a static notice. */
export function RoleDisclosure({
	roles,
	failed,
	published,
	codeId,
	me,
	creator,
}: {
	roles?: ClassicRoles
	failed?: boolean
	published: readonly string[]
	/** The token program's code id from the chain: undefined while loading, null if unreadable. */
	codeId: string | null | undefined
	me?: string
	creator?: string
}) {
	const powers = roles && codeId && published.includes(codeId.toLowerCase()) ? classicPowers(roles) : []
	const who = (holders: string[]) =>
		holders
			.slice(0, 3)
			.map((h) => (h === me?.toLowerCase() ? 'you' : h === creator?.toLowerCase() ? `the creator (${shortAddress(h)})` : shortAddress(h)))
			.join(', ') + (holders.length > 3 ? ` and ${holders.length - 3} more` : '')
	return (
		<div className="w-full rounded-xl border border-[#FFB547]/40 bg-[#FFB547]/[6%] p-4 text-[12px] leading-relaxed text-[#FDFDFD]/85">
			<p className="mb-1 font-semibold text-[#FFB547]">Classic role information</p>
			{!codeId || !published.includes(codeId.toLowerCase()) ? (
				<p>Capabilities unknown. The program code has not been verified. Do not rely on self-reported roles.</p>
			) : !roles ? (
				<p>{failed ? CLASSIC_POWERS_NOTICE : 'Reading the token’s roles from the chain…'}</p>
			) : powers.length === 0 ? (
				// Only for code this site vouches for: other code can report anything (re-check RCF-08).
				<p>{noRoleHolderStatement(codeId, published)}</p>
			) : (
				<ul className="flex list-disc flex-col gap-1 pl-4">
					{powers.map((p) => (
						<li key={p.role}>
							{p.role}: {who(p.holders)} {p.can}.
						</li>
					))}
				</ul>
			)}
		</div>
	)
}
