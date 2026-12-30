import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcile} from '../src/core.js';
import {
  investigateAssetIssuer,
  investigateReconciliationExceptions,
  redactCredentials,
  validatePublicUrl,
} from '../src/exa.js';

const CANONICAL_ISSUER = 'G' + 'B'.repeat(55);
const SPOOFED_ISSUER = 'G' + 'C'.repeat(55);
const DEST = 'G' + 'A'.repeat(55);

test('validatePublicUrl blocks SSRF metadata, loopback, and private hosts', () => {
  assert.equal(validatePublicUrl('https://centre.io/.well-known/stellar.toml').valid, true);
  assert.equal(validatePublicUrl('http://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validatePublicUrl('http://127.0.0.1:4173').valid, false);
  assert.equal(validatePublicUrl('http://10.0.0.8/internal').valid, false);
  assert.equal(validatePublicUrl('file:///etc/passwd').valid, false);
});

test('redactCredentials scrubs EXA_API_KEY, x-api-key headers, and Bearer tokens', () => {
  const out = redactCredentials(
    'EXA_API_KEY=exa_live_111 x-api-key: exa_hdr_222 Authorization: Bearer secret_333',
  );
  assert.ok(!out.includes('exa_live_111'));
  assert.ok(!out.includes('exa_hdr_222'));
  assert.ok(!out.includes('secret_333'));
  assert.ok(out.includes('[REDACTED_API_KEY]'));
  assert.ok(out.includes('[REDACTED_TOKEN]'));
});

test('investigateAssetIssuer confirms canonical issuer on anchor homeDomain via Exa Search & Contents', async () => {
  const seenEndpoints = [];
  const fetcher = async (url, init) => {
    seenEndpoints.push(String(url));
    assert.equal(init.headers['x-api-key'], 'exa_test_reconcile');
    if (String(url).endsWith('/contents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              url: 'https://anchor.example.org/.well-known/stellar.toml',
              text: `[[CURRENCIES]]\ncode="USDC"\nissuer="${CANONICAL_ISSUER}"`,
            },
          ],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: [
          {
            title: 'Official USDC Stellar Anchor Disclosure',
            url: 'https://anchor.example.org/docs/stellar-usdc',
            highlights: [`Official Stellar USDC issuer address is ${CANONICAL_ISSUER}.`],
          },
          {
            title: 'SSRF Trap Link',
            url: 'http://169.254.169.254/latest',
            highlights: ['Filtered'],
          },
        ],
      }),
    };
  };

  const res = await investigateAssetIssuer(`USDC:${CANONICAL_ISSUER}`, {
    homeDomain: 'anchor.example.org',
    apiKey: 'exa_test_reconcile',
    fetcher,
  });

  assert.equal(seenEndpoints.length, 2);
  assert.equal(res.readOnlyAdvisory, true);
  assert.equal(res.advisoryVerdict, 'VERIFIED_ISSUER_SIGNAL');
  assert.equal(res.exactIssuerConfirmedOnDomain, true);
  assert.equal(res.filteredUnsafeUrls, 1);
  assert.equal(res.citations.length, 1);
});

test('investigateReconciliationExceptions enriches wrong-issuer unmatched exceptions and flags spoof warnings', async () => {
  const expected = [
    {
      id: 'inv-100',
      destination: DEST,
      asset: `USDC:${CANONICAL_ISSUER}`,
      amount: '25.0000000',
      memoType: 'text',
      memo: 'INV-100',
    },
  ];
  const payments = [
    {
      id: 'op-spoof-1',
      destination: DEST,
      asset: `USDC:${SPOOFED_ISSUER}`,
      amount: '25.0000000',
      memoType: 'text',
      memo: 'INV-100',
      successful: true,
    },
  ];

  const report = reconcile(expected, payments);
  assert.equal(report.rows[0].status, 'unpaid');
  assert.equal(report.exceptions.length, 1);

  const fetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      results: [
        {
          title: 'Stellar Security Advisory: Spoofed USDC Lookalike Token',
          url: 'https://security.example.net/advisories/spoofed-usdc',
          highlights: [
            `Warning: ${SPOOFED_ISSUER} is a spoofed fake asset impersonating canonical USDC anchors.`,
          ],
        },
      ],
    }),
  });

  const triage = await investigateReconciliationExceptions(report, payments, {
    apiKey: 'exa_test_reconcile',
    fetcher,
  });

  assert.equal(triage.uniqueIssuedAssetsInvestigated, 1);
  const advisory = triage.assetAdvisories[`USDC:${SPOOFED_ISSUER}`];
  assert.equal(advisory.advisoryVerdict, 'SPOOF_OR_FRAUD_WARNING');
  assert.ok(advisory.riskFlags.includes('OPEN_WEB_SPOOF_OR_SCAM_WARNING'));
});

test('investigateAssetIssuer rejects malformed asset strings and retries transient HTTP 503 responses', async () => {
  await assert.rejects(
    investigateAssetIssuer('XLM', { apiKey: 'exa_test_reconcile' }),
    /CODE:ISSUER/,
  );

  let attempts = 0;
  const res = await investigateAssetIssuer(`USDC:${CANONICAL_ISSUER}`, {
    apiKey: 'exa_test_reconcile',
    maxRetries: 2,
    fetcher: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, status: 503, text: async () => 'Temporarily unavailable' };
      }
      return { ok: true, status: 200, json: async () => ({ results: [] }) };
    },
  });

  assert.equal(attempts, 2);
  assert.equal(res.advisoryVerdict, 'UNVERIFIED_ISSUER');
});
