// GitHub API integration for public repository scanning

import { isScannableFile } from '../scanner/engine.js';

const GITHUB_API_BASE = 'https://api.github.com';
const RAW_GITHUB_BASE = 'https://raw.githubusercontent.com';
const MAX_FILES = 50;

export function parseGitHubUrl(url) {
    const patterns = [
        /github\.com\/([^/]+)\/([^/?#]+)/,  // https://github.com/owner/repo
        /github\.com:([^/]+)\/([^/?#]+)/,  // git@github.com:owner/repo
    ];

    for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match) {
            return {
                owner: match[1],
                repo: match[2].replace(/\.git$/, '')
            };
        }
    }

    throw new Error('Invalid GitHub URL format');
}

export async function fetchRepoInfo(owner, repo) {
    const response = await fetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}`);

    if (!response.ok) {
        if (response.status === 404) {
            throw new Error('Repository not found or is private');
        }
        throw new Error(`GitHub API error: ${response.status}`);
    }

    return response.json();
}

export async function fetchRepoTree(owner, repo, branch = 'main') {
    const response = await fetch(
        `${GITHUB_API_BASE}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`
    );

    if (!response.ok) {
        throw new Error(`Failed to fetch repository tree: ${response.status}`);
    }

    const data = await response.json();

    return {
        truncated: Boolean(data.truncated),
        files: data.tree
            .filter(item => item.type === 'blob')
            .map(item => ({
                path: item.path,
                size: item.size || 0,
                sha: item.sha,
                url: item.url
            }))
    };
}

export async function fetchFileContent(owner, repo, branch, path) {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const url = `${RAW_GITHUB_BASE}/${owner}/${repo}/${encodeURIComponent(branch)}/${encodedPath}`;
    const response = await fetch(url);

    if (!response.ok) {
        throw new Error(`Failed to fetch file: ${path}`);
    }

    return response.text();
}

export async function fetchFiles(owner, repo, branch, paths, onProgress = null) {
    const files = [];
    const batchSize = 5; // Fetch 5 files at a time to avoid rate limiting

    for (let i = 0; i < paths.length; i += batchSize) {
        const batch = paths.slice(i, i + batchSize);

        const batchResults = await Promise.all(
            batch.map(async (path) => {
                try {
                    const content = await fetchFileContent(owner, repo, branch, path);
                    return { name: path, content };
                } catch (error) {
                    console.warn(`Failed to fetch ${path}:`, error.message);
                    return null;
                }
            })
        );

        files.push(...batchResults.filter(Boolean));

        if (onProgress) {
            onProgress({
                fetched: Math.min(i + batchSize, paths.length),
                total: paths.length
            });
        }

        // Small delay between batches to be nice to GitHub
        if (i + batchSize < paths.length) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    return files;
}

export async function scanGitHubRepo(url, onProgress = null) {
    const { owner, repo } = parseGitHubUrl(url);

    if (onProgress) onProgress({ phase: 'info', message: 'Fetching repository info...' });

    const repoInfo = await fetchRepoInfo(owner, repo);
    const branch = repoInfo.default_branch || 'main';

    if (onProgress) onProgress({ phase: 'tree', message: 'Fetching file tree...' });

    const { files: tree, truncated: treeTruncated } = await fetchRepoTree(owner, repo, branch);

    const scannableFiles = tree.filter(f => isScannableFile(f.path));

    if (onProgress) {
        onProgress({
            phase: 'files',
            message: `Found ${scannableFiles.length} files to scan`,
            totalFiles: scannableFiles.length
        });
    }

    // Limit to first 50 files for demo (avoid rate limiting)
    const filesToFetch = scannableFiles.slice(0, MAX_FILES);

    const files = await fetchFiles(
        owner,
        repo,
        branch,
        filesToFetch.map(f => f.path),
        (progress) => {
            if (onProgress) {
                onProgress({
                    phase: 'downloading',
                    message: `Downloading files... (${progress.fetched}/${progress.total})`,
                    ...progress
                });
            }
        }
    );

    return {
        repoInfo: {
            owner,
            repo,
            branch,
            fullName: repoInfo.full_name,
            description: repoInfo.description,
            stars: repoInfo.stargazers_count,
            url: repoInfo.html_url
        },
        files,
        tree: filesToFetch,
        omittedFiles: scannableFiles.length - filesToFetch.length,
        treeTruncated
    };
}
