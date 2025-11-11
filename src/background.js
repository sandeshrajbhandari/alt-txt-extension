// background.js - Handles requests from the UI, runs the model, then sends back a response

import { env, pipeline } from '@huggingface/transformers';

// Configure environment for MV3
env.allowRemoteModels = true;
env.useBrowserCache = true;
// Hint ORT wasm asset paths and reduce threading to avoid unsupported features in some contexts
env.backends = env.backends || {};
env.backends.onnx = env.backends.onnx || {};
env.backends.onnx.wasm = {
	...(env.backends.onnx.wasm || {}),
	wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.0/dist/',
	proxy: true,
	numThreads: 1,
};

const MODEL_ID = 'Xenova/vit-gpt2-image-captioning';

const defaultModelStatus = () => ({
    status: 'not_loaded', // not_loaded | loading | ready | error
    cached: false,
    progress: 0,
    message: 'Model not loaded',
});

const defaultInferenceStatus = () => ({
    status: 'idle', // idle | running | error
    message: '',
    progress: null,
    durationMs: null,
});

let modelStatus = defaultModelStatus();
let inferenceStatus = defaultInferenceStatus();

const emitMessage = (payload) => {
    try {
        chrome.runtime.sendMessage(payload, () => {
            // Ignore missing listeners.
            const error = chrome.runtime.lastError;
            if (error) {
                // eslint-disable-next-line no-console
                console.debug('[background] No listeners for message', payload.action, error.message);
            }
        });
    } catch (error) {
        // eslint-disable-next-line no-console
        console.warn('[background] Failed to send message', error);
    }
};

const updateModelStatus = (updates = {}) => {
    modelStatus = {
        ...modelStatus,
        ...updates,
    };

    emitMessage({
        action: 'model-status',
        payload: { ...modelStatus },
    });
};

const updateInferenceStatus = (updates = {}) => {
    inferenceStatus = {
        ...inferenceStatus,
        ...updates,
    };

    emitMessage({
        action: 'inference-status',
        payload: { ...inferenceStatus },
    });
};

const refreshCachedState = async () => {
    try {
        const cacheInfo = await env.cacheInfo?.(MODEL_ID);
        if (cacheInfo) {
            updateModelStatus({
                cached: true,
                message: modelStatus.status === 'not_loaded' ? 'Model cached locally (load on demand)' : modelStatus.message,
            });
            return;
        }
    } catch (error) {
        // eslint-disable-next-line no-console
        console.warn('[background] Unable to read cache info', error);
    }

    updateModelStatus({
        cached: false,
        message: modelStatus.status === 'not_loaded' ? 'Model not loaded' : modelStatus.message,
    });
};

class PipelineSingleton {
    static task = 'image-to-text';
    static model = MODEL_ID;
    static instance = null;
    static loadingPromise = null;

    static reset() {
        this.instance = null;
        this.loadingPromise = null;
    }

    static async getInstance(progress_callback = null) {
        if (this.instance) {
            updateModelStatus({
                status: 'ready',
                cached: true,
                progress: 1,
                message: 'Model ready',
            });
            return this.instance;
        }

        if (!this.loadingPromise) {
            updateModelStatus({
                status: 'loading',
                cached: false,
                progress: 0,
                message: 'Downloading model...',
            });

            const combinedProgressCallback = (data) => {
                if (progress_callback) {
                    progress_callback(data);
                }

                const updates = {
                    status: 'loading',
                    cached: false,
                };

                if (typeof data.status === 'string') {
                    updates.message = data.status;
                }

                if (typeof data.progress === 'number') {
                    updates.progress = Math.max(0, Math.min(1, data.progress));
                } else if (typeof data.loaded === 'number' && typeof data.total === 'number' && data.total > 0) {
                    updates.progress = Math.max(0, Math.min(1, data.loaded / data.total));
                }

                updateModelStatus(updates);
            };

            this.loadingPromise = pipeline(this.task, this.model, { progress_callback: combinedProgressCallback })
                .then((instance) => {
                    this.instance = instance;
                    this.loadingPromise = null;
                    updateModelStatus({
                        status: 'ready',
                        cached: true,
                        progress: 1,
                        message: 'Model cached locally',
                    });
                    return instance;
                })
                .catch((error) => {
                    this.instance = null;
                    this.loadingPromise = null;
                    updateModelStatus({
                        status: 'error',
                        cached: false,
                        progress: 0,
                        message: error.message ?? 'Failed to load model',
                    });
                    throw error;
                });
        }

        return this.loadingPromise;
    }
}

