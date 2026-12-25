import test from 'node:test';
import assert from 'node:assert/strict';
import { isScannableFile } from '../src/lib/scanner/engine.js';
import { parseGitHubUrl } from '../src/lib/github/api.js';
import { generatePythonHook, generateBashHook } from '../src/lib/utils/codeGeneration.js';

test('isScannableFile skips directories by segment, not substring', () => {
    assert.equal(isScannableFile('src/builder.js'), true);
    assert.equal(isScannableFile('lib/distance.py'), true);
    assert.equal(isScannableFile('.github/workflows/deploy.yml'), true);
    assert.equal(isScannableFile('.env.local'), true);
    assert.equal(isScannableFile('packages/a/node_modules/x.js'), false);
    assert.equal(isScannableFile('build/out.js'), false);
    assert.equal(isScannableFile('pnpm-lock.yaml'), false);
});

test('parseGitHubUrl keeps dots in SSH repo names', () => {
    assert.deepEqual(parseGitHubUrl('git@github.com:org/my.repo.git'), { owner: 'org', repo: 'my.repo' });
});

test('warning-mode hooks put the exit on its own line', () => {
    assert.ok(!generatePythonHook({ blockCommit: false }).includes('\\n    return 0'));
    const bash = generateBashHook({ blockCommit: false });
    assert.ok(!bash.includes('\\nexit 0'));
    assert.ok(!bash.includes('declare -A'));
});
