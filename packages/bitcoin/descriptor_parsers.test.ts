import { describe, expect, it } from 'vitest'
import { SingleSigAccount } from './account'
import { MultisigDescriptorParser, SinglesigDescriptorParser } from './descriptor_parsers'
import * as descriptors from './descriptor_utils'
import { InvalidFormatError } from './errors'
import { Network } from './network'
import { Xpub } from './xpub'

const UNSUPPORTED_KEY_PATH_MESSAGE =
  'Unsupported key path. Each key in the descriptor must end in /<0;1>/*, /0/* or /1/*.'
const MIXED_KEY_PATH_MESSAGE = 'Every key in the descriptor must end in the same path.'

const INVALID_KEY_PATHS = [
  '/2/*',
  '/9/<0;1>/*',
  '/0/5/*',
  "/0'/*",
  '/0h/*',
  '/0H/*',
  '/0/*h',
  '/<0;1>/*h',
  '/0/1',
  '/*',
  '/',
  '/<1;0>/*',
  '/<0;1;2>/*',
] as const

const VALID_KEY_PATHS = ['/<0;1>/*', '/**', '/0/*', '/1/*'] as const

/**
 * Used for descriptors that we could not get a checksum from another source
 */
function withChecksum(str: string) {
  return descriptors.checksum(str).expect('valid checksum')
}

const TEST_XPUB_STR =
  'xpub6CoK65dNvMYXaBDCfHautt78ZrbZ3pPL46782nrjJtLXWKHTxYdFEfrionLgaQtUKw8vUeKda4ynE4sUiUgr4rR9nrqjexjUhZVpWkJULVr'

const TPUB_STR =
  'tpubDD79jZKTZMENaFCfsbnRp3vS3jL4qbrQXUXc8egs34ixe8ovvkUBRx9U1YHkk3aiQfGzLijUEVkjCBSDPT2DxN4NWKzZT9cT3RGkBm7NzcA'

