import { $ } from 'bun'
import { resolve } from 'node:path'

const repo = resolve(import.meta.dir, '..')
const outdir = `${repo}/dist/client`

await $`rm -rf ${outdir}`

const built = await Bun.build({
  entrypoints: [`${repo}/src/client/client.ts`],
  outdir,
  target: 'browser',
  format: 'esm'
})

if (!built.success) {
  throw new AggregateError(built.logs, 'client build failed')
}

await $`bunx --no-install tsc --project ${repo}/tsconfig.client.json --outDir ${outdir}/types`
