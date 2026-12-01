import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveHostLocale } from '../src/host-locale.ts'

test('an explicit Chinese preference overrides the system locale', () => {
  assert.equal(resolveHostLocale('zh-CN', 'en-US'), 'zh')
  assert.equal(resolveHostLocale('ZH', 'en-US'), 'zh')
})

test('an explicit non-Chinese preference overrides a Chinese system locale', () => {
  assert.equal(resolveHostLocale('en', 'zh-CN'), 'en')
  assert.equal(resolveHostLocale('fr-FR', 'zh-CN'), 'en')
})

test('a missing or blank language preference uses the system locale', () => {
  assert.equal(resolveHostLocale(undefined, 'zh-TW'), 'zh')
  assert.equal(resolveHostLocale('', 'zh-CN'), 'zh')
  assert.equal(resolveHostLocale('  ', 'en-US'), 'en')
  assert.equal(resolveHostLocale(null, 'fr-FR'), 'en')
})
