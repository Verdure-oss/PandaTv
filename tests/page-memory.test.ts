import { beforeEach, expect, test } from 'vitest'
import type { MediaItem, Page } from '../src/contract/types'
import { pageMemory, pageMemoryKey } from '../src/renderer/page-memory'

const page = (size: number): Page<MediaItem> => ({
  items: [{ id: '1', type: 'movie', title: 'x'.repeat(size), genres: [], poster: null, backdrop: null }],
  next: null,
})

beforeEach(() => pageMemory.clear())

test('page memory evicts old entries to stay under its byte budget', () => {
  const large = page(2 * 1024 * 1024)
  for (let i = 0; i < 5; i++) pageMemory.savePages('page:test:' + i, [large])
  expect(pageMemory.get('page:test:0')).toBeUndefined()
  expect(pageMemory.get('page:test:4')?.pages).toEqual([large])
})

test('page memory keys sort query parameters and clear drops all entries', () => {
  expect(pageMemoryKey('/channel/movie', new URLSearchParams('b=2&a=1'))).toBe('/channel/movie?a=1&b=2')
  pageMemory.savePosition('/channel/movie?a=1', 120)
  expect(pageMemory.get('/channel/movie?a=1')?.top).toBe(120)
  pageMemory.clear()
  expect(pageMemory.get('/channel/movie?a=1')).toBeUndefined()
})
