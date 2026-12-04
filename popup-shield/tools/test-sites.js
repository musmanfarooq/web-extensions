#!/usr/bin/env node
/* Unit tests for src/shared/sites.js. */
'use strict';

const assert = require('assert/strict');
const path = require('path');

let failures = 0;
for (const browser of ['src']) {
  const file = path.resolve(__dirname, '..', 'src', 'shared', 'sites.js');
  delete require.cache[file];
  const S = require(file);

  const cases = [
    ['normalizes plain domain', () => assert.equal(S.normalizeDomain('Example.COM'), 'example.com')],
    ['strips scheme/path/query', () => assert.equal(S.normalizeDomain('https://www.example.com/a/b?x=1#y'), 'example.com')],
    ['strips www', () => assert.equal(S.normalizeDomain('www.example.com'), 'example.com')],
    ['keeps www-only host', () => assert.equal(S.normalizeDomain('www.com'), 'www.com')],
    ['strips wildcard', () => assert.equal(S.normalizeDomain('*.example.com'), 'example.com')],
    ['strips port', () => assert.equal(S.normalizeDomain('example.com:8080'), 'example.com')],
    ['strips credentials', () => assert.equal(S.normalizeDomain('http://user:pw@example.com/'), 'example.com')],
    ['keeps subdomain', () => assert.equal(S.normalizeDomain('mail.example.co.uk'), 'mail.example.co.uk')],
    ['localhost ok', () => assert.equal(S.normalizeDomain('localhost'), 'localhost')],
    ['ipv4 ok', () => assert.equal(S.normalizeDomain('http://192.168.1.10:3000/x'), '192.168.1.10')],
    ['IDN -> punycode', () => assert.equal(S.normalizeDomain('bücher.de'), 'xn--bcher-kva.de')],
    ['rejects empty', () => assert.equal(S.normalizeDomain('   '), null)],
    ['rejects garbage', () => assert.equal(S.normalizeDomain('not a domain!'), null)],
    ['rejects ipv6', () => assert.equal(S.normalizeDomain('[::1]'), null)],
    ['rejects non-string', () => assert.equal(S.normalizeDomain(42), null)],

    ['hostOf web url', () => assert.equal(S.hostOf('https://A.Example.com/x'), 'a.example.com')],
    ['hostOf non-web', () => assert.equal(S.hostOf('chrome://settings'), '')],
    ['hostOf invalid', () => assert.equal(S.hostOf('nope'), '')],

    ['allow exact', () => assert.ok(S.isAllowed('https://example.com/', ['example.com']))],
    ['allow subdomain', () => assert.ok(S.isAllowed('https://a.b.example.com/', ['example.com']))],
    ['no suffix trick', () => assert.ok(!S.isAllowed('https://badexample.com/', ['example.com']))],
    ['no prefix trick', () => assert.ok(!S.isAllowed('https://example.com.evil.net/', ['example.com']))],
    ['subdomain entry does not cover parent', () => assert.ok(!S.isAllowed('https://example.com/', ['mail.example.com']))],
    ['ip exact only', () => assert.ok(!S.isAllowed('http://1.127.0.0.1/', ['127.0.0.1']))],
    ['non-web never allowed', () => assert.ok(!S.isAllowed('about:blank', ['example.com']))],
    ['findAllowEntry returns entry', () => assert.equal(S.findAllowEntry('https://x.example.com', ['foo.org', 'example.com']), 'example.com')],

    ['patterns for domain', () => assert.deepEqual(S.toMatchPatterns('example.com'), ['*://*.example.com/*'])],
    ['patterns for ip', () => assert.deepEqual(S.toMatchPatterns('10.0.0.1'), ['*://10.0.0.1/*'])],
    ['patterns for localhost', () => assert.deepEqual(S.toMatchPatterns('localhost'), ['*://localhost/*'])],

    ['sameSite same host', () => assert.ok(S.sameSite('https://a.com/x', 'http://a.com/y'))],
    ['sameSite subdomain', () => assert.ok(S.sameSite('https://www.a.com/', 'https://shop.a.com/'))],
    ['sameSite different', () => assert.ok(!S.sameSite('https://a.com/', 'https://b.com/'))],

    ['siteOf', () => assert.equal(S.siteOf('https://www.example.com/page'), 'example.com')],
    ['isWebUrl', () => assert.ok(S.isWebUrl('https://x.y') && !S.isWebUrl('javascript:alert(1)'))],
  ];

  for (const [name, fn] of cases) {
    try {
      fn();
    } catch (err) {
      failures++;
      console.log(`FAIL [${browser}] ${name}: ${err.message}`);
    }
  }
  console.log(`[${browser}] ${cases.length} cases run`);
}

if (failures) {
  console.log(`${failures} failure(s)`);
  process.exit(1);
}
console.log('all unit tests passed');
