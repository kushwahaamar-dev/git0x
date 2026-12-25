import test from 'node:test';
import assert from 'node:assert/strict';

import {
    scanContent,
    scanFiles,
    quickScan,
    maskSecret,
    isScannableFile,
} from '../src/lib/scanner/engine.js';
import {
    calculateEntropy,
    calculateNormalizedEntropy,
    analyzeCharacterClasses,
} from '../src/lib/scanner/entropy.js';
import {
    isFalsePositive,
    isHash,
    isUUID,
    isBenignVariableName,
} from '../src/lib/scanner/filters.js';
import { analyzeContext, extractVariableName } from '../src/lib/scanner/context.js';

function createRng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randStr(rng, alphabet, minLen, maxLen = minLen) {
    const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
    let out = '';
    for (let i = 0; i < len; i++) {
        out += alphabet[Math.floor(rng() * alphabet.length)];
    }
    return out;
}

function shuffleStr(rng, str) {
    const arr = Array.from(str);
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr.join('');
}

const ASCII_PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UPPER_ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEX = '0123456789abcdef';
const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

// Avoid accidental placeholder substrings in randomly generated real secrets
function safeSecretBody(rng, alphabet, len) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const s = randStr(rng, alphabet, len);
        if (!/(example|sample|test|demo|dummy|fake|placeholder|your|insert|replace|abc|123)/i.test(s)) {
            return s;
        }
    }
    return randStr(rng, 'QWRTYPSDFGHJKLZXCVBNM789', len);
}

test('Property: Shannon entropy bounds [0, 8] and permutation invariance (500 random strings)', () => {
    const rng = createRng(1001);

    assert.equal(calculateEntropy(''), 0);
    assert.equal(calculateEntropy(null), 0);
    assert.equal(calculateNormalizedEntropy(''), 0);
    assert.equal(calculateNormalizedEntropy('a'), 0);

    for (let i = 0; i < 500; i++) {
        const s = randStr(rng, ASCII_PRINTABLE, 1, 200);
        const h = calculateEntropy(s);
        const hn = calculateNormalizedEntropy(s);

        assert.ok(Number.isFinite(h), 'entropy must be finite');
        assert.ok(h >= 0 && h <= 8 + 1e-12, `entropy ${h} out of [0, 8]`);
        assert.ok(h <= Math.log2(s.length) + 1e-12, `entropy ${h} > log2(${s.length})`);
        assert.ok(hn >= 0 && hn <= 1 + 1e-12, `normalized entropy ${hn} out of [0, 1]`);

        // Permutation invariance
        const shuffled = shuffleStr(rng, s);
        const hShuffled = calculateEntropy(shuffled);
        assert.ok(Math.abs(h - hShuffled) < 1e-11, `entropy not permutation-invariant: ${h} vs ${hShuffled}`);
    }

    // Constant strings have 0 entropy
    for (let len = 1; len <= 64; len++) {
        assert.equal(calculateEntropy('Z'.repeat(len)), 0);
    }
});

test('Property: maskSecret redaction safety and edge cases (500 random secrets)', () => {
    const rng = createRng(2002);

    assert.equal(maskSecret(''), '');
    assert.equal(maskSecret(null), '');
    assert.equal(maskSecret(undefined), '');
    assert.equal(maskSecret('short', 4), '*****');
    assert.equal(maskSecret('12345678', 4), '********');
    assert.equal(maskSecret('abcdefghij', -5), '**********');
    assert.equal(maskSecret('abcdefghij', 0), '**********');

    // Non-asterisk alphabet guarantees masked !== secret
    const noStarAlpha = ASCII_PRINTABLE.replace('*', '');
    for (let i = 0; i < 500; i++) {
        const secret = randStr(rng, noStarAlpha, 1, 120);
        const vis = Math.floor(rng() * 8);
        const masked = maskSecret(secret, vis);

        assert.notEqual(masked, secret, `maskSecret leaked full secret: ${secret}`);
        assert.ok(masked.includes('*'), 'masked output must contain *');
        assert.ok(masked.length <= secret.length, 'masked length must not exceed secret length');

        if (secret.length <= vis * 2) {
            assert.equal(masked, '*'.repeat(secret.length));
        } else {
            assert.ok(masked.length <= vis * 2 + 16, 'middle mask must be capped at 16 asterisks');
            assert.equal(masked.slice(0, vis), secret.slice(0, vis));
            assert.equal(masked.slice(masked.length - vis), secret.slice(secret.length - vis));
        }
    }
});

