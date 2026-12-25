/**
 * Advanced Secret Scanner Engine
 * Multi-layer pipeline: Pattern Matching → Context Analysis → FP Filtering → Entropy Fallback
 */

import { SECRET_PATTERNS } from './patterns.js';
import { calculateEntropy, findEntropySecrets, buildLineStarts, lineNumberAt } from './entropy.js';
import { isFalsePositive } from './filters.js';
import { analyzeContext, isTestFile, isSensitiveFile } from './context.js';

const SCANNABLE_EXTENSIONS = [
    '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
    '.py', '.pyw', '.rb', '.php', '.java', '.go', '.rs', '.swift', '.kt',
    '.env', '.yml', '.yaml', '.json', '.xml', '.toml', '.ini', '.cfg',
    '.sh', '.bash', '.zsh', '.ps1',
    '.sql', '.tf', '.tfvars', '.scala', '.erb',
    '.env.local', '.env.example', '.env.development', '.env.production',
    '.dockerfile', 'dockerfile',
    '.md', '.txt', '.conf', '.properties',
];

const SKIP_DIRS = new Set(['node_modules', 'vendor', '.git', 'dist', 'build', '__pycache__']);

const SKIP_SUFFIXES = [
    '.min.js', '.min.css', '.map', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
];

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

const PATTERN_ENTRIES = Object.entries(SECRET_PATTERNS);

/**
 * Mask secret for display; never reveals full secret when length > 0
 */
export function maskSecret(secret, visibleChars = 4) {
    if (!secret || typeof secret !== 'string') return '';
    const vis = Math.max(0, Math.floor(visibleChars));
    if (secret.length <= vis * 2) {
        return '*'.repeat(secret.length);
    }
    const start = secret.slice(0, vis);
    const end = secret.slice(secret.length - vis);
    const maskedLen = Math.min(16, secret.length - vis * 2);
    return `${start}${'*'.repeat(maskedLen)}${end}`;
}

export function isScannableFile(filename) {
    if (!filename || typeof filename !== 'string') return false;
    const lower = filename.toLowerCase();
    const segments = lower.replace(/\\/g, '/').split('/');
    for (let i = 0; i < segments.length - 1; i++) {
        if (SKIP_DIRS.has(segments[i])) return false;
    }
    for (let i = 0; i < SKIP_SUFFIXES.length; i++) {
        if (lower.endsWith(SKIP_SUFFIXES[i])) return false;
    }
    for (let i = 0; i < SCANNABLE_EXTENSIONS.length; i++) {
        if (lower.endsWith(SCANNABLE_EXTENSIONS[i])) return true;
    }
    return false;
}

/**
 * Calculate confidence score in [0, 100]
 */
function calculateConfidence(config, context, entropy, validated) {
    let confidence = 45;

    if (config.severity === 'critical') confidence += 10;
    if (validated) confidence += 15;

    confidence += context.confidenceModifier; // -50 to +50

    if (entropy > 5.0) confidence += 10;
    else if (entropy > 4.0) confidence += 5;

    return Math.max(0, Math.min(100, confidence));
}

