// content.js - runs in the context of web pages; extracts images, requests captions, injects alt attributes.

const AltGenerator = (() => {
	const toAbsoluteUrl = (url) => {
		try {
			return new URL(url, window.location.href).toString();
		} catch {
			return url;
		}
	};

	const getAllImages = () => Array.from(document.images || []);

	const hasNoAlt = (img) => !img.hasAttribute('alt') || (img.getAttribute('alt') || '').trim() === '';
	const hasSmallAlt = (img) => {
		const alt = (img.getAttribute('alt') || '').trim();
		if (!alt) return false;
		// Consider one "word" if there is no whitespace
		return alt.split(/\s+/).filter(Boolean).length <= 1;
	};

	// modes: 'no-alt', 'small-alt', 'test'
	const getImagesToCaption = (mode = 'no-alt') => {
		const imgs = getAllImages();
		let candidates = [];
		switch (mode) {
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
		// Build unique absolute URLs; skip data URLs
		const urls = [];
		const seen = new Set();
		for (const img of candidates) {
			const u = toAbsoluteUrl(img.src || '');
			if (!u || u.startsWith('data:')) continue;
			if (!seen.has(u)) {
				seen.add(u);
				urls.push(u);
			}
		}
		return { candidates, urls };
	};

	const injectAlts = (mode, urlToCaption) => {
		const imgs = getAllImages();
		for (const img of imgs) {
			const url = toAbsoluteUrl(img.src || '');
			const caption = urlToCaption[url];
			if (!caption) continue;
			if (mode === 'no-alt' && !hasNoAlt(img)) continue;
			if (mode === 'small-alt' && !hasSmallAlt(img)) continue;
			try {
				img.setAttribute('alt', caption);
			} catch {
				// ignore
			}
		}
	};

	const run = async (mode = 'no-alt') => {
		const { urls } = getImagesToCaption(mode);
		if (urls.length === 0) {
			return { updated: 0, total: 0 };
		}
		return new Promise((resolve) => {
			chrome.runtime.sendMessage(
				{ action: 'captionImages', pageUrl: window.location.href, images: urls },
				(response) => {
					if (chrome.runtime.lastError) {
						// eslint-disable-next-line no-console
						console.warn('[AltGenerator] Failed to caption images', chrome.runtime.lastError);
						resolve({ updated: 0, total: urls.length, error: chrome.runtime.lastError.message });
						return;
					}
					if (!response?.success) {
						resolve({ updated: 0, total: urls.length, error: response?.error || 'Unknown error' });
						return;
					}
					const map = response.data || {};
					injectAlts(mode, map);
					const updated = Object.keys(map).length;
					resolve({ updated, total: urls.length });
				}
			);
		});
	};

	return { run, getImagesToCaption };
})();

// Listen for requests triggered by popup or context menu
chrome.runtime.onMessage.addListener((message, _sender, _sendResponse) => {
	if (message?.action === 'runAltGenerator') {
		AltGenerator.run(message.mode || 'no-alt');
		return false;
	}
});
