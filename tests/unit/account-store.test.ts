import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../../src/main/store/account-store'

let dir: string
let file: string
let store: AccountStore

const alice = {
  sub: 'google-sub-1',
  email: 'alice@gmail.com',
  name: 'Alice Chen',
  picture: 'https://lh3.googleusercontent.com/a/avatar'
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mia-accounts-'))
  file = join(dir, 'mia-account.json')
  store = new AccountStore(file)
})

describe('AccountStore', () => {
  it('starts signed out and persists the Google profile session across restarts', () => {
    expect(store.load()).toBeNull()
    store.setCurrentUser(alice)
    expect(existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, user: alice })

    const reloaded = new AccountStore(file)
    expect(reloaded.load()).toEqual(alice)
    expect(reloaded.getCurrentUser()).toEqual(alice)
  })

  it('clears the session on logout', () => {
    store.load()
    store.setCurrentUser(alice)
    store.clear()
    expect(store.getCurrentUser()).toBeNull()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1 })
    expect(new AccountStore(file).load()).toBeNull()
  })

  it('backs up a corrupt session file and ignores invalid users', () => {
    writeFileSync(file, '{ broken json')
    expect(new AccountStore(file).load()).toBeNull()
    expect(existsSync(`${file}.bak`)).toBe(true)
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('{ broken json')

    writeFileSync(file, JSON.stringify({ version: 1, user: { email: 'missing-name@gmail.com' } }))
    expect(new AccountStore(file).load()).toBeNull()
  })
})
