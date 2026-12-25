/**
 * Context Analyzer
 * Analyzes code context to determine if a potential secret is real
 */

const SECRET_KEYWORDS_RE = /(?:api[_-]?key|apikey|secret(?:_?key)?|password|passwd|pwd|(?:access_|auth_)?token|bearer|private_?key|credentials?|auth(?:orization)?|client_(?:secret|id)|aws_(?:access|secret)|database_url|db_pass(?:word)?|(?:encryption|signing)_key|(?:webhook|signing)_secret)/i;

const TEST_KEYWORDS_RE = /(?:test|spec|mock|fake|dummy|stub|fixture|sample|example|demo|placeholder|template|todo|fixme)/i;

const LOGGING_RE = /(?:console\.(?:log|info|warn|error|debug)|print\s*\(|logger?\.(?:log|info|warn|error|debug)|puts\s|echo\s)/i;

const TEST_FILE_PATTERNS = [
    /\.(test|spec)\.[jt]sx?$/,
    /__(tests|mocks|fixtures)__/,
    /\/tests?\//,
    /\/fixtures?\//,
    /\/mocks?\//,
    /\.stories\.[jt]sx?$/,
    /\.example\./,
];

const SENSITIVE_FILE_PATTERNS = [
    /\.env($|\.)/,
    /\.pem$/,
    /\.key$/,
    /credentials/i,
    /secrets/i,
    /config\.(prod|production)/i,
];

// (?<!\w) keeps these linear: without it a failed match retries from every position inside a long
// identifier or hex run, which is quadratic on single-line files such as minified JSON.
const VAR_NAME_PATTERNS = [
    /(?:const|let|var|export)\s+(\w+)\s*=/,
    /(?<!\w)(\w+)\s*[:=]\s*["'`]/,
    /"?(?<!\w)(\w+)"?\s*:\s*["'`]/,
    /(?<!\w)(\w+)\s*=\s*["'`]/,
    /\.(\w+)\s*=\s*["'`]/,
    /\[['"](\w+)['"]\]\s*=\s*["'`]/,
];

export function extractVariableName(line) {
    for (let i = 0; i < VAR_NAME_PATTERNS.length; i++) {
        const match = VAR_NAME_PATTERNS[i].exec(line);
        if (match) return match[1];
    }
    return null;
}

export function isSecretVariableName(name) {
    return Boolean(name && SECRET_KEYWORDS_RE.test(name));
}

export function hasSecretKeywordsNearby(content, matchIndex, range = 50) {
    const start = matchIndex > range ? matchIndex - range : 0;
    const end = matchIndex + range < content.length ? matchIndex + range : content.length;
    return SECRET_KEYWORDS_RE.test(content.slice(start, end));
}

export function isComment(line) {
    const trimmed = line.trim();
    return (
        trimmed.startsWith('//') ||
        trimmed.startsWith('#') ||
        trimmed.startsWith('/*') ||
        trimmed.startsWith('*') ||
        trimmed.startsWith('"""') ||
        trimmed.startsWith("'''") ||
        trimmed.includes('<!--')
    );
}

export function isLoggingStatement(line) {
    return LOGGING_RE.test(line);
}

export function isTestFile(filePath) {
    if (!filePath) return false;
    for (let i = 0; i < TEST_FILE_PATTERNS.length; i++) {
        if (TEST_FILE_PATTERNS[i].test(filePath)) return true;
    }
    return false;
}

export function isSensitiveFile(filePath) {
    if (!filePath) return false;
    for (let i = 0; i < SENSITIVE_FILE_PATTERNS.length; i++) {
        if (SENSITIVE_FILE_PATTERNS[i].test(filePath)) return true;
    }
    return false;
}

export function hasTestIndicators(line) {
    return TEST_KEYWORDS_RE.test(line);
}

export function analyzeContext(content, _match, matchIndex, filePath = '', fileFlags = null) {
    const lineStart = content.lastIndexOf('\n', matchIndex - 1) + 1;
    const lineEnd = content.indexOf('\n', matchIndex);
    const line = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd);

    const variableName = extractVariableName(line);

    const signals = {
        variableName,
        isSecretVariable: isSecretVariableName(variableName),
        hasNearbyKeywords: hasSecretKeywordsNearby(content, matchIndex),
        isInComment: isComment(line),
        isLogging: isLoggingStatement(line),
        isTestFile: fileFlags ? fileFlags.isTestFile : isTestFile(filePath),
        isSensitiveFile: fileFlags ? fileFlags.isSensitiveFile : isSensitiveFile(filePath),
        hasTestIndicators: hasTestIndicators(line),
        line: line.trim(),
    };

    // Confidence modifier bounded strictly to [-50, +50]
    let modifier = 0;
    if (signals.isSecretVariable) modifier += 25;
    if (signals.hasNearbyKeywords) modifier += 15;
    if (signals.isSensitiveFile) modifier += 20;

    if (signals.isInComment) modifier -= 25;
    if (signals.isTestFile) modifier -= 30;
    if (signals.hasTestIndicators) modifier -= 35;
    if (signals.isLogging) modifier -= 10;

    return {
        ...signals,
        confidenceModifier: Math.max(-50, Math.min(50, modifier)),
    };
}

export default {
    extractVariableName,
    isSecretVariableName,
    hasSecretKeywordsNearby,
    isComment,
    isLoggingStatement,
    isTestFile,
    isSensitiveFile,
    hasTestIndicators,
    analyzeContext,
};
