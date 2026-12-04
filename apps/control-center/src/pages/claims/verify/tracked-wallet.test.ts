import { Wallets } from '@hoseki/packages/testing'
import { assert, describe, expect, it } from 'vitest'
import { parseTrackedWallet } from './tracked-wallet'

// As Sparrow exports it, with each key's fingerprint and derivation path.
const multisigWithOrigins =
  'wsh(sortedmulti(2,[98950b2a/48h/0h/0h/2h]xpub6FF4wJMrZjWwm8PpJhJJcD3uircG7QKMaijiZhiFmBoaNX2MJiyqZmQ1aYAu59VawDppV25P7PVwtFsnynPjMFq8DNwo1sPyNdher6jFEug/<0;1>/*,[1d25c06f/48h/0h/0h/2h]xpub6DfQuReLSBLxpNjNJsTFDKsA3FpoiRVuymrkmKYG7j7sFxdJdnC3DWZg9bahkxQoNqzq6CmYDZPeQhgpL63sBhMFZPvH2CuR6mnaaSiseNJ/<0;1>/*,[1d177351/48h/0h/0h/2h]xpub6F5dv5ncJreUTNJ89xwAfuzLGJ17CfuQeo9jPwQ5CLqyGoAnkN6QZMWtoMi73MREyJbWh4o521Ye3DFuRDhkigf8ocJtW4DadaSszNieAgr/<0;1>/*))#asdthwfj'

