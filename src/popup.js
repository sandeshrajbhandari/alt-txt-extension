// popup.js - handles interaction with the extension's popup, sends requests to the
// service worker (background.js), and updates the popup's UI (popup.html) on completion.

const state = {
    model: null,
    inference: null,
};

const selectElements = () => ({
    input: document.getElementById('text'),
    output: document.getElementById('output'),
    modelStatusText: document.getElementById('model-status-text'),
    modelProgress: document.getElementById('model-progress'),
    modelProgressBar: document.querySelector('#model-progress .progress-bar'),
    clearCacheButton: document.getElementById('clear-cache'),
    runButton: document.getElementById('run-inference'),
    inferenceStatus: document.getElementById('inference-status'),
    inferenceStatusText: document.getElementById('inference-status-text'),
});

const formatModelStatusText = (modelStatus) => {
    if (!modelStatus) return 'Unknown';

    const { status, cached, message } = modelStatus;

    if (status === 'loading') {
        return message ?? 'Downloading model...';
    }

    if (status === 'ready') {
        return cached ? 'Cached and ready' : 'Ready';
    }

    if (status === 'error') {
        return `Error: ${message}`;
    }

    if (cached) {
        return 'Cached locally (load on demand)';
    }

    return message ?? 'Not loaded';
};

const updateModelUI = (elements, modelStatus) => {
    state.model = modelStatus;

    elements.modelStatusText.textContent = formatModelStatusText(modelStatus);

    const shouldShowProgress = modelStatus?.status === 'loading' && typeof modelStatus.progress === 'number';

    elements.modelProgress.hidden = !shouldShowProgress;

    if (shouldShowProgress) {
        const percentage = Math.max(0, Math.min(1, modelStatus.progress));
        elements.modelProgressBar.style.width = `${percentage * 100}%`;
    } else {
        elements.modelProgressBar.style.width = '0%';
    }
};

const updateInferenceUI = (elements, inferenceStatus) => {
    state.inference = inferenceStatus;

    const status = inferenceStatus?.status ?? 'idle';
    const message = inferenceStatus?.message ?? '';
    const isRunning = status === 'running';
    const isError = status === 'error';
    const shouldShow = isRunning || isError;

    if (elements.inferenceStatus) {
        elements.inferenceStatus.hidden = !shouldShow;
        elements.inferenceStatus.classList.toggle('is-running', isRunning);
        elements.inferenceStatus.classList.toggle('is-error', isError);
    }

    if (elements.inferenceStatusText) {
        if (isRunning) {
            elements.inferenceStatusText.textContent = message || 'Running inference...';
        } else if (isError) {
            elements.inferenceStatusText.textContent = message || 'Inference failed';
        } else {
            // Reset default helper text when idle/hidden so next run starts from a neutral state
            elements.inferenceStatusText.textContent = 'Preparing inference...';
        }
    }

    if (elements.runButton) {
        if (!elements.runButton.dataset.defaultLabel) {
            elements.runButton.dataset.defaultLabel = elements.runButton.textContent;
        }

        elements.runButton.disabled = isRunning;
        elements.runButton.textContent = isRunning
            ? 'Running...'
            : elements.runButton.dataset.defaultLabel;
    }
};

const handleClassificationResponse = (elements, response) => {
    if (!response) {
        elements.output.textContent = 'No response from background';
        return;
    }

    if (!response.success) {
        elements.output.textContent = `Error: ${response.error ?? 'Unknown error'}`;
        return;
    }

    elements.output.textContent = JSON.stringify(response.data, null, 2);
};

const requestStatusSnapshots = (elements) => {
    chrome.runtime.sendMessage({ action: 'getModelStatus' }, (response) => {
        if (chrome.runtime.lastError) {
            elements.modelStatusText.textContent = 'Unable to reach background';
            return;
        }

        if (response?.success) {
            updateModelUI(elements, response.data);
        }
    });

    chrome.runtime.sendMessage({ action: 'getInferenceStatus' }, (response) => {
        if (chrome.runtime.lastError) {
            return;
        }

        if (response?.success) {
            updateInferenceUI(elements, response.data);
        }
    });
};

const attachEventListeners = (elements) => {
    elements.runButton.addEventListener('click', () => {
        const text = elements.input.value;
        if (!text) {
            elements.output.textContent = '';
            return;
        }

        updateInferenceUI(elements, {
            status: 'running',
            message: 'Running inference...',
        });
        
        chrome.runtime.sendMessage({ action: 'classify', text }, (response) => {
            if (chrome.runtime.lastError) {
                elements.output.textContent = `Error: ${chrome.runtime.lastError.message}`;
                updateInferenceUI(elements, {
                    status: 'error',
                    message: chrome.runtime.lastError.message,
                });
                return;
            }
            handleClassificationResponse(elements, response);
            if (response?.success) {
                updateInferenceUI(elements, {
                    status: 'idle',
                    message: '',
                });
            } else if (response) {
                updateInferenceUI(elements, {
                    status: 'error',
                    message: response.error ?? 'Inference failed',
                });
            }
        });
    });

    elements.clearCacheButton.addEventListener('click', () => {
        if (!window.confirm('Clear the downloaded model cache? The model will need to download again.')) {
            return;
        }

        elements.clearCacheButton.disabled = true;
        const originalText = elements.clearCacheButton.textContent;
        elements.clearCacheButton.textContent = 'Clearing...';

        chrome.runtime.sendMessage({ action: 'clearModelCache' }, (response) => {
            elements.clearCacheButton.disabled = false;
            elements.clearCacheButton.textContent = originalText;

            if (chrome.runtime.lastError) {
                elements.modelStatusText.textContent = `Error: ${chrome.runtime.lastError.message}`;
                return;
            }

            if (!response?.success) {
                elements.modelStatusText.textContent = `Error: ${response?.error ?? 'Failed to clear cache'}`;
                return;
            }

            elements.modelStatusText.textContent = 'Cache cleared. Model will download on next run.';
            elements.modelProgress.hidden = true;
        });
    });

    chrome.runtime.onMessage.addListener((message) => {
        if (message.action === 'model-status') {
            updateModelUI(elements, message.payload);
        }
        if (message.action === 'inference-status') {
            updateInferenceUI(elements, message.payload);
        }
    });
};

document.addEventListener('DOMContentLoaded', () => {
    const elements = selectElements();
    attachEventListeners(elements);
    requestStatusSnapshots(elements);
});
