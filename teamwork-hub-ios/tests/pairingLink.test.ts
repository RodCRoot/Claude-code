import { describe, expect, it } from 'vitest';
import appJson from '../app.json';
import { CODE_ALPHABET, normalizeCode, parseHubAddress, parsePairingLink, URL_SCHEME } from '../src/core/pairingLink';

const release = { allowInsecureLocalhost: false };
const debug = { allowInsecureLocalhost: true };

describe('pairing code', () => {
  it('reads the code typed any of the ways the Hub accepts', () => {
    for (const typed of ['ABCD-EFGH', 'ABCDEFGH', 'abcd efgh', ' abcd-efgh ', 'ab cd.ef/gh', 'AbCd–EfGh']) {
      expect(normalizeCode(typed)).toEqual({ ok: true, code: 'ABCDEFGH', display: 'ABCD-EFGH' });
    }
  });

  it('accepts every character of the Hub alphabet and shows the code as XXXX-XXXX', () => {
    expect(CODE_ALPHABET).toBe('ABCDEFGHJKMNPQRSTVWXYZ23456789');
    expect(normalizeCode('JKMN-PQRS')).toMatchObject({ ok: true, display: 'JKMN-PQRS' });
    expect(normalizeCode('tvwxyz23')).toMatchObject({ ok: true, display: 'TVWX-YZ23' });
    expect(normalizeCode('4567-89ab')).toMatchObject({ ok: true, display: '4567-89AB' });
  });

  it('says what is wrong with a code that cannot be one', () => {
    expect(normalizeCode('')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeCode(' - ')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeCode('ABCD-EFG')).toEqual({ ok: false, reason: 'wrong_length' });
    expect(normalizeCode('ABCD-EFGH-J')).toEqual({ ok: false, reason: 'wrong_length' });
    // I, L, O, U, 0 and 1 are never in a code.
    for (const ch of ['I', 'L', 'O', 'U', '0', '1']) {
      expect(normalizeCode(`ABCD-EFG${ch}`)).toEqual({ ok: false, reason: 'wrong_characters' });
    }
  });
});

