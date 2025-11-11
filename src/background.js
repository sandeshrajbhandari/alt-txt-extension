// background.js - Handles requests from the UI, runs the model, then sends back a response

import { env, pipeline } from '@huggingface/transformers';

const MODEL_ID = 'Xenova/distilbert-base-uncased-finetuned-sst-2-english';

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
    static task = 'text-classification';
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

// Create generic classify function, which will be reused for the different types of events.
const classify = async (text) => {
    // Get the pipeline instance. This will load and build the model when run for the first time.
    let model = await PipelineSingleton.getInstance();
    
    // Actually run the model on the input text
    const start = performance.now();
    // Add artificial 2s delay before running inference
    console.log('Running inference...');
    await new Promise(resolve => setTimeout(resolve, 2000));
    console.log('Inference complete after 2 seconds');
    updateInferenceStatus({
        status: 'running',
        message: 'Running inference...',
        progress: null,
        durationMs: null,
    });

    try {
        let result = await model(text);
        updateInferenceStatus({
            status: 'idle',
            message: 'Inference complete',
            progress: null,
            durationMs: performance.now() - start,
        });
        return result;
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

////////////////////// 1. Context Menus //////////////////////
//
// Add a listener to create the initial context menu items,
// context menu items only need to be created at runtime.onInstalled
chrome.runtime.onInstalled.addListener(function () {
    // Register a context menu item that will only show up for selection text.
    chrome.contextMenus.create({
        id: 'classify-selection',
        title: 'Classify "%s"',
        contexts: ['selection'],
    });
});

// Perform inference when the user clicks a context menu
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    // Ignore context menu clicks that are not for classifications (or when there is no input)
    if (info.menuItemId !== 'classify-selection' || !info.selectionText) return;

    // Perform classification on the selected text
    let result = await classify(info.selectionText);

    // Do something with the result
    chrome.scripting.executeScript({
        target: { tabId: tab.id },    // Run in the tab that the user clicked in
        args: [result],               // The arguments to pass to the function
        function: (result) => {       // The function to run
            // NOTE: This function is run in the context of the web page, meaning that `document` is available.
            console.log('result', result)
            console.log('document', document)
        },
    });
});
//////////////////////////////////////////////////////////////

////////////////////// 2. Message Events /////////////////////
// 
// Listen for messages from the UI, process it, and send the result back.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.action) {
        case 'classify': {
            // Run model prediction asynchronously
            (async function () {
                try {
                    console.log('Classifying...');
                    let result = await classify(message.text);
                    sendResponse({ success: true, data: result });
                } catch (error) {
                    sendResponse({ success: false, error: error.message ?? 'Failed to classify input' });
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