describe('SinglesigDescriptorParser with core xpub/tpub', () => {
  it('parses descriptor with xpub (mainnet)', () => {
    const descriptor = `wpkh(${TEST_XPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    const expectedXpub = Xpub.fromString(TEST_XPUB_STR).expect('valid xpub')
    expect(result.keyExpression.xpub.toString()).toEqual(expectedXpub.toString())
    expect(result.keyExpression.xpub.network).toEqual(Network.Mainnet)
    expect(result.scriptType).toBe('p2wpkh')
  })

  it('parses descriptor with tpub (testnet)', () => {
    const descriptor = `wpkh(${TPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    const expectedXpub = Xpub.fromString(TPUB_STR).expect('valid xpub')
    expect(result.keyExpression.xpub.toString()).toEqual(expectedXpub.toString())
    expect(result.keyExpression.xpub.network).toEqual(Network.Testnet)
    expect(result.scriptType).toBe('p2wpkh')
  })

  it('parses descriptor with key origin', () => {
    const descriptor = `wpkh([00000000/84h/0h/0h]${TEST_XPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpression.xpub.network).toEqual(Network.Mainnet)
    expect(result.keyExpression.keyOrigin?.fingerprint).toBe('00000000')
    expect(result.scriptType).toBe('p2wpkh')
  })

  it('parses descriptor with address ranges', () => {
    const descriptor = `wpkh(${TEST_XPUB_STR}/<0;1>/*)`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpression.xpub.network).toEqual(Network.Mainnet)
    expect(result.scriptType).toBe('p2wpkh')
  })

  it('parses descriptor with checksum', () => {
    const descriptor = withChecksum(`wpkh(${TEST_XPUB_STR}/0/*)`)
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpression.xpub.network).toEqual(Network.Mainnet)
    expect(result.scriptType).toBe('p2wpkh')
  })

  it('parses P2SH-P2WPKH descriptor', () => {
    const descriptor = `sh(wpkh(${TEST_XPUB_STR}/0/*))`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.scriptType).toBe('p2sh-p2wpkh')
  })

  it('parses descriptor with no key origin (keyOrigin is null)', () => {
    const descriptor = `wpkh(${TEST_XPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpression.keyOrigin).toBeNull()
  })

  it('parses descriptor with fingerprint but no derivation path', () => {
    const descriptor = `wpkh([00000000/]${TEST_XPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpression.keyOrigin?.fingerprint).toBe('00000000')
    expect(result.keyExpression.keyOrigin?.derivationPath).toBeNull()
  })

  it('rejects descriptor containing SLIP-132 ypub/zpub/etc keys', () => {
    const ypub =
      'ypub6Tu7BpNSDRwABVbsvvig6MfbiGGFBxs1AUs9yepHEtADtK3TZwMpFrBWvL2ipceeFLytz5VueXQXzKzSHpJbmnKgB1A3Yko18YqeLgRr4VK'
    const descriptor = `wpkh(${ypub}/0/*)`

    const result = SinglesigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
  })

  it('rejects invalid fingerprint format', () => {
    const descriptor = `wpkh([zzzzzzzz/84h/0h/0h]${TEST_XPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
  })

  it('rejects invalid derivation path format', () => {
    const descriptor = `wpkh([00000000/84x/0h/0h]${TEST_XPUB_STR}/0/*)`
    const result = SinglesigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
  })

  it('rejects checksum mismatch', () => {
    const desc = `wpkh(${TEST_XPUB_STR}/0/*)`
    const descriptor = `${desc}#deadbeef` // intentionally wrong
    const result = SinglesigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
  })

  it.each(INVALID_KEY_PATHS)('rejects unsupported key path %s', (path) => {
    const result = SinglesigDescriptorParser.parse(`wpkh([00000000/84h/0h/0h]${TEST_XPUB_STR}${path})`)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe(UNSUPPORTED_KEY_PATH_MESSAGE)
  })

  it.each([
    `tr(${TEST_XPUB_STR}/<0;1>/*,{pk(${TPUB_STR}/<0;1>/*)})`,
    `wpkh(${TEST_XPUB_STR}/[junk]/0/*)`,
    `wpkh(${TEST_XPUB_STR}/0/*[00000000])`,
  ])('rejects malformed descriptor %s', (descriptor) => {
    const result = SinglesigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe(UNSUPPORTED_KEY_PATH_MESSAGE)
  })

  it('rejects trailing text after a closed wrapper', () => {
    const result = SinglesigDescriptorParser.parse(`wpkh(${TEST_XPUB_STR}/<0;1>/*)junk`)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe('Unclosed script wrapper')
  })

  it('rejects a key with no path when origin is missing', () => {
    const result = SinglesigDescriptorParser.parse(`wpkh(${TEST_XPUB_STR})`)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe(UNSUPPORTED_KEY_PATH_MESSAGE)
  })

  it.each(
    VALID_KEY_PATHS.flatMap((path) =>
      ["[00000000/84'/0'/0']", '[00000000/84h/0h/0h]'].flatMap((origin) =>
        [false, true].map((checksummed) => ({ path, origin, checksummed })),
      ),
    ),
  )('accepts $path with origin $origin (checksum=$checksummed)', ({ path, origin, checksummed }) => {
    const raw = `wpkh(${origin}${TEST_XPUB_STR}${path})`
    const descriptor = checksummed ? withChecksum(raw) : raw
    const result = SinglesigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpression.xpub.toString()).toBe(TEST_XPUB_STR)
    expect(result.keyExpression.keyOrigin?.fingerprint).toBe('00000000')
    expect(result.scriptType).toBe('p2wpkh')
  })
})

describe('MultisigDescriptorParser with core xpub/tpub', () => {
  const MULTISIG_XPUB_1 =
    'xpub6DRLRDFmCH8MNwepL9RMBjRv5P2XidDj2uZ9NpFwx33uEu8NcoDHkipwtrZ17iaZmKWMfaBCeaNHWWd7AXN3YaRZrQrzeomF3WUYoeaQeAJ'
  const MULTISIG_XPUB_2 =
    'xpub6C2rutq6jJnZVMQxBtmAEGS9HitPFCsMouoL7FazS8sTojgwJfvv4kehuBqTeAggScs1mPuuWoFZCt1wqFWH5Qrk6edVogQevJbsSSQR92j'
  const MULTISIG_XPUB_3 =
    'xpub6BjX8bohDbdPjr486W3sTVHepnrFwUfeLbVUBCt5BJzYvEGaZ3w3cAWGJ9UTANAvdfythferf1ScXuyRs7oavkqVAbB38ofX4dGx7E9KG7m'

  it('parses P2WSH descriptor with sortedmulti', () => {
    const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2}/<0;1>/*,${MULTISIG_XPUB_3}/<0;1>/*))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpressions).toHaveLength(3)
    expect(result.keyExpressions[0]?.xpub.network).toEqual(Network.Mainnet)
    expect(result.scriptType).toBe('p2wsh')
    expect(result.threshold).toBe(2)
    expect(result.isSorted).toBe(true)
  })

  it('parses P2SH-P2WSH descriptor', () => {
    const descriptor = `sh(wsh(sortedmulti(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2}/<0;1>/*,${MULTISIG_XPUB_3}/<0;1>/*)))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.scriptType).toBe('p2sh-p2wsh')
    expect(result.threshold).toBe(2)
    expect(result.isSorted).toBe(true)
  })

  it('parses descriptor with multi (not sorted)', () => {
    const descriptor = `wsh(multi(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2}/<0;1>/*,${MULTISIG_XPUB_3}/<0;1>/*))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.isSorted).toBe(false)
  })

  it('parses descriptor with key origins', () => {
    const descriptor = `sh(wsh(sortedmulti(2,[00000000/49/0/0]${MULTISIG_XPUB_1}/<0;1>/*,[11111111/49/0/0]${MULTISIG_XPUB_2}/<0;1>/*,[22222222/49/0/0]${MULTISIG_XPUB_3}/<0;1>/*)))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpressions[0]?.keyOrigin?.fingerprint).toBe('00000000')
    expect(result.keyExpressions[1]?.keyOrigin?.fingerprint).toBe('11111111')
    expect(result.keyExpressions[2]?.keyOrigin?.fingerprint).toBe('22222222')
  })

  it('parses descriptor with checksum', () => {
    const descriptor = withChecksum(
      `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2}/<0;1>/*,${MULTISIG_XPUB_3}/<0;1>/*))`,
    )
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.scriptType).toBe('p2wsh')
    expect(result.threshold).toBe(2)
  })

  it('parses multisig descriptors with no origin brackets (keyOrigin is null)', () => {
    const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2}/<0;1>/*,${MULTISIG_XPUB_3}/<0;1>/*))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    for (const ke of result.keyExpressions) {
      expect(ke.keyOrigin).toBeNull()
    }
  })

  it('parses multisig descriptors with fingerprint but no derivation path', () => {
    const descriptor = `wsh(sortedmulti(2,[00000000/]${MULTISIG_XPUB_1}/<0;1>/*,[11111111/]${MULTISIG_XPUB_2}/<0;1>/*,[22222222/]${MULTISIG_XPUB_3}/<0;1>/*))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpressions[0]?.keyOrigin?.fingerprint).toBe('00000000')
    expect(result.keyExpressions[0]?.keyOrigin?.derivationPath).toBeNull()
  })

  it.each([...INVALID_KEY_PATHS, '/[junk]/0/*', '/0/*[00000000]'])(
    'rejects unsupported middle cosigner key path %s',
    (path) => {
      const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2}${path},${MULTISIG_XPUB_3}/<0;1>/*))`
      const result = MultisigDescriptorParser.parse(descriptor)
      expect(result.isErr()).toBe(true)
      const err = result.unwrapErr()
      expect(err).toBeInstanceOf(InvalidFormatError)
      expect(err.message).toBe(UNSUPPORTED_KEY_PATH_MESSAGE)
    },
  )

  it('rejects a key with no path', () => {
    const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/<0;1>/*,${MULTISIG_XPUB_2},${MULTISIG_XPUB_3}/<0;1>/*))`
    const result = MultisigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe(UNSUPPORTED_KEY_PATH_MESSAGE)
  })

  it('rejects branchless multisig descriptors', () => {
    const descriptor = `wsh(sortedmulti(2,[00000000/48h/0h/0h/2h]${MULTISIG_XPUB_1},[11111111/48h/0h/0h/2h]${MULTISIG_XPUB_2}))`
    const result = MultisigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe(UNSUPPORTED_KEY_PATH_MESSAGE)
  })

  it.each(
    VALID_KEY_PATHS.flatMap((path) =>
      ["[00000000/48'/0'/0'/2']", '[00000000/48h/0h/0h/2h]'].flatMap((origin) =>
        [false, true].map((checksummed) => ({ path, origin, checksummed })),
      ),
    ),
  )('accepts $path with origin $origin (checksum=$checksummed)', ({ path, origin, checksummed }) => {
    const raw = `wsh(sortedmulti(2,${origin}${MULTISIG_XPUB_1}${path},${origin}${MULTISIG_XPUB_2}${path},${origin}${MULTISIG_XPUB_3}${path}))`
    const descriptor = checksummed ? withChecksum(raw) : raw
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpressions).toHaveLength(3)
    expect(result.scriptType).toBe('p2wsh')
  })

  it.each([
    ['/0/*', '/1/*', '/0/*'],
    ['/0/*', '/<0;1>/*', '/<0;1>/*'],
    ['/1/*', '/**', '/**'],
  ] as const)('rejects mixed key path kinds (%s, %s, %s)', (p1, p2, p3) => {
    const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}${p1},${MULTISIG_XPUB_2}${p2},${MULTISIG_XPUB_3}${p3}))`
    const result = MultisigDescriptorParser.parse(descriptor)
    expect(result.isErr()).toBe(true)
    const err = result.unwrapErr()
    expect(err).toBeInstanceOf(InvalidFormatError)
    expect(err.message).toBe(MIXED_KEY_PATH_MESSAGE)
  })

  it('accepts /** mixed with /<0;1>/*', () => {
    const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/**,${MULTISIG_XPUB_2}/<0;1>/*,${MULTISIG_XPUB_3}/**))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpressions).toHaveLength(3)
    expect(result.scriptType).toBe('p2wsh')
  })

  it('accepts all /1/* cosigner paths', () => {
    const descriptor = `wsh(sortedmulti(2,${MULTISIG_XPUB_1}/1/*,${MULTISIG_XPUB_2}/1/*,${MULTISIG_XPUB_3}/1/*))`
    const result = MultisigDescriptorParser.parse(descriptor).expect('valid descriptor')

    expect(result.keyExpressions).toHaveLength(3)
    expect(result.scriptType).toBe('p2wsh')
  })
})

describe('BlueWallet 8.0.4 Show XPUB descriptors', () => {
  const bluewalletFixtures = [
    {
      name: 'BIP44 pkh',
      descriptor:
        "pkh([73c5da0a/44'/0'/0']xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj)",
      withBranch:
        "pkh([73c5da0a/44'/0'/0']xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj/<0;1>/*)",
      scriptType: 'p2pkh' as const,
      path: 'm/44h/0h/0h',
      xpub: 'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj',
      receive0: '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA',
      change0: '1J3J6EvPrv8q6AC3VCjWV45Uf3nssNMRtH',
    },
    {
      name: 'BIP49 sh(wpkh)',
      descriptor:
        "sh(wpkh([73c5da0a/49'/0'/0']xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7))",
      withBranch:
        "sh(wpkh([73c5da0a/49'/0'/0']xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7/<0;1>/*))",
      scriptType: 'p2sh-p2wpkh' as const,
      path: 'm/49h/0h/0h',
      xpub: 'xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7',
      receive0: '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf',
      change0: '34K56kSjgUCUSD8GTtuF7c9Zzwokbs6uZ7',
    },
    {
      name: 'BIP84 wpkh',
      descriptor:
        "wpkh([73c5da0a/84'/0'/0']xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V)",
      withBranch:
        "wpkh([73c5da0a/84'/0'/0']xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V/<0;1>/*)",
      scriptType: 'p2wpkh' as const,
      path: 'm/84h/0h/0h',
      xpub: 'xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V',
      receive0: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      change0: 'bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el',
    },
    {
      name: 'BIP86 tr',
      descriptor:
        "tr([73c5da0a/86'/0'/0']xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ)",
      withBranch:
        "tr([73c5da0a/86'/0'/0']xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ/<0;1>/*)",
      scriptType: 'p2tr' as const,
      path: 'm/86h/0h/0h',
      xpub: 'xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ',
      receive0: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
      change0: 'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7',
    },
  ]

  it.each(bluewalletFixtures)(
    'parses $name and derives the same descriptor and addresses as /<0;1>/*',
    ({ descriptor, withBranch, scriptType, path, xpub, receive0, change0 }) => {
      const parsed = SinglesigDescriptorParser.parse(descriptor).expect('valid BlueWallet descriptor')
      expect(parsed.scriptType).toBe(scriptType)
      expect(parsed.keyExpression.keyOrigin?.fingerprint).toBe('73c5da0a')
      expect(parsed.keyExpression.keyOrigin?.derivationPath?.toString()).toBe(path)
      expect(parsed.keyExpression.xpub.toString()).toBe(xpub)

      const account = SingleSigAccount.fromDescriptor(descriptor).expect('valid single-sig account')
      const expectedAccount = SingleSigAccount.fromDescriptor(withBranch).expect('valid branched account')
      expect(account.descriptor()).toBe(expectedAccount.descriptor())
      expect(account.address(0, 0).toString()).toBe(receive0)
      expect(account.address(1, 0).toString()).toBe(change0)
    },
  )

  it.each([
    {
      name: 'pkh with BIP84 origin path',
      descriptor:
        "pkh([73c5da0a/84'/0'/0']xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V)",
      path: 'm/84h/0h/0h',
    },
    {
      name: 'Breadwallet pkh with 0h origin path',
      descriptor:
        "pkh([73c5da0a/0']xpub68jrRzQopSUQm76hJ6TNtiJMJfhj38u1X12xCzExrw388hcN443UVnYpswdUkV7vPJ3KayiCdp3Q5E23s4wvkucohVTh7eSstJdBFyn2DMx)",
      path: 'm/0h',
    },
  ])('uses the script wrapper without a purpose allowlist ($name)', ({ descriptor, path }) => {
    const parsed = SinglesigDescriptorParser.parse(descriptor).expect('valid pkh descriptor')
    expect(parsed.scriptType).toBe('p2pkh')
    expect(parsed.keyExpression.keyOrigin?.fingerprint).toBe('73c5da0a')
    expect(parsed.keyExpression.keyOrigin?.derivationPath?.toString()).toBe(path)
  })

  it('rejects a branchless xprv with the private-key message', () => {
    const xprv =
      'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi'
    const result = SinglesigDescriptorParser.parse(`wpkh([73c5da0a/84'/0'/0']${xprv})`)
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.unwrapErr().message).toContain('extended private key')
    }
  })

  it.each([
    ['origin-less branchless wpkh', `wpkh(${TEST_XPUB_STR})`],
    ['fingerprint-only origin without path', `wpkh([73c5da0a]${TEST_XPUB_STR})`],
    ['fingerprint with trailing slash and no path', `wpkh([73c5da0a/]${TEST_XPUB_STR})`],
    ['empty fingerprint with origin path', `wpkh([/84'/0'/0']${TEST_XPUB_STR})`],
    ['origin with interior empty path step', `wpkh([73c5da0a/84'//0']${TEST_XPUB_STR})`],
    ['origin with trailing slash after valid step', `wpkh([73c5da0a/84'/0'/0'/]${TEST_XPUB_STR})`],
    ['unclosed wrapper ending in slash', `wpkh([73c5da0a/84'/0'/0']${TEST_XPUB_STR}/`],
    ['unclosed wrapper ending in star', `wpkh([73c5da0a/84'/0'/0']${TEST_XPUB_STR}*`],
    ['unclosed nested sh(wpkh) wrapper', `sh(wpkh([73c5da0a/49'/0'/0']${TEST_XPUB_STR})`],
    ['branchless Taproot script path', `tr([73c5da0a/86'/0'/0']${TEST_XPUB_STR},pk(${TEST_XPUB_STR}))`],
    ['trailing text after descriptor', `wpkh([73c5da0a/84'/0'/0']${TEST_XPUB_STR})junk`],
  ])('rejects %s', (_, descriptor) => {
    expect(SinglesigDescriptorParser.parse(descriptor).isErr()).toBe(true)
  })
})