export async function scanContent(content, filename = 'unknown', options = {}) {
    if (!content || typeof content !== 'string') return [];

    const findings = [];
    const seenMatches = new Set();
    const foundExact = new Set();
    let lineStarts = null;

    const {
        enablePatterns = true,
        enableEntropy = true,
        minConfidence = 40,
    } = options;

    const fileFlags = {
        isTestFile: isTestFile(filename),
        isSensitiveFile: isSensitiveFile(filename),
    };

    const getLines = () => {
        if (!lineStarts) lineStarts = buildLineStarts(content);
        return lineStarts;
    };

    if (enablePatterns) {
        for (let i = 0; i < PATTERN_ENTRIES.length; i++) {
            const [patternKey, config] = PATTERN_ENTRIES[i];
            config.pattern.lastIndex = 0;

            let match;
            while ((match = config.pattern.exec(content)) !== null) {
                const matchStr = config.extractGroup
                    ? (match[config.extractGroup] || match[0])
                    : match[0];

                const key = `${patternKey}:${match.index}:${matchStr}`;
                if (seenMatches.has(key)) continue;
                seenMatches.add(key);

                if (isFalsePositive(matchStr, { allowUUID: config.allowUUID })) {
                    continue;
                }

                const context = analyzeContext(content, matchStr, match.index, filename, fileFlags);

                if (config.contextRequired) {
                    const lineLower = context.line.toLowerCase();
                    const hasRequired = context.hasNearbyKeywords ||
                        config.contextRequired.some(kw => lineLower.includes(kw));
                    if (!hasRequired) continue;
                }

                const hasValidator = Boolean(config.validate);
                if (hasValidator && !config.validate(matchStr)) {
                    continue;
                }

                const entropy = calculateEntropy(matchStr);
                const confidence = calculateConfidence(config, context, entropy, hasValidator);

                if (confidence < minConfidence) continue;

                const lineNumber = lineNumberAt(getLines(), match.index);
                foundExact.add(matchStr);

                findings.push({
                    id: `${filename}:${lineNumber}:${patternKey}`,
                    type: patternKey,
                    severity: config.severity,
                    name: config.name,
                    description: config.description,
                    remediation: config.remediation,
                    file: filename,
                    line: lineNumber,
                    match: matchStr,
                    masked: maskSecret(matchStr),
                    context: context.line,
                    entropy: Math.round(entropy * 100) / 100,
                    confidence,
                    signals: {
                        pattern: true,
                        contextKeywords: context.hasNearbyKeywords,
                        secretVariable: context.isSecretVariable,
                        inComment: context.isInComment,
                        testFile: context.isTestFile,
                    },
                    timestamp: new Date().toISOString(),
                });
            }
        }
    }

    if (enableEntropy && !fileFlags.isTestFile) {
        const entropyFindings = findEntropySecrets(content, lineStarts);

        for (let i = 0; i < entropyFindings.length; i++) {
            const ef = entropyFindings[i];

            if (foundExact.has(ef.match)) continue;
            const alreadyFound = findings.some(f =>
                f.match.includes(ef.match) || ef.match.includes(f.match)
            );
            if (alreadyFound) continue;

            const context = analyzeContext(content, ef.match, ef.index, filename, fileFlags);
            if (context.isInComment) continue;
            if (!context.isSecretVariable && !context.hasNearbyKeywords) continue;

            const confidence = Math.max(0, Math.min(100, ef.confidence + context.confidenceModifier));
            if (confidence < minConfidence) continue;

            foundExact.add(ef.match);
            findings.push({
                id: `${filename}:${ef.line}:entropy`,
                type: 'high_entropy',
                severity: confidence >= 70 ? 'high' : 'medium',
                name: 'High Entropy String',
                description: 'Detected high-randomness string near secret-related keywords.',
                remediation: 'Verify if this is a secret. If so, move to environment variables.',
                file: filename,
                line: ef.line,
                match: ef.match,
                masked: maskSecret(ef.match),
                context: context.line,
                entropy: Math.round(ef.entropy * 100) / 100,
                confidence,
                signals: {
                    pattern: false,
                    entropy: true,
                    contextKeywords: context.hasNearbyKeywords,
                    secretVariable: context.isSecretVariable,
                },
                timestamp: new Date().toISOString(),
            });
        }
    }

    findings.sort((a, b) => {
        const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
        return sevDiff !== 0 ? sevDiff : a.line - b.line;
    });

    return findings;
}

export async function scanFiles(files, options = {}, onProgress = null) {
    const allFindings = [];
    let scanned = 0;

    for (const file of files) {
        if (!isScannableFile(file.name)) continue;

        const findings = await scanContent(file.content, file.name, options);
        allFindings.push(...findings);
        scanned++;

        onProgress?.({
            current: scanned,
            total: files.length,
            file: file.name,
            findingsCount: findings.length,
        });
    }

    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
    const byType = {};
    for (let i = 0; i < allFindings.length; i++) {
        const f = allFindings[i];
        if (f.severity in bySeverity) bySeverity[f.severity]++;
        byType[f.type] = (byType[f.type] || 0) + 1;
    }

    const summary = {
        totalFiles: files.length,
        scannedFiles: scanned,
        skippedFiles: files.length - scanned,
        totalFindings: allFindings.length,
        bySeverity,
        byType,
        timestamp: new Date().toISOString(),
    };

    return { findings: allFindings, summary };
}

/**
 * Quick scan for real-time editor (optimized, no entropy)
 */
export function quickScan(content) {
    if (!content || typeof content !== 'string') return [];

    const findings = [];
    const seen = new Set();
    let lineStarts = null;

    for (let i = 0; i < PATTERN_ENTRIES.length; i++) {
        const [patternKey, config] = PATTERN_ENTRIES[i];
        config.pattern.lastIndex = 0;

        let match;
        while ((match = config.pattern.exec(content)) !== null) {
            const matchStr = config.extractGroup
                ? (match[config.extractGroup] || match[0])
                : match[0];

            const key = `${patternKey}:${match.index}:${matchStr}`;
            if (seen.has(key)) continue;
            seen.add(key);

            if (isFalsePositive(matchStr)) continue;
            if (config.validate && !config.validate(matchStr)) continue;

            if (!lineStarts) lineStarts = buildLineStarts(content);
            const lineNumber = lineNumberAt(lineStarts, match.index);

            findings.push({
                type: patternKey,
                severity: config.severity,
                name: config.name,
                line: lineNumber,
                match: matchStr,
                masked: maskSecret(matchStr),
            });
        }
    }

    return findings;
}
