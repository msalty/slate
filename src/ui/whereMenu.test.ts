/**
 * The folders the menu beside a note's title lists: nearest first, outward to
 * the top of the vault, which is the menu's whole order. (The vault itself is
 * added by the menu, after these.)
 */

import { describe, expect, it } from 'vitest'
import { enclosingFolders } from './whereMenu'

describe('the folders a note is in', () => {
  it('lists the nearest folder first, then each one around it', () => {
    expect(enclosingFolders('Work/Clients/Acme')).toEqual(['Work/Clients/Acme', 'Work/Clients', 'Work'])
  })

  it('is one folder for a note one folder deep', () => {
    expect(enclosingFolders('Recipes')).toEqual(['Recipes'])
  })

  it('is none for a note at the top of the vault', () => {
    expect(enclosingFolders('')).toEqual([])
  })

  it('ignores a stray slash at either end', () => {
    expect(enclosingFolders('/Work/Clients/')).toEqual(['Work/Clients', 'Work'])
  })
})
