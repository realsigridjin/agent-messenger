import { describe, expect, it } from 'bun:test'

import { resolveName, withoutHonorific } from './names'

describe('resolveName', () => {
  it('drops a trailing 님 or 씨, with or without a space', () => {
    expect(['길동님', '길동 님', '길동씨', ' 길동 씨 '].map(withoutHonorific)).toEqual(['길동', '길동', '길동', '길동'])
    expect(withoutHonorific('님')).toBe('')
  })

  it('prefers the name as given, then without the honorific, then the one name containing it', () => {
    expect(resolveName('선생님', ['선생', '선생님'], 'friend')).toBe('선생님')
    expect(resolveName('길동님', ['홍길동', '길동'], 'friend')).toBe('길동')
    expect(resolveName('길동님', ['홍길동', '홍길동'], 'friend')).toBe('홍길동')
  })

  it('refuses an honorific alone, and several or no names containing the rest', () => {
    expect(() => resolveName('님', ['선생님'], 'friend')).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(() => resolveName('길동', ['홍길순'], 'friend')).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(() => resolveName('민지', ['김민지', '이민지'], 'friend')).toThrow(
      expect.objectContaining({ code: 'ambiguous', candidates: ['김민지', '이민지'] }),
    )
  })
})