test('Property: secret-detection soundness across providers + regression for Twilio & Heroku bugs', async () => {
    const rng = createRng(3003);

    for (let i = 0; i < 40; i++) {
        const awsKey = `AKIA${safeSecretBody(rng, UPPER_ALNUM, 16)}`;
        const stripeKey = `sk_live_${safeSecretBody(rng, ALPHANUM, 26)}`;
        const ghToken = `ghp_${safeSecretBody(rng, ALPHANUM, 36)}`;
        const twilioKey = `SK${safeSecretBody(rng, HEX, 32)}`;
        const herokuUuid = `${randStr(rng, HEX, 8)}-${randStr(rng, HEX, 4)}-4${randStr(rng, HEX, 3)}-a${randStr(rng, HEX, 3)}-${randStr(rng, HEX, 12)}`;

        const doc = [
            `const aws_access_key = "${awsKey}";`,
            `const stripe_secret = "${stripeKey}";`,
            `const github_token = "${ghToken}";`,
            `const twilio_api_key = "${twilioKey}";`,
            `const heroku_api_key = "${herokuUuid}";`,
        ].join('\n');

        const findings = await scanContent(doc, 'config/prod.js');
        const byType = new Map(findings.map(f => [f.type, f]));

        assert.ok(byType.has('aws_access_key'), `missed AWS key ${awsKey}`);
        assert.ok(byType.has('stripe_live_key'), `missed Stripe key ${stripeKey}`);
        assert.ok(byType.has('github_pat'), `missed GitHub PAT ${ghToken}`);
        assert.ok(byType.has('twilio_api_key'), `missed Twilio key ${twilioKey} (isHash regression)`);
        assert.ok(byType.has('heroku_api_key'), `missed Heroku UUID key ${herokuUuid}`);

        for (const f of findings) {
            assert.equal(f.masked, maskSecret(f.match));
            assert.notEqual(f.masked, f.match);
            assert.ok(f.line >= 1 && f.line <= 5);
            assert.ok(f.confidence >= 40 && f.confidence <= 100);
        }
    }
});

test('Property: false-positive / allowlist invariants & isBenignVariableName regression', async () => {
    const rng = createRng(4004);

    // Regression: camelCase *Id benign variable names must be recognized
    for (const name of ['sessionId', 'requestId', 'transactionId', 'user_id', 'commit_sha', 'hash']) {
        assert.equal(isBenignVariableName(name), true, `expected ${name} to be benign`);
    }

    // Pure hex hashes of lengths 32/40/64/128 are filtered; Twilio SK+32hex is NOT a hash
    for (const len of [32, 40, 64, 128]) {
        const hex = randStr(rng, HEX, len);
        assert.equal(isHash(hex), true);
        assert.equal(isFalsePositive(hex), true);
    }
    assert.equal(isHash(`SK${randStr(rng, HEX, 32)}`), false);

    // Pure UUIDs without Heroku context are filtered
    for (let i = 0; i < 50; i++) {
        const uuid = `${randStr(rng, HEX, 8)}-${randStr(rng, HEX, 4)}-4${randStr(rng, HEX, 3)}-a${randStr(rng, HEX, 3)}-${randStr(rng, HEX, 12)}`;
        assert.equal(isUUID(uuid), true);
        assert.equal(isFalsePositive(uuid), true);
        assert.equal(isFalsePositive(uuid, { allowUUID: true }), false);
    }

    // URLs and placeholders are always filtered
    const benignDoc = [
        'const url = "https://example.com/api/v1/resource/9f8e7d6c5b4a3210fedcba9876543210";',
        'const img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";',
        'const placeholder = "AKIAIOSFODNN7EXAMPLE";',
        `const sha256 = "${randStr(rng, HEX, 64)}";`,
        'const plain = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";',
    ].join('\n');

    const findings = await scanContent(benignDoc, 'src/constants.js');
    assert.equal(findings.length, 0, `expected 0 findings on benign doc, got ${findings.length}`);
});