// Download an image URL as a Blob for robust cross-origin handling
const downloadImageAsBlob = async (imageUrl) => {
	try {
		const response = await fetch(imageUrl, {
			// Let the browser handle CORS; extensions can generally fetch cross-origin
			method: 'GET',
			cache: 'no-cache',
			credentials: 'omit',
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} while fetching image`);
		}
		const blob = await response.blob();
		if (!blob || blob.size === 0) {
			throw new Error('Downloaded image is empty');
		}
		return blob;
	} catch (err) {
		throw new Error(`Failed to download image: ${err.message || String(err)}`);
	}
};

// Caption a single image URL (downloads the image and feeds it to the model)
const captionImage = async (imageUrl) => {
    const model = await PipelineSingleton.getInstance();
    const start = performance.now();
    updateInferenceStatus({
        status: 'running',
        message: 'Generating captions...',
        progress: null,
        durationMs: null,
    });
    try {
		// Prefer passing a Blob to avoid CORS/taint issues that can arise with direct URL usage
		const imageBlob = await downloadImageAsBlob(imageUrl);
		const result = await model(imageBlob);
        updateInferenceStatus({
            status: 'idle',
            message: 'Captions ready',
            progress: null,
            durationMs: performance.now() - start,
        });
        const text = Array.isArray(result) && result[0]?.generated_text ? result[0].generated_text : String(result);
        return text;
    } catch (error) {
        updateInferenceStatus({
            status: 'error',
            message: error.message ?? 'Inference failed',
            progress: null,
            durationMs: performance.now() - start,
        });
        throw error;
    }
};

// Cache helpers
const ALT_CACHE_PREFIX = 'altCache:';
const getAltCacheKey = (pageUrl) => `${ALT_CACHE_PREFIX}${pageUrl}`;

const getPageAltCache = (pageUrl) =>
    new Promise((resolve) => {
        chrome.storage.local.get(getAltCacheKey(pageUrl), (items) => {
            resolve(items[getAltCacheKey(pageUrl)] ?? {});
        });
    });

const setPageAltCache = (pageUrl, data) =>
    new Promise((resolve) => {
        chrome.storage.local.set({ [getAltCacheKey(pageUrl)]: data }, () => resolve());
    });

const captionImagesForPage = async (pageUrl, imageUrls = []) => {
    const cache = await getPageAltCache(pageUrl);
    const toProcess = [];
    for (const url of imageUrls) {
        if (!cache[url]) {
            toProcess.push(url);
        }
    }
    for (const url of toProcess) {
        try {
            const caption = await captionImage(url);
            cache[url] = caption;
            await setPageAltCache(pageUrl, cache);
        } catch (e) {
            // eslint-disable-next-line no-console
            console.warn('[background] Failed to caption image', url, e);
        }
    }
    return cache;
};

// Fallback: extract image URLs in page context without content.js
const extractImageUrlsInTab = async (tabId, mode = 'no-alt') => {
    return new Promise((resolve, reject) => {
        chrome.scripting.executeScript({
            target: { tabId },
            func: (selectedMode) => {
                const toAbsoluteUrl = (url) => {
                    try { return new URL(url, window.location.href).toString(); } catch { return url; }
                };
                const imgs = Array.from(document.images || []);
                const hasNoAlt = (img) => !img.hasAttribute('alt') || (img.getAttribute('alt') || '').trim() === '';
                const hasSmallAlt = (img) => {
                    const alt = (img.getAttribute('alt') || '').trim();
                    if (!alt) return false;
                    return alt.split(/\s+/).filter(Boolean).length <= 1;
                };
                let candidates = [];
                switch (selectedMode) {
                    case 'no-alt':
                        candidates = imgs.filter(hasNoAlt);
                        break;
                    case 'small-alt':
                        candidates = imgs.filter(hasSmallAlt);
                        break;
                    case 'test':
                        candidates = imgs.slice(0, 4);
                        break;
                    default:
                        candidates = imgs.filter(hasNoAlt);
                }
                const seen = new Set();
                const urls = [];
                for (const img of candidates) {
                    const u = toAbsoluteUrl(img.src || '');
                    if (!u || u.startsWith('data:')) continue;
                    if (!seen.has(u)) { seen.add(u); urls.push(u); }
                }
                return urls;
            },
            args: [mode],
        }, (results) => {
            const err = chrome.runtime.lastError;
            if (err) {
                reject(new Error(err.message));
                return;
            }
            try {
                const urls = results && results[0] && Array.isArray(results[0].result) ? results[0].result : [];
                resolve(urls);
            } catch (e) {
                reject(e);
            }
        });
    });
};

////////////////////// 1. Context Menus //////////////////////
//
// Add a listener to create the initial context menu items,
// context menu items only need to be created at runtime.onInstalled
chrome.runtime.onInstalled.addListener(function () {
    // Register a context menu item that will only show up for selection text.
    chrome.contextMenus.create({
        id: 'altgenerator-run',
        title: 'AltGenerator: generate alt text',
        contexts: ['page'],
    });
});

// Perform when the user clicks a context menu
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== 'altgenerator-run') return;
    chrome.tabs.sendMessage(tab.id, { action: 'runAltGenerator', mode: 'no-alt' });
});
//////////////////////////////////////////////////////////////

////////////////////// 2. Message Events /////////////////////
// 
// Listen for messages from the UI, process it, and send the result back.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.action) {
        case 'captionImages': {
            (async function () {
                try {
                    const { pageUrl, images } = message;
                    const result = await captionImagesForPage(pageUrl, images ?? []);
                    sendResponse({ success: true, data: result });
                } catch (error) {
                    sendResponse({ success: false, error: error.message ?? 'Failed to caption images' });
                }
            })();
            return true;
        }
        case 'captionTabImages': {
            (async function () {
                try {
                    const { tabId, pageUrl, mode } = message;
                    const urls = await extractImageUrlsInTab(tabId, mode || 'no-alt');
                    const result = await captionImagesForPage(pageUrl, urls);
                    sendResponse({ success: true, data: result, urls });
                } catch (error) {
                    sendResponse({ success: false, error: error.message ?? 'Failed to caption tab images' });
                }
            })();
            return true;
        }
        case 'getModelStatus': {
            sendResponse({ success: true, data: { ...modelStatus } });
            return false;
        }
        case 'getInferenceStatus': {
            sendResponse({ success: true, data: { ...inferenceStatus } });
            return false;
        }
        case 'clearModelCache': {
            (async () => {
                try {
                    PipelineSingleton.reset();
                    await env.clearCache?.();
                    // Clear alt caches too
                    chrome.storage.local.get(null, (items) => {
                        const keys = Object.keys(items).filter((k) => k.startsWith(ALT_CACHE_PREFIX));
                        if (keys.length) {
                            chrome.storage.local.remove(keys);
                        }
                    });
                    await refreshCachedState();
                    updateModelStatus({
                        status: 'not_loaded',
                        cached: false,
                        progress: 0,
                        message: 'Model cache cleared',
                    });
                    sendResponse({ success: true });
                } catch (error) {
                    updateModelStatus({
                        status: 'not_loaded',
                        cached: false,
                        progress: 0,
                        message: 'Failed to clear cache',
                    });
                    sendResponse({ success: false, error: error.message ?? 'Failed to clear cache' });
                }
            })();
            return true;
        }
        default:
            break;
    }

    return false;
});
//////////////////////////////////////////////////////////////

refreshCachedState();

