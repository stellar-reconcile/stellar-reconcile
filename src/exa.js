export const DEFAULT_EXA_BASE_URL = 'https://api.exa.ai';
const ASSET_PAIR_RE = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_EXCERPT_CHARS = 1_000;

export function redactCredentials(input) {
  if (!input) return '';
  return String(input)
    .replace(/\b(EXA_API_KEY\s*=\s*)([^\s"'`,;]+)/gi, '$1[REDACTED_API_KEY]')
    .replace(/\b(x-api-key\s*:\s*)([^\s"'`,;]+)/gi, '$1[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]');
}

export function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ''));
  } catch {
    return { valid: false, reason: 'Invalid URL syntax' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, reason: `Disallowed URL protocol: ${parsed.protocol}` };
  }

  const host = parsed.hostname.toLowerCase();
  const blocked = new Set([
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '::1',
    '[::1]',
    '169.254.169.254',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata',
  ]);

  if (
    blocked.has(host) ||
    host.startsWith('169.254.') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { valid: false, reason: `Blocked private or metadata host: ${host}` };
  }

  return { valid: true, parsed };
}

function cleanSnippet(text, maxChars = MAX_EXCERPT_CHARS) {
  const sanitized = redactCredentials(String(text ?? '').trim());
  if (sanitized.length <= maxChars) return sanitized;
  return `${sanitized.slice(0, maxChars)}... [TRUNCATED]`;
}

async function postExaJson(endpointPath, payload, {
  apiKey,
  baseUrl = process.env.EXA_API_BASE_URL || DEFAULT_EXA_BASE_URL,
  fetcher = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
} = {}) {
  const resolvedKey = String(apiKey ?? process.env.EXA_API_KEY ?? '').trim();
  if (!resolvedKey) {
    const err = new Error(
      'Missing EXA_API_KEY environment variable. Obtain a key at https://dashboard.exa.ai/api-keys.',
    );
    err.code = 'EXA_API_KEY_MISSING';
    throw err;
  }
  if (typeof fetcher !== 'function') {
    throw new Error('Fetch implementation unavailable');
  }

  const root = String(baseUrl).replace(/\/+$/, '');
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetcher(`${root}${endpointPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': resolvedKey,
          'User-Agent': 'stellar-reconcile/0.1.0',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = typeof res.text === 'function'
          ? redactCredentials(await res.text().catch(() => ''))
          : '';
        const httpErr = new Error(
          `Exa API ${endpointPath} failed with HTTP ${res.status}${errText ? `: ${errText.slice(0, 180)}` : ''}`,
        );
        httpErr.status = res.status;

        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
          lastError = httpErr;
          await new Promise((r) => setTimeout(r, 120 * Math.pow(2, attempt)));
          continue;
        }
        throw httpErr;
      }

      return await res.json();
    } catch (err) {
      lastError = err;
      const transient =
        err.name === 'AbortError' ||
        /(429|502|503|504|ETIMEDOUT|ECONNRESET)/i.test(err.message || '');
      if (transient && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 120 * Math.pow(2, attempt)));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('Exa API request failed');
}

/**
 * Read-only open-web verification of a Stellar `CODE:ISSUER` asset pair using
 * Exa Search & Contents APIs (https://exa.ai). Helps treasury operators
 * distinguish canonical anchor assets from spoofed lookalike issuers when
 * reviewing unmatched reconciliation exceptions.
 *
 * Never mutates reconciliation state or authorizes fund movement.
 */
export async function investigateAssetIssuer(asset, options = {}) {
  const match = ASSET_PAIR_RE.exec(String(asset ?? '').trim());
  if (!match) {
    throw new Error('Asset must be formatted as CODE:ISSUER with a 56-character G... issuer address');
  }
  const [, assetCode, issuer] = match;

  let normalizedDomain = null;
  let domainDocsUrl = null;
  if (options.homeDomain) {
    const rawDomain = String(options.homeDomain).trim().replace(/^https?:\/\//i, '').split('/')[0];
    const check = validatePublicUrl(`https://${rawDomain}`);
    if (!check.valid || check.parsed.protocol !== 'https:') {
      throw new Error(`Invalid homeDomain: ${check.valid ? 'HTTPS required' : check.reason}`);
    }
    normalizedDomain = check.parsed.hostname.toLowerCase();
    domainDocsUrl = `https://${normalizedDomain}/.well-known/stellar.toml`;
  }

  const numResults = Math.min(10, Math.max(1, Math.trunc(Number(options.numResults) || 5)));
  const searchQuery = [
    `"${issuer}"`,
    `Stellar "${assetCode}" issuer`,
    normalizedDomain ? `"${normalizedDomain}"` : 'anchor OR stellar.toml OR scam OR spoof',
  ].join(' ');

  const tasks = [
    postExaJson(
      '/search',
      {
        query: searchQuery,
        type: 'auto',
        numResults,
        contents: {
          highlights: true,
          text: true,
        },
      },
      options,
    ),
  ];

  if (domainDocsUrl) {
    tasks.push(
      postExaJson(
        '/contents',
        {
          urls: [domainDocsUrl],
          text: true,
        },
        options,
      ).catch(() => ({ results: [] })),
    );
  }

  const [searchData, contentsData] = await Promise.all(tasks);
  const searchResults = Array.isArray(searchData?.results) ? searchData.results : [];
  const tomlResults = Array.isArray(contentsData?.results) ? contentsData.results : [];

  const citations = [];
  const riskFlags = [];
  let filteredUnsafeUrls = 0;
  let exactIssuerConfirmedOnDomain = false;
  let exactIssuerMentionCount = 0;
  let fraudWarningDetected = false;

  for (const doc of tomlResults) {
    const bodyText = String(doc.text ?? '');
    if (bodyText.includes(issuer) && bodyText.toUpperCase().includes(assetCode.toUpperCase())) {
      exactIssuerConfirmedOnDomain = true;
    }
  }

  for (const item of searchResults) {
    const urlCheck = validatePublicUrl(item.url);
    if (!urlCheck.valid) {
      filteredUnsafeUrls += 1;
      continue;
    }

    const host = urlCheck.parsed.hostname.toLowerCase();
    const combined = [item.title ?? '', ...(item.highlights ?? []), item.text ?? ''].join(' ');

    if (combined.includes(issuer)) {
      exactIssuerMentionCount += 1;
      if (normalizedDomain && (host === normalizedDomain || host.endsWith(`.${normalizedDomain}`))) {
        exactIssuerConfirmedOnDomain = true;
      }
    }

    if (
      /\b(spoof|spoofed|scam|phishing|fake\s+asset|impersonat|fraud\s+alert|malicious\s+issuer)\b/i.test(
        combined,
      )
    ) {
      fraudWarningDetected = true;
    }

    citations.push({
      title: redactCredentials(item.title || host),
      url: urlCheck.parsed.toString(),
      domain: host,
      publishedDate: item.publishedDate ?? null,
      mentionsIssuerExact: combined.includes(issuer),
      excerpt: cleanSnippet((item.highlights ?? []).join(' ') || item.text || '', 600),
    });
  }

  if (fraudWarningDetected) {
    riskFlags.push('OPEN_WEB_SPOOF_OR_SCAM_WARNING');
  }
  if (normalizedDomain && !exactIssuerConfirmedOnDomain) {
    riskFlags.push('ISSUER_NOT_CONFIRMED_ON_HOME_DOMAIN');
  }
  if (!exactIssuerConfirmedOnDomain && exactIssuerMentionCount === 0) {
    riskFlags.push('NO_PUBLIC_ISSUER_ATTESTATION_FOUND');
  }

  const advisoryVerdict = fraudWarningDetected
    ? 'SPOOF_OR_FRAUD_WARNING'
    : exactIssuerConfirmedOnDomain || exactIssuerMentionCount > 0
      ? 'VERIFIED_ISSUER_SIGNAL'
      : 'UNVERIFIED_ISSUER';

  return {
    provider: 'exa',
    readOnlyAdvisory: true,
    notice: 'Read-only web intelligence for manual review only; never auto-credits or authorizes fund movement.',
    asset: `${assetCode}:${issuer}`,
    assetCode,
    issuer,
    homeDomain: normalizedDomain,
    advisoryVerdict,
    exactIssuerConfirmedOnDomain,
    exactIssuerMentionCount,
    riskFlags,
    filteredUnsafeUrls,
    citations,
  };
}

/**
 * Enriches unmatched or ambiguous reconciliation exceptions containing issued
 * Stellar assets (`CODE:ISSUER`) with read-only Exa issuer intelligence.
 */
export async function investigateReconciliationExceptions(report, payments, options = {}) {
  if (!report || !Array.isArray(report.exceptions) || !Array.isArray(payments)) {
    throw new Error('Valid reconciliation report and payments array required');
  }

  const paymentById = new Map(payments.map((p) => [p.id, p]));
  const distinctAssets = new Set();

  for (const ex of report.exceptions) {
    if (ex.reason === 'failed') continue;
    const payment = paymentById.get(ex.id);
    if (payment && typeof payment.asset === 'string' && payment.asset !== 'XLM') {
      if (ASSET_PAIR_RE.test(payment.asset)) {
        distinctAssets.add(payment.asset);
      }
    }
  }

  const assetAdvisories = {};
  for (const asset of distinctAssets) {
    assetAdvisories[asset] = await investigateAssetIssuer(asset, options);
  }

  return {
    provider: 'exa',
    readOnlyAdvisory: true,
    inspectedExceptionCount: report.exceptions.length,
    uniqueIssuedAssetsInvestigated: distinctAssets.size,
    assetAdvisories,
  };
}
