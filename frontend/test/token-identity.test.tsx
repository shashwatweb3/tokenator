import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { TokenIdentity, RoleDisclosure } from '@/components/common/token-identity'

const id = '0x' + 'ab'.repeat(32)
const other = '0x' + 'cd'.repeat(32)
it('separates identical names by registry and address and makes unknown origins explicit', () => {
	const html = renderToStaticMarkup(<><div>Moon<TokenIdentity id={id} kind="CLASSIC" /></div>
		<div>Moon<TokenIdentity id={other} kind="CURVE" /></div><TokenIdentity id={id} detail /></>)
	expect(html).toContain('Classic')
	expect(html).toContain('Curve')
	expect(html).toContain(id)
	expect(html).toContain(other)
	expect(html).toContain('Origin unknown')
	expect(html).toContain('Unverified')
	expect(html).toContain('separate registries')
})
it('role responses alone never certify code, even with a reported admin', () => {
	const roles = { admins: [id], burners: [other], minters: [id], totalSupply: BigInt(1), maxSupply: BigInt(5) }
	for (const code of [undefined, null, other]) {
		const text = renderToStaticMarkup(<RoleDisclosure roles={roles} codeId={code} published={[id]} />)
		expect(text).toMatch(/unknown/)
		expect(text).not.toMatch(/can mint|can burn|shut the token/)
	}
	const known = renderToStaticMarkup(<RoleDisclosure roles={roles} codeId={id} published={[id]} />)
	expect(known).toMatch(/can mint/)
	expect(known).not.toContain('shut the token program down')
})