describe('Hub address', () => {
  it('accepts an https address and reduces it to scheme, host and port', () => {
    expect(parseHubAddress('https://hub.example', release)).toEqual({ ok: true, hub: { origin: 'https://hub.example', host: 'hub.example' } });
    expect(parseHubAddress('  HTTPS://Hub.Example/  ', release)).toEqual({ ok: true, hub: { origin: 'https://hub.example', host: 'hub.example' } });
    expect(parseHubAddress('https://hub.example:8443', release)).toEqual({ ok: true, hub: { origin: 'https://hub.example:8443', host: 'hub.example:8443' } });
    expect(parseHubAddress('https://hub.example:443', release)).toEqual({ ok: true, hub: { origin: 'https://hub.example', host: 'hub.example' } });
  });

  it('assumes https when the person types only the host', () => {
    expect(parseHubAddress('hub.example', release)).toEqual({ ok: true, hub: { origin: 'https://hub.example', host: 'hub.example' } });
    expect(parseHubAddress('hub.example:8443', release)).toMatchObject({ ok: true, hub: { origin: 'https://hub.example:8443' } });
  });

  it('drops a path, query or fragment pasted from a browser', () => {
    for (const pasted of ['https://hub.example/anywhere/devices', 'https://hub.example/login?next=%2F', 'https://hub.example#top', 'hub.example/anywhere/devices']) {
      expect(parseHubAddress(pasted, release)).toEqual({ ok: true, hub: { origin: 'https://hub.example', host: 'hub.example' } });
    }
  });

  it('refuses an address that is not https', () => {
    for (const address of ['http://hub.example', 'http://hub.example:443', 'HTTP://hub.example', 'ftp://hub.example', 'ws://hub.example']) {
      expect(parseHubAddress(address, release)).toEqual({ ok: false, reason: 'not_https' });
    }
  });

  it('refuses http://localhost in a release build and allows it only in a debug build', () => {
    for (const address of ['http://localhost', 'http://localhost:3173', 'http://127.0.0.1:3173', 'http://[::1]:3173']) {
      expect(parseHubAddress(address, release)).toEqual({ ok: false, reason: 'not_https' });
      expect(parseHubAddress(address, debug)).toMatchObject({ ok: true });
    }
    expect(parseHubAddress('http://localhost:3173', debug)).toEqual({ ok: true, hub: { origin: 'http://localhost:3173', host: 'localhost:3173' } });
    // The debug allowance is for this machine only.
    expect(parseHubAddress('http://hub.example', debug)).toEqual({ ok: false, reason: 'not_https' });
    expect(parseHubAddress('http://localhost.hub.example', debug)).toEqual({ ok: false, reason: 'not_https' });
    expect(parseHubAddress('http://192.168.1.20:3000', debug)).toEqual({ ok: false, reason: 'not_https' });
  });

  it('refuses anything a host cannot be, rather than guessing', () => {
    for (const address of [
      'https://hub.example@other.example',
      'https://user:pw@hub.example',
      'https://hub.example\\@other.example',
      'https://',
      'https:///path',
      'https://hub example',
      'https://hub_example',
      'https://hub.example:0',
      'https://hub.example:99999',
      'https://hub.example:port',
      'https://-hub.example',
      'https://hub..example',
      'javascript:alert(1)',
      'mailto:someone@hub.example',
    ]) {
      expect(parseHubAddress(address, release), address).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(parseHubAddress('   ', release)).toEqual({ ok: false, reason: 'empty' });
  });
});

describe('pairing link', () => {
  it('uses the scheme configured in app.json', () => {
    expect(URL_SCHEME).toBe('teamworkhub');
    expect(appJson.expo.scheme).toBe('teamworkhub');
  });

  it('reads the code and the Hub address from the link the Hub shows', () => {
    const link = `teamworkhub://pair?code=${encodeURIComponent('ABCD-EFGH')}&hub=${encodeURIComponent('https://hub.example')}`;
    expect(parsePairingLink(link, release)).toEqual({ ok: true, code: 'ABCDEFGH', codeDisplay: 'ABCD-EFGH', hub: { origin: 'https://hub.example', host: 'hub.example' } });
  });

  it('reads the link with the parameters in the other order, unencoded, or with a port', () => {
    expect(parsePairingLink('teamworkhub://pair?hub=https://hub.example:8443&code=abcdefgh', release)).toEqual({
      ok: true,
      code: 'ABCDEFGH',
      codeDisplay: 'ABCD-EFGH',
      hub: { origin: 'https://hub.example:8443', host: 'hub.example:8443' },
    });
    expect(parsePairingLink('TEAMWORKHUB://pair/?code=ABCD-EFGH&hub=https%3A%2F%2Fhub.example&extra=1#x', release)).toMatchObject({ ok: true, codeDisplay: 'ABCD-EFGH' });
  });

  it('refuses a link whose hub is not https', () => {
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=http%3A%2F%2Fhub.example', release)).toEqual({ ok: false, reason: 'hub_not_https' });
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=http%3A%2F%2Flocalhost%3A3173', release)).toEqual({ ok: false, reason: 'hub_not_https' });
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=ftp%3A%2F%2Fhub.example', release)).toEqual({ ok: false, reason: 'hub_not_https' });
  });

  it('lets a debug build pair with http://localhost from a link', () => {
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=http%3A%2F%2Flocalhost%3A3173', debug)).toMatchObject({ ok: true, hub: { origin: 'http://localhost:3173' } });
  });

  it('refuses a link with a part missing or malformed', () => {
    expect(parsePairingLink('teamworkhub://pair', release)).toEqual({ ok: false, reason: 'missing_code' });
    expect(parsePairingLink('teamworkhub://pair?hub=https%3A%2F%2Fhub.example', release)).toEqual({ ok: false, reason: 'missing_code' });
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH', release)).toEqual({ ok: false, reason: 'missing_hub' });
    expect(parsePairingLink('teamworkhub://pair?code=ABCD&hub=https%3A%2F%2Fhub.example', release)).toEqual({ ok: false, reason: 'code_invalid' });
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=hub.example', release)).toEqual({ ok: false, reason: 'hub_invalid' });
    expect(parsePairingLink('teamworkhub://pair?code=ABCD-EFGH&hub=https%3A%2F%2Fhub.example%40other.example', release)).toEqual({ ok: false, reason: 'hub_invalid' });
    expect(parsePairingLink('teamworkhub://pair?code=%E0%A4%A&hub=https%3A%2F%2Fhub.example', release)).toEqual({ ok: false, reason: 'missing_code' });
  });

  it('takes the first value when a link names the hub twice', () => {
    const link = 'teamworkhub://pair?code=ABCD-EFGH&hub=https%3A%2F%2Fhub.example&hub=https%3A%2F%2Fother.example';
    expect(parsePairingLink(link, release)).toMatchObject({ ok: true, hub: { host: 'hub.example' } });
  });

  it('ignores links that are not pairing links', () => {
    for (const link of ['teamworkhub://', 'teamworkhub://settings', 'teamworkhub://pairing?code=ABCD-EFGH', 'com.teamworkbloomington.hubsync://pair?code=ABCD-EFGH', 'https://hub.example/pair?code=ABCD-EFGH', 'teamworkhub:pair?code=ABCD-EFGH', '']) {
      expect(parsePairingLink(link, release), link).toEqual({ ok: false, reason: 'not_a_pairing_link' });
    }
  });
});
