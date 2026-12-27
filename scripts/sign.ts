import { $ } from 'bun'

/**
 * On an Intel Mac, Bun 1.4.2 appends the program to its own executable and
 * keeps the old signature, which then no longer matches. Apple silicon builds
 * are signed correctly.
 */
export async function repairSignature(path: string): Promise<void> {
  if (process.platform === 'darwin' && process.arch === 'x64') {
    await $`codesign --force --sign - ${path}`.quiet()
  }
}
