import { expect, test } from 'bun:test'

const ROOT = `${import.meta.dir}/..`

test.if(process.platform !== 'win32')(
  'the example runs to the end and finds the note that it writes',
  async () => {
    const child = Bun.spawn(['sh', `${ROOT}/examples/team-knowledge/run.sh`], {
      env: {
        ...process.env,
        LANGONROCK: `${process.execPath} ${ROOT}/src/cli.ts`
      },
      stdout: 'pipe',
      stderr: 'pipe'
    })
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited
    ])
    const [, found = ''] = output.split('query search out of memory\n')

    expect(code).toBe(0)
    expect(error).not.toContain('warn:')
    expect(output).toContain('Restart the `orders-ingest` job')
    expect(found).toContain('2026-incident\tops\tnote')
    expect(output.match(/"parent":/g)).toHaveLength(2)
  },
  20_000
)
