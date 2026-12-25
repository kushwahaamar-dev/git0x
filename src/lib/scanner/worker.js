/**
 * Scanner Web Worker
 * Runs secret detection off the main thread
 */

import { scanContent, scanFiles } from './engine.js';

self.onmessage = async (event) => {
    const { id, type, payload } = event.data;

    try {
        let result;

        switch (type) {
            case 'scanContent':
                result = await scanContent(payload.content, payload.filename, payload.options);
                break;

            case 'scanFiles':
                result = await scanFiles(
                    payload.files,
                    payload.options,
                    (progress) => {
                        self.postMessage({
                            id,
                            type: 'progress',
                            payload: progress,
                        });
                    }
                );
                break;

            default:
                throw new Error(`Unknown message type: ${type}`);
        }

        self.postMessage({
            id,
            type: 'result',
            payload: result,
        });

    } catch (error) {
        self.postMessage({
            id,
            type: 'error',
            payload: {
                message: error.message,
                stack: error.stack,
            },
        });
    }
};

self.postMessage({ type: 'ready' });
