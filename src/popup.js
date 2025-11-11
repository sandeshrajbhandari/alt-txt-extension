// popup.js - handles interaction with the extension's popup, sends requests to the
// service worker (background.js), and updates the popup's UI (popup.html) on completion.

const state = {
	model: null,
	inference: null,
};

const selectElements = () => ({
	mode: document.getElementById('mode'),
	generateButton: document.getElementById('generate-alt'),
	output: document.getElementById('output'),
	modelStatusText: document.getElementById('model-status-text'),
	modelProgress: document.getElementById('model-progress'),
	modelProgressBar: document.querySelector('#model-progress .progress-bar'),
	clearCacheButton: document.getElementById('clear-cache'),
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

	if (elements.generateButton) {
		if (!elements.generateButton.dataset.defaultLabel) {
			elements.generateButton.dataset.defaultLabel = elements.generateButton.textContent;
		}

		elements.generateButton.disabled = isRunning;
		elements.generateButton.textContent = isRunning
			? 'Running...'
			: elements.generateButton.dataset.defaultLabel;
	}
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

const getActiveTab = () => new Promise((resolve) => chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs?.[0])));

const ensureContentScriptAndSend = async (tabId, message) => {
	return new Promise((resolve) => {
		chrome.tabs.sendMessage(tabId, message, async (response) => {
			const err = chrome.runtime.lastError;
			if (err && /Receiving end does not exist/i.test(err.message || '')) {
				try {
					await new Promise((res) => chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }, () => res()));
					chrome.tabs.sendMessage(tabId, message, (resp2) => {
						resolve({ response: resp2, error: chrome.runtime.lastError?.message || null });
					});
				} catch (e) {
					resolve({ response: null, error: e?.message || 'Failed to inject content script' });
				}
				return;
			}
			resolve({ response, error: err?.message || null });
		});
	});
};

const shortenUrl = (u, max = 60) => {
	try {
		const url = new URL(u);
		const last = url.pathname.split('/').filter(Boolean).pop() || '/';
		let display = `${url.origin}${url.pathname}`;
		if (display.length > max) display = `${url.origin}/…/${last}`;
		return display;
	} catch {
		return u.length > max ? `${u.slice(0, max - 1)}…` : u;
	}
};

const renderCaptionsToOutput = (elements, map) => {
	const lines = Object.entries(map).map(([url, caption]) => `- ${shortenUrl(url)}: ${caption}`);
	elements.output.textContent = lines.length ? lines.join('\n') : 'No images found to caption.';
};

const attachEventListeners = (elements) => {
	elements.generateButton.addEventListener('click', async () => {
		updateInferenceUI(elements, {
			status: 'running',
			message: 'Generating alt text...'
		});

		try {
			const tab = await getActiveTab();
			if (!tab?.id) throw new Error('No active tab');
			if (!tab.url || !/^https?:/i.test(tab.url)) {
				throw new Error('Please run on a regular website tab');
			}
			const mode = elements.mode?.value || 'no-alt';
			const { error } = await ensureContentScriptAndSend(tab.id, { action: 'runAltGenerator', mode });
			if (error) {
				// Fallback: ask background to extract & caption, then display mapping in popup
				const result = await new Promise((resolve) => {
					chrome.runtime.sendMessage({ action: 'captionTabImages', tabId: tab.id, pageUrl: tab.url, mode }, (resp) => resolve(resp));
				});
				if (!result?.success) throw new Error(result?.error || 'Failed to caption tab images');
				renderCaptionsToOutput(elements, result.data || {});
			}
			updateInferenceUI(elements, { status: 'idle', message: '' });
		} catch (err) {
			elements.output.textContent = `Error: ${err.message || String(err)}`;
			updateInferenceUI(elements, { status: 'error', message: err.message || 'Failed to run AltGenerator' });
		}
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
