import { performance } from 'node:perf_hooks';
import { scanContent, quickScan } from '../src/lib/scanner/engine.js';
import { calculateEntropy, findEntropySecrets } from '../src/lib/scanner/entropy.js';
import { isFalsePositive } from '../src/lib/scanner/filters.js';

// Deterministic PRNG (Mulberry32) so benchmark corpus is 100% repeatable
function createRng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randomFrom(rng, alphabet, len) {
    let out = '';
    for (let i = 0; i < len; i++) {
        out += alphabet[Math.floor(rng() * alphabet.length)];
    }
    return out;
}

const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEX = '0123456789abcdef';
const B64 = ALPHANUM + '+/=';

function buildCorpus() {
    const rng = createRng(42);
    const files = [];

    // 1. Realistic JS/TS application bundle (~200KB, ~3500 lines) with strings, URLs, UUIDs, hashes, and 15 real secrets
    const jsLines = [];
    for (let i = 0; i < 3500; i++) {
        const kind = i % 10;
        if (kind === 0) {
            jsLines.push(`const endpoint_${i} = "https://api.service.internal/v2/resources/${randomFrom(rng, ALPHANUM, 28)}";`);
        } else if (kind === 1) {
            jsLines.push(`const hash_${i} = "${randomFrom(rng, HEX, 64)}";`);
        } else if (kind === 2) {
            jsLines.push(`const uuid_${i} = "${randomFrom(rng, HEX, 8)}-${randomFrom(rng, HEX, 4)}-4${randomFrom(rng, HEX, 3)}-a${randomFrom(rng, HEX, 3)}-${randomFrom(rng, HEX, 12)}";`);
        } else if (kind === 3) {
            jsLines.push(`// Logging trace for request ${randomFrom(rng, ALPHANUM, 32)} completed successfully`);
        } else if (kind === 4) {
            jsLines.push(`const label_${i} = 'User profile settings panel for workspace navigation bar ${i}';`);
        } else if (kind === 5) {
            jsLines.push(`const payload_${i} = \`${randomFrom(rng, B64, 44)}\`;`);
        } else if (kind === 6) {
            jsLines.push(`export function handler_${i}(req, res) { return res.json({ status: "ok", id: "${randomFrom(rng, ALPHANUM, 40)}" }); }`);
        } else {
            jsLines.push(`const configItem_${i} = { key: "feature_flag_${i}", enabled: true, description: "Controls rollout percentage for cohort ${i}" };`);
        }

        if (i > 0 && i % 250 === 0) {
            jsLines.push(`const awsKey_${i} = "AKIA${randomFrom(rng, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 16)}";`);
            jsLines.push(`const stripeKey_${i} = "sk_live_${randomFrom(rng, ALPHANUM, 28)}";`);
            jsLines.push(`const ghToken_${i} = "ghp_${randomFrom(rng, ALPHANUM, 36)}";`);
            jsLines.push(`const api_secret_${i} = "${randomFrom(rng, B64 + '!@#$%^&*', 40)}";`);
        }
    }
    files.push({ name: 'src/app-bundle.js', content: jsLines.join('\n') });

    // 2. Large JSON config (~150KB) with many quoted strings
    const jsonLines = ['{'];
    for (let i = 0; i < 1800; i++) {
        const comma = i < 1799 ? ',' : '';
        jsonLines.push(`  "service_node_${i}": "${randomFrom(rng, ALPHANUM + '-_./', 48)}"${comma}`);
    }
    jsonLines.push('}');
    files.push({ name: 'config/services.json', content: jsonLines.join('\n') });

    // 3. Env / secrets config (~40KB)
    const envLines = [];
    for (let i = 0; i < 400; i++) {
        if (i % 20 === 0) {
            envLines.push(`AWS_SECRET_ACCESS_KEY_${i}=${randomFrom(rng, B64, 40)}`);
            envLines.push(`DATABASE_URL_${i}=postgres://admin:S3cr3tP4ss_${i}@db.prod.internal:5432/app`);
        } else {
            envLines.push(`APP_CONFIG_VALUE_${i}=regular_configuration_string_value_${i}`);
        }
    }
    files.push({ name: '.env.production', content: envLines.join('\n') });

    // Sample strings for micro-benchmarks
    const entropyStrings = [];
    for (let i = 0; i < 2000; i++) {
        entropyStrings.push(randomFrom(rng, B64 + '!@#$%', 32 + (i % 64)));
    }

    return { files, entropyStrings };
}

function stats(times) {
    const sorted = [...times].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    return { median, min, max };
}

async function bench(name, fn, runs = 15, warmup = 3) {
    for (let i = 0; i < warmup; i++) await fn();
    const times = [];
    let lastResult;
    for (let i = 0; i < runs; i++) {
        const t0 = performance.now();
        lastResult = await fn();
        times.push(performance.now() - t0);
    }
    const s = stats(times);
    console.log(
        `${name.padEnd(32)} median=${s.median.toFixed(2).padStart(7)}ms  ` +
        `min=${s.min.toFixed(2).padStart(7)}ms  max=${s.max.toFixed(2).padStart(7)}ms  (n=${runs}, out=${lastResult})`
    );
    return s;
}

const { files, entropyStrings } = buildCorpus();
const totalBytes = files.reduce((acc, f) => acc + f.content.length, 0);
console.log(`Corpus: ${files.length} files, ${(totalBytes / 1024).toFixed(1)} KB total\n`);

await bench('scanContent (full pipeline)', async () => {
    let count = 0;
    for (const f of files) {
        const res = await scanContent(f.content, f.name);
        count += res.length;
    }
    return count;
}, 15, 3);

await bench('quickScan (patterns only)', () => {
    let count = 0;
    for (const f of files) {
        count += quickScan(f.content).length;
    }
    return count;
}, 15, 3);

await bench('findEntropySecrets', () => {
    let count = 0;
    for (const f of files) {
        count += findEntropySecrets(f.content, f.name).length;
    }
    return count;
}, 15, 3);

await bench('calculateEntropy (2k strings)', () => {
    let sum = 0;
    for (const s of entropyStrings) sum += calculateEntropy(s);
    return sum.toFixed(1);
}, 25, 5);

await bench('isFalsePositive (2k strings)', () => {
    let count = 0;
    for (const s of entropyStrings) if (isFalsePositive(s)) count++;
    return count;
}, 25, 5);
