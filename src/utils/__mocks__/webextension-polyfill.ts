// Mock for webextension-polyfill in test environment
export const runtime = {
	getURL: (path: string) => `chrome-extension://mock-id/${path}`,
	sendMessage: async () => ({}),
	getPlatformInfo: async () => ({ os: 'mac', arch: 'arm' }),
	onMessage: {
		addListener: () => {},
		removeListener: () => {},
	},
};

export const alarms = {
	create: async (_name: string, _info: unknown) => undefined,
	get: async (_name: string) => undefined,
	clear: async (_name: string) => true,
	onAlarm: {
		addListener: () => {},
		removeListener: () => {},
	},
};

export const storage = {
	local: {
		get: async () => ({}),
		set: async () => {},
	},
	sync: {
		get: async () => ({}),
		set: async () => {},
	},
	onChanged: {
		addListener: () => {},
		removeListener: () => {},
	},
};

export const tabs = {
	query: async () => [],
	sendMessage: async () => ({}),
};

export const i18n = {
	getMessage: (key: string) => key,
};

export default {
	runtime,
	alarms,
	storage,
	tabs,
	i18n,
};
