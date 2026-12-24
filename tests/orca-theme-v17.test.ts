// v17: panel stylesheet follows Orca host theme tokens and html.light/dark
// class instead of OS prefers-color-scheme.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../panel/style.css', import.meta.url), 'utf8')

test('panel style uses Orca theme variables', () => {
  for (const token of [
    '--orca-background',
    '--orca-foreground',
    '--orca-card',
    '--orca-card-foreground',
    '--orca-border',
    '--orca-radius',
    '--orca-muted',
    '--orca-muted-foreground',
    '--orca-secondary',
    '--orca-secondary-foreground',
    '--orca-accent',
    '--orca-primary',
    '--orca-primary-foreground',
    '--orca-destructive',
    '--orca-ring',
    '--orca-font-sans'
  ]) {
    assert.ok(css.includes(`var(${token}`), `expected var(${token}...) in panel/style.css`)
  }
})

test('panel body and card follow Orca tokens with fallbacks', () => {
  assert.match(css, /body\{[^}]*background:var\(--orca-background,/)
  assert.match(css, /body\{[^}]*color:var\(--orca-foreground,/)
  assert.match(css, /body\{[^}]*font:[^;]*var\(--orca-font-sans,/)
  assert.match(css, /\.card\{[^}]*background:var\(--orca-card,/)
  assert.match(css, /\.card\{[^}]*border:1px solid var\(--orca-border,/)
  assert.match(css, /\.card\{[^}]*border-radius:var\(--orca-radius,/)
})

test('panel does not rely on prefers-color-scheme for theme', () => {
  assert.ok(!/prefers-color-scheme/.test(css), 'style.css must not use @media(prefers-color-scheme)')
  assert.match(css, /html\.dark\{/, 'dark fallbacks should key off html.dark')
})