test('Property: context modifier bounds [-50, +50], sorting, line bounds, and deduplication', async () => {
    const rng = createRng(5005);

    // Exhaustive check of confidenceModifier bounds across extreme signal combinations
    const cases = [
        { line: 'const secret_key = "val";', file: '.env.production' },
        { line: '// console.log("test example mock dummy", val)', file: 'src/__tests__/foo.test.js' },
        { line: '// console.log(secret_key = "test")', file: 'credentials.test.js' },
        { line: 'const plain = "val";', file: 'src/index.js' },
    ];
    for (const c of cases) {
        const ctx = analyzeContext(c.line, 'val', 10, c.file);
        assert.ok(
            ctx.confidenceModifier >= -50 && ctx.confidenceModifier <= 50,
            `confidenceModifier ${ctx.confidenceModifier} out of [-50, 50]`
        );
    }

    // Multi-line documents: line bounds, severity/line sorting, and no duplicate (type, line, match)
    for (let trial = 0; trial < 30; trial++) {
        const numLines = 20 + Math.floor(rng() * 40);
        const lines = Array.from({ length: numLines }, (_, i) => `const line_${i} = ${i};`);

        // Inject 3-6 secrets at random lines
        const count = 3 + Math.floor(rng() * 4);
        for (let k = 0; k < count; k++) {
            const lineIdx = Math.floor(rng() * numLines);
            const secret = k % 2 === 0
                ? `ghp_${safeSecretBody(rng, ALPHANUM, 36)}`
                : `sk_live_${safeSecretBody(rng, ALPHANUM, 26)}`;
            lines[lineIdx] = `const token_${k} = "${secret}";`;
        }

        const content = lines.join('\n');
        const findings = await scanContent(content, 'src/app.js');

        const seenKeys = new Set();
        for (let i = 0; i < findings.length; i++) {
            const f = findings[i];
            assert.ok(f.line >= 1 && f.line <= numLines, `line ${f.line} out of [1, ${numLines}]`);
            assert.ok(lines[f.line - 1].includes(f.match), `line ${f.line} does not contain match`);

            const dedupKey = `${f.type}:${f.line}:${f.match}`;
            assert.ok(!seenKeys.has(dedupKey), `duplicate finding: ${dedupKey}`);
            seenKeys.add(dedupKey);

            if (i > 0) {
                const prev = findings[i - 1];
                const prevRank = SEVERITY_ORDER[prev.severity];
                const currRank = SEVERITY_ORDER[f.severity];
                assert.ok(
                    prevRank < currRank || (prevRank === currRank && prev.line <= f.line),
                    'findings must be sorted by (severity, line)'
                );
            }
        }

        // quickScan also produces valid 1-based lines and masked values
        const quick = quickScan(content);
        for (const q of quick) {
            assert.ok(q.line >= 1 && q.line <= numLines);
            assert.equal(q.masked, maskSecret(q.match));
        }
    }
});

test('Property: scanFiles summary accounting and isScannableFile invariants', async () => {
    const rng = createRng(6006);
    const files = [
        { name: 'src/index.js', content: `const k = "AKIA${safeSecretBody(rng, UPPER_ALNUM, 16)}";` },
        { name: 'node_modules/pkg/index.js', content: `const k = "AKIA${safeSecretBody(rng, UPPER_ALNUM, 16)}";` },
        { name: 'dist/bundle.min.js', content: `const k = "AKIA${safeSecretBody(rng, UPPER_ALNUM, 16)}";` },
        { name: 'package-lock.json', content: '{}' },
        { name: 'config/.env', content: `STRIPE_KEY=sk_live_${safeSecretBody(rng, ALPHANUM, 26)}` },
    ];

    assert.equal(isScannableFile('src/index.js'), true);
    assert.equal(isScannableFile('NODE_MODULES/foo.js'), false);
    assert.equal(isScannableFile('dist/app.min.js'), false);
    assert.equal(isScannableFile(''), false);

    const { findings, summary } = await scanFiles(files);
    assert.equal(summary.totalFiles, 5);
    assert.equal(summary.scannedFiles, 2);
    assert.equal(summary.skippedFiles, 3);
    assert.equal(summary.totalFindings, findings.length);
    const sevSum =
        summary.bySeverity.critical +
        summary.bySeverity.high +
        summary.bySeverity.medium +
        summary.bySeverity.low;
    assert.equal(sevSum, summary.totalFindings);

    // Character class analysis invariant
    const cc = analyzeCharacterClasses('aB3!');
    assert.equal(cc.count, 4);
    assert.equal(cc.hasMultiple, true);
});

test('extractVariableName matches the original patterns and stays linear on long identifier runs', () => {
    const original = [
        /(?:const|let|var|export)\s+(\w+)\s*=/,
        /(\w+)\s*[:=]\s*["'`]/,
        /"?(\w+)"?\s*:\s*["'`]/,
        /(\w+)\s*=\s*["'`]/,
        /\.(\w+)\s*=\s*["'`]/,
        /\[['"](\w+)['"]\]\s*=\s*["'`]/,
    ];
    const reference = (line) => {
        for (const re of original) {
            const m = re.exec(line);
            if (m) return m[1];
        }
        return null;
    };

    let seed = 0x7661726e;
    const rng = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    const atoms = ['a', 'b9', '_', 'key', 'API_KEY', ' ', '  ', ':', '=', '"', "'", '`', '.', '[', ']', 'const ', 'let ', 'export ', '-', '{', '}'];
    for (let i = 0; i < 3000; i++) {
        let line = '';
        const n = 1 + Math.floor(rng() * 14);
        for (let j = 0; j < n; j++) line += atoms[Math.floor(rng() * atoms.length)];
        assert.equal(extractVariableName(line), reference(line), JSON.stringify(line));
    }

    const hex = 'ab12cd34'.repeat(8000);
    const started = performance.now();
    assert.equal(extractVariableName(`"data": "${hex}`), 'data');
    assert.equal(extractVariableName(hex), null);
    assert.ok(performance.now() - started < 1000, 'extractVariableName took too long on a 64k identifier run');
});