describe('parseTrackedWallet', () => {
  it('reads a multisig descriptor and keeps its key origins', () => {
    const wallet = parseTrackedWallet(multisigWithOrigins, 'p2pkh')

    assert(wallet?.kind === 'multisig')
    expect(wallet.account.descriptor()).toBe(Wallets.multisigNativeSegwitAccount.descriptor())
    expect(wallet.keystores.map((keystore) => keystore.derivationPath)).toEqual(Array(3).fill('m/48h/0h/0h/2h'))
  })

  it('reads a multisig descriptor without key origins', () => {
    const wallet = parseTrackedWallet(Wallets.multisigNativeSegwitAccount.toString(), 'p2pkh')

    assert(wallet?.kind === 'multisig')
    expect(wallet.account.threshold).toBe(2)
    expect(wallet.keystores.map((keystore) => keystore.derivationPath)).toEqual([null, null, null])
  })

  it('reads a multisig export with Ypub keys, as Casa writes it', () => {
    const casa =
      'sh(wsh(sortedmulti(2,[af29b904/]Ypub6ihJP1GWiGzh4wgcmx1n8azoWxa8rsvDjmXLEz9Mk1z64xPFj1cyqBiwtTtvUaiWQJnkuEra7Mo9iZVbgxj8be6M9vmGwwbKixUW9C6GoFD/<0;1>/*,[a6713122/49/0/9]Ypub6iPSKFEXk26Jdhwbahm7fXQRws41PLG7hUaeCRCJQZmU7cdraZ5mBFgSbJUwfBJ6jTKuRvjdACAnU4ufr1h6vwiYyFFngkGgfiCaTPv2eME/<0;1>/*,[e699b76c/49/0/9]Ypub6igtCKM336QNjeE57irwVReUTogipbtuX9pEk2a8Vhz838D7YrXBFiwR9QGrMhD2xqLHrf7yZNRwbAf1Hrijym7oaxj6CqRckGRG3xuseqe/<0;1>/*)))'

    const wallet = parseTrackedWallet(casa, 'p2pkh')

    assert(wallet?.kind === 'multisig')
    expect(wallet.account.scriptType).toBe('p2sh-p2wsh')
    expect(wallet.keystores.map((keystore) => keystore.derivationPath)).toEqual([null, 'm/49/0/9', 'm/49/0/9'])
  })

  it('reads a single-sig descriptor with its own script type', () => {
    const wallet = parseTrackedWallet(Wallets.singlesigNativeSegwitAccount.descriptor(), 'p2pkh')

    expect(wallet).toEqual({ kind: 'singlesig', account: Wallets.singlesigNativeSegwitAccount })
  })

  it('reads a plain xpub with the chosen script type', () => {
    const wallet = parseTrackedWallet(` ${Wallets.taproot.toString()}\n`, 'p2tr')

    expect(wallet).toEqual({ kind: 'singlesig', account: Wallets.singlesigTaprootAccount })
  })

  it('requires a choice for a plain xpub or tpub', () => {
    const bip32Vector1Xpub =
      'xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8'
    const tpub =
      'tpubDD79jZKTZMENaFCfsbnRp3vS3jL4qbrQXUXc8egs34ixe8ovvkUBRx9U1YHkk3aiQfGzLijUEVkjCBSDPT2DxN4NWKzZT9cT3RGkBm7NzcA'
    const ypub =
      'ypub6Tu7BpNSDRwABVbsvvig6MfbiGGFBxs1AUs9yepHEtADtK3TZwMpFrBWvL2ipceeFLytz5VueXQXzKzSHpJbmnKgB1A3Yko18YqeLgRr4VK'
    const zpub =
      'zpub6rTqhQyDDidVGmbSL1AAK4J8untSw4NKtK9ZbaeW4u6HcWuvTrxNUoAzrCFraECK9DNXybWkVPgsze6c9sWsfKnMXYEapnNTF1d7Hv5PP31'

    expect(parseTrackedWallet(bip32Vector1Xpub, null)).toBeNull()
    expect(parseTrackedWallet(tpub, null)).toBeNull()

    const legacyXpub = parseTrackedWallet(bip32Vector1Xpub, 'p2pkh')
    assert(legacyXpub?.kind === 'singlesig')
    expect(legacyXpub.account.descriptor()).toBe(`pkh(${bip32Vector1Xpub}/<0;1>/*)#nusm4y9w`)

    const nativeTpub = parseTrackedWallet(tpub, 'p2wpkh')
    assert(nativeTpub?.kind === 'singlesig')
    expect(nativeTpub.account.scriptType).toBe('p2wpkh')

    const multisig = parseTrackedWallet(multisigWithOrigins, null)
    assert(multisig?.kind === 'multisig')
    expect(multisig.account.descriptor()).toBe(Wallets.multisigNativeSegwitAccount.descriptor())

    expect(parseTrackedWallet(Wallets.singlesigNativeSegwitAccount.descriptor(), null)).toEqual({
      kind: 'singlesig',
      account: Wallets.singlesigNativeSegwitAccount,
    })

    const nestedFromPrefix = parseTrackedWallet(ypub, null)
    assert(nestedFromPrefix?.kind === 'singlesig')
    expect(nestedFromPrefix.account.scriptType).toBe('p2sh-p2wpkh')

    const nativeFromPrefix = parseTrackedWallet(zpub, null)
    assert(nativeFromPrefix?.kind === 'singlesig')
    expect(nativeFromPrefix.account.scriptType).toBe('p2wpkh')
  })

  it.each([
    '',
    'not a wallet',
    'wsh(sortedmulti(2,xpub-garbage))',
    // One cosigner's key from a multisig export.
    'Zpub75MBfc96bjry3P4bf2yixrqZHNsNjttB4abK8h3wdnJWsWTFzuX727FzcZ9Gy1hMQmQL6avc9FhiHUsiphL6uw1ANh5yC8R9wRkCDjWcrpN',
  ])('rejects %j', (input) => {
    expect(parseTrackedWallet(input, 'p2pkh')).toBeNull()
  })

  const key = Wallets.nativeSegwitXpub.toString()
  const cosigners = Wallets.multisigNativeSegwitAccount.xpubs.map((xpub) => xpub.toString())
  const [first, second, third] = cosigners
  assert(first !== undefined && second !== undefined && third !== undefined, 'the test multisig has three keys')
  it.each([
    ['a Taproot script tree', `tr(${key}/<0;1>/*,{pk(${first}/<0;1>/*)})`],
    ['a Taproot script branch', `tr(${key}/<0;1>/*,pk(${first}/<0;1>/*))`],
    ['a Taproot multisig', `tr(${key}/<0;1>/*,sortedmulti_a(2,${first}/<0;1>/*,${second}/<0;1>/*))`],
    ['a single address', `wpkh(${key}/0/5)`],
    ['another branch', `wpkh(${key}/7/*)`],
    ['a multisig single address', `wsh(sortedmulti(2,${first}/0/5,${second}/0/5))`],
    [
      'a Taproot branch with a plain public key',
      `tr(${key}/<0;1>/*,pk(02e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13))`,
    ],
    ['an extra step before the branches', `wpkh(${key}/9/<0;1>/*)`],
    ['a multisig with keys on different branches', `wsh(sortedmulti(2,${first}/0/*,${second}/1/*,${third}/0/*))`],
    ['a multisig extra step before the branches', `wsh(sortedmulti(2,${first}/9/<0;1>/*,${second}/9/<0;1>/*))`],
  ])('rejects %s, which would be tracked as a different wallet', (_, input) => {
    expect(parseTrackedWallet(input, 'p2pkh')).toBeNull()
  })

  it.each(['/0/*', '/1/*'])('tracks a single-sig descriptor for one branch, %s, as the whole wallet', (branch) => {
    expect(parseTrackedWallet(`wpkh(${key}${branch})`, 'p2pkh')).toEqual({
      kind: 'singlesig',
      account: Wallets.singlesigNativeSegwitAccount,
    })
  })

  it('reads the /** shorthand for receive and change, as BSMS exports write it', () => {
    expect(parseTrackedWallet(`wpkh(${key}/**)`, 'p2pkh')).toEqual({
      kind: 'singlesig',
      account: Wallets.singlesigNativeSegwitAccount,
    })
    const multisig = parseTrackedWallet(
      `wsh(sortedmulti(2,${cosigners.map((cosigner) => `${cosigner}/**`).join(',')}))`,
      'p2pkh',
    )
    assert(multisig?.kind === 'multisig')
    expect(multisig.account.descriptor()).toBe(Wallets.multisigNativeSegwitAccount.descriptor())
  })

  it('reads a receive descriptor pasted with its change descriptor', () => {
    const wallet = parseTrackedWallet(`wpkh(${key}/0/*)\nwpkh(${key}/1/*)`, 'p2pkh')

    expect(wallet).toEqual({ kind: 'singlesig', account: Wallets.singlesigNativeSegwitAccount })
  })

  it('reads the script type a SLIP-132 key implies, whatever type was picked for a plain xpub', () => {
    const zpub =
      'zpub6rTqhQyDDidVGmbSL1AAK4J8untSw4NKtK9ZbaeW4u6HcWuvTrxNUoAzrCFraECK9DNXybWkVPgsze6c9sWsfKnMXYEapnNTF1d7Hv5PP31'

    const wallet = parseTrackedWallet(zpub, 'p2pkh')

    assert(wallet?.kind === 'singlesig')
    expect(wallet.account.scriptType).toBe('p2wpkh')
  })

  it.each([
    ['a single-sig descriptor with a cosigner key', `wpkh(${first.replace(/^xpub/, 'Zpub')}/<0;1>/*)`],
    ['a 1-of-1 multisig', `wsh(sortedmulti(1,${first}/<0;1>/*))`],
    ['a Taproot tree holding a multisig', `tr(${key}/<0;1>/*,{sortedmulti(2,${first}/<0;1>/*,${second}/<0;1>/*)})`],
    ['a descriptor with text after it', `wpkh(${key}/<0;1>/*)junk`],
    ['an unfinished descriptor', `wpkh(${key}/<0;1>/*`],
  ])('rejects %s', (_, input) => {
    expect(parseTrackedWallet(input, 'p2pkh')).toBeNull()
  })

  it('reads a multisig whose keys write the same branches in different ways', () => {
    const wallet = parseTrackedWallet(`wsh(sortedmulti(2,${first}/**,${second}/<0;1>/*,${third}/<0;1>/*))`, 'p2pkh')

    assert(wallet?.kind === 'multisig')
    expect(wallet.account.descriptor()).toBe(Wallets.multisigNativeSegwitAccount.descriptor())
  })

  describe('BlueWallet 8.0.4 Show XPUB descriptors', () => {
    const bluewalletDescriptors = [
      {
        scriptType: 'p2pkh' as const,
        descriptor:
          "pkh([73c5da0a/44'/0'/0']xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj)",
        withBranch:
          "pkh([73c5da0a/44'/0'/0']xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj/<0;1>/*)",
      },
      {
        scriptType: 'p2sh-p2wpkh' as const,
        descriptor:
          "sh(wpkh([73c5da0a/49'/0'/0']xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7))",
        withBranch:
          "sh(wpkh([73c5da0a/49'/0'/0']xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7/<0;1>/*))",
      },
      {
        scriptType: 'p2wpkh' as const,
        descriptor:
          "wpkh([73c5da0a/84'/0'/0']xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V)",
        withBranch:
          "wpkh([73c5da0a/84'/0'/0']xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V/<0;1>/*)",
      },
      {
        scriptType: 'p2tr' as const,
        descriptor:
          "tr([73c5da0a/86'/0'/0']xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ)",
        withBranch:
          "tr([73c5da0a/86'/0'/0']xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ/<0;1>/*)",
      },
    ]

    it.each(bluewalletDescriptors)(
      'tracks $scriptType as single-sig matching the /<0;1>/* descriptor',
      ({ scriptType, descriptor, withBranch }) => {
        const wallet = parseTrackedWallet(descriptor, null)
        assert(wallet?.kind === 'singlesig')
        expect(wallet.account.scriptType).toBe(scriptType)
        expect(wallet).toEqual(parseTrackedWallet(withBranch, null))
      },
    )

    it('matches the equivalent zpub and ypub imports', () => {
      const zpub =
        'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs'
      const ypub =
        'ypub6Ww3ibxVfGzLrAH1PNcjyAWenMTbbAosGNB6VvmSEgytSER9azLDWCxoJwW7Ke7icmizBMXrzBx9979FfaHxHcrArf3zbeJJJUZPf663zsP'
      expect(
        parseTrackedWallet(
          "wpkh([73c5da0a/84'/0'/0']xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V)",
          null,
        ),
      ).toEqual(parseTrackedWallet(zpub, null))
      expect(
        parseTrackedWallet(
          "sh(wpkh([73c5da0a/49'/0'/0']xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7))",
          null,
        ),
      ).toEqual(parseTrackedWallet(ypub, null))
    })

    it.each([
      ['origin-less branchless wpkh', `wpkh(${key})`],
      ['branchless multisig', `wsh(sortedmulti(2,[98950b2a/48h/0h/0h/2h]${first},[1d25c06f/48h/0h/0h/2h]${second}))`],
      ['branchless Taproot script path', `tr([73c5da0a/86'/0'/0']${key},pk(${first}))`],
      ['branchless descriptor with trailing text', `wpkh([73c5da0a/84'/0'/0']${key})junk`],
      ['branchless descriptor with whitespace-separated trailing junk', `wpkh([73c5da0a/84'/0'/0']${key}) junk`],
      ['branchless unfinished descriptor', `wpkh([73c5da0a/84'/0'/0']${key}`],
      ['branchless descriptor ending in slash', `wpkh([73c5da0a/84'/0'/0']${key}/`],
      ['branchless descriptor ending in star', `wpkh([73c5da0a/84'/0'/0']${key}*`],
      ['branchless single-sig with Zpub', `wpkh([73c5da0a/84'/0'/0']${first.replace(/^xpub/, 'Zpub')})`],
    ])('rejects %s', (_, input) => {
      expect(parseTrackedWallet(input, 'p2pkh')).toBeNull()
    })
  })
})
